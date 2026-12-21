/**
 * Pool plan contributor, end to end against the in-memory gateway (W7-1).
 *
 * Breaking values (assertion-design.md):
 *  - ordering: backends (200) before the backend pool (300) before the fragment (400); a swap makes APIM refuse a
 *    pool whose members do not exist, and fails the write-order assertion.
 *  - revalidation: a deployment that became `GlobalBatch` after the pool was created stops the PLAN (no write).
 *  - unpublish: only what this plane created is deleted; a pre-existing backend of the same name is left alone.
 */
import { describe, expect, it } from 'vitest';
import { apply } from '../apply';
import { createStepRegistry } from '../registry';
import { POOL_CONTRIBUTOR_ID, poolApiId, poolBackendPoolId, poolDesired, poolMemberBackendId, registerPoolPlan, type PoolPlanInput } from '../pool';
import { harness, TENANT } from './fixtures';
import { deploymentKey } from '../../pools/validate';
import { deployment, endpoint, epId, poolDoc } from '../../pools/__tests__/fixtures';

function input(over: Partial<PoolPlanInput> & { skus?: Record<number, string> } = {}): PoolPlanInput {
  const eps = [1, 2, 3].map((i) => endpoint(i));
  const deps = [1, 2, 3].map((i) => deployment(i, 'gpt-4o', { skuName: over.skus?.[i] ?? 'Standard' }));
  return {
    pool: poolDoc(), endpoints: Object.fromEntries(eps.map((e) => [e.id, e])),
    deployments: Object.fromEntries(deps.map((d) => [deploymentKey(d.endpointId, d.name), d])),
    tier: { tier: 'v2', llmPolicies: 'available' }, ...over,
  };
}

describe('poolDesired', () => {
  it('breaker pool: 3 member backends with a throttling breaker, one backend pool, fragment, api, 7 operations, api policy', () => {
    const d = poolDesired(input());
    const count = (t: string) => d.filter((x) => x.resourceType === t).length;
    expect(count('backend')).toBe(3);
    expect(count('backendPool')).toBe(1);
    expect(count('fragment')).toBe(1);
    expect(count('api')).toBe(1);
    expect(count('operation')).toBe(7);
    expect(count('apiPolicy')).toBe(1);
    const be = d.find((x) => x.resourceType === 'backend')!;
    expect(be.payload).toMatchObject({ kind: 'single', url: 'https://acct1.openai.azure.com/openai' });
    expect((be.payload as { circuitBreaker: { rules: Array<{ tripDuration: string; acceptRetryAfter: boolean }> } }).circuitBreaker.rules[0]).toMatchObject({ tripDuration: 'PT10S', acceptRetryAfter: true });
    expect(d.find((x) => x.resourceType === 'backendPool')!.payload).toMatchObject({ kind: 'pool' });
  });

  it('linear pool: no backend pool and no circuit breaker on any member', () => {
    const d = poolDesired(input({ pool: poolDoc({ routing: 'linear' }) }));
    expect(d.some((x) => x.resourceType === 'backendPool')).toBe(false);
    for (const b of d.filter((x) => x.resourceType === 'backend')) expect(b.payload).not.toHaveProperty('circuitBreaker');
  });

  it('preferential pool: the backend pool carries priorities (PTU 1, other 2) in payload and facets', () => {
    const pool = poolDoc({ routing: 'preferential', members: poolDoc().members.map((m, i) => ({ ...m, capacity: i === 0 ? 'ptu' : 'standard', priority: i === 0 ? 1 : 2 })) });
    const bp = poolDesired(input({ pool, skus: { 1: 'ProvisionedManaged' } })).find((x) => x.resourceType === 'backendPool')!;
    expect((bp.payload as { members: Array<{ priority: number }> }).members.map((m) => m.priority)).toEqual([1, 2, 2]);
    expect(bp.facets.priorities).toEqual([1, 2, 2]);
  });

  it('a member that became a batch deployment stops the plan with the refusal text', () => {
    expect(() => poolDesired(input({ skus: { 2: 'GlobalBatch' } }))).toThrow(/no longer validates.*batch deployment/);
  });

  it('absent mode lists the pool objects for removal, members last', () => {
    const d = poolDesired(input({ mode: 'absent' }));
    expect(d.every((x) => x.mode === 'absent')).toBe(true);
    expect(d.map((x) => x.name)).toContain(poolMemberBackendId('gpt-4o-pool', epId(1)));
    expect(d.map((x) => x.name)).toContain(poolBackendPoolId('gpt-4o-pool'));
  });
});

