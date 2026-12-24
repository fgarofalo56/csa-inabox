/**
 * client-fetch — the CLIENT half of the systemic "no-timeout +
 * non-resolving-catch" fix (see app/admin/api-management/page.tsx for the
 * canonical inline version this generalises).
 *
 * A page that gates a <Spinner> on a `null` loading state spins forever if its
 * `fetch` never settles. The server-side `lib/azure/fetch-with-timeout` now
 * bounds every BFF→Azure round-trip, so a hung backend makes the BFF return an
 * error within its budget instead of hanging — but the browser→BFF hop itself
 * still needs a client-side ceiling so the UI fails FAST (≈6s) rather than
 * waiting out the full server budget, and so a stalled/unreachable route can't
 * pin the spinner.
 *
 * `clientFetch` is a drop-in `fetch` that aborts after `timeoutMs` (default 6s,
 * matching the api-management page). On timeout it rejects, so the caller's
 * existing `.catch(...)` runs and MUST resolve its loading state to an honest
 * error/empty view (the non-resolving-catch half of the fix). A caller-supplied
 * signal is composed so component-unmount aborts still propagate.
 *
 * It also carries SAME-SESSION CREDENTIALS by default (`credentials:'include'`)
 * so the encrypted `loom_session` cookie reaches first-party /api BFF routes and
 * `getSession()` authenticates the request — matching a bare same-origin
 * `fetch`. Without this, callers behind the deployment edge (Front Door /
 * NEXT_PUBLIC_API_BASE) get a spurious 401 `{error:'unauthenticated'}`. A
 * caller-supplied `credentials` still wins (it follows the default in the init
 * spread). clientFetch is only used for first-party /api routes, so this is a
 * same-origin call with no third-party cookie exposure.
 *
 * Pure transport — cloud-invariant, no Fabric/Azure host knowledge here.
 */

import { reauthDestination, isPreAuthSurface } from '@/lib/auth/returning-user';
import type { ValidateApiPath } from '@/lib/api-routes.generated';
import { withItemHeader } from '@/lib/api/loom-item-header';

/** Default client-side per-request timeout (ms). Raised from the original 6s to
 * 20s: the 6s budget was too aggressive for admin surfaces whose BFF routes hit
 * Azure ARM / Resource Graph / Cost Management / a large Cosmos aggregation, which
 * legitimately take >6s on a real multi-sub tenant. That produced a rash of
 * spurious "took longer than 6s and timed out … heavier across multiple
 * subscriptions" errors across the admin portal (realtime-hub streams,
 * private-endpoints, etc.) — often mislabeled by the surface. 20s covers those
 * real queries while still failing a genuinely-hung request promptly. Fast API
 * calls (<1s) are unaffected. Heavy cross-sub reads opt into
 * CROSS_SUB_FETCH_TIMEOUT_MS (45s) below. */
export const CLIENT_FETCH_TIMEOUT_MS = 20_000;

/**
 * Larger per-request ceiling for CROSS-SUBSCRIPTION reads / mutations — the
 * Setup & "Add landing zone" wizards' ARM subscription list, Resource Graph DLZ
 * scan, the cross-sub deploy pre-flight, and the deploy kickoff itself. These
 * fan out across every subscription the caller can see and can legitimately take
 * many seconds on a large tenant / a cold cross-sub, so the 6s spinner budget is
 * wrong for them: it produced the "took longer than 6s and timed out … heavier
 * across multiple subscriptions" failure on the very first attach. These paths
 * are NOT spinner-gated page loads — they show their own progress (async
 * pre-flight poll, deploy progress bar), so a generous ceiling is correct. The
 * server-side SWR cache (lib/azure/cross-sub-cache) makes retries instant, so
 * this ceiling is only ever hit on a genuine cold first call.
 */
export const CROSS_SUB_FETCH_TIMEOUT_MS = 45_000;

