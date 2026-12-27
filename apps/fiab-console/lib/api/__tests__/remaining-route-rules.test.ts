/**
 * Who may use machine learning and AI objects, data quality runs, record
 * matching, lake history, subscribed shares, streaming SQL, alerts, monitoring
 * and column security, through the real routes and clients. Only the session, the
 * item lookup, the item store, the domain role, the SQL drivers and the network
 * are stubs.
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
    LOOM_SYNAPSE_DEDICATED_POOL: 'pool', LOOM_RISINGWAVE_URL: 'postgres://rw.internal:4566/dev', LOOM_LAKE_ACCOUNT: 'lake',
    LOOM_FOUNDRY_PROJECT_ENDPOINT: 'https://ai.services.ai.azure.com/api/projects/proj', LOOM_FOUNDRY_PROJECT_ID: 'proj-id', LOOM_TENANT_ADMIN_OID: 'admin', SESSION_SECRET: 'x'.repeat(48),
    LOOM_AML_WORKSPACE: 'aml1', LOOM_AML_REGION: 'eastus2', LOOM_AML_RG: 'rg-dlz', LOOM_FOUNDRY_NAME: 'aml1', LOOM_FOUNDRY_RG: 'rg-dlz', LOOM_FOUNDRY_REGION: 'eastus2',
    LOOM_DATABRICKS_HOSTNAME: 'adb-1.1.azuredatabricks.net', LOOM_ALERT_RG: 'rg-dlz', LOOM_ADLS_ACCOUNT: 'lake',
    LOOM_BRONZE_URL: 'https://lake.dfs.core.windows.net/bronze', LOOM_PGVECTOR_HOST: 'pg.example', LOOM_POSTGRES_AAD_USER: 'loom',
    LOOM_LOG_ANALYTICS_RESOURCE_ID: `/subscriptions/${SUB}/resourceGroups/rg-dlz/providers/Microsoft.OperationalInsights/workspaces/law`,
  });
  for (const k of ['LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_NOTEBOOK_BACKEND', 'LOOM_MODEL_SERVING_BACKEND', 'LOOM_ASA_SUB']) delete process.env[k];
  return {
    oid: 'user', dlz: false, tokens: 0,
    settings: {} as Record<string, object[]>,
    grants: {} as Record<string, 'read' | 'write'>,
    items: {} as Record<string, { canWrite?: boolean; state: Record<string, any> }>,
    reply: undefined as undefined | ((method: string, path: string, body: any) => object | undefined),
  };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C, ClientSecretCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => {
  class C { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; }
  return { AcaManagedIdentityCredential: C, loomServerCredential: new C() };
});
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com', name: h.oid }, exp: 9e9 } : null) }));
const doc = (key: string) => {
  const [itemType, id] = key.split('/');
  return { id, itemType, workspaceId: 'ws', displayName: id, state: structuredClone(h.items[key].state) };
};
/**
 * `user` holds every item, `viewer` may read them, `admin` may edit them. `guest` has no role in the
 * workspace, only the grant on an item that `h.grants` names. Nobody else can open one.
 */
const accessOf = (oid: string, key: string) => {
  const it = h.items[key];
  if (it && oid === 'guest' && h.grants[key]) return { item: doc(key), role: 'x', via: 'item-acl', canWrite: h.grants[key] === 'write' };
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
    item: (id: string) => ({ read: async () => ({ resource: h.settings[id] && { id, items: h.settings[id] } }) }),
    items: { upsert: async (d: object) => ({ resource: d }) },
  }),
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  auditLogContainer: async () => ({ items: { create: async (d: object) => ({ resource: d }) } }),
  workspacesContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: h.oid === 'user' ? { id: 'ws', tenantId: 'user' } : undefined }) }),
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
          return { resources: all.filter((i) => i.id === arg('@id') && (!arg('@t') || arg('@t') === i.itemType)) };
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
let pgSql: string[] = [];
let tdsSql: string[] = [];
let pgRows: (sql: string) => object[] = () => [];
/** The SQL drivers: a statement counts as something sent. */
vi.mock('pg', () => ({ Client: class {
  connect = async () => undefined;
  end = async () => undefined;
  query = async (sql: string) => {
    sent.push('POST pg'); pgSql.push(sql);
    const rows = pgRows(sql);
    return { fields: Object.keys(rows[0] ?? {}).map((name) => ({ name })), rows, rowCount: rows.length, command: 'X' };
  };
} }));
vi.mock('@/lib/azure/synapse-sql-client', async (orig) => ({
  ...(await orig<object>()),
  executeQuery: async (_t: unknown, sql: string) => { sent.push('POST tds'); tdsSql.push(sql); return { columns: ['c'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false, messages: [], recordsAffected: 0 }; },
}));
/** The storage SDK does not use fetch. */
vi.mock('@/lib/azure/delta-history', async (orig) => ({
  ...(await orig<object>()),
  listDeltaVersions: async (_c: string, p: string) => { sent.push('GET delta-log'); historyPaths.push(p); return []; },
  listDeltaCheckpoints: async (_c: string, p: string) => { sent.push('GET delta-log'); historyPaths.push(p); return []; },
}));
let bodies: any[] = [];
let historyPaths: string[] = [];
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  const u = new URL(String((url as Request)?.url ?? url));
  const method = init?.method ?? 'GET';
  let body: any;
  try { body = JSON.parse(String(init?.body)); } catch { /* no JSON body */ }
  sent.push(`${method} ${u.pathname}`);
  bodies.push(body);
  if (u.pathname.endsWith('/bigDataPools')) return Response.json({ value: [{ name: 'spark1', properties: { provisioningState: 'Succeeded' } }] });
  const own = h.reply?.(method, u.pathname, body);
  if (own) return own instanceof Response ? own : Response.json(own);
  return Response.json({ value: [], name: 'n', id: 'i1', state: 'idle', properties: { gatewayUrl: 'https://gw.example', properties: {} } });
});
const changes = () => sent.filter((s) => !s.startsWith('GET'));
/** True when the request asked for its claim again before its first change. Creating an object can look something up in between. */
const askedBeforeChange = () => sent.slice(0, sent.findIndex((s) => !s.startsWith('GET'))).includes('GET claim');

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  h.reply = undefined; pgSql = []; tdsSql = []; pgRows = () => []; sent = []; bodies = []; historyPaths = []; claims.clear();
  Object.assign(h, { oid: 'user', dlz: false, tokens: 0 });
  h.items = { 'report/r1': { state: {} } };
  h.settings = {}; h.grants = {};
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

interface Call { mod: () => Promise<Record<string, any>>; verb: string; query?: string; body?: unknown; params?: Record<string, string>; item?: string }
async function run(c: Call): Promise<Response> {
  const mod = await c.mod(); // some modules list the Spark pools when they load
  await new Promise((r) => { setTimeout(r, 0); });
  sent = []; bodies = []; pgSql = []; h.tokens = 0;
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
/** The operation succeeded: a 2xx answer that does not say otherwise, after a call to the service. */
async function works(c: Call, sends: 'change' | 'lookup' = c.verb === 'GET' ? 'lookup' : 'change') {
  const r = await run(c);
  const text = await r.clone().text();
  const failed = r.status < 200 || r.status > 299 || /"ok":false/.test(text);
  expect({ status: r.status, failed: failed && text }).toEqual({ status: r.status, failed: false });
  // A lookup alone is not the operation of a change.
  expect((sends === 'lookup' ? sent : changes()).length).toBeGreaterThan(0);
  return r;
}
const as = (oid: string, dlz = false) => { h.oid = oid; h.dlz = dlz; };

/** Every refused row: nobody but the named roles gets through, and nothing is sent. */
const ML = 'ml-experiment/exp';
const own = (key: string, ...refs: string[]) => { h.items[key] = { state: { ...h.items[key]?.state, sharedObjectsCreated: refs } }; };
const records = (key: string): string[] => h.items[key].state.sharedObjectsCreated ?? [];
/** Databricks: a shared warehouse, statements that succeed, and an object for every lookup. */
const databricks = (_m: string, p: string): object | undefined => {
  if (/sql\/warehouses$/.test(p)) return { warehouses: [{ id: 'w', name: 'loom-default', state: 'RUNNING' }] };
  if (/sql\/statements/.test(p)) return { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'n' }] } }, result: { data_array: [['1']] } };
  if (/unity-catalog\/tables\//.test(p)) return { table_id: 't1' };
  return undefined;
};
const missing = () => Response.json({ error: { message: 'none' } }, { status: 404 });

/** `mine` can be edited, `shared` only read; every other folder has no lakehouse. */
async function lakehouses() {
  (await import('@/app/api/lakehouse/_lib/storage-read')).resetStorageReadCache();
  const root = (id: string) => ({ adlsContainer: 'bronze', lakehouseRoot: `lakehouses/ws/${id}`, storageAccount: 'lake' });
  h.items['lakehouse/mine'] = { state: root('mine') };
  h.items['lakehouse/shared'] = { canWrite: false, state: root('shared') };
  const abfss = await import('@/lib/azure/lakehouse-abfss');
  vi.spyOn(abfss, 'resolveLakehouseStorage').mockImplementation(async (id: string) => {
    const at = h.items[`lakehouse/${id}`].state.lakehouseRoot;
    return { ok: true, bound: { container: 'bronze', root: at, abfss: `abfss://bronze@lake.dfs.core.windows.net/${at}` } } as any;
  });
}
const lakeFolder = (id: string) => `lakehouses/ws/${id}/Tables/t`;

