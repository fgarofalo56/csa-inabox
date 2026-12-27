/**
 * One request at a time per shared object, on every replica of the Console.
 *
 * The record of an object's creator is state of an item, and the items live in
 * different partitions, so no single write can make sure that only one item
 * records it. A claim can: Cosmos accepts one document with this id and answers
 * 409 to every other create.
 *
 * A claim is held while the object is created and recorded, then dropped. It is
 * short and renewed while the work goes on. So one that a stopped replica left
 * behind is soon taken over, also when the container does not expire its
 * documents. When the store cannot be reached nothing is claimed and the call fails.
 *
 * Work that took too long can lose its claim to another request. So it asks for
 * the claim again right before it writes, and writes nothing once it is gone.
 */
import { createHash, randomUUID } from 'node:crypto';
import { logSafeError } from '@/lib/util/log-safe';
import { rateLimitsContainer } from './cosmos-client';

/** A claim that was not renewed for this long is free. Three renewals fit in it. */
const CLAIM_SECONDS = 60;
const RENEW_MS = 15_000;

export type Claimed<T> = { busy: true } | { busy: false; value: T };
/** Renews the claim, and throws when another request has it. For the line before a write. */
export type StillHeld = () => Promise<void>;

interface ClaimDoc { id: string; key: string; ttl: number; owner: string }

/** The claim went to another request before the work wrote anything. */
class ClaimLostError extends Error {
  constructor(readonly owner: string) { super('Another request took over while this one was still at work, so nothing was written.'); }
}

/** Take over a claim that is too old, or one this request wrote itself, under the etag of that claim. Null when another request holds it. */
async function replaceExpired(claims: Awaited<ReturnType<typeof rateLimitsContainer>>, doc: ClaimDoc): Promise<string | null> {
  const held = claims.item(doc.id, doc.key);
  try {
    const { resource } = await held.read<ClaimDoc & { _ts: number; _etag: string }>();
    // `_ts` is when Cosmos wrote the claim, in seconds.
    if (!resource) return null;
    // The answer to the create was lost, and the client sent it again.
    if (resource.owner === doc.owner) return resource._etag;
    if (Date.now() / 1000 - resource._ts <= CLAIM_SECONDS) return null;
    return (await held.replace(doc, { accessCondition: { type: 'IfMatch', condition: resource._etag } })).resource?._etag ?? null;
  } catch (e) {
    // Dropped or replaced since the read.
    if ([404, 412].includes((e as { code?: number })?.code ?? 0)) return null;
    throw e;
  }
}

/**
 * Run `work` while this request holds the claim on `ref`; `busy` when another
 * request holds it, or took it before `work` got past its `await held()`.
 */
export async function withObjectClaim<T>(ref: string, work: (held: StillHeld) => Promise<T>): Promise<Claimed<T>> {
  const claims = await rateLimitsContainer();
  // The name of an object can hold characters that a document id cannot.
  const id = `object-claim:${createHash('sha256').update(ref).digest('hex')}`;
  const doc: ClaimDoc = { id, key: id, ttl: CLAIM_SECONDS, owner: randomUUID() };
  let renewedAt = Date.now();
  let etag: string | null | undefined;
  try {
    etag = (await claims.items.create<ClaimDoc>(doc)).resource?._etag;
  } catch (e) {
    if ((e as { code?: number })?.code !== 409) throw e;
    etag = await replaceExpired(claims, doc);
    if (!etag) return { busy: true };
  }
  let lost = false;
  const write = async () => {
    const { resource } = await claims.item(id, id).replace<ClaimDoc>(doc, etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : undefined);
    etag = resource?._etag ?? etag;
  };
  /** Write the claim again. False when it is another request's, or was not renewed for so long that it can be. */
  const renew = async (): Promise<boolean> => {
    if (lost) return false;
    const at = Date.now();
    try {
      await write().catch(async (e) => {
        if ((e as { code?: number })?.code !== 412) throw e;
        // Another request's, or this one's: then the answer to the last renewal was lost.
        const { resource } = await claims.item(id, id).read<ClaimDoc & { _etag: string }>();
        if (resource?.owner !== doc.owner) throw e;
        etag = resource._etag;
        await write();
      });
      renewedAt = at;
      return true;
    } catch (e) {
      lost = [404, 412].includes((e as { code?: number })?.code ?? 0);
      console.warn('[object-claims] a claim was not renewed:', logSafeError(e));
      return !lost && Date.now() - renewedAt < CLAIM_SECONDS * 1000 - RENEW_MS;
    }
  };
  let renewal: Promise<boolean> = Promise.resolve(true);
  const renewNext = () => { renewal = renewal.then(renew); return renewal; };
  const timer = setInterval(renewNext, RENEW_MS);
  timer.unref?.();
  try {
    return { busy: false, value: await work(async () => { if (!(await renewNext())) throw new ClaimLostError(doc.owner); }) };
  } catch (e) {
    if (e instanceof ClaimLostError && e.owner === doc.owner) return { busy: true };
    throw e;
  } finally {
    clearInterval(timer);
    await renewal;
    // Only this claim: after it expired, the document can be another request's.
    if (!lost) await claims.item(id, id).delete(etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : undefined)
      .catch((e) => console.warn('[object-claims] a claim was not dropped and holds until it expires:', logSafeError(e)));
  }
}
