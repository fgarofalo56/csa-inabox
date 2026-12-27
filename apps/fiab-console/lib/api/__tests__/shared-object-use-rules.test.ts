/**
 * Who may use a shared Azure object through SQL text, a pipeline, an action
 * group, an event hub or a KQL database, through the real routes and clients.
 * Only the session, the item lookup, the item store, the domain role and the
 * network are stubs.
 *
 * What breaks a refused row: removing that route's access check.
 * What breaks an allowed row: a check that refuses the role that owns the page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => {
  const SUB = '00000000-0000-0000-0000-000000000001';
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: SUB, LOOM_ADMIN_RG: 'rg-admin', LOOM_DLZ_RG: 'rg-dlz', LOOM_SYNAPSE_WORKSPACE: 'syn-a', LOOM_SYNAPSE_SPARK_POOL: 'spark1',
    LOOM_APIM_RG: 'rg-apim', LOOM_APIM_NAME: 'apim-a', LOOM_EVENTHUB_NAMESPACE: 'eh-a', LOOM_ASA_RG: 'rg-dlz',
    LOOM_KUSTO_CLUSTER_NAME: 'adx1', LOOM_KUSTO_CLUSTER_URI: 'https://adx1.eastus2.kusto.windows.net', LOOM_KUSTO_RG: 'rg-dlz',
    LOOM_DAB_PREVIEW_URL: 'https://dab.example', LOOM_TENANT_ADMIN_OID: 'admin', SESSION_SECRET: 'x'.repeat(48),
    LOOM_AML_WORKSPACE: 'aml1', LOOM_AML_REGION: 'eastus2', LOOM_AML_RG: 'rg-dlz', LOOM_FOUNDRY_NAME: 'aml1', LOOM_FOUNDRY_RG: 'rg-dlz', LOOM_FOUNDRY_REGION: 'eastus2',
    LOOM_DATABRICKS_HOSTNAME: 'adb-1.1.azuredatabricks.net', LOOM_ALERT_RG: 'rg-dlz', LOOM_ADLS_ACCOUNT: 'lake',
    LOOM_BRONZE_URL: 'https://lake.dfs.core.windows.net/bronze', LOOM_ADF_NAME: 'adf-a',
    LOOM_LOG_ANALYTICS_RESOURCE_ID: `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.OperationalInsights/workspaces/law`,
  });
  for (const k of ['LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_NOTEBOOK_BACKEND', 'LOOM_MODEL_SERVING_BACKEND', 'LOOM_ASA_SUB']) delete process.env[k];
  return {
    oid: 'user', dlz: false, tokens: 0, uploads: [] as string[], staged: [] as string[],
    items: {} as Record<string, { canWrite?: boolean; name?: string; state: Record<string, any> }>,
    reply: undefined as undefined | ((method: string, path: string, body: any) => object | undefined),
  };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C, ClientSecretCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ loomServerCredential: { getToken: async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }) }, AcaManagedIdentityCredential: class { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; } }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com', name: h.oid }, exp: 9e9 } : null) }));
const doc = (key: string) => {
  const [itemType, id] = key.split('/');
  return { id, itemType, workspaceId: 'ws', displayName: h.items[key].name ?? id, state: structuredClone(h.items[key].state) };
};
/** `user` holds every item, `viewer` may read them, `admin` may edit them, nobody else can open one. */
const accessOf = (oid: string, key: string) => {
  const it = h.items[key];
  if (!it || !['user', 'viewer', 'admin'].includes(oid)) return null;
  return { item: doc(key), role: 'x', via: oid === 'admin' ? 'tenant-admin' : 'workspace-acl', canWrite: oid === 'admin' || (oid === 'user' && it.canWrite !== false) };
};
vi.mock('@/lib/auth/item-access', () => ({ resolveItemAccessByOid: async (s: any, id: string, type: string) => accessOf(s.claims.oid, `${type}/${id}`) }));
vi.mock('@/lib/auth/workspace-guard', async (orig) => {
  const no = () => NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
  const may = (opts?: { allowReadRoles?: boolean }) => ['user', 'admin'].includes(h.oid) || (h.oid === 'viewer' && !!opts?.allowReadRoles);
  return {
    ...(await orig<object>()),
    authorizeWorkspace: async (_s: any, _w: string, opts: any) => (may(opts) ? null : no()),
    authorizeItemWorkspace: async (_s: any, a: any, opts: any) => (may(opts ?? a) && h.items[`${a.itemType}/${a.itemId}`] ? null : no()),
  };
});
/** Who owns the API token of a request. */
const token = vi.hoisted(() => ({ of: null as null | { claims: { oid: string } } }));
const asker = () => h.oid || token.of?.claims.oid || '';
vi.mock('@/lib/auth/pat', async (orig) => ({ ...(await orig<object>()), resolvePat: async () => token.of }));
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async () => h.dlz }));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/azure/adls-client', async (orig) => ({
  ...(await orig<object>()), uploadFile: async (_c: string, path: string) => { h.uploads.push(path); throw new Error('stop here'); },
  listPaths: async () => h.staged.map((name) => ({ name, isDirectory: false })), downloadFile: async () => ({ body: Buffer.from('{"a":1}\n') }),
}));
/** SQL over TDS: the statements that reached the pool or the serverless endpoint. */
const tds = vi.hoisted(() => ({ ran: [] as { server: string; sql: string }[], columns: ['a'], rows: [[1]] as unknown[][], tables: [] as object[], cols: [] as object[] }));
vi.mock('@/lib/azure/synapse-sql-client', async (orig) => {
  const run = async (t: { server: string }, sql: string) => {
    tds.ran.push({ server: t.server, sql });
    return { columns: tds.columns, rows: tds.rows, rowCount: 1, executionMs: 1, truncated: false, messages: [], recordsAffected: 0 };
  };
  return { ...(await orig<object>()), executeQuery: run, executeQueryAsUser: async (t: { server: string }, sql: string) => run(t, `as the user: ${sql}`) };
});
/** PostgreSQL: the statements that ran, and the one table name that exists. */
const pg = vi.hoisted(() => ({ ran: [] as string[], taken: '' }));
vi.mock('@/lib/azure/postgres-flex-client', async (orig) => ({
  ...(await orig<object>()),
  executePostgresQuery: async (_h: string, _d: string, sql: string) => { pg.ran.push(sql); return { columns: ['id', 'ts', 'f'], rows: [['1', 't', 2]], rowCount: 1 }; },
  executePostgresBatch: async (_h: string, _d: string, list: { sql: string; params?: unknown[] }[]) => list.map(({ sql, params }) => {
    pg.ran.push(sql);
    return { columns: ['id', 'ts', 'f'], rows: /to_regclass/.test(sql) ? [[!!pg.taken && String(params?.[0]).includes(pg.taken)]] : [], rowCount: 0 };
  }),
}));
const connections = vi.hoisted(() => ({}) as Record<string, object>);
const userRead = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/azure/user-pool-registry', async (orig) => {
  const real = await orig<typeof import('@/lib/azure/user-pool-registry')>();
  return { ...real, resolveUserRead: async (...a: Parameters<typeof real.resolveUserRead>) => (userRead.on ? { mode: 'user', token: 'u' } : real.resolveUserRead(...a)) };
});
vi.mock('@/lib/azure/synapse-pool-arm', async (orig) => ({ ...(await orig<object>()), getPoolState: async () => ({ state: 'Online', sku: 'DW100c' }) }));
vi.mock('@/lib/azure/sql-objects-client', async (orig) => ({ ...(await orig<object>()), listColumns: async (server: string) => { tds.ran.push({ server, sql: 'columns' }); return tds.cols; }, listColumnsOf: async (server: string, _d: string, schema: string, name: string) => { tds.ran.push({ server, sql: `columns of ${schema}.${name}` }); return tds.cols; }, listTables: async (server: string) => { tds.ran.push({ server, sql: 'tables' }); return tds.tables; } }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: async () => ({ hosts: ['https://listed.eastus2.kusto.windows.net'], incomplete: '' }) }));
vi.mock('@/lib/azure/semantic-contract', async (orig) => ({ ...(await orig<object>()), getSemanticSpec: async () => null }));
/** The tables of every lakehouse, the folders that were looked into, and a storage that does not answer. */
const lake = vi.hoisted(() => ({ tables: [] as { schema: string; name: string; status: string; adlsPath: string; format?: string }[], looked: [] as string[], fails: '' }));
vi.mock('@/lib/azure/synapse-catalog-client', async (orig) => ({
  ...(await orig<object>()), scanLakehouseTables: async () => lake.tables,
  listTableFolders: async () => { if (lake.fails === 'list') throw new Error('storage says no'); return lake.tables; },
  isDeltaFolder: async (_at: object, t: { name: string; format?: string }) => { lake.looked.push(t.name); if (lake.fails === 'look') throw new Error('storage says no'); return t.format === 'delta'; },
}));
vi.mock('@/lib/azure/onelake-security-client', async (orig) => ({
  ...(await orig<object>()),
  getRole: async (itemId: string) => ({ id: 'r', itemId, name: 'r', rls: [{ table: 'dbo.t', predicate: 'a = 1' }] }),
}));
vi.mock('@/lib/auth/obo', async (orig) => ({ ...(await orig<object>()), getUserPbiToken: async () => ({ ok: true, token: 'u' }) }));
vi.mock('@/lib/azure/network-discovery', async (orig) => ({ ...(await orig<object>()), getPbiVmGatewayStatus: async () => ({ found: true, running: true }) }));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
/** Like Cosmos: one document for each id, and a write under an old etag fails. It does not expire documents. */
const claims = vi.hoisted(() => new Map<string, { etag: string; ts: number; owner?: string }>());
/** The records that no request can write. */
const serverDocs = vi.hoisted(() => new Set<string>());
/** The ids that a request claimed. */
const claimed = new Set<string>();
let etags = 0;
const writeClaim = (id: string, owner?: string) => {
  claimed.add(id);
  const etag = `e${etags += 1}`;
  claims.set(id, { etag, ts: Math.floor(Date.now() / 1000), owner });
  return etag;
};
const sameEtag = (id: string, o?: { accessCondition?: { condition: string } }) => {
  if (o?.accessCondition && o.accessCondition.condition !== claims.get(id)?.etag) throw Object.assign(new Error('changed'), { code: 412 });
};
const newItems = vi.hoisted(() => [] as { itemType: string }[]);
/** Counts the items created from now on. */
const createdItems = () => { const from = newItems.length; return () => newItems.length - from; };
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  rateLimitsContainer: async () => ({
    items: {
      create: async (d: { id: string; owner?: string }) => {
        if (claims.has(d.id)) throw Object.assign(new Error('conflict'), { code: 409 });
        return { resource: { ...d, _etag: writeClaim(d.id, d.owner) } };
      },
    },
    item: (id: string) => ({
      read: async () => {
        const c = claims.get(id);
        return { resource: c && { id, key: id, owner: c.owner, _etag: c.etag, _ts: c.ts } };
      },
      replace: async (d: { owner?: string }, o?: any) => { sameEtag(id, o); sent.push('GET claim'); return { resource: { ...d, _etag: writeClaim(id, d.owner) } }; },
      delete: async (o?: any) => { sameEtag(id, o); claims.delete(id); },
    }),
  }),
  tenantSettingsContainer: async () => ({
    items: { upsert: async (d: { id: string }) => { serverDocs.add(d.id); return { resource: d }; } },
    item: (id: string) => ({
      read: async () => ({ resource: serverDocs.has(id) ? { id } : undefined }),
      delete: async () => { if (!serverDocs.delete(id)) throw Object.assign(new Error('none'), { code: 404 }); },
    }),
  }),
  connectionsContainer: async () => ({ item: (id: string) => ({ read: async () => ({ resource: connections[id] }) }) }),
  objectSyncJobsContainer: async () => ({ item: () => ({ read: async () => ({}) }), items: { upsert: async () => ({}) } }),
  workspacesContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: ['user', 'admin'].includes(asker()) ? { id: 'ws', tenantId: asker() } : undefined }) }),
  }),
  itemsContainer: async () => ({
    items: {
      create: async (d: { itemType: string }) => { newItems.push(d); return { resource: d }; },
      query: (q: any) => ({
        fetchAll: async () => {
          const arg = (n: string) => q.parameters?.find((p: any) => p.name === n)?.value;
          const all = Object.keys(h.items).map(doc);
          if (arg('@refs')) return { resources: all.filter((i) => arg('@refs').some((r: string) => i.state.sharedObjectsCreated?.includes(r))) };
          if (arg('@src')) return { resources: all.filter((i) => i.itemType === arg('@es') && (i.state.sources ?? []).some((s: { name: string }) => s.name === arg('@src'))) };
          if (arg('@nb')) return { resources: all };
          if (arg('@e')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.includes(arg('@e'))) };
          if (/AS dabConfig/.test(q.query)) return { resources: all.filter((i) => i.itemType === arg('@t')).map((i) => ({ id: i.id, dabConfig: i.state.dabConfig })) };
          if (/itemType = 'lakehouse'/.test(q.query)) return { resources: all.filter((i) => i.itemType === 'lakehouse').map((i) => ({ ...i, ...i.state })) };
          if (arg('@types')) return { resources: all.filter((i) => arg('@types').includes(i.itemType)) };
          const bin = /_recycled = null/.test(q.query);
          return { resources: all.filter((i) => (!arg('@id') || i.id === arg('@id')) && (!arg('@t') || arg('@t') === i.itemType) && !(bin && i.state._recycled)) };
        },
      }),
    },
    item: (id: string) => {
      const key = Object.keys(h.items).find((k) => k.endsWith(`/${id}`))!;
      const made = newItems.find((i: any) => i.id === id);
      return {
        read: async () => ({ resource: key ? doc(key) : made && structuredClone(made) }),
        replace: async (next: any) => { Object.assign(key ? h.items[key] : made!, { state: next.state }); return { resource: structuredClone(next) }; },
        delete: async () => { delete h.items[key]; return {}; },
      };
    },
  }),
}));

let sent: string[] = [];
let bodies: any[] = [];
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  const u = new URL(String((url as Request)?.url ?? url));
  const method = init?.method ?? 'GET';
  let body: any;
  try { body = JSON.parse(String(init?.body)); } catch { /* no JSON body */ }
  sent.push(`${method} ${u.pathname}`);
  bodies.push(body);
  const own = h.reply?.(method, u.pathname, body);
  if (own) return own instanceof Response ? own : Response.json(own);
  return Response.json({ value: [], name: 'n', id: 'i1', state: 'idle', properties: { gatewayUrl: 'https://gw.example', properties: {} } });
});
/** A Resource Graph query is a POST that changes nothing. */
const changes = () => sent.filter((s) => !s.startsWith('GET') && !s.includes('/Microsoft.ResourceGraph/'));
/** True when the request asked for its claim again right before its first change. */
const askedBeforeChange = () => sent[sent.findIndex((s) => !s.startsWith('GET')) - 1] === 'GET claim';

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  h.reply = undefined; sent = []; bodies = []; claims.clear(); serverDocs.clear();
  Object.assign(tds, { ran: [], columns: ['a'], rows: [[1]], tables: [], cols: [] });
  Object.assign(pg, { ran: [], taken: '' });
  Object.assign(lake, { looked: [], fails: '' });
  for (const id of Object.keys(connections)) delete connections[id];
  Object.assign(h, { oid: 'user', dlz: false, tokens: 0, uploads: [], staged: [] });
  h.items = { 'report/r1': { state: {} } };
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

interface Call { mod: () => Promise<Record<string, any>>; verb: string; query?: string; body?: unknown; params?: Record<string, string>; item?: string }
async function run(c: Call): Promise<Response> {
  const mod = await c.mod(); // some modules list the Spark pools when they load
  await new Promise((r) => { setTimeout(r, 0); });
  sent = []; bodies = []; h.tokens = 0;
  const req = new NextRequest(`https://loom.test/api/x?${c.query ?? ''}`, {
    method: c.verb, headers: { 'content-type': 'application/json', ...(c.item ? { 'x-loom-item': c.item } : {}) },
    body: c.verb === 'GET' || c.verb === 'DELETE' ? undefined : JSON.stringify(c.body ?? {}),
  });
  return mod[c.verb](req, { params: Promise.resolve(c.params ?? {}) });
}
/** The answer of a service that keeps what `docs` holds: one object, or all of a kind. */
const storedIn = (docs: Record<string, object>, m: string, p: string) => {
  const kinds = 'pipelines|datasets|linkedservices|triggers|dataflows|adfcdcs|sparkJobDefinitions|notebooks';
  if (m !== 'GET') return undefined;
  const all = new RegExp(`/(${kinds})$`, 'i').exec(p)?.[1].toLowerCase();
  if (all) return { value: Object.keys(docs).filter((k) => k.toLowerCase().startsWith(`${all}/`)).map((k) => ({ name: k.split('/')[1], properties: docs[k] })) };
  const one = new RegExp(`/(${kinds})/([^/]+)$`, 'i').exec(p);
  if (!one) return undefined;
  const key = Object.keys(docs).find((k) => k.toLowerCase().startsWith(`${one[1].toLowerCase()}/`) && k.split('/')[1] === one[2]);
  return key ? { name: one[2], properties: docs[key] } : Response.json({}, { status: 404 });
};
/** What a database linked service of someone without the Scale role may set. The last three keep an "@" that is no expression. */
const OWN_LOGIN = [
  { connectionString: 'Server=tcp:s,1433;Initial Catalog=d;User ID=u;Password=x;Encrypt=True;Integrated Security=False' },
  { connectionString: 'Server=s;User ID=u;Password="a;b"' }, { connectionString: 'Server=s;User ID=u', password: { type: 'SecureString', value: 'x' } }, { server: 's', database: 'd', authenticationType: 'SQL', userName: 'u', password: { type: 'SecureString', value: 'x' } },
  { connectionString: 'Server=s;User ID=u@s;Password=p@ss' }, { server: 's', userName: 'u@s', password: 'p@ss' }, { connectionString: "Server=s;User ID=u;Password='it''s'" },
];
const NO_OWN_LOGIN = [
  { connectionString: 'Server=s;Password=@{linkedService().p}' }, { connectionString: { value: 'Server=s;Password=x', type: 'Expression' } }, { server: 's', password: '@linkedService().p' },
  { server: '@{linkedService().s}', password: 'x' }, { connectionString: { type: 'SecureString', value: 'Server=s;User ID=u;Password=x' } }, { connectionString: 'Server=s;Password=' }, { connectionString: 'Server=s;Password=  ;' }, { connectionString: 'Server=s;Password=""' },
  { server: 's', password: '   ' }, { server: 's', password: { type: 'SecureString', value: '' } }, { server: 's', password: '**********' }, { server: 's', password: { type: 'SecureString' } },
  { connectionString: 'Server=s;Password=x;Authentication=Active Directory Integrated' }, { connectionString: 'Server=s;Password=x;Trusted_Connection=yes' }, { connectionString: 'Server=s;Password=x;Integrated Security=SSPI' },
  { connectionString: 'Server=s;Password=x;Something New=1' }, { connectionString: 'Server=s;Server=t;Password=x' }, { connectionString: 'Server=s;Password=x;"' }, { connectionString: 'Server=s;Password="x' },
  { server: 's', password: 'x', authenticationType: 'ManagedIdentity' }, { server: 's', password: 'x', authenticationType: 'SomethingNew' }, { server: 's', authenticationType: 'Basic', connectionString: 'Server=s' },
];
/** A service that keeps in `docs` what a request writes and deletes. */
const keepsIn = (docs: Record<string, object>) => {
  const reply = h.reply!;
  h.reply = (m, p, b) => {
    const [, kind, name] = /\/(pipelines|datasets|linkedservices|dataflows|triggers|sqlScripts)\/([^/]+)$/i.exec(p) ?? [];
    const key = kind && `${kind.toLowerCase()}/${name}`;
    const own = reply(m, p, b);
    if (key && m === 'PUT' && !own) docs[key] = b.properties;
    if (key && m === 'DELETE' && !own) delete docs[key];
    return own;
  };
};
/** Every change takes a while to reach the service, so two requests that do not wait for each other both pass their check first. */
const slowChanges = () => vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
  if (init?.method && init.method !== 'GET') await new Promise((r) => { setTimeout(r, 300); });
  return fetchMock(url, init);
});
/**
 * Runs `start`, and `save` as soon as the start has looked at the dataset
 * `name`. The run waits for the save if it can, so without turns the run is
 * created on what the save wrote. Returns the datasets that runs were created on.
 */
async function saveDuring(docs: Record<string, object>, name: string, start: () => Promise<unknown>, change: Call) {
  const reply = h.reply!;
  const ran: string[] = [];
  let saved: Promise<unknown> | undefined;
  h.reply = (m, p, b) => {
    const part = /\/((?:datasets|pipelines)\/[^/]+)$/.exec(p)?.[1];
    if (m === 'PUT' && part) docs[part] = b.properties;
    if (m === 'GET' && part === `datasets/${name}`) saved ??= run(change);
    if (/\/createRun$/.test(p)) ran.push(JSON.stringify(docs[`datasets/${name}`]));
    return reply(m, p, b);
  };
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (/\/createRun\?/.test(String(url))) await Promise.race([saved, new Promise((r) => { setTimeout(r, 1_000); })]);
    return fetchMock(url, init);
  });
  await change.mod();
  sent = []; bodies = [];
  await start();
  expect(saved).toBeDefined();
  await saved;
  return ran;
}
const as = (oid: string, dlz = false) => { h.oid = oid; h.dlz = dlz; };
const recorded = (key: string) => h.items[key].state.sharedObjectsCreated ?? [];
const own = (...refs: string[]) => ({ state: { sharedObjectsCreated: refs } });
const session = (oid: string) => ({ claims: { oid, tid: 't', groups: [] }, exp: 9e9 }) as any;
/** A refusal of a request that may have looked something up first, but changed nothing. */
async function refused(c: Call, status = 403) {
  const r = await run(c);
  const b = await r.json();
  expect({ status: r.status, changes: changes(), b: r.status === status ? '' : b }).toEqual({ status, changes: [], b: '' });
  return b;
}
async function allowed(c: Call) {
  const r = await run(c);
  const b = await r.json();
  expect({ status: r.status, b: r.status === 200 ? '' : b }).toEqual({ status: 200, b: '' });
  return b;
}

describe('SQL on a Databricks SQL warehouse', () => {
  const W = (route: 'query' | 'ctas' | 'clone', body: object, id = 'sw'): Call => ({
    mod: () => (route === 'query' ? import('@/app/api/items/databricks-sql-warehouse/[id]/query/route')
      : route === 'ctas' ? import('@/app/api/items/databricks-sql-warehouse/[id]/ctas/route') : import('@/app/api/items/databricks-sql-warehouse/[id]/clone/route')),
    verb: 'POST', params: { id }, body: { warehouseId: 'w1', ...body },
  });
  const sql = (text: string, more: object = {}) => W('query', { sql: text, ...more });
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement as string);
  beforeEach(() => {
    h.items['databricks-sql-warehouse/sw'] = own('dbx-table:main.s.mine', 'dbx-schema:main.own');
    h.items['databricks-notebook/ro'] = { canWrite: false, ...own('dbx-table:main.s.ro') };
    h.items['databricks-notebook/hers'] = own('dbx-table:main.s.shared');
    h.reply = (m, p) => {
      const id = /\/sql\/warehouses\/([^/]+)$/.exec(p)?.[1];
      if (id) return { id, name: id, state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: id === 'w1' ? 'sw' : 'nobody' }] } };
      if (m === 'POST' && p.endsWith('/sql/statements')) return { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'c', type_text: 'int' }] } }, result: { data_array: [['1']] } };
      return undefined;
    };
  });
  it.each([
    'SELECT * FROM main.s.theirs', 'SELECT * FROM main.s.mine JOIN main.s.theirs USING (k)', 'INSERT INTO main.s.theirs SELECT 1', 'INSERT INTO main.s.mine SELECT * FROM main.s.theirs',
    'DROP TABLE main.s.theirs', 'CREATE OR REPLACE TABLE main.s.theirs AS SELECT 1', 'CREATE TABLE IF NOT EXISTS main.s.theirs AS SELECT 1',
    // Read access to the item is not enough to change its table.
    'DELETE FROM main.s.ro', 'GRANT SELECT ON TABLE main.s.mine TO `x`', "SELECT secret('a', 'b')", 'CREATE TABLE fresh AS SELECT 1',
  ])('needs a tenant admin: %s', async (text) => {
    await refused(sql(text));
    as('admin');
    await allowed(sql(text));
    expect(statements()).toEqual([text]);
  });
  it('runs on tables of items the caller can open or edit, with names completed from the request', async () => {
    for (const text of ['SELECT * FROM `Main`.s.Mine', 'SELECT * FROM main.own.anything', 'SELECT * FROM main.s.ro', 'DELETE FROM main.s.mine WHERE k = 1', 'SELECT 1']) {
      await allowed(sql(text));
      expect(statements()).toEqual([text]);
    }
    await allowed(sql('SELECT * FROM mine', { catalog: 'main', schema: 's' }));
    await allowed(sql('SELECT * FROM s.mine', { catalog: 'main' }));
    // Breaking inputs: ignore the catalog and schema of the request; read a dot in one as a level of its own.
    await refused(sql('SELECT * FROM mine', { catalog: 'main', schema: 'other' }));
    await refused(sql('SELECT * FROM mine', { schema: 'main.s' }));
    as('viewer');
    await refused(sql('SELECT * FROM main.s.mine'), 404);
  });
  it('a new table belongs to the item, and a dropped one to none', async () => {
    await allowed(sql('CREATE TABLE main.s.fresh AS SELECT * FROM main.s.mine'));
    expect(recorded('databricks-sql-warehouse/sw')).toContain('dbx-table:main.s.fresh');
    await allowed(sql('CREATE OR REPLACE TABLE main.s.shared AS SELECT 1'));
    expect([recorded('databricks-notebook/hers'), recorded('databricks-sql-warehouse/sw').includes('dbx-table:main.s.shared')]).toEqual([['dbx-table:main.s.shared'], false]);
    await allowed(sql('DROP TABLE main.s.mine'));
    expect(recorded('databricks-sql-warehouse/sw')).not.toContain('dbx-table:main.s.mine');
  });
  it('needs a warehouse that the caller may use', async () => {
    await refused(sql('SELECT 1', { warehouseId: 'w2' }), 404);
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'w2');
    await allowed(sql('SELECT 1', { warehouseId: 'w2' }));
  });
  it('save as table', async () => {
    const save = (text: string, tableName = 'copy'): Call => W('ctas', { sql: text, catalog: 'main', schema: 's', tableName });
    await refused(save('SELECT * FROM main.s.theirs'));
    await refused(save('SELECT 1', 'a.b'));
    await allowed(save('SELECT * FROM mine'));
    expect(recorded('databricks-sql-warehouse/sw')).toContain('dbx-table:main.s.copy');
  });
  it('clone', async () => {
    const clone = (source: string, target: string, more: object = {}) => W('clone', { source, target, ...more });
    await refused(clone('main.s.theirs', 'main.s.copy'));
    await refused(clone('main.s.mine', 'main.s.theirs', { replace: true }));
    await refused(clone("main.s.mine LOCATION 'x'", 'main.s.copy'), 400);
    await allowed(clone('main.s.mine', 'main.s.copy'));
    // Breaking input: IF NOT EXISTS, which reports success for a table of someone else.
    expect(statements()).toEqual(['CREATE TABLE `main`.`s`.`copy` SHALLOW CLONE `main`.`s`.`mine`']);
    expect(recorded('databricks-sql-warehouse/sw')).toContain('dbx-table:main.s.copy');
    as('admin');
    expect((await run(clone('(SELECT 1)', 'main.s.x'))).status).toBe(400);
  });
  it('metric views', async () => {
    const MV = () => import('@/app/api/databricks/unity-catalog/metric-views/route');
    const query = (name: string): Call => ({ mod: MV, verb: 'POST', item: 'databricks-sql-warehouse/sw', body: { action: 'query', catalog: 'main', schema: 's', name, measures: ['m'], warehouseId: 'w1' } });
    const create = (name: string, spec: object, item = 'databricks-sql-warehouse/sw', schema = 'own'): Call => ({
      mod: MV, verb: 'POST', item, body: { action: 'create', warehouseId: 'w1', params: { catalog: 'main', schema, name, orReplace: true, spec: { source: 'main.s.mine', dimensions: [], measures: [{ name: 'm', aggregation: 'SUM', expr: 'a' }], ...spec } } },
    });
    await refused(query('theirs'));
    await allowed({ ...query('ro'), body: { ...(query('ro').body as object), limit: 1e6 } });
    expect(statements()[0]).toContain('LIMIT 1000;');
    // A source without its catalog is looked up in the workspace default, not in the schema of the view.
    for (const source of ['main.s.theirs', 's.mine', 'mine']) await refused(create('kpi', { source }));
    const subquery = { filter: 'a IN (SELECT a FROM main.s.ro)' };
    await refused(create('kpi', subquery));
    await refused(create('kpi', { dimensions: [{ name: 'd', expr: 'main.s.f(a)' }] }));
    await refused(create('kpi', { measures: [{ name: 'm', aggregation: 'CUSTOM', expr: 'sum(a) FROM main.s.theirs' }] }));
    // A new name is created, as in SQL. What exists is replaced only by who may change it.
    await allowed(create('fresh', {}, undefined, 's'));
    expect([statements()[0], recorded('databricks-sql-warehouse/sw')]).toEqual([expect.stringMatching(/^CREATE VIEW/), expect.arrayContaining(['dbx-table:main.s.fresh'])]);
    await refused(create('kpi', { comment: 'x $$ y' }), 400);
    await allowed(create('mine', {}, undefined, 's'));
    await allowed(create('kpi', { filter: 'a > 1 AND lower(b) = \'x\'' }));
    expect(recorded('databricks-sql-warehouse/sw')).toContain('dbx-table:main.own.kpi');
    // A view that is replaced from another item stays with the item that records it.
    await allowed(create('kpi', {}, 'databricks-notebook/hers'));
    expect([recorded('databricks-sql-warehouse/sw').includes('dbx-table:main.own.kpi'), recorded('databricks-notebook/hers')]).toEqual([true, ['dbx-table:main.s.shared']]);
    as('admin');
    await allowed(create('kpi', subquery));
  });
  it('an alert stores one query of tables the caller can open', async () => {
    const reply = h.reply!;
    h.reply = (m, p, b) => (m === 'POST' && /\/sql\/(queries|alerts)$/.test(p) ? { id: p.endsWith('queries') ? 'q1' : 'a1' } : reply(m, p, b));
    const alert = (text: string, more: object = {}): Call => ({
      mod: () => import('@/app/api/items/[type]/[id]/alerts/route'), verb: 'POST', params: { type: 'databricks-sql-warehouse', id: 'sw' },
      body: { name: 'a', sql: text, column: 'c', op: 'GREATER_THAN', threshold: 1, warehouseId: 'w1', ...more },
    });
    // Names are not completed: the alert runs in the default catalog and schema of the workspace.
    for (const text of ['SELECT * FROM main.s.theirs', 'SELECT * FROM mine', "SELECT * FROM read_files('/x')", 'DROP TABLE main.s.mine', 'INSERT INTO main.s.mine SELECT 1', 'CREATE TABLE main.s.new AS SELECT 1', 'SELECT 1; SELECT 2']) {
      await refused(alert(text));
    }
    await refused(alert('SELECT 1', { warehouseId: 'w2' }), 404);
    await allowed(alert('SELECT count(*) AS c FROM main.s.mine'));
    expect(changes()).toEqual(['POST /api/2.0/sql/queries', 'POST /api/2.0/sql/alerts']);
    expect(recorded('databricks-sql-warehouse/sw')).toContain('dbx-alert:a1');
    as('admin');
    await allowed(alert('SELECT * FROM main.s.theirs'));
  });
});

