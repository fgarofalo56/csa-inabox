/**
 * Which Fabric workspace the Console's own identity uses. The workspaces here
 * are made and changed through the real create, PATCH and mapping routes, so a
 * field one of them starts to accept from a request shows up in these results.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ oid: 'writer', ws: new Map<string, any>() }));

vi.mock('@/lib/auth/session', async () => ({
  ...(await vi.importActual<any>('@/lib/auth/session')),
  getSession: () => ({ claims: { oid: h.oid, upn: `${h.oid}@loom.test`, tid: 't', groups: [] }, exp: 9_999_999_999 }),
}));
vi.mock('@/lib/azure/cosmos-client', async () => {
  const empty = { items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) }, item: () => ({ read: async () => ({ resource: undefined }) }) };
  return {
    ...(await vi.importActual<any>('@/lib/azure/cosmos-client')),
    workspaceRolesContainer: async () => empty,
    itemsContainer: async () => empty,
    workspacesContainer: async () => ({
      items: {
        create: async (d: any) => { h.ws.set(d.id, structuredClone(d)); return { resource: structuredClone(d) }; },
        query: (q: any) => ({ fetchAll: async () => ({ resources: q.parameters.map((p: any) => h.ws.get(p.value)).filter(Boolean) }) }),
      },
      item: (id: string, pk: string) => ({
        read: async () => ({ resource: h.ws.get(id)?.tenantId === pk ? structuredClone(h.ws.get(id)) : undefined }),
        replace: async (d: any) => { h.ws.set(id, structuredClone(d)); return { resource: d }; },
      }),
    }),
  };
});
vi.mock('@/lib/azure/workspace-bindings', () => ({ applyWorkspaceBindings: async () => ({}), teardownWorkspaceBindings: async () => [] }));
vi.mock('@/lib/azure/domain-registry', () => ({ domainExists: async () => true, DEFAULT_DOMAIN_ID: 'default' }));
vi.mock('@/lib/azure/loom-search', () => ({ upsertLoomDoc: async () => {}, deleteLoomDoc: async () => {}, docForWorkspace: (w: any) => w, docForItem: (i: any) => i }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/app/api/items/_lib/sql-server-scope', () => ({
  SQL_EDITOR_ITEM_TYPES: [], boundConnection: () => ({ server: '', database: '' }), loadOwnedSqlItem: async () => null,
}));

const fabric = vi.hoisted(() => ({
  getFabricSqlDatabaseConnection: vi.fn(), listFabricSqlDatabases: vi.fn(), createFabricSqlDatabase: vi.fn(),
  getFabricSqlDatabase: vi.fn(), deleteFabricSqlDatabase: vi.fn(),
}));
vi.mock('@/lib/azure/fabric-client', async () => ({ ...(await vi.importActual<any>('@/lib/azure/fabric-client')), ...fabric }));
const listTables = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/azure/sql-objects-client', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/sql-objects-client')), listTables,
}));

const FAB = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (method: string, body?: unknown, query = '') => new NextRequest(`http://localhost/x${query}`, {
  method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
});
const as = async <T>(oid: string, run: () => Promise<T>) => { const was = h.oid; h.oid = oid; try { return await run(); } finally { h.oid = was; } };

const create = async (body: Record<string, unknown> = {}) => {
  const r = await (await import('@/app/api/workspaces/route')).POST(send('POST', { name: 'w', ...body }));
  expect(r.status).toBe(201);
  return (await r.json()).id as string;
};
const patch = async (id: string, body: unknown) =>
  (await (await import('@/app/api/workspaces/[id]/route')).PATCH(send('PATCH', body), params(id))).status;
const map = async (id: string, pbiWorkspaceId: string, extra = {}) =>
  (await (await import('@/app/api/workspaces/[id]/powerbi-mapping/route')).PUT(send('PUT', { pbiWorkspaceId, ...extra }), params(id))).status;

/** Every route that calls Fabric for a workspace: name, call, and the Fabric client function it reaches. */
const q = (id: string) => `?workspaceId=${id}&id=db1`;
const ROUTES: Array<[string, (id: string) => Promise<Response>, ReturnType<typeof vi.fn>]> = [
  ['sqldb tables', async (id) => (await import('../tables/route')).GET(send('GET', undefined, q(id))), fabric.getFabricSqlDatabaseConnection],
  ['sql-database list', async (id) => (await import('@/app/api/items/sql-database/route')).GET(send('GET', undefined, q(id)), params(id) as any), fabric.listFabricSqlDatabases],
  ['sql-database create', async (id) => (await import('@/app/api/items/sql-database/route')).POST(send('POST', { displayName: 'd' }, q(id)), params(id) as any), fabric.createFabricSqlDatabase],
  ['sql-database read', async (id) => (await import('@/app/api/items/sql-database/[id]/route')).GET(send('GET', undefined, q(id)), params('db1')), fabric.getFabricSqlDatabase],
  ['sql-database delete', async (id) => (await import('@/app/api/items/sql-database/[id]/route')).DELETE(send('DELETE', undefined, q(id)), params('db1')), fabric.deleteFabricSqlDatabase],
];

