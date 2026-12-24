/** The subscriptions of one owner in API Management, by the prefix of their ids. */
import { APIM_API, ApimError, apimBase, pagedGet, shapeSubscription, type ApimSubscriptionSummary } from './apim-client';
import { stripArmBase } from './cloud-endpoints';

/** Every subscription whose id starts with `prefix`. Throws when APIM did not return the whole list. */
export async function listSubscriptionsWithPrefix(prefix: string): Promise<ApimSubscriptionSummary[]> {
  if (!/^[\w-]+$/.test(prefix)) throw new Error('A subscription id prefix has only letters, digits, "_" and "-".');
  const filter = encodeURIComponent(`startswith(name,'${prefix}')`);
  const r = await pagedGet(stripArmBase(apimBase()), `/subscriptions?$filter=${filter}`, APIM_API);
  if (!r.complete) throw new ApimError(502, null, `API Management returned only part of the subscription list: ${r.error}`);
  return r.items.map(shapeSubscription).filter((s) => String(s.name ?? '').startsWith(prefix));
}
