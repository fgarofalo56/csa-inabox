/**
 * Which PostgreSQL server an item may use: one it provisioned, or one a tenant
 * admin connected. Every write goes through the in-memory `h.item`, so a test
 * sees exactly what the next request would.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const SUB = '11111111-1111-1111-1111-111111111111';
const armId = (name: string) =>
  `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`;

const h = vi.hoisted(() => ({
  item: null as any,
  uid: 'writer-1',
  query: null as any,
  list: null as any,
  create: null as any,
  servers: new Map<string, any>(),
  audit: [] as any[],
  /** Runs just before the next write to the item, once. */
  race: null as null | (() => void),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: h.uid, upn: `${h.uid}@loom.test`, tid: 't1' }, exp: Date.now() / 1000 + 3600 }),
}));
vi.mock('@/app/api/items/_lib/item-crud', () => ({
  loadOwnedItem: vi.fn(async () => h.item),
  jerr: (error: string, status: number) => Response.json({ ok: false, error }, { status }),
  updateOwnedItem: vi.fn(async (_id: string, _t: string, _o: string, patch: any) => {
    // The real rule: refuse a changed server-owned key, carry an omitted one.
    const { assertNoServerDerivedScopeChange, carryServerDerivedScope } =
      await import('@/app/api/items/_lib/server-derived-scope');
    assertNoServerDerivedScopeChange(patch.state, h.item.state);
    h.item = { ...h.item, state: carryServerDerivedScope(patch.state, h.item.state) };
    return h.item;
  }),
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: vi.fn(async () => ({
    item: () => ({
      read: async () => ({ resource: h.item && JSON.parse(JSON.stringify(h.item)) }),
      replace: async (next: any, o?: any) => {
        const race = h.race; h.race = null; race?.();
        const want = o?.accessCondition?.condition;
        if (want !== undefined && want !== h.item._etag) throw Object.assign(new Error('etag'), { code: 412 });
        h.item = { ...JSON.parse(JSON.stringify(next)), _etag: `${h.item._etag ?? ''}x` };
        return { resource: next };
      },
    }),
  })),
  auditLogContainer: vi.fn(async () => ({ items: { create: async (row: any) => { h.audit.push(row); } } })),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: vi.fn(async () => null) }));
vi.mock('@/lib/azure/postgres-flex-client', () => ({
  PostgresError: class extends Error { status = 502; },
  getServer: vi.fn(async (ref: string) => {
    const found = h.servers.get(ref.split('/').pop()!);
    if (!found) throw Object.assign(new Error('not found'), { status: 404 });
    return found;
  }),
  executePostgresQuery: (...a: unknown[]) => h.query(...a),
  postgresQueryGate: () => null,
  listDatabases: (...a: unknown[]) => h.list(...a),
  listServers: vi.fn(async () => []),
  listServersResult: vi.fn(async () => ({ servers: [], truncatedBy: null, pagesFetched: 1 })),
  createServer: (...a: unknown[]) => h.create(...a),
}));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  KeyVaultError: class extends Error {},
  kvSecretsConfigGate: () => null,
  putKeyVaultSecret: vi.fn(async (name: string) => ({ name })),
}));

import { GET as STATUS, POST as CONNECT } from '../../azure-sql-database/[id]/connect/route';
import { POST as QUERY } from '../[id]/query/route';
import { GET as DATABASES } from '../[id]/databases/route';
import { POST as PROVISION } from '../route';

const addServer = (name: string, extra: Record<string, unknown> = {}) => h.servers.set(name, {
  id: armId(name), name, fqdn: `${name}.postgres.database.azure.com`, createdAt: '2026-01-01T00:00:00Z', ...extra,
});