describe('what a Synapse pipeline refers to', () => {
  const ref = (type: string, referenceName: unknown) => ({ type: `${type}Reference`, referenceName });
  const copy = (dataset: unknown) => ({ activities: [{ name: 'c', type: 'Copy', inputs: [ref('Dataset', dataset)] }] });
  const calls = (name: string) => ({ activities: [{ name: 'e', type: 'ExecutePipeline', typeProperties: { pipeline: ref('Pipeline', name) } }] });
  const notebook = (name: string) => ({ activities: [{ name: 'n', type: 'SynapseNotebook', typeProperties: { notebook: ref('Notebook', name), sparkPool: ref('BigDataPool', 'any') } }] });
  let docs: Record<string, object> = {};
  const item = (verb: string, route: 'run' | 'debug', id = 'etl'): Call => ({
    mod: () => (route === 'run' ? import('@/app/api/items/synapse-pipeline/[id]/run/route') : import('@/app/api/items/synapse-pipeline/[id]/debug/route')), verb, params: { id }, body: {},
  });
  const save = (properties: object): Call => ({ mod: () => import('@/app/api/synapse/pipelines/route'), verb: 'POST', item: 'data-pipeline/etl', body: { name: 'p1', properties } });
  const table = (service: string) => ({ type: 'AzureSqlTable', linkedServiceName: ref('LinkedService', service), typeProperties: { schema: 'dbo', table: 't' } });
  /** A database that signs in with its own login, as the service returns it. */
  const database = { type: 'AzureSqlDatabase', typeProperties: { connectionString: 'Server=s;User ID=u', encryptedCredential: 'x' } };
  const reads = (input: object) => ({ activities: [{ name: 'c', type: 'Copy', inputs: [input] }] });
  beforeEach(async () => {
    const { recordSharedSynapseObject } = await import('@/lib/azure/shared-synapse-objects');
    h.items['data-pipeline/etl'] = { state: { pipelineName: 'p1', sharedObjectsCreated: ['synapse-pipeline:p1', 'synapse-pipeline:p2', 'synapse-dataset:mine', 'synapse-trigger:t1'] } };
    docs = {
      'pipelines/p1': copy('mine'), 'pipelines/p2': calls('p1'), 'pipelines/foreign': copy('mine'),
      'datasets/mine': table('stub'), 'datasets/theirs': table('stub'), 'datasets/deep': table('theirs'),
      'linkedservices/stub': database, 'linkedservices/theirs': database, 'notebooks/theirs': {},
      'triggers/t1': { type: 'ScheduleTrigger', runtimeState: 'Stopped', pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] },
    };
    await recordSharedSynapseObject('linkedservice', 'stub');
    h.reply = (m, p) => {
      if (/createRun$/.test(p)) return { runId: 'r' };
      return storedIn(docs, m, decodeURIComponent(p));
    };
  });
  const bad: [string, () => void][] = [
    ['a dataset', () => { docs['pipelines/p1'] = copy('theirs'); }],
    ['a linked service of its own dataset', () => { docs['datasets/mine'] = table('theirs'); }],
    ['a dataset of a pipeline it calls', () => { docs['pipelines/p1'] = calls('p2'); docs['pipelines/p2'] = copy('theirs'); }],
    ['a pipeline', () => { docs['pipelines/p1'] = calls('foreign'); }],
    ['a type in another case', () => { docs['pipelines/p1'] = reads({ type: 'datasetreference', referenceName: 'theirs' }); }],
    ['a name that is an expression', () => { docs['pipelines/p1'] = copy({ value: '@pipeline().parameters.d', type: 'Expression' }); }],
    ['keys in another case', () => { docs['pipelines/p1'] = reads({ Type: 'DatasetReference', ReferenceName: 'theirs' }); }],
    ['a name that is given twice', () => { docs['pipelines/p1'] = reads({ type: 'DatasetReference', referenceName: 'mine', ReferenceName: 'theirs' }); }],
    ['a reference without a type', () => { docs['pipelines/p1'] = reads({ referenceName: 'mine' }); }],
    ['a reference without a type, in another case', () => { docs['pipelines/p1'] = reads({ REFERENCENAME: 'mine' }); }],
    ['a reference of a type that Loom does not know', () => { docs['pipelines/p1'] = reads(ref('Credential', 'mine')); }],
    ['a notebook', () => { docs['pipelines/p1'] = notebook('theirs'); }],
    ['an object that does not exist', () => { docs['pipelines/p1'] = copy('gone'); }],
    ['a notebook that does not exist', () => { docs['pipelines/p1'] = notebook('gone'); }],
  ];
  it.each(bad)('a run needs access to %s', async (_n, change) => {
    change();
    for (const c of [item('POST', 'run'), item('POST', 'debug'), { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } }]) await refused(c);
    as('admin');
    await allowed(item('POST', 'run'));
  });
  it('a save, a run and a start ask for their turn again right before they write', async () => {
    const all = { save: save(copy('mine')), run: item('POST', 'run'), start: { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } } };
    for (const [name, c] of Object.entries(all)) {
      const r = await run(c);
      expect({ name, ok: r.status < 300, asked: askedBeforeChange(), sent }).toMatchObject({ name, ok: true, asked: true });
    }
  });
  it('runs what the item owns or the installer made, also when two pipelines call each other', async () => {
    await allowed(item('POST', 'run'));
    expect(changes()).toEqual([expect.stringMatching(/\/pipelines\/p1\/createRun$/)]);
    docs['pipelines/p1'] = reads({ Type: 'DATASETREFERENCE', ReferenceName: 'mine' });
    await allowed(item('POST', 'run'));
    docs['pipelines/p1'] = calls('p2');
    await allowed(item('POST', 'run'));
    await allowed({ mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } });
    expect(changes()).toEqual([expect.stringMatching(/\/triggers\/t1\/start$/)]);
    // The linked service that the deployment names is for every pipeline, unless an item records it.
    docs['pipelines/p1'] = copy('mine');
    docs['datasets/mine'] = table('theirs');
    vi.stubEnv('LOOM_DATABRICKS_LINKED_SERVICE', 'Theirs');
    await allowed(item('POST', 'run'));
    h.items['data-pipeline/hers'] = { canWrite: false, ...own('synapse-linkedservice:theirs') };
    await refused(item('POST', 'run'));
  });
  it('a save needs access to them too', async () => {
    await refused(save(copy('theirs')));
    await refused(save(copy('deep')));
    await refused(save(copy('@pipeline().parameters.d')));
    await allowed(save(copy('mine')));
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/pipelines\/p1$/)]);
  });
  it('an object is for everyone by the record of the installer, not by what its definition says', async () => {
    // Breaking input: the mark of the installer in a definition that a caller wrote.
    docs['linkedservices/theirs'] = { ...database, annotations: ['loom-autoprovisioned'] };
    docs['pipelines/p1'] = copy('deep');
    h.items['data-pipeline/etl'].state.sharedObjectsCreated.push('synapse-dataset:deep');
    await refused(item('POST', 'run'));
    await allowed(save({ ...copy('mine'), annotations: ['loom-autoprovisioned', 'mine'] }));
    expect(bodies.at(-1).properties.annotations).toEqual(['mine']);
    const service = (name: string): Call => ({ mod: () => import('@/app/api/synapse/linkedservices/route'), verb: 'POST', item: 'data-pipeline/etl', body: { name, properties: { type: 'AzureSqlDatabase', typeProperties: { connectionString: 'Server=s;User ID=u;Password=x' } } } });
    // A name that the installer uses, before it made the object.
    await refused(service('LS_Loom_ADLS'));
    await allowed(service('fresh'));
    // An object that a caller makes under the name of a shared one that is gone is not shared.
    delete docs['linkedservices/stub'];
    await allowed(service('stub'));
    docs['linkedservices/stub'] = database;
    docs['pipelines/p1'] = copy('mine');
    await allowed(item('POST', 'run'));
    h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['synapse-pipeline:p1', 'synapse-dataset:mine'];
    await refused(item('POST', 'run'));
  });
  describe('every part of a definition is one that Loom understands', () => {
    const act = (type: string, typeProperties: object = {}, more: object = {}) => ({ activities: [{ name: 'a', type, typeProperties, ...more }] });
    const msi = { authentication: { type: 'MSI', resource: 'https://x.example' } };
    it.each([
      ['a web call', act('WebActivity', { url: 'https://x.example', method: 'GET', ...msi })],
      ['a web hook', act('WebHook', { url: 'https://x.example', ...msi })],
      ['an Azure function', act('AzureFunctionActivity', { functionName: 'f' })],
      ['a stored procedure in the pool', act('SqlPoolStoredProcedure', { storedProcedureName: 'p' }, { sqlPool: ref('SqlPool', 'pool1') })],
      ['a script', act('Script', { scripts: [{ type: 'Query', text: 'SELECT 1' }] })],
      ['a Databricks notebook', act('DatabricksNotebook', { notebookPath: '/x' })],
      ['no type', { activities: [{ name: 'a' }] }],
      ['a type that comes later', act('SomethingNew')],
      ['one inside a loop', act('ForEach', { items: { value: '@x', type: 'Expression' }, activities: act('WebActivity').activities })],
      ['one in a case', act('Switch', { on: 'x', cases: [{ value: 'a', activities: act('WebActivity').activities }] })],
      ['one in the default case', act('Switch', { on: 'x', defaultActivities: act('WebActivity').activities })],
      ['one in the other branch', act('IfCondition', { expression: 'x', ifFalseActivities: act('WebActivity').activities })],
      ['an identity in a copy', { activities: [{ ...copy('mine').activities[0], credential: { type: 'x' } }] }],
      ['a source of the shared pool', act('Copy', { source: { type: 'SqlPoolSource' } })],
      ['a setting of a source', act('Copy', { source: { type: 'ParquetSource', storeSettings: { type: 'AzureBlobFSReadSettings', somethingNew: 'x' } } })],
      ['branches that are no list', act('IfCondition', { expression: 'x', ifTrueActivities: { a: 1 } })],
      ['a setting of the pipeline', { ...copy('mine'), somethingNew: 'x' }],
    ])('refuses %s', async (_n, properties) => {
      const b = await refused(save(properties));
      expect(b.reason).toMatch(/Scale role|cannot check/);
      docs['pipelines/p1'] = properties;
      await refused(item('POST', 'run'));
      as('user', true);
      await allowed(save(properties));
      expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/pipelines\/p1$/)]);
    });
    it('names the activity and the reason', async () => {
      expect((await refused(save(act('WebActivity')))).reason).toContain('The activity "a" (WebActivity) needs the Scale role.');
      expect((await refused(save(act('Copy', { source: { type: 'SqlPoolSource' } })))).reason).toContain('The activity "a" (Copy) has the source type "SqlPoolSource"');
    });
    it('allows control flow, copies and lookups', async () => {
      const inner = copy('mine').activities;
      await allowed(save({
        parameters: { p: { type: 'String' } }, variables: { v: { type: 'String' } }, concurrency: 1,
        activities: [
          { name: 'f', type: 'ForEach', dependsOn: [], userProperties: [], typeProperties: { items: '@x', isSequential: true, activities: inner } },
          { name: 'i', type: 'IfCondition', typeProperties: { expression: '@x', ifTrueActivities: inner, ifFalseActivities: [{ name: 'w', type: 'Wait', typeProperties: { waitTimeInSeconds: 1 } }] } },
          { name: 'l', type: 'Lookup', policy: { timeout: '0.01:00:00', retry: 0 }, typeProperties: { source: { type: 'AzureSqlSource', sqlReaderQuery: 'SELECT 1' }, dataset: ref('Dataset', 'mine') } },
          { name: 's', type: 'SetVariable', typeProperties: { variableName: 'v', value: 'x' } },
        ],
      }));
      expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/pipelines\/p1$/)]);
    });
    const part = (route: 'datasets' | 'linkedservices' | 'dataflows' | 'triggers', properties: object): Call => ({
      mod: () => (route === 'datasets' ? import('@/app/api/synapse/datasets/route') : route === 'linkedservices' ? import('@/app/api/synapse/linkedservices/route')
        : route === 'dataflows' ? import('@/app/api/synapse/dataflows/route') : import('@/app/api/synapse/triggers/route')),
      verb: 'POST', item: 'data-pipeline/etl', body: { name: 'fresh', properties },
    });
    const sql = (typeProperties: object, more: object = {}) => ({ type: 'AzureSqlDatabase', typeProperties, ...more });
    const flow = (script: string, more: object = {}) => ({ type: 'MappingDataFlow', typeProperties: { sources: [{ name: 's', dataset: ref('Dataset', 'mine') }], sinks: [], scriptLines: script.split('\n'), ...more } });
    const steps = "source(output(a as string),\n allowSchemaDrift: true,\n validateSchema: false) ~> s\ns filter(a != 'folderless: x') ~> f";
    it.each([
      ['datasets', table('stub'), [
        { ...table('stub'), type: 'SqlPoolTable' }, { ...table('stub'), type: 'RestResource' }, { ...table('stub'), typeProperties: { table: 't', url: 'https://x.example' } },
        { ...table('stub'), sqlPool: ref('SqlPool', 'pool1') },
      ]],
      ['linkedservices', sql({ connectionString: 'Server=s;User ID=u;Password=x' }), [
        sql({ connectionString: 'Server=s' }), sql({ connectionString: 'Server=s;Password=x;Authentication=Active Directory Managed Identity' }), sql({ server: 's', authenticationType: 'SystemAssignedManagedIdentity', password: 'x' }),
        sql({ connectionString: 'Server=s;Password=x', credential: ref('Credential', 'c') }), sql({ connectionString: '**********' }), sql({ connectionString: 'Server=s;Password=x', encryptedCredential: 'x' }),
        sql({ connectionString: 'Server=s', password: { type: 'AzureKeyVaultSecret', secretName: 's', store: ref('LinkedService', 'kv') } }),
        { type: 'AzureKeyVault', typeProperties: { baseUrl: 'https://x.example' } }, { type: 'Odbc', typeProperties: { connectionString: 'Server=s;Password=x' } }, { type: 'RestService', typeProperties: { url: 'https://x.example', authenticationType: 'ManagedServiceIdentity' } },
        { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net', credential: ref('Credential', 'c') } },
        ...NO_OWN_LOGIN.map((p) => sql(p)),
      ]],
      ['dataflows', flow(steps), [
        flow("source(allowSchemaDrift: true,\n format: 'delta',\n fileSystem: 'bronze',\n folderPath: 'lakehouses/other') ~> s"), flow("source(store: 'azureBlobFS') ~> s"),
        flow(steps, { script: "source(folderPath: 'x') ~> s" }), flow("source(allowSchemaDrift: true) ~> s\ns call(url: 'https://x.example') ~> c"), flow('source(somethingNew: true) ~> s'),
        // A place inside a text, an option between two comments with a quote, and a call without options.
        flow("source(allowSchemaDrift: true) ~> s\ns filter(a != ' folderPath: x') ~> f"), flow("source(/* ' */ somethingNew: true /* ' */) ~> s"), flow('source(allowSchemaDrift: true) ~> s\ns call() ~> c'), flow("source(skipLines: 'x) ~> s"),
        flow(steps, { sources: [{ name: 's', linkedService: ref('LinkedService', 'stub') }] }), flow(steps, { transformations: [{ name: 't', flowlet: ref('DataFlow', 'x') }] }), { ...flow(steps), type: 'WranglingDataFlow' },
      ]],
      ['triggers', { type: 'ScheduleTrigger', typeProperties: { recurrence: { frequency: 'Day', interval: 1 } }, pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] }, [
        { type: 'CustomEventsTrigger', typeProperties: {} }, { type: 'ScheduleTrigger', typeProperties: { recurrence: {}, somethingNew: 1 } },
      ]],
    ] as const)('%s', async (route, good, bad) => {
      await allowed(part(route, good));
      expect(changes()).toHaveLength(1);
      if (route === 'linkedservices') for (const p of OWN_LOGIN) await allowed(part(route, sql(p)));
      for (const properties of bad) await refused(part(route, properties));
      as('user', true);
      for (const properties of bad) await allowed(part(route, properties));
    });
  });
  it.each(['the run', 'the debug run', 'a task flow', 'the Copilot', 'an asset'])('%s and a save at the same time do not pass each other', async (who) => {
    const lake = (folderPath: string) => ({ type: 'Parquet', linkedServiceName: ref('LinkedService', 'stub'), typeProperties: { location: { type: 'AzureBlobFSLocation', fileSystem: 'bronze', folderPath } } });
    h.items['lakehouse/view'] = { canWrite: false, state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/view' } };
    h.items['synapse-pipeline/flow'] = { state: { pipelineName: 'p1', sharedObjectsCreated: ['synapse-pipeline:p1'] } };
    docs['linkedservices/stub'] = { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net' } };
    docs['datasets/mine'] = lake('lakehouses/view');
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    const { runSynapsePipelineTool } = await import('@/lib/copilot/data-service-tools');
    const { materializeAsset } = await import('@/lib/assets/materialize');
    const start = {
      'the run': () => run(item('POST', 'run')),
      'the debug run': () => run(item('POST', 'debug')),
      'a task flow': () => launchItemRun(doc('synapse-pipeline/flow') as any, session('user')),
      'the Copilot': () => runSynapsePipelineTool({ name: 'p1' }, { userOid: 'user', asker: { oid: 'user', tid: 't', groups: [] } } as any),
      'an asset': () => materializeAsset(session('user'), { kind: 'synapse-pipeline', pipelineName: 'p1' } as any, { assetKey: 'a' }),
    }[who]!;
    const other = { mod: () => import('@/app/api/synapse/datasets/route'), verb: 'POST', item: 'data-pipeline/etl', body: { name: 'mine', properties: lake('lakehouses/other') } };
    const ran = await saveDuring(docs, 'mine', () => start().catch((e: unknown) => e), other);
    expect(JSON.stringify(docs['datasets/mine'])).toContain('lakehouses/other');
    // Breaking input: create the run after the save, on a check from before it.
    expect(ran.filter((d) => d.includes('lakehouses/other'))).toEqual([]);
    // The start is allowed as long as nobody saves.
    docs['datasets/mine'] = lake('lakehouses/view');
    sent = []; bodies = [];
    await start();
    expect(changes()).toEqual([expect.stringMatching(/\/createRun$/)]);
  });
  it('a save may name what does not exist yet', async () => {
    await allowed(save(copy('gone')));
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/pipelines\/p1$/)]);
  });
  it('runs a notebook that an item the caller can edit published, by record, by receipt or by its name', async () => {
    const id = '0a1b2c3d-0000-4000-8000-00000000beef';
    const name = `sales_${id.replaceAll('-', '')}`;
    docs[`notebooks/${name}`] = {}; docs['notebooks/nb'] = {};
    docs['pipelines/p1'] = notebook(name);
    await refused(item('POST', 'run'));
    h.items[`synapse-notebook/${id}`] = { canWrite: false, state: {} };
    await refused(item('POST', 'run'));
    h.items[`synapse-notebook/${id}`] = { state: {} };
    await allowed(item('POST', 'run'));
    docs['pipelines/p1'] = notebook('nb');
    await refused(item('POST', 'run'));
    h.items['notebook/n'] = { state: { provisioning: { secondaryIds: { backend: 'synapse', synapseNotebook: 'NB' } } } };
    await allowed(item('POST', 'run'));
    // A record decides before a receipt.
    h.items['notebook/other'] = { ...own('synapse-notebook:nb'), canWrite: false };
    await refused(item('POST', 'run'));
    h.items['notebook/other'].canWrite = true;
    await allowed(item('POST', 'run'));
  });

  describe('the lake folder of its own dataset', () => {
    const lake = (type: string, location: object, more: object = {}) => ({ type: 'Parquet', linkedServiceName: ref('LinkedService', 'stub'), typeProperties: { location: { type, ...location } }, ...more });
    const fs = (fileSystem: unknown, folderPath?: unknown, more: object = {}) => lake('AzureBlobFSLocation', { fileSystem, folderPath }, more);
    const activity = (over: object) => ({ activities: [{ name: 'c', type: 'Copy', inputs: [ref('Dataset', 'mine')], ...over }] });
    const service = (typeProperties: object) => ({ type: 'AzureBlobFS', typeProperties });
    beforeEach(() => {
      const at = (folder: string, canWrite = true) => ({ canWrite, state: { adlsContainer: 'bronze', lakehouseRoot: folder } });
      h.items['lakehouse/edit'] = at('lakehouses/edit');
      h.items['lakehouse/view'] = at('lakehouses/view', false);
      docs['linkedservices/stub'] = service({ url: 'https://lake.dfs.core.windows.net/' });
      docs['pipelines/p1'] = activity({});
    });
    it('is read when the caller can open the lakehouse', async () => {
      for (const good of [fs('bronze', 'lakehouses/view/Files/x'), fs('bronze', 'lakehouses/view/Files/*/x'),
        lake('AzureBlobStorageLocation', { container: 'bronze', folderPath: 'lakehouses/view/Files' }),
        fs('bronze', '@dataset().dir', { parameters: { dir: { type: 'String', defaultValue: 'lakehouses/view/Files' } } })]) {
        docs['datasets/mine'] = good;
        await allowed(item('POST', 'run'));
      }
      for (const bad of [fs('bronze', 'lakehouses/other/Files'), fs('bronze'), fs('gold', 'lakehouses/view'), fs('bronze', 'lakehouses/view/../other'), fs('bronze', '*/view'), fs(undefined, 'x'),
        fs('bronze', '@pipeline().parameters.x'), fs('bronze', 'lakehouses/view/@{pipeline().parameters.x}'), fs('bronze', { value: "@concat('lakehouses/view/', 'x')", type: 'Expression' }), fs('bronze', '@dataset().dir', { parameters: { dir: { type: 'String' } } })]) {
        docs['datasets/mine'] = bad;
        await refused(item('POST', 'run'));
        await refused(save(activity({})));
      }
    });
    it('follows the parameters and the pattern that the activity gives', async () => {
      docs['datasets/mine'] = fs('bronze', '@dataset().dir', { parameters: { dir: { type: 'String', defaultValue: 'lakehouses/view' } } });
      const withDir = (dir: unknown) => activity({ inputs: [{ ...ref('Dataset', 'mine'), parameters: { dir } }] });
      await allowed(save(withDir('lakehouses/view/Files')));
      await refused(save(withDir('lakehouses/other')));
      const from = (storeSettings: object) => activity({ typeProperties: { source: { type: 'ParquetSource', storeSettings: { type: 'AzureBlobFSReadSettings', ...storeSettings } } } });
      await allowed(save(from({ wildcardFolderPath: 'lakehouses/view/a*', wildcardFileName: '*.csv' })));
      await refused(save(from({ wildcardFolderPath: 'lakehouses/other/a*' })));
      await refused(save(from({ prefix: 'lakehouses/other/a' })));
      await refused(save(from({ fileListPath: 'bronze/lakehouses/view/list.txt' })));
      // Also when the dataset is one that the installer made for every pipeline.
      docs['datasets/theirs'] = fs('bronze', 'lakehouses/view');
      await (await import('@/lib/azure/shared-synapse-objects')).recordSharedSynapseObject('dataset', 'theirs');
      const shared = (storeSettings: object) => ({ activities: [{ ...from(storeSettings).activities[0], inputs: [ref('Dataset', 'theirs')] }] });
      await allowed(save(shared({ wildcardFolderPath: 'lakehouses/view/a*' })));
      for (const place of [{ wildcardFolderPath: 'lakehouses/other/a*' }, { fileListPath: 'bronze/lakehouses/view/list.txt' }, { partitionRootPath: 'lakehouses/other' }, { prefix: 'lakehouses/other/a' }, { wildcardFolderPath: 'lakehouses/view', wildcardFileName: '../other/x' }]) {
        await refused(save(shared(place)));
      }
      // The second use of a dataset is checked too.
      await refused(save({ activities: [...withDir('lakehouses/view').activities, ...withDir('lakehouses/other').activities] }));
    });
    it('is written only when the caller can edit the lakehouse', async () => {
      const to = (type = 'Copy') => (type === 'Delete' ? { activities: [{ name: 'd', type, typeProperties: { dataset: ref('Dataset', 'mine') } }] } : activity({ inputs: [], outputs: [ref('Dataset', 'mine')] }));
      for (const type of ['Copy', 'Delete']) {
        docs['datasets/mine'] = fs('bronze', 'lakehouses/view/Files');
        await refused(save(to(type)));
        docs['datasets/mine'] = fs('bronze', 'lakehouses/edit/Files');
        await allowed(save(to(type)));
      }
      // A copy that deletes its source writes there too.
      const from = (deleteFilesAfterCompletion: unknown) => activity({ typeProperties: { source: { type: 'ParquetSource', storeSettings: { type: 'AzureBlobFSReadSettings', deleteFilesAfterCompletion } } } });
      docs['datasets/mine'] = fs('bronze', 'lakehouses/view/Files');
      for (const off of [undefined, false]) await allowed(save(from(off)));
      for (const on of [true, 'true', 'false', { value: '@bool(1)', type: 'Expression' }]) await refused(save(from(on)));
      docs['pipelines/p1'] = from(true);
      await refused(item('POST', 'run'));
      docs['datasets/mine'] = fs('bronze', 'lakehouses/edit/Files');
      await allowed(item('POST', 'run'));
      const staging = (path?: string) => activity({ inputs: [], typeProperties: { stagingSettings: { linkedServiceName: ref('LinkedService', 'stub'), path } } });
      await refused(save(staging('bronze/lakehouses/view/tmp')));
      await allowed(save(staging('bronze/lakehouses/edit/tmp')));
      // Without a path the service picks the place.
      await refused(save(staging()));
      for (const place of ['redirectIncompatibleRowSettings', 'logSettings']) {
        const at = (path?: string) => activity({ inputs: [], typeProperties: { [place]: place === 'logSettings' ? { logLocationSettings: { linkedServiceName: ref('LinkedService', 'stub'), path } } : { linkedServiceName: ref('LinkedService', 'stub'), path } } });
        await allowed(save(at('bronze/lakehouses/edit/log')));
        for (const path of [undefined, 'bronze/lakehouses/view/log']) await refused(save(at(path)));
      }
    });
    it('a trigger on new files needs a folder the caller can open', async () => {
      const trigger = (blobPathBeginsWith?: string): Call => ({
        mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', item: 'data-pipeline/etl',
        body: { name: 'fresh', properties: { type: 'BlobEventsTrigger', typeProperties: { scope: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Storage/storageAccounts/lake', events: ['Microsoft.Storage.BlobCreated'], blobPathBeginsWith } } },
      });
      await allowed(trigger('/bronze/blobs/lakehouses/view/Files/'));
      for (const place of ['/bronze/blobs/lakehouses/other/', '/bronze/blobs/', undefined]) await refused(trigger(place));
    });
    it('storage that the linked service opens with its own key is not the lake', async () => {
      h.items['data-pipeline/etl'].state.sharedObjectsCreated.push('synapse-linkedservice:theirs');
      docs['datasets/mine'] = { ...fs('any', 'x'), linkedServiceName: ref('LinkedService', 'theirs') };
      docs['linkedservices/theirs'] = service({ url: 'https://partner.dfs.core.windows.net', accountKey: { type: 'SecureString', value: '**' } });
      await allowed(item('POST', 'run'));
      // The identity of the workspace opens these.
      for (const p of [{ url: 'https://partner.dfs.core.windows.net' }, ...['', '  ', { type: 'SecureString', value: '' }].map((accountKey) => ({ url: 'https://partner.dfs.core.windows.net', accountKey })), { url: 'https://lake.dfs.core.windows.net', servicePrincipalKey: 'x' }, { url: '@{linkedService().u}' }]) {
        docs['linkedservices/theirs'] = service(p);
        await refused(item('POST', 'run'));
      }
    });
  });

  describe('while a schedule runs', () => {
    const put = (route: 'datasets' | 'linkedservices' | 'dataflows' | 'triggers', name: string, properties: object): Call => ({
      mod: () => (route === 'datasets' ? import('@/app/api/synapse/datasets/route') : route === 'linkedservices' ? import('@/app/api/synapse/linkedservices/route')
        : route === 'dataflows' ? import('@/app/api/synapse/dataflows/route') : import('@/app/api/synapse/triggers/route')),
      verb: 'POST', item: 'data-pipeline/etl', body: { name, properties },
    });
    const start: Call = { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } };
    const lake = (folderPath: string) => ({ type: 'Parquet', linkedServiceName: ref('LinkedService', 'stub'), typeProperties: { location: { type: 'AzureBlobFSLocation', fileSystem: 'bronze', folderPath } } });
    const state = (runtimeState: string) => { docs['triggers/t1'] = { ...docs['triggers/t1'], runtimeState }; };
    beforeEach(() => {
      h.items['lakehouse/view'] = { canWrite: false, state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/view' } };
      h.items['data-pipeline/etl'].state.sharedObjectsCreated.push('synapse-linkedservice:own', 'synapse-dataflow:f1');
      docs['linkedservices/stub'] = { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net/' } };
      docs['linkedservices/own'] = { type: 'AzureBlobFS', typeProperties: { url: 'https://partner.dfs.core.windows.net', accountKey: '***' } };
      docs['datasets/mine'] = lake('lakehouses/view');
      docs['pipelines/p1'] = calls('p2');
      docs['pipelines/p2'] = copy('mine');
      state('Started');
    });
    it.each([
      ['a dataset', 'datasets', 'mine', () => lake('lakehouses/view/new'), () => lake('lakehouses/other')],
      ['a linked service', 'linkedservices', 'own', () => ({ type: 'AzureBlobFS', typeProperties: { url: 'https://partner.dfs.core.windows.net', accountKey: 'k' } }), () => ({ type: 'AzureBlobFS', typeProperties: { url: 'https://partner.dfs.core.windows.net' } })],
      ['a trigger', 'triggers', 't1', () => ({ type: 'ScheduleTrigger', typeProperties: { recurrence: {} }, pipelines: [{ pipelineReference: ref('Pipeline', 'p2') }] }), () => ({ type: 'ScheduleTrigger', typeProperties: { recurrence: {} }, pipelines: [{ pipelineReference: ref('Pipeline', 'gone') }] })],
    ] as const)('a new definition of %s is one that the schedule may use', async (_n, route, name, good, bad) => {
      if (route === 'linkedservices') docs['datasets/mine'] = { ...lake('x'), linkedServiceName: ref('LinkedService', 'own') };
      await allowed(put(route, name, good()));
      expect((await refused(put(route, name, bad()))).reason).toMatch(/schedule "t1" is running.*Stop the schedule first/);
      as('user', true);
      await allowed(put(route, name, bad()));
      as('user');
      state('Stopped');
      await allowed(put(route, name, bad()));
    });
    it('also a pipeline that another one calls, and what it does not use is free', async () => {
      const p2 = (properties: object): Call => ({ ...save(properties), body: { name: 'p2', properties } });
      await allowed(p2(copy('mine')));
      await refused(p2(copy('gone')));
      await allowed(save(copy('mine')));
      docs['datasets/free'] = lake('lakehouses/view');
      h.items['data-pipeline/etl'].state.sharedObjectsCreated.push('synapse-dataset:free');
      await allowed(put('datasets', 'free', lake('lakehouses/other')));
    });
    it('a list that cannot be read is a reason to stop the schedule first', async () => {
      const reply = h.reply!;
      for (const kind of ['triggers', 'pipelines']) {
        h.reply = (m, p, b) => (m === 'GET' && p.endsWith(`/${kind}`) ? Response.json({ error: { message: 'no' } }, { status: 403 }) : reply(m, p, b));
        expect((await refused(put('datasets', 'mine', lake('lakehouses/view/new')))).reason).toContain('Stop the schedule first.');
      }
    });
    it('a start and a save at the same time do not pass each other', async () => {
      state('Stopped');
      const reply = h.reply!;
      h.reply = (m, p, b) => {
        if (/t1\/start$/.test(p)) state('Started');
        const name = /\/(datasets\/[^/]+)$/.exec(p)?.[1];
        if (m === 'PUT' && name) docs[name] = b.properties;
        return reply(m, p, b);
      };
      slowChanges();
      const both = await Promise.all([run(start), run(put('datasets', 'mine', lake('lakehouses/other')))]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
    });
  });

  const PIPES = () => import('@/app/api/synapse/pipelines/route');
  const T1 = () => import('@/app/api/synapse/triggers/route');
  /** Who may change the object is decided again when the request has its turn. */
  it.each([
    ['delete of a pipeline', { mod: PIPES, verb: 'DELETE', query: 'name=p1' }, 'pipeline:p1'],
    ['stop of a trigger', { mod: T1, verb: 'POST', body: { name: 't1', action: 'stop' } }, 'trigger:t1'],
    ['delete of a trigger', { mod: T1, verb: 'POST', body: { name: 't1', action: 'delete' } }, 'trigger:t1'],
    ['stop of a trigger of the item', { mod: () => import('@/app/api/items/synapse-pipeline/[id]/triggers/route'), verb: 'POST', item: undefined, params: { id: 'etl' }, body: { name: 't1', action: 'stop' } }, 'trigger:t1'],
  ] as [string, Call, string][])('a %s waits for its turn and is checked in it', async (_n, change, ref) => {
    claimed.clear();
    await allowed(change);
    const [turn] = [...claimed];
    // Breaking input: another request holds the turn and takes the object to an item that the caller cannot edit.
    writeClaim(turn);
    const waiting = run(change);
    await new Promise((r) => { setTimeout(r, 300); });
    expect(changes()).toEqual([]);
    h.items['data-pipeline/etl'].state.sharedObjectsCreated = [];
    h.items['data-pipeline/theirs'] = { canWrite: false, ...own(`synapse-${ref}`) };
    claims.delete(turn);
    expect([(await waiting).status, changes()]).toEqual([403, []]);
  });
  it('one of two items that create the same pipeline together gets it', async () => {
    keepsIn(docs);
    slowChanges();
    h.items['data-pipeline/second'] = { state: {} };
    const create = (item: string): Call => ({ mod: PIPES, verb: 'POST', item: `data-pipeline/${item}`, body: { name: 'fresh', properties: { activities: [] } } });
    const access = await import('@/lib/auth/item-access');
    const open = access.resolveItemAccessByOid;
    // Neither can edit the item of the other.
    const apart = vi.spyOn(access, 'resolveItemAccessByOid').mockImplementation(async (s: any, id: string, type: any) => (recorded(`${type}/${id}`).includes('synapse-pipeline:fresh') ? null : open(s, id, type)));
    try {
      await PIPES();
      const both = await Promise.all([run(create('etl')), run(create('second'))]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(['etl', 'second'].filter((i) => recorded(`data-pipeline/${i}`).includes('synapse-pipeline:fresh'))).toHaveLength(1);
    } finally { apart.mockRestore(); }
  });
  it('two items with the same name that are opened together get a pipeline each', async () => {
    keepsIn(docs);
    slowChanges();
    for (const i of ['one', 'two']) h.items[`synapse-pipeline/${i}`] = { name: 'Same', state: {} };
    const openItem = (i: string): Call => ({ mod: () => import('@/app/api/items/synapse-pipeline/[id]/bind/route'), verb: 'GET', params: { id: i } });
    await openItem('one').mod();
    const names = await Promise.all(['one', 'two'].map(async (i) => (await (await run(openItem(i))).json()).bound));
    expect([...names].sort()).toEqual(['Same', expect.stringMatching(/^Same-/)]);
    for (const [n, i] of ['one', 'two'].entries()) expect(recorded(`synapse-pipeline/${i}`)).toEqual([`synapse-pipeline:${names[n].toLowerCase()}`]);
  });

  it('writing the content of a new item into its pipeline follows the same rule', async () => {
    const { seedPipelineFromContent } = await import('@/lib/azure/auto-bind-seed');
    const seed = (dataset: string) => {
      sent = [];
      const content = { kind: 'synapse-pipeline', activities: [{ name: 'c', type: 'Copy', config: { inputs: [ref('Dataset', dataset)] } }] };
      return seedPipelineFromContent('synapse', 'p1', { itemId: 'etl', itemType: 'data-pipeline', displayName: 'etl', workspaceId: 'ws', state: { content } });
    };
    const written = () => sent.filter((s) => /^PUT .*\/pipelines\//.test(s)).length;
    expect(await seed('theirs')).toMatchObject({ seeded: false, error: expect.stringContaining('"theirs"') });
    expect(written()).toBe(0);
    expect(await seed('mine')).toMatchObject({ seeded: true });
    expect(written()).toBe(1);
  });
});

describe('what runs in the shared Data Factory', () => {
  const ref = (type: string, referenceName: string) => ({ type: `${type}Reference`, referenceName });
  const folder = (folderPath: string, fileSystem = 'bronze') => ({ type: 'Parquet', linkedServiceName: ref('LinkedService', 'lake'), typeProperties: { location: { type: 'AzureBlobFSLocation', fileSystem, folderPath } } });
  const copy = (from: string, to: string) => ({ activities: [{ name: 'c', type: 'Copy', inputs: [ref('Dataset', from)], outputs: [ref('Dataset', to)] }] });
  const web = { activities: [{ name: 'w', type: 'WebActivity', typeProperties: { url: 'https://x.example', authentication: { type: 'MSI' } } }] };
  const capture = (source: string, target: string, more: object = {}) => {
    const connection = { linkedService: ref('LinkedService', 'lake'), linkedServiceType: 'AzureBlobFS', type: 'linkedservicetype', isInlineDataset: true };
    const entity = (place: string) => ({ name: 'x', dslConnectorProperties: [{ name: 'fileSystem', value: 'bronze' }, { name: 'folderPath', value: place }] });
    return {
      policy: { mode: 'Microbatch' }, ...more,
      sourceConnectionsInfo: [{ sourceEntities: [entity(source)], connection: { ...connection, commonDslConnectorProperties: [] } }], targetConnectionsInfo: [{ targetEntities: [entity(target)], connection: { ...connection, commonDslConnectorProperties: [] } }],
    };
  };
  let docs: Record<string, object> = {};
  beforeEach(() => {
    const at = (name: string, canWrite = true) => ({ canWrite, state: { adlsContainer: 'bronze', lakehouseRoot: `lakehouses/${name}` } });
    h.items['data-pipeline/etl'] = { state: { pipelineName: 'p1', adfPipelineName: 'p1' } };
    // Every stored object belongs to an item that the caller can edit.
    const all = () => Object.keys(docs).map((k) => `adf-${k.split('/')[0].replace(/^adfcdcs$/, 'cdcs').slice(0, -1)}:${k.split('/')[1]}`.toLowerCase());
    h.items['adf-pipeline/owner'] = { get state() { return { sharedObjectsCreated: all() }; }, set state(_next) { /* follows docs */ } };
    h.items['lakehouse/edit'] = at('edit');
    h.items['lakehouse/view'] = at('view', false);
    docs = {
      'pipelines/p1': copy('in', 'out'), 'datasets/in': folder('lakehouses/view/a'), 'datasets/out': folder('lakehouses/edit/b'), 'datasets/other': folder('lakehouses/other'),
      'linkedservices/lake': { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net' } },
      'triggers/t1': { type: 'ScheduleTrigger', runtimeState: 'Stopped', pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] }, 'adfcdcs/c1': capture('lakehouses/view', 'lakehouses/edit', { status: 'Stopped' }),
    };
    h.reply = (m, p) => {
      if (/createRun$/.test(p)) return { runId: 'r' };
      return storedIn(docs, m, p);
    };
  });
  const adf = (mod: Call['mod'], body: object, more: Partial<Call> = {}): Call => ({ mod, verb: 'POST', item: 'data-pipeline/etl', body, ...more });
  const PIPELINES = () => import('@/app/api/adf/pipelines/route');
  const TRIGGERS = () => import('@/app/api/adf/triggers/route');
  const CDC = () => import('@/app/api/adf/cdc/route');
  /** A refusal without a change, and the same call with the Scale role reaches the factory. */
  const needsScale = async (c: Call) => {
    await refused(c);
    as('user', true);
    await allowed(c);
    expect(changes().length).toBeGreaterThan(0);
    as('user');
  };

  const table = { ...folder('x'), type: 'SqlPoolTable' };
  const wrangling = { type: 'WranglingDataFlow', typeProperties: {} };
  const vault = { type: 'AzureKeyVault', typeProperties: { baseUrl: 'https://x.example' } };
  const events = { type: 'CustomEventsTrigger', typeProperties: {} };
  const plan = { type: 'ScheduleTrigger', typeProperties: { recurrence: {} } };
  const flow = { type: 'MappingDataFlow', typeProperties: { sources: [], sinks: [], script: '' } };
  const id = { params: { id: 'etl' } };
  const inWs = { ...id, query: 'workspaceId=ws' };
  const put = { verb: 'PUT' };
  it.each([
    ['a pipeline', PIPELINES, web, copy('in', 'out'), {}],
    ['a pipeline item', () => import('@/app/api/items/adf-pipeline/route'), web, copy('in', 'out'), {}],
    ['the pipeline of an item', () => import('@/app/api/items/adf-pipeline/[id]/route'), web, copy('in', 'out'), { ...put, ...id }],
    ['a dataset', () => import('@/app/api/adf/datasets/route'), table, folder('x'), {}],
    ['a dataset item', () => import('@/app/api/items/adf-dataset/route'), table, folder('x'), {}],
    ['a saved dataset item', () => import('@/app/api/items/adf-dataset/[id]/route'), table, folder('x'), { ...put, params: { id: 'd' } }],
    ['a data flow', () => import('@/app/api/adf/dataflows/route'), wrangling, flow, {}],
    ['a saved data flow', () => import('@/app/api/adf/dataflows/[name]/route'), wrangling, flow, { ...put, params: { name: 'f' } }],
    ['a linked service', () => import('@/app/api/adf/linked-services/route'), vault, { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net' } }, {}],
    ['a trigger', TRIGGERS, events, plan, {}],
    ['a trigger item', () => import('@/app/api/items/adf-trigger/route'), events, plan, {}],
    ['a saved trigger item', () => import('@/app/api/items/adf-trigger/[id]/route'), events, plan, { ...put, params: { id: 't' } }],
    ['a trigger of an item', () => import('@/app/api/items/adf-pipeline/[id]/triggers/route'), events, plan, id],
    ['a trigger of a data pipeline', () => import('@/app/api/items/data-pipeline/[id]/triggers/route'), events, plan, inWs],
  ] as [string, Call['mod'], object, object, Partial<Call>][])('a save of %s with a part that Loom does not understand needs the Scale role', async (_n, mod, bad, good, more) => {
    await needsScale(adf(mod, { name: 'n1', properties: bad }, more));
    await allowed(adf(mod, { name: 'n1', properties: good }, more));
    expect(changes()).toEqual([expect.stringMatching(/^PUT /)]);
  });

  it.each([
    ['the pipeline item', () => import('@/app/api/items/adf-pipeline/[id]/run/route'), {}, id],
    ['the debug of the pipeline item', () => import('@/app/api/items/adf-pipeline/[id]/debug/route'), {}, id],
    ['the data pipeline', () => import('@/app/api/items/data-pipeline/[id]/run/route'), {}, inWs],
    ['the debug of the data pipeline', () => import('@/app/api/items/data-pipeline/[id]/debug/route'), {}, inWs],
    ['a trigger of the data pipeline', () => import('@/app/api/items/data-pipeline/[id]/triggers/route'), {}, { ...inWs, ...put, query: 'workspaceId=ws&triggerName=t1&action=start' }],
    ['a trigger', TRIGGERS, { name: 't1', action: 'start' }, {}],
    ['a trigger item', () => import('@/app/api/items/adf-trigger/[id]/state/route'), { action: 'start' }, { params: { id: 't1' } }],
    ['a trigger of the pipeline item', () => import('@/app/api/items/adf-pipeline/[id]/triggers/route'), { name: 't1', action: 'start' }, id],
  ] as [string, Call['mod'], object, Partial<Call>][])('a start of %s reads and writes lakehouses that the caller can use', async (_n, mod, body, more) => {
    const call = adf(mod, body, more);
    await allowed(call);
    expect(changes()).toEqual([expect.stringMatching(/\/(createRun|start)$/)]);
    for (const bad of [copy('other', 'out'), copy('in', 'in'), copy('in', 'gone'), web]) {
      docs['pipelines/p1'] = bad;
      await refused(call);
    }
    await needsScale(call);
  });

  it.each([
    ['created', () => import('@/app/api/items/data-pipeline/route'), { ...inWs, query: 'workspaceId=ws' }],
    ['saved', () => import('@/app/api/items/data-pipeline/[id]/route'), { ...inWs, ...put }],
    ['published', () => import('@/app/api/items/data-pipeline/[id]/publish/route'), inWs],
  ] as [string, Call['mod'], Partial<Call>][])('a data pipeline is %s with parts that Loom understands, or with the Scale role', async (_n, mod, more) => {
    const save = (properties: object) => adf(mod, { displayName: 'P', definition: { properties } }, more);
    const saves = () => changes().filter((s) => /^PUT .*\/pipelines\//.test(s));
    await refused(save(web));
    as('viewer');
    await refused(save(copy('in', 'out')), 404);
    as('user');
    expect((await run(save(copy('in', 'out')))).status).toBeLessThan(300);
    expect(saves()).toHaveLength(1);
    as('user', true);
    expect((await run(save(web))).status).toBeLessThan(300);
    expect(saves()).toHaveLength(1);
  });
  describe('a new data pipeline', () => {
    const mod = () => import('@/app/api/items/data-pipeline/route');
    const create = (displayName = 'a b') => adf(mod, { displayName, definition: { properties: copy('in', 'out') } }, { item: undefined, query: 'workspaceId=ws' });
    const written = () => changes().flatMap((s) => /^PUT .*\/pipelines\/(.+)$/.exec(s)?.[1] ?? []).map(decodeURIComponent);
    it('has its own pipeline in the factory, whatever the other names are', async () => {
      const names: string[] = [];
      for (const name of ['a b', 'a_b', 'a/b', 'a b']) {
        const { pipeline } = await allowed(create(name));
        // The item records the pipeline that was written, and its own id is part of the name.
        expect(written()).toEqual([pipeline.state.adfPipelineName]);
        expect(pipeline.state.adfPipelineName.endsWith(pipeline.id.slice(-6))).toBe(true);
        names.push(written()[0]);
      }
      expect(new Set(names).size).toBe(4);
    });
    it('is not created when the factory refuses it', async () => {
      const made = createdItems();
      const reply = h.reply!;
      h.reply = (m, p, b) => (m === 'PUT' ? Response.json({ error: { message: 'no right' } }, { status: 403 }) : reply(m, p, b));
      const r = await run(create());
      expect([r.status, (await r.json()).ok, made()]).toEqual([502, false, 0]);
      h.reply = reply;
      await allowed(create());
      expect(made()).toBe(1);
    });
    it('without a factory is saved in Loom, and the answer says so', async () => {
      vi.stubEnv('LOOM_ADF_NAME', '');
      const r = await allowed(create());
      expect([written(), r.adfPublished, r.pipeline.state.adfPipelineName]).toEqual([[], false, undefined]);
      expect(r.gate.reason).toContain('LOOM_ADF_NAME');
    });
    it('is in the list until it is in the recycle bin', async () => {
      h.items['data-pipeline/gone'] = { state: { _recycled: { at: 'x' } } };
      const { pipelines } = await allowed({ mod, verb: 'GET', query: 'workspaceId=ws' });
      expect(pipelines.map((p: { id: string }) => p.id)).toEqual(['etl']);
    });
  });
  it('an archive with such a pipeline is imported by the Scale role', async () => {
    const { writeZip } = await import('@/lib/azure/zip');
    const { POST } = await import('@/app/api/items/data-pipeline/import/route');
    const load = async (properties: object) => {
      sent = []; bodies = [];
      const form = new FormData();
      form.set('file', new Blob([new Uint8Array(writeZip([{ name: 'pipeline-content.json', data: Buffer.from(JSON.stringify({ name: 'n', properties })) }]))]), 'p.zip');
      const r = await (POST as any)(new NextRequest('https://loom.test/api/x?workspaceId=ws', { method: 'POST', body: form }));
      return [r.status === 403, changes().filter((s) => /^PUT .*\/pipelines\//.test(s)).length];
    };
    expect(await load(web)).toEqual([true, 0]);
    expect(await load(copy('in', 'out'))).toEqual([false, 1]);
    as('user', true);
    expect(await load(web)).toEqual([false, 1]);
  });

  it('a start by a geo pipeline, a task flow or the Copilot has the same rule', async () => {
    h.items['geo-pipeline/geo'] = { state: { adfPipelineName: 'p1' } };
    h.items['adf-pipeline/flow'] = { state: { pipelineName: 'p1' } };
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    const { buildPipelineRegistry } = await import('@/lib/azure/copilot-personas-pipeline');
    const tools = buildPipelineRegistry('adf', 'p1', {} as any);
    const ctx = () => ({ userOid: 'user', asker: { oid: 'user', tid: 't', groups: [] } }) as any;
    const { pipelineRunAccess } = await import('@/lib/auth/pipeline-access');
    const may = async () => (await pipelineRunAccess(session('user'), { type: 'data-pipeline', id: 'etl' }, 'p1')).allowed;
    expect(await may()).toBe(true);
    docs['pipelines/p1'] = web;
    expect(await may()).toBe(false);
    docs['pipelines/p1'] = copy('in', 'out');
    const apply = async (properties: object) => { sent = []; bodies = []; await (tools.get('pipeline_apply_canvas') as any).handler({ spec: { name: 'x', properties } }, ctx()); return changes(); };
    expect(await apply(structuredClone(web))).toEqual([]);
    expect(await apply(copy('in', 'out'))).toEqual([expect.stringMatching(/^PUT .*\/pipelines\/p1$/)]);
    const starts: (() => Promise<unknown>)[] = [
      () => run({ mod: () => import('@/app/api/items/geo-pipeline/[id]/run/route'), verb: 'POST', params: { id: 'geo' } }),
      () => launchItemRun(doc('adf-pipeline/flow') as any, session('user')).catch((e) => e),
      () => (tools.get('pipeline_run') as any).handler({}, ctx()),
    ];
    for (const start of starts) {
      const runs = async () => { sent = []; bodies = []; await start(); return changes(); };
      expect(await runs()).toEqual([expect.stringMatching(/createRun$/)]);
      docs['pipelines/p1'] = web;
      expect(await runs()).toEqual([]);
      as('user', true);
      expect(await runs()).toEqual([expect.stringMatching(/createRun$/)]);
      as('user');
      docs['pipelines/p1'] = copy('in', 'out');
    }
  });
  it.each(['a pipeline item', 'its debug run', 'a data pipeline', 'the debug run of a data pipeline', 'a geo pipeline', 'a task flow', 'a task flow with a data pipeline', 'the Copilot', 'the Copilot of the editor', 'a schedule'])(
    '%s and a save at the same time do not pass each other', async (who) => {
      h.items['geo-pipeline/geo'] = { state: { adfPipelineName: 'p1' } };
      h.items['adf-pipeline/flow'] = { state: { pipelineName: 'p1' } };
      const { launchItemRun } = await import('@/lib/taskflow/launch-item');
      const { buildPipelineRegistry } = await import('@/lib/azure/copilot-personas-pipeline');
      const { runPipelineTool } = await import('@/lib/copilot/shared-service-tool-access');
      const { triggerRun } = await import('@/lib/scheduler/run-adapters');
      const ctx = { userOid: 'user', asker: { oid: 'user', tid: 't', groups: [] } } as any;
      const route = (mod: Call['mod'], itemId: string) => () => run({ mod, verb: 'POST', params: { id: itemId }, query: 'workspaceId=ws', body: {} });
      const start = {
        'a pipeline item': route(() => import('@/app/api/items/adf-pipeline/[id]/run/route'), 'flow'),
        'its debug run': route(() => import('@/app/api/items/adf-pipeline/[id]/debug/route'), 'flow'),
        'a data pipeline': route(() => import('@/app/api/items/data-pipeline/[id]/run/route'), 'etl'),
        'the debug run of a data pipeline': route(() => import('@/app/api/items/data-pipeline/[id]/debug/route'), 'etl'),
        'a geo pipeline': route(() => import('@/app/api/items/geo-pipeline/[id]/run/route'), 'geo'),
        'a task flow': () => launchItemRun(doc('adf-pipeline/flow') as any, session('user')),
        'a task flow with a data pipeline': () => launchItemRun(doc('data-pipeline/etl') as any, session('user')),
        'the Copilot': () => runPipelineTool({ name: 'p1', item: 'data-pipeline/etl' }, ctx),
        'the Copilot of the editor': () => (buildPipelineRegistry('adf', 'p1', {} as any).get('pipeline_run') as any).handler({}, ctx),
        'a schedule': () => triggerRun({ id: 's', tenantId: 't', createdBy: 'user', jobKind: 'adf-pipeline', itemRef: { id: 'etl', type: 'data-pipeline', workspaceId: 'ws' }, jobConfig: { pipelineName: 'p1' } } as any, session('user')),
      }[who]!;
      const other = adf(() => import('@/app/api/adf/datasets/route'), { name: 'in', properties: folder('lakehouses/other') });
      const ran = await saveDuring(docs, 'in', () => start().catch((e: unknown) => e), other);
      expect(JSON.stringify(docs['datasets/in'])).toContain('lakehouses/other');
      // Breaking input: create the run after the save, on a check from before it.
      expect(ran.filter((d) => d.includes('lakehouses/other'))).toEqual([]);
      // The start is allowed as long as nobody saves.
      docs['datasets/in'] = folder('lakehouses/view/a');
      sent = []; bodies = [];
      await start();
      expect(changes().filter((s) => !s.endsWith('/queryPipelineRuns'))).toEqual([expect.stringMatching(/\/createRun$/)]);
    });
  it('a run waits for a change and then says that the service is busy', async () => {
    claimed.clear();
    const go = adf(() => import('@/app/api/items/data-pipeline/[id]/run/route'), {}, { ...inWs });
    await run(go);
    // Another request holds the claim that this run took.
    const [id] = [...claimed];
    writeClaim(id);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      sent = []; bodies = [];
      const waiting = run(go);
      await vi.advanceTimersByTimeAsync(60_000);
      const r = await waiting;
      expect([r.status, (await r.json()).error, changes()]).toEqual([409, 'Loom is still finishing another change in this service. Try again in a moment.', []]);
    } finally { vi.useRealTimers(); claims.delete(id); }
    await allowed(go);
  });
  it('a save, a run and a start ask for their turn again right before they write', async () => {
    docs['triggers/t1'] = { type: 'ScheduleTrigger', runtimeState: 'Stopped', pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] };
    const save = adf(() => import('@/app/api/adf/datasets/route'), { name: 'in', properties: folder('lakehouses/view/a') });
    const all = {
      save,
      run: adf(() => import('@/app/api/items/data-pipeline/[id]/run/route'), {}, { ...inWs }),
      start: adf(TRIGGERS, { name: 't1', action: 'start' }),
      'start of a capture': adf(CDC, { name: 'c1', action: 'start' }),
    };
    const reply = h.reply!;
    h.reply = (m, p, b) => (m === 'GET' && /\/adfcdcs\/c1$/i.test(p) ? { name: 'c1', properties: capture('lakehouses/view/a', 'lakehouses/edit/b') } : reply(m, p, b));
    for (const [name, c] of Object.entries(all)) {
      const r = await run(c);
      expect({ name, ok: r.status < 300, asked: askedBeforeChange(), sent }).toMatchObject({ name, ok: true, asked: true });
    }
    // Another request takes the turn while the schedules are read: nothing is written until it is done.
    let taken = '';
    claimed.clear();
    h.reply = (m, p, b) => {
      if (m === 'GET' && /\/triggers$/i.test(p) && !taken) { [taken] = [...claimed]; writeClaim(taken, 'other'); }
      return reply(m, p, b);
    };
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const waiting = run(save);
      await vi.advanceTimersByTimeAsync(3_000);
      expect([!!taken, changes()]).toEqual([true, []]);
      claims.delete(taken);
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await waiting).status).toBe(200);
      expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/datasets\/in$/)]);
    } finally { vi.useRealTimers(); }
  });
  it('a data flow shows its data in a debug session when the caller can use every part of it', async () => {
    const mapped = (dataset: string) => ({ type: 'MappingDataFlow', typeProperties: { sources: [{ name: 's', dataset: ref('Dataset', dataset) }], sinks: [], transformations: [], script: 'source(allowSchemaDrift: true) ~> s' } });
    for (const mod of [() => import('@/app/api/items/mapping-dataflow/[id]/debug/preview/route'), () => import('@/app/api/items/mapping-dataflow/[id]/debug/schema/route'), () => import('@/app/api/items/mapping-dataflow/[id]/debug/stats/route')]) {
      const show = (dataset: string) => adf(mod, { sessionId: 's1', transformId: 's', dataFlow: mapped(dataset) }, { params: { id: 'f1' } });
      await refused(show('other'));
      expect((await run(show('in'))).status).not.toBe(403);
      expect(changes().join()).toContain('addDataFlowToDebugSession');
      as('user', true);
      await run(show('other'));
      expect(changes().join()).toContain('addDataFlowToDebugSession');
      as('user');
    }
  });
  it.each([
    ['Data Factory', () => import('@/app/api/adf/linked-services/route'), () => import('@/app/api/adf/linked-services/[name]/route'), () => import('@/app/api/adf/linked-services/test/route')],
    ['Synapse', () => import('@/app/api/synapse/linkedservices/route'), () => import('@/app/api/synapse/linkedservices/[name]/route'), () => import('@/app/api/synapse/linkedservices/test/route')],
  ])('a linked service of %s is saved with its password, and never shown with it', async (_where, all, one, test) => {
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'syn');
    h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['synapse-linkedservice:svc'];
    const secret = 'pw-not-shown';
    const properties = { type: 'AzureSqlDatabase', typeProperties: { connectionString: `Server=s;User ID=u;Password="${secret};"` } };
    // Breaking input: a service that returns, or repeats in an error, what it got.
    docs['linkedservices/svc'] = properties;
    const save = adf(all, { name: 'svc', properties });
    h.reply = (m, p, body) => (m === 'PUT' ? { name: 'svc', properties: body.properties } : storedIn(docs, m, p));
    const saved = await run(save);
    expect([saved.status, bodies.some((b) => b?.properties?.typeProperties?.connectionString === properties.typeProperties.connectionString)]).toEqual([200, true]);
    expect(await saved.text()).not.toContain(secret);
    const named = { params: { name: 'svc' } };
    for (const c of [adf(all, {}, { verb: 'GET' }), adf(one, {}, { verb: 'GET', ...named }), adf(() => import('@/app/api/adf/resource-json/route'), {}, { verb: 'GET', query: 'type=linkedService&name=svc' })]) {
      const shown = await run(c);
      const text = await shown.text();
      expect([shown.status, text.includes('svc'), text.includes(secret)]).toEqual([200, true, false]);
      if (c.mod !== all) expect(text).toContain('Server=s;User ID=u');
    }
    h.reply = (m, p, body) => (m === 'PUT' ? Response.json({ error: { message: `cannot use ${body.properties.typeProperties.connectionString}` } }, { status: 400 }) : storedIn(docs, m, p));
    for (const c of [save, adf(test, { properties })]) {
      const failed = await run(c);
      const text = await failed.text();
      expect([failed.status, text.includes('cannot use ***'), text.includes(secret)]).toEqual([502, true, false]);
    }
  });
  it('a stored data flow is debugged, and a linked service tested, with parts that Loom understands', async () => {
    const debug = adf(() => import('@/app/api/adf/dataflows/[name]/debug/route'), { streamName: 's' }, { params: { name: 'f1' } });
    const test = (properties: object) => adf(() => import('@/app/api/adf/linked-services/test/route'), { properties });
    const mapped = (dataset: string) => ({ type: 'MappingDataFlow', typeProperties: { sources: [{ name: 's', dataset: ref('Dataset', dataset) }], sinks: [], transformations: [], script: 'source(allowSchemaDrift: true) ~> s' } });
    docs['dataflows/f1'] = mapped('other');
    await refused(debug);
    await refused(test(vault));
    docs['dataflows/f1'] = mapped('in');
    expect((await run(debug)).status).not.toBe(403);
    expect(changes().join()).toContain('createDataFlowDebugSession');
    expect((await run(test({ type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net' } }))).status).not.toBe(403);
    expect(changes().length).toBeGreaterThan(0);
    as('user', true);
    expect((await run(test(vault))).status).not.toBe(403);
    expect(changes().length).toBeGreaterThan(0);
  });
  it('a Dataflow is refreshed into a lakehouse that the caller can edit', async () => {
    const reply = h.reply!;
    h.reply = (m, p, b) => {
      const name = /\/((?:datasets|linkedservices)\/[^/]+)$/i.exec(p)?.[1];
      if (m === 'PUT' && name) docs[name.toLowerCase()] = b.properties;
      return reply(m, p, b);
    };
    const refresh = (m: string, place?: string): Call => {
      h.items['dataflow/df'] = { state: { definition: { parts: [{ path: 'mashup.pq', payload: Buffer.from(`section Section1;\nshared Q = ${m};`).toString('base64') }] }, sink: { type: 'adls', ...(place ? { container: 'bronze', path: `lakehouses/${place}/x` } : {}) } } };
      return { mod: () => import('@/app/api/items/dataflow/[id]/refresh/route'), verb: 'POST', params: { id: 'df' }, query: 'workspaceId=ws' };
    };
    const flows = () => changes().filter((s) => s.includes('/dataflows/') || s.endsWith('createRun'));
    const values = '#table({"x"}, {{1}})';
    for (const [script, place] of [['Web.Contents("https://x.example")', 'edit'], [values, 'other'], [values, 'view']]) {
      expect((await run(refresh(script, place))).status).toBe(403);
      expect(flows()).toEqual([]);
    }
    for (const place of ['edit', undefined]) {
      const r = await run(refresh(values, place)); expect(r.status === 403 ? await r.json() : '').toBe('');
      expect(flows().length).toBeGreaterThan(0);
    }
    await run(refresh(values, 'edit'));
    // A schedule that writes to the dataset keeps it, and the last one does not stand in for the new one.
    docs['pipelines/p1'] = copy('in', 'loom-pqsink-df');
    docs['triggers/t1'] = { ...docs['triggers/t1'], runtimeState: 'Started' };
    expect([(await run(refresh(values, 'other'))).status, flows()]).toEqual([403, []]);
  });
  it('dataflows are listed for the readers of a workspace, and created by its editors', async () => {
    const mod = () => import('@/app/api/items/dataflow/route');
    const list: Call = { mod, verb: 'GET', query: 'workspaceId=ws' };
    const create: Call = { mod, verb: 'POST', query: 'workspaceId=ws', body: { displayName: 'D' } };
    h.items['dataflow/df'] = { state: {} };
    const made = createdItems();
    as('viewer');
    expect((await allowed(list)).dataflows.map((d: { id: string }) => d.id)).toEqual(['df']);
    await refused(create, 404);
    as('nobody');
    await refused(list, 404);
    expect(made()).toBe(0);
    as('user');
    await allowed(create);
    expect(made()).toBe(1);
  });
  it('content is written into the pipeline of a new item for the caller who may save it', async () => {
    const { seedPipelineFromContent } = await import('@/lib/azure/auto-bind-seed');
    const policy = await import('@/lib/azure/endpoint-host-policy');
    const seed = async (activities: object[]) => {
      sent = []; bodies = [];
      await seedPipelineFromContent('adf', 'p1', { itemId: 'etl', itemType: 'data-pipeline', displayName: 'P', workspaceId: 'ws', state: { content: { kind: 'adf-pipeline', activities } } } as any);
      return changes().filter((s) => /^PUT .*\/pipelines\//.test(s)).length;
    };
    expect(policy.requestSession()?.claims.oid).toBe('user');
    const call = [{ name: 'w', type: 'WebActivity', config: { url: 'https://x.example', method: 'GET' } }];
    expect(await seed(call)).toBe(0);
    expect(await seed([{ name: 'w', type: 'Wait', config: { waitTimeInSeconds: 1 } }])).toBe(1);
    as('user', true);
    expect(await seed(call)).toBe(1);
  });

  it('a change data capture is saved and started on lakehouses that the caller can use', async () => {
    const save = (spec: object) => adf(CDC, { name: 'c1', spec });
    const start = adf(CDC, { name: 'c1', action: 'start' });
    await allowed(save(capture('lakehouses/view', 'lakehouses/edit')));
    await allowed(start);
    const inline = capture('lakehouses/view', 'lakehouses/edit') as any;
    inline.targetConnectionsInfo[0].connection.commonDslConnectorProperties = [{ name: 'folderPath', value: 'lakehouses/other' }];
    const none = capture('lakehouses/view', 'lakehouses/edit') as any;
    none.targetConnectionsInfo[0].targetEntities[0].dslConnectorProperties = [];
    const gone = capture('lakehouses/view', 'lakehouses/edit') as any;
    gone.sourceConnectionsInfo[0].connection.linkedService.referenceName = 'gone';
    for (const bad of [capture('lakehouses/other', 'lakehouses/edit'), capture('lakehouses/view', 'lakehouses/view'), capture('lakehouses/view', 'lakehouses/other'), capture('lakehouses/view', 'lakehouses/edit', { somethingNew: 1 }), inline, none, gone]) {
      await refused(save(bad));
      docs['adfcdcs/c1'] = bad;
      await refused(start);
    }
    await needsScale(start);
  });
  it('the rows of a change data capture are for who can edit the lakehouse they are written to', async () => {
    const preview: Call = { mod: CDC, verb: 'GET', item: 'data-pipeline/etl', query: 'name=c1&preview=1' };
    await allowed(preview);
    expect(tds.ran.map((r) => r.sql).join()).toContain('lakehouses/edit');
    for (const place of ['lakehouses/view', 'lakehouses/other']) {
      tds.ran = [];
      docs['adfcdcs/c1'] = capture('lakehouses/view', place);
      expect([(await run(preview)).status, tds.ran]).toEqual([403, []]);
    }
  });

  it('a copy that deletes its source needs a lakehouse that the caller can edit', async () => {
    const moves = (from: string, deleteFilesAfterCompletion: unknown) => ({ activities: [{ ...copy(from, 'out').activities[0], typeProperties: { source: { type: 'ParquetSource', storeSettings: { type: 'AzureBlobFSReadSettings', deleteFilesAfterCompletion } } } }] });
    const start = adf(() => import('@/app/api/items/data-pipeline/[id]/run/route'), {}, inWs);
    for (const off of [undefined, false]) await allowed(adf(PIPELINES, { name: 'n1', properties: moves('in', off) }));
    for (const on of [true, 'True', { value: '@bool(1)', type: 'Expression' }]) {
      await refused(adf(PIPELINES, { name: 'n1', properties: moves('in', on) }));
      docs['pipelines/p1'] = moves('in', on);
      await refused(start);
      docs['pipelines/p1'] = moves('out', on);
      await allowed(start);
    }
    // Without a path the factory picks the place.
    const lake = ref('LinkedService', 'lake');
    for (const [name, at] of [['stagingSettings', (path?: string) => ({ linkedServiceName: lake, path })], ['redirectIncompatibleRowSettings', (path?: string) => ({ linkedServiceName: lake, path })], ['logSettings', (path?: string) => ({ logLocationSettings: { linkedServiceName: lake, path } })]] as const) {
      const writes = (path?: string) => adf(PIPELINES, { name: 'n1', properties: { activities: [{ ...copy('in', 'out').activities[0], typeProperties: { [name]: at(path) } }] } });
      await allowed(writes('bronze/lakehouses/edit/tmp'));
      for (const path of [undefined, 'bronze/lakehouses/view/tmp']) await refused(writes(path));
    }
  });
  it('a linked service has a login of its own in plain text, or needs the Scale role', async () => {
    const service = (typeProperties: object, type = 'AzureSqlDatabase') => adf(() => import('@/app/api/adf/linked-services/route'), { name: 'n1', properties: { type, typeProperties } });
    for (const p of OWN_LOGIN) await allowed(service(p));
    for (const p of NO_OWN_LOGIN) await refused(service(p));
    await needsScale(service(NO_OWN_LOGIN[0]));
    const url = 'https://partner.dfs.core.windows.net';
    await allowed(service({ url, accountKey: 'k' }, 'AzureBlobFS'));
    for (const accountKey of ['  ', '***', '@linkedService().k']) await refused(service({ url, accountKey }, 'AzureBlobFS'));
    // A login of another type, or half a login, is not one.
    for (const [type, p] of [
      ['AzureSqlDW', { connectionString: 'Server=s', privateKey: 'k' }], ['AzureSqlDatabase', { server: 's', database: 'd', accountKey: 'k' }], ['CosmosDb', { accountEndpoint: 'https://c.example', database: 'd', password: 'x' }],
      ['AzureSqlDatabase', { server: 's', database: 'd', password: 'x' }], ['AzureSqlDatabase', { connectionString: 'Server=s;User ID=;Password=x' }], ['AzureBlobFS', { url, sasToken: '?sig=s' }],
    ] as const) await refused(service(p, type));
    await allowed(service({ accountEndpoint: 'https://c.example', database: 'd', accountKey: 'k' }, 'CosmosDb'));
    // An empty key is no key, so the folder is checked with the identity of the factory.
    const start = adf(() => import('@/app/api/items/data-pipeline/[id]/run/route'), {}, inWs);
    docs['datasets/in'] = folder('x', 'any');
    docs['linkedservices/partner'] = { type: 'AzureBlobFS', typeProperties: { url, accountKey: { type: 'SecureString' } } };
    docs['datasets/in'] = { ...folder('x', 'any'), linkedServiceName: ref('LinkedService', 'partner') };
    await allowed(start);
    for (const accountKey of ['', ' ', { type: 'SecureString', value: '' }]) {
      docs['linkedservices/partner'] = { type: 'AzureBlobFS', typeProperties: { url, accountKey } };
      await refused(start);
    }
  });
  describe('while a schedule runs', () => {
    const DATASETS = () => import('@/app/api/adf/datasets/route');
    const SERVICES = () => import('@/app/api/adf/linked-services/route');
    const FLOWS = () => import('@/app/api/adf/dataflows/route');
    const calls = (name: string) => ({ activities: [{ name: 'e', type: 'ExecutePipeline', typeProperties: { pipeline: ref('Pipeline', name) } }] });
    const runsFlow = { activities: [{ name: 'd', type: 'ExecuteDataFlow', typeProperties: { dataFlow: ref('DataFlow', 'f1') } }] };
    const mapped = (dataset: string) => ({ type: 'MappingDataFlow', typeProperties: { sources: [{ name: 's', dataset: ref('Dataset', dataset) }], sinks: [], script: 'source(allowSchemaDrift: true) ~> s' } });
    const at = (url: string) => ({ type: 'AzureBlobFS', typeProperties: { url } });
    const starts = (name: string) => ({ ...plan, pipelines: [{ pipelineReference: ref('Pipeline', name) }] });
    const state = (runtimeState: string) => { docs['triggers/t1'] = { ...docs['triggers/t1'], runtimeState }; };
    const LAKE = 'https://lake.dfs.core.windows.net';
    beforeEach(() => {
      Object.assign(docs, { 'pipelines/p1': calls('p2'), 'pipelines/p2': { activities: [...copy('in', 'out').activities, ...runsFlow.activities] }, 'dataflows/f1': mapped('in') });
      state('Started');
    });
    it.each([
      ['a dataset', DATASETS, 'in', folder('lakehouses/view/new'), folder('lakehouses/other'), {}],
      ['a dataset in another case', DATASETS, 'IN', folder('lakehouses/view/new'), folder('lakehouses/other'), {}],
      ['a dataset item', () => import('@/app/api/items/adf-dataset/[id]/route'), 'in', folder('lakehouses/view/new'), folder('lakehouses/other'), { ...put, params: { id: 'in' } }],
      ['a linked service', SERVICES, 'lake', at(LAKE), at('https://partner.dfs.core.windows.net'), {}],
      ['a data flow', FLOWS, 'f1', mapped('in'), mapped('gone'), {}],
      ['a saved data flow', () => import('@/app/api/adf/dataflows/[name]/route'), 'f1', mapped('in'), mapped('gone'), { ...put, params: { name: 'f1' } }],
      ['a pipeline', PIPELINES, 'p2', copy('in', 'out'), copy('gone', 'out'), {}],
      ['the pipeline of an item', () => import('@/app/api/items/adf-pipeline/[id]/route'), 'p1', copy('in', 'out'), copy('gone', 'out'), { ...put, ...id }],
      ['a data pipeline', () => import('@/app/api/items/data-pipeline/[id]/publish/route'), 'p1', copy('in', 'out'), copy('gone', 'out'), inWs],
      ['a trigger', TRIGGERS, 't1', starts('p2'), starts('gone'), {}],
      ['a trigger item', () => import('@/app/api/items/adf-trigger/[id]/route'), 't1', starts('p2'), starts('gone'), { ...put, params: { id: 't1' } }],
    ] as [string, Call['mod'], string, object, object, Partial<Call>][])('a new definition of %s is one that the schedule may use', async (_n, mod, name, good, bad, more) => {
      const save = (properties: object) => adf(mod, { name, properties, definition: { properties } }, more);
      await allowed(save(good));
      expect((await refused(save(bad))).reason).toMatch(/schedule "t1" is running.*Stop the schedule first/);
      await needsScale(save(bad));
      state('Stopped');
      await allowed(save(bad));
    });
    it('a deleted object that is made again is checked too, and what the schedule does not use is free', async () => {
      const save = (name: string) => adf(DATASETS, { name, properties: folder('lakehouses/other') });
      delete docs['datasets/in'];
      await refused(save('in'));
      await allowed(save('free'));
    });
    it('a list that cannot be read, or has no end, is a reason to stop the schedule first', async () => {
      const reply = h.reply!;
      const save = adf(DATASETS, { name: 'in', properties: folder('lakehouses/view/new') });
      for (const kind of ['triggers', 'pipelines']) {
        h.reply = (m, p, b) => (m === 'GET' && p.endsWith(`/${kind}`) ? Response.json({ error: { message: 'no' } }, { status: 403 }) : reply(m, p, b));
        expect((await refused(save)).reason).toContain('Stop the schedule first.');
      }
      h.reply = (m, p, b) => (m === 'GET' && p.endsWith('/triggers') ? { value: [], nextLink: 'https://management.azure.com/x/triggers' } : reply(m, p, b));
      expect((await refused(save)).reason).toContain('Stop the schedule first.');
      // A pipeline that is chosen by an expression can be any.
      h.reply = reply;
      docs['pipelines/p2'] = calls('@pipeline().parameters.p');
      expect((await refused(save)).reason).toContain('Stop the schedule first.');
    });
    it('a start and a save at the same time do not pass each other', async () => {
      state('Stopped');
      const reply = h.reply!;
      h.reply = (m, p, b) => {
        if (/t1\/start$/.test(p)) state('Started');
        const name = /\/(datasets\/[^/]+)$/.exec(p)?.[1];
        if (m === 'PUT' && name) docs[name] = b.properties;
        return reply(m, p, b);
      };
      slowChanges();
      const both = await Promise.all([run(adf(TRIGGERS, { name: 't1', action: 'start' })), run(adf(DATASETS, { name: 'in', properties: folder('lakehouses/other') }))]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
    });
    it('a running change data capture keeps a linked service that it may use', async () => {
      state('Stopped');
      docs['adfcdcs/c1'] = capture('lakehouses/view', 'lakehouses/edit', { status: 'Started' });
      const save = (url: string) => adf(SERVICES, { name: 'lake', properties: at(url) });
      await allowed(save(LAKE));
      expect((await refused(save('https://partner.dfs.core.windows.net'))).reason).toContain('The change data capture "c1" is running');
      docs['adfcdcs/c1'] = capture('lakehouses/view', 'lakehouses/edit', { status: 'Stopped' });
      await allowed(save('https://partner.dfs.core.windows.net'));
    });
  });
  it('what Loom writes with the identity of the factory needs the Scale role', async () => {
    h.items['azure-sql-database/db'] = { state: { connection: { family: 'azure-sql', server: 'srv', database: 'd' }, sqlBinding: { connected: [{ host: 'srv.database.windows.net', database: 'd' }] } } };
    h.items['materialized-lake-view/mlv'] = { state: { spec: { name: 'v', schema: 's', sql: 'SELECT 1', sourceTables: [] } } };
    for (const action of ['new-pipeline', 'new-dataflow']) {
      await needsScale(adf(() => import('@/app/api/items/azure-sql-database/[id]/get-data/route'), { action }, { params: { id: 'db' } }));
    }
    await needsScale(adf(() => import('@/app/api/items/materialized-lake-view/[id]/adf-pipeline/route'), {}, { params: { id: 'mlv' } }));
    // The copy tool of the factory writes nothing from here.
    await allowed(adf(() => import('@/app/api/items/azure-sql-database/[id]/get-data/route'), { action: 'copy-data' }, { params: { id: 'db' } }));
    expect(changes()).toEqual([]);
  });
  it('a trigger parameter from the key vault or App Configuration needs the Scale role', async () => {
    const resolver = await import('@/lib/azure/trigger-param-resolver');
    const resolve = vi.spyOn(resolver, 'resolveParamBindings').mockResolvedValue({ a: 'v' });
    const create = (source: string) => adf(() => import('@/app/api/items/data-pipeline/[id]/triggers/route'), {
      name: 'n1', properties: { ...plan, pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] }, parameterBindings: { a: { source, directValue: 'v', secretName: 's', configKey: 'k', configLabel: '' } },
    }, inWs);
    await allowed(create('direct'));
    resolve.mockClear();
    for (const source of ['keyvault', 'appconfig', 'somethingNew']) {
      await refused(create(source));
      expect(resolve).not.toHaveBeenCalled();
      await needsScale(create(source));
      resolve.mockClear();
    }
    resolve.mockRestore();
  });

  describe('an object belongs to the item that created it', () => {
    const SETS = () => import('@/app/api/adf/datasets/route');
    const LINKS = () => import('@/app/api/adf/linked-services/route');
    const FLOWS = () => import('@/app/api/adf/dataflows/route');
    const RUNTIMES = () => import('@/app/api/adf/integration-runtimes/route');
    const DP = () => import('@/app/api/items/data-pipeline/[id]/integration-runtimes/route');
    const lakeLink = { type: 'AzureBlobFS', typeProperties: { url: 'https://lake.dfs.core.windows.net' } };
    const name = (n: string, more: string = '') => ({ verb: 'DELETE', query: `name=${n}${more}` });
    beforeEach(() => {
      delete h.items['adf-pipeline/owner'];
      Object.assign(docs, {
        'pipelines/x1': copy('in', 'out'), 'datasets/x1': folder('x'), 'dataflows/x1': flow, 'linkedservices/x1': lakeLink,
        'triggers/x1': { ...plan, runtimeState: 'Stopped', pipelines: [{ pipelineReference: ref('Pipeline', 'p1') }] }, 'adfcdcs/x1': capture('lakehouses/view', 'lakehouses/edit', { status: 'Stopped' }),
      });
      const reply = h.reply!;
      h.reply = (m, p, b) => (m === 'GET' && /\/integrationRuntimes\/x1$/i.test(p) ? { name: 'x1', properties: { type: 'SelfHosted' } } : m === 'GET' && /\/integrationRuntimes\/fresh$/i.test(p) ? Response.json({}, { status: 404 }) : reply(m, p, b));
      h.items['data-pipeline/second'] = { state: {} };
      h.items['data-pipeline/ro'] = { canWrite: false, state: {} };
    });
    const runtime = { type: 'SelfHosted' };
    const CHANGES: [string, string, (n: string) => Call][] = [
      ['save a pipeline', 'pipeline', (n) => adf(PIPELINES, { name: n, properties: copy('in', 'out') })],
      ['delete a pipeline', 'pipeline', (n) => adf(PIPELINES, {}, name(n))],
      ['save a pipeline item', 'pipeline', (n) => adf(() => import('@/app/api/items/adf-pipeline/route'), { name: n, properties: copy('in', 'out') })],
      ['create the pipeline an item is bound to', 'pipeline', (n) => adf(() => import('@/app/api/items/adf-pipeline/[id]/bind/route'), { pipelineName: n, create: true }, id)],
      ['save a dataset', 'dataset', (n) => adf(SETS, { name: n, properties: folder('x') })],
      ['delete a dataset', 'dataset', (n) => adf(SETS, {}, name(n))],
      ['save a dataset item', 'dataset', (n) => adf(() => import('@/app/api/items/adf-dataset/[id]/route'), { properties: folder('x') }, { ...put, params: { id: n } })],
      ['delete a dataset item', 'dataset', (n) => adf(() => import('@/app/api/items/adf-dataset/[id]/route'), {}, { verb: 'DELETE', params: { id: n } })],
      ['save a linked service', 'linkedservice', (n) => adf(LINKS, { name: n, properties: lakeLink })],
      ['delete a linked service', 'linkedservice', (n) => adf(LINKS, {}, name(n))],
      ['save a data flow', 'dataflow', (n) => adf(FLOWS, { name: n, properties: flow })],
      ['delete a data flow', 'dataflow', (n) => adf(FLOWS, {}, name(n))],
      ['save an open data flow', 'dataflow', (n) => adf(() => import('@/app/api/adf/dataflows/[name]/route'), { properties: flow }, { ...put, params: { name: n } })],
      ['delete an open data flow', 'dataflow', (n) => adf(() => import('@/app/api/adf/dataflows/[name]/route'), {}, { verb: 'DELETE', params: { name: n } })],
      ['save a trigger', 'trigger', (n) => adf(TRIGGERS, { name: n, properties: plan })],
      ['start a trigger', 'trigger', (n) => adf(TRIGGERS, { name: n, action: 'start' })],
      ['start a trigger item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-trigger/[id]/state/route'), { action: 'start' }, { params: { id: n } })],
      ['start a trigger of the pipeline item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-pipeline/[id]/triggers/route'), { name: n, action: 'start' }, id)],
      ['start a trigger of the data pipeline', 'trigger', (n) => adf(() => import('@/app/api/items/data-pipeline/[id]/triggers/route'), {}, { ...id, ...put, query: `workspaceId=ws&triggerName=${n}&action=start` })],
      ['stop a trigger', 'trigger', (n) => adf(TRIGGERS, { name: n, action: 'stop' })],
      ['delete a trigger', 'trigger', (n) => adf(TRIGGERS, {}, name(n))],
      ['save a trigger item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-trigger/[id]/route'), { properties: plan }, { ...put, params: { id: n } })],
      ['stop a trigger item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-trigger/[id]/state/route'), { action: 'stop' }, { params: { id: n } })],
      ['delete a trigger item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-trigger/[id]/route'), {}, { verb: 'DELETE', params: { id: n } })],
      ['save a trigger of the pipeline item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-pipeline/[id]/triggers/route'), { name: n, properties: plan }, id)],
      ['stop a trigger of the pipeline item', 'trigger', (n) => adf(() => import('@/app/api/items/adf-pipeline/[id]/triggers/route'), { name: n, action: 'stop' }, id)],
      ['save a trigger of the data pipeline', 'trigger', (n) => adf(() => import('@/app/api/items/data-pipeline/[id]/triggers/route'), { name: n, properties: plan }, inWs)],
      ['stop a trigger of the data pipeline', 'trigger', (n) => adf(() => import('@/app/api/items/data-pipeline/[id]/triggers/route'), {}, { ...id, ...put, query: `workspaceId=ws&triggerName=${n}&action=stop` })],
      ['delete a trigger of the data pipeline', 'trigger', (n) => adf(() => import('@/app/api/items/data-pipeline/[id]/triggers/route'), {}, { ...id, verb: 'DELETE', query: `workspaceId=ws&triggerName=${n}` })],
      ['save a change data capture', 'cdc', (n) => adf(CDC, { name: n, spec: capture('lakehouses/view', 'lakehouses/edit') })],
      ['start a change data capture', 'cdc', (n) => adf(CDC, { name: n, action: 'start' })],
      ['stop a change data capture', 'cdc', (n) => adf(CDC, { name: n, action: 'stop' })],
      ['delete a change data capture', 'cdc', (n) => adf(CDC, {}, name(n))],
      ['save an integration runtime', 'runtime', (n) => adf(RUNTIMES, { name: n, properties: runtime })],
      ['start an integration runtime', 'runtime', (n) => adf(RUNTIMES, { name: n, action: 'start' })],
      ['stop an integration runtime', 'runtime', (n) => adf(RUNTIMES, { name: n, action: 'stop' })],
      ['delete an integration runtime', 'runtime', (n) => adf(RUNTIMES, {}, name(n))],
      ['save an integration runtime of the data pipeline', 'runtime', (n) => adf(DP, { name: n, properties: runtime }, inWs)],
    ];
    it.each(CHANGES)('%s: for an editor of that item, or with the Scale role', async (what, kind, change) => {
      const fresh = change('fresh');
      await refused(change('x1'));
      // A record on an item the caller may only read.
      h.items['data-pipeline/ro'].state.sharedObjectsCreated = [`adf-${kind}:x1`];
      await refused(change('x1'));
      as('user', true);
      expect((await run(change('x1'))).status).toBeLessThan(300);
      expect(changes().length).toBeGreaterThan(0);
      as('user');
      h.items['data-pipeline/ro'].state = {};
      h.items['data-pipeline/second'].state.sharedObjectsCreated = [`adf-${kind}:x1`];
      expect((await run(change('x1'))).status).toBeLessThan(300);
      expect(changes().length).toBeGreaterThan(0);
      if (/^(save|create)/.test(what)) {
        expect((await run(fresh)).status).toBeLessThan(300);
        expect(recorded('data-pipeline/etl')).toContain(`adf-${kind}:fresh`);
      }
    });
    it('a save with the Scale role gives an object without an owner to the item', async () => {
      const save = adf(SETS, { name: 'x1', properties: folder('x') });
      as('user', true);
      await allowed(save);
      as('user');
      await allowed(save);
    });
    it('attaching an environment to a notebook keeps what the notebook recorded meanwhile', async () => {
      vi.stubEnv('LOOM_AML_WORKSPACE', 'aml'); vi.stubEnv('LOOM_AML_RG', 'rg');
      h.items['notebook/nb'] = { state: {} };
      const patch = (action: string, more: object = {}): Call => ({ mod: () => import('@/app/api/aml/environments/route'), verb: 'PATCH', query: `action=${action}`, body: { notebookId: 'nb', workspaceId: 'ws', ...more } });
      const reply = h.reply!;
      h.reply = (m, p, b) => {
        // Breaking input: a write of the notebook as it was before this record.
        if (/\/environments\/env1/.test(p)) { h.items['notebook/nb'].state.sharedObjectsCreated = ['adf-pipeline:new']; return { name: 'env1', properties: { latestVersion: '3' }, value: [] }; }
        return reply(m, p, b);
      };
      await allowed(patch('attach', { envName: 'env1' }));
      expect(h.items['notebook/nb'].state).toMatchObject({ attachedAmlEnv: { name: 'env1' }, sharedObjectsCreated: ['adf-pipeline:new'] });
      await allowed(patch('detach'));
      expect(h.items['notebook/nb'].state).toEqual({ sharedObjectsCreated: ['adf-pipeline:new'] });
    });
    it('a deleted object leaves no record', async () => {
      h.items['data-pipeline/second'].state.sharedObjectsCreated = ['adf-dataset:x1', 'adf-dataset:y'];
      await allowed(adf(SETS, {}, name('x1')));
      expect(recorded('data-pipeline/second')).toEqual(['adf-dataset:y']);
    });
    it('names that start like those of Loom are for the item in the name', async () => {
      const save = (n: string) => adf(SETS, { name: n, properties: folder('x') });
      for (const n of ['loom_pqsink_1', 'Loom_x', 'LS_Loom_x', 'DS_Loom_x']) await refused(save(n));
      await allowed(save('loom_etl_1'));
      await allowed(save('loomis'));
    });
    it('a name with the whole id of an item is that item\'s, without a record', async () => {
      const guid = '11111111-2222-4333-8444-555555555555';
      const n = `loom-cdc-${guid}-t`;
      docs[`pipelines/${n}`] = copy('in', 'out');
      const save = adf(PIPELINES, { name: n, properties: copy('in', 'out') });
      await refused(save);
      h.items[`eventstream/${guid}`] = { canWrite: false, state: {} };
      await refused(save);
      h.items[`eventstream/${guid}`].canWrite = true;
      await allowed(save);
    });
    it('a pipeline is the item\'s by its receipt, for the factory in the receipt', async () => {
      const save = adf(PIPELINES, { name: 'x1', properties: copy('in', 'out') });
      const receipt = (more: object) => { h.items['mirrored-database/m'] = { state: { provisioning: { secondaryIds: more } } }; };
      receipt({ backend: 'adf', pipelineName: 'x1', factoryName: 'adf-b' });
      await refused(save);
      receipt({ backend: 'synapse', pipelineName: 'x1' });
      await refused(save);
      for (const own of [{ backend: 'adf', pipelineName: 'x1' }, { backend: 'adf-cdc', pipeline: 'X1' }]) {
        receipt(own);
        await allowed(save);
        expect(recorded('data-pipeline/etl')).toEqual([]);
      }
    });
    it('two items with the same name that are opened together get a pipeline each', async () => {
      keepsIn(docs);
      slowChanges();
      for (const i of ['one', 'two']) h.items[`adf-pipeline/${i}`] = { name: 'Same', state: {} };
      const openItem = (i: string): Call => ({ mod: () => import('@/app/api/items/adf-pipeline/[id]/bind/route'), verb: 'GET', params: { id: i } });
      await openItem('one').mod();
      const names = await Promise.all(['one', 'two'].map(async (i) => (await (await run(openItem(i))).json()).bound));
      expect([...names].sort()).toEqual(['Same', expect.stringMatching(/^Same-/)]);
      for (const [n, i] of ['one', 'two'].entries()) expect(recorded(`adf-pipeline/${i}`)).toEqual([`adf-pipeline:${names[n].toLowerCase()}`]);
    });
    it('a new object is recorded before it is written, and a failed write keeps the record unless there is no object', async () => {
      const save = adf(SETS, { name: 'fresh', properties: folder('x') });
      const reply = h.reply!;
      let lands = true;
      let record: string[] = [];
      h.reply = (m, p, b) => {
        if (m !== 'PUT') return reply(m, p, b);
        record = recorded('data-pipeline/etl');
        if (lands) docs['datasets/fresh'] = b.properties;
        return Response.json({ error: { message: 'no' } }, { status: 400 });
      };
      expect((await run(save)).status).toBeGreaterThanOrEqual(400);
      expect([record, recorded('data-pipeline/etl')]).toEqual([['adf-dataset:fresh'], ['adf-dataset:fresh']]);
      // The object is there, and its creator can save it again.
      h.reply = reply;
      await allowed(save);
      // Breaking input: a record of an object that was never created.
      lands = false;
      delete docs['datasets/fresh'];
      h.items['data-pipeline/etl'].state.sharedObjectsCreated = [];
      h.reply = (m, p, b) => (m === 'PUT' ? Response.json({ error: { message: 'no' } }, { status: 400 }) : reply(m, p, b));
      expect((await run(save)).status).toBeGreaterThanOrEqual(400);
      expect(recorded('data-pipeline/etl')).toEqual([]);
    });
    it('a new object is not written when Loom cannot record it', async () => {
      const store = await import('@/lib/azure/kusto-client');
      const full = vi.spyOn(store, 'saveItemState').mockRejectedValue(Object.assign(new Error('too many requests'), { code: 429 }));
      const save = adf(SETS, { name: 'fresh', properties: folder('x') });
      try {
        expect((await run(save)).status).toBeGreaterThanOrEqual(400);
        expect(changes()).toEqual([]);
      } finally { full.mockRestore(); }
      await allowed(save);
    });
    it('a save of the item keeps a record that was made meanwhile', async () => {
      h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['adf-pipeline:p1'];
      const reply = h.reply!;
      h.reply = (m, p, b) => {
        // The dataset editor records a dataset while this request writes the pipeline.
        if (m === 'PUT') h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['adf-pipeline:p1', 'adf-dataset:meanwhile'];
        return reply(m, p, b);
      };
      const definition = { properties: copy('in', 'out') };
      for (const c of [
        adf(() => import('@/app/api/items/data-pipeline/[id]/route'), { definition, description: 'new' }, { ...inWs, ...put }),
        adf(() => import('@/app/api/items/data-pipeline/[id]/publish/route'), { definition }, inWs),
      ]) {
        h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['adf-pipeline:p1'];
        expect((await run(c)).status).toBe(200);
        expect(changes().some((s) => /^PUT .*\/pipelines\/p1$/.test(s))).toBe(true);
        expect(recorded('data-pipeline/etl')).toEqual(['adf-pipeline:p1', 'adf-dataset:meanwhile']);
      }
    });
    it('deleting an item deletes a factory pipeline or capture that the item created, and no other', async () => {
      const { teardownItemBackend } = await import('@/lib/azure/resource-teardown');
      const { adfRef } = await import('@/lib/api/adf-ownership');
      const { withFactoryOverride } = await import('@/lib/azure/adf-factory-context');
      const there = withFactoryOverride({ factoryName: 'adf-b', subscriptionId: 'sub-b', resourceGroup: 'rg-b' }, () => adfRef('pipeline', 'x1'));
      expect(there).not.toBe('adf-pipeline:x1');
      const at = { factoryName: 'adf-b', factorySubscriptionId: 'sub-b', factoryResourceGroup: 'rg-b' };
      const cases = [
        ['adf-pipeline/gone', { pipelineName: 'x1', ...at }, there, /\/rg-b\/.*\/factories\/adf-b\/pipelines\/x1$/],
        ['data-pipeline/gone', { backend: 'adf', pipelineName: 'x1', ...at }, there, /\/adf-b\/pipelines\/x1$/],
        ['mirrored-database/gone', { backend: 'adf-cdc', pipeline: 'x1' }, 'adf-cdc:x1', /\/adfcdcs\/x1$/],
      ] as const;
      for (const [key, secondaryIds, ref, target] of cases) {
        const remove = async () => {
          sent = [];
          await teardownItemBackend(doc(key) as any, 't', { recordedOnly: true, sharedCheck: async () => null });
          return changes().filter((s) => s.startsWith('DELETE'));
        };
        // Breaking input: an object that another item recorded in that factory.
        h.items[key] = { state: { provisioning: { secondaryIds } } };
        h.items['data-pipeline/ro'].state = { sharedObjectsCreated: [ref] };
        expect(await remove()).toEqual([]);
        h.items['data-pipeline/ro'].state = {};
        h.items[key] = { state: { provisioning: { secondaryIds }, sharedObjectsCreated: [ref, 'adf-dataset:keep'] } };
        expect(await remove()).toEqual([expect.stringMatching(target)]);
        expect(recorded(key)).toEqual(['adf-dataset:keep']);
        delete h.items[key];
      }
    });
    it('a data pipeline stays when the factory does not delete its pipeline', async () => {
      const remove: Call = { mod: () => import('@/app/api/items/data-pipeline/[id]/route'), verb: 'DELETE', ...inWs };
      h.items['data-pipeline/etl'].state.sharedObjectsCreated = ['adf-pipeline:p1', 'adf-trigger:t1'];
      const reply = h.reply!;
      const answers = (status: number) => { h.reply = (m, p, b) => (m === 'DELETE' ? Response.json({ error: { message: 'referenced by t1' } }, { status }) : reply(m, p, b)); };
      answers(400);
      const r = await run(remove);
      expect([r.status, (await r.json()).error]).toEqual([502, expect.stringMatching(/this item was kept.*delete the trigger.*referenced by t1/)]);
      expect(recorded('data-pipeline/etl')).toEqual(['adf-pipeline:p1', 'adf-trigger:t1']);
      // A pipeline that is gone already is no reason to keep the item.
      answers(404);
      await allowed(remove);
      expect(h.items['data-pipeline/etl']).toBeUndefined();
    });
    it('a data pipeline is deleted in the factory that it publishes to, and in the factory that a save writes', async () => {
      const topology = await import('@/lib/azure/topology');
      const target = vi.spyOn(topology, 'prepareItemCreate');
      const remove: Call = { mod: () => import('@/app/api/items/data-pipeline/[id]/route'), verb: 'DELETE', ...inWs };
      const deletes = () => changes().filter((s) => s.startsWith('DELETE'));
      const { factoryKey } = await import('@/lib/azure/adf-factory-context');
      const domain = { subscriptionId: 'sub-domain', resourceGroup: 'rg-domain' };
      const there = `adf-pipeline:${factoryKey(domain)}/p1`;
      const stored = (...refs: string[]) => { h.items['data-pipeline/etl'] = { state: { adfPipelineName: 'p1', sharedObjectsCreated: refs } }; };
      try {
        // Breaking input: a delete that keeps the item but not the reason.
        target.mockResolvedValue({ blocked: true, gate: true, reason: 'no Contributor', missingGrant: 'Contributor', fixScript: 'az' } as any);
        vi.spyOn(topology, 'isDeployTargetGate').mockReturnValueOnce(true);
        stored(there);
        const r = await run(remove);
        expect([r.status, (await r.json()).error, deletes()]).toEqual([409, expect.stringMatching(/this item was kept.*no Contributor/), []]);
        expect(h.items['data-pipeline/etl']).toBeDefined();
        // Breaking input: a look in one factory only.
        target.mockResolvedValue({ ...domain, location: 'x' } as any);
        stored(there, 'adf-pipeline:p1');
        await allowed(remove);
        expect(deletes()).toEqual([expect.stringMatching(/\/sub-domain\/resourceGroups\/rg-domain\/.*\/pipelines\/p1$/i), expect.not.stringContaining('sub-domain')]);
        // A pipeline of another item in the domain's factory stays.
        h.items['data-pipeline/ro'].state = { sharedObjectsCreated: [there] };
        stored('adf-pipeline:p1');
        await allowed(remove);
        expect(deletes()).toEqual([expect.not.stringContaining('sub-domain')]);
      } finally { vi.mocked(topology.isDeployTargetGate).mockRestore(); target.mockRestore(); }
    });
    it('the linked services that Loom makes for Snowflake have a name that nobody else can take', async () => {
      const { snowflakeLinkedServiceName } = await import('@/lib/azure/snowflake-adf');
      const n = snowflakeLinkedServiceName({ id: '1234abcd-ef', name: 'demo snowflake' });
      expect(n).toBe('LS_Loom_demo_snowflake_1234abcd');
      await refused(adf(LINKS, { name: n, properties: lakeLink }));
      await allowed(adf(LINKS, { name: 'demo_snowflake_1234abcd', properties: lakeLink }));
    });
    it('a data pipeline is deleted with a pipeline of its own only', async () => {
      const remove: Call = { mod: () => import('@/app/api/items/data-pipeline/[id]/route'), verb: 'DELETE', ...inWs };
      const deletes = () => changes().filter((s) => s.startsWith('DELETE'));
      await run(remove);
      expect(deletes()).toEqual([]);
      h.items['data-pipeline/etl'] = { state: { adfPipelineName: 'p1', sharedObjectsCreated: ['adf-pipeline:p1'] } };
      await run(remove);
      expect(deletes()).toEqual([expect.stringMatching(/\/pipelines\/p1$/)]);
    });
    it('a Copilot tool deletes an object of an item that the asker can edit', async () => {
      const { deleteOwnFactoryObject } = await import('@/lib/copilot/shared-service-tool-access');
      const ctx = { userOid: 'user', asker: { oid: 'user', tid: 't', groups: [] } } as any;
      const removed: string[] = [];
      const remove = (n: string, confirmed = true) => deleteOwnFactoryObject(ctx, 'dataset', n, confirmed, async () => { removed.push(n); return { deleted: true } as any; });
      expect(await remove('x1')).not.toMatchObject({ deleted: true });
      expect(removed).toEqual([]);
      h.items['data-pipeline/second'].state.sharedObjectsCreated = ['adf-dataset:x1'];
      expect(await remove('x1')).toMatchObject({ deleted: true });
      expect([removed, recorded('data-pipeline/second')]).toEqual([['x1'], []]);
    });
    it('an install and a first open take a name that is free or the item\'s', async () => {
      const { ownAdfBase } = await import('@/lib/api/adf-ownership');
      const { createItemAdfPipeline, underOwnName } = await import('@/lib/api/adf-definition-access');
      const { adfPipelineAutoBind } = await import('@/lib/azure/auto-bind-providers');
      const item = { id: 'second', workspaceId: 'ws' };
      let made: string[] = [];
      const take = async (n: string) => { made = []; return underOwnName(item, n, (own) => createItemAdfPipeline(item, own, async (m) => { made.push(m); })); };
      const own = await take('x1');
      expect([own, made]).toEqual([expect.stringMatching(/^x1.+/), [own]]);
      expect([await take('unused'), made]).toEqual(['unused', ['unused']]);
      expect(recorded('data-pipeline/second')).toEqual([`adf-pipeline:${own}`, 'adf-pipeline:unused']);
      const ctx = { itemId: 'second', itemType: 'data-pipeline', displayName: 'x1', workspaceId: 'ws', state: {} } as any;
      const coords = { factoryName: 'adf-a', subscriptionId: process.env.LOOM_SUBSCRIPTION_ID!, resourceGroup: 'rg-dlz' } as any;
      await expect(adfPipelineAutoBind.probe('x1', coords, ctx)).rejects.toThrow(/x1/);
      expect(await adfPipelineAutoBind.probe('free', coords, ctx)).toBe(false);
      docs['pipelines/x1'] = { activities: [] };
      expect(await adfPipelineAutoBind.isEmpty!('x1', coords, ctx)).toBe(false);
      const parts = (b: string) => ({ pipeline: `${b}_p`, parts: [['linkedservice', `${b}_l`]] as ['linkedservice', string][] });
      const base = (taken: string[]) => ownAdfBase(item, 'm', parts, async (_k, n) => taken.includes(n));
      expect(await base([])).toBe('m');
      expect(await base(['m_p'])).toMatch(/^m_.+/);
      expect(await base(['m_l'])).toMatch(/^m_.+/);
      h.items['data-pipeline/second'].state.sharedObjectsCreated = ['adf-pipeline:x1', 'adf-pipeline:m_p'];
      expect([await take('x1'), made]).toEqual(['x1', []]);
      expect(await adfPipelineAutoBind.probe('x1', coords, ctx)).toBe(true);
      expect(await adfPipelineAutoBind.isEmpty!('x1', coords, ctx)).toBe(true);
      expect(await base(['m_p', 'm_l'])).toBe('m');
      // Breaking input: a linked service that another item recorded.
      h.items['data-pipeline/ro'].state.sharedObjectsCreated = ['adf-linkedservice:m_l'];
      expect(await base(['m_p', 'm_l'])).toMatch(/^m_.+/);
    });
    it('the installers replace no pipeline of something else', async () => {
      const { adfPipelineProvisioner } = await import('@/lib/install/provisioners/adf-pipeline');
      const { mirroredDatabaseProvisioner } = await import('@/lib/install/provisioners/mirrored-database');
      docs['pipelines/x1_to_bronze'] = copy('in', 'out');
      const input = (kind: string, more: object) => ({ session: session('user'), target: { mirrorBackend: 'adf-cdc', adlsAccount: 'lake' }, cosmosItemId: 'second', workspaceId: 'ws', displayName: 'x1', appId: 'a', content: { kind, ...more } }) as any;
      const written = async (install: (i: any) => Promise<unknown>, i: any) => {
        h.items['data-pipeline/second'].state = { ...h.items['data-pipeline/second'].state, sqlBinding: { connected: [{ host: 'src.database.windows.net', database: 'd' }] } };
        sent = [];
        await install(i);
        return changes().filter((s) => /^PUT .*\/(pipelines|linkedservices)\//i.test(s)).map((s) => s.split('/').pop());
      };
      const plain = input('adf-pipeline', { activities: [{ name: 'w', type: 'Wait', config: { waitTimeInSeconds: 1 } }] });
      const mirror = input('mirrored-database', { source: { kind: 'azure-sql', server: 'src.database.windows.net', database: 'd', tables: ['dbo.orders'] } });
      expect(await written(adfPipelineProvisioner, plain)).toEqual(['x1-second', 'x1-second']);
      // The pipeline is made empty with the linked services, and gets its activities later.
      expect(await written(mirroredDatabaseProvisioner, mirror)).toEqual(['x1_second_src_sql', 'x1_second_sink_adls', 'x1_second_to_bronze', 'x1_second_to_bronze']);
      expect(recorded('data-pipeline/second')).toEqual(['adf-pipeline:x1-second', 'adf-linkedservice:x1_second_src_sql', 'adf-linkedservice:x1_second_sink_adls', 'adf-pipeline:x1_second_to_bronze']);
      h.items['data-pipeline/second'].state = { sharedObjectsCreated: ['adf-pipeline:x1', 'adf-pipeline:x1_to_bronze'] };
      expect(await written(adfPipelineProvisioner, plain)).toEqual(['x1']);
      expect(await written(mirroredDatabaseProvisioner, mirror)).toEqual(['x1_src_sql', 'x1_sink_adls', 'x1_to_bronze']);
    });
    it('a mirror takes its names in one turn, and fills only a pipeline that is still its own', async () => {
      const { mirroredDatabaseProvisioner } = await import('@/lib/install/provisioners/mirrored-database');
      keepsIn(docs);
      h.items['data-pipeline/second'].state = { sqlBinding: { connected: [{ host: 'src.database.windows.net', database: 'd' }] } };
      const reply = h.reply!;
      let before: string[] = [];
      h.reply = (m, p, b) => {
        if (m === 'PUT' && /\/datasets\//i.test(p) && !before.length) {
          // Breaking input: a sink or a pipeline that is made after the turn.
          before = [...recorded('data-pipeline/second')];
          h.items['data-pipeline/second'].state.sharedObjectsCreated = before.filter((r) => !r.startsWith('adf-pipeline:'));
          h.items['data-pipeline/ro'].state = { sharedObjectsCreated: ['adf-pipeline:late_to_bronze'] };
        }
        return reply(m, p, b);
      };
      const r = await mirroredDatabaseProvisioner({ session: session('user'), target: { mirrorBackend: 'adf-cdc', adlsAccount: 'lake' }, cosmosItemId: 'second', workspaceId: 'ws', displayName: 'late', appId: 'a',
        content: { kind: 'mirrored-database', source: { kind: 'azure-sql', server: 'src.database.windows.net', database: 'd', tables: ['dbo.orders'] } } } as any);
      expect(before).toEqual(['adf-linkedservice:late_src_sql', 'adf-linkedservice:late_sink_adls', 'adf-pipeline:late_to_bronze']);
      expect(r.status).not.toBe('created');
      expect((docs['pipelines/late_to_bronze'] as any).activities).toEqual([]);
      expect(recorded('data-pipeline/ro')).toEqual(['adf-pipeline:late_to_bronze']);
    });
    it('a request that lost its turn records nothing, and a failed one drops its own record only', async () => {
      const { createRecorded } = await import('@/lib/azure/created-objects');
      const item = doc('data-pipeline/etl') as any;
      const ref = 'adf-pipeline:turn';
      let puts = 0;
      // Breaking input: a record that is written before the turn is renewed.
      await expect(createRecorded(item, ref, async () => false, async () => { throw new Error('lost'); }, async () => { puts += 1; })).rejects.toThrow('lost');
      expect([puts, recorded('data-pipeline/etl').includes(ref)]).toEqual([0, false]);
      // Breaking input: a turn that is lost after the record, and a cleanup of every record.
      let asked = 0;
      await expect(createRecorded(item, ref, async () => false, async () => {
        asked += 1;
        if (asked < 2) return;
        expect(recorded('data-pipeline/etl')).toContain(ref);
        h.items['data-pipeline/second'].state.sharedObjectsCreated = [ref];
        throw new Error('lost');
      }, async () => { puts += 1; })).rejects.toThrow('lost');
      expect([puts, recorded('data-pipeline/etl').includes(ref), recorded('data-pipeline/second')]).toEqual([0, false, [ref]]);
      await createRecorded(item, ref, async () => false, async () => undefined, async () => { puts += 1; });
      expect([puts, recorded('data-pipeline/etl').includes(ref)]).toEqual([1, true]);
    });
    it('two installs of the same name at the same time make objects of their own', async () => {
      const { adfPipelineProvisioner } = await import('@/lib/install/provisioners/adf-pipeline');
      const { mirroredDatabaseProvisioner } = await import('@/lib/install/provisioners/mirrored-database');
      keepsIn(docs);
      slowChanges();
      const both = (install: (i: any) => Promise<unknown>, content: object) => Promise.all(['m1', 'm2'].map((i) => {
        h.items[`data-pipeline/${i}`] = { state: { sqlBinding: { connected: [{ host: 'src.database.windows.net', database: 'd' }] } } };
        return install({ session: session('user'), target: { mirrorBackend: 'adf-cdc', adlsAccount: 'lake' }, cosmosItemId: i, workspaceId: 'ws', displayName: 'Twin', appId: 'a', content });
      }));
      const made = () => ['m1', 'm2'].map((i) => recorded(`data-pipeline/${i}`));
      await both(adfPipelineProvisioner, { kind: 'adf-pipeline', activities: [{ name: 'w', type: 'Wait', config: { waitTimeInSeconds: 1 } }] });
      // Breaking input: an install that looks for a free name before the other one made its object.
      expect(made().flat().sort()).toEqual(['adf-pipeline:twin', expect.stringMatching(/^adf-pipeline:twin-m[12]$/)]);
      expect(made().map((m) => m.length)).toEqual([1, 1]);
      await both(mirroredDatabaseProvisioner, { kind: 'mirrored-database', source: { kind: 'azure-sql', server: 'src.database.windows.net', database: 'd', tables: ['dbo.orders'] } });
      expect(made().map((m) => m.length)).toEqual([3, 3]);
      expect(new Set(made().flat()).size).toBe(6);
    });
    it('each eventstream has its own linked services for the changes of a table', async () => {
      vi.stubEnv('LOOM_EVENTHUB_NAMESPACE', 'eh-a');
      const written = async (es: string) => {
        h.items[`eventstream/${es}`] = own(`hub:loom-cdc-${es}-orders`);
        await run({ mod: () => import('@/app/api/items/eventstream/[id]/source/route'), verb: 'POST', params: { id: es }, body: { kind: 'cdc-mirror', config: { cdcServerHost: 's', cdcDatabase: 'd', cdcTable: 'orders' }, cdcServerHost: 's', cdcDatabase: 'd', cdcTable: 'orders' } });
        return changes().filter((s) => /\/linkedservices\//i.test(s)).map((s) => s.split('/').pop());
      };
      as('user', true);
      expect(await written('es1')).toEqual(['loom-cdc-src-es1-orders', 'loom-cdc-sink-es1-orders']);
      expect(await written('es2')).toEqual(['loom-cdc-src-es2-orders', 'loom-cdc-sink-es2-orders']);
    });
  });
  it('a copy job writes to a dataset of a lakehouse that the caller can edit', async () => {
    const reply = h.reply!;
    // The factory keeps the two datasets that the job writes.
    h.reply = (m, p, b) => {
      const name = /\/datasets\/([^/]+)$/.exec(p)?.[1];
      if (m === 'PUT' && name) docs[`datasets/${name}`] = b.properties;
      return reply(m, p, b);
    };
    const job = (sink: string): Call => {
      h.items['copy-job/cj'] = { state: { source: { linkedService: 'lake', type: 'ParquetSource', sourceTable: 'bronze/lakehouses/view/a' }, sink: { linkedService: 'lake', type: 'ParquetSink', table: `bronze/lakehouses/${sink}/b` } } };
      return { mod: () => import('@/app/api/items/copy-job/[id]/run/route'), verb: 'POST', params: { id: 'cj' }, body: {} };
    };
    const runs = () => changes().filter((s) => /\/pipelines\//.test(s));
    for (const sink of ['other', 'view']) expect([(await run(job(sink))).status, runs()]).toEqual([403, []]);
    await allowed(job('edit'));
    expect(runs()).toHaveLength(2);
    // Another save of the dataset after this run wrote it. Breaking input: check the datasets only before the pipeline is written.
    const before = h.reply;
    h.reply = (m, p, b) => {
      if (m === 'PUT' && /\/pipelines\/loom-copy-cj$/.test(p)) docs['datasets/loom-copy-cj-snk'] = folder('lakehouses/other');
      return before(m, p, b);
    };
    expect([(await run(job('edit'))).status, runs()]).toEqual([403, [expect.stringMatching(/^PUT /)]]);
    h.reply = before;
    // A schedule that writes to the dataset keeps it, and the last one does not stand in for the new one.
    docs['pipelines/p1'] = copy('in', 'loom-copy-cj-snk');
    docs['triggers/t1'] = { ...docs['triggers/t1'], runtimeState: 'Started' };
    expect([(await run(job('other'))).status, runs()]).toEqual([403, []]);
  });
});

