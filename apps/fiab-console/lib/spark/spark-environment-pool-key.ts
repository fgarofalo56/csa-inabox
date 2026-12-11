/**
 * Warm-pool group keys for lib/azure/spark-session-pool.ts, split out of that
 * size-capped module (#5614). Pure string functions — no I/O.
 */

import type { LivyKind } from '@/lib/azure/synapse-livy-client';
import type { SparkPoolBackend } from '@/lib/azure/spark-session-pool';

/**
 * The warm-pool group a session belongs to.
 *
 * #5614 — a session that carries an attached Spark environment (its published
 * Spark conf + `spark.jars`, applied at session create) is keyed by the
 * environment id DELIBERATELY, on top of the sizing fingerprint: a blank warm
 * session must never be handed to a run that expects the environment, and an
 * environment session must never serve a run that does not. The environment's
 * conf is already inside `sizingKey`; the explicit `|env:` segment keeps two
 * environments with identical conf apart too, and lets refill recognise an
 * environment group whose sizing it does not know (see refillPool).
 *
 * COST, disclosed: every distinct environment is its own group, so the FIRST
 * run of an environment-bearing notebook cold-starts (2-4 min on Synapse) and
 * only later runs are warm — and each such group the sweeper keeps at `min`
 * holds its own idle session(s), i.e. extra vCores per environment in use.
 */
export function groupKey(backend: SparkPoolBackend, poolName: string, kind: LivyKind, sizingKey: string, environmentId?: string): string {
  const base = `${backend}|${poolName}|${kind}|${sizingKey}`;
  return environmentId ? `${base}|env:${environmentId}` : base;
}

/** The environment id encoded in a group key by {@link groupKey}, if any. */
export function environmentIdFromGroupKey(key: string): string | undefined {
  // Ids are `[A-Za-z0-9:_-]`; a sizingKey always ends in `}`, so a conf VALUE
  // containing "|env:" cannot be mistaken for this segment.
  const m = /\|env:([A-Za-z0-9:_-]+)$/.exec(key);
  return m ? m[1] : undefined;
}
