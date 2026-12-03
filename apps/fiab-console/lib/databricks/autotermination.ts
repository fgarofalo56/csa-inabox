/**
 * Server-side auto-termination floor/ceiling for every Loom-created Databricks
 * cluster (#5613). Databricks treats `autotermination_minutes: 0` (or absent on
 * some paths) as "never terminate" — an immortal cluster billing 24/7. The BFF
 * never trusts the client for this value.
 *
 * Missing, non-numeric, or <= 0  -> DEFAULT (30)
 * Otherwise                      -> clamped to [MIN, MAX] (10..120), rounded.
 */
export const AUTOTERM_MIN_MINUTES = 10;
export const AUTOTERM_MAX_MINUTES = 120;
export const AUTOTERM_DEFAULT_MINUTES = 30;

export function clampAutotermination(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return AUTOTERM_DEFAULT_MINUTES;
  return Math.min(AUTOTERM_MAX_MINUTES, Math.max(AUTOTERM_MIN_MINUTES, Math.round(n)));
}
