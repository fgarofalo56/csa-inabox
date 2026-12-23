/**
 * Every route that opens a PostgreSQL connection with the Console identity on
 * an existing server: it needs a record of that server, on the item or on the
 * connection, made by a tenant admin.
 *
 * The PostgreSQL client is real. The `pg` driver, the credential, Cosmos and
 * the Azure Resource Manager responses are stood in, so a refusal is asserted
 * as no database token and no client. A path that loses its check turns these red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  oid: 'writer',
  docs: new Map<string, any>(),
  conns: new Map<string, any>(),
  tokens: [] as string[],
  clients: [] as any[],
  audits: [] as any[],
  secret: 'S',
  etag: 0,
  servers: new Map<string, any>(),
  armStatus: 200,
}));

vi.mock('@azure/identity', () => {
  class Cred {
    async getToken(scope: string) { h.tokens.push(scope); return { token: 'TOK', expiresOnTimestamp: Date.now() + 3_600_000 }; }
  }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('pg', () => {
  class Client {
    constructor(public config: any) { h.clients.push(config); }
    async connect() { /* open */ }
    async query() { return { fields: [], rows: [], rowCount: 0 }; }
    async end() { /* closed */ }
    on() { /* errors */ }
  }
  return { Client, default: { Client } };
});
vi.mock('@/lib/azure/arm-counted-fetch', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/arm-counted-fetch')),
  armCountedFetch: async (url: string) => {
    const path = new URL(url).pathname.toLowerCase();
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (h.armStatus !== 200) return reply(h.armStatus, { error: { message: 'busy' } });
    if (path.endsWith('/flexibleservers')) return reply(200, { value: [...h.servers.values()] });
    const one = [...h.servers.values()].find((s) => s.id.toLowerCase() === path);
    return one ? reply(200, one) : reply(404, { error: { message: 'not found' } });
  },
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: h.oid, upn: `${h.oid}@loom.test`, tid: 't', groups: [] }, exp: 9_999_999_999 }),
  tenantScopeId: () => 't',
}));
const mayUse = (oid: string) => ['writer', 'admin'].includes(oid);
vi.mock('@/lib/auth/workspace-guard', async () => ({
  ...(await vi.importActual<any>('@/lib/auth/workspace-guard')),
  authorizeWorkspace: async (s: any) =>
    (mayUse(s.claims.oid) ? null : NextResponse.json({ ok: false, error: 'workspace not found' }, { status: 404 })),
}));
vi.mock('@/app/api/items/_lib/item-crud', async () => ({
  ...(await vi.importActual<any>('@/app/api/items/_lib/item-crud')),
  loadOwnedItem: async (id: string, type: string, oid: string) => {
    const d = h.docs.get(id);
    return d && d.itemType === type && mayUse(oid) ? structuredClone(d) : null;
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
      read: async () => ({ resource: structuredClone(map.get(id)) }),
      replace: async (d: any) => { const next = { ...d, _etag: `e${++h.etag}` }; map.set(id, next); return { resource: next }; },
    }),
  });
  return {
    ...(await vi.importActual<any>('@/lib/azure/cosmos-client')),
    itemsContainer: async () => store(h.docs),
    workspacesContainer: async () => store(new Map([['w1', { id: 'w1', tenantId: h.oid, tid: 't' }]])),
    connectionsContainer: async () => store(h.conns),
    auditLogContainer: async () => ({ items: { create: async (d: any) => { h.audits.push(d); } } }),
  };
});
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/lib/azure/kv-secrets-client', async () => ({
  ...(await vi.importActual<any>('@/lib/azure/kv-secrets-client')), getKeyVaultSecretValue: async () => h.secret,
}));

import { runMirrorSnapshot } from '@/lib/azure/mirror-engine';
import { resolveReportModel } from '@/lib/azure/report-model-resolver';
import { captureSourceSchema } from '@/lib/cdc/schema-capture';

