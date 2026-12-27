/**
 * Who may use a notebook session, an alert, a serving endpoint, a compute, the
 * Data API preview, a Stream Analytics input or output and an API of the shared
 * services, through the real routes and clients. Only the session, the item
 * lookup, the item store, the domain role and the network are stubs.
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
    LOOM_BRONZE_URL: 'https://lake.dfs.core.windows.net/bronze',
    LOOM_LOG_ANALYTICS_RESOURCE_ID: `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.OperationalInsights/workspaces/law`,
  });
  for (const k of ['LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_NOTEBOOK_BACKEND', 'LOOM_MODEL_SERVING_BACKEND', 'LOOM_ASA_SUB']) delete process.env[k];
  return {
    oid: 'user', dlz: false, tokens: 0, storeDown: false, lostAnswer: false,
    items: {} as Record<string, { canWrite?: boolean; state: Record<string, any> }>,
    reply: undefined as undefined | ((method: string, path: string, body: any) => object | undefined),
  };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C, ClientSecretCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; } }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com', name: h.oid }, exp: 9e9 } : null) }));
const doc = (key: string) => {
  const [itemType, id] = key.split('/');
  return { id, itemType, workspaceId: 'ws', displayName: id, state: structuredClone(h.items[key].state) };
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
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async () => h.dlz }));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/azure/feature-store-client', async (orig) => ({
  ...(await orig<object>()), onlineStoreGate: () => null, lookupOnlineFeatures: async () => ({ found: true, features: { id: 1 }, onlineTable: 't' }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
/** Like Cosmos: one document for each id, and a write under an old etag fails. It does not expire documents. */
const claims = vi.hoisted(() => new Map<string, { etag: string; ts: number; owner?: string }>());
let etags = 0;
const writeClaim = (id: string, owner?: string) => {
  const etag = `e${etags += 1}`;
  claims.set(id, { etag, ts: Math.floor(Date.now() / 1000), owner });
  return etag;
};
const sameEtag = (id: string, o?: { accessCondition?: { condition: string } }) => {
  if (o?.accessCondition && o.accessCondition.condition !== claims.get(id)?.etag) throw Object.assign(new Error('changed'), { code: 412 });
};
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  rateLimitsContainer: async () => ({
    items: {
      create: async (d: { id: string; owner?: string }) => {
        if (claims.has(d.id)) throw Object.assign(new Error('conflict'), { code: 409 });
        // The document is there, and the client sends the create again.
        if (h.lostAnswer) { h.lostAnswer = false; writeClaim(d.id, d.owner); throw Object.assign(new Error('conflict'), { code: 409 }); }
        return { resource: { ...d, _etag: writeClaim(d.id, d.owner) } };
      },
    },
    item: (id: string) => ({
      read: async () => {
        const c = claims.get(id);
        return { resource: c && { id, key: id, owner: c.owner, _etag: c.etag, _ts: c.ts } };
      },
      replace: async (d: { owner?: string }, o?: any) => { if (h.storeDown) throw Object.assign(new Error('down'), { code: 503 }); sameEtag(id, o); sent.push('GET claim'); return { resource: { ...d, _etag: writeClaim(id, d.owner) } }; },
      delete: async (o?: any) => { sameEtag(id, o); claims.delete(id); },
    }),
  }),
  workspacesContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: ['user', 'admin'].includes(h.oid) ? { id: 'ws', tenantId: h.oid } : undefined }) }),
  }),
  itemsContainer: async () => ({
    items: {
      query: (q: any) => ({
        fetchAll: async () => {
          const arg = (n: string) => q.parameters?.find((p: any) => p.name === n)?.value;
          const all = Object.keys(h.items).map(doc);
          if (arg('@refs')) return { resources: all.filter((i) => arg('@refs').some((r: string) => i.state.sharedObjectsCreated?.includes(r))) };
          if (arg('@e')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.includes(arg('@e'))) };
          if (/AS dabConfig/.test(q.query)) return { resources: all.filter((i) => i.itemType === arg('@t')).map((i) => ({ id: i.id, dabConfig: i.state.dabConfig })) };
          if (/itemType = 'lakehouse'/.test(q.query)) return { resources: all.filter((i) => i.itemType === 'lakehouse').map((i) => ({ ...i, ...i.state })) };
          if (arg('@types')) return { resources: all.filter((i) => arg('@types').includes(i.itemType)) };
          return { resources: all.filter((i) => (!arg('@id') || i.id === arg('@id')) && (!arg('@t') || arg('@t') === i.itemType)) };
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
const changes = () => sent.filter((s) => !s.startsWith('GET'));
/** True when the request asked for its claim again right before its first change. */
const askedBeforeChange = () => sent[sent.findIndex((s) => !s.startsWith('GET')) - 1] === 'GET claim';

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  h.reply = undefined; sent = []; bodies = []; claims.clear();
  Object.assign(h, { oid: 'user', dlz: false, tokens: 0 });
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
/** A refusal asks for no token and sends nothing. */
async function denied(c: Call, status = 403) {
  const r = await run(c);
  const b = await r.json();
  expect({ status: r.status, sent, tokens: h.tokens, b: r.status === status ? '' : b }).toEqual({ status, sent: [], tokens: 0, b: '' });
  if (status === 403) expect(String(b.reason ?? b.error).length).toBeGreaterThan(30);
  return b;
}
/** Past the check: the service was called. */
async function works(c: Call) {
  const r = await run(c);
  expect({ status: r.status, b: r.status === 403 ? await r.clone().json() : '' }).toEqual({ status: r.status, b: '' });
  expect(sent.length).toBeGreaterThan(0);
  return r;
}
const as = (oid: string, dlz = false) => { h.oid = oid; h.dlz = dlz; };

describe('computes and other shared capacity need the Scale role', () => {
  const compute = { name: 'cpu', computeType: 'AmlCompute', vmSize: 'Standard_DS3_v2' };
  const CALLS: [string, Call][] = [
    ['compute create', { mod: () => import('@/app/api/items/compute/route'), verb: 'POST', body: compute }],
    ['compute delete', { mod: () => import('@/app/api/items/compute/[id]/route'), verb: 'DELETE', params: { id: 'cpu' } }],
    ['compute start', { mod: () => import('@/app/api/items/compute/[id]/start/route'), verb: 'POST', params: { id: 'cpu' } }],
    ['compute stop', { mod: () => import('@/app/api/items/compute/[id]/stop/route'), verb: 'POST', params: { id: 'cpu' } }],
    ['hub compute start', { mod: () => import('@/app/api/foundry/computes/[id]/start/route'), verb: 'POST', params: { id: 'cpu' } }],
    ['compute instance create', { mod: () => import('@/app/api/aml/compute-instances/route'), verb: 'POST', body: { name: 'ci-team', vmSize: 'Standard_DS3_v2' } }],
    ['evaluation create', { mod: () => import('@/app/api/items/evaluation/route'), verb: 'POST', body: { project: 'p', displayName: 'e', datasetId: 'd', evaluatorIds: ['x'] } }],
    ['cluster ingestion capacity', { mod: () => import('@/app/api/items/eventhouse/[id]/capacity/route'), verb: 'POST', params: { id: 'eh' }, body: { patch: { IngestionCapacity: { ClusterMaximumConcurrentOperations: 8, CoreUtilizationCoefficient: 0.5 } } } }],
  ];
  it.each(CALLS)('%s', async (_n, c) => {
    h.items['eventhouse/eh'] = { state: {} };
    for (const oid of ['user', 'viewer', 'other']) { as(oid); await denied({ ...c, item: 'report/r1' }); }
    as('user', true);
    await works(c);
    as('');
    await denied(c, 401);
  });
  it('the runtime scale set', async () => {
    const c: Call = { mod: () => import('@/app/api/loom/shir/route'), verb: 'POST', body: { capacity: 1 } };
    await denied(c);
    as('user', true);
    expect((await run(c)).status).not.toBe(403);
  });
});

describe('a compute instance is run by its own user or the Scale role', () => {
  const CI = '@/app/api/aml/compute-instances/[name]';
  const calls = (name: string): [string, Call][] => [
    ['start', { mod: () => import('@/app/api/aml/compute-instances/[name]/start/route'), verb: 'POST', params: { name } }],
    ['stop', { mod: () => import('@/app/api/aml/compute-instances/[name]/stop/route'), verb: 'POST', params: { name } }],
    ['idle shutdown', { mod: () => import('@/app/api/aml/compute-instances/[name]/idle-shutdown/route'), verb: 'POST', params: { name }, body: { idleTtl: 'PT30M' } }],
  ];
  beforeEach(() => {
    h.reply = (m, p) => {
      const name = /\/computes\/([^/]+)$/.exec(p)?.[1];
      if (m !== 'GET' || !name) return undefined;
      return { name, properties: { computeType: 'ComputeInstance', properties: { personalComputeInstanceSettings: { assignedUser: { objectId: name === 'ci-mine' ? 'user' : 'someone' } } } } };
    };
  });
  it.each(calls('x').map(([n], i) => [n, i] as const))(`%s (${CI})`, async (_n, i) => {
    // Breaking inputs: any signed-in user; the name of the instance instead of its assigned user.
    const theirs = await run(calls('ci-theirs')[i][1]);
    expect({ status: theirs.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    await works(calls('ci-mine')[i][1]);
    expect(changes()).toHaveLength(1);
    as('user', true);
    await works(calls('ci-theirs')[i][1]);
    expect(changes()).toHaveLength(1);
  });
});

describe('deployment-wide settings need a tenant admin', () => {
  const CALLS: [string, Call][] = [
    ['governance domain create', { mod: () => import('@/app/api/governance/domains/route'), verb: 'POST', body: { name: 'Finance' } }],
    ['Spark cleanup of a test run', { mod: () => import('@/app/api/admin/spark/uat-cleanup/route'), verb: 'POST', body: { runTag: 'uat-1' } }],
    ['project create', { mod: () => import('@/app/api/items/ai-foundry-project/route'), verb: 'POST', body: { name: 'p', displayName: 'P' } }],
    ['project delete', { mod: () => import('@/app/api/items/ai-foundry-project/[id]/route'), verb: 'DELETE', params: { id: 'p' } }],
    ['blocklist save', { mod: () => import('@/app/api/items/content-safety/blocklists/route'), verb: 'POST', body: { name: 'b' } }],
    ['blocklist delete', { mod: () => import('@/app/api/items/content-safety/blocklists/route'), verb: 'DELETE', query: 'name=b' }],
    ['blocklist item add', { mod: () => import('@/app/api/items/content-safety/blocklists/items/route'), verb: 'POST', query: 'name=b', body: { items: [{ text: 't' }] } }],
    ['blocklist item delete', { mod: () => import('@/app/api/items/content-safety/blocklists/items/route'), verb: 'DELETE', query: 'name=b&id=1' }],
    ['catalog domain create', { mod: () => import('@/app/api/catalog/domains/route'), verb: 'POST', body: { name: 'd' } }],
    ['catalog domain delete', { mod: () => import('@/app/api/catalog/domains/route'), verb: 'DELETE', query: 'id=d' }],
    ['grant add', { mod: () => import('@/app/api/catalog/permissions/route'), verb: 'POST', body: { source: 'unity-catalog' } }],
    ['grant remove', { mod: () => import('@/app/api/catalog/permissions/route'), verb: 'DELETE', body: { source: 'unity-catalog' } }],
  ];
  it.each(CALLS)('%s', async (_n, c) => {
    // The Scale role is not enough either.
    for (const oid of ['user', 'viewer', 'other']) {
      as(oid, true);
      expect((await denied({ ...c, item: 'report/r1' })).code).toBe('admin_only');
    }
    as('admin');
    expect((await run(c)).status).not.toBe(403);
  });
});

describe('alert rules', () => {
  const POST = () => import('@/app/api/monitor/alerts/route');
  const rule = { name: 'late', query: 'T | count', operator: 'GreaterThan', threshold: 1, severity: 3, evaluationFrequency: 'PT5M', windowSize: 'PT5M' };
  const page = (name: string): [string, Call][] => [
    ['enable', { mod: POST, verb: 'POST', body: { _action: 'patch', name, enabled: true } }],
    ['save', { mod: POST, verb: 'POST', body: { _action: 'upsert', rule: { ...rule, name } } }],
    ['delete', { mod: POST, verb: 'POST', body: { _action: 'delete', name } }],
  ];
  const item = (verb: string, alertId?: string, body?: object): Call => ({
    mod: () => import('@/app/api/items/[type]/[id]/alerts/route'), verb, params: { type: 'warehouse', id: 'wh' }, query: alertId ? `alertId=${encodeURIComponent(alertId)}` : '', body,
  });
  /** The rules there are, each with this query. */
  const existing = (query = rule.query) => ({ value: ['late', 'mine'].map((name) => ({ name, id: `/x/${name}`, properties: { enabled: true, criteria: { allOf: [{ query, operator: 'GreaterThan', threshold: 1 }] } } })) });
  const listOf = (path: string, query?: string) => (/\/scheduledQueryRules$/i.test(path) ? existing(query) : undefined);
  beforeEach(() => {
    h.reply = (_m, p) => listOf(p);
    h.items['warehouse/wh'] = { state: { sharedObjectsCreated: ['alert:mine', 'dbx-alert:a-1'] } };
    // The name in editable state is not a record.
    h.items['warehouse/wh2'] = { state: { alertId: 'late', alerts: ['late'] } };
  });
  it.each(page('x').map(([n], i) => [n, i] as const))('%s on the Monitor page needs the item that created the rule, or the Scale role', async (_n, i) => {
    await denied(page('late')[i][1]);
    as('viewer');
    await denied(page('mine')[i][1]);
    as('user');
    await works(page('mine')[i][1]);
    as('other', true);
    await works(page('late')[i][1]);
  });
  it('new query text needs the Scale role, on the Monitor page and on the item', async () => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    h.reply = (_m, p) => listOf(p, 'T | where secret');
    const text = { name: 'mine', sql: rule.query, op: 'GREATER_THAN', threshold: 1 };
    const saves = [page('mine')[1][1], item('PATCH', 'mine', text), item('POST', undefined, { ...text, name: 'fresh' })];
    for (const c of saves) {
      as('user');
      const r = await run(c);
      expect({ status: r.status, changes: changes() }).toEqual({ status: 403, changes: [] });
      expect((await r.json()).reason).toContain('Scale role');
      as('user', true);
      h.reply = (m, p) => (m === 'GET' && /scheduledQueryRules\/fresh$/i.test(p) ? Response.json({}, { status: 404 }) : listOf(p, 'T | where secret'));
      expect((await works(c)).status).toBe(200);
      expect(changes()).toHaveLength(1);
    }
    // An editor of the item keeps the query and changes the rest.
    as('user');
    expect((await works(item('PATCH', 'mine', { ...text, sql: ' T | where secret ', threshold: 5 }))).status).toBe(200);
  });
  it('the list stays open, and deleting a rule drops its record', async () => {
    as('other');
    await works({ mod: POST, verb: 'POST', body: { _action: 'list-scheduled' } });
    as('user');
    await works(page('Mine')[2][1]);
    expect(h.items['warehouse/wh'].state.sharedObjectsCreated).toEqual(['dbx-alert:a-1']);
  });
  it('on an item: Databricks alerts', async () => {
    // Breaking inputs: write access to any item is enough; the alert id is not compared.
    const change = { name: 'n', column: 'c', op: 'GREATER_THAN', threshold: 1 };
    await denied(item('PATCH', 'a-2', change));
    await denied(item('DELETE', 'a-2'));
    await works(item('PATCH', 'a-1', change));
    // The Scale role gives an unrecorded alert to the item it opens it from.
    as('user', true);
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const held = await withObjectClaim('dbx-alert:a-2', () => run(item('PATCH', 'a-2', change)));
    // Breaking input: answer as if the item now owned the alert.
    expect(await (held as any).value.json()).toMatchObject({ ok: true, ownerRecorded: false, message: expect.stringContaining('10 minutes') });
    expect((await (await works(item('PATCH', 'a-2', change))).json()).ownerRecorded).toBeUndefined();
    as('user');
    await works(item('DELETE', 'a-2'));
    expect(askedBeforeChange()).toBe(true);
    expect(h.items['warehouse/wh'].state.sharedObjectsCreated).toEqual(['alert:mine', 'dbx-alert:a-1']);
    // Creating one records it.
    const warehouse = { id: 'w', name: 'wh', tags: { custom_tags: [{ key: 'loom_item_id', value: 'sw' }] } };
    h.reply = (m, p) => (m === 'POST' ? { id: p.endsWith('/alerts') ? 'a-9' : 'q-9' } : warehouse);
    h.items['databricks-sql-warehouse/sw'] = { state: {} };
    await works(item('POST', undefined, { ...change, sql: 'SELECT 1', warehouseId: 'w' }));
    expect(h.items['warehouse/wh'].state.sharedObjectsCreated).toContain('dbx-alert:a-9');
  });
  it('on an item in Azure Government: a save says when the owner was not recorded', async () => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    as('user', true);
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const held = await withObjectClaim('alert:late', () => run(item('PATCH', 'late', { name: 'late', sql: 'T | count', op: 'GREATER_THAN', threshold: 1 })));
    expect(await (held as any).value.json()).toMatchObject({ ok: true, ownerRecorded: false });
  });
  it('on an item in Azure Government: Azure Monitor rules', async () => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    const rules = new Set(['late', 'mine']);
    h.reply = (m, p) => {
      const name = decodeURIComponent(/\/scheduledQueryRules\/([^/]+)$/i.exec(p)?.[1] ?? '');
      return m === 'GET' && name && !rules.has(name) ? Response.json({}, { status: 404 }) : listOf(p);
    };
    const save = (name: string) => ({ name, sql: 'T | count', op: 'GREATER_THAN', threshold: 1 });
    // Breaking input: create without looking the name up, which would replace the rule.
    const taken = await run(item('POST', undefined, save('late')));
    expect({ status: taken.status, changes: changes() }).toEqual({ status: 409, changes: [] });
    as('user', true);
    await works(item('POST', undefined, save('fresh')));
    as('user');
    expect(h.items['warehouse/wh'].state.sharedObjectsCreated).toContain('alert:fresh');
    await denied(item('PATCH', 'late', save('late')));
    await denied(item('DELETE', 'late'));
    // Breaking input: write the rule that the body names instead of the one that was checked.
    const other = await run(item('PATCH', 'mine', save('late')));
    expect({ status: other.status, sent }).toEqual({ status: 400, sent: [] });
    await works(item('PATCH', 'mine', save('mine')));
    await works(item('DELETE', 'mine'));
  });
});

describe('model serving endpoints', () => {
  const REF = `aml-endpoint:${process.env.LOOM_SUBSCRIPTION_ID}/rg-dlz/aml1/`;
  const ROOT = () => import('@/app/api/items/model-serving-endpoint/[id]/route');
  const uses = (endpoint: string, id = 'ms'): [string, Call][] => [
    ['traffic', { mod: () => import('@/app/api/items/model-serving-endpoint/[id]/traffic/route'), verb: 'POST', params: { id }, body: { endpoint, traffic: { a: 100 } } }],
    ['invoke', { mod: () => import('@/app/api/items/model-serving-endpoint/[id]/invoke/route'), verb: 'POST', params: { id }, body: { endpoint, payload: '{}' } }],
    ['delete', { mod: ROOT, verb: 'DELETE', params: { id }, query: `endpoint=${endpoint}` }],
    ['invoke from a feature table', { mod: () => import('@/app/api/items/feature-table/[id]/serve/route'), verb: 'POST', params: { id: 'ft' }, body: { endpoint, entityKeys: { id: 1 }, payload: '{}' } }],
    ['delete from a model', { mod: () => import('@/app/api/items/ml-model/[id]/endpoint/route'), verb: 'DELETE', params: { id: 'mm' }, query: `endpoint=${endpoint}` }],
    ['deploy to from a model', { mod: () => import('@/app/api/items/ml-model/[id]/endpoint/route'), verb: 'POST', params: { id: 'mm' }, body: { endpointName: endpoint, deploymentName: 'green' } }],
    ['split the traffic of from a model', { mod: () => import('@/app/api/items/ml-model/[id]/endpoint/route'), verb: 'PATCH', params: { id: 'mm' }, body: { endpointName: endpoint, traffic: { blue: 100 } } }],
  ];
  beforeEach(() => {
    h.items['model-serving-endpoint/ms'] = { state: { sharedObjectsCreated: ['aml-endpoint:aml1/ep-mine'] } };
    // The bound name is editable state: that is not ownership.
    h.items['model-serving-endpoint/claims'] = { state: { endpointName: 'ep-theirs' } };
    h.items['feature-table/ft'] = { state: { sharedObjectsCreated: ['dbx-table:c.s.t'], featureTable: { fullName: 'c.s.t', primaryKeys: ['id'], timestampKey: 'ts', features: [] } } };
    h.items['ml-model/mm'] = { state: { modelName: 'm', workspaceName: 'aml1' } };
  });
  it.each(uses('x').map(([n], i) => [n, i] as const))('%s needs the item that created the endpoint, or the Scale role', async (_n, i) => {
    await denied(uses('ep-theirs', 'claims')[i][1]);
    as('user', true);
    expect((await run(uses('ep-theirs')[i][1])).status).not.toBe(403);
    as('user');
    expect((await run(uses('ep-mine')[i][1])).status).not.toBe(403);
    as('viewer');
    expect([403, 404]).toContain((await run(uses('ep-mine')[i][1])).status);
    expect(sent).toEqual([]);
  });
  it('the calls of an allowed row reach the service', async () => {
    const { state } = h.items['model-serving-endpoint/ms'];
    for (const i of uses('x').keys()) {
      h.items['model-serving-endpoint/ms'] = { state }; // a delete drops the record
      await works(uses('ep-mine')[i][1]);
      // Breaking input: keep the record, so a later endpoint of that name is this item's.
      if (uses('x')[i][1].verb === 'DELETE') expect(h.items['model-serving-endpoint/ms'].state.sharedObjectsCreated).toEqual([]);
    }
  });
  it('a record names the resource group; one without it counts while the workspace name is unique', async () => {
    const use = uses('ep-one')[0][1];
    const set = (...refs: string[]) => { h.items['model-serving-endpoint/ms'].state = { sharedObjectsCreated: refs }; };
    const may = async () => { const r = await run(use); return r.status === 200 && changes().some((c) => /\/onlineEndpoints\/ep-one$/.test(c)); };
    set(`${REF}ep-one`);
    expect(await may()).toBe(true);
    // Breaking input: leave the resource group out of the key.
    set(`aml-endpoint:${process.env.LOOM_SUBSCRIPTION_ID}/rg-far/aml1/ep-one`);
    expect((await run(use)).status).toBe(403);
    set('aml-endpoint:aml1/ep-one');
    expect(await may()).toBe(true);
    // A record with the resource group outranks one without it.
    h.items['model-serving-endpoint/other'] = { canWrite: false, state: { sharedObjectsCreated: [`${REF}ep-one`] } };
    expect((await run(use)).status).toBe(403);
    delete h.items['model-serving-endpoint/other'];
    vi.stubEnv('LOOM_AML_RG', 'rg-second');
    expect((await run(use)).status).toBe(403);
  });
  it('creating an endpoint records it; a name in use is a 409', async () => {
    const create = (name: string): Call => ({ mod: ROOT, verb: 'POST', params: { id: 'ms' }, body: { name, modelName: 'm', modelVersion: '1' } });
    const taken = await run(create('ep-theirs'));
    expect({ status: taken.status, changes: changes() }).toEqual({ status: 409, changes: [] });
    h.reply = (m, p) => (m === 'GET' && /\/onlineEndpoints\/ep-new$/.test(p) && !changes().length ? Response.json({}, { status: 404 }) : undefined);
    await works(create('ep-new'));
    expect(h.items['model-serving-endpoint/ms'].state.sharedObjectsCreated).toContain(`${REF}ep-new`);
    expect(h.items['model-serving-endpoint/ms'].state.endpointName).toBe('ep-new');
  });
  it('two items that create one name at the same moment end with one owner', async () => {
    h.items['model-serving-endpoint/ms2'] = { state: {} };
    const made = new Set<string>();
    h.reply = (m, p) => {
      const name = /\/onlineEndpoints\/([^/]+)$/.exec(p)?.[1];
      if (!name) return undefined;
      if (m === 'PUT') made.add(name);
      return m === 'GET' && !made.has(name) ? Response.json({}, { status: 404 }) : undefined;
    };
    const { POST } = await ROOT();
    const body = JSON.stringify({ name: 'ep-race', modelName: 'm', modelVersion: '1' });
    const create = (id: string): Promise<Response> => POST(new NextRequest('https://loom.test/api/x', { method: 'POST', body }), { params: Promise.resolve({ id }) });
    // Breaking input: both look the name up before either has created it.
    const both = await Promise.all([create('ms'), create('ms2')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const owners = ['ms', 'ms2'].filter((id) => h.items[`model-serving-endpoint/${id}`].state.sharedObjectsCreated?.includes(`${REF}ep-race`));
    expect(owners).toEqual([both[0].status === 200 ? 'ms' : 'ms2']);
    expect(claims.size).toBe(0);
  });
  it('a create that fails leaves the record of another item, and records only what nobody owns', async () => {
    const ref = `${REF}ep-late`;
    const rec = (id: string) => h.items[`model-serving-endpoint/${id}`].state.sharedObjectsCreated ?? [];
    const create: Call = { mod: ROOT, verb: 'POST', params: { id: 'ms' }, body: { name: 'ep-late', modelName: 'm', modelVersion: '1' } };
    const attempt = async (status: number, owner: boolean, message = 'no') => {
      h.items['model-serving-endpoint/ms'].state = { sharedObjectsCreated: [] };
      h.items['model-serving-endpoint/other'] = { state: {} };
      let there = false;
      h.reply = (m, p) => {
        if (m === 'PUT') {
          // Someone else created the endpoint after the lookup.
          there = true;
          if (owner) h.items['model-serving-endpoint/other'].state = { sharedObjectsCreated: [ref] };
          return Response.json({ error: { message } }, { status });
        }
        return /\/onlineEndpoints\/ep-late$/.test(p) && !there ? Response.json({}, { status: 404 }) : undefined;
      };
      expect((await run(create)).status).not.toBe(200);
      return [rec('ms'), rec('other')];
    };
    // Breaking inputs: record after every failure; record after a conflict.
    expect(await attempt(500, true)).toEqual([[], [ref]]);
    expect(await attempt(409, false)).toEqual([[], []]);
    expect(await attempt(400, false, 'Endpoint already exists.')).toEqual([[], []]);
    expect(await attempt(500, false)).toEqual([[ref], []]);
  });
  it('a claim is renewed while its work goes on', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const long = withObjectClaim('alert:long', () => new Promise<string>((r) => { finish = () => r('done'); }));
      // Breaking input: a claim without renewals, or renewed too late.
      for (let i = 0; i < 60; i += 1) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await withObjectClaim('alert:long', async () => 'second')).toEqual({ busy: true });
      }
      finish();
      expect(await long).toEqual({ busy: false, value: 'done' });
      // Breaking input: drop the claim under its first etag, or go on renewing.
      expect([claims.size, vi.getTimerCount()]).toEqual([0, 0]);
    } finally { vi.useRealTimers(); }
  });
  it('a claim that a stopped request left behind is taken over by one other request', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const age = (seconds: number) => { for (const c of claims.values()) c.ts = Math.floor(Date.now() / 1000) - seconds; };
    let running = 0;
    let most = 0;
    const work = async () => { running += 1; most = Math.max(most, running); await new Promise((r) => { setTimeout(r, 5); }); running -= 1; return 'done'; };
    const take = () => withObjectClaim('alert:left', work);
    writeClaim((await import('node:crypto')).createHash('sha256').update('alert:left').digest('hex').replace(/^/, 'object-claim:'));
    // Breaking inputs: take over a claim that is still held; never take one over.
    expect(await take()).toEqual({ busy: true });
    age(50);
    expect(await take()).toEqual({ busy: true });
    age(70);
    expect((await Promise.all([take(), take()])).map((r) => r.busy).sort()).toEqual([false, true]);
    expect({ most, left: claims.size }).toEqual({ most: 1, left: 0 });
    expect(await take()).toEqual({ busy: false, value: 'done' });
    // The request that lost its claim does not drop the one that replaced it.
    let finish = () => {};
    let second: Promise<unknown> | undefined;
    await withObjectClaim('alert:slow', async () => {
      age(700);
      second = withObjectClaim('alert:slow', () => new Promise<void>((r) => { finish = r; }));
      await new Promise((r) => { setTimeout(r, 5); });
    });
    expect(claims.size).toBe(1);
    finish();
    await second;
    expect(claims.size).toBe(0);
  });
  it('work that lost its claim writes nothing', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const wrote: string[] = [];
    let finish = () => {};
    let other: Promise<unknown> | undefined;
    const lost = await withObjectClaim('alert:lost', async (held) => {
      await held();
      wrote.push('first');
      for (const c of claims.values()) c.ts -= 70;
      other = withObjectClaim('alert:lost', () => new Promise<void>((r) => { finish = r; }));
      await new Promise((r) => { setTimeout(r, 5); });
      await held();
      wrote.push('second');
    });
    // Breaking inputs: write without asking; take over the etag of whoever has the claim; drop the other claim.
    expect({ lost, wrote, claims: claims.size }).toEqual({ lost: { busy: true }, wrote: ['first'], claims: 1 });
    finish();
    await other;
    expect(claims.size).toBe(0);
    // An error of the work is not that of a lost claim.
    await expect(withObjectClaim('alert:lost', async () => { throw new Error('the work'); })).rejects.toThrow('the work');
  });
  it('a claim stays with its request when the store kept a write whose answer was lost', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    h.lostAnswer = true;
    expect(await withObjectClaim('alert:answer', async (held) => {
      for (const [id, c] of claims) writeClaim(id, c.owner);
      await held();
      return 'done';
    })).toEqual({ busy: false, value: 'done' });
    // Breaking input: keep the old etag, which leaves the claim behind.
    expect([h.lostAnswer, claims.size]).toEqual([false, 0]);
  });
  it('when the store does not answer, work goes on only while its claim cannot be too old', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    vi.useFakeTimers();
    try {
      const after = async (ms: number) => {
        const r = await withObjectClaim('alert:down', async (held) => {
          h.storeDown = true;
          vi.setSystemTime(Date.now() + ms);
          await held();
          return 'wrote';
        });
        h.storeDown = false;
        claims.clear();
        return r;
      };
      expect(await after(40_000)).toEqual({ busy: false, value: 'wrote' });
      expect(await after(50_000)).toEqual({ busy: true });
    } finally { vi.useRealTimers(); h.storeDown = false; }
  });
  it('binding waits for a request that holds the endpoint', async () => {
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    as('user', true);
    const bind: Call = { mod: ROOT, verb: 'PATCH', params: { id: 'ms' }, body: { endpointName: 'ep-held' } };
    await withObjectClaim(`${REF}ep-held`, async () => {
      const r = await run(bind);
      expect({ status: r.status, error: (await r.json()).error }).toEqual({ status: 409, error: expect.stringContaining('up to 10 minutes') });
    });
    expect(h.items['model-serving-endpoint/ms'].state.endpointName).toBeUndefined();
    expect((await run(bind)).status).toBe(200);
    expect(h.items['model-serving-endpoint/ms'].state.sharedObjectsCreated).toContain(`${REF}ep-held`);
  });
  it('binding an older endpoint takes the Scale role, and then the item\'s editors can use it', async () => {
    const bind: Call = { mod: ROOT, verb: 'PATCH', params: { id: 'ms' }, body: { endpointName: 'ep-old' } };
    await denied(bind);
    as('user', true);
    expect((await run(bind)).status).toBe(200);
    as('user');
    await works(uses('ep-old')[0][1]);
  });
  it('the shared list deletes by the same rule', async () => {
    const del = (name: string): Call => ({ mod: () => import('@/app/api/databricks/serving-endpoints/route'), verb: 'DELETE', query: `name=${name}` });
    await denied(del('ep-theirs'));
    as('user', true);
    await works(del('ep-theirs'));
  });
});

