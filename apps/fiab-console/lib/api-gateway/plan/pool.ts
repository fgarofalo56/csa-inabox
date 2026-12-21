/**
 * Pool plan contributor (W7-1, ADR-002 / ADR-005): turns a validated `modelPool` into the desired APIM resources.
 *
 *   backend (one per member, circuit breaker for breaker/preferential)  rank 200
 *   backendPool (breaker, preferential only)                             rank 300
 *   fragment `loom-pool-<slug>`                                          rank 400
 *   api `loom-pool-<slug>` + one operation per shape operation           rank 500 / 600
 *   apiPolicy                                                            rank 700
 *
 * Adds a contributor and two renderers to a registry; the engine (plan.ts / apply.ts / rollback.ts) is consumed,
 * not changed. The plan carries structured specs and facets, never XML (ADR-003).
 *
 * The pool is revalidated here with the same function that admitted it, so a deployment that became a batch
 * deployment or disappeared after the pool was created stops the plan instead of reaching the gateway.
 */
import type { DesiredResource } from '../types';
import { modelAudience, SHAPES } from '../shapes';
import { renderPoolApiPolicy, renderPoolFragment, type PoolApiPolicySpec, type PoolPolicySpec } from '../policy/pool';
import { PLANE_PREFIX, type TierCapabilities } from '../policy/common';
import { deploymentKey, validatePool } from '../pools/validate';
import type { BreakerPreset, DeploymentFacts, EndpointFacts, ModelPoolDoc } from '../pools/types';
import type { StepRegistry } from './registry';
import type { ApimCircuitBreakerRule } from './apim-plan-client';

export const POOL_CONTRIBUTOR_ID = 'pool';
export const POOL_FRAGMENT_RENDERER = 'pool-fragment';
export const POOL_API_POLICY_RENDERER = 'pool-api-policy';

export const poolApiId = (slug: string): string => `${PLANE_PREFIX}-pool-${slug}`;
export const poolBackendPoolId = (slug: string): string => `${PLANE_PREFIX}-bp-${slug}`;
export const poolMemberBackendId = (slug: string, endpointId: string): string => `${PLANE_PREFIX}-pm-${slug}-${endpointId.replace(/^ep-/, '').slice(0, 8)}`;

export interface PoolPlanInput {
  pool: ModelPoolDoc;
  /** `present` = build the pool, `absent` = remove what this plane created for it (the plan engine refuses anything it does not own). */
  mode?: 'present' | 'absent';
  endpoints: Record<string, EndpointFacts>;
  /** key: `${endpointId}|${deployment lower-case}` */
  deployments: Record<string, DeploymentFacts>;
  tier: TierCapabilities;
}

export function breakerRules(preset: BreakerPreset): ApimCircuitBreakerRule[] {
  return preset === 'throttling'
    ? [{ name: 'loom-throttle', failureCondition: { count: 1, interval: 'PT10S', statusCodeRanges: [{ min: 429, max: 429 }] }, tripDuration: 'PT10S', acceptRetryAfter: true }]
    : [{ name: 'loom-throttle-errors', failureCondition: { count: 3, interval: 'PT30S', statusCodeRanges: [{ min: 429, max: 429 }, { min: 500, max: 599 }] }, tripDuration: 'PT30S', acceptRetryAfter: true }];
}

const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return '-'; } };