const params = { params: Promise.resolve({ id: 'i1' }) } as any;
const req = (method: string, body?: unknown, url = 'http://x/') =>
  new NextRequest(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const connect = (server: string) => CONNECT(req('POST', { family: 'postgres', server }), params);
const query = () => QUERY(req('POST', { sql: 'select 1', database: 'app' }), params);
const databases = (server: string) => DATABASES(req('GET', undefined, `http://x/?server=${server}`), params);
const provision = (name: string, itemId = 'i1') => PROVISION(req('POST', {
  name, itemId, resourceGroup: 'rg', location: 'eastus2', administratorLogin: 'loomadm',
  skuName: 'Standard_B1ms', tier: 'Burstable',
}), { params: Promise.resolve({}) } as any);
const asAdmin = () => { h.uid = 'admin-1'; };
const asWriter = () => { h.uid = 'writer-1'; };

beforeEach(() => {
  process.env.LOOM_SUBSCRIPTION_ID = SUB;
  process.env.LOOM_TENANT_ADMIN_OID = 'admin-1';
  delete process.env.LOOM_TENANT_ADMIN_GROUP_ID;
  asWriter();
  h.item = { id: 'i1', workspaceId: 'w1', itemType: 'postgres-flexible-server', state: {} };
  h.audit = [];
  h.race = null;
  h.servers = new Map();
  addServer('shared');
  addServer('other');
  h.query = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0 }));
  h.list = vi.fn(async () => [{ name: 'app' }]);
  h.create = vi.fn(async (a: any) => {
    addServer(a.name, { tags: a.tags });
    return { ok: true, id: armId(a.name) };
  });
});

describe('connecting an existing server', () => {
  // Breaks if the connect route drops its admin test: the writer gets 200.
  it('is refused to a writer, and nothing is stored', async () => {
    const res = await connect('shared');
    expect(res.status).toBe(403);
    const j = await res.json();
    expect(j.code).toBe('admin_only');
    expect(j.reason).toContain('tenant admin');
    expect(h.item.state).toEqual({});
  });

  it('records the admin who connected it, and writers can then use it', async () => {
    asAdmin();
    expect((await connect('shared')).status).toBe(200);
    expect(h.item.state.postgresBinding.connected).toMatchObject({ server: 'shared', setByOid: 'admin-1' });
    asWriter();
    // The editor re-binds on every selection: same server, another database.
    expect((await connect('shared')).status).toBe(200);
    expect(h.item.state.postgresBinding.connected.setByOid).toBe('admin-1');
    expect((await query()).status).toBe(200);
    expect(h.query).toHaveBeenCalledTimes(1);
    const status = await (await STATUS(req('GET'), params)).json();
    expect(status.connectedBy.setBy).toBe('admin-1@loom.test');
    expect(status.canConnectExisting).toBe(false);
  });

  it('keeps a different server refused to the writer afterwards', async () => {
    asAdmin();
    await connect('shared');
    asWriter();
    expect((await connect('other')).status).toBe(403);
    expect(h.item.state.connection.server).toBe('shared');
  });
});

describe('a change made at the moment the record is written', () => {
  const change = (state: any) => () => { h.item = { ...h.item, _etag: 'other', state }; };
  beforeEach(() => { h.item._etag = 'first'; });

  // Breaks if the record is written from the copy the request read first.
  it('survives a connect', async () => {
    asAdmin();
    h.race = change({ note: 'new' });
    expect((await connect('shared')).status).toBe(200);
    expect(h.item.state).toMatchObject({ postgresBinding: { connected: { server: 'shared' } } });
    expect(h.item.state.note).toBe('new');
  });

  it('survives a provision', async () => {
    h.race = change({ postgresBinding: { provisioned: [{ id: armId('first'), name: 'first', provisionId: 'p1', at: 'x' }] } });
    expect((await provision('mine')).status).toBe(201);
    expect(h.item.state.postgresBinding.provisioned.map((p: any) => p.name)).toEqual(['first', 'mine']);
  });

  it('is not undone when an outdated record is dropped', async () => {
    asAdmin();
    await connect('shared');
    addServer('shared', { createdAt: '2027-01-01T00:00:00Z' });
    const now = { server: 'shared', id: armId('shared'), createdAt: '2027-01-01T00:00:00Z', setBy: 'a', setByOid: 'a', at: 'later' };
    h.race = change({ ...h.item.state, postgresBinding: { connected: now } });
    await query();
    expect(h.item.state.postgresBinding.connected).toEqual(now);
  });
});

