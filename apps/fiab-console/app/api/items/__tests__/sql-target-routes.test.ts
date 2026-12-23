/**
 * Every route that opens a SQL connection with the Console identity: who may
 * call it, and which databases the item may use.
 *
 * The SQL clients are real; only the `mssql` driver, the credential, Cosmos and
 * Azure Resource Manager are stood in. A refusal is asserted as zero token
 * requests and zero pools, so a route that loses its check turns these red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  oid: 'writer' as string | null,
  docs: new Map<string, any>(),
  conns: new Map<string, any>(),
  tokens: [] as string[],
  pools: [] as any[],
  queries: [] as string[],
  audits: [] as any[],
  signInFails: false,
}));

vi.mock('@azure/identity', () => {
  class Cred {
    async getToken(scope: string) { h.tokens.push(scope); return { token: 'TOK', expiresOnTimestamp: Date.now() + 3_600_000 }; }
  }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('mssql', async () => {
  const real = await vi.importActual<any>('mssql');
  class ConnectionPool {
    static parseConnectionString = (s: string) => (real.default ?? real).ConnectionPool.parseConnectionString(s);
    connected = false; // never reported open, so each call builds a pool this test can count
    constructor(public config: any) { h.pools.push(config); }
    async connect() { if (h.signInFails) throw new Error('Login failed for user'); return this; }
    async close() { /* nothing open */ }
    on() { /* pool errors */ }
    request() {
      const run = async (q: string) => { h.queries.push(q); return { recordset: [], recordsets: [[]], rowsAffected: [0] }; };
      return { on() { /* info */ }, input() { return this; }, cancel() { /* unused */ }, query: run, batch: run };
    }
  }
  return { default: { ...(real.default ?? real), ConnectionPool } };
});
vi.mock('@/lib/azure/sql-host-inventory', () => ({
  listSqlHosts: async () => ({ hosts: ['mine.database.windows.net', 'loomctl.database.windows.net'], incomplete: '' }),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => (h.oid ? { claims: { oid: h.oid, upn: `${h.oid}@loom.test`, tid: 't', groups: [] }, exp: 9_999_999_999 } : null),
  tenantScopeId: () => 't',
}));
const mayUse = (oid: string, allowRead?: boolean) => ['writer', 'admin'].includes(oid) || (!!allowRead && oid === 'reader');
vi.mock('@/lib/auth/workspace-guard', async () => ({
  ...(await vi.importActual<any>('@/lib/auth/workspace-guard')),
  authorizeWorkspace: async (s: any, ws: string, o: any = {}) =>
    (ws === 'w1' && mayUse(s.claims.oid, o.allowReadRoles) ? null : NextResponse.json({ ok: false, error: 'workspace not found' }, { status: 404 })),
}));
vi.mock('@/app/api/items/_lib/item-crud', async () => ({
  ...(await vi.importActual<any>('@/app/api/items/_lib/item-crud')),
  loadOwnedItem: async (id: string, type: string, oid: string, o: any = {}) => {
    const d = h.docs.get(id);
    return d && d.itemType === type && mayUse(oid, o.allowReadRoles) ? structuredClone(d) : null;
  },
}));
vi.mock('@/lib/azure/cosmos-client', async () => {
  const store = (map: Map<string, any>) => ({
    items: {
      query: (q: any) => ({ fetchAll: async () => ({ resources: [map.get(q.parameters?.[0]?.value)].filter(Boolean) }) }),
      create: async (d: any) => { map.set(d.id, d); return { resource: d }; },
      upsert: async (d: any) => { map.set(d.id, d); return { resource: d }; },
    },
    item: (id: string) => ({
      read: async () => ({ resource: map.get(id) }),
      replace: async (d: any) => { map.set(id, d); return { resource: d }; },
    }),
  });
  return {
    ...(await vi.importActual<any>('@/lib/azure/cosmos-client')),
    itemsContainer: async () => store(h.docs),
    workspacesContainer: async () => store(new Map([['w1', { id: 'w1' }]])),
    connectionsContainer: async () => store(h.conns),
    auditLogContainer: async () => ({ items: { create: async (d: any) => { h.audits.push(d); } } }),
  };
});
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));