describe('notebook cells and sessions', () => {
  const SESSION = () => import('@/app/api/notebook/[id]/session/route');
  const EXEC = () => import('@/app/api/notebook/[id]/execute/route');
  let livyName = 'someone-else';
  const calls = (id: string): [string, Call][] => [
    ['open a session', { mod: SESSION, verb: 'POST', params: { id }, body: { pool: 'spark1' } }],
    ['poll a session', { mod: SESSION, verb: 'GET', params: { id }, query: 'pool=spark1&sessionId=4' }],
    ['end a session', { mod: SESSION, verb: 'DELETE', params: { id }, query: 'pool=spark1&sessionId=4' }],
    ['run a cell', { mod: EXEC, verb: 'POST', params: { id }, body: { code: 'print(1)', pool: 'spark1', sessionId: 4 } }],
    ['poll a cell', { mod: EXEC, verb: 'GET', params: { id }, query: 'pool=spark1&sessionId=4&stmtId=1' }],
  ];
  beforeEach(() => {
    livyName = 'someone-else';
    h.items['notebook/nb'] = { state: {} };
    h.reply = (m, p, body) => {
      if (p.endsWith('/bigDataPools')) return { value: [{ name: 'spark1', properties: { provisioningState: 'Succeeded' } }] };
      if (/\/sessions\/\d+$/.test(p)) return { id: 4, name: livyName, state: 'idle' };
      if (/\/statements(\/\d+)?$/.test(p)) return { id: 1, state: 'available' };
      if (m === 'POST' && p.endsWith('/sessions')) { livyName = body.name; return { id: 9, name: body.name, state: 'starting' }; }
      return undefined;
    };
  });
  it.each(calls('nb').map(([n], i) => [n, i] as const))('%s needs edit access to the notebook', async (_n, i) => {
    for (const oid of ['viewer', 'other']) {
      as(oid);
      const r = await run(calls('nb')[i][1]);
      expect([403, 404]).toContain(r.status);
      expect({ sent, tokens: h.tokens }).toEqual({ sent: [], tokens: 0 });
    }
    as('user');
    // Breaking input: accept an item of another type.
    expect([403, 404]).toContain((await run(calls('r1')[i][1])).status);
    expect(sent).toEqual([]);
  });
  it('a session belongs to the user who started it', async () => {
    vi.resetModules(); // the Spark pool list is cached per module instance
    const [open, poll, end, exec, output] = calls('nb').map(([, c]) => c);
    for (const c of [poll, end, exec, output]) {
      const r = await run(c);
      expect({ status: r.status, changes: changes(), statements: sent.filter((s) => s.includes('/statements')) }).toEqual({ status: 403, changes: [], statements: [] });
    }
    // Asking for a session of someone else starts a new one, whatever name the request sets.
    const opened = await (await run({ ...open, body: { pool: 'spark1', existingSessionId: 4, configureOptions: { name: 'someone-else' } } })).json();
    expect(opened.sessionId).toBe(9);
    expect(livyName).not.toBe('someone-else');
    for (const c of [poll, exec, output, end]) expect((await run(c)).status).toBe(200);
    const mine = livyName;
    h.items['notebook/nb'] = { state: {} };
    as('admin');
    livyName = mine;
    expect((await run(poll)).status).toBe(200);
  });
});