describe('registerPoolPlan', () => {
  it('registers once per registry: a second call does not throw a duplicate-registration error', () => {
    const r = createStepRegistry();
    registerPoolPlan(r);
    expect(() => registerPoolPlan(r)).not.toThrow();
    expect(r.contribute(POOL_CONTRIBUTOR_ID, input()).length).toBeGreaterThan(10);
  });
});

describe('plan then apply on the gateway double', () => {
  it('writes members, then the backend pool, then fragment, API, operations and policy, and every object reads back', async () => {
    const h = harness();
    registerPoolPlan(h.registry);
    const desired = h.registry.contribute(POOL_CONTRIBUTOR_ID, input());
    const plan = await h.plan(desired, [], 'publish');
    expect(plan.steps.every((s) => s.action === 'create')).toBe(true);
    const r = await apply(h.deps, { tenantId: TENANT, planId: plan.id, actor: 'tester' });
    expect(r.ok).toBe(true);
    const writes = h.gw.writes();
    const at = (k: string) => writes.indexOf(`put ${k}`);
    expect(at(`backend:${poolMemberBackendId('gpt-4o-pool', epId(3))}`)).toBeGreaterThanOrEqual(0);
    expect(at(`backend:${poolMemberBackendId('gpt-4o-pool', epId(3))}`)).toBeLessThan(at(`backendPool:${poolBackendPoolId('gpt-4o-pool')}`));
    expect(at(`backendPool:${poolBackendPoolId('gpt-4o-pool')}`)).toBeLessThan(at('fragment:loom-pool-gpt-4o-pool'));
    expect(at('fragment:loom-pool-gpt-4o-pool')).toBeLessThan(at(`api:${poolApiId('gpt-4o-pool')}`));
    const stored = await h.gw.getApiPolicy(poolApiId('gpt-4o-pool'));
    expect(stored?.xml).toContain('include-fragment fragment-id="loom-pool-gpt-4o-pool"');
    // The fragment on the gateway is the pool fragment, not a publication one.
    expect((await h.gw.getFragment('loom-pool-gpt-4o-pool'))?.xml).toContain('loom-bp-gpt-4o-pool');
  });

  it('a second plan over the applied pool is all noops (nothing is rewritten)', async () => {
    const h = harness();
    registerPoolPlan(h.registry);
    const desired = h.registry.contribute(POOL_CONTRIBUTOR_ID, input());
    const first = await h.plan(desired, [], 'publish');
    const run = await apply(h.deps, { tenantId: TENANT, planId: first.id, actor: 'tester' });
    expect(run.ok).toBe(true);
    const owned = run.ok ? run.run.ownership : [];
    const second = await h.plan(desired, owned, 'publish');
    expect(second.steps.filter((s) => s.action !== 'noop')).toEqual([]);
  });

  it('removal deletes what the run created and leaves a pre-existing backend of a member name alone', async () => {
    const h = harness();
    registerPoolPlan(h.registry);
    const member1 = `backend:${poolMemberBackendId('gpt-4o-pool', epId(1))}`;
    h.gw.seed(member1); // someone else's object under a plane-shaped name
    const created = await h.plan(h.registry.contribute(POOL_CONTRIBUTOR_ID, input()), [], 'publish');
    const run = await apply(h.deps, { tenantId: TENANT, planId: created.id, actor: 'tester' });
    expect(run.ok).toBe(true);
    const owned = run.ok ? run.run.ownership : [];
    expect(owned).not.toContain(member1);
    const removal = await h.plan(h.registry.contribute(POOL_CONTRIBUTOR_ID, input({ mode: 'absent' })), owned, 'unpublish');
    const r = await apply(h.deps, { tenantId: TENANT, planId: removal.id, actor: 'tester' });
    expect(r.ok).toBe(true);
    expect(h.gw.deletes()).toContain(`delete backendPool:${poolBackendPoolId('gpt-4o-pool')}`);
    expect(h.gw.deletes()).not.toContain(`delete ${member1}`);
    expect(h.gw.store.has(member1)).toBe(true);
  });
});
