/**
 * Pool service (W7-1): create, list, read, remove and PLAN pools. Orchestration over injected ports so the
 * routes and the tests share one implementation.
 *
 * Nothing here writes to Azure. A pool becomes gateway objects only through a reviewed plan that the shared
 * apply engine executes (plan/apply.ts); this module stops at `createPlan`, which reads the gateway and stores
 * the plan.
 */
import { createHash } from 'node:crypto';
import { buildApiplaneAuditRecord } from '../audit';
import { PolicyRenderError } from '../policy/common';
import { createPlan } from '../plan/plan';
import { environmentFingerprint } from '../plan/digest';
import { apply as applyPlan, type EngineDeps } from '../plan/apply';
import type { ApimClientLike, StepRegistry } from '../plan/registry';
import { POOL_CONTRIBUTOR_ID, registerPoolPlan, type PoolPlanInput } from '../plan/pool';
import type { Actor, ServiceResult } from '../registry/gateway-service';
import type { ModelEndpointDoc, ObservedModelDeploymentDoc } from '../registry/endpoints';
import type { GatewayDoc } from '../registry/types';
import type { ApiplaneAuditRecord, ApiplaneRepo, PlanDoc, RunDoc } from '../types';
import { deploymentKey, validatePool, type PoolInput, type PoolLookup } from './validate';
import type { DeploymentFacts, EndpointFacts, ModelPoolDoc } from './types';

export interface PoolDeps {
  pools: ApiplaneRepo<ModelPoolDoc>;
  endpoints: Pick<ApiplaneRepo<ModelEndpointDoc>, 'list'>;
  observed: Pick<ApiplaneRepo<ObservedModelDeploymentDoc>, 'list'>;
  gateways: Pick<ApiplaneRepo<GatewayDoc>, 'get' | 'list'>;
  writeAudit(rec: ApiplaneAuditRecord): Promise<void>;
  now?: () => Date;
}

export interface PoolPlanDeps {
  plans: ApiplaneRepo<PlanDoc>;
  registry: StepRegistry;
  clientFor(gateway: GatewayDoc): ApimClientLike;
  now(): number;
  newId(): string;
}

const nowOf = (d: { now?: () => Date }): Date => (d.now ?? (() => new Date()))();

export const poolId = (gatewayId: string, slug: string): string =>
  `pool-${createHash('sha256').update(`${gatewayId}|${slug}`).digest('hex').slice(0, 16)}`;

export const endpointFacts = (e: ModelEndpointDoc): EndpointFacts => ({
  id: e.id, displayName: e.displayName, host: e.host, baseUrl: e.baseUrl, auth: e.auth, cloud: e.cloud, declaredDeployments: e.declaredDeployments,
});

export const deploymentFacts = (o: ObservedModelDeploymentDoc): DeploymentFacts => ({
  endpointId: o.endpointId, name: o.name, skuName: o.skuName, model: o.model, format: o.format,
});

export async function loadFacts(d: Pick<PoolDeps, 'endpoints' | 'observed'>, tenantId: string): Promise<{ endpoints: EndpointFacts[]; deployments: DeploymentFacts[] }> {
  const [eps, obs] = await Promise.all([d.endpoints.list(tenantId, 'modelEndpoint'), d.observed.list(tenantId, 'observedModelDeployment')]);
  return { endpoints: eps.map(endpointFacts), deployments: obs.map(deploymentFacts) };
}

export const toLookup = (f: { endpoints: EndpointFacts[]; deployments: DeploymentFacts[] }): PoolLookup => ({
  endpoints: new Map(f.endpoints.map((e) => [e.id, e])),
  deployments: new Map(f.deployments.map((x) => [deploymentKey(x.endpointId, x.name), x])),
});

async function audit(d: PoolDeps, actor: Actor, verb: string, target: string, prior: unknown, next: unknown): Promise<void> {
  await d.writeAudit(buildApiplaneAuditRecord({ ...actor, area: 'pool', verb, target, prior, next, now: nowOf(d) }));
}