/**
 * Thrown when `clientFetch` aborts a request because it exceeded `timeoutMs`
 * (the timeout, NOT a caller-supplied unmount signal). Its `message` is a clear,
 * human-readable "timed out" string — NOT the browser's cryptic
 * "signal is aborted without reason" — so a caller that does `setErr(String(e))`
 * or `setErr(e.message)` surfaces something an operator can act on.
 *
 * Mirrors the server-side `FetchTimeoutError` in lib/azure/fetch-with-timeout.ts.
 */
export class ClientFetchTimeoutError extends Error {
  readonly timeoutMs: number;
  /** The call-site copy that was used, if any. */
  readonly hint?: string;
  constructor(timeoutMs: number, hint?: string) {
    super(
      `The request took longer than ${Math.round(timeoutMs / 1000)}s and timed out. `
      + (hint || DEFAULT_TIMEOUT_HINT),
    );
    this.name = 'ClientFetchTimeoutError';
    this.timeoutMs = timeoutMs;
    this.hint = hint;
  }
}

/**
 * The default second sentence — #3546, deploy-integrity.md R7.
 *
 * It used to read "This query can be heavier across multiple subscriptions —
 * retry, or narrow the window." on EVERY client timeout, app-wide. That is a
 * specific claim about a specific cause, and this class has established nothing
 * of the kind: it knows only that a request did not answer inside its budget.
 * Measured live on 2026-08-15 (#3546), a RisingWave `Materialize` — a single
 * pg-wire connect to ONE always-on Container App, with no subscription
 * enumeration anywhere in the path — surfaced exactly that sentence, and #3571
 * put the same wording on `SELECT 1 AS hello` against a scale-to-zero DuckDB
 * tier. Both readers were handed a cause that was not merely unproven, it was
 * irrelevant, and the real one (cold start / connect-phase reachability) was
 * never mentioned.
 *
 * What survives measurement is: the deadline elapsed; the server may or may not
 * still be working; nothing here proves the operation failed. A call site that
 * genuinely knows more passes `timeoutHint` and says so in its own words.
 */
export const DEFAULT_TIMEOUT_HINT =
  'That is all this establishes — the request may still be completing on the server, and this is not '
  + 'evidence that the operation failed. Retry; if it keeps timing out, check the surface\'s own status panel.';

/**
 * The cross-subscription copy, used ONLY when the call site opted into
 * {@link CROSS_SUB_FETCH_TIMEOUT_MS}. That budget exists for exactly one reason
 * (documented on the constant), so it is the one signal in this module that
 * licenses talking about subscription fan-out — and even then the sentence is
 * conditional, because the budget is what was established, not the fan-out.
 */
export const CROSS_SUB_TIMEOUT_HINT =
  'This call uses the cross-subscription budget, so it may be fanning out across every subscription you '
  + 'can see — retry, or narrow the window.';

/** Per-call transport options. A bare `number` still means "timeout in ms". */
export interface ClientFetchOptions {
  /** Per-request ceiling in ms. Defaults to {@link CLIENT_FETCH_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Call-site copy for the timeout message, replacing {@link DEFAULT_TIMEOUT_HINT}.
   * It must state something the CALL SITE actually knows — a scale-to-zero
   * backend, a cold pool, a known-heavy aggregation. Do not restate a guess as
   * a cause (R7); that is the defect this parameter exists to end.
   */
  timeoutHint?: string;
  /**
   * #3571 (deploy-integrity.md R6) — retry the request ONCE, transparently,
   * when the FIRST attempt times out. Opt-in and per-call-site, NOT a global
   * default: most callers want a genuinely-hung backend to fail fast and
   * visibly, and a blanket retry-on-timeout would double the wait before any
   * of them see an error. Set this ONLY where the call site knows a timeout is
   * commonly a cold start rather than a stuck request (e.g. a scale-to-zero
   * Container App) — the retry is skipped if the request body is not safely
   * re-sendable (see {@link isReSendableBody}), and the SECOND timeout (or any
   * non-timeout failure) still propagates to the caller unchanged. Never more
   * than one retry — a retry that cannot fail to eventually surface an error
   * is forbidden (deploy-integrity.md).
   */
  retryOnTimeoutOnce?: boolean;
  /**
   * Fired synchronously right before the retry attempt is issued — i.e. ONLY
   * when the first attempt itself timed out and a retry is about to run — so a
   * caller can render a "warming up" state during the retry window. Never
   * fired when the first attempt succeeds, fails for a non-timeout reason, or
   * when `retryOnTimeoutOnce` is not set.
   */
  onTimeoutRetry?: () => void;
}