const HOST = 'erp.postgres.database.azure.com';
const BORN = '2026-01-01T00:00:00Z';
const idOf = (name: string) => `/subscriptions/sub-1/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`;
const server = (name: string, createdAt: string | undefined = BORN) => ({
  id: idOf(name), name, location: 'eastus',
  properties: { fullyQualifiedDomainName: `${name}.postgres.database.azure.com`, state: 'Ready' }, systemData: { createdAt },
});
const record = (host = HOST, id = idOf('erp')) => ({ server: host, id, createdAt: BORN, setBy: 'a', setByOid: 'admin', at: BORN });
const put = (itemType: string, connected?: unknown, extra: any = {}) => h.docs.set('i1', {
  id: 'i1', itemType, workspaceId: 'w1', _etag: 'e0', displayName: 'i',
  state: {
    kind: 'postgres', sourceType: 'AzurePostgreSql', server: HOST, database: 'app', tables: [{ schema: 's', table: 't' }],
    ...(connected ? { postgresBinding: { connected } } : {}), ...extra,
  },
});
const conn = (extra: any = {}) => h.conns.set('c1', {
  id: 'c1', tenantId: h.oid, name: 'erp', type: 'postgres', authMethod: 'entra-mi', host: HOST, database: 'app', ...extra,
});
const login = { authMethod: 'sql-password', username: 'u', secretRef: 's' };