const arm = vi.hoisted(() => ({
  listServers: vi.fn(), getDatabase: vi.fn(), createDatabase: vi.fn(), getAadAdmin: vi.fn(), setAadAdmin: vi.fn(),
}));
vi.mock('@/lib/azure/azure-sql-client', async () => ({ ...(await vi.importActual<any>('@/lib/azure/azure-sql-client')), ...arm }));

import { resetSqlHostCache } from '@/lib/azure/sql-host-policy';

const MINE = 'mine.database.windows.net';
const GROUP = '11111111-1111-4111-8111-111111111111';
const OTHER_ADMIN = '22222222-2222-4222-8222-222222222222';
const connected = (server = MINE, database = 'app') => ({ sqlBinding: { connected: [{ host: server, database }] } });
const put = (id: string, itemType: string, state: any = {}) => h.docs.set(id, { id, itemType, workspaceId: 'w1', state });

type Reply = { status: number; body: any };
async function call(mod: Promise<any>, method: string, url: string, body?: unknown, params: Record<string, string> = {}): Promise<Reply> {
  const req = new NextRequest(`http://localhost${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const res: Response = await (await mod)[method](req, { params: Promise.resolve(params) });
  return { status: res.status, body: await res.json() };
}
const nothingSent = () => { expect(h.tokens).toEqual([]); expect(h.pools).toEqual([]); };

const ENV = ['LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_COPYJOB_CONTROL_SQL_SERVER', 'LOOM_AZURE_SQL_DEFAULT_SERVER',
  'LOOM_AZURE_SQL_DEFAULT_DB', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB',
  'LOOM_SYNAPSE_WORKSPACE', 'LOOM_UAMI_CLIENT_ID', 'LOOM_UAMI_RESOURCE_ID', 'LOOM_BRONZE_URL'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  process.env.LOOM_COPYJOB_CONTROL_SQL_SERVER = 'loomctl';
  h.oid = 'writer'; h.signInFails = false;
  h.docs.clear(); h.conns.clear();
  for (const a of [h.tokens, h.pools, h.queries, h.audits]) a.length = 0;
  resetSqlHostCache();
  vi.clearAllMocks();
  arm.getDatabase.mockReset(); // drops a queued 404 the previous test did not use
  arm.listServers.mockResolvedValue([{ name: 'mine', fqdn: MINE }, { name: 'loomctl', fqdn: 'loomctl.database.windows.net' }]);
  arm.getDatabase.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404 })).mockResolvedValue({ status: 'Online' });
  arm.createDatabase.mockResolvedValue({ ok: true, id: 'x', status: 'Online' });
  arm.getAadAdmin.mockResolvedValue(null);
  arm.setAadAdmin.mockResolvedValue({});
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

/** Routes on a saved item: name, item type, who needs which access, and the call. */
const ITEM_ROUTES: Array<{ name: string; type: string; needsWrite: boolean; go: (server: string, database: string) => Promise<Reply> }> = [
  {
    name: 'sqldb list', type: 'azure-sql-database', needsWrite: false,
    go: (s, d) => call(import('@/app/api/sqldb/tables/route'), 'GET', `/x?id=i1&server=${s}&database=${d}`),
  },
  {
    name: 'sqldb change', type: 'azure-sql-database', needsWrite: true,
    go: (s, d) => call(import('@/app/api/sqldb/tables/route'), 'DELETE', `/x?id=i1&server=${s}&database=${d}&objectId=5`),
  },
  {
    name: 'paginated-report preview', type: 'paginated-report', needsWrite: true,
    go: (server, database) => call(import('@/app/api/items/paginated-report/[id]/preview/route'), 'POST', '/x',
      { dataSource: { type: 'AzureSQL', server, database }, query: 'SELECT 1' }, { id: 'i1' }),
  },
  {
    name: 'paginated-report preview (Synapse)', type: 'paginated-report', needsWrite: true,
    go: (server, database) => call(import('@/app/api/items/paginated-report/[id]/preview/route'), 'POST', '/x',
      { dataSource: { type: 'Synapse', server, database }, query: 'SELECT 1' }, { id: 'i1' }),
  },
  ...(['test', 'tables'] as const).flatMap((action) => (['azure-sql', 'synapse-dedicated'] as const).map((sourceType) => ({
    name: `semantic-model ${action} (${sourceType})`, type: 'semantic-model', needsWrite: true,
    go: (server: string, database: string) => call(import('@/app/api/items/semantic-model/[id]/datasource/route'), 'PUT',
      '/x?itemId=i1&workspaceId=w1', { action, sourceType, server, database }, { id: 'i1' }),
  }))),
  {
    name: 'dab schema', type: 'data-api-builder', needsWrite: false,
    go: (s, d) => call(import('@/app/api/dab/sources/[kind]/schema/route'), 'GET', `/x?itemId=i1&server=${s}&database=${d}`, undefined, { kind: 'mssql' }),
  },
  {
    name: 'dab columns', type: 'data-api-builder', needsWrite: false,
    go: (s, d) => call(import('@/app/api/dab/sources/[kind]/columns/route'), 'GET', `/x?itemId=i1&server=${s}&database=${d}&objectId=5`, undefined, { kind: 'mssql' }),
  },
];

describe.each(ITEM_ROUTES)('$name', ({ type, needsWrite, go }) => {
  it('needs access to the item', async () => {
    put('i1', type, connected());
    h.oid = 'stranger';
    expect((await go(MINE, 'app')).status).toBe(404);
    h.oid = 'reader';
    const r = await go(MINE, 'app');
    if (needsWrite) { expect(r.status).toBe(404); nothingSent(); } else expect(h.pools.length).toBeGreaterThan(0);
  });

  it.each([
    ['nothing recorded', {}],
    ['another database recorded', connected(MINE, 'other')],
    ['the item\'s own state naming the target', { connection: { family: 'azure-sql', server: MINE, database: 'app' }, server: MINE }],
  ])('refuses an unconnected database with %s, for an admin too', async (_n, state) => {
    put('i1', type, state);
    for (const oid of ['writer', 'admin']) {
      h.oid = oid;
      const r = await go(MINE, 'app');
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject({
        ok: false, code: 'admin_only', reason: expect.stringContaining('needs a tenant admin'),
        sqlTarget: { server: MINE, database: 'app' }, canConnect: oid === 'admin',
      });
    }
    nothingSent();
  });

  it('refuses a platform database whatever is recorded', async () => {
    put('i1', type, connected('loomctl.database.windows.net', 'loom-control'));
    expect(await go('loomctl', 'loom-control')).toMatchObject({ status: 403, body: { code: 'platform_database' } });
    nothingSent();
  });

  it('uses a connected database, with the Console token sent to that host', async () => {
    put('i1', type, connected());
    await go(MINE, 'app');
    expect(new Set(h.pools.map((p) => `${p.server}/${p.database}`))).toEqual(new Set([`${MINE}/app`]));
  });

  it('refuses a connected host that Azure no longer lists', async () => {
    put('i1', type, connected('gone.database.windows.net'));
    const r = await go('gone.database.windows.net', 'app');
    expect(r).toMatchObject({ status: 403, body: { ok: false, error: expect.stringContaining('not a SQL server') } });
    nothingSent();
  });
});

describe('sqldb without a saved item', () => {
  const list = (q: string) => call(import('@/app/api/sqldb/tables/route'), 'GET', `/x?${q}`);
  it('asks to save first, and never uses a server from the request', async () => {
    expect((await list(`server=${MINE}&database=app`)).body.code).toBe('item_required');
    expect((await list(`id=new&server=${MINE}&database=app`)).body.code).toBe('item_required');
    expect((await list(`id=nope&server=${MINE}&database=app`)).status).toBe(404);
    nothingSent();
  });

  it('for an id that is not a Loom item, needs the workspace and ignores a server in the request', async () => {
    process.env.LOOM_AZURE_SQL_DEFAULT_SERVER = 'dflt';
    process.env.LOOM_AZURE_SQL_DEFAULT_DB = 'shared';
    expect((await list(`id=fab&workspaceId=w2&server=${MINE}&database=app`)).status).toBe(404);
    nothingSent();
    expect((await list(`id=fab&workspaceId=w1&server=${MINE}&database=app`)).status).toBe(200);
    expect(new Set(h.pools.map((p) => `${p.server}/${p.database}`))).toEqual(new Set(['dflt.database.windows.net/shared']));
  });

  it('uses the deployment default for an unbound item', async () => {
    process.env.LOOM_AZURE_SQL_DEFAULT_SERVER = 'dflt';
    process.env.LOOM_AZURE_SQL_DEFAULT_DB = 'shared';
    put('i1', 'azure-sql-database');
    expect((await list('id=i1')).status).toBe(200);
    expect(h.pools[0]).toMatchObject({ server: 'dflt.database.windows.net', database: 'shared' });
    h.pools.length = 0; h.tokens.length = 0;
    expect((await list('id=i1&server=dflt&database=payroll')).status).toBe(403); // another database there needs a record
    nothingSent();
  });
});

describe('routes that run before the item exists', () => {
  const body = (server: string, database = 'app') => ({ sourceType: 'AzureSqlDatabase', server, database });
  const ROUTES: Array<[string, (ws: string | undefined, server: string, database?: string) => Promise<Reply>]> = [
    ['mirror source-tables', (workspaceId, s, d) => call(import('@/app/api/items/mirrored-database/source-tables/route'), 'POST', '/x', { workspaceId, ...body(s, d) })],
    ['mirror verify', (workspaceId, s, d) => call(import('@/app/api/items/mirrored-database/verify/route'), 'POST', '/x', { workspaceId, ...body(s, d) })],
    ['cdc source-tables', (ws, s, d) => call(import('@/app/api/cdc/connectors/source-tables/route'), 'POST', ws ? `/x?workspaceId=${ws}` : '/x', body(s, d))],
  ];
  it.each(ROUTES)('%s needs a workspace the caller can edit', async (_n, go) => {
    expect((await go(undefined, MINE)).status).toBe(400);
    expect((await go('w2', MINE)).status).toBe(404);
    h.oid = 'reader';
    expect((await go('w1', MINE)).status).toBe(404);
    nothingSent();
  });
  it.each(ROUTES)('%s refuses an unlisted host and a platform database, and says why', async (_n, go) => {
    expect(await go('w1', 'sql.example.com')).toMatchObject({ status: 403, body: { code: 'sql_host_refused' } });
    expect(await go('w1', 'loomctl', 'loom-control')).toMatchObject({ status: 403, body: { code: 'sql_host_refused' } });
    nothingSent();
  });
  it.each(ROUTES)('%s reads a listed server', async (_n, go) => {
    expect((await go('w1', MINE)).body.ok).toBe(true);
    expect(h.pools[0].server).toBe(MINE);
  });
});

describe('connecting a database to an item', () => {
  const mod = () => import('@/app/api/items/[type]/[id]/sql-connection/route');
  const p = { type: 'mirrored-database', id: 'i1' };
  beforeEach(() => put('i1', 'mirrored-database', { note: 'kept' }));

  it('is for tenant admins who can edit the item', async () => {
    expect(await call(mod(), 'POST', '/x', { server: MINE, database: 'app' }, p)).toMatchObject({ status: 403, body: { code: 'admin_only' } });
    h.oid = 'stranger';
    expect((await call(mod(), 'POST', '/x', { server: MINE, database: 'app' }, p)).status).toBe(404);
    expect(h.docs.get('i1').state).toEqual({ note: 'kept' });
  });

  it('records the checked host, audits it, and is then usable and removable by an editor', async () => {
    h.oid = 'admin';
    expect((await call(mod(), 'POST', '/x', { server: 'MINE', database: 'App' }, p)).status).toBe(200);
    expect(h.docs.get('i1').state).toMatchObject({ note: 'kept', sqlBinding: { connected: [{ host: MINE, database: 'app', setByOid: 'admin' }] } });
    expect(h.audits[0]).toMatchObject({ action: 'sql-database.connect', actorOid: 'admin', detail: { server: MINE, database: 'app' } });
    h.oid = 'reader';
    const q = `/x?server=mine&database=app`;
    expect((await call(mod(), 'GET', q, undefined, p)).body).toMatchObject({ allowed: true, canConnect: false });
    h.oid = 'writer';
    expect((await call(mod(), 'DELETE', '/x', { server: MINE, database: 'app' }, p)).status).toBe(200);
    expect((await call(mod(), 'GET', q, undefined, p)).body).toMatchObject({ allowed: false });
  });

  it('refuses hosts and databases the policy refuses', async () => {
    h.oid = 'admin';
    expect((await call(mod(), 'POST', '/x', { server: 'sql.example.com', database: 'd' }, p)).body.code).toBe('sql_host_refused');
    expect((await call(mod(), 'POST', '/x', { server: 'loomctl', database: 'loom-control' }, p)).status).toBe(403);
    expect(h.docs.get('i1').state).toEqual({ note: 'kept' });
  });

  it('a server connection covers server actions, not its databases', async () => {
    h.oid = 'admin';
    await call(mod(), 'POST', '/x', { server: MINE }, p);
    expect((await call(mod(), 'GET', '/x?server=mine', undefined, p)).body.allowed).toBe(true);
    expect((await call(mod(), 'GET', '/x?server=mine&database=app', undefined, p)).body.allowed).toBe(false);
  });
});

describe('azure-sql-database item', () => {
  const connect = () => call(import('@/app/api/items/azure-sql-database/[id]/connect/route'), 'POST', '/x',
    { family: 'azure-sql', server: 'mine', database: 'app' }, { id: 'i1' });

  it('selects only a database the item may use', async () => {
    put('i1', 'azure-sql-database');
    expect(await connect()).toMatchObject({ status: 403, body: { code: 'admin_only' } });
  });

  it('create-db refuses an existing name, and records the one it creates', async () => {
    const create = (name: string, server = 'mine') => call(import('@/app/api/items/azure-sql-database/[id]/create-db/route'), 'POST', '/x', { server, name }, { id: 'i1' });
    put('i1', 'azure-sql-database');
    expect((await create('loom-control', 'loomctl')).status).toBe(403);
    expect((await create('a/../b')).status).toBe(400);
    expect((await create('fresh')).status).toBe(201);
    expect(h.docs.get('i1').state.sqlBinding.provisioned).toMatchObject([{ host: MINE, database: 'fresh' }]);
    arm.createDatabase.mockClear();
    expect(await create('taken')).toMatchObject({ status: 409, body: { code: 'database_exists' } });
    expect(arm.createDatabase).not.toHaveBeenCalled();
  });

  it('the server Entra admin is changed only by a tenant admin, on a connected server', async () => {
    const set = () => call(import('@/app/api/items/azure-sql-database/[id]/aad-admin/route'), 'PUT', '/x', { login: 'g', sid: GROUP }, { id: 'i1' });
    const connection = { family: 'azure-sql', server: 'mine', database: 'app' };
    put('i1', 'azure-sql-database', { connection, sqlBinding: { provisioned: [{ host: MINE, database: 'app' }] } });
    h.oid = 'admin';
    expect((await set()).status).toBe(403); // a database Loom created does not cover the server
    put('i1', 'azure-sql-database', { connection, sqlBinding: { connected: [{ host: MINE }] } });
    h.oid = 'writer';
    expect((await set()).status).toBe(403);
    expect(arm.setAadAdmin).not.toHaveBeenCalled();
    h.oid = 'admin';
    expect((await set()).status).toBe(200);
  });
});

describe('stored connections that sign in as the Loom identity', () => {
  const base = { name: 'c', type: 'azure-sql', authMethod: 'entra-mi', host: MINE, database: 'app' };
  const create = (b: any = base) => call(import('@/app/api/connections/route'), 'POST', '/x', b);
  const doc = (extra: any = {}) => h.conns.set('c1', { id: 'c1', tenantId: h.oid, ...base, ...extra });
  const preview = () => call(import('@/app/api/connections/[id]/preview/route'), 'POST', '/x', { objectRef: { mode: 'table', table: 't', schema: 'dbo' } }, { id: 'c1' });
  const objects = () => call(import('@/app/api/connections/[id]/objects/route'), 'POST', '/x', { level: 'schema' }, { id: 'c1' });
  const test = () => call(import('@/app/api/connections/[id]/test/route'), 'POST', '/x', {}, { id: 'c1' });
  const patch = (b: any) => call(import('@/app/api/connections/[id]/route'), 'PATCH', '/x', b, { id: 'c1' });

  it('are created by a tenant admin, who is recorded on them', async () => {
    expect(await create()).toMatchObject({ status: 403, body: { code: 'admin_only' } });
    expect(h.conns.size).toBe(0);
    h.oid = 'admin';
    expect((await create()).body.ok).toBe(true);
    expect([...h.conns.values()][0].consoleIdentityTarget).toMatchObject({ host: MINE, database: 'app', setByOid: 'admin' });
  });

  it('are not usable without that record, or once the target changed', async () => {
    for (const extra of [{}, { consoleIdentityTarget: { host: MINE, database: 'other' } }, { consoleIdentityTarget: { host: 'x.database.windows.net', database: 'app' } }]) {
      doc(extra);
      for (const go of [objects, test, preview]) expect((await go()).status).toBe(403);
    }
    nothingSent();
  });

  it('are usable with it', async () => {
    doc({ consoleIdentityTarget: { host: MINE, database: 'app' } });
    expect((await objects()).status).toBe(200);
    expect((await test()).body.ok).toBe(true);
    expect((await preview()).status).toBe(200);
    expect(h.pools.length).toBeGreaterThanOrEqual(3);
    expect(h.pools.every((p) => p.server === MINE)).toBe(true);
  });

  it('keep the record on a rename, and need an admin for a new target or sign-in', async () => {
    doc({ consoleIdentityTarget: { host: MINE, database: 'app' } });
    expect((await patch({ name: 'renamed' })).status).toBe(200);
    expect(h.conns.get('c1')).toMatchObject({ name: 'renamed', consoleIdentityTarget: { database: 'app' } });
    expect((await patch({ database: 'payroll' })).status).toBe(403);
    expect(h.conns.get('c1').database).toBe('app');
  });

  it('a request body cannot supply the record', async () => {
    doc();
    await patch({ name: 'n', consoleIdentityTarget: { host: MINE, database: 'app' } });
    expect(h.conns.get('c1').consoleIdentityTarget).toBeUndefined();
  });

  it('the pre-save test needs a tenant admin too', async () => {
    const pre = () => call(import('@/app/api/connections/test/route'), 'POST', '/x', base);
    expect((await pre()).status).toBe(403);
    nothingSent();
    h.oid = 'admin';
    expect((await pre()).body.ok).toBe(true);
  });
});

describe('dab/deploy-source', () => {
  const mod = () => import('@/app/api/dab/deploy-source/route');
  const deploy = (b: any = {}) => call(mod(), 'POST', '/x', { target: 'sql', name: 'newdb', itemId: 'd1', server: 'mine', ...b });
  beforeEach(() => { put('d1', 'data-api-builder'); h.oid = 'admin'; });
  const nothingCreated = () => { expect(arm.createDatabase).not.toHaveBeenCalled(); expect(arm.setAadAdmin).not.toHaveBeenCalled(); };

  it('is for tenant admins, listing included', async () => {
    h.oid = 'writer';
    expect(await deploy()).toMatchObject({ status: 403, body: { code: 'admin_only', reason: expect.stringContaining('tenant admin') } });
    expect((await call(mod(), 'GET', '/x')).status).toBe(403);
    expect(arm.listServers).not.toHaveBeenCalled();
    nothingCreated();
  });

  it('refuses to replace an existing server admin, before creating anything', async () => {
    arm.getAadAdmin.mockResolvedValue({ login: 'dba-team', sid: OTHER_ADMIN });
    expect(await deploy({ adminGroupSid: GROUP })).toMatchObject({
      status: 409, body: { code: 'server_admin_exists', error: expect.stringContaining('dba-team') },
    });
    nothingCreated();
  });

  it('keeps the existing admin when none is requested, and says so', async () => {
    arm.getAadAdmin.mockResolvedValue({ login: 'dba-team', sid: OTHER_ADMIN });
    const r = await deploy();
    expect(r.status).toBe(200);
    expect(arm.setAadAdmin).not.toHaveBeenCalled();
    expect(r.body.steps.find((s: any) => s.step === 'grant-admin')).toMatchObject({ state: 'skipped', detail: expect.stringContaining('dba-team') });
  });

  it('sets the admin only when the server has none', async () => {
    await deploy({ adminGroupSid: GROUP, adminGroupName: 'grp' });
    expect(arm.setAadAdmin).toHaveBeenCalledWith('mine', expect.objectContaining({ sid: GROUP, login: 'grp' }));
  });

  it('creates nothing when the admin cannot be read, the name exists, or the target is not allowed', async () => {
    arm.getAadAdmin.mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
    expect((await deploy()).status).toBe(403);
    expect((await deploy({ server: 'loomctl', name: 'loom-control' })).status).toBe(403);
    expect((await deploy({ server: 'elsewhere' })).status).toBe(404);
    expect((await deploy({ itemId: 'nope' })).status).toBe(404);
    arm.getDatabase.mockReset();
    arm.getDatabase.mockResolvedValue({ name: 'newdb' });
    expect((await deploy()).body.code).toBe('database_exists');
    nothingCreated();
  });

  it('records the database for the item and adds the Loom identity inside it', async () => {
    process.env.LOOM_UAMI_CLIENT_ID = '00112233-4455-6677-8899-aabbccddeeff';
    process.env.LOOM_UAMI_RESOURCE_ID = '/subscriptions/s/resourceGroups/r/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-loom';
    const r = await deploy();
    expect(h.docs.get('d1').state.sqlBinding.provisioned).toMatchObject([{ host: MINE, database: 'newdb' }]);
    expect(h.pools.every((p) => p.server === MINE && p.database === 'newdb')).toBe(true);
    // A client id becomes a SID with its first three groups byte-swapped.
    expect(h.queries.at(-1)).toContain('CREATE USER [id-loom] WITH SID = 0x33221100554477668899aabbccddeeff, TYPE = E');
    expect(r.body.steps.find((s: any) => s.step === 'database-access').state).toBe('done');
  });

  it('says what to run when the Loom identity cannot sign in', async () => {
    h.signInFails = true;
    const step = (await deploy()).body.steps.find((s: any) => s.step === 'database-access');
    expect(step).toMatchObject({ state: 'gated', detail: expect.stringContaining('FROM EXTERNAL PROVIDER') });
  });
});
