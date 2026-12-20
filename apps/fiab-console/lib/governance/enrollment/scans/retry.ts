/**
 * Bounded retry (DESIGN s5.5.5, deploy-integrity R6). Retries ONLY errors the classifier marks
 * retryable, at most `attempts` times, with capped jittered exponential backoff. Exhaustion
 * rethrows the LAST error so the caller records `failed`: a retry that cannot fail is forbidden.
 */
import { randomInt } from 'node:crypto';
import type { ClassifyContext } from './classify';
import { classifyScanError } from './classify';

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  /** DESIGN caps backoff at 15 min. */
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const DEFAULT_ATTEMPTS = 3;
const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function withRetry<T>(op: () => Promise<T>, ctx: ClassifyContext, o: RetryOptions = {}): Promise<T> {
  const attempts = o.attempts ?? DEFAULT_ATTEMPTS;
  const sleep = o.sleep ?? defaultSleep;
  const rnd = o.random ?? (() => randomInt(0, 1_000_000) / 1_000_000);
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await op();
    } catch (e) {
      last = e;
      if (!classifyScanError(e, ctx).retryable || i === attempts) throw e;
      const exp = Math.min(o.maxMs ?? 15 * 60_000, (o.baseMs ?? 2_000) * 2 ** (i - 1));
      await sleep(Math.round(exp * (0.5 + rnd() / 2)));
    }
  }
  throw last; // unreachable for attempts >= 1; keeps the function total
}