/** Normalize the third argument, which historically was a bare `number`. */
function resolveOptions(opts?: number | ClientFetchOptions): {
  ms: number; hint?: string; retryOnTimeoutOnce?: boolean; onTimeoutRetry?: () => void;
} {
  if (typeof opts === 'number') {
    return {
      ms: opts,
      hint: opts === CROSS_SUB_FETCH_TIMEOUT_MS ? CROSS_SUB_TIMEOUT_HINT : undefined,
    };
  }
  const ms = opts?.timeoutMs ?? CLIENT_FETCH_TIMEOUT_MS;
  return {
    ms,
    hint: opts?.timeoutHint ?? (ms === CROSS_SUB_FETCH_TIMEOUT_MS ? CROSS_SUB_TIMEOUT_HINT : undefined),
    retryOnTimeoutOnce: opts?.retryOnTimeoutOnce,
    onTimeoutRetry: opts?.onTimeoutRetry,
  };
}

/**
 * Honest copy for a NON-JSON response from a first-party /api route. Behind the
 * deployment edge (Azure Front Door → Container Apps ingress) a route that
 * stalls past the origin-response timeout — or an edge/ingress failure — answers
 * with an HTML error page (`<!DOCTYPE html …>`), which callers must NEVER dump
 * into a MessageBar. Map the status to a clear gateway-timeout / unreachable
 * message instead; the raw body is deliberately not included.
 */
export function describeNonJsonResponse(status: number, service = 'The service'): string {
  if (status === 504) {
    return (
      `${service} did not answer before the gateway timed out (HTTP 504). ` +
      'The request may still be completing in the background — wait a moment, refresh, and check ' +
      'before retrying. If this keeps happening, check the Console app health/logs.'
    );
  }
  if (status === 502) {
    return (
      `${service} is unreachable through the gateway (HTTP 502 bad gateway). ` +
      'Retry; if it persists, confirm the Console app is running and healthy.'
    );
  }
  if (status === 503) {
    return `${service} is temporarily unavailable (HTTP 503). Retry in a moment.`;
  }
  return (
    `${service} returned an unexpected non-JSON response (HTTP ${status}). ` +
    'Retry; if it persists, check the Console logs.'
  );
}

/**
 * R16 — KNOWN-ROUTE TYPING. `input` is validated through `ValidateApiPath`, so
 * a string LITERAL naming a BFF route that does not exist fails to COMPILE:
 *
 *     clientFetch('/api/loom/workspaces')   // ok — app/api/loom/workspaces/route.ts
 *     clientFetch('/api/loom/workspacs')    // ERROR: No BFF route matches …
 *
 * Query strings and hashes are stripped before matching, and a dynamic segment
 * accepts any single path segment, so `'/api/items/x/versions?take=5'` is fine.
 * A path built from variables (`` `/api/items/${id}` ``, or a `string` handed
 * in) is a WIDE `string` to TypeScript and passes through unconstrained — that
 * is deliberate, not an oversight: narrowing it would break every computed URL
 * in the console. Those call sites are covered statically by the R17 guard,
 * `scripts/ci/check-known-client-routes.mjs`, which reads the literal PREFIX of
 * a template and matches it against the same generated map.
 *
 * The generic is on the function, not the parameter, so `S` infers from the
 * argument literal and the error is reported at the call site with the path in
 * the message.
 */