describe('Power Query scripts in the shared Data Factory', () => {
  const HEAD = 'section Section1;\nshared Q = ';
  it.each([
    'let a = #table({"x"}, {{1}}), b = Table.SelectRows(a, each [x] > 0) in b;', 'let #"Changed Type" = 1 in #"Changed Type";', 'let a = "Sql.Database(x)" in a; // Web.Contents',
    'let a = #date(2020, 1, 1) in Date.AddDays(a, 1);',
  ])('computes on its own values: %s', async (script) => {
    const { checkPowerQuery } = await import('@/lib/api/power-query-parts');
    expect(() => checkPowerQuery(HEAD + script)).not.toThrow();
  });
  it.each([
    'Sql.Database("s", "d");', 'Web.Contents("https://x.example");', '#"Web.Contents"("x");', '#shared[Web.Contents]("x");', '#sections;', 'Record.Field(# shared, "x");', 'Expression.Evaluate("x");',
    'AzureStorage.DataLake("x");', '"a" & /* " */ Web.Contents("x") /* " */;', '"a""b" & Web.Contents("x");', '#"Web#(002E)Contents"("x");', '"no end', '1 /* no end', 'Something.New(1);', '1; // x\n Web.Contents("x");',
  ])('needs the Scale role: %s', async (script) => {
    const { checkPowerQuery } = await import('@/lib/api/power-query-parts');
    expect(() => checkPowerQuery(HEAD + script)).toThrow(/Scale role|cannot check/);
  });
  it('a semantic model is loaded with such a script', async () => {
    h.items['semantic-model/sm'] = { state: {} };
    const load = (m: string): Call => ({ mod: () => import('@/app/api/items/semantic-model/[id]/ingest/route'), verb: 'POST', params: { id: 'sm' }, body: { mScript: Buffer.from(HEAD + m).toString('base64') } });
    expect((await refused(load('Web.Contents("https://x.example");'))).error).toContain('Web.Contents');
    expect((await run(load('#table({"x"}, {{1}});'))).status).not.toBe(403);
  });
});

