/**
 * The Prices tab date filter: for each (cloud, model, deployment type) the row in force on a date.
 * Same rank as matchPrice: an admin-recorded version first, then the latest effectiveFrom, then the lowest id.
 */
import type { PriceRow } from './types';

const outranks = (a: PriceRow, b: PriceRow): boolean =>
  a.layer !== b.layer ? a.layer === 'admin'
    : a.effectiveFrom !== b.effectiveFrom ? a.effectiveFrom > b.effectiveFrom
      : a.id < b.id;

export function pricesInForce(rows: PriceRow[], at: string): PriceRow[] {
  const best = new Map<string, PriceRow>();
  for (const r of rows) {
    if (r.effectiveFrom > at) continue;
    const key = `${r.cloud}|${r.model.toLowerCase()}|${r.deploymentType.toLowerCase()}`;
    const cur = best.get(key);
    if (!cur || outranks(r, cur)) best.set(key, r);
  }
  return [...best.values()].sort((a, b) => a.model.localeCompare(b.model) || a.deploymentType.localeCompare(b.deploymentType) || a.cloud.localeCompare(b.cloud));
}