export async function clientFetch<S extends string>(
  input: ValidateApiPath<S> | URL,
  init?: RequestInit,
  // #3546 — accepts the historical bare `number` OR `{ timeoutMs, timeoutHint }`
  // so a call site can supply timeout copy that is true of ITS backend instead
  // of inheriting one sentence written for cross-subscription reads.
  opts: number | ClientFetchOptions = CLIENT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const { ms: timeoutMs, hint: timeoutHint, retryOnTimeoutOnce, onTimeoutRetry } = resolveOptions(opts);
  // `ValidateApiPath<S>` is a compile-time-only refinement of `string` (it is
  // either `S` itself or the `UnknownApiRoute` error object, which is
  // unreachable here because such a call does not compile). Widen once, at the
  // boundary, so the rest of the body keeps its plain `string | URL` typing.
  const target = input as string | URL;
  init = withItemHeader(target, init, globalThis.window?.location?.pathname);
  let res: Response;
  try {
    res = await rawFetch(target, init, timeoutMs, timeoutHint);
  } catch (err) {
    // #3571 — retry ONCE, and only when ALL THREE hold: the call site opted
    // in, the failure was genuinely OUR timeout (not a caller abort or a
    // network error), and the body can be safely re-sent (a one-shot stream
    // body is skipped rather than retried, same rule the post-refresh retry
    // below already follows). Anything else re-throws unchanged — a retry that
    // always fires regardless of cause is exactly the unbounded retry R6
    // forbids.
    if (retryOnTimeoutOnce && err instanceof ClientFetchTimeoutError && isReSendableBody(init)) {
      onTimeoutRetry?.();
      res = await rawFetch(target, init, timeoutMs, timeoutHint);
    } else {
      throw err;
    }
  }
  // SLIDING-SESSION RECOVERY: a 401 from a first-party /api route MAY mean the
  // encrypted loom_session cookie lapsed while the MSAL refresh token is still
  // alive. In that one case we transparently POST /api/auth/refresh ONCE to
  // re-slide the cookie, then retry the original request. Single retry, no loop.
  if (res.status !== 401) return res;
  const url = String(target);
  // Never refresh-retry the refresh route itself (would recurse), and honor a
  // one-shot guard so a still-401 after refresh surfaces to the caller.
  if (url.includes('/api/auth/refresh')) return res;
  // GATE ON A SESSION-EXPIRY SIGNAL, NOT ANY 401. The refresh-retry + top-level
  // reauth must fire ONLY when the 401 is the BFF SESSION gate lapsing
  // (`{error:'unauthenticated'}` from getSession()===null — the canonical shape
  // emitted by lib/auth feature-gate/dlz-gate — or `{reauth:true}` /
  // `{error:'session_expired'}`). It must NOT fire for an AUTHORIZATION 401 (a
  // backend RBAC/permission denial passed through) or an opaque non-JSON 401.
  // Otherwise a user holding a VALID 8h session cookie — e.g. a 401 served by a
  // console replica whose MSAL cache lacks their account, or a recurring authz
  // 401 that persists after re-login — would be yanked to /auth/sign-in, and
  // the module-level `_reauthInFlight` guard (reset on every reload) cannot
  // break a redirect loop across reloads. Peeking a CLONE leaves the original
  // 401 body intact for the caller's own error handling.
  if (!(await isSessionExpiry401(res))) return res;
  const outcome = await trySilentRefresh();
  if (outcome === 'reauth') {
    // MSAL refresh token gone/expired → interactive TOP-LEVEL redirect (never an
    // iframe). The page navigates away; return the original 401 in the meantime.
    triggerTopLevelReauth();
    return res;
  }
  if (outcome === 'ok') {
    // The silent refresh re-minted the cookie. Retry the ORIGINAL request once —
    // but ONLY when its body can be re-sent. A one-shot body (a `ReadableStream`,
    // or any body the first attempt already consumed) makes the retry's `fetch()`
    // throw "body already used", which would replace the honest 401 with a
    // confusing transport error and reject `clientFetch`. In that case SKIP the
    // retry and surface the original 401 so the caller's existing error handling
    // runs — and because the cookie is now fresh, the caller's NEXT request
    // succeeds. Callers pass JSON strings in practice, so the common path always
    // retries.
    if (isReSendableBody(init)) {
      return rawFetch(target, init, timeoutMs, timeoutHint);
    }
    return res;
  }
  // Refresh failed at the transport level (offline / timeout) — surface the
  // original 401 unchanged so the caller's existing error handling runs.
  return res;
}

