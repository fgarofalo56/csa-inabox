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
    LOOM_BRONZE_URL: 'https://lake.dfs.core.windows.net/bronze',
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
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; } }));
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
vi.mock('@/lib/azure/feature-store-client', async (orig) => ({
  ...(await orig<object>()), onlineStoreGate: () => null, lookupOnlineFeatures: async () => ({ found: true, features: { id: 1 }, onlineTable: 't' }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
/** Like Cosmos: one document for each id, and a write under an old etag fails. It does not expire documents. */
const claims = vi.hoisted(() => new Map<string, { etag: string; ts: number }>());
let etags = 0;
const writeClaim = (id: string) => {
  const etag = `e${etags += 1}`;
  claims.set(id, { etag, ts: Math.floor(Date.now() / 1000) });
  return etag;
};
const sameEtag = (id: string, o?: { accessCondition?: { condition: string } }) => {
  if (o?.accessCondition && o.accessCondition.condition !== claims.get(id)?.etag) throw Object.assign(new Error('changed'), { code: 412 });
};
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  rateLimitsContainer: async () => ({
    items: {
      create: async (d: { id: string }) => {
        if (claims.has(d.id)) throw Object.assign(new Error('conflict'), { code: 409 });
        return { resource: { ...d, _etag: writeClaim(d.id) } };
      },
    },
    item: (id: string) => ({
      read: async () => {
        const c = claims.get(id);
        return { resource: c && { id, key: id, _etag: c.etag, _ts: c.ts } };
      },
      replace: async (d: object, o?: any) => { sameEtag(id, o); return { resource: { ...d, _etag: writeClaim(id) } }; },
      delete: async (o?: any) => { sameEtag(id, o); claims.delete(id); },
    }),
  }),
  tenantSettingsContainer: async () => ({
    item: (id: string) => ({ read: async () => ({ resource: h.settings[id] && { id, items: h.settings[id] } }) }),
    items: { upsert: async (d: object) => ({ resource: d }) },
  }),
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
  executeQuery: async () => { sent.push('POST tds'); return { columns: ['c'], rows: [[1]], rowCount: 1, executionMs: 1, truncated: false, messages: [], recordsAffected: 0 }; },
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

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  h.reply = undefined; pgSql = []; pgRows = () => []; sent = []; bodies = []; historyPaths = []; claims.clear();
  Object.assign(h, { oid: 'user', dlz: false, tokens: 0 });
  h.items = { 'report/r1': { state: {} } };
  h.settings = {}; h.grants = {};
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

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
    ['AutoML job', { mod: () => import('@/app/api/items/automl/submit/route'), verb: 'POST', body: { task: 'Classification', trainingDataUri: 'azureml:d:1', targetColumnName: 'y', computeName: 'cpu' } }],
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

    const asset: Call = { mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', body: { name: 'Sales', dataType: 'uri_folder', dataUri: 'azureml://datastores/d/paths/x', project: 'proj' } };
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
      { mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', item: ML, body: { name: 'Sales', dataType: 'uri_folder', dataUri: 'azureml://datastores/d/paths/x', project: 'gone' } },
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
      await works(make('azureml:d:1'));
    }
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
  const CALLS: [string, Call][] = [
    ['security read', { ...SEC, verb: 'GET', query: 'catalog=main' }],
    ['security change', { ...SEC, verb: 'POST', body: { action: 'drop-mask', params: { catalog: 'c', schema: 's', tableName: 't', columnName: 'x' } } }],
    ['time travel', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/time-travel/route'), verb: 'POST', body: { ...PATH, mode: 'version', version: 1 } }],
    ['snapshot', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/snapshots/route'), verb: 'POST', body: { ...PATH, targetPath: `${lakeFolder('mine')}2` } }],
    ['clone', { ...wh, mod: () => import('@/app/api/items/warehouse/[id]/clone/route'), verb: 'POST', body: { container: 'bronze', mode: 'delta-shallow', sourceTablePath: PATH.tablePath, targetTablePath: `${PATH.tablePath}2` } }],
    ['lakehouse preview', { mod: () => import('@/app/api/lakehouse/history/route'), verb: 'POST', body: { action: 'preview', lakehouseId: 'mine', container: 'bronze', tablePath: PATH.tablePath, version: 1 } }],
    ['metric view', { mod: () => import('@/app/api/databricks/unity-catalog/metric-views/route'), verb: 'POST', item: 'databricks-notebook/nb', body: { action: 'create', ...NEW_VIEW } }],
  ];
  const statements = () => bodies.filter((b) => b?.statement);
  const pick = (b: any) => ({ code: b.code ?? b.error });
  let listed: { id: string; name: string; state: string }[] = [];
  beforeEach(async () => {
    await lakehouses();
    h.items['warehouse/wh'] = { state: {} };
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
  it('in Azure Government: an action group of the deployment, and the query text of own rules', async () => {
    vi.stubEnv('AZURE_CLOUD', 'AzureUSGovernment');
    const group = (rg: string) => at('alerts', { body: { name: 'fresh', sql: 'T | count', threshold: 1, actionGroupId: `/subscriptions/${process.env.LOOM_SUBSCRIPTION_ID}/resourceGroups/${rg}/providers/Microsoft.Insights/actionGroups/g` } });
    await denied(group('rg-other'), 400);
    own('databricks-sql-warehouse/sw', 'alert:fresh');
    await denied({ ...group('rg-other'), verb: 'PATCH', query: 'alertId=fresh' }, 400);
    own('databricks-sql-warehouse/sw');
    h.reply = (m, p) => (m === 'GET' && /scheduledQueryRules\/fresh$/i.test(p) ? missing() : undefined);
    expect((await works(group('rg-dlz'))).status).toBe(200);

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
    expect((await tool.handler({}, { userOid: 'admin', session: getSession() } as any) as any[]).map((r) => r.query)).toEqual([undefined, 'Q-Mine']);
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
