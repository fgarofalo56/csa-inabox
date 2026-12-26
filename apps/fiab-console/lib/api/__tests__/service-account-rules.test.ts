/**
 * Whose rights Power Platform, Copilot Studio, Power BI, Purview and Fabric calls
 * use, through the real routes and clients. Only the session, the sign-in tokens,
 * the item lookup, the item store and the network are stubs. Every request on
 * the wire is recorded with the identity it carries: `user` or `loom`.
 *
 * What breaks a refused row: removing that route's rule, so that Loom's identity
 * is used for a caller without the right. What breaks an allowed row: a rule
 * that refuses the person who owns the page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_UAMI_CLIENT_ID: 'uami', LOOM_DATAVERSE_CLIENT_ID: 'dv', LOOM_DATAVERSE_CLIENT_SECRET: 'not-a-secret', LOOM_DATAVERSE_TENANT_ID: 't',
    LOOM_TENANT_ADMIN_OID: 'admin', LOOM_PURVIEW_ACCOUNT: 'purview-a', LOOM_DATABRICKS_HOSTNAME: 'adb-1.1.azuredatabricks.net',
    LOOM_AAS_XMLA_ENDPOINT: 'https://eastus2.asazure.windows.net/xmla', LOOM_COPILOT_DIRECTLINE_SECRET: 'channel', LOOM_COPILOT_DIRECTLINE_AGENT: 'env1/a1', LOOM_BRONZE_URL: 'https://lake.dfs.core.windows.net/bronze', LOOM_LAKE_ACCOUNT: 'lake', LOOM_ADLS_ACCOUNT: 'lake', LOOM_BI_BACKEND: 'powerbi', SESSION_SECRET: 'x'.repeat(48),
  });
  for (const k of ['LOOM_TENANT_ADMIN_GROUP_ID', 'AZURE_CLOUD', 'LOOM_LAKEHOUSE_BACKEND', 'LOOM_POWERBI_USER_PASSTHROUGH']) delete process.env[k];
  return {
    oid: 'user', userToken: true,
    /** The people with the Scale role, next to the tenant admin. */
    scale: [] as string[],
    items: {} as Record<string, { canWrite?: boolean; state: Record<string, any> }>,
    /** The answer to a request; undefined = 200 with a general body. */
    reply: undefined as undefined | ((who: string, method: string, path: string, body: any) => object | undefined),
    /** What Loom keeps for a scorecard or a model: the rows, and each access to them. */
    kept: { rows: {} as Record<string, any>, store: [] as { op: string; doc: any }[] },
    wire: [] as { who: string; method: string; path: string; body: any }[],
  };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => ({ token: 'loom', expiresOnTimestamp: Date.now() + 3_600_000 }); }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C, ClientSecretCredential: C };
});
/** The template library reads its own store. */
vi.mock('@azure/cosmos', async (orig) => ({
  ...(await orig<object>()),
  CosmosClient: class {
    databases = { createIfNotExists: async () => ({ database: { containers: { createIfNotExists: async () => ({ container: {
      item: () => ({ read: async () => ({ resource: { name: 'T', knowledge: [{ type: 'url', name: 'k', uri: 'https://x.example' }], topics: [{ name: 't', triggerPhrases: ['hi'] }] } }) }),
    } }) } } }) };
  },
}));
vi.mock('@/lib/azure/aca-managed-identity', () => {
  class C { getToken = async () => ({ token: 'loom', expiresOnTimestamp: Date.now() + 3_600_000 }); }
  return { AcaManagedIdentityCredential: C, loomServerCredential: new C() };
});
vi.mock('@/lib/auth/session', async (orig) => ({
  ...(await orig<object>()),
  getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com', name: h.oid }, exp: 9e9 } : null),
}));
vi.mock('@/lib/auth/obo', async (orig) => ({
  ...(await orig<object>()),
  tryUserTokenForPowerPlatform: async () => (h.userToken ? 'user' : null),
  getUserPbiToken: async () => (h.userToken ? { ok: true, token: 'user' } : { ok: false, error: 'no_user_token' }),
  getUserDelegatedToken: async () => (h.userToken ? { ok: true, token: 'user' } : { ok: false, error: 'no_user_token' }),
}));
const doc = (key: string) => {
  const [itemType, id] = key.split('/');
  return { id, itemType, workspaceId: 'ws', displayName: id, state: structuredClone(h.items[key].state) };
};
/** `user` holds every item, `viewer` may read them, `admin` may edit them, nobody else can open one. */
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (s: any, id: string, type: string) => {
    const it = h.items[`${type}/${id}`];
    const oid = s.claims.oid;
    if (!it || !['user', 'viewer', 'admin'].includes(oid)) return null;
    return { item: doc(`${type}/${id}`), role: 'x', via: 'workspace-acl', canWrite: oid === 'admin' || (oid === 'user' && it.canWrite !== false) };
  },
}));
vi.mock('@/app/api/items/_lib/item-crud', async (orig) => ({
  ...(await orig<object>()),
  listAllOwnedItems: async (oid: string) => (['user', 'viewer', 'admin'].includes(oid) ? Object.keys(h.items).map(doc) : []),
}));
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async (s: any) => [...h.scale, process.env.LOOM_TENANT_ADMIN_OID].includes(s.claims.oid) }));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
const box = async () => ({
  items: {
    query: () => ({ fetchAll: async () => { h.kept.store.push({ op: 'read', doc: null }); return { resources: [] }; } }),
    create: async (d: any) => { h.kept.store.push({ op: 'write', doc: d }); return { resource: d }; },
    upsert: async (d: any) => { h.kept.store.push({ op: 'write', doc: d }); return { resource: d }; },
  },
  item: (id: string) => ({
    read: async () => { h.kept.store.push({ op: 'read', doc: null }); return { resource: h.kept.rows[id] }; },
    delete: async () => { h.kept.store.push({ op: 'write', doc: null }); },
  }),
});
vi.mock('@/lib/azure/direct-lake-config-store', async (orig) => ({
  ...(await orig<object>()),
  getShimConfig: async (id: string) => h.kept.rows[id] ?? null,
  upsertShimConfig: async (d: object) => { h.kept.store.push({ op: 'write', doc: d }); return d; },
}));
/** Another workspace of `user`, with an id that Fabric accepts. */
const MY_WS = vi.hoisted(() => '55555555-5555-5555-5555-555555555555');
const claims = vi.hoisted(() => new Map<string, string>());
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  rateLimitsContainer: async () => ({
    items: {
      create: async (d: { id: string }) => {
        if (claims.has(d.id)) throw Object.assign(new Error('conflict'), { code: 409 });
        claims.set(d.id, 'e');
        return { resource: { ...d, _etag: 'e' } };
      },
    },
    item: (id: string) => ({
      read: async () => ({ resource: claims.has(id) ? { id, _etag: 'e', _ts: Math.floor(Date.now() / 1000) } : undefined }),
      replace: async (d: object) => ({ resource: { ...d, _etag: 'e' } }),
      delete: async () => { claims.delete(id); },
    }),
  }),
  workspacesContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: h.oid === 'admin' ? [{ id: 'ws', tenantId: 'user', tid: 't' }] : [] }) }) },
    item: (id: string, oid: string) => ({ read: async () => ({ resource: ['ws', MY_WS].includes(id) && oid === 'user' ? { id, tenantId: 'user' } : undefined }) }),
  }),
  workspaceRolesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  pbiDashboardOverlaysContainer: () => box(),
  appsCatalogContainer: () => box(),
  scorecardGoalsContainer: () => box(),
  scorecardCheckinsContainer: () => box(),
  auditLogContainer: async () => ({ items: { create: async (d: object) => ({ resource: d }) } }),
  itemsContainer: async () => ({
    items: {
      query: (q: any) => ({
        fetchAll: async () => {
          const arg = (n: string) => q.parameters?.find((p: any) => p.name === n)?.value;
          const all = Object.keys(h.items).map(doc);
          if (arg('@refs')) return { resources: all.filter((i) => arg('@refs').some((r: string) => i.state.sharedObjectsCreated?.includes(r))) };
          if (arg('@prefix')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.some((r: string) => r.startsWith(arg('@prefix')))) };
          if (arg('@e')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.includes(arg('@e'))) };
          if (arg('@t') && !arg('@id')) return { resources: all.filter((i) => i.itemType === arg('@t')) };
          if (/itemType = 'lakehouse'/.test(q.query)) return { resources: all.filter((i) => i.itemType === 'lakehouse').map((i) => ({ ...i, ...i.state })) };
          return { resources: all.filter((i) => i.id === arg('@id')) };
        },
      }),
    },
    item: (id: string) => {
      const key = Object.keys(h.items).find((k) => k.endsWith(`/${id}`))!;
      return {
        read: async () => ({ resource: key ? doc(key) : undefined }),
        replace: async (next: any) => { h.items[key].state = next.state; return { resource: next }; },
      };
    },
  }),
}));

const ENV = {
  name: 'env1', id: 'env1', properties: {
    displayName: 'Env', states: {}, linkedEnvironmentMetadata: { instanceUrl: 'https://org.crm.dynamics.com/', instanceApiUrl: 'https://org.api.crm.dynamics.com', domainName: 'org' },
  },
};
const COLUMN = "/EntityDefinitions(LogicalName='msdyn_pluginaction')/Attributes";
/** What Loom's identity reads for everyone: an environment's address, and whether a system table has a column. */
const isLookup = (path: string) => /\/environments(\/env1)?$/.test(path) || path.endsWith(COLUMN);
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  const u = new URL(String((url as Request)?.url ?? url));
  const method = init?.method ?? 'GET';
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const who = auth === 'Bearer user' ? 'user' : auth === 'Bearer loom' ? 'loom' : auth === 'Bearer channel' ? 'channel' : 'none';
  let body: any;
  try { body = JSON.parse(String(init?.body)); } catch { /* no JSON body */ }
  h.wire.push({ who, method, path: u.pathname, body });
  if (u.pathname.endsWith(COLUMN)) return Response.json({ value: [{ LogicalName: 'x' }] });
  if (method === 'GET' && isLookup(u.pathname)) return Response.json(u.pathname.endsWith('/env1') ? ENV : { value: [ENV] });
  const own = h.reply?.(who, method, u.pathname, body);
  if (own) return own instanceof Response ? own : Response.json(own);
  return Response.json({ value: [], id: 'i1', name: 'n', token: 'tok', conversationId: 'c', msdyn_copilotid: 'a-new', msdyn_name: 'n', ExportSolutionFile: 'eA==' });
});
const refuse = (status = 403) => Response.json({ error: { message: 'no rights' } }, { status });
const calls = (who: string) => h.wire.filter((w) => w.who === who && !(w.method === 'GET' && isLookup(w.path)));

