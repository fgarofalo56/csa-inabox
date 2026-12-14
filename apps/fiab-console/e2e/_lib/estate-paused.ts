/**
 * Estate-pause recognition for the synthetic monitor (#5691).
 *
 * While the estate is PAUSED the synthetic journeys that need paused compute (the
 * Synapse SQL pool behind J4) cannot succeed, and failing them every 15 minutes only
 * files noise on the tracking issue. They are reported as SKIPPED with the reason
 * "estate paused, not evaluated" - never as a pass, and never as a fail.
 *
 * Erasable TypeScript only (no enums/namespaces) so `node --test` can import it directly.
 */

/** Estate states in which paused compute is expected to be unavailable. */
const PAUSED_STATES = new Set(['PAUSING', 'PAUSED']);

/** The `/api/admin/estate/state` body: true only for an explicit PAUSING/PAUSED state. */
export function estatePausedFromState(body: unknown): boolean {
  const state = (body as { state?: unknown } | null)?.state;
  return typeof state === 'string' && PAUSED_STATES.has(state);
}

/**
 * A journey call that failed because the console's wake guard refused (lib/estate/
 * estate-wake-guard.ts: code ESTATE_PAUSED, 409 from the run routes). Requires the code
 * or the explicit flag; free text alone is not enough to excuse a failure.
 */
export function estatePausedFromFailure(body: unknown): boolean {
  const b = body as { code?: unknown; estatePaused?: unknown } | null;
  return b?.code === 'ESTATE_PAUSED' || b?.estatePaused === true;
}

export const ESTATE_PAUSED_NOTE = 'estate paused, not evaluated';
