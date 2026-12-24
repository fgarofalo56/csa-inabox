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
  return { id, itemType, workspaceId: 'ws', displayName: id, state: h.items[key].state };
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
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
/** The item store: finds items by a recorded entity, reads and replaces one. */
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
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
  if (init?.method === 'POST' && /\/jobs\//.test(u.pathname)) bodies[u.pathname.split('/').pop()!] = JSON.parse(String(init.body));
  const named = /\/(eventhubs|queues|topics|notebooks|pipelines|datasets|dataflows|linkedservices|triggers|sqlScripts|kqlScripts|sparkJobDefinitions|integrationRuntimes)\/([^/]+)(\/getStatus)?$/.exec(u.pathname);
  if (((init?.method ?? 'GET') === 'GET' || named?.[3]) && named && !h.exists.has(named[2].toLowerCase())) {
    return Response.json({ error: { code: 'NotFound' } }, { status: h.exists.has('*error*') ? 500 : 404 });
  }
  return Response.json({ value: [], name: 'n', id: 1, state: 'idle', properties: { gatewayUrl: 'https://gw.example', eventHubEndpoints: { events: { endpoint: 'sb://x.example/', path: 'p' } } } });
};
const fetchMock = vi.fn(answer);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  sent = []; bodies = {}; h.sub = {}; h.apiPath = 'dab/d1'; h.oid = 'user'; h.dlz = false; h.tokens = 0; listed = 0;
  h.exists = new Set(['taken', 'orders', 'es-own', 'theirs', 'j1', 'p1', 'ls1']);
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
    'data-pipeline/mine': { canWrite: true, state: { sharedObjectsCreated: synapse.map((s) => `synapse-${s}`) } },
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
  expect(r.status).not.toBe(403);
  expect(r.status).not.toBe(400);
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
    await refused({ ...c, item: 'data-pipeline/mine' });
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
    ['KQL script run', { mod: () => import('@/app/api/synapse/kqlscripts/[name]/run/route'), verb: 'POST', body: { query: 'T', pool: 'pool1', database: 'db' }, params: { name: 'k1' } }],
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
      await refused({ ...c, item: 'data-pipeline/mine' });
    }
    h.oid = 'user';
    await reaches(c);
  });

  // The caller's own item does not reach an object it did not create. Breaking
  // input: decide by the item in the request (`?item=` or the header) alone.
  it.each(WRITES.filter(([, c]) => !(c.body as any)?.properties))('%s: an item of the caller does not reach an unrecorded object', async (_n, c) => {
    const theirs = onTheirs(c);
    for (const item of ['synapse-notebook/nb', 'data-pipeline/mine', 'data-pipeline/claims']) {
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
    const r = await run({ mod: PIPELINES, verb: 'POST', item: 'data-pipeline/mine', body: { name: 'fresh', properties: { activities: [] } } });
    expect(r.status).toBe(502);
    expect(sent).toEqual(['GET /pipelines/fresh']);
  });

  it('a trigger or pipeline cannot start a pipeline the caller may not run', async () => {
    const ref = (name: string) => ({ pipelineReference: { referenceName: name, type: 'PipelineReference' } });
    const trigger = (name: string): Call => ({
      mod: () => import('@/app/api/synapse/triggers/route'), verb: 'POST', item: 'data-pipeline/mine',
      body: { name: 't9', properties: { type: 'ScheduleTrigger', pipelines: [ref(name)], typeProperties: {} } },
    });
    const parent = (name: string): Call => ({
      mod: PIPELINES, verb: 'POST', item: 'data-pipeline/mine',
      body: { name: 'p9', properties: { activities: [{ name: 'a', type: 'ExecutePipeline', typeProperties: { pipeline: { referenceName: name, type: 'PipelineReference' } } }] } },
    });
    await refused(trigger('theirs'));
    await refused(parent('theirs'));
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
    await reaches({ ...c, item: 'data-pipeline/mine' });
    // The catalog tile of a stored data pipeline.
    await reaches({ ...c, item: 'synapse-pipeline/mine' });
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
    ['test call', { mod: () => import('@/app/api/items/apim-api/[id]/test-call/route'), verb: 'POST', params: { id: 'orders' }, body: { subscriptionId: sid } }],
  ];

  it('a subscriber manages only their own; a tenant admin manages all', async () => {
    // Breaking inputs: drop the check from one route, or decide by the display name.
    const own = await mine('open-api'); h.exists.add(own);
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
    const call: Call = { mod: () => import('@/app/api/items/apim-api/[id]/test-call/route'), verb: 'POST', params: { id: 'orders' }, body: {} };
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
    await refused({ ...c, item: 'data-pipeline/mine' });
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
