/**
 * W2-3 routes: session + capability validation on every handler and the register/readiness/remove flow.
 *
 * Breaking values:
 *  - 401: a handler without the session wrapper answers 200 with no session.
 *  - 403: a handler without the capability wrapper answers 200 for a non-admin oid (all five checked).
 *  - readiness without a registered gateway: 400 gateway_required; a handler that guesses a principal answers 200.
 *  - DELETE while a publication fronts the endpoint: 409 in_use and the doc survives.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EndpointDeps } from '@/lib/api-gateway/registry/endpoints';
import type { GatewayDoc } from '@/lib/api-gateway/registry/types';
import { ACCOUNT, GW_PRINCIPAL, account, assignment, makeDeps, readinessRoutes, routedArm } from '@/lib/api-gateway/registry/__tests__/endpoint-fixtures';

vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<typeof import('@/lib/auth/session')>()), getSession: vi.fn() }));
const depsRef: { current: EndpointDeps } = { current: undefined as unknown as EndpointDeps };
vi.mock('../_deps', () => ({ endpointDeps: () => depsRef.current }));

import { getSession } from '@/lib/auth/session';
import { GET as GET_CANDIDATES } from '../candidates/route';
import { DELETE, GET as GET_ONE } from '../[id]/route';
import { GET as GET_READINESS } from '../[id]/readiness/route';
import { POST as POST_SYNC } from '../[id]/sync/route';
import { GET, POST } from '../route';

const ADMIN = 'admin-oid-0001';
const session = (oid: string) => ({ claims: { oid, tid: 'tenant-1', name: 'N', upn: 'n@x', groups: [] } }) as never;
const req = (body?: unknown, qs = '') => ({ nextUrl: new URL(`http://x/${qs}`), url: `http://x/${qs}`, json: async () => body }) as never;
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;

const gateway: GatewayDoc = {
  id: 'gw-1', tenantId: 'tenant-1', docType: 'gateway', kind: 'gateway', displayName: 'GW', resourceId: '/x', cloud: 'AzureCloud',
  managementMode: 'observe', environmentKey: null, access: { canRead: true, canWrite: false, checkedAt: 't', source: 'permissions' },
  capabilities: { tier: 'v2', identity: { principalId: GW_PRINCIPAL }, mcpServers: 'unknown', llmPolicies: 'unknown' },
  inventory: { apis: 0, products: 0, subscriptions: 0, backends: 0, namedValues: 0, mcpServers: 0, partialTypes: [] },
  ownedBy: 'registered', createdAt: 't', createdBy: 'o',
};

let deps: ReturnType<typeof makeDeps>;
beforeEach(() => {
  vi.resetAllMocks();
  process.env.LOOM_TENANT_ADMIN_OID = ADMIN;
  (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session(ADMIN));
  deps = makeDeps(routedArm([
    ...readinessRoutes({ assignments: [assignment(ACCOUNT)] }),
    ['/deployments?', { status: 200, body: { value: [{ name: 'gpt-4o', properties: { model: { name: 'gpt-4o' } } }] } }],
    [`${ACCOUNT}?`, account()],
  ]), [gateway]);
  depsRef.current = deps;
});

describe('every handler validates the session and the capability', () => {
  const calls: Array<[string, () => Response | Promise<Response>]> = [
    ['GET list', () => GET(req(), undefined as never)],
    ['POST register', () => POST(req({ resourceId: ACCOUNT }), undefined as never)],
    ['GET candidates', () => GET_CANDIDATES(req(), undefined as never)],
    ['GET one', () => GET_ONE(req(), idCtx('ep-x'))],
    ['DELETE one', () => DELETE(req(), idCtx('ep-x'))],
    ['POST sync', () => POST_SYNC(req(), idCtx('ep-x'))],
    ['GET readiness', () => GET_READINESS(req(undefined, '?gatewayId=gw-1'), idCtx('ep-x'))],
  ];
  it.each(calls)('%s: 401 without a session', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(null);
    expect((await call()).status).toBe(401);
  });
  it.each(calls)('%s: 403 for a signed-in non-admin, nothing written', async (_n, call) => {
    (getSession as ReturnType<typeof vi.fn>).mockReturnValue(session('someone-else'));
    expect((await call()).status).toBe(403);
    expect(await deps.repo.list('tenant-1')).toHaveLength(0);
  });
});

describe('flow', () => {
  it('register -> list -> get (with deployments) -> readiness ready -> delete', async () => {
    const reg = await POST(req({ resourceId: ACCOUNT }), undefined as never);
    expect(reg.status).toBe(201);
    const id = (await reg.json()).data.id as string;
    expect((await (await GET(req(), undefined as never)).json()).data.endpoints.map((e: { id: string }) => e.id)).toEqual([id]);
    const one = await (await GET_ONE(req(), idCtx(id))).json();
    expect(one.data.deployments.map((d: { name: string }) => d.name)).toEqual(['gpt-4o']);
    const ready = await (await GET_READINESS(req(undefined, '?gatewayId=gw-1'), idCtx(id))).json();
    expect(ready.data.verdict.state).toBe('ready');
    expect((await DELETE(req(), idCtx(id))).status).toBe(200);
    expect((await GET_ONE(req(), idCtx(id))).status).toBe(404);
  });

  it('readiness without a registered gateway is 400 gateway_required', async () => {
    const id = (await (await POST(req({ resourceId: ACCOUNT }), undefined as never)).json()).data.id as string;
    const r = await GET_READINESS(req(undefined, '?gatewayId=gw-missing'), idCtx(id));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('gateway_required');
  });

  it('DELETE is 409 in_use while a publication fronts the endpoint, and the doc survives', async () => {
    const id = (await (await POST(req({ resourceId: ACCOUNT }), undefined as never)).json()).data.id as string;
    await deps.pubs.upsert({ id: 'pub-1', tenantId: 'tenant-1', docType: 'publication', endpointId: id });
    const r = await DELETE(req(), idCtx(id));
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('in_use');
    expect(await deps.repo.get('tenant-1', id)).toBeDefined();
  });

  it('400 on malformed JSON; 400 on a non-account id', async () => {
    const bad = { nextUrl: new URL('http://x/'), json: async () => { throw new Error('bad'); } } as never;
    expect((await POST(bad, undefined as never)).status).toBe(400);
    expect((await POST(req({ resourceId: 'https://example.com' }), undefined as never)).status).toBe(400);
  });
});
