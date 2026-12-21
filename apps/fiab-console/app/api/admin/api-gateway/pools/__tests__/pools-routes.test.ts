/**
 * Pool routes (W7-1, W7-2): session + capability on every handler, and the create -> plan -> apply -> health flow.
 *
 * Breaking values:
 *  - 401 / 403: a handler without the session or capability wrapper answers 200 (all eight checked, nothing written).
 *  - health on a pool that was never applied: `noData` with the "not applied" reason and NO Log Analytics call.
 *  - health when Log Analytics refuses: the route answers the refusal (403 forbidden), never a 200 noData.
 *  - suggestions: two endpoints hosting one deployment give exactly one suggestion; the first read of an empty tenant gives none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryApiplaneRepo } from '@/lib/api-gateway/__tests__/repos/in-memory-repo';
import { gatewayDoc, harness } from '@/lib/api-gateway/plan/__tests__/fixtures';
import { epId } from '@/lib/api-gateway/pools/__tests__/fixtures';
import { poolEngineContext, type PoolDeps, type PoolPlanDeps } from '@/lib/api-gateway/pools/service';
import type { ModelPoolDoc } from '@/lib/api-gateway/pools/types';
import type { ModelEndpointDoc, ObservedModelDeploymentDoc } from '@/lib/api-gateway/registry/endpoints';
import type { EngineDeps } from '@/lib/api-gateway/plan/apply';

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/session')>()), getSession: vi.fn() }));
const ref: { deps: PoolDeps; plan: PoolPlanDeps; engine: EngineDeps } = { deps: undefined as never, plan: undefined as never, engine: undefined as never };
vi.mock('../_deps', () => ({ poolDeps: () => ref.deps, poolPlanDeps: () => ref.plan, poolEngineDeps: () => ref.engine }));
const attempts = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/lib/api-gateway/pools/log-source', () => ({ hostAttemptPorts: () => ({}), readAttempts: attempts.read }));

import { getSession } from '@/lib/auth/session';
import { GET, POST } from '../route';
import { DELETE, GET as GET_ONE } from '../[id]/route';
import { POST as POST_PLAN } from '../[id]/plan/route';
import { POST as POST_APPLY } from '../[id]/apply/route';
import { GET as GET_HEALTH } from '../[id]/health/route';
import { GET as GET_SUGGEST } from '../suggestions/route';

const ADMIN = 'admin-oid-0001';
const session = (oid: string) => ({ claims: { oid, tid: 'tenant-1', name: 'N', upn: 'n@x', groups: [] } }) as never;
const req = (body?: unknown, qs = '') => ({ nextUrl: new URL(`http://x/${qs}`), url: `http://x/${qs}`, json: async () => body }) as never;
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;
const body = (n: number) => ({ displayName: 'GPT-4o pool', gatewayId: 'gw-1', routing: 'breaker', publicName: 'gpt-4o', members: [1, 2, 3].slice(0, n).map((i) => ({ endpointId: epId(i), deployment: 'gpt-4o' })) });

let h: ReturnType<typeof harness>;
beforeEach(async () => {
  vi.resetAllMocks();
  process.env.LOOM_TENANT_ADMIN_OID = ADMIN;
  (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session(ADMIN));
  h = harness();
  const pools = new InMemoryApiplaneRepo<ModelPoolDoc>();
  const endpoints = new InMemoryApiplaneRepo<ModelEndpointDoc>();
  const observed = new InMemoryApiplaneRepo<ObservedModelDeploymentDoc>();
  const gws = new InMemoryApiplaneRepo<ReturnType<typeof gatewayDoc>>();
  await gws.upsert(gatewayDoc({ tenantId: 'tenant-1' }));
  for (const i of [1, 2, 3]) {
    await endpoints.upsert({ id: epId(i), tenantId: 'tenant-1', docType: 'modelEndpoint', kind: 'modelEndpoint', displayName: `Account ${i}`, source: 'resourceId', host: `acct${i}.openai.azure.com`, baseUrl: `https://acct${i}.openai.azure.com`, cloud: 'AzureCloud', auth: 'entra', environmentKey: null, createdAt: 't', createdBy: 't' });
    await observed.upsert({ id: `omd-${i}`, tenantId: 'tenant-1', docType: 'observedModelDeployment', endpointId: epId(i), name: 'gpt-4o', model: 'gpt-4o', format: 'OpenAI', skuName: 'Standard', observedAt: 't' });
  }
  let n = 0;
  ref.deps = { pools, endpoints, observed, gateways: gws, writeAudit: async () => undefined, now: () => new Date('2026-12-21T10:00:00Z') };
  ref.plan = { plans: h.repo as unknown as PoolPlanDeps["plans"], registry: h.registry, clientFor: () => h.gw, now: () => h.clock.t, newId: () => `r${++n}` };
  ref.engine = { ...h.deps, gateways: { get: async (t, id) => gws.get(t, id) }, context: poolEngineContext(pools) };
});

describe('every handler validates the session and the capability', () => {
  const calls: Array<[string, () => Response | Promise<Response>]> = [
    ['GET list', () => GET(req(), undefined as never)],
    ['POST create', () => POST(req(body(3)), undefined as never)],
    ['GET one', () => GET_ONE(req(), idCtx('pool-x'))],
    ['DELETE one', () => DELETE(req(), idCtx('pool-x'))],
    ['POST plan', () => POST_PLAN(req({}), idCtx('pool-x'))],
    ['POST apply', () => POST_APPLY(req({ planId: 'p', reviewedDigest: 'd' }), idCtx('pool-x'))],
    ['GET health', () => GET_HEALTH(req(undefined, '?hours=24'), idCtx('pool-x'))],
    ['GET suggestions', () => GET_SUGGEST(req(), undefined as never)],
  ];
  it.each(calls)('%s: 401 without a session', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
    expect((await call()).status).toBe(401);
  });
  it.each(calls)('%s: 403 for a signed-in non-admin, nothing written', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session('someone-else'));
    expect((await call()).status).toBe(403);
    expect(await ref.deps.pools.list('tenant-1')).toHaveLength(0);
    expect(h.gw.log).toEqual([]);
  });
});

describe('flow', () => {
  it('create (201) -> plan (201) -> apply (200) -> list shows the owned pool -> health reads traces', async () => {
    const created = await POST(req(body(3)), undefined as never);
    expect(created.status).toBe(201);
    const id = (await created.json()).data.pool.id as string;

    const planned = await POST_PLAN(req({}), idCtx(id));
    expect(planned.status).toBe(201);
    const plan = (await planned.json()).data.plan as { id: string; digest: string };

    const applied = await POST_APPLY(req({ planId: plan.id, reviewedDigest: plan.digest }), idCtx(id));
    expect(applied.status).toBe(200);
    expect(h.gw.writes().length).toBeGreaterThan(10);

    const one = await (await GET_ONE(req(), idCtx(id))).json();
    expect(one.data.pool.ownership.length).toBeGreaterThan(10);

    attempts.read.mockResolvedValue({ ok: true, parsed: { records: [{ correlationId: 'c', gateway: 'g', pool: 'p', n: 1, status: 200, member: null }], skipped: 0, truncated: false } });
    const health = await (await GET_HEALTH(req(undefined, '?hours=6'), idCtx(id))).json();
    expect(health.data.health).toMatchObject({ state: 'healthy', windowHours: 6, requests: 1 });
    expect(attempts.read.mock.calls[0][2]).toEqual(['loom-pool-gpt-4o-pool']);
  });

  it('apply with the wrong digest is 409 stalePlan and nothing reaches the gateway', async () => {
    const id = (await (await POST(req(body(3)), undefined as never)).json()).data.pool.id as string;
    const plan = (await (await POST_PLAN(req({}), idCtx(id))).json()).data.plan as { id: string };
    const r = await POST_APPLY(req({ planId: plan.id, reviewedDigest: 'nope' }), idCtx(id));
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('stalePlan');
    expect(h.gw.writes()).toEqual([]);
  });

  it('a pool with one member is 400 too_few_members; a bad plan mode is 400 invalid_mode', async () => {
    const bad = await POST(req(body(1)), undefined as never);
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe('too_few_members');
    const id = (await (await POST(req(body(3)), undefined as never)).json()).data.pool.id as string;
    expect((await POST_PLAN(req({ mode: 'sideways' }), idCtx(id))).status).toBe(400);
  });
});

describe('health', () => {
  it('a pool never applied is noData with the reason and Log Analytics is not called', async () => {
    const id = (await (await POST(req(body(3)), undefined as never)).json()).data.pool.id as string;
    const r = await (await GET_HEALTH(req(undefined, ''), idCtx(id))).json();
    expect(r.data.health.state).toBe('noData');
    expect(r.data.health.reason).toContain('not been applied');
    expect(attempts.read).not.toHaveBeenCalled();
  });

  it('a refused Log Analytics read answers 403 forbidden, not a 200 noData', async () => {
    const id = (await (await POST(req(body(3)), undefined as never)).json()).data.pool.id as string;
    const plan = (await (await POST_PLAN(req({}), idCtx(id))).json()).data.plan as { id: string; digest: string };
    await POST_APPLY(req({ planId: plan.id, reviewedDigest: plan.digest }), idCtx(id));
    attempts.read.mockResolvedValue({ ok: false, status: 403, code: 'forbidden', reason: 'Grant Monitoring Reader.' });
    const r = await GET_HEALTH(req(undefined, ''), idCtx(id));
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('hours outside 1..168 is 400', async () => {
    const id = (await (await POST(req(body(3)), undefined as never)).json()).data.pool.id as string;
    expect((await GET_HEALTH(req(undefined, '?hours=500'), idCtx(id))).status).toBe(400);
  });
});

describe('suggestions', () => {
  it('three registered endpoints hosting gpt-4o give one suggestion naming all three', async () => {
    const r = await (await GET_SUGGEST(req(), undefined as never)).json();
    expect(r.data.suggestions).toHaveLength(1);
    expect(r.data.suggestions[0]).toMatchObject({ publicName: 'gpt-4o', routing: 'breaker' });
    expect(r.data.suggestions[0].endpointIds).toHaveLength(3);
  });

  it('once a pool covers them the suggestion goes away', async () => {
    await POST(req(body(3)), undefined as never);
    expect((await (await GET_SUGGEST(req(), undefined as never)).json()).data.suggestions).toEqual([]);
  });
});