describe('action groups of a health check', () => {
  const AG = () => import('@/app/api/items/health-check/[id]/action-group/route');
  const ID = `/subscriptions/${process.env.LOOM_SUBSCRIPTION_ID}/resourceGroups/rg-dlz/providers/microsoft.insights/actionGroups/`;
  const put = (name: string): Call => ({ mod: AG, verb: 'PUT', params: { id: 'hc' }, body: { name, emails: [{ name: 'a', address: 'a@example.com' }] } });
  const test = (name: string): Call => ({ mod: AG, verb: 'POST', params: { id: 'hc' }, body: { actionGroupId: ID + name } });
  const ref = (name: string) => `action-group:${process.env.LOOM_SUBSCRIPTION_ID}/rg-dlz/${name}`;
  beforeEach(() => {
    h.items['health-check/hc'] = own(ref('mine'));
    // The saved name is editable state: that is not a record.
    h.items['health-check/hc'].state.actionGroup = { name: 'theirs', id: `${ID}theirs` };
    const groups = new Set(['mine', 'theirs']);
    h.reply = (m, p) => {
      const name = /\/actionGroups\/([^/]+)$/i.exec(p)?.[1];
      if (!name) return undefined;
      return m === 'GET' && !groups.has(name) ? Response.json({}, { status: 404 }) : { id: ID + name, name, properties: {} };
    };
  });
  it('an existing group is changed and tested by an editor of the item that made it', async () => {
    await refused(put('theirs'), 409);
    await refused(test('theirs'));
    await allowed(put('Mine'));
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/actionGroups\/mine$/i)]);
    await allowed(test('mine'));
    expect(changes()).toEqual([expect.stringMatching(/\/createNotifications$/)]);
    await allowed(put('fresh'));
    expect(recorded('health-check/hc')).toContain(ref('fresh'));
  });
  it('or by the Scale role', async () => {
    as('user', true);
    await allowed(test('theirs'));
    await allowed(put('theirs'));
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/actionGroups\/theirs$/)]);
  });
});