export async function listPools(d: PoolDeps, tenantId: string): Promise<ModelPoolDoc[]> {
  return (await d.pools.list(tenantId, 'modelPool')).sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export async function getPool(d: PoolDeps, tenantId: string, id: string): Promise<ModelPoolDoc | undefined> {
  const p = await d.pools.get(tenantId, id);
  return p && p.docType === 'modelPool' ? p : undefined;
}

export async function createPool(d: PoolDeps, actor: Actor, input: PoolInput): Promise<ServiceResult<{ pool: ModelPoolDoc; warnings: string[] }>> {
  const facts = await loadFacts(d, actor.tenantId);
  const v = validatePool(input, toLookup(facts));
  if (!v.ok) return { ok: false, status: 400, code: v.code, error: v.error };
  const gw = await d.gateways.get(actor.tenantId, v.value.gatewayId);
  if (!gw || gw.docType !== 'gateway') {
    return { ok: false, status: 400, code: 'gateway_required', error: `gatewayId "${v.value.gatewayId.slice(0, 60)}" is not a registered gateway.` };
  }
  const id = poolId(gw.id, v.value.slug);
  if (await d.pools.get(actor.tenantId, id)) {
    return { ok: false, status: 409, code: 'already_exists', error: `A pool named "${v.value.slug}" already exists on ${gw.displayName}. Pick another name or open the existing pool.` };
  }
  const at = nowOf(d).toISOString();
  const pool: ModelPoolDoc = {
    id, tenantId: actor.tenantId, docType: 'modelPool', kind: 'modelPool',
    displayName: v.value.displayName, slug: v.value.slug, gatewayId: gw.id, shape: v.value.shape, routing: v.value.routing,
    breakerPreset: v.value.breakerPreset, publicName: v.value.publicName, members: v.value.members,
    ownership: [], appliedVersion: 0, createdAt: at, createdBy: actor.who,
  };
  await d.pools.upsert(pool);
  await audit(d, actor, 'create', id, null, { slug: pool.slug, routing: pool.routing, members: pool.members.map((m) => m.endpointId) });
  return { ok: true, data: { pool, warnings: v.value.warnings } };
}

/** A pool that has gateway objects cannot simply be deleted: its removal is its own reviewed plan (`absent`). */
export async function removePool(d: PoolDeps, actor: Actor, id: string): Promise<ServiceResult<{ id: string }>> {
  const pool = await getPool(d, actor.tenantId, id);
  if (!pool) return { ok: false, status: 404, code: 'not_found', error: `Pool ${id} does not exist.` };
  if (pool.ownership.length > 0) {
    return {
      ok: false, status: 409, code: 'published',
      error: `Pool ${pool.displayName} has ${pool.ownership.length} object(s) on the gateway. Plan its removal (mode "absent"), review it and apply it first; only then can the pool record go.`,
    };
  }
  await d.pools.remove(actor.tenantId, id);
  await audit(d, actor, 'remove', id, { slug: pool.slug }, null);
  return { ok: true, data: { id } };
}

/**
 * Build a reviewable plan for a pool: `present` creates/updates its gateway objects, `absent` removes what this plane
 * created for it. Reads the gateway; writes only the stored plan document.
 */
export async function planPool(
  d: PoolDeps,
  p: PoolPlanDeps,
  actor: Actor,
  id: string,
  mode: 'present' | 'absent' = 'present',
): Promise<ServiceResult<PlanDoc>> {
  const pool = await getPool(d, actor.tenantId, id);
  if (!pool) return { ok: false, status: 404, code: 'not_found', error: `Pool ${id} does not exist.` };
  const gw = await d.gateways.get(actor.tenantId, pool.gatewayId);
  if (!gw || gw.docType !== 'gateway') {
    return { ok: false, status: 409, code: 'gateway_missing', error: `The gateway ${pool.gatewayId} of this pool is no longer registered.` };
  }
  if (gw.managementMode === 'observe') {
    return { ok: false, status: 409, code: 'observe_mode', error: `${gw.displayName} is in observe mode: Loom reads it and writes nothing. Switch it to manage mode to plan a pool.` };
  }
  const facts = await loadFacts(d, actor.tenantId);
  registerPoolPlan(p.registry);
  const input: PoolPlanInput = {
    pool, mode,
    endpoints: Object.fromEntries(facts.endpoints.map((e) => [e.id, e])),
    deployments: Object.fromEntries(facts.deployments.map((x) => [deploymentKey(x.endpointId, x.name), x])),
    tier: { tier: gw.capabilities.tier, llmPolicies: gw.capabilities.llmPolicies },
  };
  let desired;
  try {
    desired = p.registry.contribute(POOL_CONTRIBUTOR_ID, input);
  } catch (e) {
    if (e instanceof PolicyRenderError && e.code === 'tierUnknown') return { ok: false, status: 409, code: 'tier_unknown', error: e.message };
    return { ok: false, status: 422, code: 'plan_refused', error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const doc = await createPlan(
      { repo: p.plans, registry: p.registry, client: p.clientFor(gw), now: p.now, newId: p.newId },
      {
        tenantId: actor.tenantId, gatewayId: gw.id, kind: mode === 'present' ? 'publish' : 'unpublish', ownerKey: pool.id, desired,
        priorOwnership: pool.ownership, appliedVersion: pool.appliedVersion, actor: actor.who,
        environmentFingerprint: poolFingerprint(gw),
      },
    );
    await audit(d, actor, 'plan', pool.id, null, { planId: doc.id, mode, digest: doc.digest });
    return { ok: true, data: doc };
  } catch (e) {
    return { ok: false, status: 502, code: 'gateway_read_failed', error: `Could not read the gateway to build the plan: ${e instanceof Error ? e.message.slice(0, 300) : 'request failed'}` };
  }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** Environment fingerprint a pool's plans are made and re-checked under. One definition so plan and apply cannot disagree. */
export const poolFingerprint = (gw: Pick<GatewayDoc, 'environmentKey'>): string =>
  environmentFingerprint({ gatewayEnv: gw.environmentKey, resourceEnv: null, requireClassification: false });

/** The engine's `context()` for pool plans: the pool's CURRENT applied version, so a concurrent apply makes older plans stale. */
export function poolEngineContext(pools: Pick<ApiplaneRepo<ModelPoolDoc>, 'get'>): EngineDeps['context'] {
  return async (gw, plan) => {
    const pool = await pools.get(plan.tenantId, plan.ownerKey);
    return { environmentFingerprint: poolFingerprint(gw), appliedVersion: pool?.appliedVersion ?? 0 };
  };
}

export interface ApplyPoolRequest {
  planId?: string;
  /** The digest the reviewer saw. Required: a pool apply is always against a reviewed plan. */
  reviewedDigest?: string;
}

export type ApplyPoolResult =
  | { ok: true; data: { pool: ModelPoolDoc; run: RunDoc } }
  | { ok: false; status: number; code: string; error: string; run?: RunDoc; interrupted?: boolean };

/**
 * Apply a stored pool plan through the shared engine and record the outcome on the pool: ownership is MERGED from the
 * run (prior + created - deleted), the applied version moves, and `publishedAt` is set only when objects exist.
 * A failed run still persists its ownership: what a partial rollback left behind must stay deletable by this plane.
 */
export async function applyPool(d: PoolDeps, engine: EngineDeps, actor: Actor, id: string, req: ApplyPoolRequest): Promise<ApplyPoolResult> {
  const pool = await getPool(d, actor.tenantId, id);
  if (!pool) return { ok: false, status: 404, code: 'not_found', error: `Pool ${id} does not exist.` };
  if (!req.planId) return { ok: false, status: 409, code: 'planRequired', error: 'Apply needs a plan id. Plan the pool, review the plan, then apply it.' };
  if (!req.reviewedDigest) return { ok: false, status: 409, code: 'digest_required', error: 'Apply needs the digest of the plan that was reviewed.' };
  const plan = await (engine.repo as ApiplaneRepo<PlanDoc>).get(actor.tenantId, req.planId);
  if (!plan || plan.ownerKey !== pool.id || plan.gatewayId !== pool.gatewayId) {
    return { ok: false, status: 404, code: 'planNotFound', error: `Plan ${req.planId} is not a plan of pool ${pool.displayName}.` };
  }
  const out = await applyPlan(engine, { tenantId: actor.tenantId, planId: plan.id, reviewedDigest: req.reviewedDigest, actor: actor.who });
  const at = nowOf(d).toISOString();
  if (out.ok) {
    const live = out.run.ownership.length > 0;
    const next: ModelPoolDoc = {
      ...pool, ownership: out.run.ownership, appliedVersion: pool.appliedVersion + 1,
      publishedAt: live ? (pool.publishedAt ?? at) : undefined,
    };
    await d.pools.upsert(next);
    await audit(d, actor, 'apply', pool.id, { ownership: pool.ownership.length }, { runId: out.run.id, ownership: next.ownership.length, kind: plan.kind });
    return { ok: true, data: { pool: next, run: out.run } };
  }
  if (out.run) {
    await d.pools.upsert({ ...pool, ownership: out.run.ownership, publishedAt: out.run.ownership.length > 0 ? pool.publishedAt : undefined });
    await audit(d, actor, 'applyfailed', pool.id, { ownership: pool.ownership.length }, { runId: out.run.id, state: out.run.state, code: out.code });
  }
  return { ok: false, status: out.status, code: out.code, error: out.message, ...(out.run ? { run: out.run } : {}), ...(out.interrupted ? { interrupted: true } : {}) };
}
