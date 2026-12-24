/**
 * One request at a time per shared object, on every replica of the Console.
 *
 * The record of an object's creator is state of an item, and the items live in
 * different partitions, so no single write can make sure that only one item
 * records it. A claim can: Cosmos accepts one document with this id and answers
 * 409 to every other create.
 *
 * A claim is held while the object is created and recorded, then dropped. One
 * that a stopped replica left behind is taken over once it is too old, also when
 * the container does not expire its documents. When the store cannot be
 * reached nothing is claimed and the call fails.
 */
import { createHash } from 'node:crypto';
import { logSafeError } from '@/lib/util/log-safe';
import { rateLimitsContainer } from './cosmos-client';

/** Longer than any request that holds a claim. */
const CLAIM_SECONDS = 600;

export type Claimed<T> = { busy: true } | { busy: false; value: T };

interface ClaimDoc { id: string; key: string; ttl: number }

/** Take over a claim that is too old, under the etag of that claim. Null when it is not, or when another request did. */
async function replaceExpired(claims: Awaited<ReturnType<typeof rateLimitsContainer>>, doc: ClaimDoc): Promise<string | null> {
  const held = claims.item(doc.id, doc.key);
  try {
    const { resource } = await held.read<ClaimDoc & { _ts: number; _etag: string }>();
    // `_ts` is when Cosmos wrote the claim, in seconds.
    if (!resource || Date.now() / 1000 - resource._ts <= CLAIM_SECONDS) return null;
    return (await held.replace(doc, { accessCondition: { type: 'IfMatch', condition: resource._etag } })).resource?._etag ?? null;
  } catch (e) {
    // Dropped or replaced since the read.
    if ([404, 412].includes((e as { code?: number })?.code ?? 0)) return null;
    throw e;
  }
}

/** Run `work` while this request holds the claim on `ref`; `busy` when another request holds it. */
export async function withObjectClaim<T>(ref: string, work: () => Promise<T>): Promise<Claimed<T>> {
  const claims = await rateLimitsContainer();
  // The name of an object can hold characters that a document id cannot.
  const id = `object-claim:${createHash('sha256').update(ref).digest('hex')}`;
  const doc: ClaimDoc = { id, key: id, ttl: CLAIM_SECONDS };
  let etag: string | null | undefined;
  try {
    etag = (await claims.items.create<ClaimDoc>(doc)).resource?._etag;
  } catch (e) {
    if ((e as { code?: number })?.code !== 409) throw e;
    etag = await replaceExpired(claims, doc);
    if (!etag) return { busy: true };
  }
  try {
    return { busy: false, value: await work() };
  } finally {
    // Only this claim: after it expired, the document can be another request's.
    await claims.item(id, id).delete(etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : undefined)
      .catch((e) => console.warn('[object-claims] a claim was not dropped and holds until it expires:', logSafeError(e)));
  }
}
