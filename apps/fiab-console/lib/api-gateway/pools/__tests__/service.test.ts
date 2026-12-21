/**
 * Pool service (W7-1): create, duplicate, remove guard, plan.
 *
 * Breaking values (assertion-design.md):
 *  - removal: a pool with objects on the gateway answers 409 `published` and the record survives; one with none is removed.
 *  - plan: an observe-mode gateway answers 409 and the gateway double records ZERO reads of the plan kind (no plan stored).
 *  - audit: every create/plan/remove writes exactly one `apiplane.pool.*` row naming the target.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import { createStepRegistry } from '../../plan/registry';
import { FakeGateway, gatewayDoc, GW_ID, TENANT } from '../../plan/__tests__/fixtures';
import type { ApiplaneAuditRecord, PlanDoc } from '../../types';
import type { ModelEndpointDoc, ObservedModelDeploymentDoc } from '../../registry/endpoints';
import type { Actor } from '../../registry/gateway-service';
import { createPool, getPool, listPools, planPool, poolId, removePool, type PoolDeps, type PoolPlanDeps } from '../service';
import type { ModelPoolDoc } from '../types';
import { epId, poolInput } from './fixtures';

const actor: Actor = { tenantId: TENANT, who: 'admin@example.test', actorOid: 'oid-1', capability: 'apiplane-admin' };

async function setup(gatewayOver: Parameters<typeof gatewayDoc>[0] = {}) {
  const pools = new InMemoryApiplaneRepo<ModelPoolDoc>();
  const endpoints = new InMemoryApiplaneRepo<ModelEndpointDoc>();
  const observed = new InMemoryApiplaneRepo<ObservedModelDeploymentDoc>();
  const gws = new InMemoryApiplaneRepo<ReturnType<typeof gatewayDoc>>();
  await gws.upsert(gatewayDoc(gatewayOver));
  for (const i of [1, 2, 3]) {
    await endpoints.upsert({
      id: epId(i), tenantId: TENANT, docType: 'modelEndpoint', kind: 'modelEndpoint', displayName: `Account ${i}`, source: 'resourceId',
      host: `acct${i}.openai.azure.com`, baseUrl: `https://acct${i}.openai.azure.com`, cloud: 'AzureCloud', auth: 'entra', environmentKey: null,
      createdAt: '2026-12-21T00:00:00Z', createdBy: 't',
    });
    await observed.upsert({
      id: `omd-${i}`, tenantId: TENANT, docType: 'observedModelDeployment', endpointId: epId(i), name: 'gpt-4o', model: 'gpt-4o', format: 'OpenAI',
      skuName: 'Standard', observedAt: '2026-12-21T00:00:00Z',
    });
  }
  const audit: ApiplaneAuditRecord[] = [];
  const deps: PoolDeps = { pools, endpoints, observed, gateways: gws, writeAudit: async (r) => { audit.push(r); }, now: () => new Date('2026-12-21T10:00:00Z') };
  const gw = new FakeGateway();
  const plans = new InMemoryApiplaneRepo<PlanDoc>();
  let n = 0;
  const planDeps: PoolPlanDeps = { plans, registry: createStepRegistry(), clientFor: () => gw, now: () => Date.parse('2026-12-21T10:00:00Z'), newId: () => String(++n) };
  return { deps, planDeps, audit, gw, plans, pools };
}

describe('createPool', () => {
  it('stores a pool, deterministic id, nothing owned yet, one audit row naming the pool', async () => {
    const s = await setup();
    const r = await createPool(s.deps, actor, poolInput(3));
    expect(r.ok).toBe(true);
    const pool = r.ok ? r.data.pool : undefined;
    expect(pool).toMatchObject({ id: poolId(GW_ID, 'gpt-4o-pool'), slug: 'gpt-4o-pool', shape: 'azureOpenAi', ownership: [], appliedVersion: 0 });
    expect((await listPools(s.deps, TENANT)).map((p) => p.id)).toEqual([pool?.id]);
    expect(s.audit.map((a) => a.kind)).toEqual(['apiplane.pool.create']);
    expect(s.audit[0].target).toBe(pool?.id);
  });

  it('the same name on the same gateway is 409 already_exists and stores nothing new', async () => {
    const s = await setup();
    await createPool(s.deps, actor, poolInput(3));
    const again = await createPool(s.deps, actor, poolInput(3));
    expect(again).toMatchObject({ ok: false, status: 409, code: 'already_exists' });
    expect(await listPools(s.deps, TENANT)).toHaveLength(1);
  });

  it('an unregistered gateway is 400 and a validation failure carries its code', async () => {
    const s = await setup();
    expect(await createPool(s.deps, actor, poolInput(3, { gatewayId: 'gw-nope' }))).toMatchObject({ ok: false, status: 400, code: 'gateway_required' });
    expect(await createPool(s.deps, actor, poolInput(1))).toMatchObject({ ok: false, status: 400, code: 'too_few_members' });
    expect(await listPools(s.deps, TENANT)).toHaveLength(0);
  });
});

describe('removePool', () => {
  it('refuses a pool with objects on the gateway (409 published) and keeps the record', async () => {
    const s = await setup();
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    await s.pools.upsert({ ...(await getPool(s.deps, TENANT, id))!, ownership: ['backend:loom-pm-x'] });
    expect(await removePool(s.deps, actor, id)).toMatchObject({ ok: false, status: 409, code: 'published' });
    expect(await getPool(s.deps, TENANT, id)).toBeDefined();
  });

  it('removes an unpublished pool and audits it; an unknown id is 404', async () => {
    const s = await setup();
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    expect((await removePool(s.deps, actor, id)).ok).toBe(true);
    expect(await getPool(s.deps, TENANT, id)).toBeUndefined();
    expect(s.audit.map((a) => a.kind)).toEqual(['apiplane.pool.create', 'apiplane.pool.remove']);
    expect(await removePool(s.deps, actor, id)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('planPool', () => {
  it('stores a publish plan of creates, reading the gateway and writing none of it', async () => {
    const s = await setup();
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    const r = await planPool(s.deps, s.planDeps, actor, id);
    expect(r.ok).toBe(true);
    const plan = r.ok ? r.data : undefined;
    expect(plan?.kind).toBe('publish');
    expect(plan?.steps.every((x) => x.action === 'create')).toBe(true);
    expect(plan?.steps.map((x) => x.resourceType)).toContain('backendPool');
    expect(s.gw.writes()).toEqual([]);
    expect(await s.plans.list(TENANT)).toHaveLength(1);
    expect(s.audit.some((a) => a.kind === 'apiplane.pool.plan')).toBe(true);
  });

  it('an observe-mode gateway is refused 409 observe_mode and no plan is stored', async () => {
    const s = await setup({ managementMode: 'observe' });
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    expect(await planPool(s.deps, s.planDeps, actor, id)).toMatchObject({ ok: false, status: 409, code: 'observe_mode' });
    expect(await s.plans.list(TENANT)).toHaveLength(0);
  });

  it('a deployment that turned into a batch deployment after creation refuses the plan (422) and stores nothing', async () => {
    const s = await setup();
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    const o = (await s.deps.observed.list(TENANT, 'observedModelDeployment'))[1];
    await (s.deps.observed as unknown as InMemoryApiplaneRepo<ObservedModelDeploymentDoc>).upsert({ ...o, skuName: 'GlobalBatch' });
    const r = await planPool(s.deps, s.planDeps, actor, id);
    expect(r).toMatchObject({ ok: false, status: 422, code: 'plan_refused' });
    expect((r as { error: string }).error).toContain('batch deployment');
    expect(await s.plans.list(TENANT)).toHaveLength(0);
  });

  it('an unknown gateway tier blocks the plan with tier_unknown', async () => {
    const s = await setup({ capabilities: { tier: 'unknown', mcpServers: 'unknown', llmPolicies: 'unknown' } });
    const c = await createPool(s.deps, actor, poolInput(3));
    const id = c.ok ? c.data.pool.id : '';
    expect(await planPool(s.deps, s.planDeps, actor, id)).toMatchObject({ ok: false, status: 409, code: 'tier_unknown' });
  });
});
