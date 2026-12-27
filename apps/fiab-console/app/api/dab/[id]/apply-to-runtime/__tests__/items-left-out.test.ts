/**
 * Applying replaces the whole runtime configuration, so it stops when an item
 * could not be opened with the caller's account. Through the real route and item
 * list; the session, the stores and the Container Apps call are stubs.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ tid: 't' as string | undefined, owners: {} as Record<string, string>, tids: {} as Record<string, string | null>, gone: [] as string[], update: vi.fn() }));
vi.mock('@/lib/auth/session', async (orig) => ({
  ...(await orig<object>()), getSession: () => ({ claims: { oid: 'admin', tid: h.tid, upn: 'a@t.com' }, exp: 9e9 }),
}));
vi.mock('@/app/api/dab/_lib/dab-runtime', () => ({
  dabRuntimeGate: () => null, dabRuntimeTarget: () => ({ baseUrl: 'https://dab.happy.eastus.azurecontainerapps.io' }),
}));
vi.mock('@/lib/azure/container-apps-arm-client', async (orig) => ({ ...(await orig<object>()), updateContainerAppEnv: h.update }));
vi.mock('@/lib/azure/kusto-client', async (orig) => ({ ...(await orig<object>()), saveItemState: async (i: any, s: any) => ({ ...i, state: { ...i.state, ...s } }) }));
const workspace = (id: string) => ({ id, tenantId: h.owners[id], tid: id in h.tids ? h.tids[id] ?? undefined : 't', name: `${id} space` });
const entity = (name: string) => ({ name, source: { object: `dbo.${name}`, type: 'table' }, rest: { enabled: true }, graphql: { enabled: true }, permissions: [{ role: 'anonymous', actions: [{ action: 'read' }] }] });
/** No workspace role: a tenant admin opens the workspace as an admin. */
vi.mock('@/lib/azure/workspace-roles-client', async (orig) => ({ ...(await orig<object>()), resolveEffectiveRole: async () => null }));
const config = (name: string) => ({
  sourceRef: { kind: 'mssql', database: 'd' }, entities: [entity(name)],
  runtime: {
    rest: { enabled: true, path: '/api', requestBodyStrict: true }, graphql: { enabled: true, path: '/graphql', allowIntrospection: true },
    host: { mode: 'development', corsOrigins: [], corsAllowCredentials: false, authProvider: 'Simulator' },
    cache: { enabled: false, ttlSeconds: 5 }, pagination: { defaultPageSize: 100, maxPageSize: 1000 },
  },
});
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  workspacesContainer: async () => ({
    item: (id: string, pk: string) => ({ read: async () => ({ resource: h.owners[id] === pk ? workspace(id) : undefined }) }),
    items: { query: (q: any) => ({ fetchAll: async () => ({ resources: Object.keys(h.owners).filter((id) => !h.gone.includes(id) && q.parameters.some((p: any) => [p.value].flat().includes(id))).map(workspace) }) }) },
  }),
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({
      resources: Object.keys(h.owners).map((ws) => ({ id: `i-${ws}`, itemType: 'data-api-builder', workspaceId: ws, displayName: ws, state: { dabConfig: config(ws) } })),
    }) }) },
  }),
}));

const apply = async () => {
  const { POST } = await import('../route');
  const res = await POST(new NextRequest('http://localhost/x', { method: 'POST' }), { params: Promise.resolve({ id: 'x' }) });
  return { status: res.status, body: await res.json() };
};

describe('applying Data API items to the runtime', () => {
  beforeEach(() => {
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin');
    vi.stubEnv('LOOM_MULTIUSER_ACL', '');
    h.tid = 't';
    h.tids = {};
    h.gone = [];
    h.owners = { mine: 'admin', theirs: 'someone' };
    h.update.mockReset().mockResolvedValue({ provisioningState: 'Updating' });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('applies the items of every workspace', async () => {
    const r = await apply();
    expect({ status: r.status, applied: r.body.entitiesApplied, calls: h.update.mock.calls.length }).toEqual({ status: 200, applied: ['mine', 'theirs'], calls: 1 });
  });
  // Breaking input for each: apply the items that could be opened.
  it.each([
    ['only own workspaces resolve', () => vi.stubEnv('LOOM_MULTIUSER_ACL', 'off'), 1],
    ['the session has no tenant', () => { h.tid = undefined; }, 1],
    ['no item resolves, so the set looks empty', () => { h.tid = undefined; h.owners = { a: 'someone', b: 'someone' }; }, 2],
  ])('%s: nothing is applied', async (_n, arrange, left) => {
    arrange();
    const r = await apply();
    expect({ status: r.status, code: r.body.code, calls: h.update.mock.calls.length }).toEqual({ status: 409, code: 'items_unavailable', calls: 0 });
    expect(r.body.error).toContain(`${left} of 2 `);
  });
  // Breaking input: name an item of an organization other than the caller's, or drop a list entry.
  it('names what was left out', async () => {
    vi.stubEnv('LOOM_MULTIUSER_ACL', 'off');
    h.owners = { mine: 'admin', theirs: 'someone', foreign: 'x', old: 'y', lost: 'z' };
    h.tids = { foreign: 'other-org', old: null };
    h.gone = ['lost'];
    const { body } = await apply();
    expect(body.error).toContain('Left out: "theirs" (item i-theirs) in workspace "theirs space"; item i-old in workspace old; item i-lost in workspace lost, which no longer exists; 1 of another organization. ');
    expect(body.error).not.toContain('foreign');
  });
  it('no item at all is an empty configuration', async () => {
    h.owners = {};
    const r = await apply();
    expect({ status: r.status, applied: r.body.entitiesApplied, calls: h.update.mock.calls.length }).toEqual({ status: 200, applied: [], calls: 1 });
  });
});
