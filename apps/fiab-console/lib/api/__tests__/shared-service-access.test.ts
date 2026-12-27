/**
 * Who may change the deployment's shared Event Hubs, Service Bus, API
 * Management and Synapse services, through the real routes and clients. Only
 * the session, the item lookup, the item store, the domain role and the network
 * are stubs. A refused request sends nothing but the inventory list and asks
 * for no token beyond the one that list needs.
 *
 * What breaks a refused row: removing that route's access check.
 * What breaks an allowed row: a check that refuses the role that owns the page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: '00000000-0000-0000-0000-000000000001', LOOM_ADMIN_RG: 'rg-admin', LOOM_DLZ_RG: 'rg-dlz',
    LOOM_SYNAPSE_WORKSPACE: 'syn-a', LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_APIM_RG: 'rg-apim', LOOM_APIM_NAME: 'apim-a',
    LOOM_EVENTHUB_NAMESPACE: 'eh-a', LOOM_SERVICEBUS_NAMESPACE: 'sb-a', LOOM_KUSTO_CLUSTER_NAME: 'adx1',
    LOOM_DAB_PREVIEW_URL: 'https://dab.example',
    LOOM_KUSTO_RG: 'rg-dlz', LOOM_TENANT_ADMIN_OID: 'admin', LOOM_SYNAPSE_SPARK_POOL: 'spark1',
    LOOM_LOG_ANALYTICS_RESOURCE_ID: '/subscriptions/s/resourceGroups/r/providers/Microsoft.OperationalInsights/workspaces/law',
  });
  for (const k of ['LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_SYNAPSE_SUB', 'LOOM_SYNAPSE_RG',
    'LOOM_APIM_SUB', 'LOOM_IOTHUB_SUB', 'LOOM_IOTHUB_RG', 'LOOM_EVENTHUB_SUB', 'LOOM_EVENTHUB_RG', 'LOOM_SERVICEBUS_SUB', 'LOOM_SERVICEBUS_RG',
    'LOOM_DLZ_SUB', 'LOOM_KUSTO_SUB']) delete process.env[k];
  return {
    oid: 'user', dlz: false, tokens: 0, jobs: 1, sub: {} as Record<string, string>, apiPath: 'dab/d1',
    items: {} as Record<string, { canWrite: boolean; state: Record<string, any> }>,
    exists: new Set<string>(),
    /** An answer for one test: JSON, a response, or undefined for the default one. */
    reply: undefined as undefined | ((method: string, path: string, url: URL) => object | undefined),
  };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => { h.tokens++; return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; }; }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => { h.tokens++; return { token: 't' }; }; } }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com' }, exp: 9e9 } : null) }));
const doc = (key: string) => {
  const [itemType, id] = key.split('/');
  return { id, itemType, workspaceId: 'ws', displayName: id, state: structuredClone(h.items[key].state) };
};
vi.mock('@/lib/auth/item-access', () => ({
  // `user` holds every item, `viewer` may read them, `admin` may edit them, nobody else can open one.
  resolveItemAccessByOid: async (s: any, id: string, type: string) => {
    const it = h.items[`${type}/${id}`];
    if (s.claims.oid === 'viewer' && it) return { item: doc(`${type}/${id}`), role: 'x', via: 'workspace-acl', canWrite: false };
    if (s.claims.oid === 'admin' && it) return { item: doc(`${type}/${id}`), role: 'x', via: 'tenant-admin', canWrite: true };
    return it && s.claims.oid === 'user' ? { item: doc(`${type}/${id}`), role: 'x', via: 'workspace-acl', canWrite: it.canWrite } : null;
  },
}));
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async () => h.dlz }));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/azure/object-claims', async (orig) => ({ ...(await orig<object>()), withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => ({ busy: false, value: await work(async () => undefined) }) }));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
/** The item store: finds items by a recorded entity, reads and replaces one. */
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  tenantSettingsContainer: async () => ({ item: () => ({ delete: async () => ({}), read: async () => ({ resource: undefined }) }) }),
  workspacesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) }, item: (_id: string, tenantId: string) => ({ read: async () => ({ resource: ['other', 'viewer'].includes(tenantId) ? undefined : { tenantId } }) }) }),
  itemsContainer: async () => ({
    items: {
      query: (q: any) => ({
        fetchAll: async () => {
          const arg = (n: string) => q.parameters?.find((p: any) => p.name === n)?.value;
          const all = Object.keys(h.items).map(doc);
          if (arg('@e')) return { resources: all.filter((i) => i.state.sharedObjectsCreated?.includes(arg('@e'))) };
          if (arg('@p')) return { resources: all.filter((i) => i.state.provisioning?.secondaryIds?.pipelineName?.toLowerCase() === arg('@p')) };
          const types = (q.parameters ?? []).filter((p: any) => /^@t\d*$/.test(p.name)).map((p: any) => p.value);
          return { resources: all.filter((i) => i.id === arg('@id') && (!types.length || types.includes(i.itemType))) };
        },
      }),
    },
    item: (id: string) => {
      const key = Object.keys(h.items).find((k) => k.endsWith(`/${id}`))!;
      return {
        read: async () => ({ resource: doc(key) }),
        replace: async (next: any) => { h.items[key].state = next.state; return { resource: next }; },
        delete: async () => { delete h.items[key]; return {}; },
      };
    },
  }),
}));

const SUB = process.env.LOOM_SUBSCRIPTION_ID!;
const rid = (rg: string, type: string, name: string) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;
const INVENTORY = [rid('rg-dlz', 'Microsoft.ServiceBus/namespaces', 'sb-two'), rid('rg-dlz', 'Microsoft.Devices/IotHubs', 'iot-two')];

