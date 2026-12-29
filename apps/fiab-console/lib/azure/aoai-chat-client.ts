/**
 * aoai-chat-client — the ONE unified Azure OpenAI chat-completions client.
 *
 * This is the consolidation target for the ~18 call sites that each rolled their
 * own AOAI chat-completions fetch. It owns every side-effect of a chat call:
 *
 *   1. **Target resolution** — reuses {@link resolveAoaiTarget} from
 *      copilot-orchestrator (tenant config → LOOM_AOAI_ENDPOINT/DEPLOYMENT env →
 *      Foundry hub discovery). A missing deployment throws
 *      {@link NoAoaiDeploymentError} so the caller surfaces the honest 503 gate.
 *   2. **Bearer token** — reuses {@link aoaiToken}, which mints a
 *      ChainedTokenCredential token for {@link cogScope} (`cognitiveservices.azure.us`
 *      in Gov, `.com` in Commercial). Combined with the endpoint suffix from
 *      `getOpenAiSuffix()` (already enforced by `validateEndpointCloud` inside
 *      resolveAoaiTarget) this makes the client Commercial- AND Gov-correct with
 *      no literal `cognitiveservices.azure.com` anywhere — fixing the Gov-scope
 *      401 that hard-coded clients hit.
 *   3. **Request contract** — builds the body via {@link buildAoaiBody}
 *      (aoai-model-contract): `max_completion_tokens` (never `max_tokens`),
 *      optional `temperature`, `response_format` passthrough, `stream`.
 *   4. **Sampling-param retry** — on a 400 whose body is the "model only supports
 *      the default temperature" rejection ({@link isUnsupportedSamplingParam}),
 *      retries ONCE without `temperature`.
 *   5. **Bounded fetch** — every round-trip goes through `fetchWithTimeout` with
 *      the LLM budget (`LLM_FETCH_TIMEOUT_MS`).
 *
 * NO new credential code: the credential / scope / target-resolution all reuse
 * the existing orchestrator + cloud-endpoints helpers.
 *
 * MIGRATION NOTE: the orchestrator's `callAoai` / `aoaiCompleteText` /
 * `aoaiCompleteJson` delegate here ONLY when `LOOM_AOAI_CLIENT_V2 === 'true'`.
 * The public methods below reproduce those three legacy code paths
 * byte-for-byte (same target resolution, same body via the shared contract, same
 * retry, same error text), so the flag is a safe, reversible cut-over.
 *
 * No-vaporware: this performs the REAL AOAI data-plane call (and a real SSE
 * passthrough for {@link aoaiChatStream}); the only non-functional state is the
 * honest NoAoaiDeploymentError 503 gate when no deployment is configured.
 */

import { fetchWithTimeout, LLM_FETCH_TIMEOUT_MS } from '@/lib/azure/fetch-with-timeout';
import { sendWithAoaiRetry, parseRetryAfterMs } from './aoai-retry';
import {
  resolveAoaiTarget,
  aoaiToken,
  isUnsupportedSamplingParam,
  describeFetchError,
  NoAoaiDeploymentError,
  type AoaiTarget,
} from './copilot-orchestrator';
import {
  buildAoaiBody,
  sendWithReasoningFallbacks,
  type AoaiAttemptShape,
  type AoaiChatMessage,
  type AoaiResponseFormat,
} from './aoai-model-contract';
import type { TenantCopilotConfig } from '../types/copilot-config';
import { routeTurnTier, tierPolicyFromConfig, DEFAULT_TASK_TIER_MAP, type ModelTier, type TaskClass, type TierResolutionContext } from '@/lib/foundry/model-tier-router';
import { peekLiveDeployments } from '@/lib/foundry/model-availability-runtime';
import { detectLoomCloud } from './cloud-endpoints';
import { resolveAoaiCallTarget, aoaiApimHeaders, noteApimFallback, type AoaiCallTarget } from './aoai-apim-gateway';
// N13 — per-workspace/per-agent token budgets. Enforced AFTER the E6 tier router
// has chosen the deployment (the tier is an INPUT here — the price coefficient
// the spend is attributed at) and BEFORE the real AOAI fetch. Fails open on any
// subsystem error; only a real, enabled, breached budget refuses.
import {
  enforceTokenBudget,
  recordTurnSpend,
  resolveAttribution,
  usageFromResponse,
  type TokenAttribution,
} from '@/lib/copilot/token-budget';