describe('event hubs that an item did not make', () => {
  const es = { id: 'es', workspaceId: 'ws', state: {} };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.status ?? String(e));
  beforeEach(() => {
    h.items['eventstream/es'] = { state: {} };
    h.items['eventstream/other'] = own('hub:loom-mirrorcdf-es-0', 'hub:held');
    h.reply = (_m, p) => (/\/eventhubs\//.test(p) ? { name: p.split('/').pop(), properties: {} } : undefined);
  });
  it('keeping an existing hub as it is needs it to have no other owner', async () => {
    const { ensureItemHub } = await import('@/lib/azure/created-objects');
    const { readEventHubsConfig } = await import('@/lib/azure/eventhubs-client');
    const keep = (name: string) => code(ensureItemHub(es, readEventHubsConfig(), { name, partitionCount: 1, messageRetentionInDays: 1 }, 'keep'));
    expect([await keep('held'), await keep('free')]).toEqual([409, 'ok']);
    // Used as it is: not recorded.
    expect(recorded('eventstream/es')).toEqual([]);
  });
  it('the change feed of a mirror goes to the hub of its own eventstream', async () => {
    const { provisionMirrorCdf } = await import('@/lib/azure/mirror-cdf-producer');
    const provision = () => { sent = []; return code(provisionMirrorCdf({ item: es, nodeIdx: 0, mirrorId: 'm', mirrorWorkspaceId: 'ws', tables: ['t'] })); };
    expect(await provision()).toBe(409);
    expect([changes(), h.uploads]).toEqual([[], []]);
    h.items['eventstream/es'].state = { sharedObjectsCreated: ['hub:loom-mirrorcdf-es-0'] };
    h.items['eventstream/other'].state = {};
    // Past the hub: the script of the reader is written to the lake.
    await provision();
    expect(h.uploads).toHaveLength(1);
  });
  it('staged changes of a mirror are sent to that hub only', async () => {
    const { drainMirrorCdf } = await import('@/lib/azure/mirror-cdf-producer');
    const drain = () => { sent = []; return drainMirrorCdf({ item: es, nodeIdx: 0, mirrorId: 'm', mirrorWorkspaceId: 'ws' }); };
    h.staged = ['a.json'];
    expect(await code(drain())).toBe(409);
    expect(changes()).toEqual([]);
    h.items['eventstream/es'].state = { sharedObjectsCreated: ['hub:loom-mirrorcdf-es-0'] };
    h.items['eventstream/other'].state = {};
    expect(await drain()).toMatchObject({ ok: true, produced: 1 });
    expect(changes()).toEqual([expect.stringMatching(/loom-mirrorcdf-es-0\/messages$/)]);
  });
});

describe('KQL databases', () => {
  beforeEach(() => {
    h.items['kql-database/kq'] = { state: { databaseName: 'sales', provisioning: { status: 'created', secondaryIds: { databaseName: 'sales', database: 'sales' } } } };
    h.reply = (_m, p) => (/\/v1\/rest\//.test(p) ? { Tables: [{ TableName: 'Table_0', Columns: [{ ColumnName: 'a' }], Rows: [[1]] }] } : undefined);
  });
  const kusto = () => sent.filter((s) => s.includes('/v1/rest/'));
  it('an alert rule reads a database of an item the caller can open', async () => {
    const { triggerMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    const trigger = (adxDatabase?: string) => { sent = []; return triggerMonitorActivatorRule({ sourceKind: 'adx', query: 'T', adxDatabase }, { workspaceId: 'ws', state: {} }); };
    for (const database of ['payroll', undefined]) {
      await expect(trigger(database)).rejects.toMatchObject({ status: 403 });
      expect(kusto()).toEqual([]);
    }
    expect((await trigger('sales')).fired).toBe(true);
    as('other');
    await expect(trigger('sales')).rejects.toMatchObject({ status: 403 });
    as('admin');
    expect((await trigger()).fired).toBe(true);
  });
  it('the event preview reads the sink of an eventstream when the caller can open its database', async () => {
    const preview = (database: string): Call => {
      h.items['eventstream/es'] = { state: { sharedObjectsCreated: ['hub:orders'], sources: [{ provisionedEndpoint: { entityPath: 'orders' } }], sinks: [{ kind: 'kusto', table: 'T', database }] } };
      return { mod: () => import('@/app/api/items/eventstream/[id]/events/route'), verb: 'GET', params: { id: 'es' } };
    };
    expect((await run(preview('payroll'))).status).not.toBe(200);
    expect(kusto()).toEqual([]);
    expect((await allowed(preview('sales'))).events).toHaveLength(1);
    expect(kusto()).toHaveLength(1);
  });
  it('a schedule started by someone else runs with the access of its owner', async () => {
    const { triggerRun } = await import('@/lib/scheduler/run-adapters');
    const start = (createdBy: string, runner: string, command = 'T | take 1') => {
      sent = [];
      return triggerRun({ id: 's', tenantId: 't', createdBy, jobKind: 'adx-command', itemRef: { id: 'kq', type: 'kql-database', workspaceId: 'ws' }, jobConfig: { database: 'sales', command } } as any, session(runner));
    };
    expect((await start('user', 'user')).status).toBe('succeeded');
    expect((await start('user', 'admin')).status).toBe('succeeded');
    // Breaking input: check only the person who starts it.
    expect((await start('other', 'user')).status).toBe('failed');
    expect(kusto()).toEqual([]);
    // Breaking input: check the storage in the text as the person who starts it.
    const file = 'externaldata(a:string)["https://lake.dfs.core.windows.net/bronze/lakehouses/ws/nobody/a.csv"]';
    expect((await start('admin', 'admin', file)).status).toBe('succeeded');
    expect((await start('user', 'admin', file)).status).toBe('failed');
    expect(kusto()).toEqual([]);
  });
});

describe('a Stream Analytics job', () => {
  it('uses what the item that owns the job may use, not the item the request names', async () => {
    const connected = { adxBinding: { connected: [{ host: 'listed.eastus2.kusto.windows.net', database: 'far' }] } };
    const put: Call = {
      mod: () => import('@/app/api/items/stream-analytics-job/[name]/outputs/route'), verb: 'PUT', params: { name: 'mine' }, item: 'stream-analytics-job/named',
      body: { name: 'x', serialization: 'Json', datasourceType: 'Microsoft.Kusto/clusters/databases', kustoClusterUrl: 'https://listed.eastus2.kusto.windows.net', kustoDatabase: 'far', kustoTable: 'T' },
    };
    h.items['stream-analytics-job/named'] = { state: connected };
    h.items['stream-analytics-job/owner'] = own('asa:mine');
    await refused(put);
    h.items['stream-analytics-job/named'] = { state: {} };
    h.items['stream-analytics-job/owner'].state = { ...connected, sharedObjectsCreated: ['asa:mine'] };
    await allowed(put);
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/streamingjobs\/mine\/outputs\/x$/)]);
  });
  it('gets the destinations of an eventstream when the item that owns the job may use them', async () => {
    const sync: Call = { mod: () => import('@/app/api/items/eventstream/[id]/asa-sync/route'), verb: 'POST', params: { id: 'es' }, body: { asaJobName: 'mine' } };
    const sinks = [{ name: 'out', kind: 'kusto', table: 'T', kustoClusterUrl: 'https://listed.eastus2.kusto.windows.net', database: 'far' }];
    const connected = { adxBinding: { connected: [{ host: 'listed.eastus2.kusto.windows.net', database: 'far' }] } };
    // Breaking input: check the database for the eventstream.
    h.items['eventstream/es'] = { state: { sinks, ...connected } };
    h.items['stream-analytics-job/owner'] = own('asa:mine');
    await refused(sync);
    h.items['eventstream/es'].state = { sinks };
    h.items['stream-analytics-job/owner'].state = { ...connected, sharedObjectsCreated: ['asa:mine'] };
    await allowed(sync);
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/streamingjobs\/mine\/outputs\/out$/)]);
  });
});

describe('the Data Factory that a pipeline item is bound to by itself', () => {
  it('is one in the resource groups of the deployment', async () => {
    for (const k of ['LOOM_ADF_NAME', 'LOOM_ADF_FACTORY']) vi.stubEnv(k, '');
    vi.stubEnv('LOOM_DLZ_RG', 'rg-dlz');
    const { adfPipelineAutoBind } = await import('@/lib/azure/auto-bind-providers');
    const found = { name: 'adf-x', subscriptionId: process.env.LOOM_SUBSCRIPTION_ID, resourceGroup: 'rg-dlz' };
    h.reply = (_m, p) => (/ResourceGraph/.test(p) ? { data: [found] } : undefined);
    sent = []; bodies = [];
    const preflight = () => adfPipelineAutoBind.preflight({ itemId: 'i', itemType: 'data-pipeline', displayName: 'P', workspaceId: 'ws', state: {} } as any);
    // Without a resource group there is nowhere to look.
    for (const k of ['LOOM_ADMIN_RG', 'LOOM_DLZ_RG', 'LOOM_KUSTO_RG', 'LOOM_APIM_RG', 'LOOM_FOUNDRY_RG']) vi.stubEnv(k, '');
    expect(await preflight()).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
    vi.stubEnv('LOOM_DLZ_RG', 'rg-dlz');
    expect(await preflight()).toMatchObject({ ok: true, coords: { factoryName: 'adf-x' } });
    // Breaking input: a query without the filter.
    expect(bodies[0].query).toContain(`| where (subscriptionId =~ '${found.subscriptionId}' and resourceGroup =~ 'rg-dlz')`);
  });
});

describe('query text on the Log Analytics workspace of the deployment', () => {
  const rows = { tables: [{ name: 'PrimaryResult', columns: [{ name: 'c', type: 'string' }], rows: [['secret'], ['other']] }] };
  const queries = () => bodies.filter((b) => b?.query && !b?.properties).map((b) => String(b.query));
  const live = (query: string) => ({ value: [{ name: 'live-rule', id: '/x/live-rule', properties: { enabled: true, criteria: { allOf: [{ query, operator: 'GreaterThan', threshold: 0 }] } } }] });
  beforeEach(() => {
    vi.stubEnv('LOOM_LOG_ANALYTICS_WORKSPACE_ID', '00000000-0000-0000-0000-0000000000aa');
    h.reply = (m, p) => (/\/query$/.test(p) ? rows : /\/scheduledQueryRules$/i.test(p) ? live('Loom_CL | take 1') : undefined);
  });
  const as2 = async (c: Call, more: object) => { as('user', true); const b = await allowed(c); expect(b).toMatchObject(more); as('user'); };

  it('the Monitor page runs a prepared query for anyone signed in, and own text for the Scale role', async () => {
    const LOGS = () => import('@/app/api/monitor/logs/route');
    const { KQL_LIBRARY } = await import('@/lib/azure/kql-library');
    const own = { mod: LOGS, verb: 'POST', body: { query: 'SigninLogs | take 5' } };
    await refused(own);
    await as2(own, { data: { rowCount: 2 } });
    expect(queries()).toEqual(['SigninLogs | take 5']);
    // Breaking input: run the text that comes with the name of a prepared query.
    await allowed({ mod: LOGS, verb: 'POST', body: { preset: KQL_LIBRARY[0].id, query: 'SigninLogs' } });
    expect(queries()).toEqual([KQL_LIBRARY[0].query]);
  });
  it('a rule runs the text Loom wrote or the text of its live Azure rule, and shows its rows to the Scale role', async () => {
    const { triggerMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    const user = { session: session('user') };
    const rule = (query: string, azureRuleName = 'live-rule') => ({ query, azureRuleName, sourceKind: 'log-analytics' }) as any;
    await expect(triggerMonitorActivatorRule(rule('SigninLogs'), user)).rejects.toThrow('Scale role');
    // Breaking input: the text of one rule under the name of another.
    await expect(triggerMonitorActivatorRule(rule('Loom_CL | take 1', 'another'), user)).rejects.toThrow('Scale role');
    expect(queries()).toEqual([]);
    for (const [r, who] of [[rule('Loom_CL | take 1'), user], [rule('Built | take 1'), { ...user, builtQuery: true }]] as const) {
      expect(await triggerMonitorActivatorRule(r, who)).toMatchObject({ fired: true, count: 2, rows: [], columns: [], rowsHidden: true });
    }
    expect(queries()).toEqual(['Loom_CL | take 1', 'Built | take 1']);
    h.dlz = true;
    const seen = await triggerMonitorActivatorRule(rule('SigninLogs'), user);
    expect([seen.rows, seen.rowsHidden]).toEqual([[['secret'], ['other']], undefined]);
  });
  it('a health check runs on the logs for the Scale role', async () => {
    const preview = (body: object): Call => ({ mod: () => import('@/app/api/items/health-check/[id]/rule/preview/route'), verb: 'POST', params: { id: 'new' }, body });
    const custom = { checkType: 'custom', customKql: 'SigninLogs' };
    const no = await allowed(preview(custom));
    expect([no.run, no.runGate.remediation, queries()]).toEqual([undefined, expect.stringContaining('Scale role'), []]);
    // Breaking input: a prepared check on a table and with a limit of the caller's choice.
    const built = { checkType: 'freshness', table: 'Loom_CL' };
    const shown = await allowed(preview(built));
    expect([shown.run, shown.query ?? shown.kql, queries()]).toEqual([undefined, expect.stringContaining('Loom_CL'), []]);
    await as2(preview(built), { run: { count: 2 } });
    await as2(preview(custom), { run: { rows: [['secret'], ['other']] } });
  });
  it.each([
    ['a query', { query: 'SigninLogs | where x' }],
    ['a table that is a query', { sourceTable: 'T | union SigninLogs', condition: { property: 'v', operator: '>', value: 1 } }],
    ['a column that is a query', { sourceTable: 'T', condition: { property: 'v) | union (SigninLogs', operator: '>', value: 1 } }],
  ])('saving a rule with %s needs the Scale role', async (_n, input) => {
    const { createMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    sent = [];
    const save = () => createMonitorActivatorRule('act', { name: 'r', sourceKind: 'log-analytics', ...input } as any, { session: session('user') });
    await expect(save()).rejects.toThrow('Scale role');
    expect(changes()).toEqual([]);
    h.dlz = true;
    await save();
    expect(changes().filter((s) => /scheduledQueryRules/i.test(s))).toHaveLength(1);
  });
  it('a rule with a table and a condition can be saved by an editor', async () => {
    const { createMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    sent = [];
    await createMonitorActivatorRule('act', { name: 'r', sourceKind: 'log-analytics', sourceTable: 'Loom_CL', condition: { property: 'v', operator: '>', value: 1 } } as any, { session: session('user') });
    expect(changes().filter((s) => /scheduledQueryRules/i.test(s))).toHaveLength(1);
  });
  it('an alert on an eventstream looks for its own source; any other needs the Scale role', async () => {
    const alert = (source: object | null, more: object = {}): Call => {
      h.items['activator/act'] = { state: {} };
      h.items['eventstream/es'] = { state: { activatorId: 'act', sources: source ? [source] : [] } };
      return { mod: () => import('@/app/api/items/eventstream/[id]/activator/route'), verb: 'POST', params: { id: 'es' }, body: { property: 'v', operator: '>', threshold: 1, ...more } };
    };
    const source = { kind: 'eventhub', name: 'orders\u2028| union SigninLogs' };
    const rules = () => bodies.filter((b) => b?.properties?.criteria).map((b) => String(b.properties.criteria.allOf[0].query));
    for (const c of [alert(source, { sourceTable: 'SigninLogs' }), alert(null)]) {
      await run(c);
      expect(rules()).toEqual([]);
      as('user', true);
      await run(c);
      expect(rules()).toHaveLength(1);
      as('user');
    }
    await run(alert(source));
    expect(rules()).toHaveLength(1);
    // Breaking input: the name in a comment, where a line break ends it.
    expect(rules()[0].split('\n').filter((l) => l.startsWith('//'))).toEqual(['// Loom Eventstream alert']);
  });
  it('an alert on a source name that a closed eventstream uses needs the Scale role', async () => {
    const alert = (name = 'orders'): Call => {
      h.items['activator/act'] = { state: {} };
      h.items['eventstream/es'] = { state: { activatorId: 'act', sources: [{ kind: 'eventhub', name }] } };
      return { mod: () => import('@/app/api/items/eventstream/[id]/activator/route'), verb: 'POST', params: { id: 'es' }, body: { property: 'v', operator: '>', threshold: 1 } };
    };
    const rules = () => bodies.filter((b) => b?.properties?.criteria).length;
    const access = await import('@/lib/auth/item-access');
    const open = access.resolveItemAccessByOid;
    const closed = vi.spyOn(access, 'resolveItemAccessByOid').mockImplementation(async (s: any, id: string, type: any) => (id === 'other' ? null : open(s, id, type)));
    try {
      // The name in use, and the name of an alert whose source was renamed since.
      for (const state of [{ sources: [{ kind: 'eventhub', name: 'orders' }] }, { sharedObjectsCreated: ['stream-source:orders'] }]) {
        h.items['eventstream/other'] = { state };
        expect((await refused(alert())).error).toContain('Rename the source of this eventstream, save, then add the alert');
        as('user', true);
        await run(alert());
        expect(rules()).toBe(1);
        as('user');
      }
      h.items['eventstream/other'] = { state: { sources: [{ kind: 'eventhub', name: 'orders' }], sharedObjectsCreated: ['stream-source:orders'] } };
      await run(alert('Orders'));
      expect([rules(), recorded('eventstream/es')]).toEqual([1, ['stream-source:Orders']]);
    } finally { closed.mockRestore(); }
    // An eventstream that the caller can open may share the name.
    h.items['eventstream/other'] = { canWrite: false, state: { sources: [{ kind: 'eventhub', name: 'orders' }] } };
    await run(alert());
    expect(rules()).toBe(1);
  });
  it('the first alert of an eventstream creates its activator only when the alert may be saved', async () => {
    const alert = (sources: object[], more: object = {}): Call => {
      h.items['eventstream/es'] = { state: { sources } };
      return { mod: () => import('@/app/api/items/eventstream/[id]/activator/route'), verb: 'POST', params: { id: 'es' }, body: { property: 'v', operator: '>', threshold: 1, ...more } };
    };
    const made = createdItems();
    const source = { kind: 'eventhub', name: 'orders' };
    expect((await refused(alert([]), 422)).error).toMatch(/add a source first/i);
    await refused(alert([source], { sourceTable: 'SigninLogs' }));
    expect([made(), h.items['eventstream/es'].state.activatorId]).toEqual([0, undefined]);
    for (const [sources, more, scale] of [[[source], {}, false], [[], {}, true], [[source], { sourceTable: 'SigninLogs' }, true]] as [object[], object, boolean][]) {
      as('user', scale);
      const before = made();
      await run(alert(sources, more));
      expect(newItems.slice(-1)[0].itemType).toBe('activator');
      expect([made() - before, h.items['eventstream/es'].state.activatorId]).toEqual([1, expect.any(String)]);
    }
  });
  it('a rule notifies an action group of an item the caller can edit', async () => {
    const { createMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    const group = (name: string) => `/subscriptions/${process.env.LOOM_SUBSCRIPTION_ID}/resourceGroups/rg-dlz/providers/Microsoft.Insights/actionGroups/${name}`;
    const { actionGroupKey } = await import('@/lib/azure/monitor-client');
    h.items['health-check/hc'] = own(`action-group:${actionGroupKey(group('mine')).toLowerCase()}`);
    const save = (name: string) => createMonitorActivatorRule('act', { name: 'r', sourceKind: 'log-analytics', sourceTable: 'Loom_CL', existingActionGroupId: group(name) } as any, { session: session('user') });
    sent = [];
    await expect(save('theirs')).rejects.toThrow('action group');
    expect(changes()).toEqual([]);
    await save('mine');
    h.dlz = true;
    await save('theirs');
  });
});

describe('an Azure Monitor alert from a template', () => {
  const create = (body: object, id = 'wh', type = 'warehouse'): Call => ({ mod: () => import('@/app/api/items/[type]/[id]/alerts/route'), verb: 'POST', params: { type, id }, body: { name: 'fresh', ...body } });
  const list: Call = { mod: () => import('@/app/api/items/[type]/[id]/alerts/route'), verb: 'GET', params: { type: 'warehouse', id: 'wh' } };
  const saved = () => bodies.find((b) => b?.properties?.criteria)?.properties.criteria.allOf[0];
  beforeEach(() => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    h.items['warehouse/wh'] = { state: {} };
    h.reply = (m, p) => (m === 'GET' && /scheduledQueryRules\/fresh$/i.test(p) ? Response.json({}, { status: 404 }) : /\/sqlPools\/pool1$/i.test(p) ? { id: p } : undefined);
  });
  it('an editor picks one, and Loom writes a query of the pool behind the item', async () => {
    const { templates } = await allowed(list);
    expect(templates.length).toBeGreaterThan(3);
    for (const t of templates) {
      h.items['warehouse/wh'].state = {};
      await allowed(create({ template: t.id, value: t.value.default }));
      const c = saved();
      // Breaking inputs: a query of the whole workspace; the text of the request.
      expect(c.query).toMatch(/_ResourceId =~ '\/subscriptions\/[^']+\/workspaces\/syn-a\/sqlpools\/pool1'/i);
      expect([c.operator, c.threshold, recorded('warehouse/wh')]).toEqual(['GreaterThan', 0, ['alert:fresh']]);
    }
    await allowed(create({ template: templates[0].id, value: 7, sql: 'SigninLogs' }));
    expect(saved().query).toMatch(/Value > 7$/);
    expect(saved().query).not.toContain('SigninLogs');
  });
  it('takes a number in its range only, and own text needs the Scale role', async () => {
    for (const value of ['1 | union SigninLogs', -1, 1e9, null, [5]]) await refused(create({ template: 'failed-queries', value }), 400);
    await refused(create({ template: 'nope', value: 1 }), 400);
    const { templateQuery } = await import('@/lib/api/alert-templates');
    expect(await templateQuery('lakehouse', 'failed-queries', 1)).toEqual({ error: expect.any(String) });
    await refused(create({ sql: 'SigninLogs', op: 'GREATER_THAN', threshold: 1 }));
    as('viewer');
    await refused(create({ template: 'failed-queries', value: 1 }), 404);
  });
});

describe('Databricks tables behind the tabs of an item', () => {
  const T = (route: 'visual-query' | 'ai-function' | 'statistics' | 'optimize', body: object): Call => ({
    mod: () => (route === 'visual-query' ? import('@/app/api/items/[type]/[id]/visual-query/route') : route === 'ai-function' ? import('@/app/api/items/[type]/[id]/ai-function/route')
      : route === 'statistics' ? import('@/app/api/items/[type]/[id]/statistics/route') : import('@/app/api/items/[type]/[id]/optimize/route')),
    verb: 'POST', params: { type: 'databricks-sql-warehouse', id: 'sw' }, body: { warehouseId: 'w1', catalog: 'main', schema: 's', ...body },
  });
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement as string);
  beforeEach(() => {
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'shared');
    h.items['databricks-sql-warehouse/sw'] = own('dbx-table:main.s.mine');
    h.items['databricks-notebook/ro'] = { canWrite: false, ...own('dbx-table:main.s.ro') };
    h.reply = (m, p) => {
      const id = /\/sql\/warehouses\/([^/]+)$/.exec(p)?.[1];
      if (id) return { id, name: id, state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: id === 'w1' ? 'sw' : 'nobody' }] } };
      if (m === 'POST' && p.endsWith('/sql/statements')) return { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'c', type_text: 'string' }] } }, result: { data_array: [['1']] } };
      return undefined;
    };
  });
  const source = (table: string) => ({ graph: { nodes: [{ id: 'a', kind: 'source', inputs: [], schema: 's', table }], outputId: 'a' } });
  const reads: [string, (t: string) => Call][] = [
    ['a visual query', (t) => T('visual-query', source(t))],
    ['its column list', (t) => T('visual-query', { describe: { schema: 's', table: t } })],
    ['an AI function', (t) => T('ai-function', { fn: 'summarize', column: 'c', table: t })],
    ['the schema tree', (t) => ({ mod: () => import('@/app/api/items/databricks-sql-warehouse/[id]/schema/route'), verb: 'GET', params: { id: 'sw' }, query: `warehouseId=w1&catalog=main&schema=s&table=${t}` })],
  ];
  it.each(reads)('%s reads a table of an item the caller can open', async (_n, call) => {
    await refused(call('theirs'));
    expect(statements()).toEqual([]);
    for (const t of ['mine', 'ro']) {
      await allowed(call(t));
      expect(statements().join()).toContain(t);
    }
    as('admin');
    await allowed(call('theirs'));
  });
  const writes: [string, (t: string) => Call][] = [
    ['statistics', (table) => T('statistics', { action: 'analyze', table })],
    ['optimize', (tableName) => T('optimize', { tableName })],
  ];
  it.each(writes)('%s needs edit access to the item of the table', async (_n, call) => {
    for (const t of ['theirs', 'ro']) { await refused(call(t)); expect(statements()).toEqual([]); }
    await refused({ ...call('mine'), body: { ...(call('mine').body as object), warehouseId: 'w2' } }, 404);
    await allowed(call('mine'));
    expect(statements()[0]).toContain('mine');
  });
  it('the file count of an optimize reads a lakehouse folder the caller can open', async () => {
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/x' } };
    const count = (storagePrefix: string) => T('optimize', { tableName: 'mine', container: 'bronze', storagePrefix });
    await refused(count('lakehouses/other/Tables/t'));
    await allowed(count('lakehouses/x/Tables/t'));
  });
  it('the model view shows and links tables of items the caller can open', async () => {
    const MODEL = () => import('@/app/api/items/databricks-sql-warehouse/[id]/model/route');
    const at = 'warehouseId=w1&catalog=main&schema=s';
    const link = (fromTable: string, toTable: string): Call => ({
      mod: MODEL, verb: 'POST', params: { id: 'sw' }, query: at,
      body: { relationship: { fromTable, fromColumn: 'a', toTable, toColumn: 'b' } },
    });
    await refused(link('main.s.theirs', 'main.s.mine'));
    await refused(link('main.s.ro', 'main.s.mine'));
    await refused(link('main.s.mine', 'main.s.theirs'));
    const made = await allowed(link('main.s.mine', 'main.s.ro'));
    expect(statements()).toEqual([expect.stringContaining('ADD CONSTRAINT')]);
    const reply = h.reply!;
    h.reply = (m, p, b) => (/SHOW TABLES|information_schema/i.test(b?.statement ?? '')
      ? { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }] } }, result: { data_array: [['s', 'mine', 'mine', 'int'], ['s', 'theirs', 'theirs', 'int']] } }
      : reply(m, p, b));
    const seen = JSON.stringify((await allowed({ mod: MODEL, verb: 'GET', params: { id: 'sw' }, query: at })).tables);
    // Breaking input: no filter on the tables of the schema.
    expect([seen.includes('mine'), seen.includes('theirs')]).toEqual([true, false]);
    // Removing a link keeps the constraint when the table is not the caller's any more.
    h.items['databricks-sql-warehouse/sw'].state.sharedObjectsCreated = [];
    const gone = await allowed({ mod: MODEL, verb: 'DELETE', params: { id: 'sw' }, query: `${at}&relId=${encodeURIComponent(made.relationship.id)}` });
    expect([gone.constraintKept, gone.model.relationships, statements()]).toEqual([true, [], []]);
  });
  it('an AI enrichment reads a table the caller can open and writes a table of its own', async () => {
    h.items['ai-enrichment/ae'] = { state: {} };
    const run = (table: string, destTable: string, more: object = {}): Call => ({
      mod: () => import('@/app/api/items/ai-enrichment/[id]/run/route'), verb: 'POST', params: { id: 'ae' },
      body: { op: 'sentiment', sourceColumn: 'c', outputColumn: 'o', warehouseId: 'w1', catalog: 'main', schema: 's', table, destTable, ...more },
    });
    await refused(run('theirs', 'fresh'));
    await refused(run('mine', 'fresh', { warehouseId: 'w2' }), 404);
    const preview = (table: string): Call => ({ ...run(table, ''), mod: () => import('@/app/api/items/ai-enrichment/[id]/preview/route') });
    await refused(preview('theirs'));
    await allowed(run('mine', 'fresh'));
    // Breaking input: a statement that also replaces a table that exists.
    expect(statements()[0]).toMatch(/^CREATE TABLE `main`/);
    expect(recorded('ai-enrichment/ae')).toContain('dbx-table:main.s.fresh');
  });
  it('replacing a table of someone else suggests a plain CREATE', async () => {
    const b = await refused({ mod: () => import('@/app/api/items/databricks-sql-warehouse/[id]/query/route'), verb: 'POST', params: { id: 'sw' }, body: { warehouseId: 'w1', sql: 'CREATE OR REPLACE TABLE main.s.new AS SELECT 1' } });
    expect(b.remediation).toContain('write CREATE without OR REPLACE');
  });
});