/** One-shot outcome of the silent refresh attempt. */
type RefreshOutcome = 'ok' | 'reauth' | 'error';

/**
 * Whether `init.body` can be safely re-sent on the post-refresh retry. Passing
 * `init` (a plain object) to `fetch()` twice re-reads value bodies fresh each
 * time, so strings, `URLSearchParams`, `FormData`, `Blob`/`File`, `ArrayBuffer`,
 * and typed-array views are all re-sendable. A `ReadableStream` body (or any
 * body the first attempt already drained) can be read only ONCE — re-sending it
 * makes `fetch()` throw "body already used". We treat no-body as re-sendable and
 * anything not in the known-re-sendable set (i.e. streams) as NOT, so the retry
 * is skipped rather than throwing. Pure type inspection; never consumes the body.
 */
function isReSendableBody(init?: RequestInit): boolean {
  const body = init?.body;
  if (body == null) return true; // no body — always re-sendable
  if (typeof body === 'string') return true;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) return true;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true;
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) return true;
  // ReadableStream or any other one-shot/already-consumed body — NOT safe.
  return false;
}

/**
 * CONCURRENT-401 DEDUPE. A page firing N parallel /api fetches can take N
 * simultaneous session-expiry 401s; without coordination each would POST
 * /api/auth/refresh independently — a thundering herd that re-mints the cookie
 * N times and races the Set-Cookie writes. We memoize the single in-flight
 * refresh round-trip (mirrors the `_reauthInFlight` redirect guard) so all N
 * callers await ONE POST, then each retries its own original request. The
 * promise is cleared when the round-trip settles, so the next genuine lapse
 * starts a fresh refresh.
 */
let _refreshInFlight: Promise<RefreshOutcome> | null = null;

/**
 * POST /api/auth/refresh once (credentials included so the cookie travels),
 * de-duplicated across concurrent callers via `_refreshInFlight`. The first
 * caller starts the round-trip; concurrent callers share the same promise.
 * 200 → 'ok' (cookie re-minted); 401 {reauth:true} → 'reauth'; anything else /
 * transport failure → 'error'. Never throws.
 */
function trySilentRefresh(): Promise<RefreshOutcome> {
  if (_refreshInFlight) return _refreshInFlight;
  // doSilentRefresh never rejects (it catches internally), so this resolves and
  // the `.finally` always clears the in-flight slot — no stuck/locked state.
  _refreshInFlight = doSilentRefresh().finally(() => { _refreshInFlight = null; });
  return _refreshInFlight;
}

async function doSilentRefresh(): Promise<RefreshOutcome> {
  try {
    const r = await rawFetch('/api/auth/refresh', { method: 'POST' }, CLIENT_FETCH_TIMEOUT_MS);
    if (r.ok) return 'ok';
    if (r.status === 401) return 'reauth';
    return 'error';
  } catch {
    return 'error';
  }
}

/**
 * True ONLY when a 401 is the BFF SESSION gate lapsing — `getSession()===null`
 * (`{error:'unauthenticated'}`, the canonical body from lib/auth feature-gate /
 * dlz-gate), the refresh route's `{reauth:true}`, or an explicit
 * `{error:'session_expired'}`. An AUTHORIZATION 401 (a backend RBAC/permission
 * denial passed through) or any opaque / non-JSON / empty 401 returns FALSE so
 * it is surfaced to the caller WITHOUT a spurious silent-refresh + top-level
 * reauth — the failure mode that yanks a validly-signed-in user (e.g. a
 * cache-miss 401 from the wrong replica, or a recurring authz 401) to
 * /auth/sign-in. Reads a CLONE so the caller can still consume the original
 * response body. Never throws.
 */
