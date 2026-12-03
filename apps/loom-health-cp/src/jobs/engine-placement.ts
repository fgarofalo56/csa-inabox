// Where tenant engines run (#5627). The stamp AKS has an autoscaling `engines` user pool (modules/health/aks.bicep). The
// pool's label and taint are produced by ONE bicep constant and reach this service as two env vars; this file is the only
// place that turns them into pod scheduling fields, so no renderer carries a transcribed label or toleration.
//
// A stamp WITHOUT the pool emits neither variable, and then no nodeSelector and no toleration are rendered: a selector for
// a label no node carries would leave every engine Pending, which is worse than sharing the system pool.

import { createHash } from 'node:crypto';
import { ConfigError } from '../config.js';

export const ENGINE_NODE_LABEL_ENV = 'LOOM_HEALTH_CP_ENGINE_NODE_LABEL';
export const ENGINE_NODE_TAINT_ENV = 'LOOM_HEALTH_CP_ENGINE_NODE_TAINT';

export interface EngineToleration {
  key: string;
  operator: 'Equal';
  value: string;
  effect: 'NoSchedule' | 'PreferNoSchedule' | 'NoExecute';
}

export interface EnginePlacement {
  /** `{ <key>: <value> }` the engine pods select. */
  nodeSelector: Record<string, string>;
  /** Empty when the pool is not tainted. */
  tolerations: EngineToleration[];
}

const LABEL = /^([A-Za-z0-9][A-Za-z0-9._/-]{0,62})=([A-Za-z0-9][A-Za-z0-9._-]{0,62})$/;
const TAINT = /^([A-Za-z0-9][A-Za-z0-9._/-]{0,62})=([A-Za-z0-9._-]{0,63}):(NoSchedule|PreferNoSchedule|NoExecute)$/;

/** Empty label = no engines pool = undefined (engines schedule anywhere, as before). A taint without a label is refused. */
export function loadEnginePlacement(env: NodeJS.ProcessEnv = process.env): EnginePlacement | undefined {
  const label = (env[ENGINE_NODE_LABEL_ENV] ?? '').trim();
  const taint = (env[ENGINE_NODE_TAINT_ENV] ?? '').trim();
  if (!label) {
    if (taint) throw new ConfigError(`${ENGINE_NODE_TAINT_ENV} is set without ${ENGINE_NODE_LABEL_ENV}`);
    return undefined;
  }
  const l = LABEL.exec(label);
  if (!l) throw new ConfigError(`${ENGINE_NODE_LABEL_ENV} must be <key>=<value>`);
  const tolerations: EngineToleration[] = [];
  if (taint) {
    const t = TAINT.exec(taint);
    if (!t) throw new ConfigError(`${ENGINE_NODE_TAINT_ENV} must be <key>=<value>:<NoSchedule|PreferNoSchedule|NoExecute>`);
    tolerations.push({ key: t[1] as string, operator: 'Equal', value: t[2] as string, effect: t[3] as EngineToleration['effect'] });
  }
  return { nodeSelector: { [l[1] as string]: l[2] as string }, tolerations };
}

/** Spread into every engine pod spec. `{}` when the stamp has no engines pool. */
export function podPlacement(p: EnginePlacement | undefined): Record<string, unknown> {
  if (!p) return {};
  return { nodeSelector: { ...p.nodeSelector }, ...(p.tolerations.length > 0 ? { tolerations: p.tolerations.map((t) => ({ ...t })) } : {}) };
}

/**
 * Revision term for a placement: 'none' without a pool, else sha256 of exactly what podPlacement renders. It is hashed into the FHIR
 * revision and written as the `loom.health/placement` annotation on the DICOM gateway Deployment, so a placement change makes every
 * running engine stale and the reconcilers re-apply it (#5627). Without it a placement-only deploy read as `config.unchanged`.
 */
export function placementTerm(p: EnginePlacement | undefined): string {
  if (!p) return 'none';
  return createHash('sha256').update(JSON.stringify(podPlacement(p))).digest('hex');
}

export const ANN_PLACEMENT = 'loom.health/placement';
