/**
 * Pool plan -> review -> apply -> record, through the real engine against the gateway double (W7-1).
 *
 * Breaking values (assertion-design.md):
 *  - ownership: after a successful apply the pool record lists every created object; a service that forgets to persist
 *    the run's ownership leaves `ownership: []` and fails, and the pool could then never be removed.
 *  - digest: applying with a digest that is not the reviewed one is 409 stalePlan and the gateway records ZERO writes.
 *  - removal: after the absent plan is applied the pool owns nothing and `removePool` succeeds; before it, 409.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import { gatewayDoc, harness, TENANT } from '../../plan/__tests__/fixtures';
import type { ApiplaneAuditRecord, PlanDoc } from '../../types';
import type { ModelEndpointDoc, ObservedModelDeploymentDoc } from '../../registry/endpoints';
import type { Actor } from '../../registry/gateway-service';
import { applyPool, createPool, getPool, planPool, poolEngineContext, removePool, type PoolDeps, type PoolPlanDeps } from '../service';
import type { ModelPoolDoc } from '../types';
import { epId, poolInput } from './fixtures';

const actor: Actor = { tenantId: TENANT, who: 'admin@example.test', actorOid: 'oid-1', capability: 'apiplane-admin' };

async function setup() {
  const h = harness();
  const pools = new InMemoryApiplaneRepo<ModelPoolDoc>();
  const endpoints = new InMemoryApiplaneRepo<ModelEndpointDoc>();
  const observed = new InMemoryApiplaneRepo<ObservedModelDeploymentDoc>();
  const gws = new InMemoryApiplaneRepo<ReturnType<typeof gatewayDoc>>();
  await gws.upsert(gatewayDoc());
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
  let counter = 0;
  const planDeps: PoolPlanDeps = {
    plans: h.repo as unknown as PoolPlanDeps['plans'], registry: h.registry, clientFor: () => h.gw,
    now: () => h.clock.t, newId: () => `p${++counter}`,
  };
  const engine = { ...h.deps, context: poolEngineContext(pools) };
  return { h, deps, planDeps, engine, audit };
}

async function planned(s: Awaited<ReturnType<typeof setup>>) {
  const c = await createPool(s.deps, actor, poolInput(3));
  if (!c.ok) throw new Error(c.error);
  const p = await planPool(s.deps, s.planDeps, actor, c.data.pool.id);
  if (!p.ok) throw new Error(p.error);
  return { id: c.data.pool.id, plan: p.data as PlanDoc };
}

describe('applyPool', () => {
  it('applies a reviewed plan, writes every object and records ownership + version + publishedAt on the pool', async () => {
    const s = await setup();
    const { id, plan } = await planned(s);
    const r = await applyPool(s.deps, s.engine, actor, id, { planId: plan.id, reviewedDigest: plan.digest });
    expect(r.ok).toBe(true);
    const pool = await getPool(s.deps, TENANT, id);
    // 3 member backends + backend pool + fragment + api + 7 operations + api policy
    expect(pool?.ownership).toHaveLength(14);
    expect(pool?.ownership).toContain(`backendPool:loom-bp-gpt-4o-pool`);
    expect(pool?.appliedVersion).toBe(1);
    expect(pool?.publishedAt).toBe('2026-12-21T10:00:00.000Z');
    expect(s.h.gw.writes()).toHaveLength(14);
    expect(s.audit.map((a) => a.kind)).toContain('apiplane.pool.apply');
  });

  it('a digest other than the reviewed one is 409 stalePlan and the gateway records ZERO writes', async () => {
    const s = await setup();
    const { id, plan } = await planned(s);
    const r = await applyPool(s.deps, s.engine, actor, id, { planId: plan.id, reviewedDigest: 'not-the-digest' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'stalePlan' });
    expect(s.h.gw.writes()).toEqual([]);
    expect((await getPool(s.deps, TENANT, id))?.ownership).toEqual([]);
  });

  it('a missing digest or plan id is refused before the engine runs', async () => {
    const s = await setup();
    const { id, plan } = await planned(s);
    expect(await applyPool(s.deps, s.engine, actor, id, { planId: plan.id })).toMatchObject({ ok: false, code: 'digest_required' });
    expect(await applyPool(s.deps, s.engine, actor, id, { reviewedDigest: plan.digest })).toMatchObject({ ok: false, code: 'planRequired' });
    expect(s.h.gw.log).toEqual([]);
  });

  it('a plan that belongs to another pool is not found for this one', async () => {
    const s = await setup();
    const a = await planned(s);
    const other = await createPool(s.deps, actor, poolInput(3, { displayName: 'Second pool' }));
    const otherId = other.ok ? other.data.pool.id : '';
    expect(await applyPool(s.deps, s.engine, actor, otherId, { planId: a.plan.id, reviewedDigest: a.plan.digest })).toMatchObject({ ok: false, status: 404, code: 'planNotFound' });
    expect(s.h.gw.writes()).toEqual([]);
  });

  it('a failed step rolls back this run, keeps what remains in the pool ownership, and records no publishedAt when nothing is left', async () => {
    const s = await setup();
    const { id, plan } = await planned(s);
    s.h.gw.failWrite.add('fragment:loom-pool-gpt-4o-pool');
    const r = await applyPool(s.deps, s.engine, actor, id, { planId: plan.id, reviewedDigest: plan.digest });
    expect(r).toMatchObject({ ok: false, code: 'stepFailed' });
    const pool = await getPool(s.deps, TENANT, id);
    expect(pool?.ownership).toEqual([]);
    expect(pool?.publishedAt).toBeUndefined();
    expect(s.h.gw.store.size).toBe(0);
    expect(s.audit.map((a) => a.kind)).toContain('apiplane.pool.applyfailed');
  });
});

describe('removal after apply', () => {
  it('removePool is refused while the pool owns objects, and succeeds after the absent plan is applied', async () => {
    const s = await setup();
    const { id, plan } = await planned(s);
    await applyPool(s.deps, s.engine, actor, id, { planId: plan.id, reviewedDigest: plan.digest });
    expect(await removePool(s.deps, actor, id)).toMatchObject({ ok: false, status: 409, code: 'published' });

    const rm = await planPool(s.deps, s.planDeps, actor, id, 'absent');
    if (!rm.ok) throw new Error(rm.error);
    expect(rm.data.kind).toBe('unpublish');
    expect(rm.data.steps.every((x) => x.action === 'delete')).toBe(true);
    const done = await applyPool(s.deps, s.engine, actor, id, { planId: rm.data.id, reviewedDigest: rm.data.digest });
    expect(done.ok).toBe(true);
    expect((await getPool(s.deps, TENANT, id))?.ownership).toEqual([]);
    expect(s.h.gw.store.size).toBe(0);
    expect((await removePool(s.deps, actor, id)).ok).toBe(true);
  });
});