describe('SQL on the shared dedicated pool', () => {
  const POOL = 'syn-a.sql.azuresynapse.net';
  const ref = (table: string) => `pool-table:[pool1].[dbo].[${table}]`;
  const W = (path: () => Promise<any>, verb: string, rest: Partial<Call> = {}, id = 'wh'): Call => ({ mod: path, verb, params: { type: 'warehouse', id }, ...rest });
  const from = { id: 'wh', type: 'warehouse', name: 'wh' };
  const ran = () => tds.ran.map((r) => r.sql).join('\n');
  beforeEach(() => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    h.items['warehouse/wh'] = own(ref('mine'));
    h.items['warehouse/ro'] = { canWrite: false, ...own(ref('ro')) };
    h.items['synapse-dedicated-sql-pool/dp'] = { state: {} };
    h.items['ontology/on'] = { state: { entityBindings: [{ sourceKind: 'warehouse', sourceItemId: 'wh', entityTypes: ['mine', 'ro', 'theirs'], keyColumns: { mine: 'k', ro: 'k', theirs: 'k' } }] } };
    h.items['workshop-app/app'] = { state: { boundOntologyId: 'on' } };
  });

  // What breaks a refused row: running the text without the role. What breaks an allowed row: no way in for the role.
  const text: [string, Call][] = [
    ['query of a warehouse', W(() => import('@/app/api/items/warehouse/[id]/query/route'), 'POST', { body: { sql: 'SELECT 1' } })],
    ['query of a pool item', W(() => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/query/route'), 'POST', { body: { sql: 'SELECT 1' } }, 'dp')],
    ['script of a warehouse object', W(() => import('@/app/api/items/warehouse/[id]/script-out/route'), 'GET', { query: 'schema=dbo&name=v&type=view&mode=create' })],
    ['script of a pool object', W(() => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/script-out/route'), 'GET', { query: 'schema=dbo&name=v&type=view&mode=create' }, 'dp')],
    ['statements that others ran', W(() => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/query-history/route'), 'GET', {}, 'dp')],
    ['warehouse history', W(() => import('@/app/api/warehouse/history/route'), 'GET')],
    ['measure in the model view', W(() => import('@/app/api/items/warehouse/[id]/model/route'), 'POST', { query: 'kind=measure', body: { measure: { name: 'fn', schema: 'dbo', expression: 'SELECT 1 AS a' } } })],
    ['security state', W(() => import('@/app/api/items/[type]/[id]/sql-security/route'), 'GET')],
    ['read as another principal', W(() => import('@/app/api/items/[type]/[id]/sql-security/route'), 'POST', { body: { action: 'verify', verify: { principal: 'p', schema: 'dbo', table: 'mine' } } })],
    ['model over a query', W(() => import('@/app/api/items/semantic-model/scaffold/route'), 'POST', { body: { sourceMode: 'query', query: 'SELECT 1 AS a', dryRun: true } })],
    ['report over a query', W(() => import('@/app/api/thread/build-loom-report/route'), 'POST', { body: { from, values: { query: 'SELECT 1 AS a' } } })],
    ['Power BI model over a query', W(() => import('@/app/api/thread/build-powerbi-model/route'), 'POST', { body: { from, values: { workspaceId: 'w', modelName: 'm', sourceMode: 'query', query: 'SELECT 1 AS a' } } })],
    ['dataflow profile of a query', W(() => import('@/app/api/items/dataflow/profile/route'), 'POST', { body: { mScript: `section S;\nshared Q = let Source = Sql.Database("${POOL}", "pool1", [Query="SELECT 1 AS a"]) in Source;` } })],
  ];
  it.each(text)('%s: needs the Scale role', async (_n, call) => {
    const b = await refused(call);
    expect([tds.ran, b.reason]).toEqual([[], 'Running SQL on the shared pool needs the Scale role.']);
    as('user', true);
    expect((await run(call)).status).not.toBe(403);
    expect(tds.ran.map((r) => r.server)).toContain(POOL);
  });

  const mscript = (t: string) => `section S;\nshared Q = let Source = Sql.Database("${POOL}", "pool1"), T = Source{[Schema="dbo",Item="${t}"]}[Data] in T;`;
  const reads: [string, (t: string) => Call][] = [
    ['statistics', (t) => W(() => import('@/app/api/items/[type]/[id]/statistics/route'), 'GET', { query: `table=${t}` })],
    ['columns in the visual query', (t) => W(() => import('@/app/api/items/[type]/[id]/visual-query/route'), 'POST', { body: { describe: { schema: 'dbo', table: t } } })],
    ['columns for an ontology', (t) => W(() => import('@/app/api/items/ontology/[id]/datasource/route'), 'GET', { query: `sourceKind=warehouse&table=dbo.${t}` }, 'on')],
    ['model over a table', (t) => W(() => import('@/app/api/items/semantic-model/scaffold/route'), 'POST', { body: { table: `dbo.${t}`, dryRun: true } })],
    ['report over a table', (t) => W(() => import('@/app/api/thread/build-loom-report/route'), 'POST', { body: { from, values: { table: `1|dbo|${t}` } } })],
    ['Power BI model over a table', (t) => W(() => import('@/app/api/thread/build-powerbi-model/route'), 'POST', { body: { from, values: { workspaceId: 'w', modelName: 'm', table: `1|dbo|${t}` } } })],
    ['dataflow profile of a table', (t) => W(() => import('@/app/api/items/dataflow/profile/route'), 'POST', { body: { mScript: mscript(t) } })],
    ['rows in an app', (t) => W(() => import('@/app/api/items/workshop-app/[id]/run-action/route'), 'POST', { body: { entityType: t, op: 'list' } }, 'app')],
  ];
  it.each(reads)('%s: the table belongs to an item the caller can open', async (_n, call) => {
    expect((await run(call('theirs'))).status).toBe(403);
    expect(tds.ran).toEqual([]);
    for (const t of ['mine', 'ro']) {
      tds.ran = [];
      expect((await run(call(t))).status).not.toBe(403);
      expect(tds.ran.length).toBeGreaterThan(0);
    }
    as('user', true);
    tds.ran = [];
    expect((await run(call('theirs'))).status).not.toBe(403);
    expect(tds.ran.length).toBeGreaterThan(0);
  });
  const writes: [string, (t: string) => Call][] = [
    ['statistics', (table) => W(() => import('@/app/api/items/[type]/[id]/statistics/route'), 'POST', { body: { action: 'update', table } })],
    ['a row of an app', (entityType) => W(() => import('@/app/api/items/workshop-app/[id]/run-action/route'), 'POST', { body: { entityType, op: 'delete', key: '1' } }, 'app')],
  ];
  it.each(writes)('%s: a change needs edit access to the item of the table', async (_n, call) => {
    for (const t of ['theirs', 'ro']) {
      expect((await run(call(t))).status).toBe(403);
      expect(tds.ran).toEqual([]);
    }
    await allowed(call('mine'));
    expect(ran()).toContain('mine');
  });

  it('monitoring shows how many queries ran to a reader, and their text to the Scale role', async () => {
    const call = W(() => import('@/app/api/items/[type]/[id]/monitoring/route'), 'GET');
    const seen = await allowed(call);
    expect(seen.queryTextHidden).toBe(true);
    as('user', true);
    expect((await allowed(call)).queryTextHidden).toBeUndefined();
  });

  it('a report reads recorded tables of the pool, and SQL of its own needs the role', async () => {
    const { admitReportRead, sourceRead, admitConsoleDax } = await import('@/lib/report/console-read');
    const pool = { server: POOL, database: 'pool1', cacheKey: '' };
    const lake = { server: 'syn-a-ondemand.sql.azuresynapse.net', database: 'master', cacheKey: '' };
    const item = doc('report/r1') as any;
    const table = (t: string) => ({ kind: 'table', schema: 'dbo', table: t }) as any;
    const sql = (q: string) => ({ kind: 'derived', sql: q }) as any;
    await admitReportRead(pool, table('ro'), item);
    // The SELECT that Loom writes for one table is that table.
    await admitReportRead(pool, sql('SELECT TOP 1000 * FROM [dbo].[ro]'), item);
    for (const read of [table('theirs'), sql('SELECT * FROM [dbo].[theirs]'), sql('SELECT a FROM [dbo].[ro]')]) {
      await expect(admitReportRead(pool, read, item)).rejects.toMatchObject({ status: 403 });
    }
    as('user', true);
    await admitReportRead(pool, sql('SELECT a FROM dbo.theirs'), item);
    // The serverless endpoint: files the caller can open, and no names.
    await admitReportRead(lake, sql('SELECT 1 AS a'), item);
    await admitReportRead(lake, sql('SELECT * FROM [dbo].[v]'), item);
    as('user');
    await admitReportRead(lake, sql('SELECT 1 AS a'), item);
    await expect(admitReportRead(lake, sql('SELECT * FROM [dbo].[v]'), item)).rejects.toMatchObject({ status: 403 });
    await expect(admitReportRead(lake, sql('SELECT 1 AS a'), undefined)).rejects.toMatchObject({ status: 403 });
    expect(sourceRead('SELECT TOP 50 * FROM [dbo].[v]', 'dbo.v')).toMatchObject({ kind: 'table', table: 'v' });
    expect(sourceRead('SELECT TOP 50 * FROM [dbo].[v]', 'dbo.w')).toMatchObject({ kind: 'derived' });
    expect(() => admitConsoleDax()).toThrow(/tenant admin/);
    as('admin');
    admitConsoleDax();
    await admitReportRead(lake, sql('SELECT * FROM [dbo].[v]'), item);
    as('');
    await expect(admitReportRead(pool, table('ro'), item)).rejects.toMatchObject({ status: 403 });
  });

  it('a connection to a Databricks table reads one that the caller can open', async () => {
    const { admitDatabricksRead } = await import('@/lib/report/console-read');
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'w2');
    h.reply = (_m, p) => (/\/sql\/warehouses\//.test(p) ? { id: 'w2', name: 'w2', state: 'RUNNING' } : undefined);
    h.items['databricks-notebook/nb'] = own('dbx-table:main.s.mine');
    await admitDatabricksRead('w2', { mode: 'table', table: 'mine' }, 'main', 's');
    await admitDatabricksRead('w2', { mode: 'query', sql: 'SELECT * FROM main.s.mine' }, 'main', 's');
    await expect(admitDatabricksRead('w2', { mode: 'table', table: 'theirs' }, 'main', 's')).rejects.toMatchObject({ status: 403 });
    await expect(admitDatabricksRead('w2', { mode: 'query', sql: 'SELECT * FROM main.s.theirs' }, 'main', 's')).rejects.toMatchObject({ status: 403 });
  });

  it('a stored connection to the pool by its server name needs the role', async () => {
    const { refuseItemSqlTarget } = await import('@/lib/azure/sql-connection-record');
    const item = doc('report/r1') as any;
    expect(await refuseItemSqlTarget(item, POOL, 'pool1')).toMatchObject({ status: 403 });
    as('user', true);
    expect(await refuseItemSqlTarget(item, POOL, 'pool1')).toBeNull();
    expect(await refuseItemSqlTarget(item, 'syn-a-ondemand.sql.azuresynapse.net', 'master')).toMatchObject({ status: 403 });
    as('admin');
    expect(await refuseItemSqlTarget(item, 'syn-a-ondemand.sql.azuresynapse.net', 'master')).toBeNull();
  });

  it('the serverless catalog: a reader of the item sees names, a tenant admin also the text', async () => {
    h.items['synapse-serverless-sql-pool/sl'] = { state: {} };
    const call = (id: string): Call => ({ mod: () => import('@/app/api/items/synapse-serverless-sql-pool/[id]/objects/route'), verb: 'GET', params: { id }, query: 'database=d' });
    const list = (id: string): Call => ({ ...call(id), mod: () => import('@/app/api/items/synapse-serverless-sql-pool/[id]/schema/route') });
    Object.assign(tds, { columns: ['schema', 'name', 'definition', 'location', 'full_name'], rows: [['dbo', 'v', 'SELECT secret', 'lake/x', '[dbo].[v]']] });
    for (const c of [call('none'), list('none')]) expect((await run(c)).status).toBe(404);
    expect(tds.ran).toEqual([]);
    // An item that is not saved yet: the endpoint and no names.
    expect(await allowed(call('new'))).toMatchObject({ views: [] });
    expect(await allowed(list('new'))).toMatchObject({ databases: [] });
    expect(tds.ran).toEqual([]);
    as('viewer');
    expect((await allowed(list('sl'))).databases).toEqual(['dbo']);
    const seen = await allowed(call('sl'));
    expect(seen.views).toEqual([{ schema: 'dbo', name: 'v', definition: '' }]);
    expect(seen.externalTables[0].location).toBe('');
    as('admin');
    const all = await allowed(call('sl'));
    expect([all.views[0].definition, all.externalTables[0].location]).toEqual(['SELECT secret', 'lake/x']);
  });
});

describe('tables and folders that an item creates in a shared store', () => {
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement as string);
  beforeEach(() => {
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'w2');
    h.reply = (m, p) => {
      const id = /\/sql\/warehouses\/([^/]+)$/.exec(p)?.[1];
      if (id) return { id, name: id, state: 'RUNNING' };
      if (p.endsWith('/sql/warehouses')) return { warehouses: [{ id: 'w2', name: 'w2', state: 'RUNNING' }] };
      if (/\/unity-catalog\/tables\//.test(p)) return /taken|mine|theirs/.test(p) ? { full_name: 'x' } : Response.json({}, { status: 404 });
      if (m === 'POST' && p.endsWith('/sql/statements')) return { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'c' }] } }, result: { data_array: [['CREATE TABLE x']] } };
      return undefined;
    };
  });
  it('a materialized lake view uses a folder that no other item records or defines', async () => {
    const { denyMlvFolder, mlvRef } = await import('@/app/api/items/materialized-lake-view/_lib/access');
    vi.stubEnv('LOOM_SILVER_URL', 'https://lake.dfs.core.windows.net/silver');
    const view = (viewName: string, schema = 'silver') => ({ language: 'sql', container: 'silver', schema, viewName, sql: 'SELECT 1' }) as any;
    h.items['materialized-lake-view/a'] = { state: { spec: view('v') } };
    h.items['materialized-lake-view/b'] = { state: { spec: view('v') } };
    const of = async (id: string, spec: any, mode: 'read' | 'write' = 'read', oid = 'user') => (await denyMlvFolder(session(oid), doc(`materialized-lake-view/${id}`).id, spec, mode))?.status ?? 200;
    // Two items define it and none recorded it: nobody but an admin can tell whose it is.
    expect([await of('a', view('v')), await of('a', view('v'), 'read', 'admin'), await of('a', view('own'))]).toEqual([403, 200, 200]);
    h.items['materialized-lake-view/b'] = { state: { spec: view('v'), sharedObjectsCreated: [mlvRef(view('v'))] }, canWrite: false };
    expect([await of('b', view('v'), 'write'), await of('a', view('v')), await of('a', view('v'), 'write')]).toEqual([200, 200, 403]);
    // The caches of reports.
    expect(await of('a', view('sales', 'report_r1'))).toBe(403);
  });
  it('the definition and the columns of a Databricks table need an item that recorded it', async () => {
    h.items['databricks-sql-warehouse/sw'] = own('dbx-table:main.s.mine');
    h.items['ai-enrichment/ae'] = { state: {} };
    const at = (name: string, w = 'w2') => `warehouseId=${w}&catalog=main&schema=s&name=${name}&table=${name}&type=table&mode=create`;
    const calls = [
      (q: string): Call => ({ mod: () => import('@/app/api/items/databricks-sql-warehouse/[id]/script-out/route'), verb: 'GET', params: { id: 'sw' }, query: q }),
      (q: string): Call => ({ mod: () => import('@/app/api/items/ai-enrichment/[id]/schema/route'), verb: 'GET', params: { id: 'ae' }, query: q }),
    ];
    for (const call of calls) {
      await refused(call(at('theirs')));
      await refused(call(at('mine', 'w9')), 404);
      await allowed(call(at('mine')));
      expect(statements().join()).toContain('mine');
    }
  });
});

describe('reports, models and metrics that read by a name', () => {
  const ran = () => tds.ran.map((r) => r.sql).join('\n');
  beforeEach(() => { tds.ran = []; });

  it('a model answers from its own tables, in its own database', async () => {
    h.items['semantic-model/sm'] = { state: { content: { tables: [{ name: 'Sales', columns: [{ name: 'a' }] }], measures: [] } } };
    const dax = (query: string, more: object = {}): Call => ({ mod: () => import('@/app/api/items/semantic-model/[id]/dax-query/route'), verb: 'POST', params: { id: 'sm' }, body: { dax: query, ...more } });
    await refused(dax('EVALUATE Salaries'));
    await refused(dax('EVALUATE Sales', { database: 'other' }));
    expect(tds.ran).toEqual([]);
    await allowed(dax('EVALUATE Sales'));
    expect(ran()).toContain('[Sales]');
    as('admin');
    await allowed(dax('EVALUATE Salaries', { database: 'other' }));
    expect(ran()).toContain('[Salaries]');
  });

  it('a code report runs its SQL over files the caller can open, and its KQL on the database of its workspace', async () => {
    const kql: any[] = [];
    h.reply = (_m, p, b) => { if (/\/v[12]\/rest\/(query|mgmt)/.test(p)) kql.push(b); return { Tables: [{ TableName: 'T', Columns: [{ ColumnName: 'c', DataType: 'long' }], Rows: [[1]] }] }; };
    const report = async (sql: string, engine = 'synapse') => {
      h.items['code-report/cr'] = { state: { engine, source: `\`\`\`sql q\n${sql}\n\`\`\`` } };
      return (await allowed({ mod: () => import('@/app/api/items/code-report/[id]/render/route'), verb: 'POST', params: { id: 'cr' } })).results.q;
    };
    expect(await report('SELECT * FROM dbo.theirs')).toMatchObject({ ok: false });
    expect(tds.ran).toEqual([]);
    expect(await report('SELECT 1 AS a')).toMatchObject({ ok: true, rows: [{ a: 1 }] });
    expect(await report("database('theirs').T | take 1", 'adx')).toMatchObject({ ok: false });
    expect(kql).toEqual([]);
    expect(await report('T | take 1', 'adx')).toMatchObject({ ok: true });
    expect(kql[0].db).toMatch(/^loomws_/);
    as('user', true);
    expect(await report('SELECT * FROM dbo.theirs')).toMatchObject({ ok: true });
  });

  it('a metric in an embedded report needs a token that a tenant admin made', async () => {
    const { mintEmbedToken } = await import('@/lib/embed/embed-token');
    const { POST } = await import('@/app/api/embed/query/route');
    const status = async (tenantAdmin: boolean) => {
      const { token } = mintEmbedToken({ reportId: 'r', owner: { oid: 'o', tid: 't', tenantAdmin }, identity: { sub: 's', rls: {} } });
      return (await POST(new NextRequest('http://l/api/embed/query', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ metric: 'none' }) }))).status;
    };
    expect(await status(false)).toBe(403);
    // Past the check: the store of this test holds no metrics.
    expect(await status(true)).toBe(412);
  });

  it('the overview of an eventhouse names its own database, and the others for the Scale role', async () => {
    h.items['eventhouse/eh'] = { state: {} };
    const table = (cols: string[], rows: unknown[][]) => ({ Tables: [{ TableName: 'T', Columns: cols.map((ColumnName) => ({ ColumnName, DataType: 'string' })), Rows: rows }] });
    h.reply = (_m, _p, b) => (/\.show databases/.test(b?.csl ?? '') ? table(['DatabaseName', 'PrettyName'], [['loomws_ws', ''], ['theirs', '']]) : /User/.test(b?.csl ?? '') ? table(['User', 'Queries'], [['x@y', '1']]) : undefined);
    const call = (id = 'eh'): Call => ({ mod: () => import('@/app/api/items/eventhouse/[id]/overview/route'), verb: 'GET', params: { id } });
    expect((await run(call('none'))).status).toBe(404);
    const names = (j: any) => j.databases.map((d: any) => d.name);
    as('viewer');
    const own = await allowed(call());
    expect(names(own)).toHaveLength(1);
    expect([names(own).includes('theirs'), own.topUsers, !!own.namesNote]).toEqual([false, [], true]);
    as('user', true);
    const all = await allowed(call());
    expect(names(all)).toContain('theirs');
    expect(all.namesNote).toBeUndefined();
  });

  it('lists the tables of lakehouses that the caller can open', async () => {
    const { readableTables } = await import('@/app/api/lakehouse/_lib/storage-read');
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    const tables = ['bronze/lakehouses/ws/lh/Tables/mine', 'bronze/Tables/theirs'].map((adlsPath) => ({ adlsPath }));
    expect(await readableTables(tables, session('user'))).toEqual([tables[0]]);
    expect(await readableTables(tables, session('admin'))).toEqual(tables);
    expect(await readableTables(tables, null)).toEqual([]);
  });

  it('the table picker of a warehouse needs a warehouse the caller can open', async () => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    h.items['warehouse/w'] = { state: {} };
    const pick = (id: string): Call => ({ mod: () => import('@/app/api/thread/warehouse-tables/route'), verb: 'GET', params: {}, query: `fromType=warehouse&fromId=${id}` });
    for (const id of ['', 'none']) expect((await run(pick(id))).status).toBe(404);
    expect(tds.ran).toEqual([]);
    as('viewer');
    await allowed(pick('w'));
  });

  it('the schemas of the shared warehouse are for a tenant admin', async () => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    const call: Call = { mod: () => import('@/app/api/governance/dlp/schemas/route'), verb: 'GET', params: {} };
    await refused(call);
    expect(tds.ran).toEqual([]);
    as('admin');
    await allowed(call);
    expect(tds.ran.length).toBe(1);
  });
});

describe('what the assistants, the security pages and an embed token read', () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries({ LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_AOAI_ENDPOINT: 'https://aoai.example', LOOM_AOAI_DEPLOYMENT: 'chat' })) vi.stubEnv(k, v);
    h.reply = (m, p, b) => {
      if (p.includes('/chat/completions')) return { choices: [{ message: { content: 'SELECT 1' } }] };
      if (/\/sql\/warehouses\//.test(p)) return { id: 'w1', name: 'w1', state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: 'sw' }] } };
      if (m === 'POST' && p.endsWith('/sql/statements')) return { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'c', type_text: 'string' }] } }, result: { data_array: [['t', 'c', 'int']] } };
      return b ? undefined : undefined;
    };
  });
  const assist = (type: string, body: object): Call => ({ mod: () => import('@/app/api/items/[type]/[id]/assist/route'), verb: 'POST', params: { type, id: 'x' }, body: { mode: 'optimize', sql: 'SELECT 1', ...body } });
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement as string);

  it('the SQL assistant reads the schema and the plan of the shared pool for the Scale role only', async () => {
    h.items['warehouse/x'] = { state: {} };
    await allowed(assist('warehouse', {}));
    expect(tds.ran).toEqual([]);
    as('user', true);
    await allowed(assist('warehouse', {}));
    expect(tds.ran.map((r) => /SHOWPLAN/.test(r.sql))).toEqual([false, true]);
  });

  it('on Databricks the schema is for a tenant admin, and the plan for whoever may run the query', async () => {
    h.items['databricks-sql-warehouse/x'] = { state: {} };
    h.items['databricks-sql-warehouse/sw'] = own('dbx-table:main.s.mine');
    const on = (sql: string, warehouseId = 'w1') => assist('databricks-sql-warehouse', { sql, warehouseId, catalog: 'main', schema: 's' });
    await allowed(on('SELECT * FROM main.s.theirs'));
    expect(statements()).toEqual([]);
    await allowed(on('SELECT * FROM main.s.mine'));
    expect(statements()).toEqual(['EXPLAIN SELECT * FROM main.s.mine']);
    as('admin');
    await allowed(on('SELECT * FROM main.s.theirs'));
    expect(statements()).toHaveLength(2);
  });

  it('OneLake security lists the tables, and their columns, of lakehouses the caller can open', async () => {
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    lake.tables = [['lakehouses/ws/lh/', 'mine'], ['', 'theirs']].map(([root, name]) => ({ schema: 'bronze', name, status: 'ok', adlsPath: `bronze/${root}Tables/${name}` }));
    const call = (query = ''): Call => ({ mod: () => import('@/app/api/items/[type]/[id]/onelake-security/schema/route'), verb: 'GET', params: { type: 'lakehouse', id: 'lh' }, query });
    expect((await allowed(call())).tables.map((t: any) => t.name)).toEqual(['mine']);
    expect((await allowed(call('table=bronze.theirs'))).note).toMatch(/lakehouse you can open/);
    as('admin');
    expect((await allowed(call('table=bronze.theirs'))).note ?? '').not.toMatch(/lakehouse you can open/);
    expect((await allowed(call())).tables).toHaveLength(2);
  });

  it('a preview of a role on the shared pool needs the Scale role', async () => {
    h.items['lakehouse/x'] = { state: {} };
    const call: Call = { mod: () => import('@/app/api/items/[type]/[id]/security-roles/preview-as/route'), verb: 'POST', params: { type: 'lakehouse', id: 'x' }, body: { roleName: 'r', principal: 'a@b.c' } };
    await refused(call);
    expect(tds.ran).toEqual([]);
    as('user', true);
    await allowed(call);
    expect(tds.ran.length).toBeGreaterThan(0);
  });

  it('a visual query on the shared pool, and the text of its functions, need the Scale role', async () => {
    h.items['warehouse/x'] = { state: {} };
    const query: Call = { mod: () => import('@/app/api/items/[type]/[id]/visual-query/route'), verb: 'POST', params: { type: 'warehouse', id: 'x' }, body: { graph: { nodes: [{ id: 'a', kind: 'source', inputs: [], schema: 'dbo', table: 'theirs' }], outputId: 'a' } } };
    const model = (verb: string): Call => ({ mod: () => import('@/app/api/items/warehouse/[id]/model/route'), verb, params: { id: 'x' } });
    await refused(query);
    expect(tds.ran).toEqual([]);
    // The page itself opens: the tables by name, without the text of the functions.
    await allowed(model('GET'));
    const page = tds.ran.length;
    as('user', true);
    tds.ran = [];
    await allowed(model('GET'));
    expect(tds.ran.length).toBe(page + 1);
    await allowed(query);
  });

  it('the columns of a table for a visual query are read by a name without brackets', async () => {
    h.items['warehouse/wh'] = { state: {} };
    const visual = (describe: object): Call => ({ mod: () => import('@/app/api/items/[type]/[id]/visual-query/route'), verb: 'POST', params: { type: 'warehouse', id: 'wh' }, body: { describe } });
    as('user', true);
    for (const describe of [{ schema: 'dbo', table: 'a]b' }, { schema: 'd[bo', table: 'a' }]) await refused(visual(describe), 400);
    expect(tds.ran).toEqual([]);
    await allowed(visual({ schema: 'dbo', table: 'a b' }));
    expect(tds.ran.map((r) => r.sql).join()).toContain('[dbo].[a b]');
  });
  it('a clone in a dedicated pool takes the names that a warehouse clone takes', async () => {
    h.items['synapse-dedicated-sql-pool/dp'] = { state: {} };
    const clone = (body: object): Call => ({ mod: () => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/clone/route'), verb: 'POST', params: { id: 'dp' }, body: { sourceSchema: 'dbo', sourceTable: 'a', targetSchema: 'dbo', targetTable: 'b', ...body } });
    as('user', true);
    for (const body of [{ sourceTable: 'a]' }, { targetTable: 'b\u2019' }, { sourceSchema: 'd[bo' }, { targetSchema: 'x'.repeat(129) }]) await refused(clone(body), 400);
    expect(tds.ran).toEqual([]);
    tds.rows = [];
    expect((await run(clone({}))).status).not.toBe(400);
  });
  it('an embed token says whether a tenant admin made it', async () => {
    const { verifyEmbedToken } = await import('@/lib/embed/embed-token');
    const made = async () => {
      const j = await allowed({ mod: () => import('@/app/api/embed/token/route'), verb: 'POST', body: { reportId: 'r' } });
      return JSON.stringify(verifyEmbedToken(j.token ?? j.data?.token));
    };
    const user = await made();
    as('admin');
    expect([/"(adm|tenantAdmin)":true/.test(user), /"(adm|tenantAdmin)":true/.test(await made())]).toEqual([false, true]);
  });
});