type Reply = { status: number; body: any };
async function call(mod: Promise<any>, method: string, url: string, body?: unknown, params: Record<string, string> = {}): Promise<Reply> {
  const req = new NextRequest(`http://localhost${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const res: Response = await (await mod)[method](req, { params: Promise.resolve(params) });
  return { status: res.status, body: await res.json() };
}
const pgTokens = () => h.tokens.filter((t) => t.includes('ossrdbms'));
const nothingOpened = () => { expect(pgTokens()).toEqual([]); expect(h.clients).toEqual([]); };
const openedAsConsole = () => {
  expect(pgTokens().length).toBeGreaterThan(0);
  expect(h.clients.length).toBeGreaterThan(0);
  expect(h.clients.every((c) => c.host === HOST && c.user === 'loom' && c.password === 'TOK')).toBe(true);
};
const openedWithLogin = () => {
  expect(pgTokens()).toEqual([]);
  expect(h.clients.length).toBeGreaterThan(0);
  expect(h.clients.every((c) => c.user === 'u' && c.password === 'S')).toBe(true);
};

const ENV = ['LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_POSTGRES_AAD_USER', 'LOOM_WEAVE_PG_FQDN', 'LOOM_BRONZE_URL',
  'LOOM_POSTGRES_HOST', 'LOOM_DLZ_SUBSCRIPTION_ID', 'LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS', 'LOOM_MIRROR_ENGINE'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: 'sub-1', LOOM_TENANT_ADMIN_OID: 'admin', LOOM_POSTGRES_AAD_USER: 'loom',
    LOOM_WEAVE_PG_FQDN: 'weave.postgres.database.azure.com', LOOM_BRONZE_URL: 'https://acct.dfs.core.windows.net/bronze',
  });
  h.oid = 'writer'; h.armStatus = 200;
  h.docs.clear(); h.conns.clear(); h.servers.clear();
  for (const n of ['erp', 'weave', 'other']) h.servers.set(n, server(n));
  for (const a of [h.tokens, h.clients, h.audits]) a.length = 0;
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

/** Each path that runs SQL through a stored connection. */
const CONNECTION_USES: Array<[string, () => Promise<{ status?: number; body?: any }>]> = [
  ['objects, schemas', () => call(import('@/app/api/connections/[id]/objects/route'), 'POST', '/x', { level: 'schema' }, { id: 'c1' })],
  ['objects, tables', () => call(import('@/app/api/connections/[id]/objects/route'), 'POST', '/x', { level: 'tables', schema: 's' }, { id: 'c1' })],
  ['preview', () => call(import('@/app/api/connections/[id]/preview/route'), 'POST', '/x', { objectRef: { mode: 'table', schema: 's', table: 't' } }, { id: 'c1' })],
  ...(['introspectFields', 'preview'] as const).map((step): [string, () => Promise<{ status?: number }>] => [`report ${step}`, async () => {
    const objectRef = { mode: 'query', sql: 'select 1' };
    const model: any = await resolveReportModel(
      { id: 'r1', itemType: 'report', workspaceId: 'w1', state: { dataSource: { kind: 'connection', connectionId: 'c1', objectRef } } } as any, h.oid,
    );
    try { await model.executor[step](10); } catch (e: any) { return { status: e.status }; }
    return { status: 200 };
  }]),
];

describe.each(CONNECTION_USES)('a stored PostgreSQL connection: %s', (_n, use) => {
  // Breaks if the record is not required, or is compared on less than host, ARM id and creation.
  it.each([
    ['no record', undefined],
    ['a record of another host', record('other.postgres.database.azure.com', idOf('other'))],
    ['a record of a server that is gone', record(HOST, idOf('gone'))],
    ['a record of an earlier server with this name', { ...record(), createdAt: '2025-01-01T00:00:00Z' }],
    ['a record without a creation date', { ...record(), createdAt: undefined }],
  ])('with the Loom identity is refused with %s', async (_l, postgresTarget) => {
    conn({ postgresTarget });
    expect((await use()).status).toBe(403);
    nothingOpened();
  });

  it('with the Loom identity is used once a tenant admin saved it', async () => {
    conn({ postgresTarget: record() });
    await use();
    openedAsConsole();
  });

  // Breaks if an ARM answer without a creation date counts as a match.
  it('with the Loom identity is refused when Azure returns no creation date', async () => {
    conn({ postgresTarget: record() });
    h.servers.set('erp', { ...server('erp'), systemData: {} });
    expect((await use()).status).toBeGreaterThanOrEqual(400);
    nothingOpened();
  });

  // Breaks if the connection's own login is not passed on.
  it('signs in with its own username and password', async () => {
    conn(login);
    await use();
    openedWithLogin();
  });

  // Breaks if a login that cannot be used is replaced by the Console identity.
  it.each([['no stored secret', { ...login, secretRef: undefined }], ['no username', { ...login, username: undefined }],
    ['a connection string', { ...login, authMethod: 'connection-string' }]])('is refused with %s', async (_l, extra) => {
    conn(extra);
    expect((await use()).status).toBe(400);
    nothingOpened();
  });
});

describe('saving a PostgreSQL connection with the Loom identity', () => {
  const base = { name: 'c', type: 'postgres', authMethod: 'entra-mi', host: HOST, database: 'app' };
  const create = (b: any = base) => call(import('@/app/api/connections/route'), 'POST', '/x', b);
  const patch = (b: any) => call(import('@/app/api/connections/[id]/route'), 'PATCH', '/x', b, { id: 'c1' });

  it('needs a tenant admin, who is recorded with the server', async () => {
    const no = await create();
    expect(no).toMatchObject({ status: 403, body: { code: 'admin_only' } });
    expect(JSON.stringify(no.body)).toContain('needs a tenant admin to save it');
    expect(h.conns.size).toBe(0);
    expect(h.tokens).toEqual([]);
    h.oid = 'admin';
    expect((await create()).body.ok).toBe(true);
    expect([...h.conns.values()][0].postgresTarget).toMatchObject({ server: HOST, id: idOf('erp'), createdAt: BORN, setByOid: 'admin' });
  });

  // Breaks if a host outside ARM's listing, or one Loom runs on, can be recorded.
  it('refuses an admin a host Azure does not list, and a platform server', async () => {
    h.oid = 'admin';
    for (const host of ['nowhere.postgres.database.azure.com', 'weave.postgres.database.azure.com', 'erp', '']) {
      expect((await create({ ...base, host })).status, host).toBeGreaterThanOrEqual(400);
    }
    expect(h.conns.size).toBe(0);
    nothingOpened();
  });

  // Breaks if a server is recorded without the date that identifies it.
  it('is refused when Azure returns no creation date', async () => {
    h.oid = 'admin';
    h.servers.set('erp', { ...server('erp'), systemData: {} });
    const res = await create();
    expect(res.status).toBe(502);
    expect(JSON.stringify(res.body)).toContain('no creation date');
    expect(h.conns.size).toBe(0);
  });

  it('keeps the record on a rename, and needs an admin for a new host or sign-in', async () => {
    conn({ postgresTarget: record() });
    expect((await patch({ name: 'renamed' })).status).toBe(200);
    expect(h.conns.get('c1')).toMatchObject({ name: 'renamed', postgresTarget: { id: idOf('erp') } });
    expect((await patch({ host: 'other.postgres.database.azure.com' })).status).toBe(403);
    expect(h.conns.get('c1').host).toBe(HOST);
    conn(login);
    expect((await patch({ authMethod: 'entra-mi' })).status).toBe(403);
  });

  it('takes no record from the request body', async () => {
    conn();
    await patch({ name: 'n', postgresTarget: record() });
    expect(h.conns.get('c1').postgresTarget).toBeUndefined();
  });
});

describe('a PostgreSQL mirror or CDC source', () => {
  const src = (extra: any = {}) => ({ sourceType: 'AzurePostgreSql', server: HOST, database: 'app', tables: [{ schema: 's', table: 't' }], ...extra });
  const STARTS: Array<[string, string, () => Promise<any>]> = [
    ['mirror start', 'mirrored-database', async () => (await call(import('@/app/api/items/mirrored-database/[id]/state/route'), 'POST', '/x?workspaceId=w1', { action: 'start' }, { id: 'i1' })).body],
    ['CDC start', 'cdc-connector', async () => (await call(import('@/app/api/cdc/connectors/[id]/state/route'), 'POST', '/x?workspaceId=w1', { action: 'start' }, { id: 'i1' })).body],
    ['a run', 'mirrored-database', () => runMirrorSnapshot('i1', 'w1', src() as any, [])],
  ];

  describe.each(STARTS)('%s', (_n, type, start) => {
    // Breaks if the PostgreSQL gate is dropped from the engine.
    it('is refused without a record, and says who can connect the server', async () => {
      put(type);
      const { gate } = await start();
      expect(gate).toMatchObject({ code: 'admin_only', sqlTarget: { server: HOST, database: 'app', family: 'postgres' } });
      expect(gate.message).toContain('needs a tenant admin');
      nothingOpened();
    });

    it('reads the recorded server', async () => {
      put(type, record());
      expect((await start()).gate).toBeUndefined();
      openedAsConsole();
    });
  });

  it('runs with the login of its connection without a record', async () => {
    put('mirrored-database', undefined, { connectionId: 'c1' });
    conn(login);
    await STARTS[0][2]();
    openedWithLogin();
  });

  // Breaks if a recorded server lets a run whose login cannot be used sign in as the Console.
  it.each([
    ['no stored secret', { ...login, secretRef: undefined }, 'has no Key Vault secret stored'],
    ['no username', { ...login, username: undefined }, 'has no username'],
    ['no such connection', null, 'no longer exists'],
  ])('is refused with the reason, record or not: %s', async (_l, extra, reason) => {
    if (extra) conn(extra);
    for (const [type, start] of [['mirrored-database', STARTS[0][2]], ['cdc-connector', STARTS[1][2]]] as const) {
      put(type, record(), { connectionId: 'c1' });
      const { gate } = await start();
      expect(gate).toMatchObject({ code: 'no_login', message: expect.stringContaining(reason) });
      expect(gate.sqlTarget).toBeUndefined(); // no Connect button: connecting would not help
    }
    nothingOpened();
  });

  // Breaks if a failed lookup is taken as a match.
  it('is refused, with the reason, when Azure cannot be asked', async () => {
    put('mirrored-database', record());
    h.armStatus = 400;
    expect((await STARTS[2][2]()).gate).toMatchObject({ code: 'server_lookup_failed', message: expect.stringContaining('busy') });
    nothingOpened();
  });

  // Breaks if capture relies on its caller having checked.
  it('schema capture reads only a recorded server, or with a login', async () => {
    const item = { id: 'i1', workspaceId: 'w1' };
    put('cdc-connector');
    expect(await captureSourceSchema(src() as any)).toEqual({});
    expect(await captureSourceSchema(src() as any, item)).toEqual({});
    put('cdc-connector', record());
    expect(await captureSourceSchema(src({ loginProblem: 'x' }) as any, item)).toEqual({});
    nothingOpened();
    await captureSourceSchema(src({ pgAuth: { user: 'u', password: 'S' } }) as any, item);
    openedWithLogin();
    h.clients.length = 0;
    put('cdc-connector', record());
    await captureSourceSchema(src() as any, item);
    openedAsConsole();
  });
});

describe('listing the tables of a PostgreSQL source', () => {
  const LISTS: Array<[string, (extra?: any) => Promise<Reply>]> = [
    ['mirror wizard', (extra = {}) => call(import('@/app/api/items/mirrored-database/source-tables/route'), 'POST', '/x?workspaceId=w1',
      { workspaceId: 'w1', itemId: 'i1', sourceType: 'AzurePostgreSql', server: HOST, database: 'app', ...extra })],
    ['saved mirror', () => call(import('@/app/api/items/mirrored-database/[id]/tables/route'), 'GET', '/x?workspaceId=w1', undefined, { id: 'i1' })],
  ];

  describe.each(LISTS)('%s', (_n, list) => {
    it('needs a record or a tenant admin', async () => {
      put('mirrored-database');
      expect(await list()).toMatchObject({ status: 403, body: { code: 'admin_only' } });
      nothingOpened();
      h.oid = 'admin';
      expect((await list()).status).toBe(200);
      openedAsConsole();
    });

    it('uses the record of the item', async () => {
      put('mirrored-database', record());
      expect((await list()).status).toBe(200);
      openedAsConsole();
    });

    // Breaks if an unusable login falls through to the Console identity, for an admin too.
    // and with a record of the server on the item.
    it.each([undefined, record()])('refuses a connection whose login cannot be used, with the reason', async (connected) => {
      h.oid = 'admin';
      put('mirrored-database', connected, { connectionId: 'c1' });
      conn({ ...login, secretRef: undefined });
      const res = await list({ connectionId: 'c1' });
      expect(res).toMatchObject({ status: 400, body: { code: 'no_login' } });
      expect(JSON.stringify(res.body)).toContain('has no Key Vault secret stored');
      nothingOpened();
    });

    it('uses a connection a tenant admin saved for this server, and no other', async () => {
      put('mirrored-database', undefined, { connectionId: 'c1' });
      conn({ postgresTarget: record('other.postgres.database.azure.com', idOf('other')) });
      expect((await list({ connectionId: 'c1' })).status).toBe(403);
      nothingOpened();
      conn({ postgresTarget: record() });
      expect((await list({ connectionId: 'c1' })).status).toBe(200);
      openedAsConsole();
    });
  });
});

describe.each(['mirrored-database', 'cdc-connector'])('connecting a PostgreSQL server to a %s', (type) => {
  const route = () => import('@/app/api/items/[type]/[id]/sql-connection/route');
  const body = { family: 'postgres', server: HOST, database: 'app' };
  const go = (method: string, b: any = body) => (method === 'GET'
    ? call(route(), 'GET', `/x?family=postgres&server=${HOST}`, undefined, { type, id: 'i1' })
    : call(route(), method, '/x', b, { type, id: 'i1' }));
  const stored = () => h.docs.get('i1').state.postgresBinding?.connected;

  it('is for a tenant admin, and an editor is told so', async () => {
    put(type);
    const no = await go('POST');
    expect(no).toMatchObject({ status: 403, body: { code: 'admin_only' } });
    expect(JSON.stringify(no.body)).toContain('Connecting an existing PostgreSQL server needs a tenant admin');
    expect(stored()).toBeUndefined();
    expect(h.tokens).toEqual([]);
    expect((await go('GET')).body).toMatchObject({ allowed: false, canConnect: false, message: expect.stringContaining('needs a tenant admin') });
  });

  it('records the server and who did it, writes an audit row, and can be undone', async () => {
    put(type);
    h.oid = 'admin';
    expect((await go('GET')).body).toMatchObject({ allowed: false, canConnect: true });
    expect((await go('POST')).body.ok).toBe(true);
    expect(stored()).toMatchObject({ server: HOST, id: idOf('erp'), createdAt: BORN, setByOid: 'admin' });
    expect(h.audits).toMatchObject([{ action: 'postgres-server.connect', actorOid: 'admin', itemId: 'i1', detail: { server: HOST } }]);
    h.oid = 'writer';
    expect((await go('GET')).body.allowed).toBe(true);
    expect((await go('DELETE', { family: 'postgres', server: 'other.postgres.database.azure.com' })).status).toBe(404);
    expect((await go('DELETE')).status).toBe(200);
    expect(stored()).toBeUndefined();
    expect(h.audits[1]).toMatchObject({ action: 'postgres-server.disconnect', actorOid: 'writer', detail: { previousServer: HOST } });
    expect((await go('GET')).body.allowed).toBe(false);
  });

  it('refuses an admin a platform server, an unlisted host and a short name', async () => {
    put(type);
    h.oid = 'admin';
    expect((await go('POST', { ...body, server: 'weave.postgres.database.azure.com' })).status).toBe(403);
    expect(h.tokens).toEqual([]); // refused before Azure is asked
    expect((await go('POST', { ...body, server: 'nowhere.postgres.database.azure.com' })).status).toBe(404);
    expect((await go('POST', { ...body, server: 'erp' })).status).toBe(400);
    expect(stored()).toBeUndefined();
    expect(h.audits).toEqual([]);
    nothingOpened();
  });

  // Breaks if a failed listing is reported as "no such server".
  it('says when Azure could not be asked', async () => {
    put(type);
    h.oid = 'admin';
    h.armStatus = 400;
    expect(await go('POST')).toMatchObject({ status: 503 });
    expect(stored()).toBeUndefined();
  });
});
