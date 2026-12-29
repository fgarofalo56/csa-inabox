/**
 * Only the Loom Console may call this service. Other workloads share its network, so the
 * deployment gives it a key of its own (LOOM_CALLER_KEY) that the Console also works out.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s) => createHash('sha256').update(String(s ?? '')).digest();

/** The refusal for a request, or null. */
export function refuseCaller(presented, key = process.env.LOOM_CALLER_KEY) {
  const expected = (key || '').trim();
  if (!expected) {
    return { status: 503, body: { ok: false, code: 'caller_not_verified', error: 'This service has no LOOM_CALLER_KEY, so it cannot check its caller and does nothing. The deployment sets it.' } };
  }
  if (timingSafeEqual(digest(presented), digest(expected))) return null;
  return { status: 401, body: { ok: false, code: 'caller_not_verified', error: 'This service answers only the Loom Console.' } };
}
