/**
 * The Lakebase binding: who may set it, and what is re-checked when it is used.
 * The routes and the binding rules are real; ARM reads, the query driver,
 * item access and Cosmos are replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const session = { claims: { oid: 'writer-1', tid: 'tid-1', groups: [] }, exp: Date.now() / 1000 + 3600 };
vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn(() => session) }));

const h = vi.hoisted(() => ({
  item: null as any,
  access: 'write' as 'write' | 'read' | 'none',
  saved: [] as any[],
  servers: {} as Record<string, any>,
  execQuery: vi.fn(async (..._a: any[]) => ({ columns: [], rows: [], rowCount: 0, executionMs: 1 })),
  createServer: vi.fn(async (..._a: any[]) => ({ ok: true, id: '' })),
  copy: vi.fn(async (..._a: any[]) => ({ ok: true, id: '' })),
}));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: vi.fn(async () => (h.access === 'none' ? null : {
    item: h.item, role: 'Contributor', canWrite: h.access === 'write',
  })),
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: vi.fn(async () => ({
    item: () => ({ replace: vi.fn(async (n: any) => { h.saved.push(n); return { resource: n }; }) }),
  })),
}));
vi.mock('@/lib/azure/postgres-flex-client', async (orig) => {
  const actual: any = await (orig as any)();
  return {
    ...actual,
    postgresQueryGate: () => null,
    executePostgresQuery: (...a: any[]) => h.execQuery(...a),
    createServer: (...a: any[]) => h.createServer(...a),
    createBranch: (...a: any[]) => h.copy(...a),
    createReplica: (...a: any[]) => h.copy(...a),
    listDatabases: vi.fn(async () => []),
    getServer: vi.fn(async (ref: string) => {
      const s = h.servers[ref.split('/').pop() as string];
      if (!s) throw new actual.PostgresError('not found', 404);
      return s;
    }),
  };
});

import { PATCH } from '../[id]/route';
import { POST as QUERY } from '../[id]/query/route';
import { POST as PROVISION } from '../[id]/provision/route';
import { POST as REPLICA } from '../[id]/replicas/route';
import { POST as BRANCH } from '../[id]/branches/route';
import { POST as SNAPSHOT } from '../[id]/snapshot/route';

const idOf = (name: string, sub = 'sub-admin') =>
  `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`;
const BORN = '2026-01-01T00:00:00Z';
const LATER = '2026-06-01T00:00:00Z';
const rec = (name: string) => ({
  createdAt: BORN, name, id: idOf(name), fqdn: `${name}.postgres.database.azure.com`, location: 'eastus', resourceGroup: 'rg',
});
const created = (name: string, extra: Record<string, unknown> = {}) => ({ id: idOf(name), provisionId: `p-${name}`, createdAt: BORN, ...extra });
const params = { params: Promise.resolve({ id: 'lb-1' }) };
const req = (method: string, body: unknown) =>
  new NextRequest('http://x/api', { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const bind = (server: string) => PATCH(req('PATCH', { action: 'bind', server }), params);
const query = () => QUERY(req('POST', { sql: 'select 1' }), params);

beforeEach(() => {
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-admin';
  delete process.env.LOOM_DLZ_SUBSCRIPTION_ID;
  delete process.env.LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS;
  delete process.env.LOOM_TENANT_ADMIN_OID;
  delete process.env.LOOM_TENANT_ADMIN_GROUP_ID;
  process.env.LOOM_POSTGRES_HOST = 'deploy-pg.postgres.database.azure.com';
  process.env.LOOM_WEAVE_PG_FQDN = 'weave-pg.postgres.database.azure.com';
  h.saved.length = 0;
  h.access = 'write';
  h.servers = { mine: rec('mine'), theirs: rec('theirs'), 'deploy-pg': rec('deploy-pg'), 'weave-pg': rec('weave-pg'),
    'deploy-copy': { ...rec('deploy-copy'), sourceServerResourceId: idOf('deploy-pg') } };
  h.item = {
    id: 'lb-1', workspaceId: 'ws-1', itemType: 'lakebase-postgres',
    state: { lakebase: { server: rec('mine'), createdServers: [created('mine')], database: 'app' } },
  };
  h.execQuery.mockClear();
  h.createServer.mockClear();
  h.copy.mockClear();
});

describe('bind', () => {
  // Breaks if the tenant-admin requirement is dropped.
  it('refuses a writer a server this item did not provision, with the reason', async () => {
    const res = await bind('theirs');
    expect(res.status).toBe(403);
    const j = await res.json();
    expect(j.code).toBe('admin_only');
    expect(j.error).toContain('needs a tenant admin');
    expect(h.saved).toHaveLength(0);
  });

  it('lets a tenant admin bind it', async () => {
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    expect((await bind('theirs')).status).toBe(200);
    expect(h.saved[0].state.lakebase).toMatchObject({ server: { id: idOf('theirs') }, adminBind: { serverId: idOf('theirs'), createdAt: BORN, by: 'writer-1' } });
  });

  // Breaks if being bound now counts as provisioned, or if a rebind drops the record.
  it('lets a writer bind again only what an admin bound', async () => {
    h.item.state.lakebase.server = rec('theirs');
    expect((await bind('theirs')).status).toBe(403);
    const adminBind = { serverId: idOf('theirs'), createdAt: BORN, by: 'admin-1', at: '2026-01-01T00:00:00Z' };
    h.item.state.lakebase.adminBind = adminBind;
    expect((await bind('theirs')).status).toBe(200);
    expect(h.saved[0].state.lakebase.adminBind).toEqual(adminBind);
  });

  it('lets a writer bind a server this item provisioned', async () => {
    h.item.state.lakebase.server = undefined;
    expect((await bind('mine')).status).toBe(200);
    expect(h.saved[0].state.lakebase.server.id).toBe(idOf('mine'));
  });

  // Breaks if a bind is recorded without the date that identifies the server.
  it('is refused to a tenant admin when Azure returns no creation date', async () => {
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    h.servers.theirs = { ...rec('theirs'), createdAt: undefined };
    const res = await bind('theirs');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('no creation date');
    expect(h.saved).toHaveLength(0);
  });

  // Breaks if the platform refusal is skipped for admins.
  it('refuses a platform server to a tenant admin too', async () => {
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    const res = await bind('weave-pg');
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('platform PostgreSQL servers');
    expect(h.saved).toHaveLength(0);
  });
});

describe("the deployment's own Lakebase server", () => {
  const bound = (extra: Record<string, unknown> = {}) => {
    h.item.state.lakebase = { server: rec('deploy-pg'), database: 'app', ...extra };
  };
  const record = { serverId: idOf('deploy-pg'), createdAt: BORN, by: 'admin-1', at: '2026-01-01T00:00:00Z' };

  // Breaks if a writer can bind it, including through this item's own server list.
  it('is not bindable by a writer, even when listed as this item\'s own', async () => {
    h.item.state.lakebase.createdServers = [created('deploy-pg'), created('deploy-copy')];
    for (const name of ['deploy-pg', 'deploy-copy']) {
      const res = await bind(name);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain('tenant admin must bind it');
    }
    expect(h.saved).toHaveLength(0);
  });

  // Breaks if the admin bind is refused or leaves no record.
  it('is bound by a tenant admin, who is recorded', async () => {
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    expect((await bind('deploy-pg')).status).toBe(200);
    expect(h.saved[0].state.lakebase.adminBind).toMatchObject({ serverId: idOf('deploy-pg'), by: 'writer-1' });
  });

  // Breaks if a bound server is used without the record, or with one for another server.
  it.each([
    ['no record', {}],
    ['a record for another server', { adminBind: { ...record, serverId: idOf('mine') } }],
    ['a record without a creation date', { adminBind: { ...record, createdAt: undefined } }],
    ['a record of an earlier server of that name', { adminBind: { ...record, createdAt: '2025-01-01T00:00:00Z' } }],
  ])('asks for an admin to bind it again when there is %s', async (_label, extra) => {
    bound(extra);
    const res = await query();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('tenant admin must bind it');
    expect(h.execQuery).not.toHaveBeenCalled();
  });

  // Breaks if the query no longer tells the client about the admin bind.
  it('is queried by a writer once an admin has bound it', async () => {
    bound({ adminBind: record });
    expect((await query()).status).toBe(200);
    expect(h.execQuery).toHaveBeenCalledWith(
      'deploy-pg.postgres.database.azure.com', 'app', 'select 1', undefined, { lakebaseBinding: true },
    );
  });

  // Breaks if a writer can copy its data to a new server.
  it.each([['replica', REPLICA], ['branch', BRANCH]] as const)('needs a tenant admin to make a %s', async (_l, post) => {
    bound({ adminBind: record });
    const res = await post(req('POST', { newServerName: 'fresh' }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('admin_only');
  });
});

describe('an existing binding is re-checked on use', () => {
  // Breaks if a bound server is used that the item did not create and no admin bound.
  it('needs a server this item created, or one a tenant admin bound', async () => {
    const lakebase = h.item.state.lakebase;
    lakebase.server = rec('theirs');
    const res = await query();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain('needs a tenant admin');
    lakebase.adminBind = { serverId: idOf('mine'), createdAt: BORN, by: 'admin-1', at: 'x' };
    expect((await query()).status).toBe(403);
    expect(h.execQuery).not.toHaveBeenCalled();
    lakebase.adminBind.serverId = idOf('theirs');
    expect((await query()).status).toBe(200);
    lakebase.adminBind = undefined;
    lakebase.createdServers = [created('theirs')];
    expect((await query()).status).toBe(200);
  });

  // Breaks if the ARM id alone identifies the server, for either kind of record.
  it.each([
    ['this item created', { createdServers: [created('mine')] }],
    ['a tenant admin bound', { createdServers: [], adminBind: { serverId: idOf('mine'), createdAt: BORN, by: 'a', at: BORN } }],
  ])('refuses a server %s once it has been created again', async (_label, extra) => {
    Object.assign(h.item.state.lakebase, extra);
    expect((await query()).status).toBe(200);
    h.execQuery.mockClear();
    h.servers.mine = { ...rec('mine'), createdAt: LATER };
    expect((await query()).status).toBe(403);
    expect((await bind('mine')).status).toBe(403);
    h.servers.mine = { ...rec('mine'), createdAt: undefined };
    expect((await query()).status).toBe(403);
    expect(h.execQuery).not.toHaveBeenCalled();
  });

  // Breaks if a missing date on both sides counts as the same date.
  it('refuses when neither the record nor Azure has a creation date', async () => {
    h.servers.mine = { ...rec('mine'), createdAt: undefined };
    Object.assign(h.item.state.lakebase, { createdServers: [created('mine', { createdAt: undefined })] });
    expect((await query()).status).toBe(403);
    h.item.state.lakebase.adminBind = { serverId: idOf('mine'), by: 'a', at: BORN };
    expect((await query()).status).toBe(403);
    expect(h.execQuery).not.toHaveBeenCalled();
  });

  // Breaks if a record that holds no date, or only ids, still permits the server.
  it.each([
    ['ids only', { createdServers: undefined, provisionedServerIds: [idOf('mine')], branches: [{ serverId: idOf('mine') }] }],
    ['an admin bind without a date', { createdServers: [], adminBind: { serverId: idOf('mine'), by: 'a', at: BORN } }],
  ])('needs a tenant admin to bind again with %s, and works after', async (_label, extra) => {
    Object.assign(h.item.state.lakebase, extra);
    expect((await query()).status).toBe(403);
    expect((await bind('mine')).status).toBe(403);
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    expect((await bind('mine')).status).toBe(200);
    h.item = h.saved[0];
    delete process.env.LOOM_TENANT_ADMIN_OID;
    expect((await query()).status).toBe(200);
  });

  // Breaks if the snapshot route does not wait for the check.
  it('saves no snapshot for a refused server', async () => {
    h.item.state.lakebase.server = rec('theirs');
    expect((await SNAPSHOT(req('POST', {}), params)).status).toBe(403);
    expect(h.saved).toHaveLength(0);
    h.item.state.lakebase.server = rec('mine');
    expect((await SNAPSHOT(req('POST', {}), params)).status).toBe(200);
  });

  // Breaks if the stored fqdn is what gets connected to.
  it("connects to the FQDN ARM returns, not the stored one", async () => {
    h.item.state.lakebase.server = { ...rec('mine'), fqdn: 'elsewhere.example' };
    expect((await query()).status).toBe(200);
    expect(h.execQuery).toHaveBeenCalledWith('mine.postgres.database.azure.com', 'app', 'select 1');
  });

  it.each([
    ['an unmanaged subscription', idOf('mine', 'sub-other')],
    ['a platform server', idOf('weave-pg')],
    ['a value that is not a server id', '/subscriptions/sub-admin/x'],
  ])('refuses a stored binding that names %s', async (_label, id) => {
    h.item.state.lakebase.server = { ...rec('mine'), id };
    expect([400, 403]).toContain((await query()).status);
    expect(h.execQuery).not.toHaveBeenCalled();
  });
});

describe('provision', () => {
  const spec = (name: string) => ({
    name, resourceGroup: 'rg', location: 'eastus', administratorLogin: 'a', administratorLoginPassword: 'p',
    skuName: 'Standard_B1ms',
  });

  // Breaks if the unused-name check is dropped.
  it('refuses the name of an existing server', async () => {
    const res = await PROVISION(req('POST', spec('theirs')), params);
    expect(res.status).toBe(409);
    expect(h.createServer).not.toHaveBeenCalled();
    expect(h.saved).toHaveLength(0);
  });

  it('creates a new server for a writer and records it as this item\'s own', async () => {
    h.createServer.mockImplementation(async () => {
      h.servers.fresh = rec('fresh');
      return { ok: true, id: idOf('fresh') };
    });
    expect((await PROVISION(req('POST', spec('fresh')), params)).status).toBe(202);
    const tag = h.createServer.mock.calls[0][0].tags['loom-provision-id'];
    expect(tag).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.saved[0].state.lakebase.createdServers).toEqual([{ id: idOf('fresh'), provisionId: tag, createdAt: BORN }, created('mine')]);
  });

  // Breaks if a server Azure does not list yet is recorded with nothing that identifies it.
  it.each([
    ['provision', PROVISION, () => spec('fresh'), h.createServer],
    ['branch', BRANCH, () => ({ newServerName: 'fresh' }), h.copy],
    ['replica', REPLICA, () => ({ newServerName: 'fresh' }), h.copy],
  ] as const)('%s: a server listed later is recognised by the tag its create set', async (_l, post, body, create) => {
    create.mockImplementation(async () => ({ ok: true, id: `${idOf('fresh')}?api-version=1` }));
    expect((await post(req('POST', body()), params)).status).toBe(202);
    const tags = create.mock.calls[0][0].tags;
    h.item = h.saved[0];
    h.servers.fresh = { ...rec('fresh'), tags };
    expect((await bind('fresh')).status).toBe(200);
    h.servers.fresh = { ...rec('fresh'), tags: { 'loom-provision-id': 'another' } };
    expect((await bind('fresh')).status).toBe(403);
  });

  // Breaks if a create may address a server that was created again under an owned id.
  it('submits again only the server it created', async () => {
    h.createServer.mockImplementation(async () => ({ ok: true, id: idOf('mine') }));
    expect((await PROVISION(req('POST', spec('mine')), params)).status).toBe(202);
    h.createServer.mockClear();
    h.servers.mine = { ...rec('mine'), createdAt: LATER };
    expect((await PROVISION(req('POST', spec('mine')), params)).status).toBe(409);
    expect(h.createServer).not.toHaveBeenCalled();
  });
});

// The admin rules apply on top of item access, for a tenant admin too. Each
// breaks if a route stops resolving the item with write access.
describe('item access comes first', () => {
  const routes = [
    ['bind', () => bind('mine')],
    ['replica', () => REPLICA(req('POST', { newServerName: 'fresh' }), params)],
    ['branch', () => BRANCH(req('POST', { newServerName: 'fresh' }), params)],
  ] as const;

  it.each(routes)('%s: 404 with no access, 403 read-only', async (_label, call) => {
    process.env.LOOM_TENANT_ADMIN_OID = 'writer-1';
    h.access = 'none';
    expect((await call()).status).toBe(404);
    h.access = 'read';
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('forbidden');
    expect(h.saved).toHaveLength(0);
  });
});