describe('a connection with no record', () => {
  // Breaks if the wrapper drops the record test: the query runs.
  beforeEach(() => { h.item.state = { connection: { family: 'postgres', server: 'shared' } }; });

  it.each([['writer', asWriter], ['tenant admin', asAdmin]])('runs nothing for a %s', async (_l, as) => {
    as();
    const res = await query();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('admin_only');
    expect(h.query).not.toHaveBeenCalled();
  });

  it('works once a tenant admin connects it', async () => {
    asAdmin();
    await connect('shared');
    expect((await query()).status).toBe(200);
  });
});

describe('database listing', () => {
  // Breaks if the listing route drops its test: the writer sees the names.
  it('is for tenant admins on a server the item has no record of', async () => {
    expect((await databases('shared')).status).toBe(403);
    expect(h.list).not.toHaveBeenCalled();
    asAdmin();
    expect((await databases('shared')).status).toBe(200);
  });
});

describe('a server the item provisioned', () => {
  // Breaks if the provision route stops recording it: every step is 403.
  it('stays usable by the item writers', async () => {
    expect((await provision('mine')).status).toBe(201);
    expect(h.item.state.postgresBinding.provisioned).toEqual([
      { id: armId('mine'), name: 'mine', provisionId: h.servers.get('mine').tags['loom-provision-id'], at: expect.any(String) },
    ]);
    expect((await databases('mine')).status).toBe(200);
    expect((await connect('mine')).status).toBe(200);
    expect((await query()).status).toBe(200);
    expect(h.item.state.postgresBinding.connected).toBeUndefined();
  });

  it('is not recorded when the create fails', async () => {
    h.create = vi.fn(async () => ({ ok: false, error: 'quota', status: 400 }));
    expect((await provision('mine')).status).toBe(400);
    expect(h.item.state.postgresBinding).toBeUndefined();
  });

  it('is not created for an item the caller cannot write', async () => {
    h.item = null;
    expect((await provision('mine')).status).toBe(404);
    expect(h.create).not.toHaveBeenCalled();
  });
});

describe('switching servers', () => {
  // Breaks if the connect route sends the stored record back in the body: the
  // update refuses a changed server-owned key.
  it('lets an admin replace the connected server, and records both changes', async () => {
    asAdmin();
    expect((await connect('shared')).status).toBe(200);
    expect((await connect('other')).status).toBe(200);
    expect(h.item.state.connection.server).toBe('other');
    expect(h.item.state.postgresBinding.connected).toMatchObject({ server: 'other', id: armId('other') });
    expect(h.audit.map((r) => [r.action, r.detail.server, r.detail.previousServer])).toEqual([
      ['postgres-server.connect', 'shared', undefined],
      ['postgres-server.replace', 'other', 'shared'],
    ]);
  });

  // Breaks if the connect route sends the record it loaded back in the body: the
  // stored one has moved on, and the update refuses a changed server-owned key.
  it('keeps a record written while the connect was running', async () => {
    asAdmin();
    await connect('shared');
    const { getServer } = await import('@/lib/azure/postgres-flex-client');
    vi.mocked(getServer).mockImplementationOnce(async () => {
      const state = structuredClone(h.item.state);
      state.postgresBinding.provisioned = [{ id: armId('mine'), name: 'mine', provisionId: 'p', at: 'x' }];
      h.item = { ...h.item, state };
      return h.servers.get('shared');
    });
    expect((await connect('shared')).status).toBe(200);
    expect(h.item.state.postgresBinding.provisioned).toHaveLength(1);
  });

  it('writes no row when only the database changes', async () => {
    asAdmin();
    await connect('shared');
    await connect('shared');
    expect(h.audit).toHaveLength(1);
  });
});