export function poolDesired(input: PoolPlanInput): DesiredResource[] {
  const pool = input.pool;
  const shape = SHAPES[pool.shape];
  const slug = pool.slug;
  const apiId = poolApiId(slug);
  const mode = input.mode ?? 'present';
  const memberIds = pool.members.map((m) => poolMemberBackendId(slug, m.endpointId));
  const hasBackendPool = pool.routing !== 'linear';
  const absent = (resourceType: string, name: string): DesiredResource => ({ resourceType, name, mode: 'absent', facets: { removed: true }, payload: {} });

  if (mode === 'absent') {
    return [
      absent('apiPolicy', apiId),
      ...shape.operations.map((o) => absent('operation', `${apiId}/${o.id}`)),
      absent('api', apiId),
      absent('fragment', `${PLANE_PREFIX}-pool-${slug}`),
      ...(hasBackendPool ? [absent('backendPool', poolBackendPoolId(slug))] : []),
      ...memberIds.map((id) => absent('backend', id)),
    ];
  }

  const lookup = {
    endpoints: new Map(Object.entries(input.endpoints)),
    deployments: new Map(Object.entries(input.deployments)),
  };
  const v = validatePool(
    { displayName: pool.displayName, gatewayId: pool.gatewayId, routing: pool.routing, breakerPreset: pool.breakerPreset, publicName: pool.publicName,
      members: pool.members.map((m) => ({ endpointId: m.endpointId, deployment: m.deployment, weight: m.weight })) },
    lookup,
  );
  if (!v.ok) throw new Error(`Pool "${pool.displayName}" no longer validates: ${v.error}`);
  if (v.value.shape !== pool.shape) throw new Error(`Pool "${pool.displayName}" was created for the ${pool.shape} shape but its members now resolve to ${v.value.shape}.`);

  const cloud = Object.values(input.endpoints)[0]?.cloud ?? 'AzureCloud';
  const out: DesiredResource[] = [];
  const warnings = [...v.value.warnings];

  pool.members.forEach((m, i) => {
    const ep = input.endpoints[m.endpointId];
    const url = `${ep.baseUrl.replace(/\/+$/, '')}/${shape.apiPath}`;
    const withBreaker = pool.routing !== 'linear';
    out.push({
      resourceType: 'backend',
      name: memberIds[i],
      displayName: `${pool.displayName} - ${ep.displayName}`,
      facets: { host: hostOf(url), shape: pool.shape, circuitBreaker: withBreaker ? pool.breakerPreset : null },
      payload: {
        kind: 'single',
        url,
        title: `${pool.displayName} - ${ep.displayName}`,
        description: `Pool member written by CSA Loom for pool ${pool.displayName}.`,
        ...(withBreaker ? { circuitBreaker: { rules: breakerRules(pool.breakerPreset) } } : {}),
      },
    });
  });

  if (hasBackendPool) {
    const bpId = poolBackendPoolId(slug);
    out.push({
      resourceType: 'backendPool',
      name: bpId,
      displayName: `${pool.displayName} (pool)`,
      facets: {
        routing: pool.routing,
        members: memberIds,
        // weight/priority are what a reviewer must re-review: a change moves traffic.
        weights: pool.members.map((m) => m.weight),
        priorities: pool.routing === 'preferential' ? pool.members.map((m) => m.priority) : [],
      },
      payload: {
        kind: 'pool',
        title: `${pool.displayName} (pool)`,
        description: `Backend pool written by CSA Loom for pool ${pool.displayName}.`,
        members: pool.members.map((m, i) => ({
          name: memberIds[i],
          weight: m.weight,
          ...(pool.routing === 'preferential' ? { priority: m.priority } : {}),
        })),
      },
    });
  }

  const fragSpec: PoolPolicySpec = {
    slug, shape: pool.shape, gatewayId: pool.gatewayId, tier: input.tier,
    auth: { mode: 'managedIdentity', audience: modelAudience(cloud) },
    intake: { subscriptionKey: true },
    attribution: { model: pool.publicName },
    routing: pool.routing, breakerPreset: pool.breakerPreset,
    ...(hasBackendPool ? { backendPoolId: poolBackendPoolId(slug) } : {}),
    members: memberIds.map((backendId) => ({ backendId })),
  };
  const frag = renderPoolFragment(fragSpec);
  warnings.push(...frag.warnings);
  out.push({
    resourceType: 'fragment',
    name: `${PLANE_PREFIX}-pool-${slug}`,
    facets: frag.facets as DesiredResource['facets'],
    payload: { renderer: POOL_FRAGMENT_RENDERER, spec: fragSpec, description: `Pool ${pool.displayName}` },
    warnings,
  });

  out.push({
    resourceType: 'api',
    name: apiId,
    displayName: pool.displayName,
    facets: { path: `pools/${slug}/${shape.apiPath}`, shape: pool.shape, shapeVersion: shape.version },
    payload: {
      displayName: pool.displayName,
      path: `pools/${slug}/${shape.apiPath}`,
      protocols: ['https'],
      subscriptionRequired: true,
      description: `Model pool ${pool.displayName} (${pool.routing}). Written by CSA Loom.`,
    },
  });
  for (const o of shape.operations) {
    out.push({
      resourceType: 'operation',
      name: `${apiId}/${o.id}`,
      displayName: o.displayName,
      facets: { method: o.method, urlTemplate: o.urlTemplate },
      payload: {
        displayName: o.displayName, method: o.method, urlTemplate: o.urlTemplate, description: o.description,
        templateParameters: o.templateParameters.map((name) => ({ name, type: 'string', required: true })),
      },
    });
  }

  const polSpec: PoolApiPolicySpec = {
    slug, gatewayId: pool.gatewayId, routing: pool.routing, breakerPreset: pool.breakerPreset,
    members: memberIds.map((backendId) => ({ backendId })),
  };
  const pol = renderPoolApiPolicy(polSpec);
  out.push({
    resourceType: 'apiPolicy',
    name: apiId,
    facets: pol.facets as DesiredResource['facets'],
    payload: { renderer: POOL_API_POLICY_RENDERER, spec: polSpec },
  });
  return out;
}

const registered = new WeakSet<StepRegistry>();

/** Register the pool contributor and renderers once per registry (a second call is a no-op, never a duplicate-registration throw). */
export function registerPoolPlan(registry: StepRegistry): void {
  if (registered.has(registry)) return;
  registry.registerContributor({ id: POOL_CONTRIBUTOR_ID, contribute: (input) => poolDesired(input as PoolPlanInput) });
  registry.registerRenderer(POOL_FRAGMENT_RENDERER, (spec: PoolPolicySpec) => renderPoolFragment(spec));
  registry.registerRenderer(POOL_API_POLICY_RENDERER, (spec: PoolApiPolicySpec) => renderPoolApiPolicy(spec));
  registered.add(registry);
}

export { deploymentKey };
