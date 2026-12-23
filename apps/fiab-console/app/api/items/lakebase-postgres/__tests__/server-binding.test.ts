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

const idOf = (name: string, sub = 'sub-admin') =>
  `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`;
const rec = (name: string) => ({
  name, id: idOf(name), fqdn: `${name}.postgres.database.azure.com`, location: 'eastus', resourceGroup: 'rg',
});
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
    state: { lakebase: { server: rec('mine'), provisionedServerIds: [idOf('mine')], database: 'app' } },
  };
  h.execQuery.mockClear();
  h.createServer.mockClear();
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
    expect(h.saved[0].state.lakebase.server.id).toBe(idOf('theirs'));
  });

  it('lets a writer bind a server this item provisioned', async () => {
    h.item.state.lakebase.server = undefined;
    expect((await bind('mine')).status).toBe(200);
    expect(h.saved[0].state.lakebase.server.id).toBe(idOf('mine'));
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
  const record = { serverId: idOf('deploy-pg'), by: 'admin-1', at: '2026-01-01T00:00:00Z' };

  // Breaks if a writer can bind it, including through this item's own server list.
  it('is not bindable by a writer, even when listed as this item\'s own', async () => {
    h.item.state.lakebase.provisionedServerIds = [idOf('deploy-pg'), idOf('deploy-copy')];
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
    expect(h.saved[0].state.lakebase.provisionedServerIds).toEqual([idOf('fresh'), idOf('mine')]);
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