// Re-export so unified-client callers can `instanceof`-check the 503 gate
// without also importing the orchestrator.
export { NoAoaiDeploymentError, AoaiDiscoveryTimeoutError } from './copilot-orchestrator';
export type { AoaiTarget } from './copilot-orchestrator';
export type { AoaiChatMessage, AoaiResponseFormat } from './aoai-model-contract';

/** AOAI host for logging without leaking the full URL/keys. Mirrors the private
 *  helper in copilot-orchestrator (kept local so the client owns its logging). */
function aoaiHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return endpoint; }
}

/** Build the chat-completions data-plane URL for a RESOLVED call target (#5550: never a raw base). */
function chatUrl(call: AoaiCallTarget): string {
  return `${call.endpoint}/openai/deployments/${encodeURIComponent(call.deployment)}/chat/completions?api-version=${call.apiVersion}`;
}

/**
 * HTTP-status error from an AOAI attempt (the response body has already been
 * read). Distinguished from a transport/connection failure so the M4 APIM→direct
 * fallback does NOT retry a real API error (a 400/404/5xx from the model), only a
 * genuine "gateway unreachable" outage.
 *
 * #3083 — `status` and `retryAfterSeconds` are STRUCTURED fields, not just
 * prose in `message`. Before this the only record of "AOAI said 429" was the
 * substring `AOAI 429:` inside the message, so every caller that wanted to
 * distinguish a throttle from a defect had to regex-parse an error string —
 * and the one caller that mattered (the eval probe) did not, collapsing a
 * throttle into a causeless HTTP 500. An error that knows its cause and hides
 * it in prose is the deploy-integrity R7 defect in miniature.
 *
 * `retryAfterSeconds` is the server's own `Retry-After` (RFC 9110 delta-seconds
 * or HTTP-date, normalised to seconds) when it sent one, so a caller can honour
 * it instead of guessing.
 */