describe('the Data API preview', () => {
  const entity = (name: string, roles: string[], path?: string) => ({ name, source: { object: name, type: 'table' }, rest: { enabled: true, path }, graphql: { enabled: true }, permissions: roles.map((role) => ({ role, actions: [{ action: 'read' }] })) });
  const rest = (body: object, id = 'd1'): Call => ({ mod: () => import('@/app/api/dab/[id]/preview/rest/route'), verb: 'POST', params: { id }, body: { restBasePath: '/api', entityPath: '/book', ...body } });
  const gql = (body: object = {}): Call => ({ mod: () => import('@/app/api/dab/[id]/preview/graphql/route'), verb: 'POST', params: { id: 'd1' }, body: { query: '{ books { id } }', ...body } });
  const CALLS: [string, (id: string) => Call][] = [
    ['REST', (id) => rest({}, id)],
    ['GraphQL', (id) => ({ ...gql(), params: { id } })],
    ['schema', (id) => ({ mod: () => import('@/app/api/dab/[id]/preview/schema/route'), verb: 'GET', params: { id } })],
    ['probe', (id) => ({ mod: () => import('@/app/api/dab/[id]/preview/probe/route'), verb: 'GET', params: { id } })],
  ];
  /** Records what is on the runtime, as applying does. */
  const apply = async () => {
    const { mergeDabConfigs } = await import('@/app/api/dab/_lib/dab-merge');
    const { appliedEntities } = await import('@/app/api/dab/_lib/dab-preview-access');
    const ids = ['d1', 'd2'];
    const merged = mergeDabConfigs(ids.map((id) => ({ itemId: id, displayName: id, config: h.items[`data-api-builder/${id}`].state.dabConfig })));
    for (const id of ids) h.items[`data-api-builder/${id}`].state.dabApplied = appliedEntities(merged, id);
  };
  const roleSent = () => (fetchMock.mock.calls.at(-1)?.[1]?.headers as Record<string, string>)['X-MS-API-ROLE'];
  beforeEach(() => {
    h.items['data-api-builder/d1'] = { state: { dabConfig: { entities: [entity('Book', ['anonymous', 'editor']), entity('Shared', ['editor'])] } } };
    h.items['data-api-builder/d2'] = { state: { dabConfig: { entities: [entity('Payroll', ['hr'], '/payroll'), entity('shared', ['hr'], '/other')] } } };
    return apply();
  });
  it.each(CALLS)('%s needs access to the item', async (name, call) => {
    as('other');
    await denied(call('d1'), 404);
    as('user');
    await denied(call('r1'), 404);
    for (const oid of ['viewer', 'user', 'admin']) {
      as(oid);
      // A GraphQL query can name every entity of the runtime, so reading the item is not enough.
      if (oid === 'viewer' && name === 'GraphQL') await denied(call('d1'));
      else await works(call('d1'));
    }
  });
  it('an editor is told when nothing of the item was applied yet', async () => {
    const needsApply = async () => (await (await run(CALLS[3][1]('d1'))).json()).needsApply;
    expect(await needsApply()).toBe(false);
    delete h.items['data-api-builder/d1'].state.dabApplied;
    expect(await needsApply()).toBe(true);
    as('viewer');
    expect(await needsApply()).toBe(false);
  });
  it('a REST read runs as anonymous unless the item grants the role', async () => {
    // Breaking input: send the role of the request.
    for (const role of [undefined, '', ' Anonymous ']) { await works(rest({ role })); expect(roleSent()).toBeUndefined(); }
    await works(rest({ role: 'Editor' }));
    expect(roleSent()).toBe('editor');
    await denied(rest({ role: 'hr' }));
    // Read access is not enough to choose a role.
    as('viewer');
    await denied(rest({ role: 'editor' }));
    as('admin');
    await works(rest({ role: 'hr' }));
    expect(roleSent()).toBe('hr');
  });
  it('a role follows what was applied, not the definition of the item', async () => {
    const { state } = h.items['data-api-builder/d1'];
    // Breaking input: read the roles of the saved definition.
    state.dabConfig.entities[0] = entity('Book', ['hr']);
    await denied(rest({ role: 'hr' }));
    await works(rest({ role: 'editor' }));
    delete state.dabApplied;
    await denied(rest({ role: 'editor' }));
    await works(rest({}));
    as('admin');
    await works(rest({ role: 'editor' }));
    const { assertNoServerDerivedScopeChange } = await import('@/app/api/items/_lib/server-derived-scope');
    expect(() => assertNoServerDerivedScopeChange({ dabApplied: [{ name: 'Book', path: '/book', roles: ['hr'] }] }, {})).toThrow(/dabApplied/);
  });
  it('applying writes the record, after the change', async () => {
    vi.stubEnv('LOOM_DAB_APP_NAME', 'dab');
    const { state } = h.items['data-api-builder/d1'];
    state.dabConfig.entities[0] = entity('Book', ['hr']);
    const APPLY: Call = { mod: () => import('@/app/api/dab/[id]/apply-to-runtime/route'), verb: 'POST', params: { id: 'd1' } };
    as('admin');
    const applied = () => (h.items['data-api-builder/d1'].state.dabApplied as { name: string; roles: string[] }[]).map((e) => `${e.name}:${e.roles}`);
    let status = 400;
    h.reply = (m, path) => {
      if (!path.endsWith('/containerApps/dab')) return undefined;
      if (m === 'GET') return { properties: { template: { containers: [{ name: 'dab', env: [] }] }, configuration: {} } };
      // Breaking input: keep the old record while the change is under way.
      expect(applied()).toEqual([]);
      return Response.json({ properties: {} }, { status });
    };
    const failed = await run(APPLY);
    expect({ status: failed.status, code: (await failed.json()).code }).toEqual({ status: 400, code: 'aca_arm_error' });
    expect(applied()).toEqual([]);
    status = 200;
    const r = await run(APPLY);
    expect({ status: r.status, b: r.status === 200 ? '' : await r.json() }).toEqual({ status: 200, b: '' });
    expect(applied()).toContain('Book:hr');
  });
  it('a role reaches only an entity that this item alone defines', async () => {
    const own = h.items['data-api-builder/d1'].state.dabConfig.entities;
    // Another item has an entity of the same name.
    await denied(rest({ role: 'editor', entityPath: '/shared' }));
    // The item's own definition names a path of another item, or one above it.
    own.push(entity('Mine', ['hr'], '/payroll'));
    await apply();
    await denied(rest({ role: 'hr', entityPath: '/payroll' }));
    h.items['data-api-builder/d2'].state.dabConfig.entities.push(entity('Deep', ['hr'], '/book/secret'));
    await apply();
    await denied(rest({ role: 'editor' }));
    // The address leads into another entity through the base path or a long path.
    own.push(entity('One', ['hr'], '/1'), entity('Long', ['hr'], '/payroll/id'));
    await apply();
    await denied(rest({ role: 'hr', restBasePath: '/api/payroll/id', entityPath: '/1' }));
    await denied(rest({ role: 'hr', entityPath: '/payroll/id' }));
    // No entity of the item, or two, answer on the path.
    await denied(rest({ role: 'hr', entityPath: '/nobody' }));
    own.push(entity('First', ['hr'], '/twice'), entity('Second', ['editor'], '/twice'));
    await apply();
    await denied(rest({ role: 'hr', entityPath: '/twice' }));
  });
  it('the row of a read stays below the path of the entity', async () => {
    h.items['data-api-builder/d1'].state.dabConfig.entities.push(entity('Pay', ['editor'], '/pay'));
    await apply();
    // Breaking inputs: 'roll' makes "/payroll"; the others leave the path once they are decoded.
    for (const pkSegment of ['roll', '/../payroll', '/%2e%2e/payroll', '/id/..%2f..%2fpayroll', '/%252e%252e/payroll', '/id/..%5c..', '/id?x', '/id#x', '//payroll', '/id/', '/%zz']) {
      for (const role of ['editor', undefined]) await denied(rest({ role, entityPath: '/pay', pkSegment }), 400);
    }
    // The role check looks at the whole address too, for a caller that skips the check of the row.
    const { dabPreviewItem, dabPreviewRole } = await import('@/app/api/dab/_lib/dab-preview-access');
    const user = { claims: { oid: 'user', tid: 't' }, exp: 9e9 } as any;
    const { preview } = (await dabPreviewItem(user, 'd1')) as any;
    const roleFor = (pkSegment: string) => dabPreviewRole(user, preview, 'editor', { restBasePath: '/api', entityPath: '/pay', pkSegment });
    expect(await roleFor('/id/1')).toEqual({ role: 'editor' });
    expect(((await roleFor('roll')) as any).denied.status).toBe(403);
    await works(rest({ role: 'editor', entityPath: '/pay', pkSegment: '/id/A%231/part/b.c' }));
    expect({ role: roleSent(), sent }).toEqual({ role: 'editor', sent: ['GET /api/pay/id/A%231/part/b.c'] });
  });
  it('a GraphQL query takes a role from a tenant admin only', async () => {
    await works(gql());
    expect(roleSent()).toBeUndefined();
    await denied(gql({ role: 'editor' }));
    as('admin');
    await works(gql({ role: 'editor' }));
    expect(roleSent()).toBe('editor');
  });
});