beforeEach(async () => {
  vi.stubGlobal('fetch', fetchMock);
  Object.assign(h, { oid: 'user', userToken: true, scale: [], reply: undefined, wire: [], items: { 'report/r1': { state: {} } } });
  claims.clear();
  (await import('@/app/api/lakehouse/_lib/storage-read')).resetStorageReadCache();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

interface Call { mod: () => Promise<Record<string, any>>; verb: string; query?: string; body?: unknown; params?: Record<string, string>; item?: string }
async function run(c: Call): Promise<{ status: number; body: any }> {
  const mod = await c.mod();
  h.wire = [];
  const req = new NextRequest(`https://loom.test/api/x?${c.query ?? ''}`, {
    method: c.verb, headers: { 'content-type': 'application/json', ...(c.item ? { 'x-loom-item': c.item } : {}) },
    body: c.verb === 'GET' || c.verb === 'DELETE' ? undefined : JSON.stringify(c.body ?? {}),
  });
  const r: Response = await mod[c.verb](req, { params: Object.assign(Promise.resolve(c.params ?? {}), c.params) }); // Next 15 allows both forms
  return { status: r.status, body: await r.json() };
}
/** Answered as a success, and something was sent. */
async function works(c: Call) {
  const r = await run(c);
  const failed = r.status < 200 || r.status > 299 || r.body?.ok === false;
  expect({ status: r.status, failed: failed && r.body }).toEqual({ status: r.status, failed: false });
  expect(h.wire.length).toBeGreaterThan(0);
  return r;
}
/** Refused before anything goes out. */
async function denied(c: Call, status = 403) {
  const r = await run(c);
  expect({ status: r.status, wire: h.wire, b: r.status === status ? '' : r.body }).toEqual({ status, wire: [], b: '' });
  if (status === 403) expect(String(r.body.reason ?? r.body.error).length).toBeGreaterThan(30);
  return r.body;
}
const own = (key: string, ...refs: string[]) => { h.items[key] = { ...h.items[key], state: { ...h.items[key]?.state, sharedObjectsCreated: refs } }; };
const records = (key: string): string[] => h.items[key].state.sharedObjectsCreated ?? [];

const tableRead = (name: string, mod: Call['mod']): [string, Call] => [name, { mod, verb: 'GET', params: { id: 'new_t' }, query: 'envId=env1' }];
const TABLE_READS = [
  tableRead('table', () => import('@/app/api/items/dataverse-table/[id]/route')),
  tableRead('table keys', () => import('@/app/api/items/dataverse-table/[id]/keys/route')),
  tableRead('table views', () => import('@/app/api/items/dataverse-table/[id]/views/route')),
  tableRead('table relationships', () => import('@/app/api/items/dataverse-table/[id]/relationships/route')),
  tableRead('table rules', () => import('@/app/api/items/dataverse-table/[id]/business-rules/route')),
];
const PP: [string, Call][] = [
  ['app delete', { mod: () => import('@/app/api/powerplatform/apps/route'), verb: 'DELETE', query: 'envId=env1&id=a' }],
  ['environment operation', { mod: () => import('@/app/api/powerplatform/environments/operation/route'), verb: 'GET', params: {}, query: 'url=https://api.bap.microsoft.com/op/1' }],
  ['app publish', { mod: () => import('@/app/api/items/power-app/[id]/publish/route'), verb: 'POST', params: { id: 'p' }, query: 'envId=env1&appId=a' }],
  ['connection delete', { mod: () => import('@/app/api/powerplatform/connections/route'), verb: 'DELETE', query: 'envId=env1&connectorId=c&id=a' }],
  ['environment create', { mod: () => import('@/app/api/powerplatform/environments/route'), verb: 'POST', body: { displayName: 'E', environmentSku: 'Sandbox', location: 'unitedstates' } }],
  ['environment change', { mod: () => import('@/app/api/powerplatform/environments/route'), verb: 'PATCH', body: { id: 'env2', displayName: 'E' } }],
  ['environment delete', { mod: () => import('@/app/api/powerplatform/environments/route'), verb: 'DELETE', query: 'id=env2' }],
  ['flow state', { mod: () => import('@/app/api/powerplatform/flows/route'), verb: 'POST', body: { envId: 'env1', id: 'f', action: 'start' } }],
  ['flow delete', { mod: () => import('@/app/api/powerplatform/flows/route'), verb: 'DELETE', query: 'envId=env1&id=f' }],
  ['solution export', { mod: () => import('@/app/api/powerplatform/solutions/route'), verb: 'POST', query: 'envId=env1', body: { action: 'export', uniqueName: 's' } }],
  ['solution delete', { mod: () => import('@/app/api/powerplatform/solutions/route'), verb: 'DELETE', query: 'envId=env1&solutionId=s' }],
  ['AI model predict', { mod: () => import('@/app/api/items/ai-builder-model/[id]/predict/route'), verb: 'POST', params: { id: 'm' }, body: { envId: 'env1', request: {} } }],
  ['AI model publish', { mod: () => import('@/app/api/items/ai-builder-model/[id]/publish/route'), verb: 'POST', params: { id: 'm' }, query: 'envId=env1', body: { envId: 'env1' } }],
  ['AI model train', { mod: () => import('@/app/api/items/ai-builder-model/[id]/train/route'), verb: 'POST', params: { id: 'm' }, query: 'envId=env1' }],
  ['flow definition', { mod: () => import('@/app/api/items/power-automate-flow/[id]/definition/route'), verb: 'GET', params: { id: 'f' }, query: 'envId=env1' }],
  ['flow change', { mod: () => import('@/app/api/items/power-automate-flow/[id]/definition/route'), verb: 'PATCH', params: { id: 'f' }, query: 'envId=env1', body: { state: 'on' } }],
  ['flow create', { mod: () => import('@/app/api/items/power-automate-flow/[id]/definition/route'), verb: 'POST', params: { id: 'new' }, query: 'envId=env1', body: { name: 'F', definition: { definition: { $schema: 'https://schema.example/workflowdefinition.json', triggers: { m: {} }, actions: {} } } } }],
  ['flow run', { mod: () => import('@/app/api/items/power-automate-flow/[id]/run/route'), verb: 'POST', params: { id: 'f' }, query: 'envId=env1' }],
  ['flow runs', { mod: () => import('@/app/api/items/power-automate-flow/[id]/runs/route'), verb: 'GET', params: { id: 'f' }, query: 'envId=env1' }],
  ['table create', { mod: () => import('@/app/api/powerplatform/tables/route'), verb: 'POST', query: 'envId=env1', body: { schemaName: 'new_T', displayName: 'T', displayCollectionName: 'Ts', primaryAttribute: { schemaName: 'new_N', displayName: 'N' } } }],
  ['column create', { mod: () => import('@/app/api/items/dataverse-table/[id]/columns/route'), verb: 'POST', params: { id: 'new_t' }, query: 'envId=env1', body: { schemaName: 'new_C', displayName: 'C', attributeType: 'String' } }],
  ['table rows', { mod: () => import('@/app/api/items/dataverse-table/[id]/rows/route'), verb: 'GET', params: { id: 'new_t' }, query: 'envId=env1&entitySet=new_ts' }],
  // The others ask for several things at once, for which vitest does not use the mock of a module each time.
  ...TABLE_READS.filter(([n]) => ['table keys', 'table rules'].includes(n)),
];
const agentRoute = () => import('@/app/api/items/copilot-studio-agent/[id]/route');
const AGENT: [string, Call][] = [
  ['agent', { mod: agentRoute, verb: 'GET', params: { id: 'a1' }, query: 'envId=env1' }],
  ['agent change', { mod: agentRoute, verb: 'PATCH', params: { id: 'a1' }, body: { envId: 'env1', name: 'N' } }],
  ['agent publish', { mod: () => import('@/app/api/items/copilot-studio-agent/[id]/publish/route'), verb: 'POST', params: { id: 'a1' }, body: { envId: 'env1' } }],
  ['channel list', { mod: () => import('@/app/api/items/copilot-studio-channel/route'), verb: 'GET', query: 'envId=env1&agentId=a1' }],
  ['channel publish', { mod: () => import('@/app/api/items/copilot-studio-channel/[id]/publish/route'), verb: 'POST', params: { id: 'a1' }, body: { envId: 'env1', channelType: 'webchat' } }],
  ['knowledge list', { mod: () => import('@/app/api/items/copilot-studio-knowledge/route'), verb: 'GET', query: 'envId=env1&agentId=a1' }],
  ['knowledge add', { mod: () => import('@/app/api/items/copilot-studio-knowledge/route'), verb: 'POST', body: { envId: 'env1', agentId: 'a1', type: 'url', name: 'n', uri: 'https://x.example' } }],
  ['agent figures', { mod: () => import('@/app/api/items/copilot-studio-analytics/[id]/route'), verb: 'GET', params: { id: 'a1' }, query: 'envId=env1' }],
  ['topic list', { mod: () => import('@/app/api/items/copilot-studio-topic/route'), verb: 'GET', query: 'envId=env1&agentId=a1' }],
  ['topic add', { mod: () => import('@/app/api/items/copilot-studio-topic/route'), verb: 'POST', body: { envId: 'env1', agentId: 'a1', name: 'n', triggerPhrases: ['hi'] } }],
  ['action list', { mod: () => import('@/app/api/items/copilot-studio-action/route'), verb: 'GET', query: 'envId=env1&agentId=a1' }],
  ['action bind', { mod: () => import('@/app/api/items/copilot-studio-action/route'), verb: 'POST', body: { envId: 'env1', agentId: 'a1', name: 'n', type: 'prebuilt' } }],
  ['agent delete', { mod: agentRoute, verb: 'DELETE', params: { id: 'a1' }, query: 'envId=env1' }],
];
const PARTS: [string, Call][] = [
  ['topic', { mod: () => import('@/app/api/items/copilot-studio-topic/[id]/route'), verb: 'GET', params: { id: 'p1' }, query: 'envId=env1&agentId=a1' }],
  ['topic change', { mod: () => import('@/app/api/items/copilot-studio-topic/[id]/route'), verb: 'PATCH', params: { id: 'p1' }, body: { envId: 'env1', agentId: 'a1', name: 'n' } }],
  ['topic delete', { mod: () => import('@/app/api/items/copilot-studio-topic/[id]/route'), verb: 'DELETE', params: { id: 'p1' }, query: 'envId=env1&agentId=a1' }],
  ['knowledge delete', { mod: () => import('@/app/api/items/copilot-studio-knowledge/[id]/route'), verb: 'DELETE', params: { id: 'p1' }, query: 'envId=env1&agentId=a1' }],
  ['action change', { mod: () => import('@/app/api/items/copilot-studio-action/[id]/route'), verb: 'PATCH', params: { id: 'p1' }, body: { envId: 'env1', agentId: 'a1', parameters: [] } }],
  ['action delete', { mod: () => import('@/app/api/items/copilot-studio-action/[id]/route'), verb: 'DELETE', params: { id: 'p1' }, query: 'envId=env1&agentId=a1' }],
];
const AGENT_CREATE: Call = { mod: () => import('@/app/api/items/copilot-studio-agent/route'), verb: 'POST', body: { envId: 'env1', name: 'N' } };

describe('Power Platform and Copilot Studio use the caller\'s own account', () => {
  it.each([...PP, ...AGENT, ...PARTS, ['agent create', AGENT_CREATE] as [string, Call]])('%s', async (_n, c) => {
    // Breaking input: a refused own account that continues with Loom's identity.
    h.reply = () => refuse();
    const no = await run(c);
    expect({ status: no.status, loom: calls('loom') }).toEqual({ status: 403, loom: [] });
    expect(calls('user').length).toBeGreaterThan(0);
    // Breaking input: a caller without a token of their own.
    h.userToken = false;
    const none = await run(c);
    expect({ status: none.status, loom: calls('loom') }).toEqual({ status: 403, loom: [] });
    // A tenant admin keeps both identities.
    h.oid = 'admin';
    await run(c);
    expect(calls('loom').length).toBeGreaterThan(0);
    // With rights of their own nobody notices a difference.
    Object.assign(h, { oid: 'other', userToken: true, reply: undefined });
    await works(c);
    expect(calls('loom')).toEqual([]);
    expect(calls('user').length).toBeGreaterThan(0);
    h.oid = '';
    await denied(c, 401);
  });
});

describe('an agent or table that an item created', () => {
  const ITEM = 'copilot-studio-agent/bot';
  const REF = 'pp-agent:env1/a1';
  beforeEach(() => { h.userToken = false; h.items[ITEM] = { state: {} }; });

  it('is recorded on the open item, whose editors create it with Loom\'s identity', async () => {
    h.oid = 'viewer';
    expect((await run({ ...AGENT_CREATE, item: ITEM })).status).toBe(403);
    h.oid = 'user';
    expect((await run({ ...AGENT_CREATE, item: 'report/r1' })).status).toBe(403);
    h.reply = (_w, m) => (m === 'POST' ? { msdyn_copilotid: 'a-new', msdyn_name: 'N' } : undefined);
    expect((await run({ ...AGENT_CREATE, item: ITEM })).status).toBeLessThan(300);
    expect(records(ITEM)).toEqual(['pp-agent:env1/a-new']);
  });

  it.each(AGENT)('%s: with access to the item', async (_n, c) => {
    own(ITEM, 'pp-agent:env1/other', 'pp-agent:env2/a1');
    expect((await run(c)).status).toBe(403); // another agent, or the same id in another environment
    own(ITEM, REF);
    await works(c);
    expect(calls('loom').length).toBeGreaterThan(0);
    if (_n === 'agent delete') expect(records(ITEM)).toEqual([]);
    own(ITEM, REF);
    h.oid = 'viewer';
    expect((await run(c)).status === 403).toBe(c.verb !== 'GET');
    h.oid = 'other';
    expect((await run(c)).status).toBe(403);
  });

  it('from a template: without an open item, its sources and topics use the caller\'s account too', async () => {
    vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://cosmos.example');
    h.userToken = true;
    const c: Call = { mod: () => import('@/app/api/items/copilot-template-library/[id]/route'), verb: 'POST', params: { id: 'tpl' }, body: { envId: 'env1' } };
    // The caller may create the agent, and nothing more. Breaking input: a source or topic added with Loom's identity instead.
    let first = true;
    h.reply = (_w, m) => {
      if (m === 'GET') return undefined;
      if (first) { first = false; return { msdyn_copilotid: 'a-new', msdyn_name: 'T' }; }
      return refuse();
    };
    const r = await run(c);
    expect(r.status).toBe(200);
    expect([r.body.knowledge[0].ok, r.body.topics[0].ok, calls('loom')]).toEqual([false, false, []]);
    // With rights of their own both are added.
    h.reply = (_w, m) => (m === 'GET' ? undefined : { msdyn_copilotid: 'a-new', msdyn_name: 'T' });
    const ok = await run(c);
    expect([ok.body.knowledge[0].ok, ok.body.topics[0].ok, calls('loom')]).toEqual([true, true, []]);
  });

  it.each(PARTS)('%s: only when the part belongs to that agent', async (_n, c) => {
    own(ITEM, REF);
    const row = (id: string) => ({ value: [{ msdyn_botcomponentid: id, msdyn_knowledgesourceid: id, msdyn_pluginactionid: id }] });
    // Breaking input: the id of a part of another agent.
    h.reply = (_w, m, p) => (m === 'GET' && !p.includes('(') ? row('p2') : undefined);
    expect((await run(c)).status).toBe(403);
    expect(calls('loom').filter((w) => w.method !== 'GET')).toEqual([]);
    h.reply = (_w, m, p) => (m === 'GET' && !p.includes('(') ? row('p1') : undefined);
    await works(c);
    h.oid = 'other';
    expect((await run(c)).status).toBe(403);
  });

  it('the list of agents: those of the caller\'s account, and those of items they can open', async () => {
    const c: Call = { mod: () => import('@/app/api/items/copilot-studio-agent/route'), verb: 'GET', query: 'envId=env1' };
    const rows = (...ids: string[]) => ({ value: ids.map((id) => ({ msdyn_copilotid: id, msdyn_name: id })) });
    h.reply = (who, _m, p) => {
      const id = /msdyn_copilots\((\w+)\)/.exec(p)?.[1];
      if (id) return who === 'loom' ? rows(id).value[0] : refuse();
      return who === 'loom' ? rows('a1', 'secret', 'mine') : rows('mine');
    };
    // Breaking input: without an account of their own, continue with Loom's identity.
    own(ITEM, 'pp-agent:env2/a1');
    const none = await run(c);
    expect({ status: none.status, loom: calls('loom') }).toEqual({ status: 403, loom: [] });
    own(ITEM, REF);
    const ids = async () => (await works(c)).body.agents.map((a: any) => a.id);
    // Breaking input: answer everything that Loom's identity lists.
    expect(await ids()).toEqual(['a1']);
    h.userToken = true;
    expect(await ids()).toEqual(['mine', 'a1']);
    h.oid = 'other';
    expect(await ids()).toEqual(['mine']);
    expect(calls('loom')).toEqual([]);
    Object.assign(h, { oid: 'admin', userToken: false });
    expect(await ids()).toEqual(['a1', 'secret', 'mine']);
  });

  it('the figures of an agent: its ids stay one part of the address', async () => {
    const { getAnalytics } = await import('@/lib/azure/copilot-studio-client');
    h.wire = [];
    // Breaking input: ids put into the address as they are.
    const { asLoom } = await import('@/lib/auth/own-account');
    await asLoom('test', () => getAnalytics('env1/../env2', 'a?b/c')).catch(() => {});
    expect(h.wire.map((w) => w.path)).toEqual(['/providers/Microsoft.BusinessAppPlatform/scopes/admin/environments/env1%2F..%2Fenv2/copilots/a%3Fb%2Fc/analytics']);
  });

  it('a Direct Line secret is used for its own agent and environment', async () => {
    const { getDirectLineToken } = await import('@/lib/azure/copilot-studio-client');
    h.wire = [];
    // Breaking inputs: a secret found by the agent id alone, or used for every agent.
    for (const [env, agent] of [['env1', 'a2'], ['env2', 'a1'], ['env1/a1', '']]) {
      await expect(getDirectLineToken(env, agent)).rejects.toMatchObject({ status: 424 });
    }
    expect(h.wire).toEqual([]);
    vi.stubEnv('LOOM_COPILOT_DIRECTLINE_SECRET_ENV2_A1', 'channel');
    expect((await getDirectLineToken('env2', 'a-1')).token).toBe('tok');
    await expect(getDirectLineToken('env3', 'a1')).rejects.toMatchObject({ status: 424 });
  });

  it('a Direct Line token needs read access to the agent', async () => {
    const c: Call = { mod: () => import('@/app/api/items/copilot-studio-agent/[id]/directline-token/route'), verb: 'POST', params: { id: 'a1' }, query: 'envId=env1' };
    const sentToChannel = () => h.wire.filter((w) => w.who === 'channel').length;
    expect((await run({ ...c, query: '' })).status).toBe(400);
    expect({ status: (await run(c)).status, channel: sentToChannel() }).toEqual({ status: 403, channel: 0 });
    own(ITEM, REF);
    h.oid = 'viewer';
    expect({ status: (await run(c)).status, channel: sentToChannel() }).toEqual({ status: 200, channel: 1 });
    // Someone whose own account can read the agent.
    Object.assign(h, { oid: 'other', userToken: true });
    expect({ status: (await run(c)).status, channel: sentToChannel() }).toEqual({ status: 200, channel: 1 });
  });

  it('a table: created and recorded for the open item, its rows read by name only', async () => {
    const TABLE = 'dataverse-table/tab';
    h.items[TABLE] = { state: {} };
    const [create, column, rows] = PP.filter(([n]) => ['table create', 'column create', 'table rows'].includes(n)).map(([, c]) => c);
    // Breaking input: a name that exists already.
    const taken = await run({ ...create, item: TABLE });
    expect({ status: taken.status, code: taken.body.code, changes: calls('loom').filter((w) => w.method !== 'GET') }).toEqual({ status: 409, code: 'name_in_use', changes: [] });
    h.reply = (_w, m) => (m === 'GET' ? refuse(404) : undefined);
    expect((await run({ ...create, item: TABLE })).status).toBeLessThan(300);
    expect(records(TABLE)).toEqual(['pp-table:env1/new_t']);
    h.reply = (_w, m, p) => (m === 'GET' && p.includes('EntityDefinitions') ? { LogicalName: 'new_t', EntitySetName: 'new_ts', Attributes: [] } : undefined);
    await works(column);
    // Breaking input: an entity set of another table.
    const r = await run({ ...rows, query: 'envId=env1&entitySet=accounts' });
    expect({ status: r.status, set: r.body.entitySet }).toEqual({ status: 200, set: 'new_ts' });
    expect(h.wire.some((w) => w.path.includes('accounts'))).toBe(false);
    h.oid = 'viewer';
    expect((await run(rows)).status).toBe(200);
    expect((await run(column)).status).toBe(403);
    // Its page, keys, views and the rest too, but not those of a table that no item recorded.
    for (const [name, c] of TABLE_READS) {
      const status = async (id: string) => (await run({ ...c, params: { id } })).status;
      expect({ name, own: await status('new_t'), another: await status('new_u') }).toEqual({ name, own: 200, another: 403 });
    }
  });

  it('the list of tables: those of the caller\'s account, and those of items they can open', async () => {
    const TABLE = 'dataverse-table/tab';
    h.items[TABLE] = { state: {} };
    own(TABLE, 'pp-table:env1/new_t');
    const row = (n: string) => ({ LogicalName: n, SchemaName: n, EntitySetName: `${n}s`, IsCustomEntity: true });
    h.reply = (who, _m, p) => {
      const one = /LogicalName='(\w+)'/.exec(p)?.[1];
      if (one) return who === 'loom' ? row(one) : refuse();
      return { value: (who === 'loom' ? ['new_t', 'secret'] : ['mine']).map(row) };
    };
    h.userToken = true;
    for (const mod of [() => import('@/app/api/items/dataverse-table/route'), () => import('@/app/api/powerplatform/tables/route')]) {
      const names = async (oid: string) => {
        h.oid = oid;
        return (await works({ mod, verb: 'GET', query: 'envId=env1' })).body.tables.map((t: any) => t.logicalName ?? t.LogicalName).sort();
      };
      // Breaking input: answer everything that Loom's identity lists.
      expect(await names('user')).toEqual(['mine', 'new_t']);
      expect(await names('other')).toEqual(['mine']);
    }
  });
});

const LISTS: [string, () => Promise<Record<string, any>>][] = [
  ['report', () => import('@/app/api/items/report/route')],
  ['semantic-model', () => import('@/app/api/items/semantic-model/route')],
  ['scorecard', () => import('@/app/api/items/scorecard/route')],
  ['dashboard', () => import('@/app/api/items/dashboard/route')],
  ['paginated-report', () => import('@/app/api/items/paginated-report/route')],
];

describe('Power BI uses the caller\'s own account', () => {
  const group = () => import('@/app/api/powerbi/[group]/route');
  const PBI: [string, Call][] = [
    ['list', { mod: group, verb: 'GET', params: { group: 'datasets' }, query: 'workspaceId=w' }],
    ['refresh', { mod: group, verb: 'POST', params: { group: 'datasets' }, body: { workspaceId: 'w', id: 'd' } }],
    ['delete', { mod: group, verb: 'DELETE', params: { group: 'reports' }, query: 'workspaceId=w&id=r' }],
    ['access list', { mod: () => import('@/app/api/powerbi/access/route'), verb: 'GET', query: 'workspaceId=w' }],
    ['access add', { mod: () => import('@/app/api/powerbi/access/route'), verb: 'POST', body: { workspaceId: 'w', identifier: 'x@t.com', role: 'Admin', principalType: 'User' } }],
    ['access change', { mod: () => import('@/app/api/powerbi/access/route'), verb: 'PUT', body: { workspaceId: 'w', identifier: 'x@t.com', role: 'Admin', principalType: 'User' } }],
    ['access remove', { mod: () => import('@/app/api/powerbi/access/route'), verb: 'DELETE', query: 'workspaceId=w&identifier=x@t.com' }],
    ['data sources', { mod: () => import('@/app/api/powerbi/datasources/route'), verb: 'GET', query: 'workspaceId=w&datasetId=d' }],
    ['data source change', { mod: () => import('@/app/api/powerbi/datasources/route'), verb: 'POST', body: { workspaceId: 'w', datasetId: 'd', action: 'bind', gatewayObjectId: 'g' } }],
    ['endorsement', { mod: () => import('@/app/api/powerbi/endorsement/route'), verb: 'GET', query: 'workspaceId=w&itemId=i&itemType=datasets' }],
    ['endorsement change', { mod: () => import('@/app/api/powerbi/endorsement/route'), verb: 'PUT', body: { workspaceId: 'w', itemId: 'i', itemType: 'datasets', endorsement: 'Promoted' } }],
    ['pipelines', { mod: () => import('@/app/api/powerbi/pipelines/route'), verb: 'GET' }],
    ['pipeline deploy', { mod: () => import('@/app/api/powerbi/pipelines/route'), verb: 'POST', body: { pipelineId: 'p', sourceStageOrder: 0 } }],
    ['model build', { mod: () => import('@/app/api/items/semantic-model/build/route'), verb: 'POST', query: 'workspaceId=w', body: { workspaceId: 'w', name: 'M', tables: [{ name: 'T', columns: [{ name: 'c', dataType: 'string' }] }] } }],
  ];
  const P = { params: { id: 'x' }, query: 'workspaceId=w' };
  const items = {
    report: () => import('@/app/api/items/report/[id]/route'),
    model: () => import('@/app/api/items/semantic-model/[id]/route'),
    history: () => import('@/app/api/items/semantic-model/[id]/refreshes/route'),
    refresh: () => import('@/app/api/items/semantic-model/[id]/refresh/route'),
    schedule: () => import('@/app/api/items/semantic-model/[id]/refresh-schedule/route'),
    scorecard: () => import('@/app/api/items/scorecard/[id]/route'),
  };
  PBI.push(
    ['report', { ...P, mod: items.report, verb: 'GET' }],
    ['report pages', { ...P, mod: () => import('@/app/api/items/report/[id]/pages/route'), verb: 'GET' }],
    ['report embed', { ...P, mod: () => import('@/app/api/items/report/[id]/embed-token/route'), verb: 'POST', body: { workspaceId: 'w' } }],
    ['report refresh', { ...P, mod: () => import('@/app/api/items/report/[id]/refresh/route'), verb: 'POST', body: { workspaceId: 'w', biBackend: 'powerbi' } }],
    ['report export', { ...P, mod: () => import('@/app/api/items/report/[id]/export/route'), verb: 'POST', body: { workspaceId: 'w' } }],
    ['paginated report', { ...P, mod: () => import('@/app/api/items/paginated-report/[id]/route'), verb: 'GET' }],
    ['paginated report embed', { ...P, mod: () => import('@/app/api/items/report/[id]/paginated-embed-token/route'), verb: 'POST', body: { workspaceId: 'w', datasetIds: ['d'] } }],
    ['dashboard embed', { ...P, mod: () => import('@/app/api/items/dashboard/[id]/embed-token/route'), verb: 'POST', body: { workspaceId: 'w' } }],
    ['tile embed', { ...P, mod: () => import('@/app/api/items/dashboard/[id]/tile-embed-token/route'), verb: 'POST', body: { workspaceId: 'w', tileId: 't' } }],
    ['tile query', { ...P, mod: () => import('@/app/api/items/dashboard/[id]/tile-query/route'), verb: 'POST', body: { kind: 'dax', workspaceId: 'w', datasetId: 'd', query: 'EVALUATE T' } }],
    ['tile pin', { ...P, mod: () => import('@/app/api/items/dashboard/[id]/pin/route'), verb: 'POST', body: { workspaceId: 'w', sourceDashboardId: 's', tileId: 't' } }],
    ['model', { ...P, mod: items.model, verb: 'GET' }],
    ['model embed', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/embed-token/route'), verb: 'POST', body: { workspaceId: 'w' } }],
    ['model take-over', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/take-over/route'), verb: 'POST' }],
    ['model measure', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/measures/route'), verb: 'POST', body: { measureName: 'm', tableName: 't', daxExpression: '1' } }],
    ['model refresh', { ...P, mod: items.refresh, verb: 'POST' }],
    ['model refresh list', { ...P, mod: items.refresh, verb: 'GET' }],
    ['model refresh history', { ...P, mod: items.history, verb: 'GET' }],
    ['model refresh of a part', { ...P, mod: items.history, verb: 'POST', body: { type: 'full' } }],
    ['model schedule', { ...P, mod: items.schedule, verb: 'GET' }],
    ['model schedule change', { ...P, mod: items.schedule, verb: 'PATCH', body: { enabled: false } }],
    ['scorecard', { ...P, mod: items.scorecard, verb: 'GET' }],
    ['workspaces', { mod: () => import('@/app/api/powerbi/workspaces/route'), verb: 'GET' }],
    ...LISTS.map(([name, mod]): [string, Call] => [`${name}s`, { mod, verb: 'GET', query: 'workspaceId=w' }]),
  );
  it.each(PBI)('%s', async (_n, c) => {
    h.reply = (_w, _m, p) => (p.includes('/exports/') || p.endsWith('ExportTo') ? { id: 'i1', status: 'Succeeded' } : /reports\/x$/.test(p) ? { id: 'x', datasetId: 'd', embedUrl: 'https://e' }
      : _m === 'POST' && /datasets\/x\/refreshes$/.test(p) ? new Response('', { status: 202 }) : undefined);
    h.userToken = false;
    const no = await run(c);
    expect({ status: no.status, wire: h.wire, hint: no.body.hint ?? null }).toEqual({ status: 403, wire: [], hint: null });
    h.oid = 'admin';
    await run(c);
    expect(calls('loom').length).toBeGreaterThan(0);
    Object.assign(h, { oid: 'other', userToken: true });
    // These load the token module in several calls at a time, and Vitest gives the stub to the first only.
    await (_n === 'data sources' || / embed$/.test(_n) ? run(c) : works(c));
    expect(h.wire.length).toBeGreaterThan(0);
    expect(h.wire.every((w) => w.who === 'user')).toBe(true);
    h.oid = '';
    await denied(c, 401);
  });
});

describe('a Power BI dashboard', () => {
  it('opens with the caller\'s own account, and says when Power BI refuses it', async () => {
    const c: Call = { mod: () => import('@/app/api/items/dashboard/[id]/route'), verb: 'GET', params: { id: 'x' }, query: 'workspaceId=ws' };
    h.items['dashboard/x'] = { state: {} };
    // Breaking inputs: Loom's identity for a caller without an account; a refusal shown as an empty dashboard.
    h.userToken = false;
    expect({ said: (await run(c)).body.pbiStatus, loom: calls('loom') }).toEqual({ said: 403, loom: [] });
    h.userToken = true;
    h.reply = () => refuse();
    expect((await run(c)).body).toMatchObject({ pbiStatus: 403, pbiError: expect.stringContaining('no rights') });
    h.reply = () => ({ id: 'x', value: [{ id: 't' }] });
    // Two calls load the token module at once, and Vitest gives the stub to the first only.
    await run(c);
    expect(h.wire.length).toBeGreaterThan(0);
    expect(calls('loom')).toEqual([]);
  });
});

it.each<[string, Call, (b: any) => unknown]>([
  ['the tables to describe', { mod: () => import('@/app/api/items/semantic-model/[id]/describe-bulk/route'), verb: 'GET' }, (b) => b.notice],
  ['the check of a composite model', { mod: () => import('@/app/api/items/semantic-model/[id]/datasource/route'), verb: 'POST', body: { tables: [{ name: 'T', mode: 'import' }] } }, (b) => b.steps?.join()],
])('%s: read with the caller\'s own account, and the answer says when that is refused', async (_n, call, says) => {
  const c = { ...call, params: { id: 'x' }, query: 'workspaceId=ws' };
  h.items['semantic-model/x'] = { state: {} };
  h.userToken = false;
  const no = await run(c);
  // Breaking input: a call with Loom's account when the caller has none.
  expect({ status: no.status, wire: h.wire }).toEqual({ status: 200, wire: [] });
  expect(String(says(no.body))).toMatch(/Power BI/);
  h.userToken = true;
  await run(c);
  expect(calls('user').length).toBeGreaterThan(0);
  expect(calls('loom')).toEqual([]);
});

describe('what Loom keeps for a scorecard or a model', () => {
  const scorecard = () => import('@/app/api/items/scorecard/[id]/route');
  const metric = () => import('@/app/api/items/scorecard/[id]/metric-value/route');
  const direct = () => import('@/app/api/items/semantic-model/[id]/direct-lake/route');
  const { store, rows } = h.kept;
  beforeEach(() => { store.length = 0; for (const k of Object.keys(rows)) delete rows[k]; });
  const CALLS = (id: string, query: string): [string, 'read' | 'write', Call][] => [
    ['history', 'read', { mod: scorecard, verb: 'GET', params: { id }, query: `${query}&history=g` }],
    ['check-in', 'write', { mod: scorecard, verb: 'POST', params: { id }, query, body: { goalId: 'g', value: 1, status: 'onTrack' } }],
    ['goal', 'write', { mod: scorecard, verb: 'PUT', params: { id }, query, body: { goalId: 'g', owner: 'x' } }],
  ];

  it.each(['mine', 'loom:mine'])('a scorecard item (%s): read or edit access to it', async (id) => {
    h.items['scorecard/mine'] = { state: {} };
    for (const [name, mode, c] of CALLS(id, '')) {
      h.userToken = false;
      for (const [oid, status] of [['other', 404], ['viewer', mode === 'read' ? 200 : 403], ['user', 200], ['admin', 200]] as const) {
        h.oid = oid;
        store.length = 0;
        // Breaking input: no look at who asks.
        expect({ name, oid, status: (await run(c)).status, touched: store.length > 0 }).toEqual({ name, oid, status, touched: status === 200 });
      }
    }
  });

  it('a Power BI scorecard: people whose own account opens it', async () => {
    h.oid = 'other';
    for (const [name, , c] of CALLS('sc', 'workspaceId=w')) {
      h.userToken = false;
      expect({ name, status: (await run(c)).status, loom: calls('loom'), store }).toEqual({ name, status: 403, loom: [], store: [] });
      h.userToken = true;
      h.reply = () => refuse();
      expect({ name, status: (await run(c)).status, store }).toEqual({ name, status: 403, store: [] });
      h.reply = undefined;
      expect({ name, status: (await run(c)).status, touched: store.length > 0 }).toEqual({ name, status: 200, touched: true });
      expect(calls('loom')).toEqual([]);
      store.length = 0;
      // Breaking input: an id Loom does not know, with no workspace to open it in.
      expect({ name, status: (await run({ ...c, query: (c.query ?? '').replace('workspaceId=w', '') })).status, store }).toEqual({ name, status: 404, store: [] });
    }
    // Power BI lets this person read the scorecard, and refuses the value. Breaking input: record it in Loom anyway.
    h.reply = (_w, m) => (m === 'POST' ? refuse() : undefined);
    const r = await run(CALLS('sc', 'workspaceId=w')[1][2]);
    expect({ status: r.status, store }).toEqual({ status: 403, store: [] });
  });

  it('the live value of a goal: access to the scorecard, and the caller\'s own account', async () => {
    rows['sc:g'] = { id: 'sc:g', connectedMetric: { workspaceId: 'w', datasetId: 'd', daxExpression: '1' } };
    h.items['scorecard/sc'] = { state: {} };
    const c: Call = { mod: metric, verb: 'GET', params: { id: 'sc' }, query: 'goalId=g' };
    h.oid = 'other';
    expect({ status: (await run(c)).status, store }).toEqual({ status: 404, store: [] });
    Object.assign(h, { oid: 'user', userToken: false });
    await run(c);
    expect(calls('loom')).toEqual([]);
    h.userToken = true;
    h.reply = () => ({ results: [{ tables: [{ rows: [{ v: 7 }] }] }] });
    expect((await works(c)).body.value).toBe(7);
  });

  it('the Direct Lake wiring of a model: the dataset with the caller\'s account, the data of a lakehouse they can open', async () => {
    vi.stubEnv('LOOM_DIRECT_LAKE_SHIM_ENABLED', 'true');
    h.items['lakehouse/mine'] = { state: {} };
    h.items['semantic-model/m'] = { state: {} };
    const { resolveLakehouseStorage } = await import('@/lib/azure/lakehouse-abfss');
    const root = await resolveLakehouseStorage('mine', 'ws');
    if (!root.ok) throw new Error('no storage');
    const mine = `${root.bound.abfss}/Tables/t`;
    const c = (deltaSourcePath: string): Call => ({ mod: direct, verb: 'PUT', params: { id: 'm' }, body: { deltaSourcePath, workspaceId: 'w', datasetId: 'd', tables: [] } });
    const saved = () => store.filter((s) => s.op === 'write').length;
    // Breaking input: a model this person can open and not change.
    h.items['semantic-model/m'].canWrite = false;
    expect({ status: (await run(c(mine))).status, saved: saved() }).toEqual({ status: 403, saved: 0 });
    delete h.items['semantic-model/m'].canWrite;
    // Breaking input: any folder of the lake.
    expect({ status: (await run(c('abfss://bronze@lake.dfs.core.windows.net/hr/pay'))).status, saved: saved() }).toEqual({ status: 403, saved: 0 });
    // Breaking input: a dataset that only Loom's identity can open.
    h.userToken = false;
    expect({ status: (await run(c(mine))).status, saved: saved(), loom: calls('loom') }).toEqual({ status: 403, saved: 0, loom: [] });
    h.userToken = true;
    expect({ status: (await run(c(mine))).status, saved: saved() }).toEqual({ status: 200, saved: 1 });
    // The refresh history of the item, without an account in Power BI. Breaking input: read it as Loom.
    h.userToken = false;
    await run({ mod: direct, verb: 'GET', params: { id: 'm' }, query: 'workspaceId=w' });
    expect(calls('loom')).toEqual([]);
    h.userToken = true;
    // The saved wiring of a dataset that is not a Loom item.
    rows.d = { id: 'd', workspaceId: 'w', deltaSourcePath: mine };
    const read: Call = { mod: direct, verb: 'GET', params: { id: 'd' }, query: 'workspaceId=w2' };
    Object.assign(h, { oid: 'other', userToken: false });
    const no = await run(read);
    expect({ status: no.status, config: no.body.config, loom: calls('loom') }).toEqual({ status: 403, config: undefined, loom: [] });
    h.userToken = true;
    const yes = await run(read);
    expect({ status: yes.status, path: yes.body.config?.deltaSourcePath }).toEqual({ status: 200, path: mine });
    expect(h.wire.find((w) => w.path.includes('/datasets/d'))?.path).toContain('/groups/w/');
  });

  it('descriptions: saved for the model, and written to the live model for a tenant admin', async () => {
    vi.stubEnv('LOOM_AAS_SERVER_URL', 'asazure://eastus2.asazure.windows.net/s');
    h.items['semantic-model/m'] = { state: {} };
    const content = await import('@/app/api/items/_lib/pbi-content-fallback');
    vi.spyOn(content, 'loadContentBackedItem').mockImplementation(async () => doc('semantic-model/m') as any);
    vi.spyOn(content, 'semanticModelDetailFromContent').mockReturnValue({ dataset: { name: 'M' }, tables: [{ name: 'T', columns: [{ name: 'c' }] }] } as any);
    const kept = await import('@/app/api/items/_lib/semantic-model-store');
    vi.spyOn(kept, 'readSmModelState').mockResolvedValue({ tableDescriptions: [] } as any);
    const save = vi.spyOn(kept, 'writeSmModelState').mockResolvedValue(undefined as any);
    const c: Call = { mod: () => import('@/app/api/items/semantic-model/[id]/describe-bulk/route'), verb: 'POST', params: { id: 'm' }, body: { apply: true, tables: [{ table: 'T', description: 'sales' }] } };
    const mine = await run(c);
    // Breaking input: a write to the live model for everyone.
    expect({ status: mine.status, xmla: mine.body.xmla?.ok, says: /tenant admin/.test(mine.body.xmla?.error), saves: save.mock.calls.length, loom: calls('loom') })
      .toEqual({ status: 200, xmla: false, says: true, saves: 1, loom: [] });
    h.oid = 'admin';
    await run(c);
    expect(calls('loom').length).toBeGreaterThan(0);
  });

  it('a model on Analysis Services, or written to Fabric: a tenant admin', async () => {
    for (const [k, v] of Object.entries({ LOOM_BI_BACKEND: 'loom-native', LOOM_AAS_SERVER_NAME: 's', LOOM_AAS_REGION: 'eastus2', LOOM_SUBSCRIPTION_ID: 's', LOOM_DLZ_RG: 'rg' })) vi.stubEnv(k, v);
    const P = { params: { id: 'x' } };
    const aas: [string, Call][] = [
      ['refresh', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/refresh/route'), verb: 'POST', query: 'dbName=theirs' }],
      ['history', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/refresh/route'), verb: 'GET', query: 'dbName=theirs' }],
      ['list', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/refreshes/route'), verb: 'GET', query: 'dbName=theirs' }],
      ['schedule', { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/refresh-schedule/route'), verb: 'PATCH', body: { enabled: false } }],
    ];
    for (const [name, c] of aas) {
      h.oid = 'user';
      const no = await denied(c);
      // Editors show `error`, so it holds the reason. Breaking input: the bare word "forbidden".
      expect({ name, code: no.code, says: /Analysis Services/.test(String(no.error)) }).toEqual({ name, code: 'admin_only', says: true });
      h.oid = 'admin';
      const r = await run(c);
      expect({ name, refused: r.body.code === 'admin_only' }).toEqual({ name, refused: false });
    }
    vi.stubEnv('LOOM_SEMANTIC_BACKEND', 'fabric');
    const fabric: Call = { ...P, mod: () => import('@/app/api/items/semantic-model/[id]/datasource/route'), verb: 'POST', query: 'workspaceId=ws', body: { tables: [{ name: 'T', mode: 'import' }] } };
    h.oid = 'user';
    h.items['semantic-model/x'] = { state: {} };
    const no = await run(fabric);
    expect({ status: no.status, code: no.body.code, wire: h.wire }).toEqual({ status: 403, code: 'admin_only', wire: [] });
  });
});

describe('Fabric changes need a tenant admin', () => {
  const G = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const D = { id: G(1), stageId: G(2), workspaceId: G(3) };
  const FAB: [string, Call][] = [
    ['shortcut create', { mod: () => import('@/app/api/catalog/shortcut/route'), verb: 'POST', body: { workspaceId: G(3), itemId: G(4), name: 'n', target: { adlsGen2: { location: 'l', subpath: '/s' } } } }],
    ['shortcut delete', { mod: () => import('@/app/api/catalog/shortcut/route'), verb: 'DELETE', query: `workspaceId=${G(3)}&itemId=${G(4)}&path=Files&name=n` }],
    ['pipeline create', { mod: () => import('@/app/api/deployment-pipelines/create/route'), verb: 'POST', body: { displayName: 'P', stages: [{ displayName: 'a' }, { displayName: 'b' }] } }],
    ['pipeline deploy', { mod: () => import('@/app/api/deployment-pipelines/[id]/deploy/route'), verb: 'POST', params: D, body: { sourceStageId: G(5), targetStageId: G(2) } }],
    ['stage assign', { mod: () => import('@/app/api/deployment-pipelines/[id]/stages/[stageId]/workspace/route'), verb: 'POST', params: D, body: { workspaceId: G(3) } }],
    ['stage unassign', { mod: () => import('@/app/api/deployment-pipelines/[id]/stages/[stageId]/workspace/route'), verb: 'DELETE', params: D }],
    ['Git connect', { mod: () => import('@/app/api/deployment-pipelines/git/[workspaceId]/connection/route'), verb: 'POST', params: D, body: { provider: 'GitHub', ownerName: 'o', repositoryName: 'r', branchName: 'b', directoryName: '/', connectionId: G(6) } }],
    ['Git disconnect', { mod: () => import('@/app/api/deployment-pipelines/git/[workspaceId]/connection/route'), verb: 'DELETE', params: D }],
    ['Git initialize', { mod: () => import('@/app/api/deployment-pipelines/git/[workspaceId]/initialize/route'), verb: 'POST', params: D }],
    ['Git commit', { mod: () => import('@/app/api/deployment-pipelines/git/[workspaceId]/commit/route'), verb: 'POST', params: D, body: { mode: 'All' } }],
    ['Git update', { mod: () => import('@/app/api/deployment-pipelines/git/[workspaceId]/update/route'), verb: 'POST', params: D, body: { remoteCommitHash: 'x' } }],
  ];
  it.each(FAB)('%s', async (_n, c) => {
    for (const oid of ['user', 'other']) {
      h.oid = oid;
      expect((await denied(c)).code).toBe('admin_only');
    }
    h.oid = 'admin';
    await works(c);
    expect(calls('loom').length).toBeGreaterThan(0);
    h.oid = '';
    await denied(c, 401);
  });
});

describe('Purview entries', () => {
  const glossary = () => import('@/app/api/catalog/glossary/route');
  const register = () => import('@/app/api/catalog/register/route');
  const LH = 'lakehouse/mine';
  const writes = () => h.wire.filter((w) => w.method !== 'GET');
  beforeEach(() => { h.items[LH] = { state: {} }; });

  it('a term: from an item the caller can edit, linked only to that item\'s entry', async () => {
    const c: Call = { mod: glossary, verb: 'POST', body: { term: { name: 'T', glossaryGuid: 'g' } } };
    await denied(c);
    h.oid = 'viewer';
    await denied({ ...c, item: LH });
    h.oid = 'user';
    expect((await run({ ...c, item: LH })).status).toBe(200);
    const linked = { ...c, item: LH, body: { term: { name: 'T', glossaryGuid: 'g' }, applyTo: { entityGuid: 'e1' } } };
    const entry = (qualifiedName?: string) => { h.reply = (_w, m, p) => (m === 'GET' && p.endsWith('/entity/guid/e1') ? { entity: { attributes: { qualifiedName } } } : undefined); };
    // Breaking inputs: the entry of another item, of another type, a path, none.
    for (const name of ['loom://t/ws/lakehouse/other', 'loom://t/ws/warehouse/mine', 'loom://workspaces/ws/items/other', 'https://x/ws/lakehouse/mine', undefined]) {
      entry(name);
      const r = await run(linked);
      expect({ status: r.status, writes: writes() }).toEqual({ status: 403, writes: [] });
    }
    for (const name of ['loom://t/ws/lakehouse/mine', 'loom://workspaces/ws/items/mine']) {
      entry(name);
      const r = await run(linked);
      expect({ status: r.status, applied: r.body.applied }).toEqual({ status: 200, applied: true });
    }
    h.oid = 'admin';
    entry('anything');
    expect((await run({ ...linked, item: undefined })).status).toBe(200);
    h.oid = 'other';
    expect((await run({ mod: glossary, verb: 'GET' })).status).toBe(200);
  });

  const entity = () => writes().map((w) => w.body?.entity?.attributes?.qualifiedName ?? w.body?.entities?.[0]?.attributes?.qualifiedName).find(Boolean);

  it('a Loom item: edit access, and a stored path only when the caller can edit it', async () => {
    const c: Call = { mod: register, verb: 'POST', body: { source: 'onelake', workspaceId: 'ws', itemId: 'mine' } };
    h.oid = 'viewer';
    expect((await denied(c)).error).toMatch(/not edit/);
    h.oid = 'user';
    expect((await run(c)).status).toBe(200);
    expect(entity()).toBe('loom://workspaces/ws/items/mine');
    const abfss = await import('@/lib/azure/lakehouse-abfss');
    vi.spyOn(abfss, 'resolveLakehouseStorage').mockResolvedValue({ ok: true, bound: { container: 'bronze', root: 'lh/mine', abfss: 'abfss://bronze@lake.dfs.core.windows.net/lh/mine' } } as any);
    h.items[LH].state = { adlsContainer: 'bronze', lakehouseRoot: 'lh/mine', storageAccount: 'lake', abfssPath: 'abfss://bronze@lake.dfs.core.windows.net/lh/other/t' };
    expect((await run(c)).status).toBe(200);
    expect(entity()).toBe('loom://workspaces/ws/items/mine');
    h.items[LH].state.abfssPath = 'abfss://bronze@lake.dfs.core.windows.net/lh/mine/t';
    expect((await run(c)).status).toBe(200);
    expect(entity()).toBe('abfss://bronze@lake.dfs.core.windows.net/lh/mine/t');
    // Breaking input: the folder of a lakehouse the caller may only read.
    h.items['lakehouse/theirs'] = { canWrite: false, state: { adlsContainer: 'bronze', lakehouseRoot: 'lh/theirs', storageAccount: 'lake' } };
    vi.mocked(abfss.resolveLakehouseStorage).mockImplementation(async (id: string) => (
      { ok: true, bound: { container: 'bronze', root: `lh/${id}`, abfss: `abfss://bronze@lake.dfs.core.windows.net/lh/${id}` } } as any));
    h.items[LH].state.abfssPath = 'abfss://bronze@lake.dfs.core.windows.net/lh/theirs/t';
    (await import('@/app/api/lakehouse/_lib/storage-read')).resetStorageReadCache();
    expect((await run(c)).status).toBe(200);
    expect(entity()).toBe('loom://workspaces/ws/items/mine');
    h.items['lakehouse/theirs'].canWrite = true;
    (await import('@/app/api/lakehouse/_lib/storage-read')).resetStorageReadCache();
    expect((await run(c)).status).toBe(200);
    expect(entity()).toBe('abfss://bronze@lake.dfs.core.windows.net/lh/theirs/t');
  });

  it('a Fabric item: tenant admin', async () => {
    vi.stubEnv('LOOM_LAKEHOUSE_BACKEND', 'fabric');
    const guid = '00000000-0000-4000-8000-000000000001';
    const c: Call = { mod: register, verb: 'POST', body: { source: 'onelake', workspaceId: guid, itemId: guid, displayName: 'LH' } };
    expect((await denied(c)).code).toBe('admin_only');
    h.oid = 'admin';
    expect((await run(c)).status).toBe(200);
  });

  it('a Unity Catalog table: one that an item the caller can edit created', async () => {
    const uc = await import('@/lib/azure/unity-catalog-client');
    vi.spyOn(uc, 'resolveWorkspaceHostnames').mockResolvedValue(['adb-1.1.azuredatabricks.net', 'adb-2.2.azuredatabricks.net']);
    const c = (host: string): Call => ({ mod: register, verb: 'POST', body: { source: 'unity-catalog', host, fullName: 'c.s.t' } });
    await denied(c('adb-1.1.azuredatabricks.net'));
    own(LH, 'dbx-table:c.s.t');
    h.oid = 'viewer';
    await denied(c('adb-1.1.azuredatabricks.net'));
    h.oid = 'user';
    expect((await run(c('adb-1.1.azuredatabricks.net'))).status).toBe(200);
    // Breaking input: a table of the same name in another workspace.
    expect((await denied(c('adb-2.2.azuredatabricks.net'))).code).toBe('admin_only');
    h.oid = 'admin';
    const past = await run(c('adb-2.2.azuredatabricks.net'));
    // Past the rule; the client then asks which workspaces an administrator connected, which has no store here.
    expect({ status: past.status, code: past.body.code }).toEqual({ status: 503, code: undefined });
  });

  it('a database: the one the open item is connected to', async () => {
    const DB = 'azure-sql-database/db';
    const sql = await import('@/lib/azure/sql-connection-record');
    const pg = await import('@/lib/azure/postgres-connection-record');
    const no = { status: 403, code: 'admin_only' as const, error: 'This item has no record of a connection to that database.' };
    const sqlCheck = vi.spyOn(sql, 'refuseItemSqlTarget').mockImplementation(async (_i, s, d) => (s === 'mine.database.windows.net' && d === 'sales' ? null : no));
    vi.spyOn(pg, 'verifyRecordedPostgresServer').mockImplementation(async (_i, s) => (s === 'pg1' ? { ok: true, id: 'x' } : { ok: false, ...no }));
    const c = (family: string, fqdn: string, database?: string): Call => ({ mod: register, verb: 'POST', item: DB, body: { source: 'azure-database', family, fqdn, database } });
    const ok = c('azure-sql', 'mine.database.windows.net', 'sales');
    await denied(ok); // no such item
    h.items[DB] = { state: {} };
    await denied({ ...ok, item: LH });
    h.oid = 'viewer';
    await denied(ok);
    h.oid = 'user';
    expect(sqlCheck).not.toHaveBeenCalled();
    expect((await run(ok)).status).toBe(200);
    await denied(c('azure-sql', 'mine.database.windows.net', 'other'));
    await denied(c('azure-sql', 'mine.database.windows.net'));
    await denied(c('azure-sql', 'mine.database.windows.net/x', 'sales'), 400);
    expect((await run(c('postgres', 'pg1.postgres.database.azure.com', 'sales'))).status).toBe(200);
    await denied(c('postgres', 'pg2.postgres.database.azure.com', 'sales'));
    // Breaking input: a host that only starts with the server's name.
    await denied(c('postgres', 'pg1.example.com', 'sales'));
    h.oid = 'admin';
    expect((await run({ ...c('azure-sql', 'any.database.windows.net', 'x'), item: undefined })).status).toBe(200);
  });
});

it.each(LISTS.slice(0, 3))('the list of %ss: a refusal by Power BI stays visible next to the items of Loom', async (type, mod) => {
  h.items[`${type}/x`] = { state: { content: { kind: type, tables: [], pages: [], goals: [] } } };
  h.reply = () => refuse();
  const { status, body } = await run({ mod, verb: 'GET', query: 'workspaceId=w' });
  // Breaking input: the list of Loom alone, which reads as "there is nothing in Power BI".
  expect({ status, pbi: body.pbiStatus, says: /no rights/.test(body.pbiError) }).toEqual({ status: 200, pbi: 403, says: true });
  expect((Object.values(body).find(Array.isArray) as unknown[]).length).toBe(1);
  expect(calls('loom')).toEqual([]);
});

describe('whose rights a client uses, decided in the client', () => {
  const each: [string, () => Promise<unknown>][] = [
    ['Power BI', async () => (await import('@/lib/azure/powerbi-client')).listWorkspaces()],
    ['Fabric', async () => (await import('@/lib/azure/fabric-client')).listFabricWorkspaces()],
    ['Power Platform', async () => (await import('@/lib/azure/powerplatform-client')).listPowerApps('env1')],
  ];
  it.each(each)('%s: the caller, a tenant admin, or a named scope', async (_n, call) => {
    const { asLoom } = await import('@/lib/auth/own-account');
    // Breaking inputs: no session, and a caller without a token, that continue with Loom's identity.
    for (const oid of ['', 'user']) {
      Object.assign(h, { oid, userToken: false, wire: [] });
      await expect(call()).rejects.toMatchObject({ status: 403 });
      expect(calls('loom')).toEqual([]);
      await asLoom('test', call);
      expect(calls('loom').length).toBeGreaterThan(0);
    }
    Object.assign(h, { oid: 'admin', wire: [] });
    await call();
    expect(calls('loom').length).toBeGreaterThan(0);
  });

  it('an installer: Loom\'s account in the workspace of the deployment, the caller\'s in another', async () => {
    vi.stubEnv('LOOM_DEFAULT_FABRIC_WORKSPACE', 'ours');
    const { runProvisioner } = await import('@/lib/install/provisioning-engine');
    const { ownAccountOnly } = await import('@/lib/auth/own-account');
    const own = async (oid: string, ws: string) => {
      h.oid = oid;
      let only: boolean | undefined;
      await runProvisioner(async () => { only = ownAccountOnly(); return { status: 'created' }; }, { session: { claims: { oid } }, target: { fabricWorkspaceId: ws } } as any);
      return only;
    };
    expect([await own('user', 'ours'), await own('user', 'theirs'), await own('admin', 'theirs')]).toEqual([false, true, false]);
  });
});

describe('the live Analysis Services model', () => {
  const model = () => import('@/app/api/items/semantic-model/[id]/model/route');
  const at = (id: string, verb: string, body?: unknown, query = ''): Call => ({ mod: model, verb, params: { id }, body, query });
  const measure = { tableName: 'T', measureName: 'M', expression: '1' };
  beforeEach(() => {
    for (const [k, v] of Object.entries({
      LOOM_AAS_REGION: 'eastus2', LOOM_AAS_SERVER_URL: 'asazure://eastus2.asazure.windows.net/ours', LOOM_AAS_SERVER: 'asazure://eastus2.asazure.windows.net/ours',
      LOOM_AAS_DATABASE: 'shared', LOOM_AAS_MODEL: 'shared', LOOM_SEMANTIC_BACKEND: 'aas', LOOM_BI_BACKEND: 'loom-native',
    })) vi.stubEnv(k, v);
    h.items['semantic-model/x'] = { state: { content: { kind: 'semantic-model', tables: [{ name: 'T', columns: [{ name: 'a' }] }] } } };
  });
  const asazure = () => h.wire.filter((w) => w.who === 'loom');

  it('a model page: a model the caller can open, whatever workspace the request names', async () => {
    for (const verb of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      // Breaking input: an id that names nothing, with a workspace of the caller.
      h.oid = 'user';
      expect({ verb, status: (await run(at('none', verb, measure))).status, wire: h.wire }).toEqual({ verb, status: 404, wire: [] });
      h.reply = () => refuse(404);
      const named = await run(at('none', verb, measure, 'workspaceId=ws'));
      expect({ verb, refused: named.status >= 400, loom: asazure() }).toEqual({ verb, refused: true, loom: [] });
      h.reply = undefined;
      h.oid = 'other';
      expect({ verb, status: (await run(at('x', verb, measure))).status, loom: asazure() }).toEqual({ verb, status: 404, loom: [] });
    }
  });

  it('a change on the live model only: a tenant admin', async () => {
    const column = { op: 'alter-column', tableName: 'T', column: { name: 'a', dataType: 'string' } };
    for (const c of [at('x', 'PUT', measure), at('x', 'PATCH', column)]) {
      h.oid = 'user';
      expect((await denied(c)).code).toBe('admin_only');
      h.oid = 'admin';
      const r = await run(c);
      expect({ sent: asazure().length > 0, b: asazure().length ? '' : r.body }).toEqual({ sent: true, b: '' });
    }
  });

  it('the database of a measure is the one of the deployment', async () => {
    h.oid = 'admin';
    await run(at('x', 'PUT', { ...measure, database: 'theirs' }));
    expect(asazure().length).toBeGreaterThan(0);
    expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain('theirs');
  });

  it('calculation groups: saved in Loom, and the answer says that the live model was left alone', async () => {
    const c = at('x', 'POST', { calculationGroups: [{ name: 'G', columnName: 'c', precedence: 1, items: [{ name: 'i', expression: 'SELECTEDMEASURE()' }] }] });
    h.oid = 'user';
    const r = await run(c);
    // Breaking inputs: the write with Loom's identity, and an answer without the reason.
    expect({ status: r.status, ok: r.body.ok, loom: asazure(), says: /tenant admin/.test(JSON.stringify(r.body.steps)) }).toEqual({ status: 200, ok: true, loom: [], says: true });
    h.oid = 'admin';
    const a = await run(c);
    expect({ sent: asazure().length > 0, b: asazure().length ? '' : a.body }).toEqual({ sent: true, b: '' });
  });

  it('an edit by Copilot: saved in Loom, and the note says that the live model was left alone', async () => {
    const c: Call = { mod: () => import('@/app/api/items/semantic-model/[id]/copilot-structure/route'), verb: 'POST', params: { id: 'x' }, body: { action: 'apply', plan: { ops: [{ kind: 'rename-measure', from: 'M', to: 'N' }] } } };
    for (const oid of ['user', 'admin']) {
      h.items['semantic-model/x'] = { state: { model: { measures: [{ name: 'M', schema: 'T', expression: '1' }], relationships: [] } } };
      // Editing takes the owner of the workspace, so the admin is that owner here.
      h.oid = 'user';
      if (oid === 'admin') vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
      const r = await run(c);
      expect({ oid, status: r.status, saved: h.items['semantic-model/x'].state.model.measures[0].name, live: asazure().length > 0, says: /not changed.*tenant admin/.test(r.body.note) })
        .toEqual({ oid, status: 200, saved: 'N', live: oid === 'admin', says: oid === 'user' });
    }
  });

  it('every write and read function of the client', async () => {
    const aas = await import('@/lib/azure/aas-client');
    const reads: ((db: string) => Promise<unknown>)[] = [
      (db) => aas.executeAasQuery('eastus2', 'ours', db, 'EVALUATE T'),
      (db) => aas.executeDax('asazure://eastus2.asazure.windows.net/ours', db, 'EVALUATE T'),
    ];
    const writes: (() => Promise<unknown>)[] = [
      () => aas.postAasRefresh('eastus2', 'ours', 'shared'),
      () => aas.executeTmsl('asazure://eastus2.asazure.windows.net/ours', 'shared', '{}'),
      () => aas.command({}),
      () => aas.executeDqCommand({}),
    ];
    for (const oid of ['user', '']) {
      Object.assign(h, { oid, wire: [] });
      for (const w of writes) await expect(w()).rejects.toMatchObject({ status: 403 });
      expect(await aas.executeAasXmla('{}', 'shared')).toMatchObject({ ok: false, error: expect.stringMatching(/tenant admin/) });
      for (const r of reads) await expect(r('theirs')).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/theirs/) });
      // The name of the deployment's model on another server is another model.
      await expect(aas.executeAasQuery('eastus2', 'other', 'shared', 'EVALUATE T')).rejects.toMatchObject({ status: 403 });
      expect(h.wire).toEqual([]);
      for (const r of reads) await r('shared').catch(() => undefined);
      expect(asazure().length).toBeGreaterThan(0);
      // A deployment may name the server without its address.
      vi.stubEnv('LOOM_AAS_SERVER', 'ours');
      h.wire = [];
      await reads[0]('shared').catch(() => undefined);
      expect(asazure().length).toBeGreaterThan(0);
      await expect(aas.executeAasQuery('westus', 'ours', 'shared', 'EVALUATE T')).rejects.toMatchObject({ status: 403 });
      vi.stubEnv('LOOM_AAS_SERVER', 'asazure://eastus2.asazure.windows.net/ours');
    }
    Object.assign(h, { oid: 'admin', wire: [] });
    for (const r of reads) await r('theirs').catch(() => undefined);
    for (const w of writes) await w().catch(() => undefined);
    expect(asazure().length).toBeGreaterThanOrEqual(4);
  });
});

describe('what Loom keeps for a Power BI dashboard', () => {
  it('people who can open the dashboard: a Loom item, or their own account', async () => {
    const c = (id: string, verb: string, query = ''): Call => ({ mod: () => import('@/app/api/items/dashboard/[id]/route'), verb, params: { id }, query, body: { loomTiles: [], layout: {} } });
    h.kept.rows = { raw: { id: 'raw', loomTiles: [] } };
    h.items['dashboard/d'] = { state: {} };
    for (const verb of ['GET', 'PUT', 'DELETE']) {
      h.kept.store = [];
      // Breaking inputs: an id that names nothing, and a workspace of the caller next to it.
      expect({ verb, status: (await run(c('raw', verb))).status, store: h.kept.store }).toEqual({ verb, status: 404, store: [] });
      h.reply = () => refuse();
      expect({ verb, refused: (await run(c('raw', verb, 'workspaceId=ws'))).status, store: h.kept.store }).toEqual({ verb, refused: 403, store: [] });
      h.reply = undefined;
      expect({ verb, status: (await run(c('d', verb))).status }).toEqual({ verb, status: 200 });
    }
  });
});

it('every route that passes a raw Power BI id also asks Power BI or an item', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const files = (readdirSync('app/api', { recursive: true }) as string[]).filter((f) => f.endsWith('route.ts'))
    .map((f) => ({ f: f.replace(/\\/g, '/'), text: readFileSync(`app/api/${f}`, 'utf8') })).filter(({ text }) => /powerBiId:/.test(text));
  expect(files.length).toBeGreaterThan(10);
  // Breaking input: `powerBiId` on a route that then uses Loom's records or identity without a check.
  expect(files.filter(({ text }) => !/\bownAccount\(|denyPowerBiItem\(|denyAnalysisServices\(/.test(text)).map(({ f }) => f)).toEqual([]);
});

describe('DAX that a person wrote on the Analysis Services model of the deployment', () => {
  const FREE = 'EVALUATE INFO.TABLES()';
  const tile = (query: string, extra: object = {}): Call => ({
    mod: () => import('@/app/api/items/dashboard/[id]/tile-query/route'), verb: 'POST', params: { id: 'd' }, body: { kind: 'dax', query, ...extra },
  });
  const report = (body: object): Call => ({ mod: () => import('@/app/api/items/report/[id]/query/route'), verb: 'POST', params: { id: 'r1' }, body });
  const save = (query: string): Call => ({
    mod: () => import('@/app/api/items/dashboard/[id]/route'), verb: 'PUT', params: { id: 'd' },
    body: { loomTiles: [{ id: 't1', kind: 'dax', title: 'T', query, writtenBy: { oid: 'writer' } }], layout: {} },
  });
  const sent = () => h.wire.filter((w) => w.who === 'loom').length > 0;
  beforeEach(() => {
    for (const [k, v] of Object.entries({
      LOOM_AAS_SERVER: 'asazure://eastus2.asazure.windows.net/ours', LOOM_AAS_DATABASE: 'shared', LOOM_AAS_MODEL: 'shared',
      LOOM_SEMANTIC_BACKEND: 'analysis-services', LOOM_BI_BACKEND: 'loom-native',
    })) vi.stubEnv(k, v);
    h.items['dashboard/d'] = { state: {} };
    h.items['report/r1'] = { state: { dataSource: { kind: 'semantic-model', aasServer: 'asazure://eastus2.asazure.windows.net/ours', aasDatabase: 'shared' }, aasServer: 'asazure://eastus2.asazure.windows.net/ours', aasDatabase: 'shared' } };
    h.kept.rows = {};
  });
  /** Saves the dashboard as `oid`, and keeps what the route wrote. */
  const saveAs = async (oid: string, query: string) => {
    h.oid = oid; h.kept.store = [];
    expect((await run(save(query))).status).toBe(200);
    h.kept.rows.d = h.kept.store.find((s) => s.op === 'write')!.doc;
    return h.kept.rows.d.loomTiles[0].writtenBy;
  };

  it('a dashboard tile: the Scale role, or a saved query whose author has it', async () => {
    // Breaking inputs: own text, a question to the assistant, and text next to a saved tile.
    await denied(tile(FREE));
    await denied(tile('', { nlPrompt: 'all tables' }));
    // The first rows of a table are what a visual shows for a table as its field.
    const rows = await run(tile("EVALUATE TOPN(100, 'My T')"));
    expect({ sent: sent(), b: sent() ? '' : rows.body }).toEqual({ sent: true, b: '' });
    // The body cannot name an author. Breaking input: a `writtenBy` that is kept from the request.
    expect((await saveAs('user', FREE)).oid).toBe('user');
    // Someone who may open the dashboard, and whose own text is refused.
    h.scale = ['writer'];
    h.kept.rows.d.loomTiles[0].writtenBy = { oid: 'writer', tid: 't', upn: 'w@t.com' };
    const seen = await run(tile(FREE));
    expect({ sent: sent(), b: sent() ? '' : seen.body }).toEqual({ sent: true, b: '' });
    await denied(tile(`${FREE} `.replace('TABLES', 'MEASURES')));
    // The author lost the role.
    h.scale = [];
    expect((await denied(tile(FREE))).error).toMatch(/w@t\.com/);
  });

  it('saving a dashboard again does not make a query one\'s own', async () => {
    h.scale = ['admin'];
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'nobody');
    expect((await saveAs('user', FREE)).oid).toBe('user');
    h.items['dashboard/d'] = { state: {} };
    expect((await saveAs('user', `${FREE} -- checked`)).oid).toBe('user');
    const { recordTileAuthors } = await import('@/lib/api/own-dax');
    const doc = (writtenBy?: object) => ({ loomTiles: [{ id: 'x', kind: 'dax', title: 'T', query: FREE, ...(writtenBy ? { writtenBy } : {}) }] }) as any;
    const next = doc({ oid: 'made-up' });
    recordTileAuthors({ claims: { oid: 'admin' } } as any, next, doc({ oid: 'user' }));
    expect(next.loomTiles[0].writtenBy).toEqual({ oid: 'user' });
    // No record stays no record: the reader of the refusal is told to change the query.
    const old = doc({ oid: 'made-up' });
    recordTileAuthors({ claims: { oid: 'admin' } } as any, old, doc());
    expect(old.loomTiles[0].writtenBy).toBeUndefined();
  });

  it('a report: fields for everyone who can open it, own text with the Scale role', async () => {
    const fields = [
      { visual: { type: 'bar', wells: { category: [{ table: 'T', column: 'a' }], values: [{ measure: 'M (x)' }] } } },
      { visual: { type: 'card', field: "'My T'[Amount (USD)]" } },
      { visual: { type: 'table', field: 'Sales Orders' } },
    ];
    const text = [
      { query: FREE }, { visual: { type: 'table', field: FREE } }, { visual: { type: 'table', field: 'evaluate Sales' } },
      { visual: { type: 'table', field: "FILTER(ALL('T'), TRUE())" } }, { visual: { type: 'card', field: '[a] + INFO.TABLES()' } },
    ];
    for (const b of fields) {
      const r = await run(report(b));
      expect({ b, sent: sent(), r: sent() ? '' : r.body }).toEqual({ b, sent: true, r: '' });
    }
    for (const b of text) {
      h.scale = [];
      expect((await denied(report(b))).error).toMatch(/Scale role/);
      h.scale = ['user'];
      await run(report(b));
      expect({ b, sent: sent() }).toEqual({ b, sent: true });
    }
  });

  it('a query on a semantic model: the caller has the Scale role; fields need none', async () => {
    const { evalDax } = await import('@/lib/azure/tabular-eval-client');
    h.wire = [];
    await expect(evalDax('x', FREE, 'user')).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/Scale role/) });
    h.oid = '';
    await expect(evalDax('x', FREE, 'user')).rejects.toMatchObject({ status: 403 });
    expect(h.wire).toEqual([]);
    h.oid = 'user';
    await evalDax('x', "EVALUATE TOPN(1, 'T')", 'user', undefined, true).catch(() => undefined);
    expect(sent()).toBe(true);
    h.scale = ['user']; h.wire = [];
    await evalDax('x', FREE, 'user').catch(() => undefined);
    expect(sent()).toBe(true);
  });

  it('the refresh policy of a table: a tenant admin', async () => {
    const policy = { rollingWindowGranularity: 'month', rollingWindowPeriods: 1, incrementalGranularity: 'day', incrementalPeriods: 1 };
    const c: Call = { mod: () => import('@/app/api/items/semantic-model/[id]/refresh-policy/route'), verb: 'PUT', params: { id: 'x' }, body: { tableName: 'T', policy } };
    h.items['semantic-model/x'] = { state: {} };
    h.scale = ['user'];
    // The code is the route's: the client also refuses, with another answer.
    expect((await denied(c)).code).toBe('admin_only');
    h.oid = 'admin';
    const r = await run(c);
    expect({ sent: sent(), b: sent() ? '' : r.body }).toEqual({ sent: true, b: '' });
  });
});

describe('Fabric: the catalog and the activator', () => {
  const at = (route: Call['mod'], query: string, params = {}, verb = 'GET'): Call => ({ mod: route, verb, query, params, body: { displayName: 'N' } });
  const WS = '11111111-1111-1111-1111-111111111111';
  it.each([
    ['permissions', at(() => import('@/app/api/catalog/permissions/route'), `source=onelake&workspaceId=${WS}`)],
    ['lineage', at(() => import('@/app/api/catalog/lineage/route'), `source=onelake&workspaceId=${WS}&id=${WS}`)],
    ['lineage of an item', at(() => import('@/app/api/catalog/lineage/item/route'), `source=onelake&workspaceId=${WS}&id=${WS}`)],
  ] as [string, Call][])('%s of a workspace: a tenant admin', async (_n, c) => {
    // `user` has a token of their own here, which is not enough. The code is the
    // route's: the client also refuses, with another answer.
    expect((await denied(c)).code).toBe('admin_only');
    h.oid = 'admin';
    h.reply = (_w, _m, p) => (/getInfo|scanStatus/.test(p) ? { id: 's', status: 'Succeeded' } : undefined);
    await run(c);
    expect(calls('loom').length).toBeGreaterThan(0);
  });

  it('the admin API is closed in the client too, inside a scope of the caller', async () => {
    const { getWorkspaceLineage } = await import('@/lib/azure/onelake-catalog-client');
    h.wire = [];
    await expect(getWorkspaceLineage(WS)).rejects.toMatchObject({ status: 403 });
    expect(h.wire).toEqual([]);
  });

  const activator = () => import('@/app/api/items/activator/[id]/route');
  const ACT: [string, Call][] = [
    ...['GET', 'PUT', 'DELETE'].map((v) => [v, at(activator, 'workspaceId=other-ws', { id: WS }, v)] as [string, Call]),
    ['start', at(() => import('@/app/api/items/activator/[id]/start/route'), 'workspaceId=other-ws', { id: WS }, 'POST')],
    ['stop', at(() => import('@/app/api/items/activator/[id]/stop/route'), 'workspaceId=other-ws', { id: WS }, 'POST')],
    ['create', at(() => import('@/app/api/items/activator/route'), 'workspaceId=other-ws', {}, 'POST')],
  ];
  it.each(ACT)('activator %s on Fabric: access to the workspace first, then the caller\'s own account', async (_n, c) => {
    vi.stubEnv('LOOM_ACTIVATOR_BACKEND', 'fabric');
    // Breaking input: a workspace that the caller cannot open.
    await denied(c, 404);
    const mine = { ...c, query: `workspaceId=${MY_WS}` };
    h.userToken = false;
    const none = await run(mine);
    expect({ refused: none.status >= 400, loom: calls('loom'), b: none.status >= 400 ? '' : none.body }).toEqual({ refused: true, loom: [], b: '' });
    h.userToken = true;
    await run(mine);
    expect(calls('user').length).toBeGreaterThan(0);
    expect(calls('loom')).toEqual([]);
  });
});

describe('installing into the Fabric workspace of the deployment', () => {
  const OURS = '22222222-2222-2222-2222-222222222222';
  const THEIRS = '33333333-3333-3333-3333-333333333333';
  const ID = '44444444-4444-4444-4444-444444444444';
  type Kind = [type: string, file: string, name: string, target: object];
  const KINDS: Kind[] = [
    ['report', 'report', 'reportProvisioner', { semanticBackend: 'powerbi' }],
    ['eventstream', 'eventstream', 'eventstreamProvisioner', { eventBackend: 'fabric' }],
    ['KQL dashboard', 'kql-dashboard', 'kqlDashboardProvisioner', { dashboardBackend: 'fabric', kustoClusterUri: 'https://adx.eastus2.kusto.windows.net', kustoDatabase: 'db' }],
    ['lakehouse', 'lakehouse', 'lakehouseProvisioner', { lakehouseBackend: 'fabric' }],
    ['activator', 'activator', 'activatorProvisioner', { activatorBackend: 'fabric' }],
    ['data pipeline', 'data-pipeline', 'dataPipelineProvisioner', { pipelineBackend: 'fabric' }],
    ['mirrored database', 'mirrored-database', 'mirroredDatabaseProvisioner', { mirrorBackend: 'fabric' }],
    ['notebook', 'notebook', 'notebookProvisioner', { notebookBackend: 'fabric' }],
  ];
  const load: Record<string, () => Promise<any>> = {
    report: () => import('@/lib/install/provisioners/report'),
    eventstream: () => import('@/lib/install/provisioners/eventstream'),
    'kql-dashboard': () => import('@/lib/install/provisioners/kql-dashboard'),
    lakehouse: () => import('@/lib/install/provisioners/lakehouse'),
    activator: () => import('@/lib/install/provisioners/activator'),
    'data-pipeline': () => import('@/lib/install/provisioners/data-pipeline'),
    'mirrored-database': () => import('@/lib/install/provisioners/mirrored-database'),
    notebook: () => import('@/lib/install/provisioners/notebook'),
    'semantic-model': () => import('@/lib/install/provisioners/semantic-model'),
  };
  const CONTENT = {
    cells: [{ type: 'code', lang: 'pyspark', source: 'x' }], pages: [{ name: 'P', visuals: [] }], tiles: [], tables: [], activities: [], nodes: [], sources: [], database: 'db',
  };
  const COLLECTION = /\/(reports|eventstreams|kqlDashboards|lakehouses|reflexes|dataPipelines|mirroredDatabases|notebooks)$/;
  const fabric = (existing: string[], create: () => object) => (_w: string, m: string, p: string): object | undefined => {
    if (/semanticModels$/.test(p)) return { value: [{ id: 'sm', displayName: 'Mine' }] };
    if (!COLLECTION.test(p)) return undefined;
    return m === 'POST' ? create() : { value: existing.map((id) => ({ id, displayName: 'Mine' })) };
  };
  const install = async ([type, file, name, target]: Kind, ws = OURS, content: object = CONTENT) => {
    void type;
    const { runProvisioner } = await import('@/lib/install/provisioning-engine');
    const p = (await load[file]())[name];
    h.wire = [];
    return runProvisioner(p, {
      session: { claims: { oid: h.oid, tid: 't' }, exp: 9e9 }, cosmosItemId: 'x', workspaceId: 'ws', displayName: 'Mine', appId: 'app', content,
      target: { mode: 'shared', fabricWorkspaceId: ws, ...target },
    } as any);
  };
  const changed = () => h.wire.filter((w) => w.method !== 'GET').map((w) => `${w.method} ${w.path}`);
  beforeEach(() => {
    vi.stubEnv('LOOM_DEFAULT_FABRIC_WORKSPACE', OURS);
    vi.stubEnv('LOOM_NOTEBOOK_BACKEND', 'fabric');
    vi.stubEnv('LOOM_MIRROR_SOURCE_CONNECTION_ID', ID);
    h.items = { 'any/x': { state: {} }, 'any/other': { state: {} } };
  });

  it.each(KINDS)('%s: an object with the name of the item is updated only when the item recorded it', async (...k) => {
    h.reply = fabric([ID], () => ({ id: ID }));
    // Breaking input: the name alone.
    const no = await install(k);
    expect({ gate: no.gate, status: no.status, says: /did not create it/.test(no.error ?? ''), changed: changed() }).toEqual({ status: 'failed', says: true, changed: [] });
    own('any/x', `fabric-object:${OURS}/${ID}`);
    expect((await install(k)).status).not.toBe('failed');
    // Another item's object, although the install receipt of this item names it.
    h.items['any/x'] = { state: { provisioning: { resourceId: ID } } };
    own('any/other', `fabric-object:${OURS}/${ID}`);
    expect({ status: (await install(k)).status, changed: changed() }).toEqual({ status: 'failed', changed: [] });
    // The receipt of an install from before the record, when nobody else records the object.
    own('any/other');
    expect((await install(k)).status).not.toBe('failed');
    expect(records('any/x')).toEqual([`fabric-object:${OURS}/${ID}`]);
  });

  it.each(KINDS)('%s: a tenant admin may update any, and an object without a record becomes the item\'s', async (...k) => {
    h.reply = fabric([ID], () => ({ id: ID }));
    // Another item's object stays that item's.
    h.items['any/x'] = { state: {} };
    own('any/other', `fabric-object:${OURS}/${ID}`);
    h.oid = 'admin';
    expect((await install(k)).status).not.toBe('failed');
    expect(records('any/x')).toEqual([]);
    // An object that no item records becomes this item's, so its editors can update it from then on.
    own('any/other');
    expect((await install(k)).status).not.toBe('failed');
    expect(records('any/x')).toEqual([`fabric-object:${OURS}/${ID}`]);
    h.oid = 'user';
    expect((await install(k)).status).not.toBe('failed');
  });

  it.each([...KINDS, ['semantic model', 'semantic-model', 'semanticModelProvisioner', { semanticBackend: 'powerbi' }] as Kind])('%s: the reason when the caller\'s own account cannot be used', async (...k) => {
    h.userToken = false;
    h.reply = fabric([], () => ({ id: ID }));
    // Every caller of a provisioner shows the message of an error that it throws.
    const r = await install(k, THEIRS, { ...CONTENT, tables: [{ name: 'T', columns: [{ name: 'a', dataType: 'string' }] }] })
      .catch((e: Error) => ({ status: 'failed', error: e.message, gate: undefined }));
    // Breaking input: advice about Loom's identity, or no reason.
    expect({ ok: ['created', 'exists'].includes(r.status), text: JSON.stringify([r.gate, r.error]) }).toEqual({ ok: false, text: expect.stringContaining('A Loom tenant admin can also do this for you.') });
    expect(JSON.stringify(r.gate ?? '')).not.toContain('UAMI');
  });

  it.each(KINDS)('%s: a new object belongs to the item, also when Fabric answers without its id', async (...k) => {
    h.reply = fabric([], () => ({ id: ID }));
    await install(k);
    expect(records('any/x')).toEqual([`fabric-object:${OURS}/${ID}`]);
    // Accepted, no id: the next run finds the object by name and takes it.
    h.items['any/x'] = { state: {} };
    h.reply = fabric([], () => Response.json({}, { status: 202 }));
    await install(k).catch(() => undefined);
    expect(records('any/x').length).toBe(1);
    h.reply = fabric([ID], () => ({ id: ID }));
    expect((await install(k)).status).not.toBe('failed');
    expect(records('any/x')).toEqual([`fabric-object:${OURS}/${ID}`]);
    // Refused: nothing was created, so nothing is the item's.
    h.items['any/x'] = { state: {} };
    h.reply = fabric([], () => refuse(409));
    await install(k).catch(() => undefined);
    expect(records('any/x')).toEqual([]);
  });

  it('another workspace: the caller\'s own account, and Fabric decides', async () => {
    h.reply = fabric([ID], () => ({ id: ID }));
    const r = await install(KINDS[3], THEIRS);
    expect({ failed: r.status === 'failed', loom: calls('loom'), user: calls('user').length > 0 }).toEqual({ failed: false, loom: [], user: true });
    h.userToken = false;
    await install(KINDS[3], THEIRS).catch(() => undefined);
    expect(calls('loom')).toEqual([]);
  });

  it('targetOverrides of an app install: a tenant admin', async () => {
    const c = (targetOverrides?: object): Call => ({
      mod: () => import('@/app/api/apps/[id]/install/route'), verb: 'POST', params: { id: 'no-such-app' }, body: { workspaceId: 'ws', ...(targetOverrides ? { targetOverrides } : {}) },
    });
    for (const o of [{ fabricWorkspaceId: THEIRS }, { warehouseServer: 'x' }, { adlsAccount: 'x' }, { lakehouseBackend: 'fabric' }]) {
      expect((await denied(c(o))).code).toBe('admin_only');
    }
    expect((await run(c())).status).toBe(404); // past the rule: the app does not exist
    h.oid = 'admin';
    expect((await run(c({ adlsAccount: 'x' }))).status).toBe(404);
  });
});

it('one module gives the tokens: the person, a tenant admin, or a named scope', async () => {
  const t = await import('@/lib/auth/service-token');
  const { asLoom } = await import('@/lib/auth/own-account');
  const PERSONAL: [string, () => Promise<string>][] = [
    ['Power BI', () => t.powerBiToken('s')], ['Fabric', () => t.fabricToken()], ['Dataverse', () => t.dataverseToken('s')],
  ];
  const LOOM: [string, () => Promise<string>][] = [
    ['Power Platform', () => t.powerPlatformLoomToken('s')], ['Analysis Services write', () => t.analysisServicesToken('s', 'write')],
    ['Analysis Services read', () => t.analysisServicesToken('s', { database: 'theirs' })],
  ];
  for (const [name, call] of [...PERSONAL, ...LOOM]) {
    Object.assign(h, { oid: 'user', userToken: false });
    await expect(call(), name).rejects.toMatchObject({ status: 403 });
    expect([name, await asLoom('test', call)]).toEqual([name, 'loom']);
    h.oid = 'admin';
    expect([name, await call()]).toEqual([name, 'loom']);
  }
  Object.assign(h, { oid: 'user', userToken: true });
  for (const [name, call] of PERSONAL) expect([name, await call()]).toEqual([name, 'user']);
  // The caller's error type carries the refusal.
  await expect(t.fabricToken('s', { error: (m, status) => Object.assign(new TypeError(m), { status }) })).resolves.toBe('user');
});