describe('settings of the deployment need a tenant admin', () => {
  beforeEach(() => {
    h.reply = (_m, p) => {
      if (p.endsWith('/generatevpnprofile')) return Response.json('https://files.example/profile.zip');
      return p.endsWith('/virtualNetworkGateways')
        ? { value: [{ id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/virtualNetworkGateways/g', name: 'g', properties: { gatewayType: 'Vpn', provisioningState: 'Succeeded', vpnClientConfiguration: {} } }] }
        : undefined;
    };
  });
  const CALLS: [string, Call][] = [
    ['VPN profile', { mod: () => import('@/app/api/network/vpn-profile/route'), verb: 'POST' }],
    ['share provider create', { mod: () => import('@/app/api/marketplace/sharing/providers/route'), verb: 'POST', body: { name: 'p', recipient_profile_str: '{}' } }],
    ['share subscribe', { mod: () => import('@/app/api/marketplace/sharing/providers/[name]/route'), verb: 'POST', params: { name: 'p' }, body: { action: 'mount', share_name: 's', catalog_name: 'c' } }],
    ['share provider delete', { mod: () => import('@/app/api/marketplace/sharing/providers/[name]/route'), verb: 'DELETE', params: { name: 'p' } }],
    ['share catalog delete', { mod: () => import('@/app/api/marketplace/sharing/catalogs/route'), verb: 'DELETE', query: 'name=c' }],
  ];
  it.each(CALLS)('%s', async (_n, c) => {
    for (const oid of ['user', 'viewer', 'other']) {
      as(oid, true);
      expect((await denied({ ...c, item: ML })).code).toBe('admin_only');
    }
    as('admin');
    await works(c);
    as('');
    await denied(c, 401);
  });
});

describe('machine learning and AI objects', () => {
  const NEW: [string, Call][] = [
    ['AutoML job', { mod: () => import('@/app/api/items/automl/submit/route'), verb: 'POST', body: { task: 'Classification', trainingDataUri: 'https://data.example/x', targetColumnName: 'y', computeName: 'cpu' } }],
    ['command job', { mod: () => import('@/app/api/items/ml-experiment/submit/route'), verb: 'POST', body: { command: 'python a.py', environmentId: 'azureml:e:1' } }],
    ['model from a run', { mod: () => import('@/app/api/items/ml-experiment/[id]/register/route'), verb: 'POST', params: { id: 'run1' }, body: { modelName: 'churn' } }],
    ['agent', { mod: () => import('@/app/api/foundry/agents/route'), verb: 'POST', body: { name: 'helper', model: 'gpt', instructions: 'help' } }],
    ['environment', { mod: () => import('@/app/api/aml/environments/route'), verb: 'POST', body: { name: 'env1', image: 'mcr.example/base:1' } }],
    ['clone of a run', { mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', params: { runId: 'run1' }, body: { action: 'clone' } }],
  ];
  beforeEach(() => { h.items[ML] = { state: {} }; });

  /** The name is free, and the run to clone or register from exists. */
  const fresh = (m: string, p: string, body: any): object | undefined => {
    if (/runs\/(get|create)$/.test(p)) return { run: { info: { run_id: 'run2', experiment_id: '1' }, data: { params: [], metrics: [], tags: body?.tags ?? [] } } };
    return m === 'GET' && /(models|environments|agents|assistants)\/[^/]+$/.test(p) ? missing() : undefined;
  };

  it.each(NEW)('new %s: an editor of the open item, or the Scale role', async (_n, c) => {
    // Breaking inputs: an item of any type counts; read access counts.
    await denied(c);
    await denied({ ...c, item: 'report/r1' });
    as('viewer');
    await denied({ ...c, item: ML });
    h.reply = fresh;
    own(ML, 'aml-job:run1');
    as('user');
    await works({ ...c, item: ML });
    as('other', true);
    await works(c);
  });

  const CHANGE: [string, string, Call][] = [
    ['AutoML job cancel', 'aml-job:j1', { mod: () => import('@/app/api/items/automl/jobs/[name]/route'), verb: 'DELETE', params: { name: 'j1' } }],
    ['run delete', 'aml-job:j1', { mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', params: { runId: 'j1' }, body: { action: 'delete' } }],
    ['run restore', 'aml-job:j1', { mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', params: { runId: 'j1' }, body: { action: 'restore' } }],
    ['run archive', 'aml-job:j1', { mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', params: { runId: 'j1' }, body: { action: 'archive' } }],
    ['agent delete', 'foundry-agent:helper', { mod: () => import('@/app/api/foundry/agents/[name]/route'), verb: 'DELETE', params: { name: 'helper' } }],
    ['prompt flow save', 'prompt-flow:proj/f1', { mod: () => import('@/app/api/items/prompt-flow/[id]/route'), verb: 'PUT', params: { id: 'f1' }, query: 'project=proj', body: { flowDefinition: {} } }],
    ['prompt flow delete', 'prompt-flow:proj/f1', { mod: () => import('@/app/api/items/prompt-flow/[id]/route'), verb: 'DELETE', params: { id: 'f1' }, query: 'project=proj' }],
  ];
  it.each(CHANGE)('%s: an editor of the item that made it, or the Scale role', async (_n, ref, c) => {
    // Breaking input: edit access to the open item instead of the item that owns the object.
    await denied({ ...c, item: ML });
    own(ML, ref);
    as('viewer');
    await denied({ ...c, item: ML });
    as('other', true);
    await works(c);
    own(ML, ref); // a delete drops the record
    as('user');
    await works(c);
    if (c.verb === 'DELETE' && !ref.startsWith('aml-job')) expect(records(ML)).toEqual([]);
  });

  it('a job the service named is recorded on the item', async () => {
    h.reply = (m) => (m === 'PUT' ? { name: 'x', properties: {} } : undefined);
    const made = await (await works({ ...NEW[1][1], item: ML })).json();
    expect(records(ML)).toEqual([`aml-job:${made.job.name}`]);
  });

  it('a name another item uses is a 409, and an own name works again', async () => {
    const c = { ...NEW[3][1], item: ML };
    const taken = await run(c); // the lookup answers 200
    expect({ status: taken.status, code: (await taken.json()).code, changes: changes() }).toEqual({ status: 409, code: 'name_in_use', changes: [] });
    h.reply = (m) => (m === 'GET' ? missing() : undefined);
    await works(c);
    expect(records(ML)).toEqual(['foundry-agent:helper']);
    h.reply = undefined;
    await works(c);
    expect(changes().length).toBeGreaterThan(0);
  });

  it('a prompt flow and a data asset can be created by anyone, and belong to the open item', async () => {
    const flow: Call = { mod: () => import('@/app/api/items/prompt-flow/route'), verb: 'POST', body: { project: 'proj', flowName: 'f', flowDefinition: {} } };
    h.reply = (m) => (m === 'GET' ? missing() : { flowId: 'f9', name: 'n', properties: {} });
    as('other');
    expect((await run(flow)).status).toBe(200);
    as('user');
    expect((await run({ ...flow, item: ML })).status).toBe(200);
    expect(records(ML)).toEqual(['prompt-flow:proj/f9']);

    const asset: Call = { mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', body: { name: 'Sales', dataType: 'uri_folder', dataUri: 'https://data.example/x', project: 'proj' } };
    as('other');
    expect((await run(asset)).status).toBe(200);
    as('user');
    expect((await run({ ...asset, item: ML })).status).toBe(200);
    expect(records(ML)).toContain('aml-data:proj/Sales');
    // Now it exists. Breaking input: add a version for anyone.
    h.reply = undefined;
    as('other');
    const refused = await run(asset);
    expect({ status: refused.status, code: (await refused.json()).code, changes: changes() }).toEqual({ status: 409, code: 'name_in_use', changes: [] });
    // Breaking input: look the name up and create it without the claim. Another request is creating it.
    h.reply = (m) => (m === 'GET' ? missing() : { name: 'New' });
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    for (const item of [undefined, ML]) {
      as(item ? 'user' : 'other');
      const busy = await withObjectClaim('aml-data:proj/New', () => run({ ...asset, item, body: { ...(asset.body as object), name: 'New' } }));
      expect({ status: (busy as { value: Response }).value.status, sent }).toEqual({ status: 409, sent: [] });
    }
    h.reply = undefined;
    as('user');
    await works(asset);
    expect(changes().length).toBeGreaterThan(0);
  });

  it('an object in a workspace that does not exist gets no owner', async () => {
    // Breaking input: take a 404 of the create for an answer.
    h.items['ml-model/mm'] = { state: { modelName: 'Churn', workspaceName: 'gone' } };
    const calls: Call[] = [
      { mod: () => import('@/app/api/items/ml-model/[id]/register/route'), verb: 'POST', params: { id: 'mm' }, body: { modelUri: 'azureml://jobs/r/outputs/x' } },
      { mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', item: ML, body: { name: 'Sales', dataType: 'uri_folder', dataUri: 'https://data.example/x', project: 'gone' } },
    ];
    h.reply = () => missing();
    for (const c of calls) expect((await run(c)).status).toBe(404);
    expect(changes().length).toBeGreaterThan(0);
    expect([...records('ml-model/mm'), ...records(ML)]).toEqual([]);
  });

  it('data in the lake: from a lakehouse the caller can open, at the address that was checked', async () => {
    await lakehouses();
    const at = (path: string) => `abfss://bronze@lake.dfs.core.windows.net/${path}`;
    const asset = (dataUri: string): Call => ({ mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', item: ML, body: { name: 'Sales', dataType: 'uri_folder', dataUri, project: 'proj' } });
    const train = (trainingDataUri: string): Call => ({ ...NEW[0][1], item: ML, body: { ...(NEW[0][1].body as object), trainingDataUri } });
    const sentUri = () => JSON.stringify(bodies.filter(Boolean));
    for (const make of [asset, train]) {
      h.reply = (m) => (m === 'GET' ? missing() : { name: 'x', properties: {} });
      for (const uri of [at('hr/pay'), 'https://lake.dfs.core.windows.net/bronze/hr/pay']) await denied(make(uri));
      await denied(make('https://other.blob.core.windows.net/c/x'), 400);
      // Breaking input: send the address of the request. The check reads `//` as one separator.
      await works(make(at(lakeFolder('shared')).replace('/Tables/', '//Tables/')));
      expect(sentUri()).toContain(at(lakeFolder('shared')));
      expect(sentUri()).not.toContain('//Tables');
    }
  });

  describe('the address of training data', () => {
    const asset = (dataUri: string): Call => ({ mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', item: ML, body: { name: 'Sales', dataType: 'uri_folder', dataUri, project: 'proj' } });
    const train = (trainingDataUri: string): Call => ({ ...NEW[0][1], item: ML, body: { ...(NEW[0][1].body as object), trainingDataUri } });
    /** The ML workspace has one datastore on the lake and one of its own. */
    const stores = [
      { name: 'lake1', properties: { datastoreType: 'AzureDataLakeGen2', accountName: 'lake', filesystem: 'bronze' } },
      { name: 'artifacts', properties: { datastoreType: 'AzureBlob', accountName: 'amlstore', containerName: 'azureml-blobstore' } },
      { name: 'files', properties: { datastoreType: 'AzureFile', accountName: 'amlstore' } },
    ];
    let versions: { dataVersion: string; dataUri: string }[] = [];
    /** Asks without the item that is open, so that only the address decides. */
    const refusedFor = async (c: Call, status = 403) => {
      const r = await run(c);
      expect({ status: r.status, changes: changes() }).toEqual({ status, changes: [] });
      return r.json();
    };
    beforeEach(async () => {
      await lakehouses();
      versions = [{ dataVersion: '1', dataUri: 'https://data.example/x.csv' }];
      h.reply = (m, p) => {
        if (/\/data\/d$/.test(p)) return { name: 'd', properties: { latestVersion: versions.at(-1)?.dataVersion } };
        if (/\/data\/d\/versions$/.test(p)) return { value: versions.map((v) => ({ name: v.dataVersion, properties: v })) };
        if (/\/datastores$/.test(p)) return { value: stores };
        const one = /\/datastores\/([^/]+)$/.exec(p)?.[1];
        if (one) return stores.find((s) => s.name === one) ?? missing();
        if (/storageAccounts/.test(p)) return { value: [] };
        return m === 'GET' ? missing() : { name: 'x', properties: {} };
      };
    });
    const sentUri = () => JSON.stringify(bodies.filter(Boolean));

    it('a data asset or a job: readers of the item that recorded it, or the Scale role', async () => {
      for (const [make, workspace] of [[asset, 'proj'], [train, 'aml1']] as const) {
        for (const [ref, uri] of [
          [`aml-data:${workspace}/d`, 'azureml:d:1'], [`aml-data:${workspace}/d`, 'azureml:d@latest'], ['aml-job:j1', 'azureml://jobs/j1/outputs/artifacts/paths/x/'],
        ]) {
          own('report/r1'); as('user');
          // Breaking input: send a reference as it is.
          await denied(make(uri));
          own('report/r1', ref);
          await works(make(uri));
          expect(sentUri()).toContain(uri.replace('@latest', ':1'));
          own('report/r1'); as('user', true);
          await works(make(uri));
        }
        as('user', true);
        // Breaking inputs: the other addresses of the service, which name any asset or workspace.
        for (const uri of [
          'azureml://subscriptions/s/resourcegroups/r/workspaces/w/data/d/versions/1', 'azureml://registries/r/data/d/versions/1', 'azureml:d', 'azureml://jobs/j1/outputs/../../j2/outputs/x',
        ]) await denied(make(uri));
        as('user');
      }
    });
    it('the data behind a data asset: a lakehouse the caller can open, as in the preview', async () => {
      for (const [make, workspace] of [[asset, 'proj'], [train, 'aml1']] as const) {
        const stored = (path: string, ws: string = workspace) => `azureml://subscriptions/s/resourcegroups/rg-dlz/workspaces/${ws}/datastores/lake1/paths/${path}`;
        own('report/r1', `aml-data:${workspace}/d`); as('user');
        const at = (...uris: string[]) => { versions = uris.map((dataUri, i) => ({ dataVersion: String(i + 1), dataUri })); };
        // Breaking inputs: the record of the asset as the only check; the newest version checked in place of the named one.
        for (const uri of ['abfss://bronze@lake.dfs.core.windows.net/hr/pay', stored('hr/pay'), stored(lakeFolder('mine'), 'other')]) {
          at(uri, stored(lakeFolder('mine')));
          await refusedFor(make('azureml:d:1'));
          as('admin');
          await works(make('azureml:d:1'));
          as('user');
        }
        for (const uri of [`abfss://bronze@lake.dfs.core.windows.net/${lakeFolder('shared')}`, stored(lakeFolder('shared'))]) {
          at('abfss://bronze@lake.dfs.core.windows.net/hr/pay', uri);
          await works(make('azureml:d@latest'));
          expect(sentUri()).toContain('azureml:d:2');
        }
        await refusedFor(make('azureml:d:9'), 404);
        await refusedFor(make('azureml:d@other'), 400);
      }
    });
    it('a web address has one host for every reader', async () => {
      for (const make of [asset, train]) {
        as('user', true);
        // Breaking inputs: addresses that a URL parser and a plain reader split in different places.
        for (const uri of [
          'https:/data.example/x', 'https:data.example/x', 'http://data.example/x', 'https:\\\\data.example\\x', 'https://data.example\\@lake.blob.core.windows.net/x',
          'https://u@data.example/x', 'https://data.example:8443/x', 'https://data.exam\nple/x', 'https:///data.example/x', 'https://data.example%2f@x/y',
          'https://data.example/a\\b.csv', 'https://data.example/a\nb.csv',
        ]) expect((await denied(make(uri), 400)).ok).toBe(false);
        await works(make('HTTPS://data.example/a b.csv'));
      }
    });
    it('a datastore path: the lakehouse it is in, or the Scale role for the files of the workspace', async () => {
      const inLake = (id: string) => `azureml://datastores/lake1/paths/${lakeFolder(id)}`;
      for (const make of [asset, train]) {
        as('user');
        await works(make(inLake('shared').replace('/Tables/', '//Tables/')));
        // Breaking input: send the path of the request, which the check read with one separator.
        expect(sentUri()).toContain(inLake('shared'));
        expect(sentUri()).not.toContain('//Tables');
        for (const uri of ['azureml://datastores/lake1/paths/hr/pay', 'azureml://datastores/artifacts/paths/x']) await refusedFor(make(uri));
        for (const uri of ['azureml://datastores/none/paths/x', 'azureml://datastores/files/paths/x']) await refusedFor(make(uri), 400);
        as('user', true);
        await works(make('azureml://datastores/artifacts/paths/x'));
        // Breaking input: accept the Scale role for the lake, or for a path that leaves its folder.
        for (const uri of ['azureml://datastores/lake1/paths/hr/pay', 'azureml://datastores/artifacts/paths/a/../b', 'azureml://datastores/artifacts/paths/a%2e', 'azureml://datastores/artifacts/paths/a\\b']) {
          expect([400, 403]).toContain((await run(make(uri))).status);
          expect(changes()).toEqual([]);
        }
      }
    });
    it('a web or SAS address is outside the storage of the deployment', async () => {
      for (const make of [asset, train]) {
        for (const uri of [
          `https://lake.blob.core.windows.net/bronze/${lakeFolder('mine')}?sv=1&sig=x`, 'https://lake.z20.web.core.windows.net/x', 'https://lake-secondary.dfs.core.windows.net/bronze/x',
          'https://lake.privatelink.blob.core.windows.net/x', 'https://lake.z1.blob.storage.azure.net/x',
        ]) expect((await denied(make(uri))).error).toMatch(/storage account of this deployment/);
        for (const uri of ['https://data.example/x.csv', 'https://partner.z20.web.core.windows.net/x.csv', 'https://partner.blob.core.windows.net/c/x.csv?sv=1&sig=x']) {
          await works(make(uri));
          expect(sentUri()).toContain(uri);
        }
      }
    });
    it('an account that cannot be looked up is not used', async () => {
      vi.stubEnv('LOOM_LAKE_ACCOUNT', 'lake');
      const before = h.reply!;
      h.reply = (m, p, b) => (/storageAccounts/.test(p) ? Response.json({ error: { message: 'x' } }, { status: 500 }) : before(m, p, b));
      const r = await run(asset('https://unknown9.z20.web.core.windows.net/x'));
      expect({ status: r.status, changes: changes() }).toEqual({ status: 503, changes: [] });
    });
  });

  it('a job runs without an identity, whatever the request says', async () => {
    // Breaking input: copy the properties of the request into the job.
    const identity = { identityType: 'Managed', clientId: 'c' };
    h.reply = fresh;
    for (const c of [NEW[0][1], NEW[1][1]]) {
      await works({ ...c, item: ML, body: { ...(c.body as object), identity, properties: { identity } } });
      expect(JSON.stringify(bodies.filter(Boolean))).not.toMatch(/identity/i);
    }
  });

  it('the files of a run and a prompt flow: readers of the item that made them, or the Scale role', async () => {
    const READS: [string, Call][] = [
      ['aml-job:j1', { mod: () => import('@/app/api/aml/runs/[runId]/artifacts/route'), verb: 'GET', params: { runId: 'j1' } }],
      ['aml-job:j1', { mod: () => import('@/app/api/aml/runs/[runId]/artifact/route'), verb: 'GET', params: { runId: 'j1' }, query: 'path=m.txt' }],
      ['prompt-flow:proj/f1', { mod: () => import('@/app/api/items/prompt-flow/[id]/run/route'), verb: 'POST', params: { id: 'f1' }, body: { project: 'proj', inputs: {} } }],
    ];
    h.reply = (_m, p) => (/runs\/get$/.test(p) ? { run: { info: { run_id: 'j1', artifact_uri: 'azureml://x' }, data: {} } } : undefined);
    for (const [ref, c] of READS) {
      own(ML);
      // Breaking input: accept the item that is open.
      await denied({ ...c, item: ML });
      own(ML, ref);
      as('other');
      await denied(c);
      as('viewer');
      expect((await run(c)).status).not.toBe(403);
      expect(sent.length).toBeGreaterThan(0);
      own(ML);
      as('other', true);
      expect((await run(c)).status).not.toBe(403);
      as('user');
    }
    // The flow of the same id in another project is another flow.
    own(ML, 'prompt-flow:proj/f1');
    await denied({ ...READS[2][1], body: { project: 'proj2', inputs: {} } });
  });

  describe('the metrics, traces and copies of a run', () => {
    const metrics: Call = { mod: () => import('@/app/api/aml/runs/[runId]/metrics/route'), verb: 'GET', params: { runId: 'j1' } };
    const traces = (query = '', runId = 'j1'): Call => ({ mod: () => import('@/app/api/aml/runs/[runId]/traces/route'), verb: 'GET', params: { runId }, query });
    const runOf = (parent?: string) => ({ run: { info: { run_id: 'j1', experiment_id: '1' }, data: { params: [], metrics: [], tags: parent ? [{ key: 'mlflow.parentRunId', value: parent }] : [] } } });
    beforeEach(() => {
      vi.stubEnv('LOOM_LOG_ANALYTICS_WORKSPACE_ID', 'law');
      h.reply = (_m, p) => (/runs\/(get|create)$/.test(p) ? runOf() : undefined);
    });
    it('readers of the item that recorded the run, or the Scale role', async () => {
      for (const c of [metrics, traces(), traces('traceId=t1')]) {
        own(ML); as('user');
        // Breaking input: accept any signed-in user, or the item that is open.
        await denied({ ...c, item: ML });
        own(ML, 'aml-job:j1');
        as('other');
        await denied(c);
        as('viewer');
        expect((await run(c)).status).not.toBe(403);
        own(ML); as('other', true);
        expect((await run(c)).status).not.toBe(403);
      }
    });
    it('a clone reads the run it copies', async () => {
      const clone: Call = { mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', item: ML, params: { runId: 'j1' }, body: { action: 'clone' } };
      await denied(clone);
      own(ML, 'aml-job:j1');
      await works(clone);
    });
    it('a run of an AutoML job goes with the job that the item recorded', async () => {
      const child = (runId: string): Call => ({ ...metrics, params: { runId } });
      own(ML, 'aml-job:auto_1');
      h.reply = (_m, p) => (/runs\/get$/.test(p) ? runOf('auto_1') : undefined);
      for (const id of ['auto_1_7', 'auto_1_7_2']) expect((await run(child(id))).status).toBe(200);
      as('other');
      await denied(child('auto_1_7'));
      as('user');
      // Breaking input: compare only the names of the runs.
      for (const parent of ['auto_2', undefined]) {
        h.reply = (_m, p) => (/runs\/get$/.test(p) ? runOf(parent) : undefined);
        expect((await run(child('auto_1_7'))).status).toBe(403);
      }
      await denied(child('auto_2_1'));
      // Edit access follows the run itself.
      h.reply = (_m, p) => (/runs\/get$/.test(p) ? runOf('auto_1') : undefined);
      await denied({ mod: () => import('@/app/api/aml/runs/[runId]/route'), verb: 'POST', params: { runId: 'auto_1_7' }, body: { action: 'delete' } });
    });
    it('a trace is shown under the run it belongs to', async () => {
      own(ML, 'aml-job:j1');
      // Application Insights: the run j1 has the trace t1 only.
      h.reply = (_m, p, b) => {
        if (/workspaces\/[^/]+$/.test(p)) return { name: 'aml1', properties: { applicationInsights: '/subscriptions/s/resourceGroups/rg/providers/microsoft.insights/components/ai' } };
        if (!/api\/query$/.test(p)) return undefined;
        const summary = /_rid/.test(b.query);
        return { tables: [{ columns: [{ name: summary ? 'operation_Id' : 'name' }], rows: !summary || !/"t9"/.test(b.query) ? [['t1']] : [] }] };
      };
      const queries = () => bodies.filter((b) => b?.query).map((b) => String(b.query));
      expect((await run(traces('traceId=t9'))).status).toBe(404);
      // Breaking input: look the trace up without the run.
      expect(queries()).toHaveLength(1);
      expect(queries()[0]).toMatch(/"t9".*"j1"/s);
      const own1 = await (await works(traces('traceId=t1'))).json();
      expect(own1).toMatchObject({ traceId: 't1', spans: [{ name: 't1' }] });
    });
  });
  it('a new flow says when no item owns it', async () => {
    const flow: Call = { mod: () => import('@/app/api/items/prompt-flow/route'), verb: 'POST', body: { project: 'proj', flowName: 'f', flowDefinition: {} } };
    h.reply = () => ({ flowId: 'f9', properties: {} });
    expect((await (await run({ ...flow, item: ML })).json()).warning).toBeUndefined();
    expect((await (await run(flow)).json()).warning).toMatch(/without an item/);
    h.reply = () => ({ properties: {} });
    expect((await (await run({ ...flow, item: ML })).json()).warning).toMatch(/could not record/);
  });

  it('shared agent memory: a role in the workspace that the request names', async () => {
    const ask = (workspaceId?: string): Call => ({ mod: () => import('@/app/api/foundry/agents/run/route'), verb: 'POST', body: { agent: 'helper', question: 'q', workspaceId } });
    as('other');
    await denied(ask('ws'), 404);
    await run(ask());
    expect(sent.length).toBeGreaterThan(0);
    as('viewer');
    await run(ask('ws'));
    expect(sent.length).toBeGreaterThan(0);
  });

  it('the data science home page names the item of a run to people who can open it', async () => {
    h.reply = (_m, p) => (/\/jobs$/.test(p) ? { value: [{ name: 'j1', properties: {} }, { name: 'j2', properties: {} }] } : undefined);
    own(ML, 'aml-job:j1');
    const home: Call = { mod: () => import('@/app/api/items/data-science/home/route'), verb: 'GET' };
    for (const [oid, ids] of [['viewer', ['exp', undefined]], ['other', [undefined, undefined]]] as const) {
      as(oid);
      expect((await (await run(home)).json()).experiments.map((x: any) => x.itemId)).toEqual(ids);
    }
  });

  it.each([NEW[2], NEW[3], NEW[4]])('two requests for one name do not overlap: %s', async (name, c) => {
    // Breaking input: skip the claim for the Scale role outside an item.
    h.reply = fresh;
    const ref = { 'model from a run': 'aml-model:aml1/churn', agent: 'foundry-agent:helper', environment: 'aml-env:env1' }[name]!;
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    as('other', true);
    const busy = await withObjectClaim(ref, () => run(c));
    expect({ status: (busy as { value: Response }).value.status, changes: changes() }).toEqual({ status: 409, changes: [] });
    await works(c);
    expect(askedBeforeChange()).toBe(true);
  });

  it('two jobs sent in the same millisecond have different names', async () => {
    // Breaking input: a name from the clock alone.
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const jobs = async (c: Call, item: string) => {
      await works({ ...c, item });
      return sent.find((x) => /^PUT .*\/jobs\//.test(x))!;
    };
    expect(await jobs(NEW[1][1], ML)).not.toBe(await jobs(NEW[1][1], ML));
    // A scoring job, whose name is also its output folder.
    h.reply = (_m, p) => (p.endsWith('/workspaceblobstore') ? { properties: { accountName: 'sa', containerName: 'c' } } : undefined);
    const { submitAmlSparkCell } = await import('@/lib/azure/aml-spark-client');
    const [a, b] = [await submitAmlSparkCell('1', 'predict'), await submitAmlSparkCell('1', 'predict')];
    expect(a.jobName).not.toBe(b.jobName);
    expect(a.resultBlobPath).not.toBe(b.resultBlobPath);
    vi.mocked(Date.now).mockRestore();
  });

  it('a flow whose answer has only an id is recorded too', async () => {
    h.reply = () => ({ id: 'f8', name: 'n' });
    await works({ mod: () => import('@/app/api/items/prompt-flow/route'), verb: 'POST', item: ML, body: { project: 'proj', flowName: 'f', flowDefinition: {} } });
    expect(records(ML)).toEqual(['prompt-flow:proj/f8']);
  });

  it('a flow no item owns goes to the item from which the Scale role saves it', async () => {
    as('user', true);
    await works({ ...CHANGE[5][2], item: ML });
    expect(records(ML)).toEqual(['prompt-flow:proj/f1']);
  });
});

describe('registered models of a model item', () => {
  const REG: Call = { mod: () => import('@/app/api/items/ml-model/[id]/register/route'), verb: 'POST', params: { id: 'mm' }, body: { modelUri: 'azureml://jobs/r/outputs/x' } };
  const STAGE: Call = { mod: () => import('@/app/api/items/ml-model/[id]/stage/route'), verb: 'POST', params: { id: 'mm' }, body: { version: '1', stage: 'Production' } };
  const BIND: Call = { mod: () => import('@/app/api/items/ml-model/[id]/bind/route'), verb: 'POST', params: { id: 'mm' }, body: { modelName: 'Churn', workspaceName: 'aml1' } };
  beforeEach(() => { h.items['ml-model/mm'] = { state: { modelName: 'Churn', workspaceName: 'aml1' } }; });

  it('the name in the item is not ownership', async () => {
    const taken = await run(REG);
    expect({ status: taken.status, changes: changes() }).toEqual({ status: 409, changes: [] });
    await denied(STAGE);
  });
  it('the item that registers a new model owns it', async () => {
    h.reply = (m) => (m === 'GET' ? missing() : undefined);
    await works(REG);
    expect(records('ml-model/mm')).toEqual(['aml-model:aml1/Churn']);
    h.reply = (_m, p) => (p.endsWith('/transition-stage') ? { model_version: { name: 'Churn', version: '1', current_stage: 'Production' } } : undefined);
    await works(REG);
    await works(STAGE);
    expect(sent.some((x) => x.endsWith('/model-versions/transition-stage'))).toBe(true);
    // The same name in another workspace is another model.
    h.items['ml-model/mm'].state.workspaceName = 'aml2';
    await denied(STAGE);
  });
  it('the Scale role gives an existing model to the item it binds it to', async () => {
    await run(BIND);
    expect(records('ml-model/mm')).toEqual([]);
    as('user', true);
    expect((await run(BIND)).status).toBe(200);
    expect(records('ml-model/mm')).toEqual(['aml-model:aml1/Churn']);
  });
  it('a workspace name is a plain name, in the request and in the item', async () => {
    as('user', true);
    // Breaking input: use the name as it is in the address of the service.
    for (const workspaceName of ['x/../hub', '..', 'a?b', 'a b']) {
      h.items['ml-model/mm'].state = { modelName: 'Churn', workspaceName: 'aml1' };
      await denied({ ...BIND, body: { modelName: 'Churn', workspaceName } }, 400);
      h.items['ml-model/mm'].state = { modelName: 'Churn', workspaceName };
      await denied(REG, 412); // the item counts as not bound
      expect(records('ml-model/mm')).toEqual([]);
    }
  });
  it('a bind says when the model could not be recorded', async () => {
    as('user', true);
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const busy = await withObjectClaim('aml-model:aml1/Churn', () => run(BIND)) as { value: Response };
    expect((await busy.value.json()).warning).toMatch(/could not record/);
    expect((await (await run(BIND)).json()).warning).toBeUndefined();
  });
  it('the lookup, the owner and the write are in one registry', async () => {
    // Breaking inputs: look up in the default workspace and write to another; name the owner after the item's workspace.
    h.items['ml-model/mm'].state = { modelName: 'Churn' };
    vi.stubEnv('LOOM_FOUNDRY_HUB_NAME', 'hub9');
    const workspaces = () => new Set(sent.map((x) => /\/workspaces\/([^/]+)\/models/.exec(x)?.[1]).filter(Boolean));
    h.reply = (m, p) => (m === 'GET' && p.includes('/models/') ? missing() : undefined);
    await works(REG);
    expect(workspaces().size).toBe(1);
    expect(records('ml-model/mm')).toEqual([`aml-model:${[...workspaces()][0]}/Churn`]);
    const FROM_RUN: Call = { mod: () => import('@/app/api/items/ml-experiment/[id]/register/route'), verb: 'POST', params: { id: 'run1' }, body: { modelName: 'churn' }, item: ML };
    h.items[ML] = { state: {} };
    await works(FROM_RUN);
    expect(records(ML)).toEqual([`aml-model:${[...workspaces()][0]}/churn`]);
    expect(workspaces().size).toBe(1);
  });
  it('a model from a run and a stage use the registry that MLflow reaches', async () => {
    // Breaking input: check the workspace of the item while a fixed tracking address points elsewhere.
    vi.stubEnv('LOOM_MLFLOW_TRACKING_URI', 'https://eastus2.api.azureml.ms/mlflow/v1.0/subscriptions/s/resourceGroups/rg/providers/Microsoft.MachineLearningServices/workspaces/Tracked');
    const FROM_RUN = { ...REG, body: { ...(REG.body as object), runId: 'r1' } };
    const mlflow = (exists: boolean) => (_m: string, p: string): object | undefined => {
      if (p.endsWith('/registered-models/get')) return exists ? { registered_model: { name: 'Churn' } } : missing();
      return /model-versions\/(create|transition-stage)$/.test(p) ? { model_version: { name: 'Churn', version: '1' } } : p.endsWith('/registered-models/create') ? {} : undefined;
    };
    h.reply = mlflow(true);
    own('ml-model/mm', 'aml-model:aml1/Churn');
    const taken = await run(FROM_RUN);
    expect({ status: taken.status, changes: changes() }).toEqual({ status: 409, changes: [] });
    await denied(STAGE);
    own('ml-model/mm');
    h.reply = mlflow(false);
    await works(FROM_RUN);
    expect(records('ml-model/mm')).toEqual(['aml-model:tracked/Churn']);
    h.reply = mlflow(true);
    await works(STAGE);
    expect(changes().every((x) => x.includes('/workspaces/Tracked/'))).toBe(true);
  });
  it('someone with a grant on the item itself', async () => {
    // Breaking inputs: open the item for the owner of its workspace only; accept a read grant for a change.
    const READS: Call[] = [{ ...BIND, verb: 'GET' }, { ...STAGE, verb: 'GET' }, { ...REG, mod: () => import('@/app/api/items/ml-model/[id]/route'), verb: 'GET' }];
    own('ml-model/mm', 'aml-model:aml1/Churn');
    h.reply = (m, p) => (p.endsWith('/transition-stage') ? { model_version: { name: 'Churn', version: '1' } } : m === 'GET' && /\/models\/Churn$/.test(p) ? { name: 'Churn', properties: {} } : undefined);
    as('guest');
    for (const c of [...READS, REG, STAGE, BIND]) expect((await run(c)).status).toBe(404);
    h.grants['ml-model/mm'] = 'read';
    for (const c of READS) expect((await run(c)).status).toBe(200);
    for (const c of [REG, STAGE, BIND]) expect((await denied(c)).code).toBe('read_only');
    h.grants['ml-model/mm'] = 'write';
    for (const c of [REG, STAGE, BIND]) expect((await run(c)).status).toBe(200);
  });
});

describe('scoring with a model', () => {
  const PREDICT: Call = {
    mod: () => import('@/app/api/items/ml-model/[id]/predict/route'), verb: 'POST', params: { id: 'mm' },
    body: { version: '1', inputRef: `abfss://bronze@lake.dfs.core.windows.net/${lakeFolder('shared')}`, outputRef: `abfss://bronze@lake.dfs.core.windows.net/${lakeFolder('mine')}`, features: [{ feature: 'a' }] },
  };
  const status = (runId: string): Call => ({ mod: () => import('@/app/api/items/ml-model/[id]/predict/status/route'), verb: 'GET', params: { id: 'mm' }, query: `runId=${encodeURIComponent(runId)}` });
  const mine = async (oid: string) => (await import('@/lib/api/synapse-access')).ownSparkSessionName({ claims: { oid } } as any);
  let session = 'loom-other';
  beforeEach(async () => {
    await lakehouses();
    h.items['ml-model/mm'] = { state: { modelName: 'Churn', predictSparkSession: { pool: 'spark1', id: 7, kind: 'pyspark' } } };
    h.reply = (m, p) => {
      if (/\/sessions\/7$/.test(p)) return { id: 7, state: 'idle', name: session };
      if (/\/sessions$/.test(p) && m === 'POST') return { id: 8, state: 'starting' };
      return undefined;
    };
  });
  it('runs in a Spark session of the caller', async () => {
    session = 'loom-other';
    expect((await (await works(PREDICT)).json()).runId).toBe('synapse-spark:spark1:8');
    const made = bodies.find((b) => b?.name && b?.kind === 'pyspark');
    expect(made.name.startsWith(await mine('user'))).toBe(true);
    // Breaking input: always start a new one.
    session = `${await mine('user')}x`;
    h.items['ml-model/mm'].state.predictSparkSession = { pool: 'spark1', id: 7, kind: 'pyspark' };
    // It waits for the status route to start the statement.
    expect((await (await works(PREDICT, 'lookup')).json()).runId).toBe('synapse-spark:spark1:7');
  });
  it('reads a lakehouse the caller can open, and writes one they can edit', async () => {
    const at = (id: string) => `abfss://bronze@lake.dfs.core.windows.net/${lakeFolder(id)}`;
    const score = (body: object): Call => ({ ...PREDICT, body: { ...(PREDICT.body as object), ...body } });
    // Breaking inputs: check one of the two; read access for the output.
    for (const body of [
      { inputRef: 'abfss://bronze@lake.dfs.core.windows.net/hr/pay' }, { outputRef: 'abfss://bronze@lake.dfs.core.windows.net/hr/pay' },
      { outputRef: at('shared') }, { inputMode: 'table', inputRef: 'hr.pay' }, { outputMode: 'table', outputRef: 'hr.pay' },
    ]) {
      await denied(score(body));
      expect(h.items['ml-model/mm'].state.predictRuns).toBeUndefined();
    }
    // Breaking input: run with the address of the request. The check reads `//` as one separator.
    await works(score({ inputRef: at('mine').replace('/Tables/', '//Tables/') }), 'lookup');
    const code = JSON.stringify(h.items['ml-model/mm'].state.predictRuns);
    expect(code).toContain(at('mine'));
    expect(code).not.toContain('//Tables');
    as('admin');
    await works(score({ inputMode: 'table', inputRef: 'hr.pay' }), 'lookup');
  });
  it('the status of a run needs its session, or the job of the item', async () => {
    session = 'loom-other';
    const refused = await run(status('synapse-spark:spark1:7:0'));
    expect({ status: refused.status, code: (await refused.json()).code, statements: sent.filter((s) => s.includes('statements')) }).toEqual({ status: 403, code: 'not_your_session', statements: [] });
    session = `${await mine('user')}x`;
    expect((await run(status('synapse-spark:spark1:7:0'))).status).toBe(200);
    await denied(status('aml:j9'));
    own('ml-model/mm', 'aml-job:j9');
    await works(status('aml:j9'));
    // Readers of the item see the status, as they see the history.
    as('viewer');
    await works(status('aml:j9'));
    await denied(status('aml:j9/../j8'), 400);
  });
});

describe('data quality and record matching use data of an item the caller can open', () => {
  const RUN = () => import('@/app/api/dq/run/route');
  const ITEM_RUN = () => import('@/app/api/items/data-quality/[id]/run/route');
  const MON = () => import('@/app/api/dq/monitors/route');
  const run1 = (body: object): Call => ({ mod: RUN, verb: 'POST', body });
  const monitor = (body: object): Call => ({ mod: MON, verb: 'POST', body: { table: 'c.s.t', ...body } });
  const MODEL = { id: 'm1', name: 'M', entity: 'e', sourceTable: 'c.s.t', goldenTable: 'c.s.gold', recordIdColumn: 'id', matchAttributes: [{ column: 'email', matchType: 'exact' }], survivorship: [] };
  const mdm = (route: string): Call => ({
    mod: () => (route === 'match' ? import('@/app/api/mdm/match/route') : route === 'merge' ? import('@/app/api/mdm/merge/route') : import('@/app/api/mdm/golden-records/route')),
    verb: route === 'golden' ? 'GET' : 'POST', body: { modelId: 'm1' }, query: 'modelId=m1',
  });
  beforeEach(() => {
    h.items['databricks-notebook/nb'] = { state: {} };
    h.items['kql-database/kdb'] = { state: { databaseName: 'sales' } };
    h.reply = databricks;
    for (const oid of ['user', 'viewer', 'other', 'admin', 'guest']) {
      h.settings[`dq-rules:${oid}`] = [{ id: 'r1', name: 'n', check: 'not-null', scope: 'column:t.email', enabled: true }];
      h.settings[`mdm-models:${oid}`] = [MODEL];
    }
  });
  it.each([
    ['rules on Databricks', run1({ backend: 'databricks', catalog: 'c', schema: 's' }), 'read'],
    ['match', mdm('match'), 'read'],
    ['drop a constraint', monitor({ action: 'drop-constraint', name: 'k' }), 'write'],
    ['apply a constraint', monitor({ action: 'apply-constraint', ruleId: 'r1', catalog: 'c', schema: 's' }), 'write'],
    ['refresh a monitor', monitor({ action: 'refresh-monitor' }), 'write'],
    ['delete a monitor', { mod: MON, verb: 'DELETE', query: 'table=c.s.t' } as Call, 'write'],
  ] as [string, Call, string][])('%s: the table', async (_n, c, mode) => {
    // Breaking inputs: a table nobody recorded; read access where a change needs edit access.
    await denied(c);
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    as('viewer');
    if (mode === 'write') await denied(c);
    else await works(c);
    as('other');
    await denied(c);
    as('user');
    await works(c);
    // The owner of the schema may use its tables too.
    own('databricks-notebook/nb', 'dbx-schema:c.s');
    await works(c);
    own('databricks-notebook/nb', 'dbx-schema:c.other');
    await denied(c);
    as('admin');
    await works(c);
  });
  it('merge writes the golden table, and the golden records are read from it', async () => {
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    await denied(mdm('merge'));
    await denied(mdm('golden'));
    own('databricks-notebook/nb', 'dbx-table:c.s.gold');
    await denied(mdm('merge')); // the source counts too
    await works(mdm('golden'));
    own('databricks-notebook/nb', 'dbx-table:c.s.t', 'dbx-table:c.s.gold');
    as('viewer');
    await denied(mdm('merge'));
    await works(mdm('golden'));
    as('user');
    await works(mdm('merge'));
  });
  it.each(['route', 'item'])('the rules that were checked are the ones that run (%s)', async (from) => {
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    h.items['data-quality/dq'] = { state: {} };
    const read = (scope: string) => [{ id: 'r', name: 'n', check: 'not-null', scope, threshold: 1, enabled: true }];
    // Breaking input: load the rules again for the run. Another request has changed them by then (one load reads this twice).
    let loads = 0;
    Object.defineProperty(h.settings, 'dq-rules:user', { get: () => read(loads++ < 2 ? 'column:t.email' : 'column:pay.email'), configurable: true });
    h.reply = (_m, p) => (/sql\/warehouses$/.test(p) ? { warehouses: [{ id: 'w', name: 'loom-default', state: 'RUNNING' }] }
      : /sql\/statements/.test(p) ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } } : undefined);
    const body = { backend: 'databricks', catalog: 'c', schema: 's' };
    await works(from === 'route' ? run1(body) : { mod: ITEM_RUN, verb: 'POST', params: { id: 'dq' }, body });
    const statements = bodies.filter((b) => b?.statement).map((b) => b.statement).join(' ');
    expect(statements).toMatch(/`t`/);
    expect(statements).not.toMatch(/pay/);
  });
  it('a new monitor also needs the schema and the folder it writes to', async () => {
    const c = monitor({ action: 'create-monitor', outputSchema: 'c.out', assetsDir: '/Shared/dq' });
    const all = ['dbx-table:c.s.t', 'dbx-schema:c.out', 'dbx-path:/Shared/dq'];
    // Breaking input: check two of the three. The folder exists, and nobody owns it in the last round.
    for (const missingRef of all) {
      own('databricks-notebook/nb', ...all.filter((ref) => ref !== missingRef));
      const refused = await run(c);
      expect({ missingRef, status: refused.status, changes: changes() }).toEqual({ missingRef, status: 403, changes: [] });
    }
    own('databricks-notebook/nb', ...all);
    h.reply = () => ({ table_id: 't1', schema_id: 's1' });
    // A schema without its catalog is one in the catalog of the table.
    for (const outputSchema of ['c.out', 'out']) {
      await works(monitor({ action: 'create-monitor', outputSchema, assetsDir: '/Shared/dq' }));
      expect(changes()).toHaveLength(1);
    }
  });
  it('rules on a chosen SQL warehouse: one the caller may use', async () => {
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    h.reply = (_m, p) => (p.endsWith('/sql/warehouses/theirs') ? { id: 'theirs', name: 'wh', state: 'RUNNING' } : undefined);
    const refused = await run(run1({ backend: 'databricks', catalog: 'c', schema: 's', warehouseId: 'theirs' }));
    expect({ status: refused.status, changes: changes() }).toEqual({ status: 404, changes: [] });
  });
  it('rules on Synapse: the database that one item received', async () => {
    const at = (body: object): Call => run1({ backend: 'synapse', ...body });
    const receipt = (database: string, status = 'created') => ({ state: { provisioning: { status, secondaryIds: { database } } } });
    h.items['warehouse/w1'] = receipt('sales');
    h.items['synapse-dedicated-sql-pool/pool'] = receipt('pool');
    h.items['lakehouse/lh'] = receipt('loom_lakehouse');
    as('viewer');
    await works(at({ database: 'sales' }));
    as('guest');
    await denied(at({ database: 'sales' }));
    h.grants['warehouse/w1'] = 'read';
    await works(at({ database: 'sales' }));
    as('user');
    // Breaking input: compare only the database, not the catalog the rule names.
    for (const body of [{ database: 'sales', catalog: 'payroll' }, { database: 'sales', schema: 'payroll.dbo' }, { database: 'payroll' }]) await denied(at(body));
    // Breaking inputs: the shared databases, which every such item receives; a name an editor typed; a receipt of a failed create.
    for (const body of [{ synapsePool: 'dedicated' }, { database: 'pool' }, { database: 'loom_lakehouse' }, {}]) await denied(at(body));
    h.items['warehouse/w2'] = { state: { database: 'typed', databaseName: 'typed' } };
    await denied(at({ database: 'typed' }));
    h.items['warehouse/w2'] = receipt('half', 'remediation');
    await denied(at({ database: 'half' }));
    // Two items received it, so it belongs to neither.
    h.items['warehouse/w2'] = receipt('SALES');
    await denied(at({ database: 'sales' }));
    as('admin');
    await works(at({ synapsePool: 'dedicated' }));
  });
  it('rules on Data Explorer: the database of an item', async () => {
    const c = run1({ backend: 'kusto', database: 'payroll' });
    const refused = await run(c);
    expect({ status: refused.status, sent }).toEqual({ status: 403, sent: [] });
    // No item has this database.
    as('admin');
    await works(c);
    // Breaking input: accept only a role in the workspace of the item.
    h.items['kql-database/kdb'].state = { adxCreatedDatabases: ['payroll'], databaseName: 'payroll' };
    h.reply = () => ({ Tables: [{ TableName: 'T', Columns: [{ ColumnName: 'n' }], Rows: [[1]] }] });
    as('guest');
    expect((await run(c)).status).toBe(403);
    h.grants['kql-database/kdb'] = 'read';
    await works(c);
  });
  it('checks on the transform runner: data the caller can open, on the engine of the deployment', async () => {
    vi.stubEnv('LOOM_TRANSFORM_RUNNER_URL', 'https://runner.example');
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'wh9');
    h.items['data-quality/dq'] = { state: {} };
    h.items['warehouse/w1'] = { state: { provisioning: { status: 'created', secondaryIds: { database: 'sales' } } } };
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    h.reply = () => ({ ok: true, results: [] });
    const checks = (target: object, table = 't'): Call => ({
      mod: () => import('@/app/api/items/data-quality/[id]/checks/route'), verb: 'POST', params: { id: 'dq' },
      body: { checks: [{ id: 'c1', table, column: 'k', rule: 'not_null' }], target },
    });
    const DBX = { engine: 'databricks', catalog: 'c', schema: 's' };
    const SYN = { engine: 'synapse', database: 'sales', schema: 'dbo' };
    // Breaking inputs: no check of the target; only the first table; the pool that every workspace shares.
    for (const c of [
      checks(DBX, 'pay'), checks({ ...DBX, schema: 'hr' }), checks({ ...DBX, catalog: undefined }), checks({ ...SYN, database: 'payroll' }),
      checks({ engine: 'synapse', schema: 'dbo' }), checks({ engine: 'duckdb', schema: 'main' }), checks({ engine: 'fabric', schema: 'dbo' }),
      { ...checks(DBX), body: { target: DBX, checks: [{ table: 't', column: 'k', rule: 'not_null' }, { table: 'pay', column: 'k', rule: 'not_null' }] } },
    ]) await denied(c);
    for (const name of ['a b', 'x"\nhost: h', "{{ 1 }}", 's.t']) for (const key of ['catalog', 'database', 'schema']) await denied(checks({ ...DBX, [key]: name }), 400);
    // Breaking input: take the address of the engine from the request.
    const elsewhere = { databricksHost: 'evil.example', databricksHttpPath: '/x', synapseServer: 'evil.example', environment: 'evil', gateway: 'evil' };
    for (const [target, host] of [[DBX, 'adb-1.1.azuredatabricks.net'], [SYN, 'syn-a-ondemand']] as const) {
      await works(checks({ ...target, ...elsewhere }));
      const text = JSON.stringify(bodies.filter(Boolean));
      expect(text).toContain(host);
      expect(text).not.toContain('evil');
    }
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
    await works(checks({ engine: 'duckdb', schema: 'main' }));
  });
  it('a data diff reads two tables of lakehouses the caller can open, at the checked address', async () => {
    await lakehouses();
    h.items['data-quality/dq'] = { state: {} };
    const diff = await import('@/lib/azure/dq-data-diff');
    const ran = vi.spyOn(diff, 'computeDataDiff').mockResolvedValue({ counts: { changed: 0, added: 0, removed: 0 } } as any);
    const c = (a: object, b: object): Call => ({ mod: () => import('@/app/api/items/data-quality/[id]/diff/route'), verb: 'POST', params: { id: 'dq' }, body: { a, b, keyColumns: ['k'] } });
    const at = (id: string) => ({ container: 'bronze', path: lakeFolder(id) });
    const hr = { container: 'bronze', path: 'hr/pay' };
    // Breaking input: check one of the two sides.
    for (const x of [c(hr, at('mine')), c(at('mine'), hr)]) await denied(x);
    // Breaking input: a container that is the start of a full address.
    await denied(c({ container: 'abfss:', path: `/bronze@lake.dfs.core.windows.net/${lakeFolder('mine')}` }, at('mine')), 400);
    expect(ran).not.toHaveBeenCalled();
    expect((await run(c({ ...at('mine'), path: lakeFolder('mine').replace('/Tables/', '//Tables/') }, at('shared')))).status).toBe(200);
    expect(ran.mock.calls[0][0]).toMatchObject({ a: { account: 'lake', ...at('mine') }, b: { account: 'lake', ...at('shared') } });
    ran.mockRestore();
  });
  it('the monitor of a table: read access, and its own folder', async () => {
    const get: Call = { mod: MON, verb: 'GET', query: 'table=c.s.t' };
    await denied(get);
    own('databricks-notebook/nb', 'dbx-table:c.s.t', 'dbx-schema:c.out');
    as('viewer');
    await works(get);
    as('user');
    const { monitorFolder } = await import('@/lib/azure/dq-monitor-folder');
    const make = (table: string) => monitor({ action: 'create-monitor', outputSchema: 'c.out', assetsDir: monitorFolder(table) });
    h.reply = () => ({ table_id: 't1', schema_id: 's1' });
    // The folder exists: accepted for this table, and refused for the folder of another one.
    expect((await run(make('c.s.t'))).status).toBe(200);
    const refused = await run(make('c.s.pay'));
    expect({ status: refused.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    // Without a folder the monitor uses the one of its own table.
    expect((await run(monitor({ action: 'create-monitor', outputSchema: 'c.out' }))).status).toBe(200);
    expect(JSON.stringify(bodies.filter(Boolean))).toContain(monitorFolder('c.s.t'));
  });
  it('the data quality item follows the same rule', async () => {
    h.items['data-quality/dq'] = { state: { backend: 'databricks', table: 'c.s.t' } };
    const c: Call = { mod: ITEM_RUN, verb: 'POST', params: { id: 'dq' }, body: { backend: 'databricks', catalog: 'c', schema: 's' } };
    const refused = await run(c);
    expect({ status: refused.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    own('databricks-notebook/nb', 'dbx-table:c.s.t');
    await works(c);
  });
});

describe('warehouse tables in the lake', () => {
  const PATH = { container: 'bronze' };
  const q = (tablePath: string) => new URLSearchParams({ ...PATH, tablePath }).toString();
  const wh = { params: { id: 'wh' } };
  const timeTravel = () => import('@/app/api/items/warehouse/[id]/time-travel/route');
  const snapshots = () => import('@/app/api/items/warehouse/[id]/snapshots/route');
  const clone = () => import('@/app/api/items/warehouse/[id]/clone/route');
  const READS: [string, (path: string) => Call][] = [
    ['time travel history', (p) => ({ ...wh, mod: timeTravel, verb: 'GET', query: q(p) })],
    ['snapshot list', (p) => ({ ...wh, mod: snapshots, verb: 'GET', query: q(p) })],
    ['time travel query', (p) => ({ ...wh, mod: timeTravel, verb: 'POST', body: { ...PATH, tablePath: p, mode: 'version', version: 1 } })],
  ];
  const WRITES: [string, (from: string, to: string) => Call][] = [
    ['snapshot', (tablePath, targetPath) => ({ ...wh, mod: snapshots, verb: 'POST', body: { ...PATH, tablePath, targetPath } })],
    ['clone', (from, to) => ({ ...wh, mod: clone, verb: 'POST', body: { ...PATH, mode: 'delta-shallow', sourceTablePath: from, targetTablePath: to } })],
  ];
  beforeEach(async () => {
    vi.stubEnv('LOOM_BRONZE_URL', 'https://lake.dfs.core.windows.net/bronze');
    h.items['warehouse/wh'] = { state: {} };
    h.reply = (_m, p) => (/sql\/warehouses$/.test(p) ? { warehouses: [{ id: 'w', name: 'loom-default', state: 'RUNNING' }] }
      : /sql\/statements/.test(p) ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } } : undefined);
    await lakehouses();
  });
  it.each(READS)('%s: a folder of a lakehouse the caller can open', async (_n, call) => {
    await denied(call('hr/payroll'));
    for (const id of ['mine', 'shared']) await works(call(lakeFolder(id)));
    as('other');
    await denied(call(lakeFolder('mine')));
  });
  it.each(WRITES)('%s: read the source, edit the target', async (_n, call) => {
    // Breaking inputs: check one of the two paths; read access to the target.
    await denied(call('hr/payroll', lakeFolder('mine')));
    await denied(call(lakeFolder('mine'), 'hr/payroll'));
    await denied(call(lakeFolder('mine'), lakeFolder('shared')));
    await works(call(lakeFolder('shared'), lakeFolder('mine')));
  });
  // The first one is `..` for a reader that drops the backtick.
  const BAD = ['.`.', 'a`b', 'a\nb', 'a\u0000b', 'a\u0085b'];
  it.each(READS)('%s: no backtick or control character in the path', async (_n, call) => {
    for (const bad of BAD) await denied(call(`${lakeFolder('mine')}/${bad}/${bad}/hr`), 400);
    await works(call(lakeFolder('mine')));
  });
  it.each(WRITES)('%s: no backtick or control character in either path', async (_n, call) => {
    for (const bad of BAD) {
      const path = `${lakeFolder('mine')}/${bad}/${bad}/hr`;
      await denied(call(path, lakeFolder('mine')), 400);
      await denied(call(lakeFolder('mine'), path), 400);
    }
    await works(call(lakeFolder('mine'), lakeFolder('mine')));
  });
  it('the statement and the history use the path that was checked', async () => {
    // Breaking input: build them from the request. The check reads `\\` and `//` as one separator.
    const typed = String.raw`lakehouses\ws//mine\Tables/t`;
    const uri = (p: string) => `delta.\`abfss://bronze@lake.dfs.core.windows.net/${p}\``;
    const statement = async (c: Call) => { await works(c); return bodies.filter((b) => b?.statement).map((b) => b.statement); };
    expect(await statement(READS[2][1](typed))).toEqual([`SELECT * FROM ${uri(lakeFolder('mine'))} VERSION AS OF 1 LIMIT 100`]);
    for (const [, call] of WRITES) {
      expect(await statement(call(typed, `${typed}2`))).toEqual([`CREATE TABLE ${uri(`${lakeFolder('mine')}2`)} SHALLOW CLONE ${uri(lakeFolder('mine'))}`]);
    }
    for (const [, call] of READS.slice(0, 2)) expect((await (await works(call(typed))).json()).table).toBe(lakeFolder('mine'));
    expect(historyPaths).toEqual([lakeFolder('mine'), lakeFolder('mine'), lakeFolder('mine')]);
  });
  it('the result cache setting of the shared pool needs the Scale role', async () => {
    const c: Call = { mod: () => import('@/app/api/items/warehouse/[id]/query-acceleration/route'), verb: 'POST', params: { id: 'wh' }, body: { kind: 'result-set-caching', enabled: true } };
    await denied({ ...c, item: 'warehouse/wh' });
    h.reply = () => ({ properties: { status: 'Online' } });
    as('user', true);
    await works(c);
  });
});

describe('the SQL warehouse a request does not name', () => {
  const wh = { params: { id: 'wh' } };
  const PATH = { container: 'bronze', tablePath: lakeFolder('mine') };
  const NEW_VIEW = { params: { catalog: 'main', schema: 's', name: 'mv', spec: { source: 'main.s.own', dimensions: [], measures: [{ name: 'n', aggregation: 'COUNT' }] } } };
  const SEC = { mod: () => import('@/app/api/items/[type]/[id]/security/route'), params: { type: 'databricks-sql-warehouse', id: 'sw' } };
  const FEATURES = { fullName: 'main.s.ft', primaryKeys: ['k'], timestampKey: 'ts', features: [{ name: 'f', dataType: 'DOUBLE' }] };
  const CALLS: [string, Call][] = [
    ['security read', { ...SEC, verb: 'GET', query: 'catalog=main' }],
    ['security change', { ...SEC, verb: 'POST', body: { action: 'drop-mask', params: { catalog: 'c', schema: 's', tableName: 't', columnName: 'x' } } }],
    ['time travel', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/time-travel/route'), verb: 'POST', body: { ...PATH, mode: 'version', version: 1 } }],
    ['snapshot', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/snapshots/route'), verb: 'POST', body: { ...PATH, targetPath: `${lakeFolder('mine')}2` } }],
    ['clone', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/clone/route'), verb: 'POST', body: { container: 'bronze', mode: 'delta-shallow', sourceTablePath: PATH.tablePath, targetTablePath: `${PATH.tablePath}2` } }],
    ['lakehouse preview', { mod: () => import('@/app/api/lakehouse/history/route'), verb: 'POST', body: { action: 'preview', lakehouseId: 'mine', container: 'bronze', tablePath: PATH.tablePath, version: 1 } }],
    ['data classification', { mod: () => import('@/app/api/databricks/unity-catalog/data-classification/route'), verb: 'GET' }],
    ['quality monitors', { mod: () => import('@/app/api/databricks/unity-catalog/quality-monitors/route'), verb: 'GET' }],
    ['tags read', { mod: () => import('@/app/api/databricks/unity-catalog/tags/route'), verb: 'GET', query: 'catalog=main' }],
    ['tags change', { mod: () => import('@/app/api/databricks/unity-catalog/tags/route'), verb: 'POST', item: 'databricks-notebook/nb', body: { catalog: 'main', schema: 's', name: 'own', tags: [{ key: 'a', value: 'b' }] } }],
    ['governed tags', { mod: () => import('@/app/api/databricks/unity-catalog/governed-tags/route'), verb: 'GET' }],
    ['access policies', { mod: () => import('@/app/api/databricks/unity-catalog/policies/route'), verb: 'GET', query: 'securable_type=TABLE&securable_name=main.s.own' }],
    ['feature table', { mod: () => import('@/app/api/items/feature-table/[id]/route'), verb: 'POST', params: { id: 'ft' }, body: FEATURES }],
    ['point-in-time join', { mod: () => import('@/app/api/items/feature-table/[id]/pit-join/route'), verb: 'POST', params: { id: 'ft' }, body: { spine: { fullName: 'main.s.spine', entityKeys: ['k'], timestampKey: 'ts' } } }],
    ['feature table delete', { mod: () => import('@/app/api/items/feature-table/[id]/route'), verb: 'DELETE', params: { id: 'ft' } }],
    ['metric view', { mod: () => import('@/app/api/databricks/unity-catalog/metric-views/route'), verb: 'POST', item: 'databricks-notebook/nb', body: { action: 'create', ...NEW_VIEW } }],
  ];
  const statements = () => bodies.filter((b) => b?.statement);
  const pick = (b: any) => ({ code: /shared with everyone/.test(b.error) ? 'no_usable_warehouse' : b.error });
  let listed: { id: string; name: string; state: string }[] = [];
  beforeEach(async () => {
    await lakehouses();
    h.items['warehouse/wh'] = { state: {} };
    h.items['feature-table/ft'] = { state: { featureTable: FEATURES } };
    h.items['databricks-sql-warehouse/sw'] = { state: {} };
    own('databricks-notebook/nb', 'dbx-table:c.s.t', 'dbx-table:main.s.own', 'dbx-schema:main.s');
    h.reply = (_m, p) => {
      if (/sql\/warehouses$/.test(p)) return { warehouses: listed };
      const id = /sql\/warehouses\/([\w-]+)$/.exec(p)?.[1];
      if (id) return { ...listed.find((w) => w.id === id), tags: { custom_tags: id === 'mine' ? [{ key: 'loom_item_id', value: 'sw' }] : [] } };
      if (/sql\/statements/.test(p)) return { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } };
      return /unity-catalog\/tables\//.test(p) ? missing() : undefined;
    };
  });
  it.each(CALLS)('%s: one the caller may use', async (_n, c) => {
    // Breaking input: the first running warehouse.
    listed = [{ id: 'theirs', name: 'x', state: 'RUNNING' }];
    const refused = await run(c);
    expect({ status: refused.status, ...pick(await refused.json()), statements: statements() }).toEqual({ status: 403, code: 'no_usable_warehouse', statements: [] });
    listed.push({ id: 'mine', name: 'y', state: 'STOPPED' });
    await works(c);
    expect(statements().map((b) => b.warehouse_id)).toEqual(statements().map(() => 'mine'));
    listed = [{ id: 'mine', name: 'y', state: 'RUNNING' }, { id: 'all', name: 'loom-default', state: 'RUNNING' }];
    await works(c);
    expect(statements().length).toBeGreaterThan(0);
    expect(new Set(statements().map((b) => b.warehouse_id))).toEqual(new Set(['all']));
  });

  it('lists about tables hold only those the caller may read', async () => {
    listed = [{ id: 'all', name: 'loom-default', state: 'RUNNING' }];
    const COLS = ['catalog_name', 'schema_name', 'table_name', 'tag_name'];
    const base = h.reply;
    h.reply = (m, p, b) => (/sql\/statements/.test(p)
      ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: COLS.map((name) => ({ name })) } }, result: { data_array: [['main', 's', 'own', 'mine'], ['main', 'hr', 'pay', 'theirs']] } }
      : base(m, p, b));
    // Breaking input: return the rows as Databricks lists them.
    for (const [i, name] of ['data classification', 'quality monitors', 'tags read'].entries()) {
      const c = CALLS.find(([n]) => n === name)![1];
      const text = await (await works(c)).text();
      expect({ i, mine: text.includes('mine'), theirs: text.includes('theirs'), note: /tenant admin sees all/.test(text), counted: /"rowCount":2/.test(text) }).toEqual({ i, mine: true, theirs: false, note: true, counted: false });
    }
    // Rows about other tables come first. Breaking input: the limit of the request on the read, which leaves an empty list.
    const many = (n: number) => [...Array.from({ length: n }, () => ['main', 'hr', 'pay', 'theirs']), ['main', 's', 'own', 'mine'], ['main', 's', 'own', 'second']];
    let rows = many(300);
    h.reply = (m, p, b) => {
      if (!/sql\/statements/.test(p)) return base(m, p, b);
      const most = Number(/LIMIT (\d+)/i.exec(b.statement)?.[1] ?? 1e9);
      return { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: COLS.map((name) => ({ name })) } }, result: { data_array: rows.slice(0, most) } };
    };
    for (const name of ['data classification', 'quality monitors']) {
      const c = { ...CALLS.find(([n]) => n === name)![1], query: 'limit=1' };
      rows = many(300);
      const all = await (await works(c)).json();
      expect({ name, rows: all.rows.length, count: all.rowCount, complete: !/not complete/.test(all.note) }).toEqual({ name, rows: 1, count: 1, complete: true });
      // More rows than Loom reads at once. Breaking input: an empty list that looks complete.
      rows = many(1500);
      const part = await (await works(c)).json();
      expect({ name, rows: part.rows.length, says: /not complete.*first 1000 rows/.test(part.note) }).toEqual({ name, rows: 0, says: true });
    }
    h.reply = base;
    const uc = (route: 'tags' | 'quality-monitors', query: string): Call => ({ mod: () => (route === 'tags' ? import('@/app/api/databricks/unity-catalog/tags/route') : import('@/app/api/databricks/unity-catalog/quality-monitors/route')), verb: 'GET', query });
    for (const at of [(t: string) => uc('tags', `catalog=main&schema=${t.split('.')[0]}&table=${t.split('.')[1]}`), (t: string) => uc('quality-monitors', `info=monitor&table=main.${t}`)]) {
      sent = [];
      expect((await run(at('hr.pay'))).status).toBe(403);
      await works(at('s.own'));
    }
  });

  it('lakehouse settings are saved, and say so when no warehouse is open to the caller', async () => {
    const c: Call = {
      mod: () => import('@/app/api/lakehouse/settings/route'), verb: 'PUT',
      body: { lakehouseId: 'mine', liquidClustering: { tableName: 't', columns: ['a'] }, icebergExpose: { enabled: true, tableName: 't' } },
    };
    listed = [{ id: 'theirs', name: 'x', state: 'RUNNING' }];
    const no = await (await works(c, 'lookup')).json();
    expect({ said: [no.clusteringError, no.icebergError].map((m) => /shared with everyone/.test(m)), statements: statements() }).toEqual({ said: [true, true], statements: [] });
    listed.push({ id: 'all', name: 'loom-default', state: 'STOPPED' });
    expect(await (await works(c)).json()).toMatchObject({ clusteringApplied: true, icebergApplied: true });
    expect(statements().map((b) => b.warehouse_id)).toEqual(['all', 'all']);
  });

  it('table shortcuts use one the caller may use; a refused test says nothing about the shortcut', async () => {
    const session = { claims: { oid: 'user', tid: 't' }, exp: 9e9 } as any;
    const engines = await import('@/lib/azure/shortcut-engines');
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', '');
    const create = (external?: object) => engines.createTablesShortcut({ session, lakehouseId: 'lh', name: 's', abfssUri: 'abfss://bronze@lake.dfs.core.windows.net/x', format: 'delta', external } as any);
    const share = { objectUri: 'x', deltaSharing: { profile: {}, share: 'a', schema: 'b', table: 'c' } };
    const object = 'loom.sc_abc12345.t';
    listed = [{ id: 'theirs', name: 'x', state: 'RUNNING' }];
    sent = [];
    for (const external of [undefined, share]) expect(await create(external)).toMatchObject({ gated: true, code: 'no_usable_warehouse' });
    await expect(engines.dropShortcutObject({ session, engine: 'databricks', engineObject: object })).rejects.toMatchObject({ code: 'no_usable_warehouse' });
    await expect(engines.testEngineObject('databricks', object, session)).rejects.toMatchObject({ code: 'no_usable_warehouse' });
    // Breaking input: write the credential file of a share before the warehouse is known.
    expect(changes()).toEqual([]);
    listed.push({ id: 'mine', name: 'y', state: 'STOPPED' });
    bodies = [];
    for (const external of [undefined, share]) expect(await create(external)).toMatchObject({ engine: 'databricks' });
    await engines.dropShortcutObject({ session, engine: 'databricks', engineObject: object });
    await engines.testEngineObject('databricks', object, session);
    expect(statements().length).toBeGreaterThan(3);
    expect(new Set(statements().map((b) => b.warehouse_id))).toEqual(new Set(['mine']));
  });
});

describe('subscribed shares and metric views', () => {
  const Q = (body: object): Call => ({ mod: () => import('@/app/api/marketplace/sharing/query/route'), verb: 'POST', body: { schema: 's', table: 't', ...body } });
  beforeEach(() => {
    h.reply = (_m, p) => {
      if (p.endsWith('/unity-catalog/catalogs')) return { catalogs: [{ name: 'shared', provider_name: 'p' }, { name: 'main' }] };
      if (/sql\/warehouses$/.test(p)) return { warehouses: [{ id: 'w', name: 'loom-default', state: 'RUNNING' }] };
      if (/sql\/statements/.test(p)) return { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } };
      return undefined;
    };
  });
  const statements = () => bodies.filter((b) => b?.statement).map((b) => b.statement);
  it('a share is read by name; own SQL and other catalogs need a tenant admin', async () => {
    await denied(Q({ catalog: 'shared', sql: 'SELECT * FROM main.hr.pay' }));
    await run(Q({ catalog: 'main' }));
    expect(statements()).toEqual([]);
    expect((await run(Q({ catalog: 'main' }))).status).toBe(403);
    await works(Q({ catalog: 'shared', table: 't`; DROP' }));
    expect(statements()).toEqual(['SELECT * FROM `shared`.`s`.`t``; DROP` LIMIT 100']);
    as('admin');
    expect((await run(Q({ catalog: 'main', sql: 'SELECT 1' }))).status).toBe(200);
    expect(statements()).toEqual(['SELECT 1']);
  });
  it('a share is looked up in the workspace that runs the SQL', async () => {
    // Breaking input: look it up in the first workspace, where the same name is a share.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAMES', 'adb-9.9.azuredatabricks.net,adb-1.1.azuredatabricks.net');
    const hosts: string[] = [];
    fetchMock.mockImplementationOnce(async (url: unknown) => {
      hosts.push(new URL(String((url as Request)?.url ?? url)).host);
      return Response.json({ catalogs: [{ name: 'shared' }] });
    });
    expect((await run(Q({ catalog: 'shared' }))).status).toBe(403);
    expect({ hosts, statements: statements() }).toEqual({ hosts: ['adb-1.1.azuredatabricks.net'], statements: [] });
  });
  it('a metric view runs on the shared pool for the Scale role', async () => {
    const c: Call = { mod: () => import('@/app/api/semantic-model/metric-view/route'), verb: 'POST', body: { action: 'run', spec: { source: 's.p.o', dimensions: [{ name: 'd', expr: 'd' }], measures: [{ name: 'm', aggregation: 'SUM', expr: 'x' }] } } };
    h.items['semantic-model/sm'] = { state: {} };
    await denied(c);
    // Breaking input: accept edit access to a semantic model, whose metric can name any table.
    await denied({ ...c, item: 'semantic-model/sm' });
    as('user', true);
    await works(c);
    as('admin');
    await works(c);
    as('other');
    expect((await run({ ...c, body: { ...(c.body as object), action: 'compile' } })).status).toBe(200);
  });
});

describe('streaming SQL', () => {
  const query: Call = { mod: () => import('@/app/api/streaming-sql/query/route'), verb: 'POST', body: { sql: 'SELECT 1', itemId: 'st' } };
  const mv = (body: object): Call => ({ mod: () => import('@/app/api/streaming-sql/mv/route'), verb: 'POST', body: { itemId: 'st', ...body } });
  const VIEW = 'CREATE MATERIALIZED VIEW v AS SELECT 1';
  const sink = (container: string, path: string) => mv({ kind: 'lake-sink', spec: { name: 'k', from: 'v', container, path, account: 'lake' } });
  beforeEach(() => { h.items['streaming-sql/st'] = { state: {} }; });
  it('a query needs access to the item, a view needs edit access', async () => {
    as('other');
    await denied(query);
    await denied(mv({ sql: VIEW }));
    as('viewer');
    await works(query);
    await denied(mv({ sql: VIEW }));
    as('user');
    await works(mv({ sql: VIEW }));
    await denied(mv({ sql: VIEW, itemId: undefined }));
  });
  it('free text is one statement about a materialized view', async () => {
    // Breaking inputs: a second statement; a source or sink as text.
    for (const sql of [`${VIEW}; CREATE SINK s FROM v`, 'CREATE SINK s FROM v WITH ()', 'CREATE SOURCE s WITH ()']) await denied(mv({ sql }));
    // The message names only what the engine accepts here.
    const { reason } = await denied(mv({ sql: 'ALTER MATERIALIZED VIEW v RENAME TO w' }));
    expect(reason).toMatch(/one CREATE or DROP MATERIALIZED VIEW/);
    expect(reason).not.toMatch(/ALTER/);
    // The SQL that the editor starts with has comments first.
    await works(mv({ sql: `-- a view\n-- of one row\n${VIEW};` }));
    await works(mv({ sql: 'DROP MATERIALIZED VIEW v' }));
    as('admin');
    await works(mv({ sql: 'CREATE SINK s FROM v WITH ()' }));
  });
  const JOIN = (left: string, right: string) => mv({ kind: 'mv-join', spec: { name: 'j', left, right, leftKey: 'k', rightKey: 'k' } });
  it('a view, source or sink belongs to the item that created it', async () => {
    h.items['streaming-sql/st2'] = { canWrite: false, state: {} };
    await works(mv({ sql: VIEW }));
    await works(mv({ kind: 'eventhub-source', spec: { name: 'src', namespace: 'eha', eventHub: 'orders', columns: [{ name: 'id', type: 'VARCHAR' }] } }));
    expect(records('streaming-sql/st')).toEqual(['stream:v', 'stream:src']);
    // Reading: access to an item that created it.
    const read = (sql: string) => ({ ...query, body: { sql, itemId: 'st' } });
    as('viewer');
    await works(read('SELECT * FROM v JOIN src ON v.a = src.a'));
    as('guest');
    h.grants['streaming-sql/st2'] = 'write';
    const other = (sql: string) => ({ ...read(sql), body: { sql, itemId: 'st2' } });
    await works(other('SELECT 1'));
    // Breaking inputs: check the first name only; accept the item that is open.
    for (const sql of ['SELECT * FROM v', 'SELECT (SELECT max(a) FROM src)', 'WITH x AS (SELECT * FROM v) SELECT * FROM x']) await denied(other(sql));
    for (const c of [mv({ sql: 'CREATE MATERIALIZED VIEW w AS SELECT * FROM v', itemId: 'st2' }), mv({ sql: 'DROP MATERIALIZED VIEW v', itemId: 'st2' })]) await denied(c);
    const join = JOIN('v', 'src');
    await denied({ ...join, body: { ...(join.body as object), itemId: 'st2' } });
    as('user');
    await works(join);
    // Nobody recorded it.
    await denied(read('SELECT * FROM old'));
    await denied(mv({ sql: 'DROP MATERIALIZED VIEW old' }));
    await denied(JOIN('v', 'old'));
    // Read access to the creating item is not enough to drop.
    h.items['streaming-sql/st2'] = { canWrite: false, state: { sharedObjectsCreated: ['stream:shown'] } };
    await works(read('SELECT * FROM shown'));
    await denied(mv({ sql: 'DROP MATERIALIZED VIEW shown' }));
    await works(mv({ sql: 'DROP MATERIALIZED VIEW v' }));
    expect(records('streaming-sql/st')).toEqual(['stream:src', 'stream:j']);
    as('admin');
    await works(read('SELECT * FROM old'));
  });
  it('a new object cannot take a name that is in use', async () => {
    // Breaking input: create it and move the record to this item.
    pgRows = (sql) => (/WHERE name = 'v'/.test(sql) ? [{ name: 'v' }] : []);
    const taken = await run(mv({ sql: VIEW }));
    expect({ status: taken.status, code: (await taken.json()).code, ddl: pgSql.filter((q) => /^CREATE/.test(q)), records: records('streaming-sql/st') })
      .toEqual({ status: 409, code: 'name_in_use', ddl: [], records: [] });
  });
  it('a statement Loom cannot follow needs a tenant admin', async () => {
    const sql = 'SELECT * FROM rw_catalog.rw_sources';
    expect((await denied({ ...query, body: { sql, itemId: 'st' } })).reason).toMatch(/another schema/);
    as('admin');
    await works({ ...query, body: { sql, itemId: 'st' } });
  });
  it('names of the engine and unknown functions need a tenant admin', async () => {
    // A record of the name does not help: the engine reads its own catalog.
    own('streaming-sql/st', 'stream:rw_sources');
    for (const sql of ['SELECT * FROM rw_sources', "SELECT postgres_query('h')"]) await denied({ ...query, body: { sql, itemId: 'st' } });
    as('admin');
    await works({ ...query, body: { sql: 'SELECT * FROM rw_sources', itemId: 'st' } });
  });
  it('time buckets and the elements of a JSON array', async () => {
    own('streaming-sql/st', 'stream:own');
    await works({ ...query, body: { sql: "SELECT date_bin('5 minutes', o.at, TIMESTAMP '2026-01-01') FROM own o, jsonb_array_elements(o.doc) AS e", itemId: 'st' } });
  });
  it('a view that another request is changing is not dropped, and keeps its record', async () => {
    // Breaking input: drop and forget without the claim. A new view of the same name would lose its owner.
    own('streaming-sql/st', 'stream:v');
    const { withObjectClaim } = await import('@/lib/azure/object-claims');
    const busy = (await withObjectClaim('stream:v', () => run(mv({ sql: 'DROP MATERIALIZED VIEW v' }))) as { value: Response }).value;
    expect({ status: busy.status, code: (await busy.json()).code, sent, records: records('streaming-sql/st') }).toEqual({ status: 409, code: 'object_busy', sent: [], records: ['stream:v'] });
    await works(mv({ sql: 'DROP MATERIALIZED VIEW v' }));
  });
  it('the status shows the definition of the views the caller can read', async () => {
    const status: Call = { mod: () => import('@/app/api/streaming-sql/status/route'), verb: 'GET' };
    pgRows = (sql) => (/rw_materialized_views/.test(sql) ? ['v', 'old'].map((name) => ({ name, schema_name: 'public', definition: `D-${name}` })) : [{ v: '1', n: 1 }]);
    own('streaming-sql/st', 'stream:v');
    for (const [oid, shown] of [['viewer', ['D-v', undefined]], ['other', [undefined, undefined]], ['admin', ['D-v', 'D-old']]] as const) {
      as(oid);
      const views = (await (await works(status)).json()).materializedViews as any[];
      expect(views.map((v) => [v.name, v.definition])).toEqual([['v', shown[0]], ['old', shown[1]]]);
    }
  });
  it('a sink writes to a lakehouse the caller can edit', async () => {
    await lakehouses();
    // Breaking input: check the folder and not the view it copies.
    await denied(sink('bronze', lakeFolder('mine')));
    own('streaming-sql/st', 'stream:v');
    await denied(sink('bronze', 'hr/payroll'));
    await denied(sink('bronze', lakeFolder('shared')));
    // Checked as one separator, so it would be another folder than the one written to.
    expect((await run(sink('bronze', 'lakehouses//ws/mine/Tables/t'))).status).toBe(400);
    expect(sent).toEqual([]);
    await works(sink('bronze', lakeFolder('mine')));
    as('admin');
    await works(sink('bronze', 'hr/payroll'));
  });
});

describe('alerts, monitoring and column security use the caller\'s warehouse and tables', () => {
  const at = (route: 'alerts' | 'monitoring' | 'security', c: Partial<Call>): Call => ({
    verb: 'POST', params: { type: 'databricks-sql-warehouse', id: 'sw' }, ...c,
    mod: () => (route === 'alerts' ? import('@/app/api/items/[type]/[id]/alerts/route')
      : route === 'monitoring' ? import('@/app/api/items/[type]/[id]/monitoring/route') : import('@/app/api/items/[type]/[id]/security/route')),
  });
  const alert = (warehouseId: string) => at('alerts', { body: { name: 'a', sql: 'SELECT 1', column: 'c', threshold: 1, warehouseId } });
  const calls = (w: string): [string, Call][] => [
    ['alert', alert(w)],
    ['monitoring', at('monitoring', { verb: 'GET', query: `warehouseId=${w}` })],
    ['security read', at('security', { verb: 'GET', query: `catalog=main&warehouseId=${w}` })],
    ['security change', at('security', { body: { action: 'drop-mask', warehouseId: w, params: { catalog: 'c', schema: 's', tableName: 't', columnName: 'x' } } })],
  ];
  beforeEach(() => {
    h.items['databricks-sql-warehouse/sw'] = { state: {} };
    own('report/r1', 'dbx-table:c.s.t');
    h.reply = (m, p) => {
      const id = /sql\/warehouses\/([\w-]+)$/.exec(p)?.[1];
      if (id) return { id, name: `wh-${id}`, state: 'RUNNING', tags: { custom_tags: id === 'mine' ? [{ key: 'loom_item_id', value: 'sw' }] : [] } };
      return /sql\/statements/.test(p) ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } } : undefined;
    };
  });
  it.each(calls('x').map(([n], i) => [n, i] as const))('%s: the warehouse', async (_n, i) => {
    // Breaking input: use the warehouse id of the request. Only the lookup of its link is sent.
    const refused = await run(calls('theirs')[i][1]);
    expect({ status: refused.status, sent: [...new Set(sent)] }).toEqual({ status: 404, sent: ['GET /api/2.0/sql/warehouses/theirs'] });
    const r = await works(calls('mine')[i][1]);
    expect(r.status).toBe(200);
    expect(sent.length).toBeGreaterThan(1);
  });
  it('a mask or filter needs the table, and the schema its function goes to', async () => {
    const change = (body: object) => at('security', { body: { warehouseId: 'mine', ...body } });
    const mask = (params: object) => change({ wizard: 'column-mask', params: { catalog: 'c', schema: 's', tableName: 't', columnName: 'x', columnType: 'STRING', maskMode: 'null', allowedGroup: 'g', ...params } });
    const refused: Call[] = [
      mask({ tableName: 'pay' }), mask({ maskSchema: 'hr' }),
      change({ action: 'drop-filter', params: { catalog: 'c', schema: 's', tableName: 'pay' } }),
      change({ action: 'verify', verify: { catalog: 'c', schema: 's', tableName: 'pay' } }),
    ];
    for (const c of refused) {
      const r = await run(c);
      expect({ status: r.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    }
    await works(mask({}));
    expect(changes()).toHaveLength(2);
    await works(change({ action: 'verify', verify: { catalog: 'c', schema: 's', tableName: 't' } }));
  });
  it('two tables in one schema never share a mask or filter function', async () => {
    own('report/r1', 'dbx-schema:c.s');
    const made = async (wizard: string, params: object) => {
      await works(at('security', { body: { wizard, warehouseId: 'mine', params: { catalog: 'c', schema: 's', columnName: 'ssn', columnType: 'STRING', maskMode: 'null', allowedGroup: 'g', filterColumn: 'o', adminGroup: 'g', ...params } } }));
      const [create, alter] = bodies.filter((b) => b?.statement).map((b) => b.statement as string);
      const name = /FUNCTION (\S+)\(/.exec(create)![1];
      expect(alter).toContain(name);
      return name;
    };
    // Breaking inputs: a name without the table; one with only its readable form; a hash of the joined names.
    const masks = [{ tableName: 'staff' }, { tableName: 'pay' }, { tableName: 'pay-roll' }, { tableName: 'pay_roll' }, { tableName: 'pay', columnName: 'ssn_' }];
    const names: string[] = [];
    for (const p of masks) names.push(await made('column-mask', p));
    for (const p of masks.slice(0, 4)) names.push(await made('row-filter', p));
    expect(new Set(names).size).toBe(9);
    // The same table keeps its function, however it is typed.
    expect(await made('column-mask', { catalog: 'c', schema: 'S', maskSchema: 's', tableName: 'STAFF', columnName: 'SSN' })).toBe(names[0].replace('mask_ssn', 'mask_SSN'));
  });
  it('a mask or filter made under an earlier name is removed from its table, and no function is dropped', async () => {
    const drop = (action: string, tableName = 't') => at('security', { body: { action, warehouseId: 'mine', params: { catalog: 'c', schema: 's', tableName, columnName: 'x' } } });
    for (const [action, end] of [['drop-mask', 'ALTER COLUMN `x` DROP MASK;'], ['drop-filter', 'DROP ROW FILTER;']]) {
      const refused = await run(drop(action, 'pay'));
      expect({ status: refused.status, changes: changes() }).toEqual({ status: 403, changes: [] });
      await works(drop(action));
      expect(bodies.filter((b) => b?.statement).map((b) => b.statement)).toEqual([`ALTER TABLE \`c\`.\`s\`.\`t\`\n${end}`]);
    }
  });
  it('a grant on the item is enough', async () => {
    // Breaking input: count only a role in the workspace.
    const list = [...calls('mine'), ['alerts', at('alerts', { verb: 'GET' })] as const];
    as('guest');
    for (const [, c] of list) expect((await run(c)).status).toBe(404);
    h.grants['databricks-sql-warehouse/sw'] = 'read';
    for (const [name, c] of list) expect({ name, status: (await run(c)).status }).toEqual({ name, status: ['monitoring', 'alerts'].includes(name) ? 200 : 404 });
    h.grants['databricks-sql-warehouse/sw'] = 'write';
    for (const [name, c] of list) expect({ name, status: (await run(c)).status }).toEqual({ name, status: name === 'security change' ? 403 : 200 });
    // The table of the change belongs to another item.
    h.grants['report/r1'] = 'write';
    await works(list[3][1]);
  });
  it('query text on a shared warehouse is shown with the Scale role', async () => {
    const other = h.reply!;
    h.reply = (m, p, b) => {
      if (/warehouses\/shared$/.test(p)) return { id: 'shared', name: 'loom-default', state: 'RUNNING' };
      return /history\/queries$/.test(p) ? { res: [{ query_id: 'q1', query_text: 'SELECT pay', user_name: 'ann' }] } : other(m, p, b);
    };
    const rows = async (id: string) => {
      const b = await (await works(at('monitoring', { verb: 'GET', query: `warehouseId=${id}` }))).json();
      return { hidden: !!b.queryTextHidden, text: b.queries[0].text, user: b.queries[0].user };
    };
    const shown = { hidden: false, text: 'SELECT pay', user: 'ann' };
    expect(await rows('mine')).toEqual(shown);
    expect((await rows('shared')).hidden).toBe(true);
    expect(JSON.stringify(await rows('shared'))).not.toMatch(/pay|ann/);
    as('user', true);
    expect(await rows('shared')).toEqual(shown);
  });
  it('the security lists show tables the caller can read', async () => {
    const names = ['t', 'pay'].map((t) => ['s', t]);
    const other = h.reply!;
    h.reply = (m, p, b) => (/sql\/statements/.test(p)
      ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'schema_name' }, { name: 'table_name' }] } }, result: { data_array: names } }
      : other(m, p, b));
    const get = (extra = '') => at('security', { verb: 'GET', query: `catalog=c&schema=s&warehouseId=mine${extra}` });
    const lists = async () => { const b = await (await works(get())).json(); return [b.columnMasks, b.rowFilters, b.tables].map((l) => l.map((r: any) => r.table_name)); };
    expect(await lists()).toEqual([['t'], ['t'], ['t']]);
    expect((await run(get('&table=pay'))).status).toBe(403);
    expect(changes()).toEqual([]);
    await works(get('&table=t'));
    as('admin');
    expect(await lists()).toEqual([['t', 'pay'], ['t', 'pay'], ['t', 'pay']]);
  });
  it('the schemas of a catalog show when the caller can read something in it', async () => {
    const statements = h.reply!;
    h.reply = (m, p, b) => (/sql\/statements/.test(p)
      ? { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [{ name: 'schema_name' }] } }, result: { data_array: /schemata/.test(b?.statement ?? '') ? [['s'], ['hr']] : [] } }
      : statements(m, p, b));
    const schemas = async (catalog: string) => (await (await works(at('security', { verb: 'GET', query: `catalog=${catalog}&warehouseId=mine` }))).json()).schemas.length;
    own('databricks-notebook/nb', 'dbx-schema:c.s');
    // Breaking input: the names of a catalog in which nothing is the caller's.
    expect([await schemas('c'), await schemas('other')]).toEqual([2, 0]);
    as('admin');
    expect(await schemas('other')).toBe(2);
  });
  it('in Azure Government: an action group of the deployment, and the query text of own rules', async () => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    const group = (rg: string) => at('alerts', { body: { name: 'fresh', sql: 'T | count', threshold: 1, actionGroupId: `/subscriptions/${process.env.LOOM_SUBSCRIPTION_ID}/resourceGroups/${rg}/providers/Microsoft.Insights/actionGroups/g` } });
    await denied(group('rg-other'), 400);
    own('databricks-sql-warehouse/sw', 'alert:fresh');
    await denied({ ...group('rg-other'), verb: 'PATCH', query: 'alertId=fresh' }, 400);
    own('databricks-sql-warehouse/sw');
    h.reply = (m, p) => (m === 'GET' && /scheduledQueryRules\/fresh$/i.test(p) ? missing() : undefined);
    as('user', true);
    expect((await works(group('rg-dlz'))).status).toBe(200);
    as('user');

    const rule = (name: string) => ({ name, id: `/x/${name}`, properties: { enabled: true, severity: 3, evaluationFrequency: 'PT5M', windowSize: 'PT5M', criteria: { allOf: [{ query: `Q-${name}`, operator: 'GreaterThan', threshold: 1 }] } } });
    h.reply = () => ({ value: [rule('late'), rule('mine')] });
    own('databricks-sql-warehouse/sw', 'alert:mine');
    const queries = async () => ((await (await works(at('alerts', { verb: 'GET' }))).json()).alerts as any[]).map((a) => a.query);
    expect(await queries()).toEqual([undefined, 'Q-mine']);
    as('user', true);
    expect(await queries()).toEqual(['Q-late', 'Q-mine']);
  });
  it('every list of alert rules shows the query text only to readers of the item, and the Scale role', async () => {
    const rule = (name: string) => ({ name, id: `/x/${name}`, properties: { enabled: true, criteria: { allOf: [{ query: `Q-${name}`, operator: 'GreaterThan', threshold: 1 }] } } });
    h.reply = () => ({ value: [rule('late'), rule('Mine')] });
    own('databricks-sql-warehouse/sw', 'alert:mine');
    const PAGE = () => import('@/app/api/monitor/alerts/route');
    const { buildActivatorTools } = await import('@/lib/copilot/activator-tools');
    const tool = buildActivatorTools().find((t) => t.name === 'activator_list_rules')!;
    const { getSession } = await import('@/lib/auth/session');
    const page = async (query: string) => (await (await run({ mod: PAGE, verb: 'GET', query })).json()).rules;
    const LISTS: [string, () => Promise<any[]>][] = [
      ['Monitor page', () => page('kind=scheduled&refresh=1')],
      // The shared cache now holds the rules that the caller before this one read.
      ['Monitor page, cached', () => page('kind=scheduled')],
      ['Monitor action', async () => (await (await run({ mod: PAGE, verb: 'POST', body: { _action: 'list-scheduled' } })).json()).rules],
      ['Copilot tool', async () => await tool.handler({}, { session: getSession(), userOid: h.oid } as any) as any[]],
    ];
    const SHOWN: [string, boolean, (string | undefined)[]][] = [
      ['admin', true, ['Q-late', 'Q-Mine']], ['other', true, ['Q-late', 'Q-Mine']], ['other', false, [undefined, undefined]], ['viewer', false, [undefined, 'Q-Mine']],
    ];
    for (const [name, list] of LISTS) {
      for (const [oid, dlz, shown] of SHOWN) {
        as(oid, dlz);
        const rules = await list();
        expect({ name, oid, dlz, names: rules.map((r) => r.name), shown: rules.map((r) => r.query) }).toEqual({ name, oid, dlz, names: ['late', 'Mine'], shown });
      }
    }
    // Breaking input: take the session of the tool context, which has no group claims. The request has them.
    as('other');
    expect((await tool.handler({}, { userOid: 'admin', session: getSession(), asker: { tid: 't', groups: [], authVia: null } } as any) as any[]).map((r) => r.query)).toEqual([undefined, 'Q-Mine']);
    // Without the claims of that user, or without a user, nothing is shown.
    expect((await tool.handler({}, { userOid: 'admin', session: getSession() } as any) as any[]).map((r) => r.query)).toEqual([undefined, undefined]);
    expect((await tool.handler({}, {} as any) as any[]).map((r) => r.query)).toEqual([undefined, undefined]);
  });
  it('an alert with the tag of an activator shows its query to readers of that item', async () => {
    const rule = (name: string, id: string) => ({ name, id: `/x/${name}`, tags: { 'loom-item-id': id, 'loom-item-type': 'activator' }, properties: { enabled: true, criteria: { allOf: [{ query: `Q-${name}`, operator: 'GreaterThan', threshold: 1 }] } } });
    h.reply = () => ({ value: [rule('a', 'act'), rule('b', 'gone'), rule('c', 'r1')] });
    h.items['activator/act'] = { state: {} };
    const list = async () => ((await (await run({ mod: () => import('@/app/api/monitor/alerts/route'), verb: 'GET', query: 'kind=scheduled&refresh=1' })).json()).rules as any[]).map((r) => r.query);
    // Breaking input: accept the tag of an item of any type, such as the report r1.
    as('viewer');
    expect(await list()).toEqual(['Q-a', undefined, undefined]);
    as('other');
    expect(await list()).toEqual([undefined, undefined, undefined]);
  });
});

describe('files loaded into a warehouse', () => {
  const COPY = () => import('@/app/api/items/warehouse/[id]/copy-into/route');
  const load = (sourcePath: string, container = 'bronze'): Call => ({ mod: COPY, verb: 'POST', params: { id: 'wh' }, body: { targetSchema: 'dbo', targetTable: 't', container, sourcePath } });
  const list = async (prefix: string) => {
    const r = await run({ mod: COPY, verb: 'GET', params: { id: 'wh' }, query: `container=bronze&prefix=${encodeURIComponent(prefix)}` });
    return { status: r.status, names: (await r.json()).entries?.map((x: any) => x.name) };
  };
  beforeEach(async () => {
    await lakehouses();
    h.items['warehouse/wh'] = { state: {} };
    h.reply = () => ({ properties: { status: 'Online' } });
  });

  it('come from a lakehouse the caller can open', async () => {
    await denied(load(lakeFolder('mine')));
    as('user', true); // the pool is shared, so a load needs the Scale role as well
    // Breaking inputs: a lakehouse the caller cannot open, no lakehouse at all, the whole container, a sibling name.
    for (const path of [lakeFolder('theirs'), 'landing/x.csv', '', 'lakehouses/ws/mine2/x.csv', 'lakehouses/ws']) await denied(load(path));
    await denied(load(lakeFolder('mine'), 'silver'));
    for (const id of ['mine', 'shared']) {
      const r = await works(load(` /${lakeFolder(id)}/ `));
      expect((await r.json()).source).toBe(`https://lake.blob.core.windows.net/bronze/${lakeFolder(id)}`);
      expect(sent).toContain('POST tds');
    }
    as('admin', true);
    await works(load('landing/x.csv'));
  });

  it('are picked from the folders that lead to such a lakehouse', async () => {
    const adls = await import('@/lib/azure/adls-client');
    const listed = vi.spyOn(adls, 'listPaths').mockImplementation(async (_c, p) => [{ name: `${p}/f.csv`, isDirectory: false, size: 1 }] as any);
    h.items['lakehouse/theirs'] = { state: { adlsContainer: 'bronze', lakehouseRoot: 'other/theirs', storageAccount: 'lake' } };
    const access = await import('@/lib/auth/item-access');
    const real = access.resolveItemAccessByOid;
    vi.spyOn(access, 'resolveItemAccessByOid').mockImplementation(async (s, id, type) => (id === 'theirs' ? null : real(s, id, type)));
    expect(await list('')).toEqual({ status: 200, names: ['lakehouses'] });
    expect(await list('lakehouses/ws')).toEqual({ status: 200, names: ['lakehouses/ws/mine', 'lakehouses/ws/shared'] });
    expect((await list('other')).status).toBe(403);
    expect((await list('lakehouses/ws/mine2')).status).toBe(403);
    // Breaking input: the names of files outside every such lakehouse.
    expect(listed).not.toHaveBeenCalled();
    expect(await list('lakehouses/ws/mine/Files')).toEqual({ status: 200, names: ['lakehouses/ws/mine/Files/f.csv'] });
    as('admin');
    expect((await list('')).status).toBe(200);
    expect(listed).toHaveBeenCalledTimes(2);
  });
});

describe('feature tables', () => {
  const FT = 'feature-table/ft';
  const spec = (fullName: string, over: object = {}) => ({ fullName, primaryKeys: ['k'], timestampKey: 'ts', features: [{ name: 'f', dataType: 'DOUBLE' }], ...over });
  const saved = (s: object) => { h.items[FT] = { state: { ...h.items[FT]?.state, featureTable: s } }; };
  const item = () => import('@/app/api/items/feature-table/[id]/route');
  const p = { params: { id: 'ft' } };
  const create = (s: object): Call => ({ ...p, mod: item, verb: 'POST', body: s });
  const drop: Call = { ...p, mod: item, verb: 'DELETE' };
  const publish: Call = { ...p, mod: () => import('@/app/api/items/feature-table/[id]/online/route'), verb: 'POST' };
  const join = (spine: string): Call => ({ ...p, mod: () => import('@/app/api/items/feature-table/[id]/pit-join/route'), verb: 'POST', body: { spine: { fullName: spine, entityKeys: ['k'], timestampKey: 'ts' } } });
  const serve: Call = { ...p, mod: () => import('@/app/api/items/feature-table/[id]/serve/route'), verb: 'POST', body: { endpoint: 'ep', entityKeys: { k: '1' }, payload: '{}' } };
  const lookup: Call = { params: { id: 'm' }, mod: () => import('@/app/api/items/model-serving-endpoint/[id]/invoke/route'), verb: 'POST', body: { endpoint: 'ep', payload: '{"a":1}', featureLookup: { featureTableItemId: 'ft', entityKeys: { k: '1' } } } };
  /** What ran on the offline or the online engine. */
  const ran = () => [...bodies.filter((b) => b?.statement).map((b) => String(b.statement)), ...pgSql];
  const refused = async (c: Call, status = 403) => {
    const r = await run(c);
    const b = await r.json();
    expect({ status: r.status, ran: ran() }).toEqual({ status, ran: [] });
    return String(b.error);
  };
  beforeEach(() => {
    own('databricks-notebook/theirs', 'dbx-schema:hr.pay');
    h.items['databricks-notebook/theirs'].canWrite = false;
    own('databricks-notebook/nb', 'dbx-schema:c.s');
    h.items[FT] = { state: {} };
    h.items['model-serving-endpoint/m'] = { state: { sharedObjectsCreated: ['dbx-endpoint:ep'] } };
    h.reply = databricks;
    vi.stubEnv('LOOM_MODEL_SERVING_BACKEND', 'databricks');
    pgRows = () => [{ k: '1', f: 2 }];
  });

  it('on Databricks: tables of items the caller can open, and edit for a change', async () => {
    // The specification is saved through the general item route, so it names any table. Breaking input: check only the create.
    saved(spec('c.other.x'));
    for (const c of [publish, drop, join('c.s.spine'), serve, lookup]) expect(await refused(c)).toMatch(/c\.other\.x/);
    saved(spec('c.s.ft'));
    expect(await refused(join('c.other.spine'))).toMatch(/c\.other\.spine/);
    for (const c of [join('c.s.spine'), publish, serve, lookup]) await works(c);
    // Read access reads, and does not change.
    saved(spec('hr.pay.x'));
    await works(join('hr.pay.spine'));
    await works(serve);
    for (const c of [publish, drop]) await refused(c);
    // A shorter name depends on the default schema of the warehouse.
    for (const name of ['x', 's.x']) { saved(spec(name)); expect(await refused(publish, 400)).toMatch(/full name/); }
  });

  it('a create and a drop ask for the claim on the table again right before the statement', async () => {
    saved(spec('c.s.ft'));
    for (const c of [create(spec('c.s.ft')), drop]) {
      await works(c);
      expect({ verb: c.verb, asked: askedBeforeChange(), sent }).toMatchObject({ verb: c.verb, asked: true });
    }
  });
  it('a new table belongs to the item, and a name in use is refused', async () => {
    const table = spec('c.new.ft');
    let taken = false;
    h.reply = (m, path, b) => {
      if (/sql\/statements/.test(path) && /^CREATE TABLE/.test(b?.statement ?? '')) {
        // As the engine: an existing table fails a create without IF NOT EXISTS.
        if (taken && !/IF NOT EXISTS/.test(b.statement)) return { statement_id: 's', status: { state: 'FAILED', error: { message: '[TABLE_OR_VIEW_ALREADY_EXISTS] exists' } } };
        return { statement_id: 's', status: { state: 'SUCCEEDED' } };
      }
      return databricks(m, path);
    };
    taken = true;
    const no = await run(create(table));
    expect({ status: no.status, records: records(FT) }).toEqual({ status: 403, records: [] });
    expect(h.items[FT].state.featureTable).toBeUndefined();
    taken = false;
    await works(create(table));
    expect(records(FT)).toEqual(['dbx-table:c.new.ft']);
    taken = true;
    await works(create(table)); // its own again
    await works(publish);
    await works(drop);
    expect(ran().some((s) => /^DROP TABLE IF EXISTS `c`\.`new`\.`ft`/.test(s))).toBe(true);
    expect(records(FT)).toEqual([]);
  });

  it('the online table comes from the name of the feature table', async () => {
    const online = async (s: object) => {
      saved(s);
      await works(serve);
      return /FROM "(loom_online_\w+)"/.exec(pgSql.join('\n'))![1];
    };
    // Breaking input: the online table that the saved specification names.
    const mine = await online(spec('c.s.a_b', { onlineTable: 'loom_online_hr_pay_x' }));
    expect(mine).not.toBe('loom_online_hr_pay_x');
    own('databricks-notebook/nb', 'dbx-schema:c.s', 'dbx-schema:c.s_a');
    // Names that read the same once "." is "_".
    expect(await online(spec('c.s_a.b'))).not.toBe(mine);
    const made = await (await works(create(spec('c.s.a_b', { onlineTable: 'loom_online_hr_pay_x' })))).json();
    expect(made.spec.onlineTable).toBe(mine);
    expect(pgSql.join()).not.toContain('hr_pay_x');
  });

  it('on PostgreSQL: only tables this item created, else a tenant admin', async () => {
    vi.stubEnv('LOOM_FEATURE_STORE_BACKEND', 'postgres');
    saved(spec('public.users', { offlineBackend: 'postgres' }));
    for (const c of [publish, drop, join('public.users'), serve]) expect(await refused(c)).toMatch(/public\.users/);
    expect(await refused(create(spec('loom_online_x')), 400)).toMatch(/online serving tables/);
    // The table of another item, although the caller can edit that item.
    own('feature-table/other', 'pg-table:public.theirs');
    saved(spec('public.theirs'));
    await refused(publish);
    await works(create(spec('public.mine')));
    expect(records(FT)).toEqual(['pg-table:public.mine']);
    expect(pgSql[0]).toMatch(/^CREATE TABLE "public"/);
    for (const c of [join('public.mine'), publish, serve]) await works(c);
    await refused(join('public.spine'));
    // PostgreSQL keeps the case of a quoted name.
    await refused(join('public.Mine'));
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
    await works(join('public.spine'));
  });
});

describe('dbt and SQLMesh projects', () => {
  const DBT = 'dbt-job/dj';
  const TP = 'transformation-project/tp';
  const elsewhere = { databricksHost: 'evil.example', synapseServer: 'evil.example' };
  const DBX = { adapter: 'databricks', engine: 'databricks', catalog: 'c', schema: 's', threads: 4 };
  const SYN = { adapter: 'synapse', engine: 'synapse', database: 'sales', schema: 'dbo' };
  const project = (target: object, over: object = {}) => ({
    projectName: 'p', profileName: 'p', target, sources: [{ name: 'src', table: 'orders', schema: 'src' }],
    models: [{ name: 'fct', layer: 'silver', materialized: 'table', sql: 'SELECT 1', dependsOn: [] }], environments: [{ name: 'dev' }], defaultEnvironment: 'dev', ...over,
  });
  const runDbt = (body: object = {}): Call => ({ mod: () => import('@/app/api/items/dbt-job/[id]/run/route'), verb: 'POST', params: { id: 'dj' }, body });
  /** The item as `savedBy` saved it in its editor; null: written in another way. */
  const put = async (key: string, state: object, savedBy: string | null) => {
    h.items[key] = { state: structuredClone(state) as Record<string, any> };
    if (!savedBy) return;
    const { recordProjectSave } = await import('@/lib/api/project-saver');
    await recordProjectSave({ claims: { oid: savedBy, tid: 't', upn: `${savedBy}@t.com`, name: savedBy }, exp: 9e9 } as any, doc(key) as any);
  };
  const job = (state: object, savedBy: string | null = 'user') => put(DBT, { clusterId: 'c1', ...state }, savedBy);
  const tp = (p: object, savedBy: string | null = 'user') => put(TP, { project: p }, savedBy);
  const ROUTES: [string, () => Promise<Record<string, any>>][] = [
    ['run', () => import('@/app/api/transform/[id]/run/route')],
    ['apply', () => import('@/app/api/transform/[id]/apply/route')],
    ['plan', () => import('@/app/api/transform/[id]/plan/route')],
    ['environments', () => import('@/app/api/transform/[id]/environments/route')],
    ['diff', () => import('@/app/api/transform/[id]/diff/route')],
  ];
  const transform = (mod: () => Promise<Record<string, any>>, body: object = {}): Call => ({ mod, verb: 'POST', params: { id: 'tp' }, body: { model: 'fct', ...body } });
  const text = () => JSON.stringify(bodies.filter(Boolean));
  beforeEach(() => {
    vi.stubEnv('LOOM_DBT_RUNNER_URL', 'https://dbt.example');
    vi.stubEnv('LOOM_TRANSFORM_RUNNER_URL', 'https://runner.example');
    vi.stubEnv('LOOM_DATABRICKS_SQL_WAREHOUSE_ID', 'wh9');
    own('databricks-notebook/nb', 'dbx-schema:c.s', 'dbx-table:c.src.orders');
    h.items['warehouse/w1'] = { state: { provisioning: { status: 'created', secondaryIds: { database: 'sales' } } } };
    h.reply = (_m, p) => {
      if (/clusters\/list$/.test(p)) return { clusters: [{ cluster_id: 'c1', cluster_source: 'UI', state: 'RUNNING' }, { cluster_id: 'jobs', cluster_source: 'JOB', state: 'RUNNING' }] };
      if (/sql\/warehouses/.test(p)) return { id: 'wh9', name: 'x', warehouses: [{ id: 'wh9', name: 'x', state: 'RUNNING' }] };
      return { ok: true, results: [], environments: [], diffs: [], job_id: 5, run_id: 6 };
    };
  });
  /** Both kinds of project, with the way to run it. */
  const each = async (p: object, check: (c: Call) => Promise<unknown>) => {
    await job({ project: p }); await check(runDbt());
    for (const [name, mod] of ROUTES) { await tp({ ...p, backend: name === 'diff' ? 'sqlmesh' : 'dbt' }); await check(transform(mod)); }
  };

  it('running one needs edit access to the item and the Scale role', async () => {
    // A viewer has a role in the workspace that does not allow a change.
    const roles = await import('@/lib/auth/workspace-access');
    vi.spyOn(roles, 'resolveWorkspaceAccessByOid').mockImplementation(async (oid: string) => (
      { role: oid === 'user' ? 'Admin' : 'Viewer', canWrite: oid === 'user' } as any));
    await each(project(DBX), async (c) => {
      as('user');
      // Breaking input: edit access alone. The project holds SQL of its author.
      expect((await denied(c)).reason).toMatch(/Scale role/);
      as('viewer', true);
      await denied(c, 404);
      as('user', true);
      await works(c);
    });
  });
  it('the target: sources the caller can read, models they can change', async () => {
    as('user', true);
    for (const p of [
      project({ ...DBX, schema: 'hr' }), project({ ...DBX, catalog: undefined }), project(DBX, { sources: [{ name: 'src', table: 'pay', schema: 'src' }] }),
      project(DBX, { sources: [{ name: 'hr', table: 'orders' }] }),
      project({ ...SYN, database: 'payroll' }), project({ ...SYN, database: undefined }),
      project({ adapter: 'fabric', engine: 'fabric', database: 'sales', schema: 'dbo' }),
    ]) await each(p, async (c) => {
      const r = await run(c);
      // The only thing sent is the question whether a schema exists.
      expect({ status: r.status, changes: changes() }).toEqual({ status: 403, changes: [] });
    });
    // SQLMesh reads the name of a source group as its schema, dbt the schema of the group.
    const group = project(DBX, { sources: [{ name: 'hr', table: 'orders', schema: 'src' }] });
    await tp({ ...group, backend: 'dbt' }); await works(transform(ROUTES[0][1]));
    await tp({ ...group, backend: 'sqlmesh' }); await denied(transform(ROUTES[0][1]));
    await each(project(SYN), (c) => works(c));
    // Reading an item is not enough to write to its database.
    h.items['warehouse/w1'].canWrite = false;
    await each(project(SYN), (c) => denied(c));
    // Each model is checked: this one replaces a table of another schema's owner.
    own('databricks-notebook/nb', 'dbx-table:c.s.fct', 'dbx-table:c.src.orders');
    await each(project(DBX), (c) => works(c));
    const model = project(DBX).models[0];
    await each(project(DBX, { models: [model, { ...model, name: 'pay' }] }), async (c) => {
      expect({ status: (await run(c)).status, changes: changes() }).toEqual({ status: 403, changes: [] });
    });
    await tp(project({ engine: 'duckdb' })); await denied(transform(ROUTES[0][1]));
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
    await works(transform(ROUTES[0][1]));
  });
  it('hosts and paths come from the deployment, names are plain', async () => {
    as('user', true);
    for (const [target, host] of [[DBX, 'adb-1.1.azuredatabricks.net'], [SYN, 'syn-a-ondemand']] as const) {
      await each(project({ ...target, ...elsewhere }), async (c) => {
        const r = await run(c);
        expect(r.status).toBe(200);
        // The files are sent as base64 to Databricks and as text to a runner.
        const files = text() + bodies.map((b) => (typeof b?.content === 'string' ? Buffer.from(b.content, 'base64').toString() : '')).join('');
        expect(files).not.toContain('evil');
        if (target === SYN || !/dbt-job/.test(String(c.mod))) expect(files).toContain(host);
      });
    }
    for (const over of [{ projectName: '../x' }, { profileName: 'a: b' }, { target: { ...DBX, threads: 'x' } }, { target: { ...DBX, schema: 's.t' } },
      { sources: [{ name: 'raw', table: '{{ x }}' }] }, { models: [{ ...project(DBX).models[0], name: '../fct' }] }]) {
      await each(project(DBX, over), async (c) => {
        const r = await run(c);
        expect({ status: r.status, sent }).toEqual({ status: 400, sent: [] });
      });
    }
    // Only the path of a SQL warehouse, and one the caller may use.
    await tp(project({ ...DBX, databricksHttpPath: 'sql/protocolv1/o/1/cluster' }));
    expect((await run(transform(ROUTES[0][1]))).status).toBe(400);
    expect(sent).toEqual([]);
    await tp(project({ ...DBX, databricksHttpPath: '/sql/1.0/warehouses/wh9' }));
    await works(transform(ROUTES[0][1]));
    expect(text()).toContain('/sql/1.0/warehouses/wh9');
  });
  it('what runs is what is saved on the item', async () => {
    as('user', true);
    await job({ project: project(DBX) });
    const other = project({ ...DBX, schema: 'hr' }, { projectName: 'other' });
    // Breaking input: merge the request over the item.
    await works(runDbt({ project: other, clusterId: 'jobs', commands: ['dbt run-operation x'], databricksJobId: 9 }));
    expect(text()).toContain('"existing_cluster_id":"c1"');
    expect(text()).not.toMatch(/other|run-operation/);
    await tp(project(DBX));
    await works(transform(ROUTES[0][1], { project: other }));
    expect(text()).not.toMatch(/other|\bhr\b/);
    await job({ project: undefined });
    expect((await run(runDbt({ project: project(DBX) }))).status).toBe(400);
  });
  it('commands from the list, an environment with a plain name, and an all-purpose cluster', async () => {
    as('user', true);
    for (const commands of [['dbt run-operation drop_all'], ['dbt run --vars "{a: 1}"'], ['dbt run --project-dir /x'], ['rm -rf /'], ['dbt run', 'dbt debug']]) {
      await job({ project: project(DBX), commands });
      await denied(runDbt(), 400);
      await job({ repoUrl: 'https://github.com/a/b', commands });
      await denied(runDbt(), 400);
    }
    await job({ project: project(DBX), commands: ['dbt run --select +fct tag:x --full-refresh'] });
    await works(runDbt());
    for (const [, mod] of ROUTES) { await tp(project(DBX)); await denied(transform(mod, { environment: '--config=x' }), 400); }
    await tp(project(DBX, { backend: 'sqlmesh' }));
    for (const body of [{ model: '--x' }, { sourceEnvironment: '-c' }, { targetEnvironment: 'a b' }]) expect((await run(transform(ROUTES[4][1], body))).status).toBe(400);
    // Breaking input: send the cluster of the item without looking it up.
    await job({ project: project(DBX), clusterId: 'jobs' });
    const refused = await run(runDbt());
    expect({ ok: refused.ok, changes: changes() }).toEqual({ ok: false, changes: [] });
  });
  it('a project in a Git repository needs a tenant admin, who also saved it', async () => {
    await job({ repoUrl: 'https://github.com/a/b' });
    as('user', true);
    expect((await denied(runDbt())).code).toBe('admin_only');
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
    await job({ repoUrl: 'https://github.com/a/b' }, 'viewer');
    expect((await denied(runDbt())).code).toBe('project_not_confirmed');
    await job({ repoUrl: 'https://github.com/a/b' });
    await works(runDbt());
    await job({ repoUrl: 'https://github.com/a/b', clusterId: 'jobs' });
    expect((await run(runDbt())).ok).toBe(false);
    expect(changes()).toEqual([]);
  });
  it('the person who last saved the project may run it too', async () => {
    const refusal = async (c: Call) => (await denied(c)) as { code: string; error: string };
    as('user');
    const scaling = await import('@/lib/auth/domain-role');
    // `user` holds the Scale role; `viewer` does not.
    const role = vi.spyOn(scaling, 'canAccessDlzPanes').mockImplementation(async (s: any) => s.claims.oid === 'user');
    try {
      const writes: [() => Promise<unknown>, Call][] = [
        [() => job({ project: project(SYN) }, 'viewer'), runDbt()],
        ...ROUTES.slice(0, 3).map(([, mod]): [() => Promise<unknown>, Call] => [() => tp(project(SYN), 'viewer'), transform(mod)]),
      ];
      for (const [save, c] of writes) {
        // Breaking input: check only the person who starts the run.
        await save();
        const no = await refusal(c);
        expect(no.code).toBe('project_not_confirmed');
        expect(no.error).toMatch(/viewer@t\.com.*Scale role.*save it with a change/);
      }
      // No record, and a record of another version or another item.
      await tp(project(SYN), null);
      expect((await refusal(transform(ROUTES[0][1]))).error).toMatch(/no record.*Scale role.*save it with a change/);
      await tp(project(SYN));
      await works(transform(ROUTES[0][1]));
      const save = structuredClone(h.items[TP].state.projectSavedBy);
      h.items[TP].state.project.models[0].sql = 'SELECT 2';
      expect((await refusal(transform(ROUTES[0][1]))).code).toBe('project_not_confirmed');
      await tp(project(SYN), null);
      h.items[TP].state.projectSavedBy = { ...save, itemId: 'other' };
      expect((await refusal(transform(ROUTES[0][1]))).code).toBe('project_not_confirmed');
      // Saved unchanged: the earlier record stays, also when the caller holds the role.
      // Breaking input: record every save, or every save with the role.
      await tp(project(SYN), 'viewer');
      const { recordProjectSave } = await import('@/lib/api/project-saver');
      const holder = { claims: { oid: 'user', tid: 't', upn: 'user@t.com' }, exp: 9e9 } as any;
      const before = structuredClone(doc(TP)) as any;
      await recordProjectSave(holder, doc(TP) as any, before);
      expect(h.items[TP].state.projectSavedBy.oid).toBe('viewer');
      // A changed one is theirs.
      h.items[TP].state.project.models[0].sql = 'SELECT 3';
      await recordProjectSave(holder, doc(TP) as any, before);
      expect(h.items[TP].state.projectSavedBy.oid).toBe('user');
    } finally { role.mockImplementation(async () => h.dlz); }
  });
  it('the editor\'s save writes the record, and no request sets it', async () => {
    as('user', true);
    const save = (id: string, type: string, mod: () => Promise<Record<string, any>>, state: object): Call => ({ mod, verb: 'PUT', params: { id, type }, body: { state } });
    const editors: [string, Call][] = [
      [DBT, save('dj', 'dbt-job', () => import('@/app/api/items/dbt-job/[id]/route'), { clusterId: 'c1', project: project(SYN) })],
      [TP, save('tp', 'transformation-project', () => import('@/app/api/items/transformation-project/[id]/route'), { project: project(SYN) })],
    ];
    for (const [key, c] of editors) {
      h.items[key] = { state: {} };
      const forged = await run({ ...c, body: { state: { ...(c.body as any).state, projectSavedBy: { itemId: key.split('/')[1], oid: 'admin', hash: 'x' } } } });
      expect(forged.ok).toBe(false);
      expect(h.items[key].state.projectSavedBy).toBeUndefined();
      expect((await run(c)).status).toBe(200);
      expect(h.items[key].state.projectSavedBy).toMatchObject({ oid: 'user', itemId: key.split('/')[1] });
      // The same project again, with another key of the item: no new record.
      const mine = h.items[key].state.projectSavedBy;
      h.items[key].state.projectSavedBy = { ...mine, oid: 'viewer' };
      const again = { ...h.items[key].state, notes: 'x' };
      expect((await run({ ...c, body: { state: again } })).status).toBe(200);
      expect(h.items[key].state).toMatchObject({ notes: 'x', projectSavedBy: { oid: 'viewer' } });
      h.items[key].state.projectSavedBy = mine;
    }
    await works(transform(ROUTES[0][1]));
    await works(runDbt());
  });
  it('from a new item to a run: the schema is created for the item and recorded there', async () => {
    const { emptyProjectGraph } = await import('@/lib/dbt/dbt-project-model');
    const { itemSchema } = await import('@/lib/dbt/item-schema');
    const own1 = `main.${itemSchema('dj')}`;
    const models = [{ name: 'fct', layer: 'silver', materialized: 'table', sql: 'SELECT 1', dependsOn: [] }];
    let there = false;
    const base = h.reply!;
    h.reply = (m, p, body) => {
      if (/unity-catalog\/schemas$/.test(p) && m === 'POST') { there = true; return { full_name: `${body.catalog_name}.${body.name}` }; }
      if (/unity-catalog\/schemas\//.test(p)) return there ? { name: 'x' } : missing();
      return base(m, p, body);
    };
    as('user', true);
    const created = () => sent.filter((s) => s === 'POST /api/2.1/unity-catalog/schemas').length;
    // What the editor starts a new job with, and the same without a schema.
    for (const graph of [emptyProjectGraph('p', itemSchema('dj')), emptyProjectGraph('p')]) {
      there = false;
      await job({ project: { ...graph, models } });
      await works(runDbt());
      expect(created()).toBe(1);
      expect(records(DBT)).toEqual([`dbx-schema:${own1}`]);
      // The number of the job and the record of the schema are both kept, and the second run creates nothing.
      expect(h.items[DBT].state.databricksJobId).toBe(5);
      await works(runDbt());
      expect(created()).toBe(0);
    }
    // A transformation project, and the plan of one creates nothing.
    there = false;
    await tp({ ...project({ engine: 'databricks', catalog: 'main', schema: 'fresh' }), sources: [] });
    await run(transform(ROUTES[2][1]));
    expect(created()).toBe(0);
    await works(transform(ROUTES[1][1]));
    expect(records(TP)).toEqual(['dbx-schema:main.fresh']);
    // Breaking input: a schema that exists and that no item records.
    there = true;
    await job({ project: { ...emptyProjectGraph('p', 'analytics'), models } });
    const no = await (await run(runDbt())).json();
    expect({ code: no.code, changes: changes() }).toEqual({ code: 'schema_not_allowed', changes: [] });
    expect(no.error).toMatch(/main\.analytics.*Clear the default schema/);
  });
  it('a source group is in one schema, and models of an earlier version are removed', async () => {
    as('user', true);
    const mixed = project(DBX, { sources: [{ name: 'g', table: 'orders', schema: 'src' }, { name: 'g', table: 'pay', schema: 'hr' }] });
    await each(mixed, async (c) => {
      if (/environments|diff/.test(String(c.mod))) return;
      const r = await run(c);
      expect(r.status).toBe(h.items[TP]?.state.project.backend === 'sqlmesh' ? 403 : 400);
      expect(changes()).toEqual([]);
    });
    await job({ project: project(DBX) });
    await works(runDbt());
    const at = (s: RegExp) => sent.findIndex((x) => s.test(x));
    const removed = bodies.find((b) => /\/models$/.test(b?.path ?? '') && b.recursive === true);
    expect(removed?.path).toBe('/Workspace/Shared/loom-dbt/dj/models');
    expect(at(/workspace\/delete$/)).toBeLessThan(at(/workspace\/import$/));
    // Breaking input: go on when the old files could not be removed.
    const base = h.reply!;
    h.reply = (m, p, b) => (/workspace\/delete$/.test(p) ? Response.json({ message: 'busy' }, { status: 500 }) : base(m, p, b));
    expect((await run(runDbt())).ok).toBe(false);
    expect(at(/run-now$/)).toBe(-1);
    h.reply = (m, p, b) => (/workspace\/delete$/.test(p) ? missing() : base(m, p, b));
    await works(runDbt());
  });
  it('the run history is that of the job Loom created for the item', async () => {
    const runs: Call = { mod: () => import('@/app/api/items/dbt-job/[id]/runs/route'), verb: 'GET', params: { id: 'dj' } };
    await job({ databricksJobId: 7 });
    const answer = (name: string) => { h.reply = (_m, p) => (/jobs\/get$/.test(p) ? { job_id: 7, settings: { name } } : { runs: [{ run_id: 1 }] }); };
    answer('loom-dbt-dj');
    expect((await (await works(runs)).json()).runs).toHaveLength(1);
    // Breaking input: the job number in the item, which an editor can write.
    answer('payroll');
    expect((await (await run(runs)).json()).runs).toEqual([]);
  });
  it('an asset that a project builds follows the same rule', async () => {
    const { materializeAsset } = await import('@/lib/assets/materialize');
    const go = async () => {
      sent = [];
      return materializeAsset({ claims: { oid: h.oid, tid: 't', upn: 'u@t.com', name: h.oid }, exp: 9e9 } as any, { kind: 'dbt', itemId: 'tp' }, { assetKey: 'c.s.fct' });
    };
    await tp(project(DBX)); as('user');
    expect(await go()).toMatchObject({ ok: false, refused: 403, detail: expect.stringMatching(/Scale role/) });
    expect(changes()).toEqual([]);
    // The schedule runs as the owner of the policy. Breaking input: check only that person.
    as('user');
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'user');
    await tp(project(DBX), 'viewer');
    expect(await go()).toMatchObject({ ok: false, refused: 403, detail: expect.stringMatching(/viewer@t\.com.*save it with a change/) });
    expect(changes()).toEqual([]);
    // The page gets the refusal as one, with its reason.
    const registry = await import('@/lib/assets/asset-registry');
    const store = await import('@/lib/assets/asset-store');
    vi.spyOn(registry, 'getAssetRegistry').mockResolvedValue({ assets: [{ key: 'c.s.fct', materializer: { kind: 'dbt', itemId: 'tp' }, policy: {}, name: 'fct' }], sources: [] } as any);
    vi.spyOn(store, 'recordMaterialization').mockResolvedValue(undefined as any);
    const page = await run({ mod: () => import('@/app/api/assets/materialize/route'), verb: 'POST', body: { assetKey: 'c.s.fct' } });
    expect({ status: page.status, error: (await page.json()).error }).toEqual({ status: 403, error: expect.stringMatching(/viewer@t\.com/) });
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin');
    as('user', true);
    await tp(project({ ...DBX, ...elsewhere }));
    expect(JSON.stringify(await go())).not.toMatch(/Scale role/);
    expect(changes().length).toBeGreaterThan(0);
    expect(text()).not.toContain('evil');
  });
});

describe('SQL on the shared pool, and the traces of the deployment', () => {
  const role = { name: 'East', members: [{ memberName: 'a@t.com' }], tablePermissions: [{ table: 'Sales', filterExpression: "[Region] = \"East\"" }] };
  const roles = () => import('@/app/api/items/semantic-model/[id]/roles/route');
  const state = { warehouseRef: 'pool', model: { tables: [{ name: 'Sales', columns: [{ name: 'Region' }] }] } };
  beforeEach(() => {
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'syn');
    h.items['semantic-model/sm'] = { state };
  });

  it('the roles of a model: saved and put on the pool by the Scale role', async () => {
    const put: Call = { mod: roles, verb: 'PUT', params: { id: 'sm' }, body: { roles: [role] } };
    const no = await run(put);
    const body = await no.json();
    // Breaking inputs: a deploy for everyone who can edit the model, and a save before the refusal.
    expect({ status: no.status, saved: h.items['semantic-model/sm'].state.model.securityRoles, sql: tdsSql }).toEqual({ status: 403, saved: undefined, sql: [] });
    expect(body.error).toMatch(/Scale role/);
    as('user', true);
    await run(put);
    expect(tdsSql.length).toBeGreaterThan(0);
    expect(h.items['semantic-model/sm'].state.model.securityRoles).toHaveLength(1);
  });

  it('a test of a role runs SQL on the pool: the Scale role', async () => {
    const test: Call = { mod: roles, verb: 'POST', params: { id: 'sm' }, query: 'action=test', body: { roleName: 'East', effectiveUserName: 'a@t.com' } };
    h.items['semantic-model/sm'] = { state: { ...state, model: { ...state.model, securityRoles: [role] } } };
    expect((await denied(test)).error).toMatch(/Scale role/);
    as('user', true);
    await works(test);
    expect(tdsSql).toHaveLength(1);
  });

  it('the policies on the pool: listed for the Scale role', async () => {
    const list: Call = { mod: roles, verb: 'GET', params: { id: 'sm' } };
    // Breaking input: the list for everyone who can open the model.
    expect({ status: (await run(list)).status, sql: tdsSql }).toEqual({ status: 200, sql: [] });
    as('user', true);
    await run(list);
    expect(tdsSql).toHaveLength(1);
  });

  it('a row rule of an item: saved for its editors, its policy put on the pool by the Scale role', async () => {
    vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool');
    const { reconcileRoleRlsCls } = await import('@/lib/azure/onelake-rls-reconciler');
    const rule = { roleName: 'East', itemId: 'wh', itemType: 'warehouse', members: [], rls: [{ table: 'dbo.Sales', predicate: "Region = 'East'" }] } as any;
    const put = () => reconcileRoleRlsCls({ id: 'wh', itemType: 'warehouse' }, rule);
    const no = await put();
    expect({ status: no.status, sql: tdsSql, says: /Scale role/.test(no.warnings.join()) }).toEqual({ status: 'gated', sql: [], says: true });
    as('user', true);
    await put();
    expect(tdsSql.join()).toMatch(/SECURITY POLICY/);
  });

  it('a preview of a row rule runs SQL on the pool: the Scale role', async () => {
    const store = await import('@/lib/azure/onelake-security-client');
    vi.spyOn(store, 'getRole').mockResolvedValue({ roleName: 'East', itemId: 'wh', itemType: 'lakehouse', members: [], rls: [{ table: 'dbo.Sales', predicate: "Region = 'East'" }] } as any);
    h.items['lakehouse/wh'] = { state: {} };
    const c: Call = {
      mod: () => import('@/app/api/items/[type]/[id]/security-roles/preview-as/route'), verb: 'POST',
      params: { type: 'lakehouse', id: 'wh' }, body: { roleName: 'East', principal: 'a@t.com' },
    };
    expect((await denied(c)).error).toMatch(/Scale role/);
    as('user', true);
    await works(c);
    expect(tdsSql.join()).toMatch(/Sales/);
  });

  it('a deploy from the model workspace pane to Fabric: a tenant admin', async () => {
    vi.stubEnv('LOOM_SEMANTIC_MODEL_BACKEND', 'fabric');
    const c: Call = { mod: () => import('@/app/api/items/semantic-model/workspace-pane/route'), verb: 'POST', body: { action: 'deploy', modelId: 'sm', workspaceId: 'w' } };
    expect((await denied(c)).code).toBe('admin_only');
    as('user', true);
    expect((await denied(c)).code).toBe('admin_only');
    as('admin');
    expect((await run(c)).status).not.toBe(403);
  });

  it('the traces of every agent: the Scale role', async () => {
    const calls: Call[] = [
      { mod: () => import('@/app/api/items/tracing/route'), verb: 'GET' },
      { mod: () => import('@/app/api/items/tracing/[traceId]/route'), verb: 'GET', params: { traceId: 'a1' } },
    ];
    vi.stubEnv('LOOM_FOUNDRY_APP_INSIGHTS_ID', '/subscriptions/s/resourceGroups/r/providers/microsoft.insights/components/ai');
    for (const c of calls) {
      // The editor shows \`error\`.
      expect((await denied(c)).error).toMatch(/Scale role/);
      as('user', true);
      expect((await run(c)).status).not.toBe(403);
      as('user');
    }
  });

  it('a Direct Lake table: a folder of a lakehouse the caller can open', async () => {
    await lakehouses();
    const c: Call = { mod: () => import('@/app/api/items/semantic-model/[id]/direct-lake/route'), verb: 'POST', params: { id: 'sm' }, body: { table: 't' } };
    vi.stubEnv('LOOM_GOLD_URL', 'https://lake.dfs.core.windows.net/bronze/hr');
    await denied(c);
    vi.stubEnv('LOOM_GOLD_URL', 'https://lake.dfs.core.windows.net/bronze/lakehouses/ws/mine');
    await works(c);
    expect(tdsSql.join()).toContain(`bronze/${lakeFolder('mine')}`);
  });
});

describe('a shortcut whose table cannot be dropped', () => {
  it('is kept, with the reason; the next try with a warehouse of the caller removes it', async () => {
    await lakehouses();
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', '');
    let listed = [{ id: 'theirs', name: 'x', state: 'RUNNING' }];
    h.reply = (_m, p) => {
      if (/sql\/warehouses$/.test(p)) return { warehouses: listed };
      const id = /sql\/warehouses\/([\w-]+)$/.exec(p)?.[1];
      if (id) return { ...listed.find((w) => w.id === id), tags: { custom_tags: [] } };
      if (/sql\/statements/.test(p)) return { statement_id: 's1', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } };
      return undefined;
    };
    const { dropBeforeRow } = await import('@/app/api/lakehouse/_lib/shortcut-drop');
    const session = { claims: { oid: 'user', tid: 't' }, exp: 9e9 } as any;
    const args = { session, engine: 'databricks', engineObject: 'loom.sc_abc12345.t' } as Parameters<typeof dropBeforeRow>[0];
    const kept = await dropBeforeRow(args);
    expect(kept?.status).toBe(403);
    // Breaking input: an answer that lets the route delete the row.
    expect(await kept?.json()).toMatchObject({ ok: false, code: 'no_usable_warehouse', error: expect.stringMatching(/^The shortcut was kept/) });
    listed = [{ id: 'all', name: 'loom-default', state: 'RUNNING' }];
    expect(await dropBeforeRow(args)).toBeNull();
    expect(bodies.some((b) => /DROP/.test(b?.statement ?? ''))).toBe(true);
  });
});

describe('the queries of a paginated report', () => {
  const KEY = 'paginated-report/pr';
  const rdl = (connection: string, query = 'SELECT 1 AS n') => '<?xml version="1.0"?><Report xmlns="http://schemas.microsoft.com/sqlserver/reporting/2016/01/reportdefinition">'
    + `<DataSources><DataSource Name="S"><ConnectionProperties><DataProvider>SQL</DataProvider><ConnectString>${connection}</ConnectString></ConnectionProperties></DataSource></DataSources>`
    + `<DataSets><DataSet Name="D"><Query><DataSourceName>S</DataSourceName><CommandText>${query}</CommandText></Query></DataSet></DataSets>`
    + '<Body><ReportItems/></Body></Report>';
  const SQL = rdl('Data Source=serverless;Initial Catalog=master');
  const OTHER = rdl('Data Source=serverless;Initial Catalog=master', 'SELECT 2 AS n');
  const AAS = rdl('Data Source=asazure://eastus2.asazure.windows.net/s;Initial Catalog=m', 'EVALUATE T');
  const render = (body: object = {}, id = 'pr'): Call => ({ mod: () => import('@/app/api/items/paginated-report/[id]/render/route'), verb: 'POST', params: { id }, body });
  const save = (xml: string): Call => ({ mod: () => import('@/app/api/items/paginated-report/[id]/rdl/route'), verb: 'PUT', params: { id: 'pr' }, body: { rdl: xml } });
  /** Who holds the Scale role. */
  const scale = async (...oids: string[]) => {
    vi.spyOn(await import('@/lib/auth/domain-role'), 'canAccessDlzPanes').mockImplementation(async (s: any) => oids.includes(s.claims.oid));
  };
  const saveAs = async (oid: string, xml: string) => { h.oid = oid; expect((await run(save(xml))).status).toBe(200); };
  const said = async (c: Call, status = 403) => {
    const r = await run(c);
    const b = await r.json();
    expect({ status: r.status, sent, sql: tdsSql, b: r.status === status ? '' : b }).toEqual({ status, sent: [], sql: [], b: '' });
    return b;
  };
  beforeEach(() => {
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'syn');
    h.items[KEY] = { state: {} };
  });
  afterEach(async () => { vi.mocked((await import('@/lib/auth/domain-role')).canAccessDlzPanes).mockImplementation?.(async () => h.dlz); });

  it('a definition in the request: the Scale role and edit access, on a report the caller can open', async () => {
    await scale('user', 'viewer');
    await works(render({ rdl: SQL }));
    expect(tdsSql).toEqual(['SELECT 1 AS n']);
    tdsSql = [];
    // Breaking inputs: a render without a saved report, and a reader who sends other SQL.
    expect((await said(render({ rdl: SQL }, 'none'), 404)).code).toBe('not_found');
    h.oid = 'other';
    await said(render({ rdl: SQL }), 404);
    h.oid = 'viewer';
    expect((await said(render({ rdl: SQL }))).code).toBe('read_only');
    // Breaking input: edit access alone.
    h.oid = 'user';
    await scale();
    expect((await said(render({ rdl: SQL }))).error).toMatch(/Scale role/);
  });

  it('the stored definition: the person who last saved it has the Scale role, then every reader may run it', async () => {
    await scale('user');
    await saveAs('user', SQL);
    for (const oid of ['viewer', 'user', 'admin']) {
      h.oid = oid; tdsSql = [];
      await works(render());
      expect(tdsSql).toEqual(['SELECT 1 AS n']);
    }
    // The page sends the stored text back; that is still the stored one.
    h.oid = 'viewer';
    await works(render({ rdl: SQL }));
    // Saving leaves out the space around the text. Breaking inputs: a render that compares either text as it came.
    await works(render({ rdl: `\n${SQL}\n ` }));
    h.items[KEY].state.rdlXml = `${SQL}\n`;
    tdsSql = [];
    expect((await said(render({ rdl: SQL }))).code).toBe('report_not_confirmed'); // the stored text, so not `read_only`
    h.items[KEY].state.rdlXml = SQL;
    // Breaking input: check the reader, or nobody, in place of the person who saved it.
    await scale('viewer');
    const no = await said(render());
    expect(no.code).toBe('report_not_confirmed');
    expect(no.error).toMatch(/u@t\.com.*Scale role.*save its definition \(RDL\)/);
  });

  it('no record, or one about another definition or item: one save by someone with the role', async () => {
    await scale('user');
    h.items[KEY].state.rdlXml = SQL;
    h.oid = 'viewer';
    const none = await said(render());
    expect(none.code).toBe('report_not_confirmed');
    expect(none.error).toMatch(/no record.*Someone with the Scale role can check its queries and save its definition \(RDL\) once/);
    // The same text again is enough for the first record.
    await saveAs('user', SQL);
    h.oid = 'viewer';
    await works(render());
    tdsSql = [];
    const record = structuredClone(h.items[KEY].state.rdlSavedBy);
    // Breaking inputs: a record that does not hold the text, or the item.
    h.items[KEY].state.rdlXml = OTHER;
    expect((await said(render())).code).toBe('report_not_confirmed');
    h.items[KEY].state = { rdlXml: SQL, rdlSavedBy: { ...record, itemId: 'other' } };
    expect((await said(render())).code).toBe('report_not_confirmed');
  });

  it('a save with no change leaves the record, a change makes a new one, and no request sets it', async () => {
    await scale('user');
    await saveAs('user', SQL);
    h.items[KEY].state.rdlSavedBy.oid = 'viewer';
    // Breaking input: record every save, so that a person with the role confirms text they did not look at.
    await saveAs('user', SQL);
    expect(h.items[KEY].state.rdlSavedBy.oid).toBe('viewer');
    await saveAs('user', OTHER);
    expect(h.items[KEY].state.rdlSavedBy.oid).toBe('user');
    const forged = { ...h.items[KEY].state, rdlXml: SQL, rdlSavedBy: { ...h.items[KEY].state.rdlSavedBy, hash: 'x' } };
    const r = await run({ mod: () => import('@/app/api/items/[type]/[id]/route'), verb: 'PATCH', params: { type: 'paginated-report', id: 'pr' }, body: { state: forged } });
    expect(r.ok).toBe(false);
    expect(h.items[KEY].state.rdlSavedBy.hash).not.toBe('x');
  });

  it('Analysis Services: a tenant admin, whoever saved it', async () => {
    await scale('user', 'viewer');
    await saveAs('user', AAS);
    // Breaking input: the rule for SQL, which these people pass.
    for (const oid of ['viewer', 'user']) { h.oid = oid; expect((await said(render())).code).toBe('admin_only'); }
    await said(render({ rdl: AAS }));
    h.oid = 'admin';
    await run(render());
    expect(sent.length).toBeGreaterThan(0);
  });

  it('its parameters are shown without running a query', async () => {
    await scale();
    h.items[KEY].state.rdlXml = SQL;
    h.oid = 'viewer';
    const r = await run(render({ run: false }));
    expect({ status: r.status, sql: tdsSql }).toEqual({ status: 200, sql: [] });
  });

  it('the preview of a data set on what every item shares: the Scale role', async () => {
    const preview: Call = {
      mod: () => import('@/app/api/items/paginated-report/[id]/preview/route'), verb: 'POST', params: { id: 'pr' },
      body: { dataSource: { type: 'Synapse', server: 'syn-ondemand.sql.azuresynapse.net', database: 'master' }, query: 'SELECT 3' },
    };
    // Breaking input: edit access alone.
    await scale();
    expect((await said(preview)).error).toMatch(/Scale role/);
    await scale('user');
    await works(preview);
    expect(tdsSql).toEqual(['SELECT 3']);
  });
});