/** Requests other than the read-only inventory list, and the bodies of the changes among them. */
let sent: string[] = [];
let bodies: Record<string, any> = {};
let listed = 0;
const answer = async (url: unknown, init?: RequestInit) => {
  const u = new URL(String((url as Request)?.url ?? url));
  if (/\/resourceGroups\/[^/]+\/resources$/.test(u.pathname)) {
    listed++;
    const own = u.pathname.includes('/rg-dlz/');
    return Response.json({ value: own ? INVENTORY.map((id) => ({ id, name: id.split('/').pop(), type: id.split('/').slice(6, 8).join('/') })) : [] });
  }
  sent.push(`${init?.method ?? 'GET'} ${u.pathname}`);
  if (init?.method === 'PUT' || init?.method === 'PATCH') bodies[u.pathname.split('/').pop()!] = JSON.parse(String(init.body));
  const isGet = (init?.method ?? 'GET') === 'GET';
  const own = h.reply?.(init?.method ?? 'GET', u.pathname, u);
  if (own) return own instanceof Response ? own : Response.json(own);
  // A product named `open-…` asks for no approval; a subscription is for the product its name ends with.
  const apim = /\/service\/[^/]+\/(products|subscriptions|apis)\/([^/]+)$/.exec(u.pathname);
  if (isGet && apim?.[1] === 'products') return Response.json({ name: apim[2], properties: { state: 'published', approvalRequired: !apim[2].startsWith('open-') } });
  if (isGet && apim && !h.exists.has(apim[2])) return Response.json({}, { status: 404 });
  if (isGet && apim?.[1] === 'subscriptions') {
    return Response.json({ name: apim[2], properties: { scope: `/products/${/(open|closed)-\w+$/.exec(apim[2])?.[0]}`, state: 'submitted', ...h.sub } });
  }
  if (isGet && apim?.[1] === 'apis') return Response.json({ name: apim[2], properties: { path: h.apiPath } });
  const job = /\/api\/2\.1\/jobs\/get$/.test(u.pathname) ? u.searchParams.get('job_id') : null;
  if (job) return Response.json({ job_id: Number(job), settings: { name: job === '9' ? 'loom-dbt-dbt1' : 'j', tags: { loom_item_id: job === '7' ? 'dj' : 'another' } } });
  if (/\/jobs\/list$/.test(u.pathname)) {
    return Response.json({ jobs: [[8, 'another'], [7, 'dj']].slice(0, h.jobs).map(([job_id, owner]) => ({ job_id, settings: { name: 'loom-app-J', tags: { loom_item_id: owner } } })) });
  }
  if (/\/jobs\/create$/.test(u.pathname)) return Response.json({ job_id: 70 });
  if (/\/clusters\/list$/.test(u.pathname)) return Response.json({ clusters: [{ cluster_id: 'c-1', cluster_source: 'UI', state: 'RUNNING' }] });
  if (init?.method === 'POST' && /\/api\/2\.\d\/jobs\//.test(u.pathname)) bodies[u.pathname.split('/').pop()!] = JSON.parse(String(init.body));
  const named = /\/(eventhubs|queues|topics|notebooks|pipelines|datasets|dataflows|linkedservices|triggers|sqlScripts|kqlScripts|sparkJobDefinitions|integrationRuntimes)\/([^/]+)(\/getStatus)?$/.exec(u.pathname);
  if (isGet && named && ['pipelines', 'triggers'].includes(named[1]) && h.exists.has(named[2].toLowerCase())) {
    return Response.json({ name: named[2], properties: named[1] === 'pipelines' ? { activities: [] } : { type: 'ScheduleTrigger' } });
  }
  if (((init?.method ?? 'GET') === 'GET' || named?.[3]) && named && !h.exists.has(named[2].toLowerCase())) {
    return Response.json({ error: { code: 'NotFound' } }, { status: h.exists.has('*error*') ? 500 : 404 });
  }
  return Response.json({ value: [], name: 'n', id: 1, state: 'idle', properties: { targetBigDataPool: { referenceName: 'spark1' }, jobProperties: { file: 'abfss://c@lake.dfs.core.windows.net/a.py' }, gatewayUrl: 'https://gw.example', eventHubEndpoints: { events: { endpoint: 'sb://x.example/', path: 'p' } } } });
};
const fetchMock = vi.fn(answer);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  h.reply = undefined;
  sent = []; bodies = {}; h.sub = {}; h.apiPath = 'dab/d1'; h.oid = 'user'; h.dlz = false; h.tokens = 0; listed = 0;
  h.exists = new Set(['taken', 'orders', 'es-own', 'theirs', 'j1', 'p1', 'p0', 't1', 'ls1']);
  const synapse = ['pipeline:p1', 'dataset:d1', 'dataflow:f1', 'linkedservice:ls1', 'trigger:t1', 'sqlscript:s1', 'kqlscript:k1', 'sparkjob:j1', 'runtime:ir'];
  const receipt = (hub: string) => ({ provisioning: { secondaryIds: { eventHub: hub, ehId: `${rid('rg-dlz', 'Microsoft.EventHub/namespaces', 'eh-a')}/eventhubs/${hub}` } } });
  h.items = {
    'event-hubs-namespace/mine': { canWrite: true, state: { sharedObjectsCreated: ['hub:orders'] } },
    'event-hubs-namespace/viewer': { canWrite: false, state: { sharedObjectsCreated: ['hub:orders'] } },
    'eventstream/own-hub': { canWrite: true, state: receipt('es-own') },
    'eventstream/shared-hub': { canWrite: true, state: receipt('loom-ws-ws') },
    // Names a hub in editable state only: that is not ownership.
    'eventstream/claims': { canWrite: true, state: { transportHub: 'orders', sources: [{ eventHubName: 'orders' }] } },
    'service-bus-namespace/bus': { canWrite: true, state: { sharedObjectsCreated: ['bus:jobs', 'bus:news'] } },
    'data-pipeline/etl': { canWrite: true, state: { sharedObjectsCreated: synapse.map((s) => `synapse-${s}`) } },
    'data-pipeline/installed': { canWrite: true, state: { pipelineName: 'p0', provisioning: { secondaryIds: { backend: 'synapse', pipelineName: 'p0' } } } },
    // Names a pipeline in editable state only: that is not ownership.
    'data-pipeline/claims': { canWrite: true, state: { pipelineName: 'theirs' } },
    'synapse-notebook/nb': { canWrite: true, state: {} },
    'data-pipeline/shared': { canWrite: false, state: {} },
    'report/r1': { canWrite: true, state: {} },
    'apim-api/api1': { canWrite: true, state: {} },
    'apim-api/readonly': { canWrite: false, state: {} },
    'data-product/dp1': { canWrite: true, state: {} },
  };
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

interface Call { mod: () => Promise<Record<string, any>>; verb: string; query?: string; body?: unknown; params?: Record<string, string>; item?: string }
async function run(c: Call): Promise<Response> {

  const req = new NextRequest(`https://loom.test/api/x?${c.query ?? ''}`, {
    method: c.verb, headers: { 'content-type': 'application/json', ...(c.item ? { 'x-loom-item': c.item } : {}) },
    body: c.verb === 'GET' || c.verb === 'DELETE' ? undefined : JSON.stringify(c.body ?? {}),
  });
  return (await c.mod())[c.verb](req, { params: Promise.resolve(c.params ?? {}) });
}
async function refused(c: Call, status = 403) {
  h.tokens = 0;
  const r = await run(c);
  expect({ status: r.status, sent }).toEqual({ status, sent: [] });
  if (!listed) expect(h.tokens).toBe(0);
  const b = await r.json();
  if (status === 403) expect(`${b.reason ?? b.error}`.length).toBeGreaterThan(30);
}
async function reaches(c: Call, want?: string) {
  const r = await run(c);
  const text = await r.clone().text();
  const failed = r.status < 200 || r.status > 299 || /"ok":false/.test(text);
  expect({ status: r.status, failed: failed && text }).toEqual({ status: r.status, failed: false });
  if (want) expect(sent).toContain(want); else expect(sent.length).toBeGreaterThan(0);
  return r;
}

const EH = '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-dlz/providers/Microsoft.EventHub/namespaces/eh-a';

describe('settings of a whole shared service', () => {
  const ADMIN_ONLY: [string, Call][] = [
    ['Event Hubs network rules', { mod: () => import('@/app/api/eventhubs/network/route'), verb: 'PUT', body: { defaultAction: 'Allow' } }],
    ['Event Hubs private endpoint', { mod: () => import('@/app/api/eventhubs/private-endpoints/route'), verb: 'POST', body: { name: 'pe', action: 'approve' } }],
    ['Event Hubs geo-DR failover', { mod: () => import('@/app/api/eventhubs/geodr-actions/route'), verb: 'POST', body: { alias: 'a', action: 'failover' } }],
    ['Event Hubs schema group', { mod: () => import('@/app/api/eventhubs/schemagroups/route'), verb: 'DELETE', query: 'name=g' }],
    ['Event Hubs Capture', { mod: () => import('@/app/api/eventhubs/capture/route'), verb: 'PUT', body: { hub: 'orders', enabled: false } }],
    ['API Management SKU', { mod: () => import('@/app/api/apim/service/route'), verb: 'PATCH', body: { sku: 'Developer' } }],
    ['API Management backend', { mod: () => import('@/app/api/apim/backends/route'), verb: 'POST', body: { url: 'https://b.example' } }],
    ['API Management backend delete', { mod: () => import('@/app/api/apim/backends/route'), verb: 'DELETE', query: 'id=b' }],
    ['developer portal publish', { mod: () => import('@/app/api/apim/developer-portal/route'), verb: 'POST' }],
    ['subscription create', { mod: () => import('@/app/api/apim/subscriptions/route'), verb: 'POST', body: { displayName: 's' } }],
    ['subscription delete', { mod: () => import('@/app/api/apim/subscriptions/route'), verb: 'DELETE', query: 'id=s' }],
    ['subscription state', { mod: () => import('@/app/api/apim/subscriptions/[sid]/route'), verb: 'PATCH', body: { state: 'active' }, params: { sid: 's' } }],
    ['subscription keys', { mod: () => import('@/app/api/apim/subscriptions/[sid]/keys/route'), verb: 'GET', params: { sid: 's' } }],
    ['Synapse runtime keys', { mod: () => import('@/app/api/synapse/integration-runtimes/route'), verb: 'POST', body: { name: 'ir', action: 'authKeys' } }],
  ];
  it.each(ADMIN_ONLY)('%s needs a tenant admin, whatever item is open', async (_n, c) => {
    await refused({ ...c, item: 'event-hubs-namespace/mine' });
    await refused({ ...c, item: 'data-pipeline/etl' });
    h.oid = 'admin';
    await reaches(c);
  });
  it('no session is a 401 before anything is sent', async () => {
    h.oid = '';
    await refused(ADMIN_ONLY[0][1], 401);
    await refused({ mod: () => import('@/app/api/synapse/pipelines/route'), verb: 'DELETE', query: 'name=p' }, 401);
  });
});

describe('Synapse workspace objects', () => {
  const props = { type: 'AzureBlobFS', typeProperties: {} };
  const WRITES: [string, Call][] = [
    ['pipeline delete', { mod: () => import('@/app/api/synapse/pipelines/route'), verb: 'DELETE', query: 'name=p1' }],
    ['dataset delete', { mod: () => import('@/app/api/synapse/datasets/route'), verb: 'DELETE', query: 'name=d1' }],
    ['data flow delete', { mod: () => import('@/app/api/synapse/dataflows/route'), verb: 'DELETE', query: 'name=f1' }],
    ['linked service save', { mod: () => import('@/app/api/synapse/linkedservices/route'), verb: 'POST', body: { name: 'ls1', properties: props } }],

    ['trigger start', { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } }],
    ['SQL script delete', { mod: () => import('@/app/api/synapse/sqlscripts/route'), verb: 'DELETE', query: 'name=s1' }],
    ['KQL script delete', { mod: () => import('@/app/api/synapse/kqlscripts/route'), verb: 'DELETE', query: 'name=k1' }],
    ['Spark job delete', { mod: () => import('@/app/api/synapse/sparkjobdefinitions/route'), verb: 'DELETE', query: 'name=j1' }],
    ['Spark job run', { mod: () => import('@/app/api/synapse/sparkjobdefinitions/[name]/run/route'), verb: 'POST', params: { name: 'j1' } }],
    ['integration runtime stop', { mod: () => import('@/app/api/synapse/integration-runtimes/route'), verb: 'POST', body: { name: 'ir', action: 'stop' } }],
    ['integration runtime start', { mod: () => import('@/app/api/synapse/integration-runtimes/route'), verb: 'POST', body: { name: 'ir', action: 'start' } }],
    ['trigger stop', { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', body: { name: 't1', action: 'stop' } }],
    ['trigger delete', { mod: () => import('@/app/api/synapse/triggers/route'), verb: 'DELETE', query: 'name=t1' }],
  ];
  /** The same request on an object that no item records. */
  const onTheirs = (c: Call): Call => ({
    ...c,
    ...(c.query ? { query: 'name=theirs' } : {}),
    ...(c.body ? { body: { ...(c.body as object), name: 'theirs' } } : {}),
    ...(c.params ? { params: { name: 'theirs' } } : {}),
  });
  const PIPELINES = () => import('@/app/api/synapse/pipelines/route');

  it.each(WRITES)('%s needs write access to the item that created the object', async (_n, c) => {
    for (const oid of ['other', 'viewer']) {
      h.oid = oid;
      await refused(c);
      await refused({ ...c, item: 'data-pipeline/etl' });
    }
    h.oid = 'user';
    await reaches(c);
  });

  // Breaking input: let the owner of the script run it on a pool of the workspace.
  it('running a KQL script needs a tenant admin, also for the item that created the script', async () => {
    const c: Call = { mod: () => import('@/app/api/synapse/kqlscripts/[name]/run/route'), verb: 'POST', body: { query: 'T', pool: 'pool1', database: 'db' }, params: { name: 'k1' } };
    for (const oid of ['user', 'viewer', 'other']) {
      h.oid = oid;
      const r = await run({ ...c, item: 'data-pipeline/mine' });
      expect({ status: r.status, code: (await r.json()).code, sent, tokens: h.tokens }).toEqual({ status: 403, code: 'admin_only', sent: [], tokens: 0 });
    }
    h.oid = 'admin';
    await reaches(c);
  });

  // The caller's own item does not reach an object it did not create. Breaking
  // input: decide by the item in the request (`?item=` or the header) alone.
  it.each(WRITES.filter(([, c]) => !(c.body as any)?.properties))('%s: an item of the caller does not reach an unrecorded object', async (_n, c) => {
    const theirs = onTheirs(c);
    for (const item of ['synapse-notebook/nb', 'data-pipeline/etl', 'data-pipeline/claims']) {
      await refused({ ...theirs, item, query: `${theirs.query ?? ''}&item=${item}` });
    }
    h.oid = 'admin';
    await reaches(theirs);
  });

  it('creating records the object on the item, and a name in use is a 409', async () => {
    const save = (name: string, item = 'data-pipeline/installed'): Call =>
      ({ mod: PIPELINES, verb: 'POST', item, query: `item=${item}`, body: { name, properties: { activities: [] } } });
    await refused(save('fresh', 'report/r1'));
    const taken = await run(save('theirs'));
    expect(taken.status).toBe(409);
    expect((await taken.json()).code).toBe('already_exists');
    expect(sent).toEqual(['GET /pipelines/theirs']);
    sent = [];
    await reaches(save('Fresh'), 'PUT /pipelines/Fresh');
    expect(h.items['data-pipeline/installed'].state.sharedObjectsCreated).toEqual(['synapse-pipeline:fresh']);
    await reaches({ mod: PIPELINES, verb: 'DELETE', query: 'name=fresh' }, 'DELETE /pipelines/fresh');
    expect(h.items['data-pipeline/installed'].state.sharedObjectsCreated).toEqual([]);
  });
  it('an editor who saves without naming the item keeps its record', async () => {
    // Breaking input: drop the record for everyone, so the item loses what it has just written.
    h.items['data-pipeline/etl'].state.sharedObjectsCreated.push('synapse-pipeline:fresh');
    await reaches({ mod: PIPELINES, verb: 'POST', body: { name: 'fresh', properties: { activities: [] } } }, 'PUT /pipelines/fresh');
    expect(h.items['data-pipeline/etl'].state.sharedObjectsCreated).toContain('synapse-pipeline:fresh');
  });
  it('an object a tenant admin creates without an item belongs to no item', async () => {
    // Breaking inputs: keep an older record of the name; drop the record of an object that exists.
    const state = h.items['data-pipeline/etl'].state;
    state.sharedObjectsCreated.push('synapse-pipeline:fresh');
    h.oid = 'admin';
    for (const name of ['fresh', 'p1']) await reaches({ mod: PIPELINES, verb: 'POST', body: { name, properties: { activities: [] } } }, `PUT /pipelines/${name}`);
    expect(h.items['data-pipeline/etl'].state.sharedObjectsCreated).not.toContain('synapse-pipeline:fresh');
    expect(h.items['data-pipeline/etl'].state.sharedObjectsCreated).toContain('synapse-pipeline:p1');
  });

  it('an integration runtime that exists is not replaced; a new one is recorded', async () => {
    const IR = /\/integrationRuntimes\//;
    const save = (name: string): Call => ({
      mod: () => import('@/app/api/synapse/integration-runtimes/route'), verb: 'POST', item: 'data-pipeline/installed', body: { name, properties: { type: 'SelfHosted' } },
    });
    const taken = await run(save('theirs'));
    expect({ status: taken.status, puts: sent.filter((s) => s.startsWith('PUT') && IR.test(s)) }).toEqual({ status: 409, puts: [] });
    await run(save('fresh_ir'));
    expect(sent.filter((s) => s.startsWith('PUT') && IR.test(s))).toHaveLength(1);
    expect(h.items['data-pipeline/installed'].state.sharedObjectsCreated).toEqual(['synapse-runtime:fresh_ir']);
  });

  it('nothing is written when the name lookup fails', async () => {
    // Breaking input: treat a failed lookup as a free name.
    h.exists.add('*error*');
    const r = await run({ mod: PIPELINES, verb: 'POST', item: 'data-pipeline/etl', body: { name: 'fresh', properties: { activities: [] } } });
    expect(r.status).toBe(502);
    expect(sent).toEqual(['GET /pipelines/fresh']);
  });

  it('a trigger or pipeline cannot start a pipeline the caller may not run', async () => {
    const ref = (name: string) => ({ pipelineReference: { referenceName: name, type: 'PipelineReference' } });
    const trigger = (name: string): Call => ({
      mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', item: 'data-pipeline/etl',
      body: { name: 't9', properties: { type: 'ScheduleTrigger', pipelines: [ref(name)], typeProperties: {} } },
    });
    const parent = (name: string): Call => ({
      mod: PIPELINES, verb: 'POST', item: 'data-pipeline/etl',
      body: { name: 'p9', properties: { activities: [{ name: 'a', type: 'ExecutePipeline', typeProperties: { pipeline: { referenceName: name, type: 'PipelineReference' } } }] } },
    });
    for (const c of [trigger('theirs'), parent('theirs')]) {
      expect((await run(c)).status).toBe(403);
      expect(sent.filter((s) => !s.startsWith('GET'))).toEqual([]);
    }
    await reaches(trigger('p1'), 'PUT /triggers/t9');
    await reaches(parent('p1'), 'PUT /pipelines/p9');
  });

  const ITEM_PIPELINE: [string, Call][] = [
    ['run', { mod: () => import('@/app/api/items/synapse-pipeline/[id]/run/route'), verb: 'POST' }],
    ['delete', { mod: () => import('@/app/api/items/synapse-pipeline/[id]/route'), verb: 'DELETE' }],
  ];
  it.each(ITEM_PIPELINE)('%s through the item follows the owner of the bound pipeline', async (_n, c) => {
    await refused({ ...c, params: { id: 'claims' } });
    await reaches({ ...c, params: { id: 'installed' } });
  });
  it('saving through the item never replaces a pipeline of another owner', async () => {
    const put = (id: string): Call => ({ mod: () => import('@/app/api/items/synapse-pipeline/[id]/route'), verb: 'PUT', params: { id }, body: { properties: { activities: [] } } });
    expect((await run(put('claims'))).status).toBe(409);
    expect(sent.filter((s) => s.startsWith('PUT'))).toEqual([]);
    await reaches(put('installed'), 'PUT /pipelines/p0');
  });
  it('binding: an editor binds a pipeline of their own; a tenant admin gives an unowned one to the item', async () => {
    const bind = (id: string, pipelineName: string): Call => ({ mod: () => import('@/app/api/items/synapse-pipeline/[id]/bind/route'), verb: 'POST', params: { id }, body: { pipelineName } });
    await refused(bind('installed', 'theirs'));
    expect((await run(bind('claims', 'p1'))).status).toBe(200);
    h.oid = 'admin';
    expect((await run(bind('installed', 'theirs'))).status).toBe(200);
    expect(h.items['data-pipeline/installed'].state.sharedObjectsCreated).toEqual(['synapse-pipeline:theirs']);
    h.oid = 'user';
    await reaches({ ...ITEM_PIPELINE[0][1], params: { id: 'installed' } });
  });

  it('installing a notebook never replaces a notebook of another item, and removes only its own', async () => {
    // Breaking input: author under the display name without looking it up.
    const { notebookProvisioner } = await import('@/lib/install/provisioners/notebook');
    const { teardownItemBackend } = await import('@/lib/azure/resource-teardown');
    h.exists.add('payroll');
    const install = () => notebookProvisioner({
      session: {}, target: { mode: 'shared' }, cosmosItemId: 'nb', workspaceId: 'ws', displayName: 'Payroll', appId: 'a',
      content: { cells: [{ type: 'code', lang: 'pyspark', source: '1' }] },
    } as any);
    const puts = () => sent.filter((s) => s.startsWith('PUT'));
    const r = await install();
    expect(r.status).toBe('created');
    expect(puts()).toEqual(['PUT /notebooks/Payroll-nb']);
    h.items['synapse-notebook/nb'].state.provisioning = { status: 'created', secondaryIds: r.secondaryIds };
    // Installing again updates the item's own notebook.
    h.exists.add('payroll-nb');
    await install();
    expect(puts()).toEqual(['PUT /notebooks/Payroll-nb', 'PUT /notebooks/Payroll-nb']);
    const own = { ...doc('synapse-notebook/nb'), itemType: 'notebook' };
    const foreign = { ...own, id: 'mine', state: { provisioning: { status: 'created', secondaryIds: { backend: 'synapse', synapseNotebook: 'Payroll-nb' } } } };
    await teardownItemBackend(foreign as any, 't');
    expect(sent.filter((s) => s.startsWith('DELETE'))).toEqual([]);
    await teardownItemBackend(own as any, 't');
    expect(sent.filter((s) => s.startsWith('DELETE'))).toEqual(['DELETE /notebooks/Payroll-nb']);
  });

  const WORK: [string, Call][] = [
    ['linked service test', { mod: () => import('@/app/api/synapse/linkedservices/test/route'), verb: 'POST', body: { properties: props } }],
    ['notebook cell run', { mod: () => import('@/app/api/synapse/notebooks/[name]/run-cell/route'), verb: 'POST', body: { code: 'print(1)' }, params: { name: 'n' } }],
  ];
  it.each(WORK)('%s needs write access to the item it is done from', async (_n, c) => {
    await refused(c);
    await refused({ ...c, item: 'data-pipeline/shared' });
    await refused({ ...c, item: 'data-pipeline/unknown' });
    await refused({ ...c, item: 'report/r1' });
    h.reply = (_m, p) => (p.endsWith('/bigDataPools') ? { value: [{ name: 'spark1', properties: { provisioningState: 'Succeeded' } }] } : undefined);
    await reaches({ ...c, item: 'data-pipeline/etl' });
    // The catalog tile of a stored data pipeline.
    await reaches({ ...c, item: 'synapse-pipeline/etl' });
    // The list of pools is cached: leave it as the other tests expect it.
    (await import('@/lib/azure/spark-pool-resolver')).resetSparkPoolListCache();
    h.reply = undefined;
    await run({ ...c, item: 'data-pipeline/etl' });
  });
  it('a tenant admin needs no item, and lists stay open', async () => {
    await reaches({ mod: () => import('@/app/api/synapse/pipelines/route'), verb: 'GET' });
    h.oid = 'admin';
    await reaches(WRITES[0][1]);
  });
});

describe('APIs and products', () => {
  const api = (name: string): Call => ({ mod: () => import('@/app/api/items/apim-api/[id]/route'), verb: 'DELETE', params: { id: name } });
  const product = (name: string): Call => ({ mod: () => import('@/app/api/items/apim-product/[id]/route'), verb: 'DELETE', params: { id: name } });
  const RULES: [string, (name: string) => Call][] = [
    ['API delete', api],
    ['API save', (n) => ({ mod: () => import('@/app/api/items/apim-api/route'), verb: 'POST', body: { id: n, displayName: 'x', path: 'x' } })],
    ['API save from the navigator', (n) => ({ mod: () => import('@/app/api/apim/apis/route'), verb: 'POST', body: { id: n, displayName: 'x', path: 'x' } })],
    ['API delete from the navigator', (n) => ({ mod: () => import('@/app/api/apim/apis/route'), verb: 'DELETE', query: `id=${n}` })],
    ['API import', (n) => ({ mod: () => import('@/app/api/apim/import/route'), verb: 'POST', body: { apiId: n, path: 'x', value: '{}' } })],
    ['operation delete', (n) => ({ mod: () => import('@/app/api/items/apim-api/[id]/operations/route'), verb: 'DELETE', query: 'operationId=o', params: { id: n } })],
    ['revision create', (n) => ({ mod: () => import('@/app/api/items/apim-api/[id]/revisions/route'), verb: 'POST', body: { apiRevision: '2' }, params: { id: n } })],
  ];
  it.each(RULES)('%s needs the item that published the API', async (_n, call) => {
    await refused(call('petstore'));
    await refused(call('readonly'));
    await reaches(call('api1'));
    sent = [];
    h.oid = 'admin';
    await reaches(call('petstore'));
  });
  it('an item id reaches its API on the deployment gateway only', async () => {
    const { denyApimObjectAccess } = await import('@/lib/api/apim-access');
    const s = { claims: { oid: 'user' } } as any;
    const on = (q: string) => denyApimObjectAccess(new NextRequest(`https://loom.test/x${q}`), s, 'api', 'api1');
    expect(await on('')).toBeNull();
    expect((await on('?gateway=other'))?.status).toBe(403);
  });
  it('a product belongs to the data product that published it; an API id does not match a product', async () => {
    await refused(product('api1'));
    await reaches(product('dp1'));
  });
  it('linking an API to a product needs both', async () => {
    const link = (id: string, apiId: string): Call => ({ mod: () => import('@/app/api/items/apim-product/[id]/apis/route'), verb: 'POST', params: { id }, body: { apiId } });
    await refused(link('petshop', 'api1'));
    await refused(link('dp1', 'petstore'));
    await reaches(link('dp1', 'api1'));
  });
});

describe('marketplace subscriptions', () => {
  const LIST = () => import('@/app/api/marketplace/subscriptions/route');
  const ONE = () => import('@/app/api/marketplace/subscriptions/[sid]/route');
  const subscribe = (body: object): Call => ({ mod: LIST, verb: 'POST', body });
  const mine = async (name: string) => (await import('@/lib/api/marketplace-access')).ownSubscriptionId({ claims: { oid: 'user' } } as any, name);
  const uses = (sid: string): [string, Call][] => [
    ['keys', { mod: () => import('@/app/api/marketplace/subscriptions/[sid]/keys/route'), verb: 'POST', params: { sid } }],
    ['new keys', { mod: () => import('@/app/api/marketplace/subscriptions/[sid]/keys/regenerate/route'), verb: 'POST', params: { sid } }],
    ['rename', { mod: ONE, verb: 'PATCH', params: { sid }, body: { displayName: 'x' } }],
    ['suspend', { mod: ONE, verb: 'PATCH', params: { sid }, body: { state: 'suspended' } }],
    ['delete', { mod: ONE, verb: 'DELETE', params: { sid } }],
    ['test call', { mod: () => import('@/app/api/items/apim-api/[id]/test-call/route'), verb: 'POST', params: { id: 'api1' }, body: { subscriptionId: sid } }],
  ];

  it('a subscriber manages only their own; a tenant admin manages all', async () => {
    // Breaking inputs: drop the check from one route, or decide by the display name.
    const own = await mine('open-api'); h.exists.add(own); h.exists.add('api1');
    for (const [, c] of uses(own)) { sent = []; await reaches(c); }
    for (const sid of ['master', 'sub-open-api', own.replace('mkt-', 'mkt-0'), own.slice(0, 20)]) {
      sent = [];
      for (const [, c] of uses(sid)) await refused(c);
    }
    h.oid = 'other';
    sent = [];
    for (const [, c] of uses(own)) await refused(c);
    h.oid = 'admin';
    for (const [, c] of uses(own)) await reaches(c);
  });
  it('the list holds only the subscriber\'s own', async () => {
    const own = await mine('a');
    const names = async () => (await (await run({ mod: LIST, verb: 'GET' })).json()).subscriptions.map((s: any) => s.name);
    fetchMock.mockImplementation(async () => Response.json({ value: [{ name: own }, { name: 'sub-b' }] }));
    try {
      expect(await names()).toEqual([own]);
      h.oid = 'admin';
      expect(await names()).toEqual([own, 'sub-b']);
    } finally { fetchMock.mockImplementation(answer); }
  });
  it('the id and state of a new subscription are decided by the server', async () => {
    const closed = await mine('S');
    await reaches(subscribe({ product: 'closed-x', displayName: 'S', sid: 'sub-theirs', state: 'active' }));
    expect(Object.keys(bodies)).toEqual([closed]);
    expect(bodies[closed].properties.state).toBeUndefined();
    bodies = {};
    await reaches(subscribe({ product: 'open-x', displayName: 'T' }));
    expect(bodies[await mine('T')].properties.state).toBe('active');
    // The PUT would change a subscription that exists.
    h.exists.add(await mine('T'));
    bodies = {};
    expect((await run(subscribe({ product: 'closed-x', displayName: 'T' }))).status).toBe(409);
    expect(bodies).toEqual({});
    sent = [];
    await refused(subscribe({ allApis: true }));
    h.oid = 'admin';
    await reaches(subscribe({ allApis: true, sid: 'chosen', state: 'active' }));
    expect(bodies.chosen.properties.state).toBe('active');
  });
  it('a subscriber sets their own active only when the product needs no approval', async () => {
    const [open, closed] = [await mine('open-x'), await mine('closed-x')];
    h.exists.add(open); h.exists.add(closed);
    const activate = (sid: string): Call => ({ mod: ONE, verb: 'PATCH', params: { sid }, body: { state: 'active' } });
    expect((await run(activate(closed))).status).toBe(403);
    expect(bodies).toEqual({});
    await reaches(activate(open));
    expect(bodies[open].properties.state).toBe('active');
  });
  it('a subscriber resumes only what they suspended themselves', async () => {
    // Breaking inputs: activate from any state; let a second suspend replace the admin's comment.
    const sid = await mine('open-x');
    h.exists.add(sid);
    const set = (state: string): Call => ({ mod: ONE, verb: 'PATCH', params: { sid }, body: { state } });
    const comment = () => ({ state: bodies[sid].properties.state, stateComment: bodies[sid].properties.stateComment });
    h.oid = 'admin';
    await reaches(set('suspended'));
    h.sub = comment();
    h.oid = 'user'; bodies = {};
    for (const s of ['active', 'suspended']) expect((await run(set(s))).status).toBe(403);
    for (const s of ['suspended', 'cancelled', 'rejected', 'expired']) {
      h.sub = { state: s };
      for (const next of ['active', 'suspended']) expect((await run(set(next))).status).toBe(403);
    }
    expect(bodies).toEqual({});
    h.sub = { state: 'active' };
    await reaches(set('suspended'));
    h.sub = comment();
    await reaches(set('active'));
    expect(comment().state).toBe('active');
    // The comment of that resume does not cover a later suspension.
    h.sub = { ...comment(), state: 'suspended' };
    expect((await run(set('active'))).status).toBe(403);
  });
  it('a test call uses the all-access key for a tenant admin only', async () => {
    const call: Call = { mod: () => import('@/app/api/items/apim-api/[id]/test-call/route'), verb: 'POST', params: { id: 'api1' }, body: {} };
    h.exists.add('api1');
    const master = () => sent.filter((s) => s.includes('/subscriptions/master/'));
    await reaches(call);
    expect(master()).toEqual([]);
    h.oid = 'admin';
    await reaches(call);
    expect(master()).toHaveLength(1);
  });
});

describe('publishing a Data API builder API', () => {
  const publish = (id: string, body: object = {}): Call => ({ mod: () => import('@/app/api/dab/[id]/publish/route'), verb: 'POST', params: { id }, body });
  const puts = () => sent.filter((s) => s.startsWith('PUT ')).map((s) => s.replace(/.*\/service\/apim-a\//, ''));
  beforeEach(() => {
    h.items['data-api-builder/d1'] = { canWrite: true, state: {} };
    h.items['data-api-builder/d2'] = { canWrite: true, state: {} };
  });
  it('writes the API named after the item, whatever id the request names, and records it', async () => {
    await refused(publish('missing'), 404);
    h.oid = 'other';
    await refused(publish('d1'), 404);
    h.oid = 'user';
    expect((await run(publish('d1', { apiId: 'orders' }))).status).toBe(200);
    expect(puts()).toEqual(['apis/dab-d1']);
    expect(h.items['data-api-builder/d1'].state.sharedObjectsCreated).toEqual(['api:dab-d1']);
    // Publishing again updates it.
    h.exists.add('dab-d1');
    expect((await run(publish('d1'))).status).toBe(200);
    expect(puts()).toEqual(['apis/dab-d1', 'apis/dab-d1']);
  });
  it('an API the item did not create is left as it is until a tenant admin publishes', async () => {
    // Breaking input: import without the ownership check.
    h.exists.add('dab-d1');
    expect((await run(publish('d1'))).status).toBe(409);
    expect(puts()).toEqual([]);
    h.items['data-api-builder/d2'].state.sharedObjectsCreated = ['api:dab-d1'];
    h.oid = 'admin';
    expect((await run(publish('d1'))).status).toBe(409);
    h.items['data-api-builder/d2'].state.sharedObjectsCreated = [];
    expect((await run(publish('d1'))).status).toBe(200);
    expect(h.items['data-api-builder/d1'].state.sharedObjectsCreated).toEqual(['api:dab-d1']);
  });
  it('a product needs its own item, and the subscription is the caller\'s', async () => {
    const { ownSubscriptionId } = await import('@/lib/api/marketplace-access');
    await refused(publish('d1', { productId: 'petshop', subscriptionRequired: true }));
    expect((await run(publish('d1', { productId: 'dp1', subscriptionRequired: true }))).status).toBe(200);
    const sid = ownSubscriptionId({ claims: { oid: 'user' } } as any, 'dab-d1 dp1');
    expect(puts()).toEqual(['apis/dab-d1', 'products/dp1/apis/dab-d1', `subscriptions/${sid}`]);
    // An existing subscription is not written again.
    h.exists.add(sid); sent = [];
    expect((await run(publish('d1', { productId: 'dp1', subscriptionRequired: true }))).status).toBe(200);
    expect(puts()).not.toContain(`subscriptions/${sid}`);
  });
  it('the path stays below the item\'s own, and an existing API keeps its path', async () => {
    // Breaking inputs: import any path; move an existing API to the default path.
    for (const path of ['orders', 'dab/d2', 'dab/d10', 'dab/d1/../orders', 'dab/d1/', 'dab/d1/{x}']) {
      expect((await run(publish('d1', { path }))).status).toBe(400);
    }
    expect(puts()).toEqual([]);
    const pathOf = () => bodies['dab-d1'].properties.path;
    await run(publish('d1'));
    expect(pathOf()).toBe('dab/d1');
    await run(publish('d1', { path: 'dab/d1/v2' }));
    expect(pathOf()).toBe('dab/d1/v2');
    h.exists.add('dab-d1');
    h.apiPath = 'older/path';
    await run(publish('d1'));
    expect(pathOf()).toBe('older/path');
  });
  it('the OpenAPI document comes from the deployment\'s runtime', async () => {
    await refused(publish('d1', { restBasePath: '@elsewhere.example' }), 400);
  });
});

describe('Spark batch jobs and task flows', () => {
  it('a batch job needs edit access to the item it is sent from', async () => {
    const submit: Call = { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/submit/route'), verb: 'POST', params: { id: 'spark1' }, body: { name: 'n', file: 'f' } };
    h.items['synapse-spark-pool/sp'] = { canWrite: true, state: {} };
    await refused(submit);
    h.oid = 'viewer';
    await refused({ ...submit, item: 'synapse-spark-pool/sp' });
    h.oid = 'user';
    await reaches({ ...submit, item: 'synapse-spark-pool/sp' });
  });
  it('a task flow runs a Databricks job only when the job names the item as its owner', async () => {
    // Breaking input: run the id in editable state.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    const session = { claims: { oid: 'user' }, exp: 9e9 } as any;
    const launch = (jobId: unknown) => { h.items['databricks-job/dj'] = { canWrite: true, state: { jobId } }; return launchItemRun(doc('databricks-job/dj') as any, session); };
    const runs = () => sent.filter((s) => s.endsWith('/jobs/run-now'));
    await expect(launch(8)).rejects.toThrow(/did not run Databricks job 8/);
    await expect(launch('8')).rejects.toThrow(/did not run/);
    expect(runs()).toEqual([]);
    await launch(7);
    expect(runs()).toEqual(['POST /api/2.1/jobs/run-now']);
    // Without a `state.jobId`, the provisioning receipt names the job; its owner tag still decides.
    // Breaking inputs: refuse an item that has only a receipt; run the receipt's job unchecked.
    const receipt = (jobId: string) => { h.items['databricks-job/dj'] = { canWrite: true, state: { provisioning: { secondaryIds: { jobId } } } }; return launchItemRun(doc('databricks-job/dj') as any, session); };
    await expect(receipt('8')).rejects.toThrow(/did not run Databricks job 8/);
    await expect(receipt('')).rejects.toThrow(/not bound to a real job id/);
    expect(runs()).toHaveLength(1);
    await receipt('7');
    expect(runs()).toHaveLength(2);
    expect(bodies['run-now'].job_id).toBe(7);
  });
  it('a task flow runs a notebook only on a cluster the workspace may use', async () => {
    // Breaking input: run on the cluster id in editable state.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    const launch = (id: string) => { h.items['notebook/nb1'] = { canWrite: true, state: { code: 'x', databricksClusterId: id } }; return launchItemRun(doc('notebook/nb1') as any, { claims: { oid: 'user' }, exp: 9e9 } as any); };
    await expect(launch('job-cluster')).rejects.toThrow(/did not run the notebook on cluster job-cluster/);
    expect(sent.filter((s) => s.startsWith('POST'))).toEqual([]);
    await launch('c-1');
    expect(sent.some((s) => s.startsWith('POST'))).toBe(true);
  });
  it('a state set on the gateway page carries the comment that tells it from the subscriber\'s own', async () => {
    // Breaking input: send the state alone, which leaves an earlier comment of the subscriber in place.
    h.oid = 'admin';
    const { PATCH } = await import('@/app/api/apim/subscriptions/[sid]/route');
    const set = async (body: object) => {
      bodies = {};
      const res = await PATCH(new NextRequest('https://loom.test/x', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ sid: 'mkt-someone' }) } as any);
      expect(res.status).toBe(200);
      return bodies['mkt-someone'].properties;
    };
    expect(await set({ state: 'suspended' })).toEqual({ state: 'suspended', stateComment: 'Set to suspended in Loom' });
    expect(await set({ displayName: 'n' })).toEqual({ displayName: 'n' });
  });
  it('an asset materializes with a Databricks job of an item the caller can edit', async () => {
    // Breaking input: run the bound id without reading the job's owner tag.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    const { materializeAsset } = await import('@/lib/assets/materialize');
    h.items['databricks-job/dj'] = { canWrite: true, state: {} };
    const go = (oid: string, jobId: number) => materializeAsset({ claims: { oid }, exp: 9e9 } as any, { kind: 'databricks-job', jobId } as any, { assetKey: 'a' });
    const runs = () => sent.filter((s) => s.endsWith('/jobs/run-now')).length;
    expect((await go('user', 8)).detail).toMatch(/does not belong/);
    expect((await go('viewer', 7)).ok).toBe(false);
    expect(runs()).toBe(0);
    expect((await go('user', 7)).ok).toBe(true);
    expect((await go('admin', 8)).ok).toBe(true);
    expect(runs()).toBe(2);
  });
  it('a dbt item changes, runs and deletes only its own Databricks job', async () => {
    // Breaking input: use the id in editable state as it is.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    const { ownDbtJobId, runDbtOnDatabricks } = await import('@/lib/dbt/dbt-runner');
    expect([await ownDbtJobId('dbt1', 8), await ownDbtJobId('dbt1', 9), await ownDbtJobId('dbt2', 9)]).toEqual([undefined, 9, undefined]);
    const go = (existingJobId: number) => runDbtOnDatabricks({ itemId: 'dbt1', projectDir: '/p', clusterId: 'c', commands: [], existingJobId });
    expect((await go(8)).jobId).toBe(70);
    expect(bodies['run-now'].job_id).toBe(70);
    expect(bodies.reset).toBeUndefined();
    expect((await go(9)).jobId).toBe(9);
    expect(bodies.reset.job_id).toBe(9);
    const { DELETE } = await import('@/app/api/items/dbt-job/[id]/route');
    for (const [jobId, deleted] of [[8, undefined], [9, 9]]) {
      h.items['dbt-job/dbt1'] = { canWrite: true, state: { databricksJobId: jobId } };
      expect((await DELETE(new NextRequest('https://loom.test/x', { method: 'DELETE' }), { params: Promise.resolve({ id: 'dbt1' }) })).status).toBe(200);
      expect(bodies.delete?.job_id).toBe(deleted);
    }
  });
  it('installing a job item resets a job of the same name only when it is the item\'s own', async () => {
    // Breaking input: match by name alone.
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    const { databricksJobProvisioner } = await import('@/lib/install/provisioners/databricks-job');
    const install = () => databricksJobProvisioner({ appId: 'app', displayName: 'J', cosmosItemId: 'dj', content: { tasks: [{ name: 't' }] } } as any);
    h.jobs = 1;
    expect((await install()).secondaryIds?.jobId).toBe('70');
    expect(bodies.reset).toBeUndefined();
    h.jobs = 2;
    expect((await install()).secondaryIds?.jobId).toBe('7');
    expect(bodies.reset.job_id).toBe(7);
  }, 60_000);
  it('a task flow runs a pipeline in a factory a tenant admin connected', async () => {
    // Breaking input: run the named pipeline without looking at the item's factory.
    vi.stubEnv('LOOM_ADF_NAME', 'adf-a');
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    const launch = (oid: string, state: object) => { h.items['data-pipeline/dp'] = { canWrite: true, state }; return launchItemRun(doc('data-pipeline/dp') as any, { claims: { oid }, exp: 9e9 } as any); };
    await expect(launch('viewer', { adfPipelineName: 'n' })).rejects.toThrow(/did not run pipeline "n"/);
    await expect(launch('user', { pipelineName: 'n', factory: 'adf-far', factoryResourceGroup: 'rg-far', factorySubscriptionId: SUB })).rejects.toThrow(/connected/);
    expect(sent).toEqual([]);
    await launch('user', { adfPipelineName: 'n' });
    expect(sent.some((s) => /\/factories\/adf-a\/pipelines\/n\/createRun$/.test(s))).toBe(true);
  });
  it('a task flow runs a pipeline for a tenant admin known by group', async () => {
    // Breaking input: rebuild the session from the user id alone.
    vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', 'admins');
    const { launchItemRun } = await import('@/lib/taskflow/launch-item');
    h.items['synapse-pipeline/sy'] = { canWrite: true, state: { pipelineName: 'theirs' } };
    const session = (groups: string[]) => ({ claims: { oid: 'user', groups }, exp: 9e9 }) as any;
    await expect(launchItemRun(doc('synapse-pipeline/sy') as any, session([]))).rejects.toThrow(/does not belong/);
    expect(sent.filter((s) => s.startsWith('POST'))).toEqual([]);
    expect((await launchItemRun(doc('synapse-pipeline/sy') as any, session(['admins']))).detail).toBe('theirs');
    expect(sent).toContain('POST /pipelines/theirs/createRun');
  });
});

describe('event hubs, queues and topics', () => {
  it('a tenant admin who provisions an eventstream again records its hubs for the item', async () => {
    // Breaking input: allow the hub without recording it.
    const provision: Call = { mod: () => import('@/app/api/items/eventstream/[id]/provision/route'), verb: 'POST', params: { id: 'old' } };
    const topology = { sources: [{ kind: 'custom-app' }], sinks: [{ kind: 'custom-app' }], transforms: [{ kind: 'filter' }] };
    h.items['eventstream/old'] = { canWrite: true, state: { transportHub: 'legacy-hub', ...topology } };
    h.exists.add('legacy-hub'); h.exists.add('legacy-hub-out');
    const status = async () => (await run(provision)).status;
    expect(await status()).toBe(409);
    expect(h.items['eventstream/old'].state.sharedObjectsCreated).toBeUndefined();
    h.oid = 'admin';
    expect(await status()).toBe(200);
    expect(h.items['eventstream/old'].state.sharedObjectsCreated).toEqual(['hub:legacy-hub', 'hub:legacy-hub-out']);
    h.oid = 'user';
    expect(await status()).toBe(200);
  });
  it('a hub another item created stays with that item', async () => {
    const { ensureItemHub } = await import('@/lib/azure/created-objects');
    const { readEventHubsConfig } = await import('@/lib/azure/eventhubs-client');
    const adopt = (id: string) => ensureItemHub({ id, workspaceId: 'ws', state: {} }, readEventHubsConfig(), { name: 'orders' }, 'adopt');
    await adopt('claims');
    expect(h.items['eventstream/claims'].state.sharedObjectsCreated).toBeUndefined();
    expect(h.items['event-hubs-namespace/mine'].state.sharedObjectsCreated).toEqual(['hub:orders']);
  });
  const hubs = () => import('@/app/api/eventhubs/hubs/route');
  const explorer = () => import('@/app/api/eventhubs/data-explorer/route');
  const bus = () => import('@/app/api/items/service-bus-namespace/route');
  const USES: [string, Call, string][] = [
    ['hub delete', { mod: hubs, verb: 'DELETE', query: 'name=orders' }, `DELETE ${EH}/eventhubs/orders`],
    ['hub delete from the item', { mod: () => import('@/app/api/items/event-hubs-namespace/route'), verb: 'DELETE', query: 'hub=orders' }, `DELETE ${EH}/eventhubs/orders`],
    ['consumer group delete', { mod: () => import('@/app/api/eventhubs/consumergroups/route'), verb: 'DELETE', query: 'eventHub=orders&name=cg' }, `DELETE ${EH}/eventhubs/orders/consumergroups/cg`],
    ['event send', { mod: explorer, verb: 'POST', body: { op: 'send', hub: 'orders', events: [{ body: 'x' }] } }, 'POST /orders/messages'],
  ];
  it.each(USES)('%s needs write access to the item that created the hub', async (_n, c, want) => {
    for (const oid of ['other', 'viewer']) {
      h.oid = oid;
      await refused(c);
      await refused({ ...c, item: 'event-hubs-namespace/mine' });
    }
    h.oid = 'user';
    await reaches(c, want);
    sent = [];
    h.oid = 'admin';
    await reaches(c, want);
  });
  it('peeking needs read access to the owning item', async () => {
    const peek: Call = { mod: explorer, verb: 'GET', query: 'op=peek&hub=orders' };
    h.oid = 'other';
    await refused(peek);
    h.oid = 'viewer';
    expect((await run(peek)).status).toBe(501); // past the check: this runtime has no receiver
  });
  it('a hub in a receipt or in editable state is not one the item created; the shared hub allows a consumer group only', async () => {
    const del = (n: string): Call => ({ mod: hubs, verb: 'DELETE', query: `name=${n}` });
    const add: Call = { mod: () => import('@/app/api/eventhubs/consumergroups/route'), verb: 'POST', body: { eventHub: 'loom-ws-ws', name: 'cg' } };
    await refused({ ...del('loom-ws-ws'), item: 'eventstream/shared-hub' });
    await refused({ ...add, item: 'event-hubs-namespace/mine' });
    await refused({ ...del('es-own'), item: 'eventstream/own-hub' });
    h.items['event-hubs-namespace/mine'].state = {};
    h.items['event-hubs-namespace/viewer'].state = {};
    await refused({ ...del('orders'), item: 'eventstream/claims' });
    await reaches({ ...add, item: 'eventstream/shared-hub' }, `PUT ${EH}/eventhubs/loom-ws-ws/consumergroups/cg`);
  });

  const dedicate: Call = { mod: () => import('@/app/api/items/eventstream/[id]/dedicated-hub/route'), verb: 'POST', params: { id: 'taken' }, body: { dedicated: true } };
  it('an eventstream named like an existing hub does not take it over', async () => {
    // Breaking input: reuse an existing hub in the stand-up without checking its creator.
    h.items['eventstream/taken'] = { canWrite: true, state: {
      sources: [{ kind: 'custom-app', name: 's' }], sinks: [{ kind: 'eventhub', name: 'd' }], transportHub: 'loom-ws-ws',
      provisioning: { secondaryIds: { backend: 'eventhubs', eventHub: 'loom-ws-ws', shared: 'true' } },
    } };
    const r = await run(dedicate);
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('name_in_use');
    expect(sent.filter((s) => !s.startsWith('GET'))).toEqual([]);
    expect(h.items['eventstream/taken'].state.provisioning.secondaryIds.eventHub).toBe('loom-ws-ws');
    sent = [];
    await refused({ mod: hubs, verb: 'DELETE', query: 'name=taken&item=eventstream/taken', item: 'eventstream/taken' });
    // Positive: a free name is created, recorded and usable.
    h.exists.delete('taken');
    expect((await run(dedicate)).status).toBe(200);
    expect(h.items['eventstream/taken'].state.sharedObjectsCreated).toEqual(['hub:taken']);
    await reaches({ mod: hubs, verb: 'DELETE', query: 'name=taken' }, `DELETE ${EH}/eventhubs/taken`);
  });

  const source = (kind: string, id: string, eventHubName: string): Call => ({
    mod: () => import('@/app/api/items/eventstream/[id]/source/route'), verb: 'POST', params: { id }, body: { kind, config: { eventHubName, name: 's' } },
  });
  it.each(['eventhub', 'custom-app'])('a %s source uses only a hub the item may use, and never rewrites one that exists', async (kind) => {
    // Breaking input: PUT the hub named in `config`, or skip the check on it.
    h.items['eventstream/fresh'] = { canWrite: true, state: { provisioning: { dedicatedEventHub: true } } };
    const r = await run(source(kind, 'fresh', 'theirs'));
    expect(r.status).toBe(403);
    expect(sent.filter((s) => !s.startsWith('GET'))).toEqual([]);
    expect(JSON.stringify(await r.json())).not.toContain('SharedAccessKey');
    sent = [];
    // `orders` belongs to another item this user can edit: used as it is.
    expect((await run(source(kind, 'fresh', 'orders'))).status).toBe(200);
    expect(sent).not.toContain(`PUT ${EH}/eventhubs/orders`);
    sent = [];
    expect((await run(source(kind, 'fresh', 'brand-new'))).status).toBe(200);
    expect(sent).toContain(`PUT ${EH}/eventhubs/brand-new`);
    expect(h.items['eventstream/fresh'].state.sharedObjectsCreated).toEqual(['hub:brand-new']);
  });

  it('a mirror change feed needs access to the mirrored database', async () => {
    // Breaking input: read the mirror named in the source without looking it up.
    const cdf = (mirrorItemId: string, mirrorWorkspaceId = 'ws') => ({ kind: 'mirror-cdf', mirrorItemId, mirrorWorkspaceId, mirrorTables: ['dbo.t'] });
    const create = (c: object): Call => ({ mod: () => import('@/app/api/items/eventstream/[id]/source/route'), verb: 'POST', params: { id: 'cdf' }, body: { kind: 'mirror-cdf', config: c } });
    const drain: Call = { mod: () => import('@/app/api/items/eventstream/[id]/mirror-cdf/route'), verb: 'POST', params: { id: 'cdf' }, body: { action: 'drain' } };
    h.items['mirrored-database/mdb'] = { canWrite: true, state: {} };
    for (const c of [cdf('secret'), cdf('mdb', 'another-ws')]) {
      h.items['eventstream/cdf'] = { canWrite: true, state: { sources: [c] } };
      await refused(create(c));
      await refused(drain);
    }
    h.items['eventstream/cdf'] = { canWrite: true, state: { sources: [cdf('mdb')] } };
    expect((await run(create(cdf('mdb')))).status).not.toBe(403);
    expect((await run(drain)).status).not.toBe(403);
  });

  it('the events of a source are read and sent only on a hub the item may use', async () => {
    // Breaking input: follow `provisionedEndpoint.entityPath` without the check.
    const events = (verb: string, id: string): Call => ({ mod: () => import('@/app/api/items/eventstream/[id]/events/route'), verb, params: { id }, body: { events: [{ body: { a: 1 } }] } });
    const pointing = (entityPath: string) => ({ canWrite: true, state: { ...h.items['eventstream/own-hub'].state, sources: [{ kind: 'custom-app', provisionedEndpoint: { entityPath } }] } });
    h.items['eventstream/points'] = pointing('theirs');
    await refused(events('GET', 'points'));
    await refused(events('POST', 'points'));
    // An own hub from before Loom recorded creators keeps streaming.
    h.items['eventstream/legacy'] = pointing('es-own');
    await reaches(events('POST', 'legacy'), 'POST /es-own/messages');
  });
  it('creating records the hub on the item, deleting forgets it', async () => {
    const create = (name: string): Call => ({ mod: hubs, verb: 'POST', body: { name } });
    await refused(create('unowned'));
    await refused({ ...create('unowned'), item: 'event-hubs-namespace/viewer' });
    // A stale record of the name on another item is dropped by the create.
    h.items['eventstream/claims'].state.sharedObjectsCreated = ['hub:fresh'];
    h.exists.delete('fresh');
    await reaches({ ...create('Fresh'), item: 'event-hubs-namespace/mine' }, `PUT ${EH}/eventhubs/Fresh`);
    expect(h.items['event-hubs-namespace/mine'].state.sharedObjectsCreated).toEqual(['hub:orders', 'hub:fresh']);
    expect(h.items['eventstream/claims'].state.sharedObjectsCreated).toEqual([]);
    await reaches({ mod: hubs, verb: 'DELETE', query: 'name=Fresh', item: 'event-hubs-namespace/mine' });
    expect(h.items['event-hubs-namespace/mine'].state.sharedObjectsCreated).toEqual(['hub:orders']);
  });
  it('a hub a tenant admin creates without an item belongs to no item', async () => {
    // Breaking inputs: keep an older record of the name; drop the record of a hub that exists.
    h.items['eventstream/claims'].state.sharedObjectsCreated = ['hub:fresh'];
    h.oid = 'admin';
    for (const name of ['fresh', 'orders']) await reaches({ mod: hubs, verb: 'POST', body: { name } }, `PUT ${EH}/eventhubs/${name}`);
    expect(h.items['eventstream/claims'].state.sharedObjectsCreated).toEqual([]);
    expect(h.items['event-hubs-namespace/mine'].state.sharedObjectsCreated).toEqual(['hub:orders']);
  });
  it('a name in use is a 409 for an editor, and is not recorded', async () => {
    const r = await run({ mod: hubs, verb: 'POST', body: { name: 'TAKEN' }, item: 'event-hubs-namespace/mine' });
    expect(r.status).toBe(409);
    expect(sent.filter((s) => s.startsWith('PUT'))).toEqual([]);
    h.oid = 'admin';
    await reaches({ mod: hubs, verb: 'POST', body: { name: 'taken' }, item: 'event-hubs-namespace/mine' }, `PUT ${EH}/eventhubs/taken`);
    expect(h.items['event-hubs-namespace/mine'].state.sharedObjectsCreated).toEqual(['hub:orders']);
  });

  const DATA = () => import('@/app/api/items/service-bus-namespace/data-explorer/route');
  const BUS_USES: [string, Call][] = [
    ['queue delete', { mod: bus, verb: 'DELETE', query: 'queue=jobs' }],
    ['subscription delete', { mod: bus, verb: 'DELETE', query: 'topic=news&subscription=s' }],
    ['subscription create', { mod: bus, verb: 'POST', body: { action: 'create-subscription', topic: 'news', name: 's' } }],
    ['rule create', { mod: bus, verb: 'POST', body: { action: 'create-rule', topic: 'news', subscription: 's', name: 'r', sqlExpression: '1=1' } }],
    ['message send', { mod: DATA, verb: 'POST', body: { op: 'send', entity: 'jobs', body: 'x' } }],
    ['message peek', { mod: DATA, verb: 'POST', body: { op: 'peek', topic: 'news', subscription: 's' } }],
  ];
  it.each(BUS_USES)('%s needs the item that created the queue or topic', async (_n, c) => {
    h.oid = 'other';
    await refused(c);
    await refused({ ...c, item: 'service-bus-namespace/bus' });
    h.oid = 'user';
    await reaches(c);
  });
  it('forwarding and peeking cannot name another entity', async () => {
    const queue = (forwardTo: string): Call => ({ mod: bus, verb: 'POST', item: 'service-bus-namespace/bus', body: { action: 'create-queue', name: 'q', forwardTo } });
    await refused(queue('payroll'));
    await refused({ mod: DATA, verb: 'POST', item: 'service-bus-namespace/bus', body: { op: 'peek', topic: 'news', subscription: '../../payroll' } }, 400);
    await reaches(queue('jobs'));
  });
  const SAS: [string, Call][] = [
    ['Service Bus policy create', { mod: bus, verb: 'POST', body: { action: 'create-auth-rule', name: 'r', rights: ['Send'] } }],
    ['Service Bus policy delete', { mod: bus, verb: 'DELETE', query: 'authRule=r' }],
    ['Service Bus keys', { mod: bus, verb: 'POST', body: { action: 'list-keys', rule: 'r' } }],
    ['Service Bus key regenerate', { mod: bus, verb: 'POST', body: { action: 'regenerate-keys', rule: 'r', keyType: 'PrimaryKey' } }],
    ['Event Hubs policy list', { mod: () => import('@/app/api/eventhubs/authrules/route'), verb: 'GET' }],

    ['Event Hubs keys', { mod: () => import('@/app/api/eventhubs/authrules/[rule]/keys/route'), verb: 'POST', params: { rule: 'r' } }],
    ['Event Hubs key regenerate', { mod: () => import('@/app/api/eventhubs/authrules/[rule]/keys/regenerate/route'), verb: 'POST', params: { rule: 'r' }, body: { keyType: 'PrimaryKey' } }],
  ];
  it.each(SAS)('%s needs a tenant admin', async (_n, c) => {
    // Breaking input: accept the Scale role.
    h.dlz = true;
    await refused({ ...c, item: 'service-bus-namespace/bus' });
    h.oid = 'admin';
    await reaches(c);
  });
});

describe('compute state', () => {
  const POOL: [string, Call][] = [
    ['dedicated pool resume', { mod: () => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/resume/route'), verb: 'POST', params: { id: 'x' } }],
    ['dedicated pool pause', { mod: () => import('@/app/api/items/synapse-dedicated-sql-pool/[id]/state/route'), verb: 'POST', body: { action: 'pause' }, params: { id: 'x' } }],
    ['compute target start', { mod: () => import('@/app/api/loom/compute-targets/[id]/[verb]/route'), verb: 'POST', params: { id: 'dedicated-sql:pool1', verb: 'start' } }],
  ];
  it.each(POOL)('%s needs the Scale role', async (_n, c) => {
    await refused({ ...c, item: 'data-pipeline/etl' });
    h.dlz = true;
    await reaches(c);
  });
  it('the automatic resume used by jobs and installs needs no session', async () => {
    h.oid = '';
    const { resumePool } = await import('@/lib/azure/synapse-pool-arm');
    await resumePool();
    expect(sent.some((s) => s.startsWith('POST ') && s.endsWith('/resume'))).toBe(true);
  });
});

describe('resources named by a request', () => {
  const entities = (query: string): Call => ({ mod: () => import('@/app/api/azure/servicebus-entities/route'), verb: 'GET', query });
  const FOREIGN = rid('rg-other', 'Microsoft.ServiceBus/namespaces', 'sb-other');
  it('Service Bus entities: the deployment\'s namespaces, by id or name', async () => {
    await refused(entities(`namespaceId=${FOREIGN}`));
    await refused(entities(`namespace=sb-other&subscriptionId=${SUB}`));
    for (const q of [`namespaceId=${INVENTORY[0]}`, 'namespace=sb-two', 'namespace=sb-a']) { sent = []; await reaches(entities(q)); }
    h.oid = 'admin';
    await reaches(entities(`namespaceId=${FOREIGN}`));
  });
  it('deployment operations: the deployment\'s resource groups', async () => {
    const ops = (rg: string): Call => ({ mod: () => import('@/app/api/deployment-pipelines/arm/[name]/operations/route'), verb: 'GET', query: `rg=${rg}`, params: { name: 'd' } });
    await refused(ops('rg-other'));
    await reaches(ops('RG-DLZ'));
    sent = [];
    h.oid = 'admin';
    await reaches(ops('rg-other'));
  });
  it('a foreign resource is refused, an inventory resource and its children are not', async () => {
    const { denyForeignResource } = await import('@/lib/api/deployment-scope');
    const s = (oid: string) => ({ claims: { oid } }) as any;
    const iot = (rg: string, n: string) => rid(rg, 'Microsoft.Devices/IotHubs', n);
    expect((await denyForeignResource(s('user'), iot('rg-other', 'iot-two')))?.status).toBe(403);
    expect((await denyForeignResource(s('user'), 'not-an-id'))?.status).toBe(400);
    expect(await denyForeignResource(s('user'), iot('rg-dlz', 'iot-two'))).toBeNull();
    expect(await denyForeignResource(s('user'), `${EH}/eventhubs/x`, EH)).toBeNull();
    // A name that only starts like the configured one is another resource.
    expect((await denyForeignResource(s('user'), `${EH}-two/eventhubs/x`, EH))?.status).toBe(403);
    expect(await denyForeignResource(s('admin'), iot('rg-other', 'iot-two'))).toBeNull();
  });
});

/** Read-only calls that find out who owns a named object. */
const OWNER_READS = /^GET \/(api\/2\.1\/jobs\/get|api\/2\.0\/pipelines\/[^/]+|api\/2\.0\/sql\/warehouses\/[^/]+|subscriptions\/.*\/streamingjobs\/[^/]+)$/;
const routeAt = (path: string) => () => import(/* @vite-ignore */ join(__dirname, '../../../app/api', path, 'route.ts'));
/** Refused, and nothing was sent but the owner lookup. */
async function denied(c: Call, status = 403) {
  sent = [];
  const r = await run(c);
  expect({ status: r.status, sent: sent.filter((s) => !OWNER_READS.test(s)) }).toEqual({ status, sent: [] });
  const b = await r.json();
  expect(`${b.reason ?? b.error}`.length).toBeGreaterThan(20);
}
/** Allowed, and something was sent. */
async function works(c: Call) {
  sent = [];
  const r = await reaches(c);
  expect({ status: r.status, body: r.status === 200 || r.status === 202 ? '' : await r.clone().text() }).toMatchObject({ body: '' });
  return r;
}

describe('objects in the shared Databricks workspace', () => {
  const DBX = (path: string) => routeAt(`databricks/${path}`);
  const UC = (path: string) => DBX(`unity-catalog/${path}`);
  const OWN = ['dbx-job:5', 'dbx-pipeline:pl5', 'dbx-path:/Shared/own', 'dbx-model:own', 'dbx-schema:main.own', 'dbx-table:main.s.own', 'dbx-volume:main.s.own'];
  beforeEach(() => {
    vi.stubEnv('LOOM_DATABRICKS_HOSTNAME', 'adb-1.azuredatabricks.net');
    h.items['databricks-notebook/work'] = { canWrite: true, state: { sharedObjectsCreated: OWN } };
    h.items['databricks-notebook/readonly'] = { canWrite: false, state: {} };
    h.reply = (method, path) => {
      if (path === '/api/2.0/sql/statements') return { statement_id: 's', status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: [] } }, result: { data_array: [] } };
      if (path === '/api/2.0/sql/warehouses') return { warehouses: [{ id: 'w1', name: 'loom-default', state: 'RUNNING' }] };
      if (path === '/api/2.0/sql/warehouses/w1') return { id: 'w1', name: 'loom-default', state: 'RUNNING' };
      if (path === '/api/2.0/workspace/get-status') return { path: 'x', object_type: 'NOTEBOOK' };
      if (method === 'GET' && /^\/api\/2\.0\/pipelines\//.test(path)) return { pipeline_id: 'p', spec: { name: 'x' } };
      if (method === 'POST' && path === '/api/2.0/pipelines') return { pipeline_id: 'pl9' };
      if (path.startsWith('/api/2.0/fs/files/')) return new Response(null, { status: 204 });
      return undefined;
    };
  });

  const CHANGES: [string, (own: boolean) => Call][] = [
    ['job run', (o) => ({ mod: DBX('jobs'), verb: 'POST', body: { action: 'run', jobId: o ? 5 : 8 } })],
    ['job delete', (o) => ({ mod: DBX('jobs'), verb: 'DELETE', query: `jobId=${o ? 5 : 8}` })],
    ['pipeline start', (o) => ({ mod: DBX('pipelines'), verb: 'POST', body: { action: 'start', pipelineId: o ? 'pl5' : 'pl8' } })],
    ['pipeline delete', (o) => ({ mod: DBX('pipelines'), verb: 'DELETE', query: `pipelineId=${o ? 'pl5' : 'pl8'}` })],
    ['notebook delete', (o) => ({ mod: DBX('notebooks'), verb: 'DELETE', query: `path=/Shared/${o ? 'own' : 'OWN'}` })],
    ['model delete', (o) => ({ mod: DBX('mlflow/models'), verb: 'DELETE', query: `name=${o ? 'own' : 'x'}` })],
    ['schema edit', (o) => ({ mod: UC('schemas'), verb: 'PATCH', body: { full_name: o ? 'main.own' : 'main.x', comment: 'c' } })],
    ['schema delete', (o) => ({ mod: UC('schemas'), verb: 'DELETE', query: `full_name=${o ? 'main.own' : 'main.x'}` })],
    ['table edit', (o) => ({ mod: UC('tables'), verb: 'PATCH', body: { full_name: o ? 'main.s.own' : 'main.s.x', comment: 'c' } })],
    ['table delete', (o) => ({ mod: UC('tables'), verb: 'DELETE', query: `full_name=${o ? 'main.s.own' : 'main.s.x'}` })],
    ['online table delete', (o) => ({ mod: UC('online-tables'), verb: 'DELETE', query: `name=${o ? 'main.s.own' : 'main.s.x'}` })],
    ['metric view delete', (o) => ({ mod: UC('metric-views'), verb: 'POST', body: { action: 'drop', catalog: 'main', schema: 's', name: o ? 'own' : 'x' } })],
    ['table tags', (o) => ({ mod: UC('tags'), verb: 'POST', body: { catalog: 'main', schema: 's', name: o ? 'own' : 'x', kind: 'TABLE', tags: [{ key: 'k', value: 'v' }] } })],
    ['volume tags', (o) => ({ mod: UC('tags'), verb: 'POST', body: { catalog: 'main', schema: 's', name: o ? 'own' : 'x', kind: 'VOLUME', tags: [{ key: 'k', value: 'v' }] } })],
    ['volume delete', (o) => ({ mod: UC('volumes'), verb: 'DELETE', query: `full_name=${o ? 'main.s.own' : 'main.s.x'}` })],
  ];
  it.each(CHANGES)('%s needs write access to the item that created the object', async (_n, call) => {
    // Breaking inputs: check only that an item is open; take the name from the request as proof.
    const item = 'databricks-notebook/work';
    h.dlz = true;
    await denied({ ...call(false), item });
    h.oid = 'viewer';
    await denied({ ...call(true), item });
    h.oid = 'user';
    await works({ ...call(true), item });
    h.items['databricks-notebook/work'].state.sharedObjectsCreated = OWN;
    h.oid = 'admin';
    await works(call(false));
  });

  const COLS = [{ name: 'id', type_name: 'INT' }];
  const CREATES: [string, Call, string][] = [
    ['job', { mod: DBX('jobs'), verb: 'POST', body: { name: 'J', notebookPath: '/Shared/own', tasks: [{ task_key: 't', notebook_task: { notebook_path: '/Shared/own' } }] } }, 'dbx-job:70'],
    ['pipeline', { mod: DBX('pipelines'), verb: 'POST', body: { name: 'P', notebookPath: '/Shared/own' } }, 'dbx-pipeline:pl9'],
    ['notebook', { mod: DBX('notebooks'), verb: 'POST', body: { name: 'New', path: '/Shared' } }, 'dbx-path:/Shared/New'],
    ['experiment', { mod: DBX('mlflow/experiments'), verb: 'POST', body: { name: '/Shared/E' } }, 'dbx-experiment:/Shared/E'],
    ['model', { mod: DBX('mlflow/models'), verb: 'POST', body: { name: 'M' } }, 'dbx-model:M'],
    ['schema', { mod: UC('schemas'), verb: 'POST', body: { name: 'N', catalog_name: 'main' } }, 'dbx-schema:main.n'],
    ['table', { mod: UC('tables'), verb: 'POST', body: { name: 'n', catalog_name: 'main', schema_name: 's', columns: COLS } }, 'dbx-table:main.s.n'],
    ['table by DDL', { mod: UC('tables'), verb: 'POST', body: { mode: 'ddl', warehouse_id: 'w1', name: 'n', catalog_name: 'main', schema_name: 's', columns: COLS } }, 'dbx-table:main.s.n'],
    ['volume', { mod: UC('volumes'), verb: 'POST', body: { name: 'n', catalog_name: 'main', schema_name: 's' } }, 'dbx-volume:main.s.n'],
    ['metric view', { mod: UC('metric-views'), verb: 'POST', body: { action: 'create', params: { catalog: 'main', schema: 'own', name: 'mv', spec: { source: 'main.s.own', dimensions: [], measures: [{ name: 'n', aggregation: 'COUNT' }] } } } }, 'dbx-table:main.own.mv'],
  ];
  it.each(CREATES)('a new %s needs a Databricks item, which then owns it', async (_n, call, ref) => {
    h.dlz = true;
    await denied(call);
    for (const item of ['databricks-notebook/readonly', 'databricks-notebook/unknown', 'report/r1']) await denied({ ...call, item });
    await works({ ...call, item: 'databricks-notebook/work' });
    expect(h.items['databricks-notebook/work'].state.sharedObjectsCreated).toEqual([...OWN, ref]);
    // Breaking input: keep the older record, so its item owns what the admin creates now.
    h.oid = 'admin';
    await works(call);
    expect(h.items['databricks-notebook/work'].state.sharedObjectsCreated).toEqual(OWN);
  });
  it('a metric view is also built, previewed and queried from a semantic model', async () => {
    // Breaking inputs: leave the type out; accept it on every Databricks route.
    const model = ['dbx-table:main.s.own', 'dbx-schema:main.own'];
    h.items['semantic-model/sm'] = { canWrite: true, state: { sharedObjectsCreated: model } };
    h.items['semantic-model/shown'] = { canWrite: false, state: { sharedObjectsCreated: model } };
    const params = (CREATES[9][1].body as any).params;
    const call = (body: object, item = 'semantic-model/sm'): Call => ({ mod: UC('metric-views'), verb: 'POST', body, item });
    const query = { action: 'query', catalog: 'main', schema: 'own', name: 'mv', measures: ['n'] };
    for (const body of [{ action: 'create', params }, query]) await denied(call(body, 'semantic-model/shown'));
    expect((await run(call({ action: 'create', preview: true, params }))).status).toBe(200);
    await works(call({ action: 'create', params }));
    expect(h.items['semantic-model/sm'].state.sharedObjectsCreated).toEqual([...model, 'dbx-table:main.own.mv']);
    await works(call(query));
    for (const [name, c] of CREATES) if (name !== 'metric view') await denied({ ...c, item: 'semantic-model/sm' });
  });
  it('a job without a record belongs to the item in its owner tag', async () => {
    // Breaking inputs: ignore the tag; accept read access to the item it names.
    h.items['databricks-job/dj'] = { canWrite: true, state: {} };
    const start: Call = { mod: DBX('jobs'), verb: 'POST', body: { action: 'run', jobId: 7 } };
    h.oid = 'viewer';
    await denied(start);
    h.oid = 'user';
    await works(start);
  });
  it('a deleted object leaves the item\'s record', async () => {
    // Breaking input: keep the record, so the item owns the next object of that name.
    await works({ mod: UC('volumes'), verb: 'DELETE', query: 'full_name=main.s.own' });
    expect(h.items['databricks-notebook/work'].state.sharedObjectsCreated).toEqual(OWN.filter((r) => r !== 'dbx-volume:main.s.own'));
  });
  it('a pipeline does not run a notebook of another owner', async () => {
    const create = (notebookPath: string): Call => ({ mod: DBX('pipelines'), verb: 'POST', item: 'databricks-notebook/work', body: { name: 'P', notebookPath } });
    expect((await run(create('/Shared/theirs'))).status).toBe(403);
    expect(sent.some((s) => s === 'POST /api/2.0/pipelines')).toBe(false);
    await works(create('/Shared/own'));
    // Breaking input: check the clean path and send the one in the request.
    h.items['databricks-notebook/work'].state.sharedObjectsCreated = OWN;
    await works(create('/Shared/./own'));
    const create2 = fetchMock.mock.calls.filter(([u, i]) => i?.method === 'POST' && new URL(String(u)).pathname === '/api/2.0/pipelines').at(-1)!;
    expect(JSON.parse(String(create2[1]!.body)).libraries).toEqual([{ notebook: { path: '/Shared/own' } }]);
  });
  it('a new folder needs a Databricks item', async () => {
    // Breaking input: any signed-in user.
    const mkdirs: Call = { mod: DBX('notebooks'), verb: 'POST', body: { mkdirs: true, path: '/Shared/f' } };
    await denied(mkdirs);
    await works({ ...mkdirs, item: 'databricks-notebook/work' });
  });
  it('a file is staged only in a volume of the item', async () => {
    const load = (volume: string): Call => ({
      mod: UC('tables'), verb: 'POST', item: 'databricks-notebook/work',
      body: { mode: 'from_file', name: 'n', catalog_name: 'main', schema_name: 's', volume, file_name: 'a.csv', content: '1', warehouse_id: 'w1' },
    });
    await denied(load('main.s.x'));
    await works(load('main.s.own'));
  });
  it('replacing a metric view needs access to the one that exists', async () => {
    const statements: string[] = [];
    fetchMock.mockImplementation(async (url, init) => { if (init?.body && String(init.body).includes('VIEW')) statements.push(JSON.parse(String(init.body)).statement); return answer(url, init); });
    try {
      const create = (name: string): Call => ({ ...CREATES[9][1], item: 'databricks-notebook/work', body: { action: 'create', params: { ...(CREATES[9][1].body as any).params, name, orReplace: true } } });
      await run(create('x'));
      h.items['databricks-notebook/work'].state.sharedObjectsCreated = [...OWN, 'dbx-table:main.own.mine'];
      await run(create('mine'));
    } finally { fetchMock.mockImplementation(answer); }
    expect(statements.map((s) => s.startsWith('CREATE OR REPLACE'))).toEqual([false, true]);
    // Breaking input: drop the owner's record when a tenant admin replaces the view.
    h.items['databricks-notebook/work'].state.sharedObjectsCreated = OWN;
    h.oid = 'admin';
    await works({ ...CREATES[9][1], body: { action: 'create', params: { ...(CREATES[9][1].body as any).params, name: 'own', orReplace: true } } });
    expect(h.items['databricks-notebook/work'].state.sharedObjectsCreated).toEqual(OWN);
  });

  const item = 'databricks-notebook/work';
  const ADMIN_CALLS: [string, Call][] = [
    ['schema storage', { mod: UC('schemas'), verb: 'POST', body: { name: 'n', catalog_name: 'main', storage_root: 'abfss://c@a/x' } }],
    ['schema owner', { mod: UC('schemas'), verb: 'PATCH', body: { full_name: 'main.own', owner: 'me' } }],
    ['schema rename', { mod: UC('schemas'), verb: 'PATCH', body: { full_name: 'main.own', new_name: 'b' } }],
    ['schema delete with its contents', { mod: UC('schemas'), verb: 'DELETE', query: 'full_name=main.own&force=true' }],
    ['folder delete with its contents', { mod: DBX('notebooks'), verb: 'DELETE', query: 'path=/Shared/own&recursive=true' }],
    ['external table', { mod: UC('tables'), verb: 'POST', body: { name: 'n', catalog_name: 'main', schema_name: 's', columns: COLS, table_type: 'EXTERNAL', storage_location: 'abfss://c@a/x' } }],
    ['table owner', { mod: UC('tables'), verb: 'PATCH', body: { full_name: 'main.s.own', owner: 'me' } }],
    ['external volume', { mod: UC('volumes'), verb: 'POST', body: { name: 'n', catalog_name: 'main', schema_name: 's', volume_type: 'EXTERNAL', storage_location: 'abfss://c@a/x' } }],
    ['experiment storage', { mod: DBX('mlflow/experiments'), verb: 'POST', body: { name: '/Shared/E', artifact_location: 'abfss://c@a/x' } }],
    ['catalog tags', { mod: UC('tags'), verb: 'POST', body: { catalog: 'main', name: 'main', kind: 'CATALOG', tags: [{ key: 'k', value: 'v' }] } }],
    ['Git folder create', { mod: DBX('repos'), verb: 'POST', body: { url: 'https://git.example/r', provider: 'gitHub' } }],
    ['Git folder delete', { mod: DBX('repos'), verb: 'DELETE', query: 'id=5' }],
    ['catalog create', { mod: UC('catalogs'), verb: 'POST', body: { name: 'c' } }],
    ['catalog edit', { mod: UC('catalogs'), verb: 'PATCH', body: { name: 'c', comment: 'x' } }],
    ['catalog delete', { mod: UC('catalogs'), verb: 'DELETE', query: 'name=c' }],
    ['workspace bindings', { mod: UC('bindings'), verb: 'PATCH', body: { securable_type: 'catalog', securable_name: 'c', add: [{ workspace_id: 5 }] } }],
    ['isolation mode', { mod: UC('bindings'), verb: 'POST', body: { securable_name: 'c', isolation_mode: 'OPEN' } }],
    ['external location create', { mod: UC('external-locations'), verb: 'POST', body: { name: 'l', url: 'abfss://c@a/x', credential_name: 'c' } }],
    ['external location edit', { mod: UC('external-locations'), verb: 'PATCH', body: { name: 'l', comment: 'x' } }],
    ['external location delete', { mod: UC('external-locations'), verb: 'DELETE', query: 'name=l' }],
    ['function delete', { mod: UC('functions'), verb: 'DELETE', query: 'full_name=main.s.f' }],
    ['connection delete', { mod: UC('connections'), verb: 'DELETE', query: 'name=c' }],
    ['connection create', { mod: UC('connections'), verb: 'POST', body: { action: 'create-foreign-catalog', name: 'n', connection: 'c', database: 'd' } }],
    ['governed tags', { mod: UC('governed-tags'), verb: 'POST', body: { action: 'create', key: 'k' } }],
  ];
  it.each(ADMIN_CALLS)('%s needs a tenant admin, whatever item is open', async (_n, call) => {
    h.dlz = true;
    await denied({ ...call, item });
    h.oid = 'admin';
    await works(call);
  });
  // These answer before the client is reached without a full body: the role is what is checked.
  it.each([
    ['clean rooms', UC('clean-rooms'), 'POST'], ['access policies', UC('policies'), 'POST'],
    ['storage tokens', UC('temporary-credentials'), 'POST'],
    ['storage credential create', UC('storage-credentials'), 'POST'], ['storage credential edit', UC('storage-credentials'), 'PATCH'],
    ['storage credential delete', UC('storage-credentials'), 'DELETE'],
  ])('%s need a tenant admin', async (_n, mod, verb) => {
    h.dlz = true;
    await denied({ mod, verb, item });
    h.oid = 'admin';
    expect((await run({ mod, verb })).status).not.toBe(403);
  });

  const CLUSTER = { cluster_name: 'c', name: 'c', node_type_id: 'n', spark_version: 's' };
  const ITEM = (path: string) => routeAt(`items/${path}`);
  const SCALE: [string, Call][] = [
    ['cluster start', { mod: DBX('clusters'), verb: 'POST', body: { action: 'start', clusterId: 'c-1' } }],
    ['cluster create', { mod: DBX('clusters'), verb: 'POST', body: CLUSTER }],
    ['cluster delete', { mod: DBX('clusters'), verb: 'DELETE', query: 'clusterId=c-1' }],
    ['cluster item create', { mod: ITEM('databricks-cluster'), verb: 'POST', body: { spec: CLUSTER } }],
    ['cluster item edit', { mod: ITEM('databricks-cluster/[id]'), verb: 'PATCH', query: 'clusterId=c-1', body: { spec: CLUSTER } }],
    ['cluster item delete', { mod: ITEM('databricks-cluster/[id]'), verb: 'DELETE', query: 'clusterId=c-1' }],
    ['cluster item state', { mod: ITEM('databricks-cluster/[id]/state'), verb: 'POST', query: 'clusterId=c-1', body: { action: 'stop' } }],
    ['cluster libraries', { mod: ITEM('databricks-cluster/[id]/libraries'), verb: 'POST', body: { clusterId: 'c-1', libraries: [{ pypi: { package: 'x' } }] } }],
    ['warehouse stop', { mod: DBX('warehouses'), verb: 'POST', body: { action: 'stop', id: 'w1', warehouseId: 'w1' } }],
    ['warehouse create', { mod: DBX('warehouses'), verb: 'POST', body: { name: 'w', cluster_size: 'Small' } }],
    ['warehouse delete', { mod: DBX('warehouses'), verb: 'DELETE', query: 'id=w1&warehouseId=w1' }],
    ['serving endpoint create', { mod: DBX('serving-endpoints'), verb: 'POST', body: { name: 'e', model_name: 'own', model_version: '1' } }],
    ['serving endpoint delete', { mod: DBX('serving-endpoints'), verb: 'DELETE', query: 'name=e' }],
  ];
  it.each(SCALE)('%s needs the Scale role', async (_n, call) => {
    await denied({ ...call, item });
    h.dlz = true;
    await works(call);
  });
  it.each(['edit', 'start', 'state', 'delete'])('warehouse %s from an item: the linked item or the Scale role', async (action) => {
    // Breaking input: change whichever warehouse id the request names.
    h.items['databricks-sql-warehouse/wh'] = { canWrite: true, state: {} };
    h.items['databricks-sql-warehouse/other'] = { canWrite: false, state: {} };
    let owner = 'other';
    let name = 'x';
    const before = h.reply!;
    h.reply = (m, p, u) => (m === 'GET' && p === '/api/2.0/sql/warehouses/w9'
      ? { id: 'w9', name, state: 'STOPPED', tags: { custom_tags: [{ key: 'loom_item_id', value: owner }] } } : before(m, p, u));
    const call: Call = { mod: ITEM(`databricks-sql-warehouse/[id]/${action}`), verb: 'POST', params: { id: 'wh' }, query: 'warehouseId=w9', body: { action: 'stop', warehouseId: 'w9', cluster_size: 'Small' } };
    await denied(call);
    owner = 'wh';
    await works(call);
    // The deployment's own shared warehouse is nobody's, whatever its tag says.
    name = 'loom-default';
    await denied(call);
    h.dlz = true;
    await works(call);
  });
  it('a new dedicated pool from a warehouse item in Government takes the Scale role', async () => {
    // Breaking input: write access to the item alone.
    vi.stubEnv('LOOM_CLOUD', 'GCC-High');
    h.items['databricks-sql-warehouse/wh'] = { canWrite: true, state: {} };
    const create: Call = { mod: ITEM('databricks-sql-warehouse/[id]/create'), verb: 'POST', params: { id: 'wh' }, body: { name: 'pool_x', gov_sku: 'DW100c' } };
    await denied(create);
    h.dlz = true;
    await run(create);
    expect(sent.some((s) => s.startsWith('PUT') && s.endsWith('/sqlPools/pool_x'))).toBe(true);
  });
  it('a new cluster on the compute page takes the Scale role', async () => {
    // Breaking input: any signed-in user.
    const create: Call = { mod: routeAt('loom/compute-targets'), verb: 'POST', body: { kind: 'databricks-cluster', cluster_name: 'c', spark_version: '15.4.x-scala2.12', node_type_id: 'n', num_workers: 1 } };
    await denied(create);
    h.dlz = true;
    await works(create);
    expect(sent.some((s) => s.startsWith('POST') && s.endsWith('/clusters/create'))).toBe(true);
  });
  it('installing a notebook imports it into the item\'s own folder', async () => {
    // Breaking input: a folder that items share.
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', '');
    const { notebookProvisioner } = await import('@/lib/install/provisioners/notebook');
    const imported: string[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      if (/\/workspace\/import$/.test(new URL(String(url)).pathname)) imported.push(JSON.parse(String(init?.body)).path);
      return answer(url, init);
    });
    try {
      for (const cosmosItemId of ['work', 'readonly']) {
        await notebookProvisioner({
          session: {}, target: { mode: 'shared' }, cosmosItemId, workspaceId: 'ws', displayName: 'Payroll', appId: 'a',
          content: { cells: [{ type: 'code', lang: 'pyspark', source: '1' }] },
        } as any);
      }
    } finally { fetchMock.mockImplementation(answer); }
    expect(imported).toEqual(['/Shared/loom-notebooks/work/Payroll', '/Shared/loom-notebooks/readonly/Payroll']);
  });
  it('lists stay open to a signed-in user', async () => {
    h.oid = 'other';
    for (const mod of ['jobs', 'pipelines', 'mlflow/models', 'repos', 'warehouses', 'serving-endpoints']) await works({ mod: DBX(mod), verb: 'GET' });
  });
});

describe('Stream Analytics jobs', () => {
  const JOB = (path: string) => routeAt(`items/stream-analytics-job/[name]/${path}`);
  const hub = (eventHubName: string) => ({ name: 'n', inputType: 'Stream', datasourceType: 'Microsoft.EventHub/EventHub', serialization: 'Json', eventHubName });
  const ASA: [string, (name: string) => Call][] = [
    ['input save', (name) => ({ mod: JOB('inputs'), verb: 'PUT', params: { name }, body: { ...hub('es-own'), sharedAccessPolicyKey: 'own-key' } })],
    ['input delete', (name) => ({ mod: JOB('inputs'), verb: 'DELETE', params: { name }, query: 'inputName=i' })],
    ['output save', (name) => ({ mod: JOB('outputs'), verb: 'PUT', params: { name }, body: { name: 'o', datasourceType: 'Microsoft.Storage/Blob', storageAccount: 'acct1', storageAccountKey: 'own-key', container: 'c' } })],
    ['output delete', (name) => ({ mod: JOB('outputs'), verb: 'DELETE', params: { name }, query: 'outputName=o' })],
    ['query save', (name) => ({ mod: JOB('query'), verb: 'PUT', params: { name }, body: { query: 'SELECT 1' } })],
    ['query test', (name) => ({ mod: JOB('test'), verb: 'POST', params: { name }, body: { mode: 'run', query: 'SELECT 1', sampleInput: [] } })],
  ];
  let tag: string | undefined;
  beforeEach(() => {
    vi.stubEnv('LOOM_ASA_RG', 'rg-dlz');
    vi.stubEnv('LOOM_ASA_TEST_WRITE_URI', 'https://test.blob.example/c');
    tag = undefined;
    h.items['stream-analytics-job/sj'] = { canWrite: true, state: { sharedObjectsCreated: ['asa:mine'] } };
    // The name in editable state is not a record.
    h.items['stream-analytics-job/claims'] = { canWrite: true, state: { jobName: 'theirs' } };
    h.items['eventstream/es1'] = { canWrite: true, state: {} };
    h.reply = (m, p) => (m === 'GET' && /\/streamingjobs\/[^/]+$/.test(p) ? { id: p, name: 'j', location: 'l', tags: tag ? { loomItemId: tag } : {}, properties: { jobState: 'Stopped', sku: { name: 'Standard' } } } : undefined);
  });
  const changed = () => sent.filter((s) => !s.startsWith('GET')).length;
  it.each(ASA)('%s needs write access to the item that created the job', async (_n, call) => {
    // Breaking inputs: any signed-in user; the job name in editable state.
    h.dlz = true;
    await denied({ ...call('theirs'), item: 'stream-analytics-job/claims' });
    h.oid = 'viewer';
    await denied(call('mine'));
    h.oid = 'user';
    await reaches(call('mine'));
    expect(changed()).toBeGreaterThan(0);
    sent = []; h.oid = 'admin';
    await reaches(call('theirs'));
    expect(changed()).toBeGreaterThan(0);
  });
  it('the owner tag of an eventstream\'s job counts; start and stop also take the Scale role', async () => {
    const state = (name: string): Call => ({ mod: JOB('state'), verb: 'POST', params: { name }, body: { action: 'stop' } });
    await denied(state('theirs'));
    tag = 'shared-hub-of-someone';
    await denied(state('theirs'));
    tag = 'es1';
    // Breaking input: accept read access to the eventstream.
    h.oid = 'viewer';
    await denied(state('theirs'));
    h.oid = 'user';
    await works(state('theirs'));
    tag = undefined; h.dlz = true;
    await works(state('theirs'));
  });
  it('an input reads only an event hub its item may use', async () => {
    const put = (name: string, item?: string): Call => ({ mod: JOB('inputs'), verb: 'PUT', params: { name: 'mine' }, body: hub(name), item });
    expect((await run(put('hub-of-others', 'stream-analytics-job/sj'))).status).toBe(403);
    expect(changed()).toBe(0);
    h.items['stream-analytics-job/sj'].state.sharedObjectsCreated.push('hub:orders2');
    await reaches(put('orders2', 'stream-analytics-job/sj'));
    expect(changed()).toBe(1);
    // Breaking input: look at the name only, or at a field the input does not use.
    sent = [];
    const far = { ...hub('orders2'), serviceBusNamespace: 'eh-far', namespace: 'eh-a' };
    expect((await run({ ...put('orders2', 'stream-analytics-job/sj'), body: far })).status).toBe(403);
    expect(changed()).toBe(0);
    await reaches({ ...put('orders2', 'stream-analytics-job/sj'), body: { ...far, serviceBusNamespace: 'EH-A' } });
    expect(changed()).toBe(1);
  });
  it('destinations of an eventstream go only to a job it may change', async () => {
    h.items['eventstream/es1'].state = { sinks: [{ kind: 'adls', name: 's', storageAccount: 'a', container: 'c', config: {} , account: 'a' }] };
    const sync = (asaJobName: string): Call => ({ mod: () => import('@/app/api/items/eventstream/[id]/asa-sync/route'), verb: 'POST', params: { id: 'es1' }, body: { asaJobName } });
    await denied(sync('theirs'));
    expect(h.items['eventstream/es1'].state.asaJobName).toBeUndefined();
  });
});

describe('deployment-wide work', () => {
  const GRID = () => import('@/app/api/business-events/topics/route');
  const TYPES = () => import('@/app/api/business-events/types/route');
  const APIM = () => import('@/app/api/admin/scaling/apim/route');
  const CALLS: [string, Call][] = [
    ['business event topic create', { mod: GRID, verb: 'POST', body: { name: 't' } }],
    ['business event topic delete', { mod: GRID, verb: 'DELETE', query: 'name=t' }],
    ['gateway tier read', { mod: APIM, verb: 'GET' }],
    ['gateway tier change', { mod: APIM, verb: 'POST', body: { sku: 'Standard', capacity: 1 } }],
  ];
  beforeEach(() => { vi.stubEnv('LOOM_EVENTGRID_TOPICS_RG', 'rg-dlz'); vi.stubEnv('LOOM_EVENTGRID_RG', 'rg-dlz'); vi.stubEnv('LOOM_EVENTGRID_SUB', SUB); });
  it.each(CALLS)('%s needs a tenant admin', async (_n, call) => {
    h.dlz = true;
    await denied({ ...call, item: 'apim-api/api1' });
    h.oid = 'admin';
    await reaches(call);
  });
  it('business event types are changed by a tenant admin', async () => {
    h.dlz = true;
    await denied({ mod: TYPES, verb: 'POST', body: { eventType: 'a', displayName: 'a', category: 'c', fields: [], channels: ['eventgrid'] } });
    await denied({ mod: TYPES, verb: 'DELETE', query: 'id=a' });
    h.oid = 'admin';
    expect((await run({ mod: TYPES, verb: 'DELETE' })).status).not.toBe(403);
  });
  it('code runs for an editor of the data agent it names', async () => {
    // Breaking input: any signed-in user.
    h.items['data-agent/ag'] = { canWrite: true, state: {} };
    const code = (agentId?: string, item?: string): Call => ({ mod: () => import('@/app/api/copilot/code-interpret/route'), verb: 'POST', body: { code: 'print(1)', agentId }, item });
    await denied(code());
    await denied(code(undefined, 'data-pipeline/etl'));
    h.oid = 'viewer';
    await denied(code('ag'));
    h.oid = 'user';
    vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', '');
    // Past the check: the next answer is about the configuration.
    for (const c of [code('ag'), code(undefined, 'data-agent/ag')]) expect((await run(c)).status).toBe(503);
  });
  it('warming a Spark session needs an item with Spark work, and a pool that exists', async () => {
    const warm = (poolName?: string, item?: string): Call => ({ mod: () => import('@/app/api/spark/session-pool/route'), verb: 'POST', body: { action: 'warm', backend: 'synapse', poolName }, item });
    await denied(warm());
    await denied(warm(undefined, 'report/r1'));
    await denied(warm(undefined, 'data-pipeline/shared'));
    h.reply = (m, p) => (p.endsWith('/bigDataPools') ? { value: [{ name: 'spark1', properties: { provisioningState: 'Succeeded' } }] } : undefined);
    sent = [];
    const r = await run(warm('not-a-pool', 'data-pipeline/etl'));
    expect(sent.filter((s) => s.startsWith('POST'))).toEqual([]);
    expect(r.status).toBeGreaterThanOrEqual(400);
    // Breaking input: warm another pool in place of the one that does not exist.
    expect((await r.json()).error).toContain('not-a-pool');
  });
  it('the runs of a Spark job definition are read from its item, and only its own', async () => {
    // Breaking inputs: any signed-in user; every batch of the pool; a batch of a definition whose name starts the same.
    const batches = [{ id: 1, name: 'loom-sjd-j1-17' }, { id: 2, name: 'loom-sjd-j10-17' }, { id: 3, name: 'other' }, { id: 4 }];
    h.reply = (_m, p) => {
      if (/\/sparkJobDefinitions\/j1$/i.test(p)) return { name: 'j1', properties: { targetBigDataPool: { referenceName: 'spark1' } } };
      const one = /\/batches\/(\d+)$/.exec(p);
      if (one) return batches[Number(one[1]) - 1];
      return p.endsWith('/batches') ? { from: 0, total: batches.length, sessions: batches } : undefined;
    };
    const runs = (query = ''): Call => ({ mod: () => import('@/app/api/synapse/sparkjobdefinitions/[name]/run/route'), verb: 'GET', params: { name: 'j1' }, query });
    const ids = async () => (await (await works(runs())).json()).runs.map((r: { id: number }) => r.id);
    for (const oid of ['other', 'viewer']) { h.oid = oid; await denied(runs()); await denied(runs('batch=1')); }
    h.oid = 'user';
    expect(await ids()).toEqual([1]);
    await works(runs('batch=1'));
    for (const n of [2, 3, 4]) expect((await run(runs(`batch=${n}`))).status).toBe(404);
    h.oid = 'admin';
    expect(await ids()).toEqual([4, 3, 2, 1]);
    await works(runs('batch=3'));
  });
  it('a notebook cell uses only a Spark session of the same user', async () => {
    // Breaking input: poll or reuse any session number.
    vi.resetModules(); // the Spark pool list is cached per module instance
    const RUN = () => import('@/app/api/synapse/notebooks/[name]/run-cell/route');
    const names: string[] = [];
    let livy = 'someone-else';
    h.reply = (m, p) => {
      if (p.endsWith('/bigDataPools')) return { value: [{ name: 'spark1', properties: { provisioningState: 'Succeeded' } }] };
      if (/\/sessions\/\d+$/.test(p)) return { id: 4, name: livy, state: 'idle' };
      if (/\/statements(\/\d+)?$/.test(p)) return { id: 1, state: 'available' };
      if (m === 'POST' && p.endsWith('/sessions')) return { id: 9, state: 'idle' };
      return undefined;
    };
    fetchMock.mockImplementation(async (url, init) => { if (init?.method === 'POST' && /\/sessions(\?|$)/.test(String(url))) names.push(JSON.parse(String(init.body)).name); return answer(url, init); });
    try {
      const poll = (stmt = ''): Call => ({ mod: RUN, verb: 'GET', params: { name: 'n' }, query: `pool=spark1&session=4${stmt}` });
      const cell = { mod: RUN, verb: 'POST', params: { name: 'n' }, body: { code: '1', pool: 'spark1', sessionId: 4 }, item: 'data-pipeline/etl' };
      for (const c of [poll(), poll('&stmt=1')]) expect((await run(c)).status).toBe(403);
      expect(sent.some((s) => s.includes('/statements'))).toBe(false);
      expect((await (await run(cell)).json()).sessionId).toBe(9);
      expect(names).toHaveLength(1);
      livy = names[0];
      expect((await run(poll('&stmt=1'))).status).toBe(200);
      expect((await (await run(cell)).json()).sessionId).toBe(4);
      h.oid = 'other';
      expect((await run(poll())).status).toBe(403);
      h.oid = 'admin';
      expect((await run(poll())).status).toBe(200);
    } finally { fetchMock.mockImplementation(answer); }
  });
  it('the safety check runs on the deployment recorded on the item', async () => {
    // Breaking input: evaluate the deployment the request names, and record its result.
    const ft = await import('@/lib/azure/fine-tuning-item');
    const evaluate: Call = { mod: () => import('@/app/api/items/fine-tuning-job/[id]/safety-eval/route'), verb: 'POST', params: { id: 'ft' }, body: { deploymentName: 'gpt-safe' } };
    const client = await import('@/lib/azure/fine-tuning-client');
    vi.spyOn(client, 'fineTuneConfigGate').mockReturnValue(null);
    const evalSpy = vi.spyOn(client, 'runSafetyEval').mockRejectedValue(new Error('stop'));
    const item = vi.spyOn(ft, 'resolveFineTuningItem').mockResolvedValue({ deploymentName: 'ft-own' } as any);
    try {
      await run(evaluate);
      expect(evalSpy.mock.calls.map((c) => c[0])).toEqual(['ft-own']);
      item.mockResolvedValue({} as any);
      expect((await run(evaluate)).status).toBe(409);
      expect(evalSpy).toHaveBeenCalledTimes(1);
    } finally { vi.restoreAllMocks(); fetchMock.mockImplementation(answer); }
  });
  it('a semantic model ingest checks the model before it writes', async () => {
    const ingest = (id: string): Call => ({ mod: () => import('@/app/api/items/semantic-model/[id]/ingest/route'), verb: 'POST', params: { id }, body: { mScript: 'let a = 1 in a', container: 'bronze' } });
    vi.stubEnv('LOOM_ADF_NAME', 'adf-a');
    h.items['semantic-model/sm'] = { canWrite: true, state: {} };
    h.oid = 'viewer';
    await denied(ingest('sm'));
    h.oid = 'other';
    await denied(ingest('sm'), 404);
    h.oid = 'user';
    expect([403, 404]).not.toContain((await run(ingest('sm'))).status);
  });
});

describe('the Data API runtime', () => {
  it('a path stays on the runtime and below its endpoints', async () => {
    // Breaking input: append the path to the base address as it is.
    vi.stubEnv('LOOM_DAB_PREVIEW_URL', 'https://dab.internal.example');
    const { fetchOpenApi, proxyRest, proxyGraphql } = await import('@/app/api/dab/_lib/dab-runtime');
    const bad = [
      '@elsewhere.example', '.elsewhere.example/api', '//elsewhere.example', '/api/../configuration', '/api/%2e%2e/configuration', '/configuration',
      '/Configuration', '/conf\niguration', '/api\\..\\configuration', '/%zz/%2e%2e/configuration', '/api#',
    ];
    for (const base of bad) await expect(proxyRest(base, { entityPath: '/Book' }), base).rejects.toThrow(/path must/);
    for (const base of bad) await expect(proxyGraphql(base, '{a}'), base).rejects.toThrow(/path must/);
    await expect(fetchOpenApi('/..')).rejects.toThrow(/path must/);
    expect(sent).toEqual([]);
    await proxyRest('/api', { entityPath: '/Book', pkSegment: '/id/A%231', filter: "name eq 'a#b'" });
    await proxyGraphql('/graphql', '{a}');
    expect(sent).toEqual(['GET /api/Book/id/A%231', 'POST /graphql']);
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({ redirect: 'manual' });
  });
});

describe('APIs published under a name of the item', () => {
  const publish = async (oid: string, item: string, current?: string) => {
    const { publishItemApi } = await import('@/lib/api/apim-access');
    const puts: string[] = [];
    const [type, id] = item.split('/');
    await publishItemApi({ claims: { oid } } as any, doc(`${type}/${id}`) as any, 'orders-osdk', current, async (apiId) => { puts.push(apiId); return {}; });
    return puts;
  };
  const records = (key: string) => h.items[key].state.sharedObjectsCreated;
  beforeEach(() => { for (const id of ['a', 'b']) h.items[`ontology-sdk/${id}`] = { canWrite: true, state: {} }; });
  it('a free name is taken and recorded; another item gets a name of its own', async () => {
    // Breaking input: import under the wanted id whatever exists there.
    expect(await publish('user', 'ontology-sdk/a')).toEqual(['orders-osdk']);
    expect(records('ontology-sdk/a')).toEqual(['api:orders-osdk']);
    h.exists.add('orders-osdk');
    expect(await publish('user', 'ontology-sdk/a')).toEqual(['orders-osdk']);
    expect(await publish('user', 'ontology-sdk/b', 'orders-osdk')).toEqual(['orders-osdk-b']);
    expect(records('ontology-sdk/a')).toEqual(['api:orders-osdk']);
    h.exists.add('orders-osdk-b'); h.items['ontology-sdk/b'].state = {};
    await expect(publish('user', 'ontology-sdk/b')).rejects.toMatchObject({ status: 409 });
  });
  it('a tenant admin keeps the id of an API published before the record, unless an item records it', async () => {
    h.exists.add('orders-osdk');
    // Breaking input: let anyone who names the id keep it.
    expect(await publish('user', 'ontology-sdk/a', 'orders-osdk')).toEqual(['orders-osdk-a']);
    h.items['ontology-sdk/a'].state = {};
    expect(await publish('admin', 'ontology-sdk/b', 'orders-osdk')).toEqual(['orders-osdk']);
    expect(records('ontology-sdk/b')).toEqual(['api:orders-osdk']);
    expect(await publish('admin', 'ontology-sdk/a', 'orders-osdk')).toEqual(['orders-osdk-a']);
    expect(await publish('admin', 'ontology-sdk/a', 'something-else')).toEqual(['orders-osdk-a']);
  });
  it('the item a caller holds shows the new record', async () => {
    // Breaking input: write the record to the store only; a caller that saves its item then drops it.
    const { recordCreatedObject } = await import('@/lib/azure/created-objects');
    const held = doc('ontology-sdk/a') as any;
    const { state } = held;
    await recordCreatedObject(held, 'api:x');
    expect(state.sharedObjectsCreated).toEqual(['api:x']);
  });
  it('publishing from the editor keeps the record', async () => {
    // Breaking input: save the item state read before the record was written.
    h.items['ontology/on'] = { canWrite: true, state: { source: 'Order:' } };
    h.items['ontology-sdk/a'].state = { boundOntologyId: 'on' };
    h.exists.add('orders-osdk');
    const r = await run({ mod: () => import('@/app/api/items/ontology-sdk/[id]/publish/route'), verb: 'POST', params: { id: 'a' }, body: { path: 'orders' } });
    expect(sent.filter((s) => s.startsWith('PUT')).map((s) => s.split('/').pop())).toEqual(['orders-osdk-a']);
    expect(r.status).toBe(200);
    expect(records('ontology-sdk/a')).toEqual(['api:orders-osdk-a']);
  });
});

describe('a marketplace subscription that a tenant admin suspended or ended', () => {
  const LIST = () => import('@/app/api/marketplace/subscriptions/route');
  const ONE = () => import('@/app/api/marketplace/subscriptions/[sid]/route');
  let own = '';
  let list: object[] = [];
  let unnamed = false;
  beforeEach(async () => {
    unnamed = false;
    own = (await import('@/lib/api/marketplace-access')).ownSubscriptionId({ claims: { oid: 'user' } } as any, 'open-x');
    h.exists.add(own);
    h.reply = (m, p) => {
      if (m !== 'GET') return undefined;
      if (/\/service\/[^/]+\/subscriptions$/.test(p)) return { value: list };
      if (/\/products$/.test(p)) return { value: [{ name: 'open-x', properties: { state: 'published', approvalRequired: false } }, { name: 'open-y', properties: { state: 'published', approvalRequired: false } }] };
      if (/\/products\/open-x\/apis$/.test(p)) return { value: [{ name: 'orders', properties: {} }] };
      if (/\/products\/open-y\/apis$/.test(p)) return { value: [{ name: 'other', properties: {} }] };
      // Finds an object also by a spelling that is not its name, and answers with the name.
      const one = /\/service\/[^/]+\/(products|apis)\/([^/]+)$/.exec(p);
      const name = one && decodeURIComponent(decodeURIComponent(one[2])).trim().toLowerCase();
      if (name) return { ...(unnamed ? {} : { name }), properties: { state: 'published', approvalRequired: false } };
      return undefined;
    };
  });
  const held = (scope: string, props: object = { state: 'suspended', stateComment: 'Set to suspended in Loom' }) => { list = [{ name: own, properties: { scope: `/${scope}`, ...props } }]; };
  const subscribe = async (body: object) => {
    bodies = {};
    expect((await run({ mod: LIST, verb: 'POST', body: { displayName: `n${Math.random()}`, ...body } })).status).toBe(201);
    return (Object.values(bodies)[0] as any).properties.state;
  };
  it('a new one to the same product or API waits for approval', async () => {
    // Breaking input: look only at the product's approval setting.
    list = [];
    expect(await subscribe({ product: 'open-x' })).toBe('active');
    for (const state of ['suspended', 'cancelled', 'rejected']) {
      held('products/open-x', { state });
      expect(await subscribe({ product: 'open-x' })).toBeUndefined();
      expect(await subscribe({ api: 'orders' })).toBeUndefined();
      expect(await subscribe({ product: 'open-y' })).toBe('active');
    }
    held('apis/orders');
    expect(await subscribe({ product: 'open-x' })).toBeUndefined();
    expect(await subscribe({ api: 'other' })).toBe('active');
    // Azure compares these names without regard to case. Breaking input: compare them exactly.
    held('products/open-x');
    for (const body of [{ product: 'open-X' }, { api: 'ORDERS' }]) expect(await subscribe(body)).toBeUndefined();
    held('Products/Open-X');
    expect(await subscribe({ product: 'open-x' })).toBeUndefined();
    held('apis/Orders');
    for (const body of [{ product: 'open-x' }, { api: 'orders' }]) expect(await subscribe(body)).toBeUndefined();
    held('products/other');
    expect(await subscribe({ api: 'ORDERS' })).toBe('active');
    // Breaking inputs: compare the text of the request; go on without a name.
    held('products/open-x');
    for (const product of ['open-x ', 'open%2Dx', 'op%65n-x']) expect(await subscribe({ product })).toBeUndefined();
    held('apis/orders');
    for (const api of ['orders ', 'ord%65rs']) expect(await subscribe({ api })).toBeUndefined();
    list = [];
    expect(await subscribe({ product: 'open-x ' })).toBe('active');
    unnamed = true;
    for (const body of [{ product: 'open-x' }, { api: 'orders' }]) expect(await subscribe(body)).toBeUndefined();
    unnamed = false;
    h.oid = 'admin';
    expect(await subscribe({ product: 'open-x', state: 'active' })).toBe('active');
  });
  it('one the subscriber paused or ended does not count', async () => {
    for (const p of [{ state: 'suspended', stateComment: 'Suspended by the subscriber' }, { state: 'cancelled', stateComment: 'Cancelled by the subscriber' }]) {
      held('products/open-x', p);
      expect(await subscribe({ product: 'open-x' })).toBe('active');
    }
  });
  it('is not deleted or cancelled by the subscriber, who ends their own active one', async () => {
    // Breaking input: delete it and subscribe again.
    const remove: Call = { mod: ONE, verb: 'DELETE', params: { sid: own } };
    const cancel: Call = { mod: ONE, verb: 'PATCH', params: { sid: own }, body: { state: 'cancelled' } };
    h.sub = { state: 'suspended', stateComment: 'Set to suspended in Loom' };
    for (const c of [remove, cancel]) expect((await run(c)).status).toBe(403);
    expect(sent.filter((s) => !s.startsWith('GET'))).toEqual([]);
    h.sub = { state: 'active' };
    await reaches(cancel);
    expect(bodies[own].properties).toMatchObject({ state: 'cancelled', stateComment: 'Cancelled by the subscriber' });
    await reaches(remove);
    h.oid = 'admin'; h.sub = { state: 'suspended' };
    await reaches(remove);
  });
  it('an incomplete list means no access without approval', async () => {
    // Breaking input: treat a failed page as the end of the list.
    const before = h.reply!;
    h.reply = (m, p, u) => {
      if (m === 'GET' && /\/service\/[^/]+\/subscriptions$/.test(p)) {
        return u.searchParams.get('$skip') ? new Response('{}', { status: 500 }) : { value: [], nextLink: `${u.origin}${p}?$skip=1&api-version=x` };
      }
      return before(m, p, u);
    };
    const r = await run({ mod: LIST, verb: 'POST', body: { product: 'open-x', displayName: 'z' } });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(bodies).toEqual({});
  });
});