describe('a report over a table of the shared pool', () => {
  const R = (route: () => Promise<Record<string, any>>, body?: object): Call => ({ mod: route, verb: body ? 'POST' : 'GET', params: { id: 'rp' }, body });
  const wells = { values: [{ table: 'Pay', column: 'a' }] };
  const routes: [string, Call][] = [
    ['its visual', R(() => import('@/app/api/items/report/[id]/query/route'), { visual: { type: 'table', wells } })],
    ['the export of a visual', R(() => import('@/app/api/items/report/[id]/visual-data/route'), { visual: { type: 'table', wells } })],
    ['its column profile', R(() => import('@/app/api/items/report/[id]/profile/route'), {})],
    ['a script visual', R(() => import('@/app/api/items/report/[id]/script-visual/route'), { language: 'python', script: 'print(1)', wells })],
  ];
  const pool = () => tds.ran.filter((r) => /Pay/.test(r.sql)).length;
  beforeEach(() => {
    userRead.on = false;
    for (const [k, v] of Object.entries({ LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_SCRIPT_RUNNER_URL: 'https://runner.example', LOOM_PBI_WORKSPACE_ID: 'pbi', LOOM_PBI_CAPACITY_ID: 'cap' })) vi.stubEnv(k, v);
    const content = { kind: 'semantic-model', tables: [{ name: 'Pay', columns: [{ name: 'a', dataType: 'string' }] }], measures: [] };
    h.items['semantic-model/sm'] = { state: { content, sourceTarget: 'warehouse' } };
    h.items['report/rp'] = { state: { dataSource: { kind: 'semantic-model', itemId: 'sm' } } };
    h.items['warehouse/wh'] = { state: { content: { sampleRows: [{ table: 'Pay' }] } } };
  });

  it.each(routes)('%s needs the Scale role, or an item that recorded the table', async (_n, call) => {
    await refused(call);
    expect(pool()).toBe(0);
    h.items['warehouse/mine'] = own('pool-table:[pool1].[dbo].[pay]');
    await run(call);
    expect(pool()).toBeGreaterThan(0);
    delete h.items['warehouse/mine'];
    await refused(call); // also when the result is in the cache
    as('user', true);
    expect((await run(call)).status).not.toBe(403);
  });

  it('the fields after a transform are read as the Console, so they need the Scale role also when the report runs as its reader', async () => {
    userRead.on = true;
    const appliedSteps = 'section S;\nshared Query = let Source = Sql.Database("x", "y"), Kept = Table.SelectColumns(Source, {"a"}) in Kept;';
    h.items['report/rp'] = { state: { accessMode: 'user', dataSource: { kind: 'direct-query', target: 'warehouse', sql: 'SELECT a FROM dbo.Pay', appliedSteps } } };
    const call = R(() => import('@/app/api/items/report/[id]/fields/route'));
    const asConsole = () => tds.ran.filter((r) => /Pay/.test(r.sql) && !r.sql.startsWith('as the user')).length;
    await refused(call);
    expect([pool() > 0, asConsole()]).toEqual([true, 0]);
    as('user', true);
    await allowed(call);
    expect(asConsole()).toBe(1);
  });

  it('a preview of a source for a report shows its columns to who may read the table', async () => {
    const call: Call = { mod: () => import('@/app/api/items/[type]/[id]/pbi-source/route'), verb: 'GET', params: { type: 'warehouse', id: 'wh' } };
    await allowed(call);
    expect(pool()).toBe(0);
    as('user', true);
    await allowed(call);
    expect(pool()).toBe(1);
  });

  it.each(['loom-native', 'power-bi-service'])('a paginated report or a model from a table, in %s, needs the same', async (destination) => {
    const targetType = destination === 'loom-native' ? 'paginated-report' : 'semantic-model';
    h.reply = (_m, p) => (p.endsWith('/gateways') ? { value: [{ id: 'g' }] } : undefined);
    const call: Call = { mod: () => import('@/app/api/thread/analyze-in-powerbi/route'), verb: 'POST', body: { from: { id: 'wh', type: 'warehouse' }, values: { targetType, destination } } };
    await refused(call);
    expect(pool()).toBe(0);
    as('user', true);
    await run(call);
    expect(pool()).toBe(1);
  });
});

describe('Thread wizards over a warehouse', () => {
  const PAY = 'pool-table:[pool1].[dbo].[pay]';
  type Route = () => Promise<Record<string, any>>;
  const wizard = (route: Route, values: object, id = 'wh'): Call => ({ mod: route, verb: 'POST', body: { from: { id, type: 'warehouse', name: 'w' }, values } });
  const powerBi: Route = () => import('@/app/api/thread/build-powerbi-model/route');
  const api: Route = () => import('@/app/api/thread/publish-as-api/route');
  const loomReport: Route = () => import('@/app/api/thread/build-loom-report/route');
  const picker: Call = { mod: () => import('@/app/api/thread/warehouse-tables/route'), verb: 'GET', query: 'fromType=warehouse&fromId=wh' };
  const pushes = () => sent.filter((s) => s.startsWith('POST') && /\/datasets/.test(s));
  const ddl = () => tds.ran.map((r) => r.sql).filter((s) => /VIEW/.test(s));
  beforeEach(() => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    h.items['warehouse/wh'] = { state: {} };
    tds.tables = [{ objectId: 1, schema: 'dbo', name: 'Pay', fullName: 'dbo.Pay' }, { objectId: 2, schema: 'dbo', name: 'Theirs', fullName: 'dbo.Theirs' }];
    tds.cols = [{ name: 'a', dataType: 'int', isPrimaryKey: true }];
  });

  it('the table picker lists what an item you can open created, and everything with the Scale role', async () => {
    expect((await refused(picker)).error).toMatch(/created by an item you can open/);
    h.items['warehouse/mine'] = own(PAY);
    as('viewer');
    expect((await allowed(picker)).options.map((o: any) => o.value)).toEqual(['1|dbo|Pay']);
    as('user', true);
    expect((await allowed(picker)).options).toHaveLength(2);
  });

  it.each([
    ['a Power BI model', powerBi, { workspaceId: 'pbi', modelName: 'm' }],
    ['an API', api, { apiName: 'a' }],
    ['a report', loomReport, { reportName: 'r' }],
  ] as [string, Route, object][])('%s starts from an item you can open', async (_n, route, values) => {
    as('admin');
    for (const more of [{ table: '1|dbo|Pay' }, { sourceMode: 'query', query: 'SELECT 1 AS a' }]) {
      await refused(wizard(route, { ...values, ...more }, 'none'), 404);
      expect(tds.ran).toEqual([]);
    }
  });

  it.each([
    ['a Power BI model', powerBi, { workspaceId: 'pbi', modelName: 'm' }],
    ['an API', api, { apiName: 'a' }],
    ['a report', loomReport, { reportName: 'r' }],
    ['a semantic model', () => import('@/app/api/items/semantic-model/scaffold/route'), {}],
  ] as [string, Route, object][])('the columns for %s are those of the table that was checked', async (what, route, values) => {
    h.items['warehouse/mine'] = own(PAY);
    // Breaking input: the number of another table. Loom looks up the checked name.
    const body = what === 'a semantic model' ? { sourceMode: 'table', target: 'warehouse', table: '2|dbo|Pay', dryRun: true } : null;
    await allowed(body ? { mod: route, verb: 'POST', body } : wizard(route, { ...values, table: '2|dbo|Pay' }));
    expect(tds.ran.map((r) => r.sql).filter((s) => s.startsWith('columns'))).toEqual(['columns of dbo.Pay']);
  });

  it('a table follows its record, and a query of your own needs the Scale role', async () => {
    const values = { workspaceId: 'pbi', modelName: 'm' };
    const table = wizard(powerBi, { ...values, table: '1|dbo|Pay' });
    const query = wizard(powerBi, { ...values, sourceMode: 'query', query: 'SELECT * FROM dbo.Theirs' });
    await refused(table);
    await refused(query);
    expect([tds.ran, pushes()]).toEqual([[], []]);
    h.items['warehouse/mine'] = own(PAY);
    await allowed(table);
    expect(pushes().length).toBeGreaterThan(0);
    await refused(query);
    as('user', true);
    await allowed(query);
  });

  it('data goes to Power BI with the account of the caller, or a tenant admin sends it', async () => {
    h.items['warehouse/mine'] = own(PAY);
    vi.stubEnv('LOOM_PBI_WORKSPACE_ID', 'pbi');
    vi.stubEnv('LOOM_PBI_CAPACITY_ID', 'cap');
    h.reply = (_m, p) => (p.endsWith('/gateways') ? { value: [{ id: 'g' }] } : undefined);
    h.items['warehouse/wh'] = { state: { content: { sampleRows: [{ table: 'Pay' }] } } };
    for (const call of [
      wizard(powerBi, { workspaceId: 'pbi', modelName: 'm', table: '1|dbo|Pay' }),
      wizard(() => import('@/app/api/thread/analyze-in-powerbi/route'), { targetType: 'semantic-model', destination: 'power-bi-service' }),
      { mod: () => import('@/app/api/items/semantic-model/build/route'), verb: 'POST', query: 'workspaceId=pbi', body: { name: 'm', tables: [{ name: 'T', columns: [{ name: 'c', dataType: 'string' }] }] } } as Call,
    ]) {
      vi.stubEnv('LOOM_POWERBI_USER_PASSTHROUGH', 'false');
      as('user', true);
      const no = await run(call);
      expect([no.status, (await no.json()).error, pushes()]).toEqual([403, expect.stringMatching(/only a tenant admin can do this here\.$/), []]);
      as('admin');
      await allowed(call);
      expect(pushes()).not.toEqual([]);
      sent.length = 0;
      vi.stubEnv('LOOM_POWERBI_USER_PASSTHROUGH', 'true');
      as('user');
      await allowed(call);
      expect(pushes()).not.toEqual([]);
      sent.length = 0;
    }
  });

  it('the view behind an API belongs to the warehouse that made it, and no other view is replaced', async () => {
    const call = (id = 'wh') => wizard(api, { apiName: 'Pay API', sourceMode: 'query', query: 'SELECT 1 AS a' }, id);
    await refused(call());
    as('viewer');
    await refused(call(), 404);
    expect(tds.ran).toEqual([]);
    as('user', true);
    // Breaking input: CREATE OR ALTER, which replaces a view that has no record.
    const taken = await run(call());
    expect([taken.status, (await taken.json()).code, ddl()]).toEqual([409, 'name_in_use', []]);
    tds.rows = [];
    await allowed(call());
    expect(ddl().map((s) => s.split(' AS')[0])).toEqual(['CREATE VIEW [dbo].[loom_api_Pay_API]']);
    expect(recorded('warehouse/wh')).toEqual(['pool-table:[pool1].[dbo].[loom_api_pay_api]']);
    // Now it exists: its own warehouse changes it, another one does not.
    Object.assign(tds, { rows: [['loom_api_Pay_API']], ran: [] });
    h.items['warehouse/other'] = { state: {} };
    expect((await run(call('other'))).status).toBe(409);
    expect(ddl()).toEqual([]);
    await allowed(call());
    expect(ddl()[0]).toMatch(/^ALTER VIEW/);
  });

  it('an API over a table follows the record of the table', async () => {
    const call = wizard(api, { apiName: 'x', table: '1|dbo|Pay' });
    await refused(call);
    expect(tds.ran).toEqual([]);
    h.items['warehouse/mine'] = own(PAY);
    await allowed(call);
  });

  it('over SQL on the serverless endpoint, a model needs a tenant admin and a report the Scale role', async () => {
    h.items['lakehouse/lh'] = { state: {} };
    const call: Call = { mod: loomReport, verb: 'POST', body: { from: { id: 'lh', type: 'lakehouse' }, values: { sourceMode: 'query', query: 'SELECT 1 AS a' } } };
    const scaffold: Call = { mod: () => import('@/app/api/items/semantic-model/scaffold/route'), verb: 'POST', body: { sourceMode: 'query', target: 'lakehouse', query: 'SELECT 1 AS a', dryRun: true } };
    await refused(call);
    await refused(scaffold);
    expect(tds.ran).toEqual([]);
    as('user', true);
    await allowed(call);
    await refused(scaffold);
    as('admin');
    await allowed(scaffold);
  });

  it.each(['warehouse', 'synapse-dedicated-sql-pool'])('the schema tree of a %s lists what an item you can open created', async (type) => {
    h.items[`${type}/tree`] = { state: {} };
    h.items['warehouse/mine'] = own(PAY);
    tds.rows = [['dbo.Pay', 'Pay', 'dbo', 1], ['dbo.Theirs', 'Theirs', 'dbo', 2]];
    const tree = (query = ''): Call => ({
      mod: () => (type === 'warehouse' ? import('@/app/api/items/warehouse/[id]/schema/route') : import('@/app/api/items/synapse-dedicated-sql-pool/[id]/schema/route')),
      verb: 'GET', params: { id: 'tree' }, query,
    });
    as('viewer');
    const page = await allowed(tree());
    expect([page.schemas, page.views, !!page.namesNote]).toEqual([{ dbo: [{ table: 'Pay', rows: 1 }] }, [], true]);
    await allowed(tree('table=dbo.Pay'));
    tds.ran = [];
    await refused(tree('table=dbo.Theirs'));
    expect(tds.ran).toEqual([]);
    as('user', true);
    const all = await allowed(tree());
    expect([all.schemas.dbo.length, all.namesNote, all.views.length]).toEqual([2, undefined, 2]);
  });

  it('a data agent is told of the tables that an item you can open created', async () => {
    const { listSourceObjects, fetchSourceSchema } = await import('@/lib/copilot/agent-config-tools');
    const source = { id: 's', type: 'warehouse', name: 'w' } as any;
    tds.rows = [['dbo', 'Pay', 'a', 'int', null], ['dbo', 'Theirs', 'b', 'int', null]];
    expect(await listSourceObjects(source)).toEqual({ objects: [], gate: expect.stringContaining('item you can open') });
    expect((await fetchSourceSchema(source)).schemaText).toBe('');
    h.items['warehouse/mine'] = own(PAY);
    expect(new Set((await listSourceObjects(source)).objects.map((o) => o.name))).toEqual(new Set(['Pay']));
    expect((await fetchSourceSchema(source)).schemaText).toMatch(/Table Pay/);
    expect((await fetchSourceSchema(source)).schemaText).not.toMatch(/Theirs/);
    as('user', true);
    expect((await fetchSourceSchema(source)).schemaText).toMatch(/Theirs/);
  });
});

describe('the shared pool through other pages, tools and installs', () => {
  const PAY = 'pool-table:[pool1].[dbo].[pay]';
  beforeEach(() => {
    for (const [k, v] of Object.entries({ LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_AOAI_ENDPOINT: 'https://aoai.example', LOOM_AOAI_DEPLOYMENT: 'chat' })) vi.stubEnv(k, v);
    h.reply = (_m, p) => (p.includes('/chat/completions') ? { choices: [{ message: { content: 'SELECT 1' } }] } : undefined);
  });
  const needsScale = async (p: Promise<unknown>) => { await expect(p).rejects.toThrow(/Scale role/); expect(tds.ran).toEqual([]); };
  const tool = async (name: string, args: object): Promise<any> => {
    const { getRegistry } = await import('@/lib/azure/copilot-orchestrator');
    return getRegistry().get(name)!.handler(args, { userOid: h.oid, session: { claims: { oid: h.oid } } });
  };

  it.each(['warehouse', 'synapse-dedicated-sql-pool'])('a copy of a table in a %s reads a table of an item you can open', async (type) => {
    h.items[`${type}/x`] = { state: {} };
    const call: Call = {
      mod: () => (type === 'warehouse' ? import('@/app/api/items/warehouse/[id]/clone/route') : import('@/app/api/items/synapse-dedicated-sql-pool/[id]/clone/route')),
      verb: 'POST', params: { id: 'x' }, body: { sourceSchema: 'dbo', sourceTable: 'Pay', targetSchema: 'dbo', targetTable: 'copy' },
    };
    tds.rows = [];
    await refused(call);
    expect(tds.ran).toEqual([]);
    h.items['warehouse/mine'] = own(PAY);
    await allowed(call);
    expect(recorded(`${type}/x`)).toEqual(['pool-table:[pool1].[dbo].[copy]']);
  });

  it('loading files and importing a dacpac need the Scale role', async () => {
    h.items['warehouse/x'] = { state: {} };
    for (const call of [
      { mod: () => import('@/app/api/items/warehouse/[id]/copy-into/route'), verb: 'POST', params: { id: 'x' } },
      { mod: () => import('@/app/api/items/warehouse/migrate/import/route'), verb: 'POST' },
    ] as Call[]) {
      as('user');
      await refused(call);
      as('user', true);
      expect((await run(call)).status).toBe(400); // the empty request itself
    }
  });

  it('a governed metric needs a tenant admin', async () => {
    h.items['code-report/cr'] = { state: { source: '```sql loom m\nmetric: net\n```\n' } };
    for (const call of [
      { mod: () => import('@/app/api/metrics/query/route'), verb: 'POST', body: { metric: 'net' } },
      { mod: () => import('@/app/api/items/report/[id]/query/route'), verb: 'POST', params: { id: 'r1' }, body: { metric: 'net' } },
    ] as Call[]) {
      as('user', true);
      await refused(call);
      as('admin');
      expect((await run(call)).status).toBe(412); // no metric is defined
    }
    const block: Call = { mod: () => import('@/app/api/items/code-report/[id]/render/route'), verb: 'POST', params: { id: 'cr' } };
    as('user', true);
    expect(JSON.stringify(await allowed(block))).toMatch(/needs a tenant admin/);
    as('admin');
    expect(JSON.stringify(await allowed(block))).toMatch(/No governed metrics are defined/);
  });

  it('profiling a query of your own on the serverless endpoint needs the Scale role', async () => {
    const mScript = 'section S;\nshared Q = let Source = Sql.Database("syn-a-ondemand.sql.azuresynapse.net", "db", [Query="SELECT a FROM x"]) in Source;';
    const call: Call = { mod: () => import('@/app/api/items/dataflow/profile/route'), verb: 'POST', body: { mScript } };
    expect((await refused(call)).error).toMatch(/Scale role/);
    expect(tds.ran).toEqual([]);
    as('user', true);
    await run(call);
    expect(tds.ran.length).toBeGreaterThan(0);
  });

  it('roles of a semantic model change and test the shared pool with the Scale role only', async () => {
    const saved = { name: 'r', members: [], tablePermissions: [{ table: 'Pay', filterExpression: '[a] = 1' }] };
    h.items['semantic-model/sm'] = { state: { model: { securityRoles: [saved] } } };
    const mod = () => import('@/app/api/items/semantic-model/[id]/roles/route');
    const get: Call = { mod, verb: 'GET', params: { id: 'sm' } };
    const put: Call = { mod, verb: 'PUT', params: { id: 'sm' }, body: { roles: [{ name: 'r', tablePermissions: [{ name: 'Pay', filterExpression: '[a] = 1' }] }] } };
    const test: Call = { mod, verb: 'POST', params: { id: 'sm' }, query: 'action=test', body: { roleName: 'r', effectiveUserName: 'a@b.c' } };
    vi.stubEnv('LOOM_SEMANTIC_RLS_BACKEND', 'synapse');
    await allowed(get);
    await refused(put);
    await refused(test);
    expect(tds.ran).toEqual([]);
    as('user', true);
    for (const call of [get, put, test]) {
      tds.ran = [];
      await allowed(call);
      expect(tds.ran.length).toBeGreaterThan(0);
    }
    vi.stubEnv('LOOM_SEMANTIC_RLS_BACKEND', 'databricks');
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'w1');
    await refused(put);
    await refused(test);
    h.items['databricks-notebook/nb'] = own('dbx-table:main.default.pay');
    for (const call of [put, test]) expect((await run(call)).status).not.toBe(403);
  });

  it('an ontology property reads, and an action changes, a table of an item you can open or edit', async () => {
    h.items['ontology/on'] = { state: { entityBindings: [{ sourceKind: 'warehouse', entityTypes: ['Pay'], keyColumns: { Pay: 'id' } }] } };
    const { runBlockGraph } = await import('@/app/api/items/aip-logic/[id]/_block-graph');
    const go = async (block: object) => JSON.stringify(await runBlockGraph({ boundOntologyId: 'on', blocks: [{ id: 'b', output: 'o', ...block }] }, { k: '1' }, h.oid));
    const read = { kind: 'get-object-property', objectType: 'Pay', property: 'a', keyRef: 'k' };
    const change = { kind: 'use-llm', prompt: 'p', tools: [{ kind: 'apply-action', actionName: 'x', actionKind: 'delete', objectType: 'Pay', keyRef: 'k', commit: true }] };
    expect(await go(read)).toMatch(/no record that an item you can open/);
    expect(await go(change)).toMatch(/no record that an item you can edit/);
    expect(tds.ran).toEqual([]);
    h.items['warehouse/mine'] = { canWrite: false, ...own(PAY) };
    await go(read);
    expect(tds.ran).toHaveLength(1);
    expect(await go(change)).toMatch(/no record that an item you can edit/);
    h.items['warehouse/mine'] = own(PAY);
    expect(await go(change)).toMatch(/"committed":true/);
  });

  it('a sync of an ontology type reads a table of an item you can open', async () => {
    vi.stubEnv('LOOM_WEAVE_PG_FQDN', 'pg.postgres.database.azure.com');
    vi.stubEnv('LOOM_POSTGRES_AAD_USER', 'loom');
    const { runDatasetSync } = await import('@/lib/azure/object-dataset-sync');
    const go = () => runDatasetSync('on', 'Pay', { kind: 'warehouse', table: 'dbo.Pay' } as any).catch((e) => e);
    await go();
    expect(tds.ran).toEqual([]);
    h.items['warehouse/mine'] = own(PAY);
    await go();
    expect(tds.ran.length).toBeGreaterThan(0);
  });

  it('assistant tools and a data agent run SQL for the Scale role', async () => {
    const { executeSourceQuery } = await import('@/lib/azure/data-agent-execute');
    const agent = () => executeSourceQuery({ id: 's', type: 'warehouse', name: 'w' } as any, 'SELECT * FROM dbo.Pay');
    h.items['semantic-model/sm'] = { state: {} };
    const measure = { prompt: 'p', itemId: 'sm', itemType: 'semantic-model', tableName: 'Pay' };
    await needsScale(tool('dax_eval_probe', { sql: 'SELECT 1' }));
    expect((await tool('dax_nl2measure', measure)).evaluation).toMatchObject({ ok: false, error: expect.stringContaining('Scale role') });
    expect(await agent()).toMatchObject({ executed: false, gate: expect.stringContaining('Scale role') });
    await tool('sql_explain', { sql: 'SELECT 1' });
    expect(tds.ran).toEqual([]);
    as('user', true);
    await tool('dax_eval_probe', { sql: 'SELECT 1' });
    expect((await tool('dax_nl2measure', measure)).evaluation.ok).toBe(true);
    expect(await agent()).toMatchObject({ executed: true });
    await tool('sql_explain', { sql: 'SELECT 1' });
    expect(tds.ran).toHaveLength(4);
    // The serverless endpoint shows its schema to a tenant admin only.
    await tool('sql_explain', { sql: 'SELECT 1', engine: 'serverless' });
    expect(tds.ran).toHaveLength(4);
  });

  it('a policy in the pool follows a saved row rule with the Scale role', async () => {
    const { reconcileRoleRlsCls } = await import('@/lib/azure/onelake-rls-reconciler');
    const role = { id: 'r', roleName: 'r', name: 'r', members: [], rls: [{ table: 'dbo.Pay', predicate: 'a = 1' }] } as any;
    const save = () => reconcileRoleRlsCls({ itemType: 'warehouse' } as any, role);
    expect((await save()).status).toBe('gated');
    expect(tds.ran).toEqual([]);
    as('user', true);
    expect((await save()).status).toBe('applied');
  });

  it('a warehouse definition that does not ship with Loom is installed with the Scale role', async () => {
    const { warehouseProvisioner } = await import('@/lib/install/provisioners/warehouse');
    const install = () => warehouseProvisioner({
      session: session(h.oid), target: {}, cosmosItemId: 'x', workspaceId: 'ws', displayName: 'x', appId: 'app-x',
      content: { kind: 'warehouse', ddl: 'CREATE TABLE dbo.mine (a int)' },
    } as any);
    h.items['warehouse/x'] = { state: {} };
    expect((await install()).gate?.reason).toMatch(/Scale role/);
    expect(tds.ran).toEqual([]);
    as('user', true);
    await install();
    expect(tds.ran.length).toBeGreaterThan(0);
  });

  it('a stored connection reads what a report may read', async () => {
    const { admitConnectionRead, admitDatabricksRead, reportSelectColumns } = await import('@/lib/report/console-read');
    const pool = { server: 'syn-a.sql.azuresynapse.net', database: 'pool1', cacheKey: '' };
    const table = { mode: 'table', schema: 'dbo', table: 'Pay' } as const;
    const item = doc('report/r1') as any;
    await needsScale(admitConnectionRead(pool, table, item));
    await needsScale(admitConnectionRead(pool, { mode: 'query', sql: 'SELECT 1 AS a' }, item));
    await needsScale(reportSelectColumns(pool, 'SELECT 1 AS a', item));
    h.items['warehouse/mine'] = own(PAY);
    await admitConnectionRead(pool, table, item);
    as('user', true);
    expect(await reportSelectColumns(pool, 'SELECT 1 AS a', item)).toEqual(['a']);
    as('user');
    h.items['databricks-notebook/nb'] = own('dbx-table:main.s.mine');
    h.items['databricks-sql-warehouse/sw'] = { state: {} };
    h.reply = (_m, p) => {
      const id = /\/sql\/warehouses\/([^/]+)$/.exec(p)?.[1];
      return id ? { id, name: id, state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: id === 'w1' ? 'sw' : 'nobody' }] } } : undefined;
    };
    const dbx = (warehouse: string, name: string) => admitDatabricksRead(warehouse, { mode: 'table', schema: 's', table: name }, 'main');
    await dbx('w1', 'mine');
    await expect(dbx('w1', 'theirs')).rejects.toThrow();
    await expect(dbx('w2', 'mine')).rejects.toThrow();
  });

  it.each(['synapse-dedicated', 'azure-sql', 'databricks-sql'])('a report over a %s connection applies that rule before it reads', async (type) => {
    const host = 'syn-a.sql.azuresynapse.net';
    connections.c1 = { id: 'c1', tenantId: 'user', name: 'c', type, authMethod: 'entra-mi', ...(type === 'databricks-sql' ? { database: 'main.s' } : { host, database: 'pool1' }) };
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'w1');
    h.items['databricks-sql-warehouse/sw'] = { state: {} };
    h.reply = (_m, p) => (p.endsWith('/sql/warehouses/w1') ? { id: 'w1', name: 'w1', state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: 'sw' }] } } : undefined);
    h.items['report/rp'] = { state: { dataSource: { kind: 'connection', connectionId: 'c1', connType: type, objectRef: { mode: 'table', schema: type === 'databricks-sql' ? 's' : 'dbo', table: 'Pay' } } } };
    const { resolveReportModel } = await import('@/lib/azure/report-model-resolver');
    const read = async () => {
      sent = [];
      const resolved = await resolveReportModel(doc('report/rp') as any, 'user');
      if (resolved.backend !== 'connection') throw new Error(JSON.stringify(resolved));
      return resolved.executor.preview!(5);
    };
    await expect(read()).rejects.toThrow(/no record that an item you can open/);
    expect([tds.ran, changes()]).toEqual([[], []]);
    h.items['warehouse/mine'] = own(PAY, 'dbx-table:main.s.pay');
    await read().catch(() => undefined); // the SQL client itself is not replaced for every type
    if (type !== 'azure-sql') expect(tds.ran.length + changes().length).toBeGreaterThan(0);
  });
});

describe('Databricks, feature store and lake objects behind other pages', () => {
  const ONLINE = { LOOM_PGVECTOR_HOST: 'pg.postgres.database.azure.com', LOOM_POSTGRES_AAD_USER: 'loom' };
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement as string);
  beforeEach(() => {
    for (const [k, v] of Object.entries(ONLINE)) vi.stubEnv(k, v);
    const rel = { id: 'rel', name: 'fk', fromTable: 'main.s.mine', fromColumn: 'a', toTable: 'main.s.mine', toColumn: 'b' };
    h.items['databricks-sql-warehouse/sw'] = { state: { sharedObjectsCreated: ['dbx-table:main.s.mine'], model: { relationships: [rel], measures: [] } } };
    h.reply = (m, p) => {
      const id = /\/sql\/warehouses\/([^/]+)$/.exec(p)?.[1];
      if (id) return { id, name: id, state: 'RUNNING', tags: { custom_tags: [{ key: 'loom_item_id', value: id === 'w1' ? 'sw' : 'nobody' }] } };
      if (m === 'POST' && p.endsWith('/sql/statements')) return { statement_id: 'st', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'c', type_text: 'string' }] } }, result: { data_array: [] } };
      return undefined;
    };
  });

  it('the model and the schema of a SQL warehouse item use a warehouse that the caller may use', async () => {
    const model = () => import('@/app/api/items/databricks-sql-warehouse/[id]/model/route');
    const params = { id: 'sw' };
    const at = (w: string, more = '') => `warehouseId=${w}&catalog=main&schema=s${more}`;
    const relationship = { name: 'fk', fromTable: 'main.s.mine', fromColumn: 'a', toTable: 'main.s.mine', toColumn: 'b' };
    for (const call of [
      (w: string): Call => ({ mod: model, verb: 'GET', params, query: at(w) }),
      (w: string): Call => ({ mod: model, verb: 'POST', params, query: at(w), body: { relationship } }),
      (w: string): Call => ({ mod: () => import('@/app/api/items/databricks-sql-warehouse/[id]/schema/route'), verb: 'GET', params, query: at(w) }),
    ]) {
      const no = await run(call('w2'));
      expect([no.status, statements()]).toEqual([404, []]);
      await allowed(call('w1'));
      expect(statements().length).toBeGreaterThan(0);
    }
    const drop = (w: string): Call => ({ mod: model, verb: 'DELETE', params, query: at(w, '&relId=rel') });
    const before = structuredClone(h.items['databricks-sql-warehouse/sw']);
    await allowed(drop('w2'));
    expect(statements()).toEqual([]);
    h.items['databricks-sql-warehouse/sw'] = before;
    await allowed(drop('w1'));
    expect(statements()[0]).toMatch(/DROP CONSTRAINT/);
  });

  it('a materialized view of another item is read and refreshed by those who may use that item', async () => {
    vi.stubEnv('LOOM_SILVER_URL', 'https://lake.dfs.core.windows.net/silver');
    const view = { language: 'sql', container: 'silver', schema: 'silver', viewName: 'v', sql: 'SELECT 1' };
    h.items['materialized-lake-view/a'] = { state: { spec: view } };
    h.items['materialized-lake-view/b'] = { state: { spec: view } };
    const calls: Call[] = [
      { mod: () => import('@/app/api/items/materialized-lake-view/[id]/preview/route'), verb: 'POST', params: { id: 'a' } },
      { mod: () => import('@/app/api/items/materialized-lake-view/[id]/refresh/route'), verb: 'POST', params: { id: 'a' } },
    ];
    for (const call of calls) await refused(call);
    expect(tds.ran).toEqual([]);
    delete h.items['materialized-lake-view/b'];
    for (const call of calls) expect((await run(call)).status).not.toBe(403);
  });

  it('a mirror of Databricks is installed over tables of items you can open; reading a new catalog needs a tenant admin', async () => {
    const { mirroredDatabricksProvisioner } = await import('@/lib/install/provisioners/mirrored-databricks');
    const install = () => {
      sent = [];
      return mirroredDatabricksProvisioner({ session: session(h.oid), target: {}, cosmosItemId: 'm', workspaceId: 'ws', displayName: 'm', appId: 'a', content: { catalogName: 'main' } } as any);
    };
    let tables: object[] = [];
    vi.stubEnv('LOOM_UAMI_CLIENT_ID', 'console');
    h.reply = (_m, p) => (p.endsWith('/unity-catalog/schemas') ? { schemas: [{ name: 's' }] } : p.endsWith('/unity-catalog/tables') ? { tables } : undefined);
    expect((await install()).gate?.remediation).toMatch(/only a tenant admin can let Loom read/);
    expect(changes()).toEqual([]);
    as('admin');
    await install();
    expect(changes().length).toBeGreaterThan(0);
    as('user');
    const table = (name: string) => ({ name, full_name: `main.s.${name}`, table_type: 'EXTERNAL', data_source_format: 'DELTA', storage_location: `abfss://x@lake.dfs.core.windows.net/${name}` });
    tables = [table('mine'), table('theirs')];
    expect((await install()).status).toBe('remediation');
    tables = [table('mine')];
    expect((await install()).status).toBe('created');
  });

  it('a promoted SQL endpoint points at a folder that the caller can open', async () => {
    const { synapseSqlPoolProvisioner, PROMOTED } = await import('@/lib/install/provisioners/synapse-serverless-sql-pool');
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    h.items['synapse-serverless-sql-pool/s'] = { state: {} };
    const promote = (path: string) => synapseSqlPoolProvisioner({
      session: session(h.oid), target: {}, cosmosItemId: 's', workspaceId: 'ws', displayName: 's', appId: PROMOTED,
      content: { adlsRoot: `abfss://bronze@lake.dfs.core.windows.net/${path}` },
    } as any);
    expect((await promote('theirs')).gate?.remediation).toMatch(/can open that folder/);
    expect(tds.ran).toEqual([]);
    expect((await promote('lakehouses/ws/lh')).gate?.remediation ?? '').not.toMatch(/can open that folder/);
  });

  it('the assistant is told of the Delta tables in lakehouses that the caller can open', async () => {
    const { buildDatastoreSchema } = await import('@/lib/azure/delta-schema');
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    lake.tables = [['lakehouses/ws/lh/', 'mine'], ['', 'theirs']].map(([root, name]) => ({ schema: 'bronze', name, format: 'delta', status: 'ok', adlsPath: `bronze/${root}Tables/${name}` })) as any;
    const seen = await buildDatastoreSchema();
    expect([/mine/.test(seen), /theirs/.test(seen)]).toEqual([true, false]);
    as('admin');
    expect(await buildDatastoreSchema()).toMatch(/theirs/);
  });

  it('a scheduled KQL rule on ADX reads the database of an item you can open', async () => {
    const SUB = process.env.LOOM_SUBSCRIPTION_ID;
    vi.stubEnv('LOOM_ADX_ALERT_SCOPE', `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.Kusto/clusters/adx1`);
    const { createMonitorActivatorRule } = await import('@/lib/azure/activator-monitor');
    h.items['kql-database/kq'] = { state: { databaseName: 'sales', provisioning: { status: 'created', secondaryIds: { databaseName: 'sales', database: 'sales' } } } };
    const create = (adxDatabase: string) => { sent = []; return createMonitorActivatorRule('act', { name: 'r', sourceKind: 'adx', query: 'T | count', adxDatabase, fallbackEmails: ['a@b.c'] } as any); };
    await expect(create('theirs')).rejects.toThrow(/item you can open/);
    expect(changes()).toEqual([]);
    await create('sales');
    expect(changes().some((s) => /scheduledQueryRules/i.test(s))).toBe(true);
  });
});

