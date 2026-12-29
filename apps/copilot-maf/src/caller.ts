/**
 * This service acts as the user named in `x-user-oid`, so it must know that the Console
 * named them. Both hold LOOM_INTERNAL_TOKEN; any other workload on the network does not.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s: string) => createHash('sha256').update(s, 'utf-8').digest();

/** The refusal for a request, or null. */
export function refuseCaller(
  presented: string | string[] | undefined,
  token = process.env.LOOM_INTERNAL_TOKEN,
): { status: number; error: string } | null {
  if (!token) return { status: 503, error: 'LOOM_INTERNAL_TOKEN is not set on this service, so it cannot check its caller.' };
  if (typeof presented === 'string' && timingSafeEqual(digest(presented), digest(token))) return null;
  return { status: 401, error: 'This service answers only the Loom Console.' };
}