describe('a record names one server, not one name', () => {
  const later = { createdAt: '2026-06-01T00:00:00Z', tags: {} };

  // Breaks if the tag is not compared: the new server of that name is usable.
  it('refuses and drops a provisioned server that was created again', async () => {
    await provision('mine');
    await connect('mine');
    addServer('mine', later);
    expect((await query()).status).toBe(403);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.item.state.postgresBinding.provisioned).toEqual([]);
  });

  // Breaks if createdAt is not compared.
  it('refuses and drops a connected server that was created again', async () => {
    asAdmin();
    await connect('shared');
    addServer('shared', later);
    asWriter();
    expect((await query()).status).toBe(403);
    expect(h.item.state.postgresBinding.connected).toBeUndefined();
  });

  // Breaks if a server is recorded without a creation date.
  it('is not made when Azure returns no creation date', async () => {
    asAdmin();
    addServer('shared', { createdAt: undefined });
    const res = await connect('shared');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('no creation date');
    expect(h.item.state.postgresBinding?.connected).toBeUndefined();
  });

  // Breaks if a missing date on either side counts as a match. An answer without
  // one says nothing about the record, so the record stays.
  it('refuses a connected server when either side has no creation date', async () => {
    asAdmin();
    await connect('shared');
    asWriter();
    addServer('shared', { createdAt: undefined });
    expect((await query()).status).toBe(502);
    expect(h.item.state.postgresBinding.connected).toBeDefined();
    addServer('shared');
    expect((await query()).status).toBe(200);
    h.item.state.postgresBinding.connected.createdAt = undefined;
    h.query.mockClear();
    expect((await query()).status).toBe(403);
    expect(h.query).not.toHaveBeenCalled();
  });

  // Breaks if a missing server keeps its record past the grace period.
  it('drops an absent server, but not one still being created', async () => {
    await provision('mine');
    await connect('mine');
    h.servers.delete('mine');
    expect((await query()).status).toBe(403);
    expect(h.item.state.postgresBinding.provisioned).toHaveLength(1);
    h.item.state.postgresBinding.provisioned[0].at = '2026-01-01T00:00:00Z';
    expect((await query()).status).toBe(403);
    expect(h.item.state.postgresBinding.provisioned).toEqual([]);
  });

  // Breaks if a failed lookup is read as absent.
  it('keeps the record and runs nothing when ARM cannot be read', async () => {
    asAdmin();
    await connect('shared');
    const before = h.item.state.postgresBinding;
    h.servers.set('shared', null);
    h.servers.get = () => { throw Object.assign(new Error('throttled'), { status: 429 }); };
    expect((await query()).status).toBe(502);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.item.state.postgresBinding).toEqual(before);
  });
});

describe('provisioning over an existing server', () => {
  // Breaks if the route trusts the listing alone (it returns nothing here).
  it('is refused before anything is written', async () => {
    const res = await provision('shared');
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('server_exists');
    expect(h.create).not.toHaveBeenCalled();
    expect(h.item.state.postgresBinding).toBeUndefined();
  });
});

describe('which ids reach ARM', () => {
  // Breaks if the resource group of a submitted id is not checked.
  it.each(['..', 'rg?x=1', 'rg#y', 'rg%2fz'])('refuses an id with resource group %s, reading nothing', async (rg) => {
    asAdmin();
    const { getServer } = await import('@/lib/azure/postgres-flex-client');
    vi.mocked(getServer).mockClear();
    const res = await connect(`/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.DBforPostgreSQL/flexibleServers/shared`);
    expect(res.status).toBe(400);
    expect(getServer).not.toHaveBeenCalled();
  });

  // Breaks if a failed lookup is answered as "needs a tenant admin".
  it('reports a failed lookup as itself when listing databases', async () => {
    asAdmin();
    await connect('shared');
    asWriter();
    h.servers.get = () => { throw Object.assign(new Error('throttled'), { status: 429 }); };
    const res = await databases('shared');
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('server_lookup_failed');
  });
});
