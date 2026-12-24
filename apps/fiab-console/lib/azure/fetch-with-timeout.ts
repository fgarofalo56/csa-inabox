/**
 * fetch-with-timeout — bound every server-side HTTP round-trip with an
 * AbortController so a hung Azure / Fabric backend can't make a BFF route (and
 * therefore the page calling it) spin forever.
 *
 * This is the SERVER half of the systemic "no-timeout + non-resolving-catch"
 * fix. The CLIENT half is the AbortController + resolve-state-on-catch pattern
 * established in `app/admin/api-management/page.tsx` (a 6s client timer that
 * always resolves the loading state). On the server we wrap the shared ARM /
 * Fabric fetchers so every downstream caller inherits a ceiling for free —
 * `armFetch()` (arm-client.ts), `call()` / `fabricCall()` (fabric-client.ts),
 * and the per-client ARM copies (synapse-pool-arm.ts, kusto-arm-client.ts).
 *
 * CLOUD-INVARIANT: this is pure transport behaviour, so it deliberately touches
 * NONE of the sovereign endpoint logic in cloud-endpoints.ts. Commercial, GCC,
 * GCC-High and DoD all get the same per-request ceiling.
 *
 * LRO-SAFE: the timeout applies to ONE HTTP round-trip, NOT to a whole
 * long-running operation. ARM mutations return `202 + Location` and are polled
 * separately (see fabric-client `acceptLongRunning`, lakehouse `peekLoadOperation`).
 * Each individual poll request inherits this per-request budget; the poll loop
 * itself is responsible for bounding its own max-attempts (and honouring any
 * `Retry-After` header ARM sends on 202/429).
 *
 * No mocks. This only adds a deadline around the real `fetch`.
 */

// RELATIVE, NOT `@/` — DELIBERATE (#4040). This is the static import in
// this module that is the single edge that drags the resilience layer into
// every emit closure that reaches `fetchWithTimeout`. The Brain scan CLI
// (`lib/brain/run/tsconfig.cli.json`) declares no `paths` mapping on purpose,
// so an alias here compiles green and dies at runtime with
// `Cannot find module '@/lib/...'`. Inside Next both spellings resolve to the
// same file — this is behaviour-neutral for the console and for every test that
// mocks `@/lib/azure/fetch-with-timeout` (vitest keys mocks on the RESOLVED id).
import { fetchFaultForUrl, type FetchFaultDirective } from '../resilience/fault-injection';
import { assertArmRequestUrl } from './arm-request-guard';

/** Extract a URL string from any `fetch` input shape. */
function urlString(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return (input as Request).url;
}

/**
 * CH1 — consult the dependency-chaos harness for the request URL. Returns a
 * fault directive when one is armed for the host, or null to proceed. Never
 * throws (a chaos-side bug must never break real traffic).
 */
function maybeInjectFetchFault(input: string | URL | Request): FetchFaultDirective {
  try {
    return fetchFaultForUrl(urlString(input));
  } catch {
    return null;
  }
}

/**
 * Default server-side per-request timeout in milliseconds. Single env-driven
 * source of truth (per the loom-no-freeform-config posture) rather than a
 * literal scattered across 100+ clients. 30s matches the existing
 * `callMcpTool` server budget in mcp-client.ts; override per-deployment with
 * `LOOM_SERVER_FETCH_TIMEOUT_MS`.
 */
export const DEFAULT_SERVER_FETCH_TIMEOUT_MS: number = (() => {
  const n = Number(process.env.LOOM_SERVER_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();

/**
 * Longer ceiling for LLM inference round-trips (AOAI `/chat/completions`,
 * multi-iteration agent loops). A normal chat completion or an agent turn that
 * fans out several tool calls can legitimately exceed the 30s metadata budget,
 * so wrapping those calls at the default would be a functional regression. This
 * still bounds them — a wedged inference endpoint can't pin a worker forever —
 * just with a generous 120s budget. Override with `LOOM_LLM_FETCH_TIMEOUT_MS`.
 */
export const LLM_FETCH_TIMEOUT_MS: number = (() => {
  const n = Number(process.env.LOOM_LLM_FETCH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 120_000;
})();

/**
 * Thrown when a request exceeds its timeout budget (as opposed to being
 * aborted by a caller-supplied signal or failing at the network layer).
 * Callers can `instanceof`-check this to surface an honest "backend timed out"
 * remediation instead of a generic error.
 */
export class FetchTimeoutError extends Error {
  readonly url: string;
  readonly timeoutMs: number;
  constructor(url: string, timeoutMs: number) {
    super(`Request to ${url} timed out after ${timeoutMs}ms`);
    this.name = 'FetchTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * `fetch` with a hard per-request deadline. Drop-in replacement for `fetch` in
 * server code — same signature plus an optional `timeoutMs`.
 *
 * If the caller already passed an `AbortSignal` via `init.signal`, it is
 * composed with the internal timeout signal so BOTH still work: a caller abort
 * propagates, and the timeout fires independently. When the timeout (not the
 * caller) trips, a `FetchTimeoutError` is thrown.
 */
export async function fetchWithTimeout(
  input: string | URL | Request,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_SERVER_FETCH_TIMEOUT_MS,
): Promise<Response> {
  // Every ARM URL is shape-checked before anything is sent; other origins pass.
  assertArmRequestUrl(urlString(input));
  // CH1 dependency-chaos chokepoint — the single bounded-transport wrapper every
  // real Azure client (AOAI, ADX, Key Vault, ARM, …) flows through, so injecting
  // here exercises each client's REAL 429/503/timeout handling end-to-end. Inert
  // unless LOOM_DEPENDENCY_CHAOS_ENABLED is set AND a host-matching fault is armed
  // (provably dead in prod). Wrapped in try/catch: a chaos bug must never break
  // real traffic.
  const chaos = maybeInjectFetchFault(input);
  if (chaos) {
    if (chaos.kind === 'timeout') {
      throw new FetchTimeoutError(urlString(input), timeoutMs);
    }
    return new Response(chaos.body, {
      status: chaos.status,
      headers: { 'content-type': 'application/json', 'retry-after': String(chaos.retryAfterSec) },
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // Compose any caller-provided signal so existing aborts still propagate.
  const callerSignal = init?.signal ?? undefined;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    return await fetch(input as any, { ...init, signal: controller.signal });
  } catch (err) {
    // Distinguish a timeout-driven abort from a caller-driven abort / network
    // failure so callers can show an honest remediation.
    if (controller.signal.aborted && !callerSignal?.aborted) {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      throw new FetchTimeoutError(url, timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bound ANY promise with a hard deadline — the non-fetch sibling of
 * {@link fetchWithTimeout} for awaits that aren't a single HTTP round-trip
 * (token acquisition, a cached cross-sub pre-flight, a Cosmos read). Rejects
 * with a {@link FetchTimeoutError} labeled `label` when the deadline elapses
 * first; the underlying promise keeps running (callers that background work
 * must attach their own `.catch` to it).
 *
 * Exists because a BFF route that `await`s an unbounded promise past the
 * deployment edge's origin-response timeout makes Front Door serve an HTML 504
 * the client can't parse — every await on a request path must be bounded.
 */
export async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FetchTimeoutError(label, timeoutMs)), timeoutMs);
    (timer as any)?.unref?.();
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