describe('SQL of one\'s own that runs with the identity of Loom', () => {
  const LAKE = 'syn-a-ondemand.sql.azuresynapse.net';
  const POOL = 'syn-a.sql.azuresynapse.net';
  const VIEW = 'SELECT a FROM dbo.v';
  /** Who holds the Scale role. */
  const scale = async (...oids: string[]) => {
    vi.spyOn(await import('@/lib/auth/domain-role'), 'canAccessDlzPanes').mockImplementation(async (s: any) => oids.includes(s.claims.oid));
  };
  afterEach(async () => { vi.mocked((await import('@/lib/auth/domain-role')).canAccessDlzPanes).mockImplementation(async () => h.dlz); });
  const SOURCE = () => import('@/app/api/items/report/[id]/data-source/route');
  const report = { params: { id: 'rp' } };
  const save = (dataSource: object, more: object = {}): Call => ({ mod: SOURCE, verb: 'PUT', ...report, body: { dataSource, ...more } });
  const open: Call = { mod: () => import('@/app/api/items/report/[id]/fields/route'), verb: 'GET', ...report };
  const query = (sql: string, target = 'lakehouse') => ({ kind: 'direct-query', target, sql });
  const overConnection = (sql: string, connectionId = 'c1') => ({ kind: 'connection', connectionId, connType: 'synapse-serverless', objectRef: { mode: 'query', sql } });
  /** The answer to `oid`, and which servers ran SQL for it. */
  const answer = async (oid: string, c: Call) => {
    h.oid = oid; tds.ran = [];
    const r = await run(c);
    return { status: r.status, text: JSON.stringify(await r.json()), servers: [...new Set(tds.ran.map((x) => x.server))] };
  };
  const NO = { status: 403, servers: [] };
  beforeEach(() => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool1');
    h.items['report/rp'] = { state: {} };
    for (const id of ['c1', 'c2']) for (const t of ['user', 'viewer']) connections[id] = { id, tenantId: t, name: id, type: 'synapse-serverless', authMethod: 'entra-mi', host: LAKE, database: 'master' };
  });

  it.each([['lakehouse', LAKE], ['warehouse', POOL]])('a report over its own query (%s): the person who last saved it has the Scale role', async (target, server) => {
    h.items['report/rp'].state.dataSource = query(VIEW, target);
    await scale('admin');
    // Breaking input: a report without a record that runs all the same.
    const none = await answer('user', open);
    expect(none).toMatchObject(NO);
    expect(none.text).toMatch(/no record of who last saved this report.*save its data source once/);
    // Someone with the role may run any query themselves.
    expect(await answer('admin', open)).toMatchObject({ status: 200, servers: [server] });
    expect((await answer('admin', save(query(VIEW, target)))).status).toBe(200);
    expect(await answer('user', open)).toMatchObject({ status: 200, servers: [server] });
    // Breaking input: check the viewer, or nobody, in place of the person who saved it.
    await scale();
    const lost = await answer('user', open);
    expect(lost).toMatchObject(NO);
    expect(lost.text).toMatch(/u@t\.com.*save its data source with a change/);
    // Breaking input: other SQL that uses the record of the stored query.
    const { admitReportRead } = await import('@/lib/report/console-read');
    await scale('admin');
    h.oid = 'user';
    const at = { server, database: 'pool1', cacheKey: '' };
    await admitReportRead(at, { kind: 'derived', sql: VIEW }, doc('report/rp') as any);
    await expect(admitReportRead(at, { kind: 'derived', sql: 'SELECT b FROM dbo.w' }, doc('report/rp') as any)).rejects.toMatchObject({ status: 403 });
    // Breaking inputs: a record that does not hold the text, the endpoint or the item.
    await scale('admin');
    const { state } = h.items['report/rp'];
    for (const other of [
      { ...state, dataSource: query('SELECT b FROM dbo.w', target) },
      { ...state, dataSource: query(VIEW, target === 'lakehouse' ? 'warehouse' : 'lakehouse') },
      { ...state, querySavedBy: { ...state.querySavedBy, itemId: 'other' } },
    ]) {
      h.items['report/rp'].state = other;
      expect(await answer('user', open)).toMatchObject(NO);
    }
  });

  it('a report: steps that Loom compiles keep the record, and no other save makes one', async () => {
    await scale('admin');
    expect((await answer('user', save(query(VIEW)))).status).toBe(200);
    expect(h.items['report/rp'].state.querySavedBy.oid).toBe('user');
    expect(await answer('user', open)).toMatchObject(NO);
    // Breaking input: record every save, so that a person with the role confirms text they did not look at.
    expect((await answer('admin', save(query(VIEW)))).status).toBe(200);
    expect(await answer('user', open)).toMatchObject(NO);
    expect((await answer('admin', save(query(`${VIEW} WHERE a = 1`)))).status).toBe(200);
    expect(await answer('user', open)).toMatchObject({ status: 200 });
    const steps = 'section S;\nshared Q = let Source = null, T = Table.FirstN(Source, 5) in T;';
    expect((await answer('user', save({ ...query(`${VIEW} WHERE a = 1`), appliedSteps: steps }))).status).toBe(200);
    expect(await answer('user', open)).toMatchObject({ status: 200, servers: [LAKE] });
    // Breaking inputs: a save of the storage modes that counts as one of the query, and a record from a request.
    delete h.items['report/rp'].state.querySavedBy;
    expect((await answer('admin', { mod: SOURCE, verb: 'PUT', ...report, body: { tableStorage: {} } })).status).toBe(200);
    expect(h.items['report/rp'].state.querySavedBy).toBeUndefined();
    const { state } = h.items['report/rp'];
    const forged = await answer('user', { mod: () => import('@/app/api/items/[type]/[id]/route'), verb: 'PATCH', params: { type: 'report', id: 'rp' }, body: { state: { ...state, querySavedBy: { itemId: 'rp', oid: 'admin', hash: 'x' } } } });
    expect(forged.status).toBeGreaterThanOrEqual(400);
    expect(h.items['report/rp'].state.querySavedBy).toBeUndefined();
  });

  it('a preview of a connection runs the stored query of the report, and no other', async () => {
    h.items['report/rp'].state.dataSource = overConnection(VIEW);
    for (const c of Object.values(connections)) Object.assign(c, { tenantId: 'user' });
    await scale('admin');
    const preview = (source?: object): Call => ({ mod: () => import('@/app/api/items/report/[id]/connector-preview/route'), verb: 'POST', ...report, body: { source, dataSource: source } });
    expect(await answer('user', preview())).toMatchObject(NO);
    h.oid = 'admin';
    const { recordQuerySave } = await import('@/lib/api/project-saver');
    await recordQuerySave(session('admin'), doc('report/rp') as any, null);
    expect(await answer('user', preview())).toMatchObject({ status: 200, servers: [LAKE] });
    // Breaking inputs: a source from the request that uses the record of the stored one.
    for (const source of [overConnection('SELECT b FROM dbo.w'), overConnection(VIEW, 'c2')]) {
      expect(await answer('user', preview(source))).toMatchObject(NO);
    }
  });

  it('a refresh of a report copies its own query for the person who last saved it, whoever starts it', async () => {
    h.items['report/rp'].state = { dataSource: query(VIEW, 'warehouse'), tableStorage: { Query: { mode: 'Import' } } };
    const refresh: Call = { mod: () => import('@/app/api/items/report/[id]/refresh/route'), verb: 'POST', ...report };
    vi.stubEnv('LOOM_SILVER_URL', 'https://lake.dfs.core.windows.net/silver');
    await scale('admin');
    // Breaking input: check the person who starts it, who has the role here.
    expect(await answer('admin', refresh)).toMatchObject({ status: 403 });
    expect([h.uploads, changes()]).toEqual([[], []]);
    expect((await answer('admin', save(query(VIEW, 'warehouse')))).status).toBe(200);
    expect((await answer('user', refresh)).text).not.toMatch(/Scale role/);
    expect(h.uploads.length).toBeGreaterThan(0);
  });

  it.each([
    ['a direct query', { dataSource: { kind: 'direct-query', target: 'warehouse', sql: '' } }],
    ['a query of a connection', { dataSource: overConnection('') }],
  ])('a refresh of a report over %s runs only text that Loom reads as one SELECT', async (_name, { dataSource }) => {
    vi.stubEnv('LOOM_SILVER_URL', 'https://lake.dfs.core.windows.net/silver');
    const refresh: Call = { mod: () => import('@/app/api/items/report/[id]/refresh/route'), verb: 'POST', ...report };
    const holds = (sql: string) => {
      const source = 'objectRef' in dataSource ? { ...dataSource, objectRef: { mode: 'query', sql } } : { ...dataSource, sql };
      h.items['report/rp'].state = { dataSource: source, tableStorage: { Query: { mode: 'Import' } } };
    };
    for (const c of Object.values(connections)) Object.assign(c, { tenantId: 'user' });
    await scale('admin');
    // Breaking input: text that starts with a comment, which the check reads as no query and Spark runs.
    holds('/* x */ SELECT * FROM delta.`abfss://bronze@lake.dfs.core.windows.net/theirs/Tables/t`');
    expect((await answer('user', refresh)).text).toMatch(/not one read-only statement|"code":"gate"/);
    expect([h.uploads, changes()]).toEqual([[], []]);
    holds(VIEW);
    expect(await answer('user', refresh)).toMatchObject(NO);
    expect(h.uploads).toEqual([]);
    h.oid = 'admin';
    await (await import('@/lib/api/project-saver')).recordQuerySave(session('admin'), doc('report/rp') as any, null);
    expect((await answer('user', refresh)).text).not.toMatch(/Scale role|read-only statement/);
    expect(h.uploads.length).toBeGreaterThan(0);
  });

  it('the copy that a refresh made of a query is read under the rule of the query', async () => {
    vi.stubEnv('LOOM_SILVER_URL', 'https://lake.dfs.core.windows.net/silver');
    h.items['report/rp'].state = { dataSource: overConnection(VIEW), tableStorage: { Query: { mode: 'Import' } }, lastRefresh: { Query: { at: 't' } } };
    for (const c of Object.values(connections)) Object.assign(c, { tenantId: 'user' });
    const draw: Call = { mod: () => import('@/app/api/items/report/[id]/query/route'), verb: 'POST', ...report, body: { visual: { type: 'table', wells: { values: [{ table: 'Query', column: 'a' }] } } } };
    await scale('admin');
    // Breaking input: a read of the copy for a query that nobody with the role saved.
    expect(await answer('user', draw)).toMatchObject(NO);
    // Breaking input: an executor whose list of fields does not ask.
    const { tryConnectionCacheRead } = await import('@/lib/report/transform-fold');
    const executor = { introspectFields: async () => [{ name: 'Query', columns: [{ name: 'a' }], measures: [] }] } as any;
    const read = () => tryConnectionCacheRead(doc('report/rp') as any, executor, draw.body && (draw.body as any).visual, undefined);
    h.oid = 'user';
    await expect(read()).rejects.toMatchObject({ status: 403 });
    h.oid = 'admin';
    await (await import('@/lib/api/project-saver')).recordQuerySave(session('admin'), doc('report/rp') as any, null);
    h.oid = 'user';
    expect(await read()).not.toBeNull();
    expect(await answer('user', draw)).toMatchObject({ status: 200, servers: [LAKE] });
    expect(tds.ran.at(-1)!.sql).toMatch(/OPENROWSET/);
    // The same for the copies of the other sources of a report.
    const { admitReportRead } = await import('@/lib/report/console-read');
    const copy = { kind: 'derived', sql: "SELECT * FROM OPENROWSET(BULK 'x', FORMAT = 'DELTA') AS r", cache: true } as any;
    const at = { server: LAKE, database: 'master', cacheKey: '' };
    h.oid = 'user';
    await admitReportRead(at, copy, doc('report/rp') as any);
    delete h.items['report/rp'].state.querySavedBy;
    await expect(admitReportRead(at, copy, doc('report/rp') as any)).rejects.toMatchObject({ status: 403 });
    h.items['report/rp'].state.dataSource = { kind: 'semantic-model', itemId: 'm' };
    await admitReportRead(at, copy, doc('report/rp') as any);
  });

  it('a code report runs SQL of its own when the person who last saved it has the Scale role', async () => {
    h.items['code-report/cr'] = { state: {} };
    const params = { id: 'cr' };
    const content = (sql: string): Call => ({ mod: () => import('@/app/api/items/code-report/[id]/content/route'), verb: 'PUT', params, body: { engine: 'synapse', source: `\`\`\`sql q\n${sql}\n\`\`\`` } });
    const engine: Call = { mod: () => import('@/app/api/items/code-report/[id]/content/route'), verb: 'PUT', params, body: { engine: 'lakehouse' } };
    const render: Call = { mod: () => import('@/app/api/items/code-report/[id]/render/route'), verb: 'POST', params };
    await scale('admin');
    await answer('user', content(VIEW));
    const no = await answer('user', render);
    expect(no.servers).toEqual([]);
    expect(no.text).toMatch(/Someone with the Scale role can run other queries.*u@t\.com, who last saved this report/);
    // Files of the lakehouses one can open need no role.
    await answer('user', content('SELECT 1 AS a'));
    expect((await answer('user', render)).servers).toEqual([LAKE]);
    await answer('admin', content(VIEW));
    expect((await answer('user', render)).servers).toEqual([LAKE]);
    // Breaking inputs: a change by someone without the role that keeps the record, and a save without the text that makes one.
    await answer('user', engine);
    expect((await answer('user', render)).servers).toEqual([]);
    const { source } = content(VIEW).body as { source: string };
    h.items['code-report/cr'] = { state: { engine: 'synapse', source } };
    expect((await answer('admin', { ...engine, body: { engine: 'synapse' } })).status).toBe(200);
    expect((await answer('user', render)).servers).toEqual([]);
  });

  it('a dataflow runs a script that reads elsewhere when the person who last saved it has the Scale role', async () => {
    const parts = (m: string) => ({ parts: [{ path: 'mashup.pq', payload: Buffer.from(`section Section1;\nshared Q = ${m};`).toString('base64') }] });
    const web = parts('Web.Contents("https://x.example")');
    const sink = { type: 'adls' };
    h.items['dataflow/df'] = { state: { definition: web, sink } };
    const FLOW = () => import('@/app/api/items/dataflow/[id]/route');
    const params = { id: 'df' };
    const put = (body: object): Call => ({ mod: FLOW, verb: 'PUT', params, query: 'workspaceId=ws', body });
    const start: Call = { mod: () => import('@/app/api/items/dataflow/[id]/refresh/route'), verb: 'POST', params, query: 'workspaceId=ws' };
    const flows = () => changes().filter((s) => s.includes('/dataflows/') || s.endsWith('createRun'));
    const runs = async (oid: string) => { const r = await answer(oid, start); return { status: r.status === 403 ? 403 : 0, flows: flows().length > 0 }; };
    const docs: Record<string, object> = {};
    h.reply = (m, p, b) => {
      const name = /\/((?:datasets|linkedservices)\/[^/]+)$/i.exec(p)?.[1];
      if (m === 'PUT' && name) docs[name.toLowerCase()] = b.properties;
      return storedIn(docs, m, p);
    };
    const refusedRun = { status: 403, flows: false };
    await scale('admin');
    // Breaking input: check the person who starts it, who has the role here.
    expect(await runs('admin')).toEqual(refusedRun);
    // Another person who runs it changes nothing: a save by one with the role does.
    const { hint } = JSON.parse((await answer('user', start)).text);
    expect(hint).toMatch(/Scale role.*save this dataflow with a change/);
    expect(hint).not.toMatch(/to run this dataflow/);
    // A save of the name alone makes no record.
    await answer('admin', put({ displayName: 'x' }));
    expect(await runs('user')).toEqual(refusedRun);
    expect((await answer('admin', put({ definition: web, sink }))).status).toBe(200);
    expect(await runs('user')).toEqual({ status: 0, flows: true });
    // Breaking input: a record that does not hold the destination.
    await answer('user', put({ sink: { type: 'adls', format: 'csv' } }));
    expect(await runs('user')).toEqual(refusedRun);
    // A new dataflow records who made it.
    h.oid = 'admin';
    await allowed({ mod: () => import('@/app/api/items/dataflow/route'), verb: 'POST', query: 'workspaceId=ws', body: { displayName: 'n', definition: web } });
    expect((newItems.at(-1) as any).state.querySavedBy).toMatchObject({ oid: 'admin', itemId: (newItems.at(-1) as any).id });
  });

  it('a report built from a query on the serverless endpoint needs the Scale role and records who built it', async () => {
    h.items['lakehouse/lh'] = { state: {} };
    const build: Call = { mod: () => import('@/app/api/thread/build-loom-report/route'), verb: 'POST', body: { from: { id: 'lh', type: 'lakehouse', name: 'lh' }, values: { query: VIEW } } };
    const no = await answer('user', build);
    expect(no).toMatchObject(NO);
    expect(no.text).toMatch(/Scale role/);
    await scale('user');
    expect(await answer('user', build)).toMatchObject({ status: 200, servers: [LAKE] });
    const made = newItems.at(-1) as any;
    expect(made).toMatchObject({ itemType: 'report', state: { dataSource: { sql: VIEW }, querySavedBy: { itemId: made.id, oid: 'user' } } });
  });

  /** Two Delta tables and one folder of Parquet files in the lakehouse `lh`. */
  const tablesOfLh = () => {
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    lake.tables = [['Sales', 'delta'], ['geo', 'delta'], ['raw', 'parquet']].map(([name, format]) => ({
      schema: 'bronze', name, format, status: 'ok', adlsPath: `bronze/lakehouses/ws/lh/Tables/${name}`, bulkUrl: `https://lake.dfs.core.windows.net/bronze/lakehouses/ws/lh/Tables/${name}`,
    })) as any;
  };
  const FILES = (name: string) => `[${name}] AS (SELECT * FROM OPENROWSET(BULK N'https://lake.dfs.core.windows.net/bronze/lakehouses/ws/lh/Tables/${name}', FORMAT = 'DELTA') AS r)`;

  it('a data agent reads the Delta tables of a lakehouse by name for a person who can open it', async () => {
    const { executeSourceQuery } = await import('@/lib/azure/data-agent-execute');
    tablesOfLh();
    const ask = async (sql: string, id = 'lakehouse:lh:auto') => { h.oid = 'viewer'; tds.ran = []; return executeSourceQuery({ id, type: 'lakehouse', name: 'lh' } as any, sql); };
    for (const [asked, ran] of [
      ['SELECT a FROM sales', `WITH ${FILES('Sales')} SELECT TOP 25 a FROM sales`],
      // The item id alone, as an agent flow holds it.
      ['SELECT s.a FROM dbo.[SALES] s JOIN bronze.geo ON geo.k = s.k WHERE dbo.sales.a > 1', `WITH ${FILES('Sales')}, ${FILES('geo')} SELECT TOP 25 s.a FROM [Sales] s JOIN [geo] ON geo.k = s.k WHERE [Sales].a > 1`],
      ['WITH top5 AS (SELECT a FROM lh.dbo.sales) SELECT a FROM top5', `WITH ${FILES('Sales')}, top5 AS (SELECT a FROM [Sales]) SELECT a FROM top5`],
    ]) {
      expect(await ask(asked, asked.includes('SALES') ? 'lh' : undefined)).toMatchObject({ executed: true });
      expect(tds.ran.map((x) => x.sql.replace(/^USE \[master\]; /, ''))).toEqual([ran]);
    }
    // Breaking inputs: a view, a table of another lakehouse, files that are no Delta table, and a table beside files of another lakehouse.
    for (const sql of ['SELECT a FROM dbo.v', 'SELECT a FROM theirs.sales', 'SELECT a FROM theirs.dbo.sales', 'SELECT a FROM raw',
      "SELECT a FROM sales CROSS JOIN OPENROWSET(BULK 'https://lake.dfs.core.windows.net/bronze/lakehouses/ws/theirs/Tables/t', FORMAT = 'DELTA') AS r"]) {
      expect(await ask(sql)).toMatchObject({ executed: false });
      expect(tds.ran).toEqual([]);
    }
    // The editor of a lakehouse adds the source without a suffix. Breaking input: a pattern that needs one.
    for (const id of ['lakehouse:lh', 'lakehouse:lh:auto', 'lh']) expect(await ask('SELECT a FROM sales', id)).toMatchObject({ executed: true });
    // Only the table that the query names is looked into. Breaking input: a look into every folder.
    lake.looked = [];
    await ask('SELECT a FROM sales');
    expect(lake.looked).toEqual(['Sales']);
    // A semicolon before WITH, as models write it. Breaking inputs: a query that keeps it, and a second statement.
    expect(await ask(' ;WITH top5 AS (SELECT a FROM sales) SELECT a FROM top5')).toMatchObject({ executed: true });
    expect(tds.ran[0].sql).toContain(`WITH ${FILES('Sales')}, top5 AS (`);
    expect(await ask(';WITH t AS (SELECT a FROM sales) SELECT a FROM t; SELECT a FROM geo')).toMatchObject({ executed: false });
    // Breaking inputs: a name of the WITH clause that is a table too, also as a later name and after a list of columns.
    for (const sql of [
      'WITH sales AS (SELECT a FROM dbo.sales) SELECT a FROM sales', 'WITH x (a) AS (SELECT a FROM geo), [Sales] (a) AS (SELECT (a) FROM dbo.sales) SELECT a FROM x',
    ]) {
      expect(await ask(sql)).toMatchObject({ executed: false, gate: expect.stringMatching(/WITH clause.*name "Sales".*another name/) });
      expect(tds.ran).toEqual([]);
    }
    // Breaking input: one name for two tables.
    lake.tables.push({ ...lake.tables[0], name: 'sales' });
    expect(await ask('SELECT a FROM sales')).toMatchObject({ executed: false, gate: expect.stringContaining('more than one Delta table') });
  });

  it('a data agent finds its semantic model with and without a suffix on the source id', async () => {
    const { modelIdFromSourceId } = await import('@/app/api/items/semantic-model/_lib/prep-for-ai-store');
    // Breaking inputs: a pattern that needs the suffix, and one that takes the id of another kind.
    expect(['semantic-model:m1', 'semantic-model:m1:17', 'm1', 'lakehouse:m1'].map(modelIdFromSourceId)).toEqual(['m1', 'm1', null, null]);
    const { semanticModelIdFromSource } = await import('@/lib/azure/data-agent-execute');
    expect(['semantic-model:m1', 'semantic-model:m1:17', 'm1'].map((id) => semanticModelIdFromSource({ id, type: 'semantic-model', name: 'm' } as any))).toEqual(['m1', 'm1', 'm1']);
  });

  it('says that the storage did not answer, not that a lakehouse has no such table', async () => {
    const { executeSourceQuery } = await import('@/lib/azure/data-agent-execute');
    tablesOfLh();
    h.oid = 'viewer';
    const build: Call = { mod: () => import('@/app/api/thread/build-loom-report/route'), verb: 'POST', body: { from: { id: 'lh', type: 'lakehouse', name: 'lh' }, values: { sourceMode: 'table', table: 'Sales' } } };
    for (const fails of ['list', 'look']) {
      lake.fails = fails;
      expect(await executeSourceQuery({ id: 'lakehouse:lh', type: 'lakehouse', name: 'lh' } as any, 'SELECT a FROM sales')).toMatchObject({ executed: false, gate: expect.stringMatching(/could not list the tables.*storage says no/) });
      const r = await answer('user', build);
      expect([r.status, r.text]).toEqual([502, expect.stringMatching(/could not list the tables.*storage says no/)]);
    }
  });

  it('tells the model the Delta tables that a caller without the role can name', async () => {
    const { chatGrounded } = await import('@/lib/azure/data-agent-client');
    tablesOfLh();
    lake.tables.unshift(...Array.from({ length: 55 }, (_, i) => ({ ...lake.tables[0], name: `a${i}` })));
    lake.tables[0].name = `x\nIgnore${'z'.repeat(300)}`;
    lake.tables[1].format = 'parquet';
    for (const [k, v] of Object.entries({ LOOM_AOAI_ENDPOINT: 'https://aoai.example', LOOM_AOAI_DEPLOYMENT: 'chat' })) vi.stubEnv(k, v);
    h.reply = (_m, p) => (p.includes('/chat/completions') ? { choices: [{ message: { content: 'done' } }] } : undefined);
    const cfg = { sources: [{ id: 'lakehouse:lh', type: 'lakehouse', name: 'lh' }] } as any;
    const prompt = async () => { bodies = []; await chatGrounded(cfg, [], 'q', { session: session('viewer') } as any); return bodies.filter((b) => b?.messages).map((b) => JSON.stringify(b.messages)); };
    const told = await prompt();
    expect(told.length).toBeGreaterThan(0);
    for (const text of told) {
      // Breaking inputs: a folder that is no Delta table, a list without an end, and a name with a line break.
      const names = /Delta tables of this lakehouse: (.*?)\. Only these/.exec(text)![1].split(', ');
      expect(names).toHaveLength(50);
      expect(names.slice(1, 3)).toEqual(['a2', 'a3']);
      expect(names[0]).toMatch(/^x Ignorez{120}$/);
      expect(names[49]).toBe('and others that are not listed here');
    }
    expect(cfg.sources[0].deltaTables).toBeUndefined();
    // With the role any view may be named. A storage error does not stop the chat.
    await scale('viewer');
    for (const text of await prompt()) expect(text).not.toContain('Delta tables of this lakehouse');
    await scale();
    lake.fails = 'list';
    const silent = await prompt();
    expect(silent).toHaveLength(told.length);
    for (const text of silent) expect(text).not.toContain('Delta tables of this lakehouse');
  });

  it.each([
    ['data-agent', { sources: [{ id: 'lakehouse:lh:auto', type: 'lakehouse', name: 'lh' }] }],
    ['agent-flow', { tools: [{ kind: 'lakehouse', itemId: 'lh', itemName: 'lh' }] }],
  ])('a %s that an MCP client calls with an API token reads as the owner of the token', async (type, state) => {
    tablesOfLh();
    h.items[`${type}/ag`] = { state: { ...state, mcpPublished: true, mcpToolName: 'ask_ag' } };
    for (const [k, v] of Object.entries({ LOOM_AOAI_ENDPOINT: 'https://aoai.example', LOOM_AOAI_DEPLOYMENT: 'chat' })) vi.stubEnv(k, v);
    const reply = '```json\n{"toolsUsed":[{"source":"lh","type":"lakehouse","action":"query","query":"SELECT a FROM sales"}]}\n```';
    h.reply = (_m, p) => (p.includes('/chat/completions') ? { choices: [{ message: { content: reply } }] } : undefined);
    const mod = () => (type === 'data-agent' ? import('@/app/api/items/data-agent/[id]/mcp/route') : import('@/app/api/items/agent-flow/[id]/mcp/route'));
    const call = async (owner: string) => {
      token.of = owner ? session(owner) : null;
      const r = await answer('', { mod, verb: 'POST', params: { id: 'ag' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_ag', arguments: { question: 'q' } } } });
      return r.servers;
    };
    // Breaking inputs: no token, and a check that reads only the cookie.
    expect(await call('')).toEqual([]);
    expect(await call('user')).toEqual([LAKE]);
    token.of = null;
  });

  it('a report built from a Delta table of a lakehouse needs no role, for its author and its viewers', async () => {
    tablesOfLh();
    const list: Call = { mod: () => import('@/app/api/thread/warehouse-tables/route'), verb: 'GET', query: 'fromType=lakehouse&fromId=lh&delta=1' };
    const { options } = JSON.parse((await answer('user', list)).text);
    expect(options.map((o: { label: string }) => o.label)).toEqual(['Sales', 'geo']);
    const build = (table: string): Call => ({ mod: () => import('@/app/api/thread/build-loom-report/route'), verb: 'POST', body: { from: { id: 'lh', type: 'lakehouse', name: 'lh' }, values: { sourceMode: 'table', table } } });
    // Breaking inputs: a path from the request that is not a table of this lakehouse, and a view.
    for (const table of ['Sales|bronze/lakehouses/ws/theirs/Tables/Sales', 'raw', 'theirs.sales']) {
      expect(await answer('user', build(table))).toMatchObject({ status: 404, servers: [] });
    }
    for (const table of [options[0].value, '1|dbo|sales', 'Sales']) {
      const r = await answer('user', build(table));
      expect({ table, ...r, text: r.status === 200 ? '' : r.text }).toEqual({ table, status: 200, servers: [LAKE], text: '' });
      expect(tds.ran[0].sql).toContain('/lakehouses/ws/lh/Tables/Sales');
    }
    const made = newItems.at(-1) as any;
    h.items['report/rp'].state = made.state;
    delete h.items['report/rp'].state.querySavedBy;
    expect(await answer('user', open)).toMatchObject({ status: 200, servers: [LAKE] });
    // Breaking input: a viewer who cannot open the lakehouse.
    delete h.items['lakehouse/lh'];
    expect(await answer('user', open)).toMatchObject(NO);
  });

  it('a data agent runs any query for the Scale role, and reads files for who can open them', async () => {
    const { executeSourceQuery } = await import('@/lib/azure/data-agent-execute');
    h.items['lakehouse/lh'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh' } };
    const ask = async (oid: string, sql: string, id = 'lakehouse:lh:auto') => { h.oid = oid; tds.ran = []; return executeSourceQuery({ id, type: 'lakehouse', name: 'lh' } as any, sql); };
    const files = (root: string) => `SELECT * FROM OPENROWSET(BULK N'https://lake.dfs.core.windows.net/bronze/${root}/Tables/t', FORMAT = 'DELTA') AS r`;
    const gated = { executed: false, gate: expect.stringContaining('Scale role') };
    expect(await ask('viewer', VIEW)).toMatchObject({ executed: false, gate: expect.stringContaining('no Delta table "dbo.v"') });
    // Breaking inputs: a lakehouse that is not the caller's, and a source without one.
    expect(await ask('viewer', files('lakehouses/ws/theirs'))).toMatchObject({ executed: false });
    expect(await ask('viewer', files('lakehouses/ws/lh'), 'lakehouse:gone:auto')).toMatchObject(gated);
    expect(await ask('', VIEW)).toMatchObject(gated);
    expect(tds.ran).toEqual([]);
    expect(await ask('viewer', files('lakehouses/ws/lh'))).toMatchObject({ executed: true });
    expect(tds.ran).toHaveLength(1);
    await scale('viewer');
    expect(await ask('viewer', VIEW)).toMatchObject({ executed: true });
    expect(tds.ran[0].sql).toBe('SELECT TOP 25 a FROM dbo.v');
  });
});
