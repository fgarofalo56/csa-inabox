/**
 * matchPrice (W4-4): which price row applies to a deployment on a date.
 *
 * Applicability: a deployment type containing "Provisioned" is billed per PTU hour and matches only
 * `ptu` rows; every other type is billed per token and matches only `token` rows. Cloud must be
 * equal: a Commercial row is never applied to a Government endpoint.
 * Precedence among applicable rows: exact model beats `*`; then an admin-recorded version beats a
 * seed row; then the latest `effectiveFrom` on or before the date; then the lowest id. When the top
 * two rows are indistinguishable on all of those and disagree on price, `tie` is true.
 */
import type { GatewayCloud } from '../registry/types';
import type { Billing, PriceRow } from './types';

export interface PriceQuery {
  cloud: GatewayCloud;
  model: string | undefined;
  deploymentType: string | undefined;
  /** YYYY-MM-DD */
  at: string;
}

export type MatchResult =
  | { ok: true; price: PriceRow; tie: boolean }
  | { ok: false; reason: 'no-price' };

export const billingFor = (deploymentType: string): Billing => (/provisioned/i.test(deploymentType) ? 'ptu' : 'token');

const spec = (r: PriceRow, model: string): number => (r.model === '*' ? 0 : r.model.toLowerCase() === model.toLowerCase() ? 1 : -1);
const sameAmount = (a: PriceRow, b: PriceRow) => a.inputPer1M === b.inputPer1M && a.outputPer1M === b.outputPer1M && a.ptuPerHour === b.ptuPerHour;

export function matchPrice(rows: PriceRow[], q: PriceQuery): MatchResult {
  if (!q.deploymentType) return { ok: false, reason: 'no-price' };
  const dep = q.deploymentType.toLowerCase();
  const billing = billingFor(q.deploymentType);
  const model = q.model ?? '';
  const hits = rows
    .filter((r) => r.cloud === q.cloud && r.billing === billing && r.deploymentType.toLowerCase() === dep
      && r.effectiveFrom <= q.at && (model ? spec(r, model) >= 0 : r.model === '*'))
    .sort((a, b) =>
      spec(b, model) - spec(a, model)
      || Number(b.layer === 'admin') - Number(a.layer === 'admin')
      || b.effectiveFrom.localeCompare(a.effectiveFrom)
      || a.id.localeCompare(b.id));
  const top = hits[0];
  if (!top) return { ok: false, reason: 'no-price' };
  const next = hits[1];
  const tie = !!next && spec(next, model) === spec(top, model) && next.layer === top.layer && next.effectiveFrom === top.effectiveFrom && !sameAmount(next, top);
  return { ok: true, price: top, tie };
}