export class AoaiResponseError extends Error {
  /** Upstream HTTP status AOAI actually returned (never inferred). */
  readonly status?: number;
  /** Server-supplied `Retry-After`, in seconds, when present. */
  readonly retryAfterSeconds?: number;
  constructor(message: string, status?: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AoaiResponseError';
    if (Number.isFinite(status)) this.status = status;
    if (Number.isFinite(retryAfterSeconds)) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Normalise a `Retry-After` response header to whole seconds, or `undefined`
 * when absent/malformed. Reuses the RFC 9110 parser the retry policy already
 * ships (delta-seconds AND HTTP-date), so the two never disagree.
 */
function retryAfterSecondsOf(res: Response): number | undefined {
  const ms = parseRetryAfterMs(res.headers?.get?.('retry-after'));
  return ms === undefined ? undefined : Math.ceil(ms / 1000);
}

/**
 * Run one AOAI attempt against a resolved call target, with automatic
 * APIM→direct fallback (M4). `attempt(call)` performs the full send (including
 * the unsupported-sampling-param retry) and returns the parsed result; it throws
 * {@link AoaiResponseError} for HTTP-status errors and lets transport failures
 * propagate as-is.
 *
 * When routing via APIM and the attempt fails with a TRANSPORT error (the Gov
 * "gateway down / LLM policies absent" case), this retries ONCE against the
 * direct AOAI endpoint with managed identity. When the flag is off
 * (viaApim=false) it is a single pass-through — byte-identical to the pre-M4
 * direct path (no extra try/catch on the hot path).
 */
async function withApimFallback<T>(
  base: AoaiTarget,
  attempt: (call: AoaiCallTarget) => Promise<T>,
): Promise<T> {
  const primary = resolveAoaiCallTarget(base);
  if (!primary.viaApim) return attempt(primary);
  try {
    return await attempt(primary);
  } catch (e) {
    if (e instanceof AoaiResponseError) throw e; // a real API error, not a gateway outage
    // APIM gateway unreachable → direct-with-managed-identity fallback (#5550: loud).
    noteApimFallback('aoai-chat-client', primary, e);
    return attempt(resolveAoaiCallTarget(base, { apimAvailable: false }));
  }
}

/**
 * The LAST-RESORT tier-resolution context for {@link routeTurn}: the account's
 * live deployments, read from the cache `resolveAoaiTarget` already warms on
 * every turn (via `applyAvailabilityFallback`). SYNCHRONOUS and non-blocking —
 * a cold cache returns `undefined` and this turn simply routes as it did
 * before, while a background refresh warms the next one. Never throws.
 */
function liveTierResolution(endpoint: string): TierResolutionContext | undefined {
  try {
    const live = peekLiveDeployments(endpoint);
    if (!live) return undefined;
    return { liveDeployments: live.deployments, cloud: detectLoomCloud(), region: live.region };
  } catch {
    return undefined; // availability discovery is best-effort, never fatal
  }
}

// ── Tier-router POSTURE trace ────────────────────────────────────────────────
// The per-turn `[tier-router]` debug below only fires when routing actively
// SWAPS the deployment. That made the failure mode invisible: with mini/strong
// unresolved the router silently funnels 100% of turns onto the base deployment
// and emits NOTHING — three days of chronic 429s produced zero tier-router
// lines. These two module-level fields make the ABSENCE of routing as loud as
// its presence, and log the collapsed→active transition once discovery warms.
let _lastPosture = '';
let _lastPostureAt = 0;
const POSTURE_REPEAT_MS = 10 * 60 * 1000;

/**
 * Log the router's posture whenever it CHANGES, and at most every ten minutes
 * otherwise. A collapsed router (every task class on one deployment) is a
 * `console.warn` naming the exact env vars; an active one is a single info
 * line. Pure trace — never throws, never affects routing.
 */
function logTierPosture(
  base: AoaiTarget,
  cfg: TenantCopilotConfig | null | undefined,
  resolution: TierResolutionContext | undefined,
): void {
  try {
    const policy = tierPolicyFromConfig(cfg ?? null, resolution);
    const { mini, standard, strong } = policy.tiers;
    const posture = !policy.enabled
      ? `disabled:${base.deployment}`
      : `${mini ?? '-'}|${standard ?? '-'}|${strong ?? '-'}|${base.deployment}`;

    const now = Date.now();
    if (posture === _lastPosture && now - _lastPostureAt < POSTURE_REPEAT_MS) return;
    _lastPosture = posture;
    _lastPostureAt = now;

    if (!policy.enabled) {
      console.warn(
        `[tier-router] DISABLED by opt-out — every Copilot turn rides "${base.deployment}".`,
      );
      return;
    }
    // "Collapsed" = no tier resolves to anything other than the base, so every
    // task class lands on one deployment no matter how it classifies.
    const collapsed = ![mini, strong].some((d) => d && d !== base.deployment);
    if (collapsed) {
      console.warn(
        `[tier-router] NOT ROUTING — every Copilot turn rides the single deployment ` +
          `"${base.deployment}" (mini=${mini ?? 'unset'} standard=${standard ?? 'unset'} ` +
          `strong=${strong ?? 'unset'}). Set LOOM_AOAI_MINI_DEPLOYMENT / ` +
          `LOOM_AOAI_STRONG_DEPLOYMENT (or Admin → Copilot & Agents → Model tiers, gate ` +
          `svc-model-reasoning-tier) so hard turns leave the base deployment. One ` +
          `small-capacity deployment serving 100% of turns is the classic source of ` +
          `chronic AOAI 429s.`,
      );
    } else {
      console.info(
        `[tier-router] active — base="${base.deployment}" mini="${mini ?? '(base)'}" ` +
          `standard="${standard ?? '(base)'}" strong="${strong ?? '(base)'}"`,
      );
    }
  } catch {
    /* trace only */
  }
}

/** Test seam: reset the posture-trace throttle. */
export function _resetTierPostureTrace(): void {
  _lastPosture = '';
  _lastPostureAt = 0;
}

/**
 * WS-1.1 — apply the Loom-native tier router to a resolved target on the SHARED
 * client path, so EVERY copilot / agent / data-agent turn is tier-aware (not
 * just the streaming orchestrator).
 *
 * Behavior:
 *   • An explicit pre-resolved `target` is the per-call override (Wave-4 model
 *     selector) — never re-routed.
 *   • An explicit `tier`/`taskClass` hint is always honored.
 *   • With NO hint, the turn is auto-classified from its `messages` (and whether
 *     it advertises `tools`) and — via {@link routeTurnTier}'s escalate-only
 *     guard — is upshifted to the STRONG (reasoning) deployment ONLY when the
 *     turn classifies hard AND a strong deployment is configured. A lightweight
 *     turn is never silently downshifted to mini. So the ~18 existing callers
 *     stay byte-identical unless a reasoning deployment is wired and the turn is
 *     hard (WS-1.1 / no-vaporware: real deployment resolution + real routing).
 *
 * The chosen tier is traced (`[tier-router]`) for server-side attribution; the
 * streaming orchestrator surfaces the tier on the SSE final step for the browser
 * transparency chip.
 *
 * N13 RENAME (was `applyTierRouting`, which returned only the target): the body
 * is verbatim, with `sel.tier` ALSO returned. The E6 router is still invoked
 * exactly ONCE per turn, with exactly the same inputs and the same escalate-only
 * semantics; every call site still uses `.target` for the fetch. The extra
 * `tier` is what N13's token attribution prices the turn's spend at (it selects
 * the blended coefficient from `lib/copilot/cost-estimate`) — it is an OUTPUT
 * only and is never fed back into routing, so nothing here can re-route,
 * re-classify, or override an E6 decision. When an explicit `target` pins the
 * deployment (the Wave-4 per-call override) routing is skipped exactly as
 * before, and the tier reported is the caller's hint, else the task class'
 * default, else 'standard' — used for pricing only.
 */
function routeTurn(
  base: AoaiTarget,
  opts: {
    cfg?: TenantCopilotConfig | null;
    tier?: ModelTier;
    taskClass?: TaskClass;
    target?: AoaiTarget;
    messages?: readonly AoaiChatMessage[];
    tools?: readonly unknown[];
  },
): { target: AoaiTarget; tier: ModelTier } {
  if (opts.target) {
    // Explicit target = per-call override; never re-route (unchanged).
    return { target: base, tier: opts.tier ?? (opts.taskClass ? DEFAULT_TASK_TIER_MAP[opts.taskClass] : 'standard') };
  }
  const resolution = liveTierResolution(base.endpoint);
  logTierPosture(base, opts.cfg, resolution);
  const sel = routeTurnTier({
    cfg: opts.cfg ?? null,
    tier: opts.tier,
    taskClass: opts.taskClass,
    messages: opts.messages as readonly { role?: string; content?: unknown }[] | undefined,
    hasTools: !!(opts.tools && opts.tools.length),
    baseDeployment: base.deployment,
    resolution,
  });
  if (sel.routed && sel.deployment && sel.deployment !== base.deployment) {
    try {
      console.debug(
        `[tier-router] tier=${sel.tier} taskClass=${sel.taskClass} deployment=${sel.deployment} base=${base.deployment}`,
      );
    } catch { /* trace only */ }
    return { target: { ...base, deployment: sel.deployment }, tier: sel.tier };
  }
  return { target: base, tier: sel.tier };
}

/**
 * Model-strategy (M2) — the default `max_completion_tokens` cap for a turn,
 * scaled by the model tier the turn rides so reasoning answers are not truncated
 * (the AOAI `max_completion_tokens` truncation gotcha):
 *   • mini     → 2048  (short lookups / classification / greetings)
 *   • standard → 4096  (most chat + build requests)
 *   • strong   → 8192  (design / debug / multi-step / long-context reasoning)
 *
 * The tier is derived from an explicit `tier`, else the task class' default tier
 * mapping, else `standard`. Each cap is overridable via
 * `LOOM_AOAI_MAX_COMPLETION_TOKENS_{MINI,STANDARD,STRONG}` (a tuning knob — no
 * bicep wiring required). An explicit `opts.maxCompletionTokens` always wins over
 * this default (see the call sites).
 */
function defaultMaxCompletionTokens(opts: { tier?: ModelTier; taskClass?: TaskClass }): number {
  const tier: ModelTier = opts.tier ?? (opts.taskClass ? DEFAULT_TASK_TIER_MAP[opts.taskClass] : 'standard');
  const envName =
    tier === 'mini' ? 'LOOM_AOAI_MAX_COMPLETION_TOKENS_MINI'
    : tier === 'strong' ? 'LOOM_AOAI_MAX_COMPLETION_TOKENS_STRONG'
    : 'LOOM_AOAI_MAX_COMPLETION_TOKENS_STANDARD';
  const fallback = tier === 'mini' ? 2048 : tier === 'strong' ? 8192 : 4096;
  const override = Number(process.env[envName]);
  return Number.isFinite(override) && override > 0 ? Math.floor(override) : fallback;
}

/** Parse an LLM JSON reply, tolerating ```json fences and surrounding prose.
 *  Byte-identical to the orchestrator's private parseJsonObject. */
function parseJsonObject<T>(raw: string): T {
  const cleaned = raw
    .replace(/^\s*```[a-zA-Z0-9_+-]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first >= 0 && last > first) {
      return JSON.parse(cleaned.slice(first, last + 1)) as T;
    }
    throw new Error(`Model did not return valid JSON: ${cleaned.slice(0, 200)}`);
  }
}

// ── Public option shapes ─────────────────────────────────────────────────────

/** Options for {@link aoaiChat} / {@link aoaiChatStream}. */
export interface AoaiChatOptions {
  messages: readonly AoaiChatMessage[];
  /** Token cap — emitted as `max_completion_tokens`. When omitted the default is
   *  tier-scaled (mini 2048 / standard 4096 / strong 8192), derived from `tier`
   *  or `taskClass`; overridable via `LOOM_AOAI_MAX_COMPLETION_TOKENS_*`. */
  maxCompletionTokens?: number;
  /** First-attempt sampling temperature (dropped on the unsupported-param retry). */
  temperature?: number;
  /** `response_format` passthrough (e.g. `'json_object'`). */
  responseFormat?: AoaiResponseFormat;
  /** Tenant Copilot config — takes priority in target resolution when supplied. */
  cfg?: TenantCopilotConfig | null;
  /** Pre-resolved target. When supplied (e.g. a route that already called
   *  {@link resolveAoaiTarget} to surface its honest 503 gate), the client
   *  reuses it instead of re-resolving — avoiding a redundant second Foundry
   *  lookup per call. When omitted the client resolves via resolveAoaiTarget(cfg).
   *  Supplying a `target` also PINS the deployment: it is treated as the
   *  Wave-4-style per-call override and the AIF-12 tier router is skipped. */
  target?: AoaiTarget;
  /** AIF-12: force a specific model tier for this call (mini/standard/strong).
   *  Wins over the task-class mapping. Ignored when `target` is supplied. */
  tier?: ModelTier;
  /** AIF-12: task class for the tier router when `tier` is not forced. When both
   *  are omitted the tier router is a no-op (the resolved deployment stands). */
  taskClass?: TaskClass;
  /** N13: workspace/agent this turn is spent on — enforces the token budget and
   *  attributes the REAL spend. Omitted here, the ambient
   *  {@link withTokenAttribution} scope is used; with neither, the turn is
   *  unattributed and unenforced (default-ON / opt-out — unchanged behaviour). */
  attribution?: TokenAttribution;
}

/** Options for {@link aoaiChatJson}. */
export interface AoaiChatJsonOptions extends AoaiChatOptions {
  /** Defaults to `'json_object'` when omitted. */
  responseFormat?: AoaiResponseFormat;
}

/** Options for the low-level {@link aoaiChatRaw} tool-loop primitive. */
export interface AoaiChatRawOptions {
  /** Pre-resolved target (the orchestrator loop resolves once and passes it in).
   *  When omitted the client resolves it via resolveAoaiTarget(cfg). */
  target?: AoaiTarget;
  messages: readonly AoaiChatMessage[];
  /** OpenAI-compatible function tools advertised to the model. */
  tools?: readonly unknown[];
  /** `tool_choice` (defaults to `'auto'`). */
  toolChoice?: unknown;
  /** First-attempt temperature (dropped on the unsupported-param retry). */
  temperature?: number;
  /** Optional token cap (the legacy tool loop sends none). */
  maxCompletionTokens?: number;
  cfg?: TenantCopilotConfig | null;
  /** AIF-12: force a model tier (ignored when `target` is supplied). */
  tier?: ModelTier;
  /** AIF-12: task class for the tier router when `tier` is not forced. */
  taskClass?: TaskClass;
  /** N13: workspace/agent this turn is spent on (budget + attribution). */
  attribution?: TokenAttribution;
}

// ── Text completion ──────────────────────────────────────────────────────────

/**
 * Single-shot chat completion → assistant message text.
 *
 * Reproduces the legacy `aoaiCompleteText` path byte-for-byte: resolves the
 * target (no cfg by default), mints a cogScope token, sends with `temperature`,
 * retries once without it on the unsupported-sampling 400, and returns
 * `choices[0].message.content` (or '').
 */
export async function aoaiChat(opts: AoaiChatOptions): Promise<string> {
  const { messages, temperature, responseFormat } = opts;
  const maxCompletionTokens = opts.maxCompletionTokens ?? defaultMaxCompletionTokens(opts);
  const routing = routeTurn(opts.target ?? (await resolveAoaiTarget(opts.cfg ?? null)), { ...opts, messages });
  const target = routing.target;
  // N13 — budget check AFTER routing (the tier prices the spend), BEFORE the
  // fetch. Throws the honest 429-class TokenBudgetExceededError on a breach.
  const attribution = resolveAttribution(opts.attribution);
  await enforceTokenBudget(attribution);
  const token = await aoaiToken();
  return withApimFallback(target, async (call) => {
    const url = chatUrl(call);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...aoaiApimHeaders(call) };
    const send = (withTemperature: boolean) =>
      fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          buildAoaiBody({
            messages,
            maxCompletionTokens,
            temperature: withTemperature ? temperature : undefined,
            responseFormat,
          }),
        ),
      }, LLM_FETCH_TIMEOUT_MS);
    let res = await sendWithAoaiRetry(() => send(true), { label: 'chat' });
    if (res.status === 400) {
      const t = await res.text();
      if (isUnsupportedSamplingParam(t)) res = await sendWithAoaiRetry(() => send(false), { label: 'chat' });
      else throw new AoaiResponseError(`AOAI 400: ${t.slice(0, 300)}`, 400);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(`AOAI ${res.status}: ${t.slice(0, 300)}`, res.status, retryAfterSecondsOf(res));
    }
    const j = await res.json();
    // N13 — attribute the REAL usage the response reported (never an invented
    // estimate; best-effort, never fails a turn that already succeeded).
    const usage = usageFromResponse(j);
    if (usage) await recordTurnSpend(attribution, { model: call.deployment, tier: routing.tier, usage });
    return String(j?.choices?.[0]?.message?.content ?? '');
  });
}

// ── JSON completion ──────────────────────────────────────────────────────────

/**
 * Single-shot chat completion → parsed JSON object.
 *
 * Reproduces the legacy `aoaiCompleteJson` path byte-for-byte: resolves the
 * target (honoring `cfg`), requests `response_format: { type: 'json_object' }`,
 * retries once without `temperature` on the unsupported-sampling 400, and parses
 * the reply (tolerating fences / surrounding prose).
 */
export async function aoaiChatJson<T = Record<string, unknown>>(opts: AoaiChatJsonOptions): Promise<T> {
  const { messages, temperature } = opts;
  const maxCompletionTokens = opts.maxCompletionTokens ?? defaultMaxCompletionTokens(opts);
  const responseFormat: AoaiResponseFormat = opts.responseFormat ?? 'json_object';
  const routing = routeTurn(opts.target ?? (await resolveAoaiTarget(opts.cfg ?? null)), { ...opts, messages });
  const target = routing.target;
  // N13 — budget check AFTER routing, BEFORE the fetch (honest 429 on breach).
  const attribution = resolveAttribution(opts.attribution);
  await enforceTokenBudget(attribution);
  const token = await aoaiToken();
  return withApimFallback(target, async (call) => {
    const url = chatUrl(call);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...aoaiApimHeaders(call) };
    const send = (withTemperature: boolean) =>
      fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          buildAoaiBody({
            messages,
            maxCompletionTokens,
            temperature: withTemperature ? temperature : undefined,
            responseFormat,
          }),
        ),
      }, LLM_FETCH_TIMEOUT_MS);
    let res = await sendWithAoaiRetry(() => send(true), { label: 'chat-json' });
    if (res.status === 400) {
      const t = await res.text();
      if (isUnsupportedSamplingParam(t)) res = await sendWithAoaiRetry(() => send(false), { label: 'chat-json' });
      else throw new AoaiResponseError(`AOAI 400: ${t.slice(0, 300)}`, 400);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(`AOAI ${res.status}: ${t.slice(0, 300)}`, res.status, retryAfterSecondsOf(res));
    }
    const j = await res.json();
    // N13 — attribute the REAL usage the response reported.
    const usage = usageFromResponse(j);
    if (usage) await recordTurnSpend(attribution, { model: call.deployment, tier: routing.tier, usage });
    const raw = String(j?.choices?.[0]?.message?.content ?? '').trim();
    return parseJsonObject<T>(raw);
  });
}

// ── Tool-loop raw completion ─────────────────────────────────────────────────

/**
 * Low-level chat completion that returns the FULL chat-completions JSON (with
 * `choices`, `usage`, `tool_calls`). This is the primitive the cross-item
 * orchestrator tool loop uses (`callAoai` delegates here under the flag).
 *
 * Reproduces the legacy `callAoai` path byte-for-byte: uses the pre-resolved
 * `target` when supplied, the same token-acquisition + fetch error wrapping
 * (`AOAI auth failed …` / `AOAI chat endpoint unreachable …`), the same
 * `{ messages, tools, tool_choice }` body (NO token cap), and the same
 * `AOAI chat-completions failed <status>: <body…>` (400-char) error text.
 */
export async function aoaiChatRaw(opts: AoaiChatRawOptions): Promise<any> {
  const { messages, tools, temperature, maxCompletionTokens } = opts;
  const toolChoice = opts.toolChoice ?? 'auto';
  const routing = routeTurn(opts.target ?? (await resolveAoaiTarget(opts.cfg ?? null)), { ...opts, messages, tools });
  const target = routing.target;
  // N13 — budget check AFTER routing, BEFORE token acquisition + the fetch. A
  // breach throws the honest 429-class refusal; every other failure fails open.
  const attribution = resolveAttribution(opts.attribution);
  await enforceTokenBudget(attribution);
  let token: string;
  try {
    token = await aoaiToken();
  } catch (e: any) {
    console.error(
      `[copilot] AOAI token acquisition FAILED for host=${aoaiHost(target.endpoint)}: ${describeFetchError(e)}`,
    );
    throw new Error(`AOAI auth failed (could not acquire a managed-identity token): ${e?.message || e}`);
  }
  return withApimFallback(target, async (call) => {
    const url = chatUrl(call);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...aoaiApimHeaders(call) };
    const send = (shape: AoaiAttemptShape) =>
      fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          buildAoaiBody({
            messages,
            tools,
            toolChoice,
            temperature: shape.withTemperature ? temperature : undefined,
            maxCompletionTokens,
            // #5547 — set to 'none' only on the one retry after a reasoning
            // deployment rejects function tools; absent on every first attempt.
            reasoningEffort: shape.reasoningEffort,
          }),
        ),
      }, LLM_FETCH_TIMEOUT_MS);

    let res: Response;
    try {
      res = await sendWithReasoningFallbacks(
        (shape) => sendWithAoaiRetry(() => send(shape), { label: 'chat-raw' }),
        {
          label: 'chat-raw',
          on400: (t) => new AoaiResponseError(`AOAI chat-completions failed 400: ${t.slice(0, 400)}`, 400),
        },
      );
    } catch (e: any) {
      if (e instanceof AoaiResponseError) throw e; // a real API error — not a transport failure
      // Transport failure — let it propagate (NOT an AoaiResponseError) so the APIM
      // fallback can retry direct-with-MI when routing through the gateway.
      console.error(
        `[copilot] AOAI chat-completions fetch THREW for host=${aoaiHost(call.endpoint)} deployment=${call.deployment}: ${describeFetchError(e)}`,
      );
      throw new Error(`AOAI chat endpoint unreachable (${aoaiHost(call.endpoint)}): ${describeFetchError(e)}`);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(`AOAI chat-completions failed ${res.status}: ${t.slice(0, 400)}`, res.status, retryAfterSecondsOf(res));
    }
    const j = await res.json();
    // N13 — attribute the REAL usage (the tool loop's every hop is metered).
    const usage = usageFromResponse(j);
    if (usage) await recordTurnSpend(attribution, { model: call.deployment, tier: routing.tier, usage });
    return j;
  });
}

// ── Embeddings ───────────────────────────────────────────────────────────────

/** Options for {@link aoaiEmbed}. */
export interface AoaiEmbedOptions {
  /** One text or a batch of texts to embed (the AOAI `input` field). */
  input: string | readonly string[];
  /**
   * Embeddings deployment name. Defaults to `LOOM_AOAI_EMBED_DEPLOYMENT`,
   * then `text-embedding-3-large`. This is distinct from the CHAT deployment —
   * the endpoint + api-version are shared (resolved via {@link resolveAoaiTarget}),
   * only the deployment segment differs.
   */
  deployment?: string;
  /** Tenant Copilot config — forwarded to target resolution (endpoint/token). */
  cfg?: TenantCopilotConfig | null;
  /** Pre-resolved chat target — its endpoint + apiVersion are reused (the
   *  embeddings deployment is swapped in), avoiding a second Foundry lookup. */
  target?: AoaiTarget;
}

/** Result of {@link aoaiEmbed}: one vector per input, plus the token usage. */
export interface AoaiEmbedResult {
  vectors: number[][];
  /** The embeddings deployment that served the request. */
  model: string;
  usage?: { promptTokens: number; totalTokens: number };
}

/**
 * Real Azure OpenAI EMBEDDINGS data-plane call — the unified client's embeddings
 * primitive (used by the AI-functions `embed` / `similarity` operations).
 *
 * Reuses the SAME target resolution + `cogScope` bearer token as the chat path
 * (so it is Commercial- AND Gov-correct with no literal endpoint), then POSTs to
 * `/openai/deployments/<embeddingsDeployment>/embeddings`. Returns one vector per
 * input plus the real `usage` (prompt/total tokens) from the response.
 *
 * No-vaporware: a missing chat/embeddings deployment still surfaces the honest
 * gate — {@link resolveAoaiTarget} throws {@link NoAoaiDeploymentError} when AOAI
 * is unconfigured, and a 404 (embeddings model not deployed) throws an error that
 * names `LOOM_AOAI_EMBED_DEPLOYMENT` as the exact remediation.
 */
export async function aoaiEmbed(opts: AoaiEmbedOptions): Promise<AoaiEmbedResult> {
  const base = opts.target ?? (await resolveAoaiTarget(opts.cfg ?? null));
  const deployment = (
    opts.deployment || process.env.LOOM_AOAI_EMBED_DEPLOYMENT || 'text-embedding-3-large'
  ).trim();
  const token = await aoaiToken();
  return withApimFallback(base, async (call) => {
    const url = `${call.endpoint}/openai/deployments/${encodeURIComponent(deployment)}/embeddings?api-version=${call.apiVersion}`;
    const res = await sendWithAoaiRetry(
      () =>
        fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...aoaiApimHeaders(call) },
            body: JSON.stringify({ input: opts.input }),
          },
          LLM_FETCH_TIMEOUT_MS,
        ),
      { label: 'embeddings' },
    );
    if (res.status === 404) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(
        `Azure OpenAI embeddings deployment "${deployment}" not found. Deploy a text-embedding model ` +
          `(e.g. text-embedding-3-large) on the Foundry hub and set LOOM_AOAI_EMBED_DEPLOYMENT. ${t.slice(0, 200)}`,
        404,
      );
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(`AOAI embeddings ${res.status}: ${t.slice(0, 300)}`, res.status, retryAfterSecondsOf(res));
    }
    const j: any = await res.json();
    const rows: any[] = Array.isArray(j?.data) ? j.data : [];
    const vectors: number[][] = rows
      .map((d) => (Array.isArray(d?.embedding) ? (d.embedding as number[]) : []))
      .filter((v) => v.length > 0);
    if (vectors.length === 0) throw new Error('AOAI embeddings returned no vectors.');
    const u = j?.usage || {};
    return {
      vectors,
      model: deployment,
      usage: u.total_tokens != null ? { promptTokens: u.prompt_tokens ?? 0, totalTokens: u.total_tokens ?? 0 } : undefined,
    };
  });
}

// ── Streaming completion (SSE passthrough) ───────────────────────────────────

/**
 * Streaming chat completion → the raw `Response` with the AOAI SSE body intact,
 * for a BFF route to pipe straight to the browser (`return new Response(res.body, …)`).
 *
 * Resolves the target + token, sends `stream: true`, applies the same
 * unsupported-sampling-param retry-without-temperature, and on a non-OK status
 * throws an honest `AOAI stream <status>: <body…>` error. The caller owns the
 * SSE body — this function does NOT read it. A missing deployment still throws
 * {@link NoAoaiDeploymentError} (the 503 gate) before any fetch.
 */
export async function aoaiChatStream(opts: AoaiChatOptions): Promise<Response> {
  const { messages, temperature, responseFormat } = opts;
  const maxCompletionTokens = opts.maxCompletionTokens ?? defaultMaxCompletionTokens(opts);
  const routing = routeTurn(opts.target ?? (await resolveAoaiTarget(opts.cfg ?? null)), { ...opts, messages });
  const target = routing.target;
  // N13 — budget check AFTER routing, BEFORE the fetch. The SSE body is owned by
  // the caller, so this function cannot read the trailing `usage` block without
  // consuming the stream; the streaming orchestrator therefore calls
  // `recordTurnSpend` itself with the REAL usage it parses off the final chunk
  // (no estimate is invented here — no-vaporware).
  const attribution = resolveAttribution(opts.attribution);
  await enforceTokenBudget(attribution);
  const token = await aoaiToken();
  return withApimFallback(target, async (call) => {
    const url = chatUrl(call);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...aoaiApimHeaders(call) };
    const send = (withTemperature: boolean) =>
      fetchWithTimeout(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          buildAoaiBody({
            messages,
            maxCompletionTokens,
            temperature: withTemperature ? temperature : undefined,
            responseFormat,
            stream: true,
          }),
        ),
      }, LLM_FETCH_TIMEOUT_MS);
    let res = await sendWithAoaiRetry(() => send(true), { label: 'stream' });
    if (res.status === 400) {
      const t = await res.text();
      if (isUnsupportedSamplingParam(t)) res = await sendWithAoaiRetry(() => send(false), { label: 'stream' });
      else throw new AoaiResponseError(`AOAI stream 400: ${t.slice(0, 300)}`, 400);
    }
    if (!res.ok || !res.body) {
      const t = await res.text().catch(() => '');
      throw new AoaiResponseError(`AOAI stream ${res.status}: ${t.slice(0, 300)}`, res.status, retryAfterSecondsOf(res));
    }
    return res;
  });
}
