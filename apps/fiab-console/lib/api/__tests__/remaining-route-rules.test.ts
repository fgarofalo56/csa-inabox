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
/** The SQL drivers: a statement counts as something sent. */
vi.mock('pg', () => ({ Client: class {
  connect = async () => undefined;
  end = async () => undefined;
  query = async () => { sent.push('POST pg'); return { fields: [], rows: [], rowCount: 0, command: 'X' }; };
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
  h.reply = undefined; sent = []; bodies = []; historyPaths = []; claims.clear();
  Object.assign(h, { oid: 'user', dlz: false, tokens: 0 });
  h.items = { 'report/r1': { state: {} } };
  h.settings = {};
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

/** Every refused row: nobody but the named roles gets through, and nothing is sent. */
const ML = 'ml-experiment/exp';
const own = (key: string, ...refs: string[]) => { h.items[key] = { state: { ...h.items[key]?.state, sharedObjectsCreated: refs } }; };
const records = (key: string): string[] => h.items[key].state.sharedObjectsCreated ?? [];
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
    expect((await run(c)).status).not.toBe(403);
    expect(sent.length).toBeGreaterThan(0);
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

  it.each(NEW)('new %s: an editor of the open item, or the Scale role', async (_n, c) => {
    // Breaking inputs: an item of any type counts; read access counts.
    await denied(c);
    await denied({ ...c, item: 'report/r1' });
    as('viewer');
    await denied({ ...c, item: ML });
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

    const asset: Call = { mod: () => import('@/app/api/items/dataset/route'), verb: 'POST', body: { name: 'Sales', dataType: 'uri_folder', dataUri: 'abfss://bronze@lake.dfs.core.windows.net/x', project: 'proj' } };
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
    h.reply = undefined;
    await works(REG);
    expect((await run(STAGE)).status).not.toBe(403);
    expect(sent.length).toBeGreaterThan(0);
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
});

describe('scoring with a model', () => {
  const PREDICT: Call = {
    mod: () => import('@/app/api/items/ml-model/[id]/predict/route'), verb: 'POST', params: { id: 'mm' },
    body: { version: '1', inputRef: 'abfss://bronze@lake.dfs.core.windows.net/in', outputRef: 'abfss://bronze@lake.dfs.core.windows.net/out', features: [{ feature: 'a' }] },
  };
  const status = (runId: string): Call => ({ mod: () => import('@/app/api/items/ml-model/[id]/predict/status/route'), verb: 'GET', params: { id: 'mm' }, query: `runId=${encodeURIComponent(runId)}` });
  const mine = async (oid: string) => (await import('@/lib/api/synapse-access')).ownSparkSessionName({ claims: { oid } } as any);
  let session = 'loom-other';
  beforeEach(() => {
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
    expect((await (await works(PREDICT)).json()).runId).toBe('synapse-spark:spark1:7');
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
    for (const oid of ['user', 'viewer', 'other', 'admin']) {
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
  it('rules on Synapse: the database of an item', async () => {
    const c = run1({ backend: 'synapse', synapsePool: 'dedicated' });
    await denied(c);
    h.items['synapse-dedicated-sql-pool/pool'] = { state: {} };
    as('other');
    await denied(c);
    as('viewer');
    await works(c);
    // Breaking input: compare only the database, not the catalog the rule names.
    await denied(run1({ backend: 'synapse', synapsePool: 'dedicated', catalog: 'payroll' }));
    await denied(run1({ backend: 'synapse', synapsePool: 'dedicated', schema: 'payroll.dbo' }));
    await denied(run1({ backend: 'synapse', database: 'payroll' }));
  });
  it('rules on Data Explorer: the database of an item', async () => {
    const c = run1({ backend: 'kusto', database: 'payroll' });
    const refused = await run(c);
    expect({ status: refused.status, sent }).toEqual({ status: 403, sent: [] });
    as('admin');
    await works(c);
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
    h.reply = (_m, p) => (/sql\/warehouses$/.test(p) ? { warehouses: [{ id: 'w', name: 'n', state: 'RUNNING' }] }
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
    as('user', true);
    expect((await run(c)).status).not.toBe(403);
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
    expect((await run(Q({ catalog: 'shared', table: 't`; DROP' }))).status).not.toBe(403);
    expect(statements()).toEqual(['SELECT * FROM `shared`.`s`.`t``; DROP` LIMIT 100']);
    as('admin');
    expect((await run(Q({ catalog: 'main', sql: 'SELECT 1' }))).status).toBe(200);
    expect(statements()).toEqual(['SELECT 1']);
  });
  it('a metric view runs from a semantic model the caller can edit', async () => {
    const c: Call = { mod: () => import('@/app/api/semantic-model/metric-view/route'), verb: 'POST', body: { action: 'run', spec: { source: 's.p.o', dimensions: [{ name: 'd', expr: 'd' }], measures: [{ name: 'm', aggregation: 'SUM', expr: 'x' }] } } };
    h.items['semantic-model/sm'] = { state: {} };
    await denied(c);
    as('viewer');
    await denied({ ...c, item: 'semantic-model/sm' });
    as('user');
    await works({ ...c, item: 'semantic-model/sm' });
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
    await works(mv({ sql: 'DROP MATERIALIZED VIEW v' }));
    await works(mv({ sql: `${VIEW};` }));
    as('admin');
    await works(mv({ sql: 'CREATE SINK s FROM v WITH ()' }));
  });
  it('a sink writes to a lakehouse the caller can edit', async () => {
    await lakehouses();
    await denied(sink('bronze', 'hr/payroll'));
    await denied(sink('bronze', lakeFolder('shared')));
    // Checked as one separator, so it would be another folder than the one written to.
    expect((await run(sink('bronze', 'lakehouses//ws/mine/Tables/t'))).status).toBe(400);
    expect(sent).toEqual([]);
    await works(sink('bronze', lakeFolder('mine')));
    as('admin');
    expect((await run(sink('bronze', 'hr/payroll'))).status).not.toBe(403);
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
    expect((await tool.handler({}, { userOid: 'admin' } as any) as any[]).map((r) => r.query)).toEqual([undefined, undefined]);
  });
});
