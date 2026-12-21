/**
 * API Gateway Plane - model pool types (W7-1, ADR-005 / Architecture section 10).
 *
 * A pool is ONE API on ONE gateway serving ONE vendor through ONE shape, over one pool model (the public
 * model name callers request) whose members are deployments on registered endpoints. This release supports
 * exactly one pool model per pool (see validate.ts); a second model is a second pool.
 */
import type { ApiplaneDoc } from '../types';
import type { ApiShape } from '../shapes/types';

/**
 * breaker       APIM backend pool, members weighted, circuit breaker on every member (balanced routing).
 * preferential  APIM backend pool, PTU members priority 1, pay-as-you-go priority 2 (PTU first), breakers.
 * linear        policy-selected members tried in order, no breakers, at most 10 attempts.
 */
export type PoolRouting = 'breaker' | 'preferential' | 'linear';

/** `throttling` trips on 429 only; `throttlingAndErrors` also trips on 5xx (architecture section 10). */
export type BreakerPreset = 'throttling' | 'throttlingAndErrors';

/** Capacity type read from the deployment SKU. `unknown` = the SKU was not observed (key-registered endpoint). */
export type CapacityType = 'ptu' | 'standard' | 'unknown';

export interface PoolMember {
  endpointId: string;
  /** Deployment name on that endpoint. Every member of a pool carries the same name (the pool model's public name). */
  deployment: string;
  /** Lower = tried first. Preferential: derived from capacity (PTU 1, other 2); linear: list order. Ignored by breaker. */
  priority: number;
  /** Relative share inside one priority tier (breaker and preferential). 1..100. */
  weight: number;
  capacity: CapacityType;
}

export interface ModelPoolDoc extends ApiplaneDoc {
  docType: 'modelPool';
  kind: 'modelPool';
  displayName: string;
  /** Lower-case slug; names every APIM object the pool owns (`loom-pool-<slug>`, `loom-bp-<slug>`, ...). */
  slug: string;
  gatewayId: string;
  shape: ApiShape;
  routing: PoolRouting;
  breakerPreset: BreakerPreset;
  /** The public model name callers request; also the deployment name every member carries. */
  publicName: string;
  members: PoolMember[];
  /** "<type>:<name>" ids a plan of this pool created; only these may ever be deleted. */
  ownership: string[];
  appliedVersion: number;
  /** Set when an apply of this pool's plan succeeded. */
  publishedAt?: string;
  _etag?: string;
  createdAt: string;
  createdBy: string;
}

/** The deployment facts validation needs; read from `observedModelDeployment` documents. */
export interface DeploymentFacts {
  endpointId: string;
  name: string;
  skuName?: string;
  model?: string;
  format?: string;
}

/** The endpoint facts validation needs; read from `modelEndpoint` documents. */
export interface EndpointFacts {
  id: string;
  displayName: string;
  host: string;
  baseUrl: string;
  auth: 'entra' | 'key';
  cloud: 'AzureCloud' | 'AzureUSGovernment' | 'AzureDOD';
  /** Key endpoints declare deployment names only (no SKU observed). */
  declaredDeployments?: string[];
}

export const POOL_LIMITS = {
  /** Linear pools are policy-selected, one attempt per member (architecture section 10). */
  linearMaxMembers: 10,
  /** APIM backend pool member ceiling. */
  backendPoolMaxMembers: 30,
  minMembers: 2,
  maxWeight: 100,
} as const;
