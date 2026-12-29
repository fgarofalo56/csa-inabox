/**
 * Estate-pause recognition for the synthetic monitor (#5691).
 *
 * While the estate is PAUSED the synthetic journeys that need paused compute (the
 * Synapse SQL pool behind J4) cannot succeed, and failing them every 15 minutes only
 * files noise on the tracking issue. They are reported as SKIPPED with the reason
 * "estate paused, not evaluated" - never as a pass, and never as a fail.
 *
 * A paused warehouse is excused only when BOTH hold: the console's own pause record says the
 * estate is PAUSING/PAUSED, and the failure is the paused-compute refusal itself. The record
 * is the source of "on purpose"; the 409 text alone never is.
 *
 * Pure functions, unit-tested in lib/estate/__tests__/estate-paused-recognition.test.ts.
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

/** What the pause record said. `unknown` never excuses a failure. */
export interface EstatePauseReading {
  kind: 'paused' | 'not-paused' | 'unknown';
  note: string;
}

/** Interpret a `GET /api/estate/paused` answer (the pause record, one Cosmos point read). */
export function readPauseRecord(status: number, body: unknown): EstatePauseReading {
  const b = body as { ok?: unknown; paused?: unknown; state?: unknown } | null;
  if (status !== 200 || b?.ok !== true || typeof b.paused !== 'boolean') {
    return { kind: 'unknown', note: `estate pause state unknown (/api/estate/paused answered ${status})` };
  }
  if (!b.paused) return { kind: 'not-paused', note: 'the pause record does not say the estate is paused' };
  return estatePausedFromState(b)
    ? { kind: 'paused', note: `pause record state=${String(b.state)}` }
    : { kind: 'not-paused', note: `pause record state=${String(b.state)}` };
}

/** Dedicated SQL pool states the warehouse query route refuses that a pause produces. */
const PAUSED_POOL_STATES = new Set(['Paused', 'Pausing']);

export interface WarehouseVerdict {
  /** `other` = not a case decided here; the caller applies its ordinary gate rules. */
  outcome: 'pass' | 'gate' | 'fail' | 'other';
  note: string;
}

/**
 * Verdict for `POST /api/warehouse/query`. Every 409 is decided here, never by the text gates.
 *
 * `poolPausesWhenIdle` is the deployment's own statement that it keeps the pool
 * paused to save cost. Without it, a paused pool in a running estate is a failure.
 */
export function classifyWarehouseQuery(
  status: number, body: unknown, estate: EstatePauseReading, poolPausesWhenIdle = false,
): WarehouseVerdict {
  const shown = JSON.stringify(body ?? '').slice(0, 200);
  if (status >= 200 && status < 300) return { outcome: 'pass', note: `query ${status}: ${shown}` };
  if (status !== 409) return { outcome: 'other', note: shown };
  // The console's wake guard refusing is itself a read of the pause record.
  if (estatePausedFromFailure(body)) {
    return { outcome: 'gate', note: `${ESTATE_PAUSED_NOTE} (console wake guard refused: ${shown})` };
  }
  const pool = (body as { state?: unknown } | null)?.state;
  if (typeof pool === 'string' && PAUSED_POOL_STATES.has(pool)) {
    if (estate.kind === 'paused') {
      return { outcome: 'gate', note: `${ESTATE_PAUSED_NOTE}: SQL pool is ${pool} and ${estate.note}` };
    }
    if (poolPausesWhenIdle) {
      return { outcome: 'gate', note: `SQL pool is ${pool}: this deployment keeps it paused when idle` };
    }
    return { outcome: 'fail', note: `SQL pool is ${pool} but ${estate.note}; query 409: ${shown}` };
  }
  return { outcome: 'fail', note: `query 409: ${shown}` };
}