const ENV = ['LOOM_TENANT_ADMIN_OID', 'LOOM_SQL_DATABASE_BACKEND', 'LOOM_AZURE_SQL_DEFAULT_SERVER', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  process.env.LOOM_SQL_DATABASE_BACKEND = 'fabric';
  h.oid = 'writer';
  h.ws.clear();
  vi.clearAllMocks();
  fabric.getFabricSqlDatabaseConnection.mockResolvedValue({ server: 'abc.database.fabric.microsoft.com', database: 'db' });
  fabric.listFabricSqlDatabases.mockResolvedValue([]);
  fabric.createFabricSqlDatabase.mockResolvedValue({ id: 'new' });
  fabric.getFabricSqlDatabase.mockResolvedValue({ id: 'db1' });
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe.each(ROUTES)('%s', (_n, go, client) => {
  const refused = async (id: string) => {
    const r = await go(id);
    expect(r.status).toBe(403);
    expect(JSON.stringify(await r.json())).toContain('tenant admin');
    expect(client).not.toHaveBeenCalled();
  };

  // Each value below breaks a rule that trusts that field.
  it('refuses a workspace a user named on create, by PATCH, or in the mapping', async () => {
    await refused(await create({ capacity: FAB }));
    const id = await create({ pbiWorkspaceMapping: { pbiWorkspaceId: FAB, consoleAccess: true }, consoleAccess: true });
    expect(await patch(id, { capacity: FAB, pbiWorkspaceMapping: { pbiWorkspaceId: FAB, consoleAccess: true } })).toBe(200);
    await refused(id);
    expect(await map(id, FAB, { consoleAccess: true })).toBe(200);
    await refused(id);
  });

  it('uses the workspace a tenant admin saved, for the workspace owner', async () => {
    const id = await create();
    expect(await as('admin', () => map(id, FAB))).toBe(200);
    expect((await go(id)).status).toBe(200);
    expect(client.mock.calls[0][0]).toBe(FAB);
  });

  it('keeps using the approved one after a PATCH, and stops when a user maps another', async () => {
    const id = await create();
    await as('admin', () => map(id, FAB));
    await patch(id, { capacity: OTHER });
    await go(id);
    expect(client.mock.calls[0][0]).toBe(FAB);
    client.mockClear();
    expect(await map(id, OTHER)).toBe(200);
    await refused(id);
  });

  // Breaks if the route skips the workspace check: the mapping itself is approved.
  it('needs access to the Loom workspace, approved mapping or not', async () => {
    const id = await create();
    await as('admin', () => map(id, FAB));
    expect((await as('stranger', () => go(id))).status).toBeGreaterThanOrEqual(400);
    expect(client).not.toHaveBeenCalled();
  });

  it('makes no Fabric call for a workspace that names none', async () => {
    await go(await create());
    expect(client).not.toHaveBeenCalled();
  });
});

it('a tenant admin may use the workspace named on the record', async () => {
  const id = await create({ capacity: FAB });
  expect((await as('admin', () => ROUTES[0][1](id))).status).toBe(200);
  expect(fabric.getFabricSqlDatabaseConnection).toHaveBeenCalledWith(FAB, 'db1');
});