async function isSessionExpiry401(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: unknown; reauth?: unknown } | null;
    if (!body || typeof body !== 'object') return false;
    if (body.reauth === true) return true;
    return body.error === 'unauthenticated' || body.error === 'session_expired';
  } catch {
    // Non-JSON / empty / unreadable 401 → treat as NOT a session lapse so an
    // opaque backend 401 never triggers reauth for a validly-signed-in user.
    return false;
  }
}

let _reauthInFlight = false;
/**
 * TOP-LEVEL navigation on an unauthenticated session-expiry 401. WHERE we send
 * the browser depends on whether this is a returning user (`reauthDestination`,
 * keyed on the identity-free `loom_seen` hint cookie):
 *
 *   - RETURNING user (hint present) → the BFF sign-in initiator `/auth/sign-in`,
 *     which 302s straight to AAD — seamless SSO, no extra click. NOT an iframe:
 *     SPA silent-iframe refresh is blocked by 3rd-party-cookie / refresh-token-
 *     in-the-browser limits (MSAL guidance).
 *   - FIRST-TIME / never-authenticated user (hint absent) → the `/welcome`
 *     landing surface, which shows BOTH "Sign in" and "Request access" and does
 *     NOT auto-forward to AAD. Without this, a first-time visitor was bounced to
 *     Entra before the Request-access affordance ever rendered.
 *
 * Guarded two ways: `_reauthInFlight` so concurrent 401s from a page's parallel
 * fetches don't stack multiple navigations; and a PRE-AUTH SURFACE check so a
 * 401 fired FROM a page whose whole job is to end an unauthenticated journey
 * never navigates away from it. That set is `/welcome` (bouncing it to itself
 * loops) and `/auth/blocked` (the #3334 circuit breaker's terminal page —
 * navigating to /auth/sign-in from there trips the breaker again and lands
 * straight back, a visible redirect ping-pong). On either surface the reauth is
 * a no-op and the page just renders its choice in place.
 */
function triggerTopLevelReauth(): void {
  if (typeof window === 'undefined') return;
  if (_reauthInFlight) return;
  const dest = reauthDestination(document.cookie);
  // Already on a terminal pre-auth surface → do nothing (break the redirect
  // loop; the page renders its own guidance and actions in place).
  if (isPreAuthSurface(window.location.pathname)) return;
  _reauthInFlight = true;
  window.location.assign(dest);
}

async function rawFetch(
  input: string | URL,
  init?: RequestInit,
  timeoutMs: number = CLIENT_FETCH_TIMEOUT_MS,
  timeoutHint?: string,
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);

  const callerSignal = init?.signal ?? undefined;
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  try {
    // `credentials:'include'` is placed BEFORE `...init` so it is the DEFAULT
    // yet a caller-supplied `credentials` still wins, and `signal` stays our
    // composed controller. This carries the encrypted `loom_session` cookie to
    // first-party /api BFF routes so `getSession()` authenticates the request
    // the same way a bare same-origin `fetch` does — without it, callers like
    // the Manage-hub linked-services/datasets/integration-runtime panels reach
    // the BFF unauthenticated at the deployment edge (Front Door /
    // NEXT_PUBLIC_API_BASE) and get a spurious 401 {error:'unauthenticated'}.
    // Same-origin first-party use only — no third-party cookie exposure.
    return await fetch(input, { credentials: 'include', ...init, signal: controller.signal });
  } catch (err) {
    // Relabel the timeout-driven abort. The browser surfaces an AbortError whose
    // message is "signal is aborted without reason" — useless to an operator.
    // Distinguish OUR timeout (timedOut flag) from a caller-driven abort
    // (component unmount): only the former becomes a friendly timeout error; a
    // caller abort re-throws unchanged so unmount cleanup behaves as before.
    if (timedOut && !callerSignal?.aborted) {
      throw new ClientFetchTimeoutError(timeoutMs, timeoutHint);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