describe('inputs and outputs of a Stream Analytics job', () => {
  const put = (which: 'inputs' | 'outputs', spec: object): Call => ({
    mod: () => (which === 'inputs' ? import('@/app/api/items/stream-analytics-job/[name]/inputs/route') : import('@/app/api/items/stream-analytics-job/[name]/outputs/route')),
    verb: 'PUT', params: { name: 'mine' }, item: 'stream-analytics-job/sj', body: { name: 'x', inputType: 'Stream', serialization: 'Json', ...spec },
  });
  const blob = (pathPattern: string, more: object = {}) => ({ datasourceType: 'Microsoft.Storage/Blob', storageAccount: 'lake', container: 'bronze', pathPattern, ...more });
  const kusto = (kustoDatabase: string, more: object = {}) => ({ datasourceType: 'Microsoft.Kusto/clusters/databases', kustoClusterUrl: process.env.LOOM_KUSTO_CLUSTER_URI, kustoDatabase, kustoTable: 'T', ...more });
  const refusedPut = async (which: 'inputs' | 'outputs', spec: object, status = 403) => {
    const r = await run(put(which, spec));
    const b = await r.json();
    expect({ spec, status: r.status, changes: changes() }).toEqual({ spec, status, changes: [] });
    return b;
  };
  const allowedPut = async (which: 'inputs' | 'outputs', spec: object) => {
    const r = await run(put(which, spec));
    expect({ spec, status: r.status, b: r.status === 200 ? '' : await r.json(), changes: changes().length }).toEqual({ spec, status: 200, b: '', changes: 1 });
  };
  beforeEach(async () => {
    (await import('@/app/api/lakehouse/_lib/storage-read')).resetStorageReadCache();
    h.items['stream-analytics-job/sj'] = { state: { sharedObjectsCreated: ['asa:mine'] } };
    const root = { adlsContainer: 'bronze', lakehouseRoot: 'lakehouses/ws/lh1', storageAccount: 'lake' };
    h.items['lakehouse/lh1'] = { state: root };
    h.items['lakehouse/readonly'] = { canWrite: false, state: { ...root, lakehouseRoot: 'lakehouses/ws/readonly' } };
    h.items['kql-database/kq'] = { state: { databaseName: 'sales', provisioning: { status: 'created', secondaryIds: { databaseName: 'sales', database: 'sales' } } } };
    const abfss = await import('@/lib/azure/lakehouse-abfss');
    vi.spyOn(abfss, 'resolveLakehouseStorage').mockImplementation(async (id: string) => {
      const s = h.items[`lakehouse/${id}`].state;
      return { ok: true, bound: { container: 'bronze', root: s.lakehouseRoot, abfss: `abfss://bronze@lake.dfs.core.windows.net/${s.lakehouseRoot}` } } as any;
    });
  });
  afterEach(() => { vi.restoreAllMocks(); fetchMock.mockClear(); });

  it('storage: a folder of a lakehouse the caller can open, or edit for an output', async () => {
    await allowedPut('outputs', blob('lakehouses/ws/lh1/Files/events/{date}/{time}'));
    await allowedPut('inputs', blob('lakehouses/ws/readonly/Files/ref.json'));
    // Breaking input: check an output as a read.
    await refusedPut('outputs', blob('lakehouses/ws/readonly/Files/{date}'));
    await refusedPut('outputs', blob('events/{date}/{time}'));
    await refusedPut('inputs', blob('lakehouses/ws/lh2/Files/a.csv'));
    // An input reads every name that starts with the pattern, so `lh1` also means `lh10`.
    await refusedPut('inputs', blob('lakehouses/ws/lh1'));
    await allowedPut('inputs', blob('lakehouses/ws/lh1/'));
    await refusedPut('outputs', blob('lakehouses/ws/lh1/{date}/../../lh2'), 400);
    await refusedPut('outputs', blob('lakehouses/ws/lh1/Files/a', { storageAccount: 'lake.example/x' }), 400);
  });
  it('storage: an account key of the caller is used as it is, unless the job signs in with its identity', async () => {
    await allowedPut('outputs', blob('any/{date}', { storageAccount: 'theirown', storageAccountKey: 'k' }));
    // Breaking input: accept any key, although `Msi` leaves it unused.
    await refusedPut('outputs', blob('any/{date}', { storageAccountKey: 'k', authenticationMode: 'Msi' }));
    await allowedPut('outputs', blob('any/{date}', { storageAccount: 'theirown', storageAccountKey: 'k', authenticationMode: 'ConnectionString' }));
    // Breaking input: compare with 'Msi' only, while the job gets the mode as it is.
    for (const authenticationMode of ['msi', 'MSI', 'UserToken', ' Msi', ['Msi']]) {
      for (const which of ['inputs', 'outputs'] as const) await refusedPut(which, blob('any/{date}', { storageAccountKey: 'k', authenticationMode }), 400);
      await refusedPut('outputs', blob('lakehouses/ws/lh1/Files/{date}', { authenticationMode }), 400);
      await refusedPut('outputs', kusto('sales', { authenticationMode }), 400);
    }
  });
  it('KQL: a database of an item the caller can edit', async () => {
    await allowedPut('outputs', kusto('sales'));
    expect((await refusedPut('outputs', kusto('payroll'))).error).toContain('edit');
    await refusedPut('outputs', kusto('loomdb-default'));
    // Breaking input: take a storage key for a sign-in of this output's own.
    await refusedPut('outputs', kusto('payroll', { storageAccountKey: 'k' }));
    await refusedPut('outputs', kusto('sales', { kustoClusterUrl: 'https://other.eastus2.kusto.windows.net' }));
    // A role that reads the database does not write to it.
    const { admitCallerDatabase } = await import('@/app/api/items/_lib/adx-caller-databases');
    const viewer = { claims: { oid: 'viewer', tid: 't' }, exp: 9e9 } as any;
    as('viewer');
    await expect(admitCallerDatabase({ database: 'sales' }, viewer)).resolves.toBe('sales');
    await expect(admitCallerDatabase({ database: 'sales' }, viewer, { write: true })).rejects.toMatchObject({ status: 403 });
  });
  it('event hubs: the namespace that is sent decides', async () => {
    const hub = (more: object) => ({ datasourceType: 'Microsoft.EventHub/EventHub', eventHubName: 'orders', ...more });
    vi.stubEnv('LOOM_EVENTHUB_NAMESPACE', 'eh-a');
    h.items['stream-analytics-job/sj'].state.sharedObjectsCreated.push('hub:orders');
    await allowedPut('inputs', hub({ serviceBusNamespace: 'eh-a' }));
    await allowedPut('outputs', hub({ namespace: 'eh-a' }));
    // Breaking input: read the field of the other kind.
    await refusedPut('inputs', hub({ serviceBusNamespace: 'eh-far', namespace: 'eh-a' }));
    await refusedPut('outputs', hub({ namespace: 'eh-far', serviceBusNamespace: 'eh-a' }));
  });
  it('other kinds connect with a key, password or sign-in of their own', async () => {
    const KINDS: ['inputs' | 'outputs', object, object][] = [
      ['inputs', { datasourceType: 'Microsoft.Devices/IotHubs', iotHubNamespace: 'iot' }, { sharedAccessPolicyKey: 'k' }],
      ['outputs', { datasourceType: 'Microsoft.ServiceBus/Queue', namespace: 'sb', queueName: 'q' }, { sharedAccessPolicyKey: 'k' }],
      ['outputs', { datasourceType: 'Microsoft.ServiceBus/Topic', namespace: 'sb', topicName: 't' }, { sharedAccessPolicyKey: 'k' }],
      ['outputs', { datasourceType: 'Microsoft.Storage/Table', storageAccount: 'lake', table: 't' }, { storageAccountKey: 'k' }],
      ['outputs', { datasourceType: 'Microsoft.Sql/Server/Database', server: 's', database: 'd', user: 'u', table: 't' }, { password: 'p' }],
      ['outputs', { datasourceType: 'PowerBI', dataset: 'd', table: 't' }, { refreshToken: 'r' }],
    ];
    for (const [which, spec, own] of KINDS) {
      await refusedPut(which, spec);
      await allowedPut(which, { ...spec, ...own });
    }
    // Breaking input: check an unknown kind as a KQL database.
    const known = { kustoClusterUrl: process.env.LOOM_KUSTO_CLUSTER_URI, kustoDatabase: 'sales' };
    await refusedPut('outputs', { datasourceType: 'Microsoft.DBForPostgreSQL/servers/databases', ...known });
  });
  it('a tenant admin may use any of them', async () => {
    as('admin');
    await allowedPut('outputs', blob('events/{date}'));
    await allowedPut('outputs', kusto('loomdb-default'));
    await allowedPut('inputs', { datasourceType: 'Microsoft.Devices/IotHubs', iotHubNamespace: 'iot' });
  });
  it('the destinations of an eventstream follow the same rule', async () => {
    const sink = (s: object) => { h.items['eventstream/es'] = { state: { sinks: [{ name: 's', ...s }], provisioning: { status: 'created', secondaryIds: { asaJob: 'j', asaJobName: 'j' } } } }; };
    const sync: Call = { mod: () => import('@/app/api/items/eventstream/[id]/asa-sync/route'), verb: 'POST', params: { id: 'es' }, body: { asaJobName: 'mine' } };
    const lake = (pathPattern: string) => ({ kind: 'lakehouse', storageAccount: 'lake', container: 'bronze', pathPattern });
    for (const s of [lake('events/{date}'), { kind: 'kusto', table: 'T' }, { kind: 'kusto', table: 'T', database: 'payroll' }]) {
      sink(s);
      const r = await run(sync);
      expect({ status: r.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    }
    for (const s of [lake('lakehouses/ws/lh1/Files/{date}'), { kind: 'kusto', table: 'T', database: 'sales' }]) {
      sink(s);
      expect((await run(sync)).status).toBe(200);
      expect(changes()).toHaveLength(1);
    }
  });
  it('the named sinks of a SQL operator follow the same rule', async () => {
    const { denyAsaTargets } = await import('@/lib/api/stream-analytics-access');
    const s = { claims: { oid: 'user', tid: 't' }, exp: 9e9 } as any;
    const item = { id: 'es', workspaceId: 'ws', state: {} };
    const good = blob('lakehouses/ws/lh1/Files/{date}');
    expect(await denyAsaTargets(s, item, [good], 'write')).toBeNull();
    // Breaking input: check only the first.
    expect((await denyAsaTargets(s, item, [good, blob('events/{date}')], 'write'))?.status).toBe(403);
    h.items['eventstream/es'] = { state: { asaJobName: 'j' } };
    const apply = (pathPattern: string): Call => ({
      mod: () => import('@/app/api/items/eventstream/[id]/sql-operator/route'), verb: 'POST', params: { id: 'es' },
      body: { action: 'apply-sinks', sinks: [{ alias: 'a', kind: 'lakehouse', storageAccount: 'lake', container: 'bronze', pathPattern }] },
    });
    expect({ status: (await run(apply('events/{date}'))).status, changes: changes() }).toEqual({ status: 403, changes: [] });
    expect((await run(apply('lakehouses/ws/lh1/Files/{date}'))).status).toBe(200);
    expect(changes()).toHaveLength(1);
  });
});

describe('the API test console', () => {
  const call = (id: string, urlTemplate = '/v1', body: object = {}): Call => ({ mod: () => import('@/app/api/items/apim-api/[id]/test-call/route'), verb: 'POST', params: { id }, body: { method: 'GET', urlTemplate, ...body } });
  const gateway = () => sent.filter((s) => !s.includes('/subscriptions/'));
  let subs: object[] = [];
  const mine = async () => (await import('@/lib/api/marketplace-access')).ownSubscriptionId({ claims: { oid: 'user' } } as any, 's');
  const paths: Record<string, string> = { orders: 'orders', admin: 'orders/admin', published: 'dab/d1', api1: 'one' };
  const refusedCall = async (c: Call, status = 403) => {
    const r = await run(c);
    expect({ status: r.status, gateway: gateway() }).toEqual({ status, gateway: [] });
    return r.json();
  };
  const allowedCall = async (c: Call, path: string) => {
    expect((await run(c)).status).toBe(200);
    expect(gateway()).toEqual([`GET ${path}`]);
  };
  beforeEach(() => {
    subs = [];
    h.items['apim-api/api1'] = { state: {} };
    h.items['data-api-builder/d1'] = { state: { sharedObjectsCreated: ['api:published'] } };
    h.reply = (_m, p) => {
      const at = p.split('/service/apim-a')[1];
      if (at === undefined) return undefined;
      const api = (n: string) => ({ name: n, properties: { path: paths[n] } });
      if (at === '/apis') return { value: Object.keys(paths).map(api) };
      if (at === '/subscriptions') return { value: subs };
      if (at === '/products/pack/apis') return { value: [api('orders')] };
      const one = /^\/apis\/([^/]+)$/.exec(at)?.[1];
      return one ? api(decodeURIComponent(one)) : undefined;
    };
  });
  it('an API of an item the caller can edit, or one their active subscription covers', async () => {
    expect((await refusedCall(call('orders'))).reason).toContain('subscription');
    await allowedCall(call('api1'), '/one/v1');
    await allowedCall(call('published'), '/dab/d1/v1');
    as('viewer');
    await refusedCall(call('published'));
    as('user');
    const name = await mine();
    const sub = (scope: string, state = 'active', sid = name) => { subs = [{ name: sid, properties: { scope: `/x${scope}`, state } }]; };
    sub('/products/pack'); await allowedCall(call('orders'), '/orders/v1');
    sub('/apis/Orders'); await allowedCall(call('orders'), '/orders/v1');
    // Breaking inputs: a subscription that is not active; one to another API; one of another user.
    sub('/apis/orders', 'suspended'); await refusedCall(call('orders'));
    sub('/apis/admin'); await refusedCall(call('orders'));
    sub('/apis/orders', 'active', 'mkt-0-s'); await refusedCall(call('orders'));
    // A key typed in does not replace the subscription.
    subs = []; await refusedCall(call('orders', '/v1', { subscriptionKey: 'k' }));
    as('admin'); await allowedCall(call('orders'), '/orders/v1');
  });
  it('the operation path stays in the API', async () => {
    subs = [{ name: await mine(), properties: { scope: '/x/apis/orders', state: 'active' } }];
    for (const t of ['../one', '/%2e%2e/one', 'a/..%2fone', '..\\one', '/%252e%252e/one', '/%zz']) await refusedCall(call('orders', t), 400);
    // The gateway serves this address from another API.
    expect((await refusedCall(call('orders', '/Admin/users'))).reason).toContain('admin');
    await allowedCall(call('orders', '/administration?x=../y'), '/orders/administration');
    // Breaking inputs: "admin;rev=1" is not the name of the longer path, but the gateway serves it there.
    for (const t of ['/admin;rev=1/users', '/admin%3Brev=1/users', '/admin%253brev=1/users', '/x;y']) {
      expect((await refusedCall(call('orders', t), 400)).error).toContain('revision');
    }
    await allowedCall(call('orders', '/x?a=1;b=2'), '/orders/x');
    as('admin');
    await allowedCall(call('orders', '/admin;rev=1/users'), '/orders/admin;rev=1/users');
    as('user');
    // Breaking input: decide from a part of the API list, which may lack the longer path.
    const reply = h.reply!;
    h.reply = (m, p) => (p.endsWith('/service/apim-a/apis') ? { value: [], nextLink: 'https://other.example/p2' } : reply(m, p));
    await refusedCall(call('orders', '/Admin/users'), 502);
  });
  it('versions on one path: the one the gateway picks decides', async () => {
    const reply = h.reply!;
    const versions = (scheme: string, list: [string, string][], set = 'vs', otherSet = set) => {
      h.reply = (m, p) => {
        const at = p.split('/service/apim-a')[1];
        const inSet = (id: string) => (id ? `/x/apiVersionSets/${id}` : '');
        const api = ([name, apiVersion]: [string, string]) => ({ name, properties: { path: 'orders', apiVersion, apiVersionSetId: inSet(name === 'orders' ? set : otherSet) } });
        if (at === '/apis') return { value: list.map(api) };
        if (at === '/apiVersionSets') return { value: [{ name: 'vs', properties: { versioningScheme: scheme, versionHeaderName: 'Api-Version', versionQueryName: 'ver' } }] };
        const one = list.find(([n]) => at === `/apis/${n}`);
        return one ? api(one) : reply(m, p);
      };
    };
    subs = [{ name: await mine(), properties: { scope: '/x/apis/orders', state: 'active' } }];
    const V: [string, string][] = [['orders', ''], ['orders-v2', 'v2']];
    const ask = (more: object, t = '/x', id = 'orders') => call(id, t, more);

    versions('Header', V);
    await allowedCall(ask({}), '/orders/x');
    // Breaking input: read the API of the page, not the one the header asks for.
    expect((await refusedCall(ask({ headers: { 'api-version': 'v2' } }))).reason).toContain('orders-v2');
    await refusedCall(ask({ headers: { 'Api-Version': 'V2' } }));
    await refusedCall(ask({ headers: { 'Api-Version': '', 'api-version': 'v2' } }));

    versions('Query', V);
    await allowedCall(ask({ query: { q: '1' } }), '/orders/x');
    for (const [t, query] of [['/x', { ver: 'v2' }], ['/x?ver=v2', undefined], ['/x?ver=v1', { ver: 'v2' }], ['/x?Ver=v2', undefined], ['/x?a=1#', { ver: 'v2' }]] as const) {
      await refusedCall(ask({ query }, t));
    }

    versions('Segment', V);
    await allowedCall(ask({}), '/orders/x');
    await refusedCall(ask({}, '/V2/x'));
    // Breaking input: "v2;rev=1" is no version Loom knows, so the original would seem to answer.
    for (const t of ['/v2;rev=1/x', '/v2%3brev=1/x']) await refusedCall(ask({}, t), 400);

    // Without an original, a request that names no version is refused with what to add.
    versions('Header', [['orders', 'v1'], ['orders-v2', 'v2']]);
    expect((await refusedCall(ask({}))).remediation).toContain('version');
    await allowedCall(ask({ headers: { 'api-version': 'v1' } }), '/orders/x');
    await refusedCall(ask({ headers: { 'Api-Version': 'v1', 'api-version': 'v2' } }));
    // A subscription to the version that answers is enough.
    subs.push({ name: `${await mine()}2`, properties: { scope: '/x/apis/orders-v2', state: 'active' } });
    await allowedCall(ask({ headers: { 'api-version': 'v2' } }), '/orders/x');
    // Not versions of one API: nothing says which one answers.
    for (const [a, b] of [['', ''], ['vs', 'vs2']]) {
      versions('Header', V, a, b);
      await refusedCall(ask({}));
    }
    // Revisions of an API have its access.
    versions('Header', [['orders', ''], ['orders;rev=2', '']], '');
    await allowedCall(ask({}), '/orders/x');
    as('admin');
    versions('Header', V);
    await allowedCall(ask({ headers: { 'api-version': 'v2' } }), '/orders/x');
  });
});
