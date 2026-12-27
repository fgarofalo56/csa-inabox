/**
 * Who may make each Azure Resource Manager change, through the real routes and
 * clients. Only the session, the item lookup, the domain list and the network
 * are stubs. A refused request sends nothing but the inventory list; the same
 * request from the role that holds it reaches ARM.
 *
 * What breaks a refused row: removing that route's access check.
 * What breaks an allowed row: a check that refuses the role that owns the page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: '00000000-0000-0000-0000-000000000001', LOOM_ADMIN_RG: 'rg-admin',
    LOOM_DLZ_RG: 'rg-dlz', LOOM_ADF_NAME: 'adf-default', LOOM_SYNAPSE_WORKSPACE: 'syn-a',
    LOOM_SYNAPSE_DEDICATED_POOL: 'pool1', LOOM_APIM_RG: 'rg-apim', LOOM_APIM_NAME: 'apim-a',
    LOOM_ALERT_RG: 'rg-alert', LOOM_AOAI_ACCOUNT: 'aoai-env', LOOM_FOUNDRY_RG: 'rg-foundry', LOOM_EVENTHUB_NAMESPACE: 'eh-a', LOOM_TENANT_ADMIN_OID: 'admin',
    LOOM_LOG_ANALYTICS_RESOURCE_ID: '/subscriptions/s/resourceGroups/r/providers/Microsoft.OperationalInsights/workspaces/law',
  });
  for (const k of ['LOOM_AOAI_RG', 'LOOM_AOAI_SUB', 'LOOM_FOUNDRY_SUB', 'LOOM_TENANT_ADMIN_GROUP_ID', 'LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_ADF_SUB', 'LOOM_ADF_RG', 'LOOM_ADF_FACTORY',
    'LOOM_SYNAPSE_SUB', 'LOOM_SYNAPSE_RG', 'LOOM_APIM_SUB', 'LOOM_IOTHUB_SUB', 'LOOM_IOTHUB_RG', 'LOOM_EVENTHUB_SUB', 'LOOM_EVENTHUB_RG', 'LOOM_DLZ_SUB']) delete process.env[k];
  return { oid: 'user', dlz: false, items: {} as Record<string, { canWrite: boolean; state?: Record<string, unknown> }> };
});

vi.mock('@azure/identity', () => {
  class C { getToken = async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }); }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => ({ token: 't' }); } }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => ({ claims: { oid: h.oid, tid: 't', upn: 'u@t.com' }, exp: 9e9 }) }));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (_s: unknown, id: string, type: string) => {
    const it = h.items[`${type}/${id}`];
    return it ? { item: { id, itemType: type, state: it.state ?? {} }, role: 'x', via: 'workspace-acl', canWrite: it.canWrite } : null;
  },
}));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: async () => (h.dlz ? null : NextResponse.json({ ok: false }, { status: 403 })) }));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
vi.mock('@/lib/auth/domain-role', async (orig) => ({ ...(await orig<object>()), canAccessDlzPanes: async () => h.dlz }));
vi.mock('@/lib/azure/object-claims', async (orig) => ({ ...(await orig<object>()), withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => ({ busy: false, value: await work(async () => undefined) }) }));
// Every object that a request names belongs to the item `mine`. Who may change an object of another item is in shared-object-use-rules.test.ts.
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [{ id: 'mine', itemType: 'data-pipeline', workspaceId: 'ws', state: {} }] }) }) } }),
}));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));

const SUB = process.env.LOOM_SUBSCRIPTION_ID!;
const rid = (rg: string, type: string, name: string) => `/subscriptions/${SUB}/resourceGroups/${rg}/providers/${type}/${name}`;
const OWNED = rid('rg-dlz', 'Microsoft.Kusto/clusters', 'adx1');
const FOREIGN = rid('rg-other', 'Microsoft.Kusto/clusters', 'adx1');
const AOAI = rid('rg-dlz', 'Microsoft.CognitiveServices/accounts', 'aoai-own');
const CAP = rid('rg-dlz', 'Microsoft.Fabric/capacities', 'cap1');
const OTHER_FACTORY = `factorySubscriptionId=${SUB}&factoryResourceGroup=rg-other&factoryName=adf-other`;
const OTHER_KEY = `${SUB}/rg-other/adf-other`;

/** True: the inventory's next page cannot be read. */
let cutShort = false;
/** Requests other than the read-only inventory list. */
let sent: string[] = [];
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  const u = String(url);
  if (/\/resourceGroups\/[^/]+\/resources\?/.test(u)) {
    const own = u.split('/')[6] === 'rg-dlz';
    // Two pages: CAP and AOAI are only on the second.
    if (own && !u.includes('$skiptoken')) return Response.json({ value: [{ id: OWNED, name: 'x', type: 'Microsoft.Kusto/clusters' }], nextLink: cutShort ? 'https://other.example/next' : `${u}&$skiptoken=p2` });
    return Response.json({ value: own ? [CAP, AOAI].map((id) => ({ id, name: 'x', type: id.split('/').slice(6, 8).join('/') })) : [] });
  }
  if (u.includes('/policyAssignments?') && (init?.method ?? 'GET') === 'GET') return Response.json({ value: [{ id: '/a', properties: { policyDefinitionId: '/p' } }] });
  sent.push(`${init?.method ?? 'GET'} ${new URL(u).pathname}`);
  const type = /\/triggers\/[^/]+$/.test(new URL(u).pathname) ? { type: 'ScheduleTrigger' } : /\/dataflows\/[^/]+$/.test(new URL(u).pathname) ? { type: 'MappingDataFlow' } : {};
  return Response.json({ value: [], properties: type, name: 'n' });
});
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock); sent = []; h.oid = 'user'; h.dlz = false; cutShort = false;
  h.items = {
    'data-pipeline/mine': { canWrite: true }, 'data-pipeline/shared': { canWrite: false },
    'data-pipeline/joined': { canWrite: true, state: { adfFactoryBinding: OTHER_KEY } },
    'data-pipeline/claims': { canWrite: true, state: { factory: 'adf-other', factoryResourceGroup: 'rg-other', factorySubscriptionId: SUB } },
    'report/r1': { canWrite: true },
  };
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

type Handler = (req: NextRequest, ctx: any) => Promise<Response> | Response;
interface Call { mod: () => Promise<Record<string, any>>; verb: string; query?: string; body?: unknown; params?: Record<string, string>; item?: string; page?: string }
async function run(c: Call): Promise<Response> {
  const fn = (await c.mod())[c.verb] as Handler;
  const req = new NextRequest(`https://loom.test/api/x?${c.query ?? ''}`, {
    method: c.verb,
    headers: { ...(c.body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...(c.item ? { 'x-loom-item': c.item } : {}), ...(c.page ? { referer: `https://loom.test/items/${c.page}?tab=1` } : {}) },
    body: c.verb === 'GET' || c.verb === 'DELETE' ? undefined : c.body instanceof FormData ? c.body : JSON.stringify(c.body ?? {}),
  });
  return fn(req, { params: Promise.resolve(c.params ?? {}) });
}
async function refused(c: Call) {
  const r = await run(c);
  expect({ status: r.status, sent }).toEqual({ status: 403, sent: [] });
}
async function reaches(c: Call) {
  const r = await run(c);
  expect(r.status).not.toBe(403);
  expect(sent.length).toBeGreaterThan(0);
}

const LS = { mod: () => import('@/app/api/adf/linked-services/route'), verb: 'POST', body: { name: 'ls1', properties: { type: 'AzureBlobFS', typeProperties: {} } } };
const ADF_WRITES: [string, Call][] = [
  ['linked service save', LS],
  ['linked service delete', { mod: () => import('@/app/api/adf/linked-services/route'), verb: 'DELETE', query: 'name=ls1' }],
  ['pipeline delete', { mod: () => import('@/app/api/adf/pipelines/route'), verb: 'DELETE', query: 'name=p1' }],
  ['dataset delete', { mod: () => import('@/app/api/adf/datasets/route'), verb: 'DELETE', query: 'name=d1' }],
  ['data flow delete', { mod: () => import('@/app/api/adf/dataflows/route'), verb: 'DELETE', query: 'name=f1' }],
  ['data flow item delete', { mod: () => import('@/app/api/adf/dataflows/[name]/route'), verb: 'DELETE', params: { name: 'f1' } }],
  ['trigger start', { mod: () => import('@/app/api/adf/triggers/route'), verb: 'POST', body: { name: 't1', action: 'start' } }],
  ['CDC row preview', { mod: () => import('@/app/api/adf/cdc/route'), verb: 'GET', query: 'name=c1&preview=1' }],
  ['CDC delete', { mod: () => import('@/app/api/adf/cdc/route'), verb: 'DELETE', query: 'name=c1' }],
  ['trigger item create', { mod: () => import('@/app/api/items/adf-trigger/route'), verb: 'POST', body: { name: 't1', properties: { type: 'ScheduleTrigger' } } }],
  ['trigger item save', { mod: () => import('@/app/api/items/adf-trigger/[id]/route'), verb: 'PUT', body: { properties: { type: 'ScheduleTrigger' } }, params: { id: 't1' } }],
  ['trigger item delete', { mod: () => import('@/app/api/items/adf-trigger/[id]/route'), verb: 'DELETE', params: { id: 't1' } }],
  ['trigger item start', { mod: () => import('@/app/api/items/adf-trigger/[id]/state/route'), verb: 'POST', body: { action: 'start' }, params: { id: 't1' } }],
  ['dataset item create', { mod: () => import('@/app/api/items/adf-dataset/route'), verb: 'POST', body: { name: 'd1', properties: { type: 'Parquet' } } }],
  ['dataset item save', { mod: () => import('@/app/api/items/adf-dataset/[id]/route'), verb: 'PUT', body: { properties: { type: 'Parquet' } }, params: { id: 'd1' } }],
  ['dataset item delete', { mod: () => import('@/app/api/items/adf-dataset/[id]/route'), verb: 'DELETE', params: { id: 'd1' } }],
  ['pipeline item create', { mod: () => import('@/app/api/items/adf-pipeline/route'), verb: 'POST', body: { name: 'p1', properties: {} } }],
  ['data flow debug session', { mod: () => import('@/app/api/items/mapping-dataflow/[id]/debug/session/route'), verb: 'POST', body: { action: 'acquire' }, params: { id: 'f1' } }],
  ['data flow debug preview', { mod: () => import('@/app/api/items/mapping-dataflow/[id]/debug/preview/route'), verb: 'POST', body: { sessionId: 's' }, params: { id: 'f1' } }],
  ['data flow debug schema', { mod: () => import('@/app/api/items/mapping-dataflow/[id]/debug/schema/route'), verb: 'POST', body: { sessionId: 's' }, params: { id: 'f1' } }],
  ['data flow debug stats', { mod: () => import('@/app/api/items/mapping-dataflow/[id]/debug/stats/route'), verb: 'POST', body: { sessionId: 's' }, params: { id: 'f1' } }],
  ['integration runtime delete', { mod: () => import('@/app/api/adf/integration-runtimes/route'), verb: 'DELETE', query: 'name=ir1' }],
];
const ADF_ADMIN: [string, Call][] = [
  ['integration runtime keys', { mod: () => import('@/app/api/adf/integration-runtimes/route'), verb: 'POST', body: { name: 'ir1', action: 'authKeys' } }],
  ['managed private endpoint delete', { mod: () => import('@/app/api/adf/managed-private-endpoints/route'), verb: 'DELETE', query: 'name=pe1' }],
  ['new factory', { mod: () => import('@/app/api/adf/factories/create/route'), verb: 'POST', body: { name: 'adf-new', location: 'eastus', subscriptionId: SUB, resourceGroup: 'rg-x' } }],
];

describe('/api/adf', () => {
  it.each(ADF_WRITES)('%s: needs edit access to the item', async (_n, c) => {
    await refused(c);
    await refused({ ...c, item: 'data-pipeline/shared' });
    await refused({ ...c, item: 'data-pipeline/missing' });
    await refused({ ...c, item: 'report/r1' });
    await reaches({ ...c, item: 'data-pipeline/mine' });
  });
  it.each(ADF_ADMIN)('%s: needs a tenant admin', async (_n, c) => {
    await refused({ ...c, item: 'data-pipeline/mine' });
    h.oid = 'admin';
    await reaches(c);
  });
  it('global parameters: a change needs a tenant admin', async () => {
    const mod = () => import('@/app/api/adf/global-parameters/route');
    await refused({ mod, verb: 'PUT', body: { parameters: {} }, item: 'data-pipeline/mine' });
    await reaches({ mod, verb: 'GET' });
  });

  it('only the item header names the item', async () => {
    await refused({ ...LS, page: 'data-pipeline/mine' }); // breaks when Referer is read
    await refused({ ...LS, item: 'data-pipeline/shared', page: 'data-pipeline/mine' });
    await refused({ ...LS, item: 'data-pipeline/../mine' });
  });

  it('the adf-pipeline editor resolves the stored data-pipeline item', async () => {
    await reaches({ ...LS, item: 'adf-pipeline/mine' });
  });

  const list: Call = { mod: () => import('@/app/api/adf/pipelines/route'), verb: 'GET' };
  it('any signed-in user reads the deployment factory, however it is spelled', async () => {
    await reaches(list);
    await reaches({ ...list, query: `factorySubscriptionId=${SUB}&factoryResourceGroup=RG-DLZ&factoryName=ADF-default` });
  });
  it.each([
    ['all three', OTHER_FACTORY], ['name only', 'factoryName=adf-other'],
    ['group only', 'factoryResourceGroup=rg-other'], ['subscription only', 'factorySubscriptionId=00000000-0000-0000-0000-000000000009'],
  ])('another factory (%s) needs a tenant admin or a recorded connection', async (_n, query) => {
    await refused({ ...list, query });
    await refused({ ...list, query, item: 'data-pipeline/claims' });
    h.oid = 'admin';
    await reaches({ ...list, query });
  });
  it('a recorded connection opens that factory only, to that item', async () => {
    await reaches({ ...list, query: OTHER_FACTORY, item: 'data-pipeline/joined' });
    expect(sent[0]).toContain('/resourceGroups/rg-other/providers/Microsoft.DataFactory/factories/adf-other/');
    await refusedAfter({ ...list, query: OTHER_FACTORY.replace('rg-other', 'rg-third'), item: 'data-pipeline/joined' });
  });
  async function refusedAfter(c: Call) { sent = []; await refused(c); }
});

const EH = { subscriptionId: SUB, resourceGroup: 'rg-dlz', namespace: 'eh-a', eventHub: 'hub1' };
const remediate = () => import('@/app/api/monitor/defender/remediate/route');
const prov = () => import('@/app/api/realtime-hub/provision/route');
const TENANT_ADMIN: [string, Call][] = [
  ['APIM policy (tab)', { mod: () => import('@/app/api/items/apim-policy/route'), verb: 'PUT', body: { scope: 'apis/a1', value: '<policies/>' } }],
  ['APIM policy (editor)', { mod: () => import('@/app/api/items/apim-policy/[id]/route'), verb: 'PUT', body: { scope: 'api', apiId: 'a1', value: '<policies/>' }, params: { id: 'a1' } }],
  ['diagnostic setting', { mod: () => import('@/app/api/monitor/diagnostics/route'), verb: 'POST', body: { resourceId: OWNED } }],
  ['policy remediation', { mod: remediate, verb: 'POST', body: { policyDefinitionId: '/p', resourceId: OWNED } }],
  ['Foundry keys', { mod: () => import('@/app/api/foundry/keys/route'), verb: 'GET' }],
  ['Foundry network access', { mod: () => import('@/app/api/foundry/networking/route'), verb: 'PATCH', body: { publicAccess: true } }],
  ['model deployment create', { mod: () => import('@/app/api/foundry/model-deployments/route'), verb: 'POST', body: { modelName: 'm' } }],
  ['model deployment delete', { mod: () => import('@/app/api/foundry/model-deployments/route'), verb: 'DELETE', query: 'name=m' }],
  ['one-click model deployment', { mod: () => import('@/app/api/foundry/quota/route'), verb: 'POST', body: { modelName: 'm' } }],
  ['Foundry connection create', { mod: () => import('@/app/api/foundry/connections/route'), verb: 'POST', body: { name: 'c1', category: 'AzureOpenAI', target: 'https://t.test', authMode: 'AAD' } }],
  ['Foundry connection change', { mod: () => import('@/app/api/foundry/connections/route'), verb: 'PATCH', body: { name: 'c1', category: 'AzureOpenAI', target: 'https://t.test', authMode: 'AAD' } }],
  ['Foundry connection delete', { mod: () => import('@/app/api/foundry/connections/route'), verb: 'DELETE', query: 'name=c1' }],
  ['evaluation delete', { mod: () => import('@/app/api/foundry/evaluations/route'), verb: 'DELETE', query: 'evalId=e' }],
  ['fine-tuning job create', { mod: () => import('@/app/api/foundry/fine-tuning/route'), verb: 'POST', body: { model: 'm', trainingFileId: 'f' } }],
  ['content filter delete', { mod: () => import('@/app/api/items/content-safety/rai-policies/route'), verb: 'DELETE', query: 'name=p' }],
  ['action group save', { mod: () => import('@/app/api/monitor/action-groups/route'), verb: 'POST', body: { name: 'ops', emails: ['a@b.c'] } }],
  ['action group test', { mod: () => import('@/app/api/monitor/action-groups/route'), verb: 'POST', body: { _action: 'test', actionGroupId: rid('rg-alert', 'Microsoft.Insights/actionGroups', 'ops') } }],
  ['new Event Hubs namespace', { mod: prov, verb: 'POST', body: { kind: 'namespace', ...EH, location: 'eastus' } }],
  ['event hub in another namespace', { mod: prov, verb: 'POST', body: { kind: 'eventhub', ...EH, namespace: 'eh-other' } }],
  ['event hub in another group', { mod: prov, verb: 'POST', body: { kind: 'eventhub', ...EH, resourceGroup: 'rg-other' } }],
  ['consumer group on another IoT hub', { mod: prov, verb: 'POST', body: { kind: 'iotConsumerGroup', hubName: 'iot1', consumerGroup: 'cg', resourceGroup: 'rg-other' } }],
];

const DATASET = new FormData();
DATASET.set('file', new Blob(['{}']), 'd.jsonl');
const SCALE_ROLE: [string, Call][] = [
  ['batch job create', { mod: () => import('@/app/api/foundry/batch/route'), verb: 'POST', body: { inputFileId: 'f' } }],
  ['batch job cancel', { mod: () => import('@/app/api/foundry/batch/[batchId]/route'), verb: 'DELETE', params: { batchId: 'b' } }],
  ['batch file upload', { mod: () => import('@/app/api/foundry/batch/route'), verb: 'POST', body: { action: 'upload', content: '{}' } }],
  ['evaluation create', { mod: () => import('@/app/api/foundry/evaluations/route'), verb: 'POST', body: { name: 'e', dataSourceConfig: {}, testingCriteria: [{}] } }],
  ['evaluation run', { mod: () => import('@/app/api/foundry/evaluations/route'), verb: 'POST', body: { action: 'start_run', evalId: 'e', fileId: 'f', model: 'm' } }],
  ['evaluation file upload', { mod: () => import('@/app/api/foundry/evaluations/files/route'), verb: 'POST', body: DATASET }],
  ['Spark pool update', { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/route'), verb: 'PUT', body: { properties: {} }, params: { id: 'p1' } }],
  ['Spark pool pause', { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/state/route'), verb: 'POST', body: { action: 'pause' }, params: { id: 'p1' } }],
  ['Spark pool config', { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/config/route'), verb: 'POST', body: { sparkConfig: 'spark.a 1', nodeCount: 3 }, params: { id: 'p1' } }],
  ['Spark pool auto-pause', { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/auto-pause/route'), verb: 'POST', body: { enabled: true, delayInMinutes: 15 }, params: { id: 'p1' } }],
  ['Spark pool scale', { mod: () => import('@/app/api/items/synapse-spark-pool/[id]/scale/route'), verb: 'POST', body: { nodeCount: 3 }, params: { id: 'p1' } }],
  ['restore point delete', { mod: () => import('@/app/api/items/warehouse/[id]/restore-points/route'), verb: 'POST', body: { action: 'delete', name: 'rp1' } }],
  ['restore to a new pool', { mod: () => import('@/app/api/items/warehouse/[id]/restore-points/route'), verb: 'POST', body: { action: 'restore', targetPool: 'p2', restorePointInTime: '2026-01-01T00:00:00Z' } }],
  ['capacity size', { mod: () => import('@/app/api/admin/scaling/capacity/route'), verb: 'POST', body: { resourceId: CAP, sku: 'F8' } }],
];

describe('shared services', () => {
  it.each(TENANT_ADMIN)('%s: needs a tenant admin', async (_n, c) => {
    h.dlz = true;
    await refused(c);
    h.oid = 'admin';
    await reaches(c);
  });
  it.each(SCALE_ROLE)('%s: needs the Scale pane role', async (_n, c) => {
    await refused(c);
    h.dlz = true;
    await reaches(c);
  });
  it('an event hub in the deployment namespace needs a tenant admin when no item is open', async () => {
    const hub = { mod: prov, verb: 'POST', body: { kind: 'eventhub', ...EH } };
    await refused(hub);
    h.oid = 'admin';
    await reaches(hub);
  });
  it('reading an APIM policy stays open to signed-in users', async () => {
    await reaches({ mod: () => import('@/app/api/items/apim-policy/route'), verb: 'GET', query: 'scope=apis/a1' });
  });
});

describe('a named resource must be in the deployment inventory', () => {
  const metrics = { mod: () => import('@/app/api/monitor/metrics/route'), verb: 'POST' };
  const util = { mod: () => import('@/app/api/admin/capacity/utilization/route'), verb: 'POST' };
  const rows: [string, (id: string) => Call, string, string][] = [
    ['metrics', (id) => ({ ...metrics, body: { resourceId: id, metricNames: ['CPU'] } }), OWNED, FOREIGN],
    ['utilization', (id) => ({ ...util, body: { resourceId: id, resourceType: 'Microsoft.Kusto/clusters' } }), OWNED, FOREIGN],
    ['diagnostics', (id) => ({ mod: () => import('@/app/api/monitor/diagnostics/route'), verb: 'POST', body: { resourceId: id } }), OWNED, FOREIGN],
    ['capacity', (id) => ({ mod: () => import('@/app/api/admin/scaling/capacity/route'), verb: 'POST', body: { resourceId: id, sku: 'F8' } }), CAP, CAP.replace('rg-dlz', 'rg-other')],
  ];
  it.each(rows)('%s', async (_n, call, own, foreign) => {
    h.oid = 'admin'; h.dlz = true;
    await refused(call(foreign));
    await refused(call(`${own}x`)); // breaks a prefix match without the `/`
    await reaches(call(own.toUpperCase().replace('/SUBSCRIPTIONS', '/subscriptions').replace('/RESOURCEGROUPS', '/resourceGroups').replace('/PROVIDERS', '/providers')));
  });

  it('a remediation names a resource in the inventory, or this subscription', async () => {
    h.oid = 'admin';
    const c = (resourceId: string): Call => ({ mod: remediate, verb: 'POST', body: { policyDefinitionId: '/p', resourceId } });
    await refused(c(FOREIGN));
    await refused(c('/subscriptions/00000000-0000-0000-0000-000000000009/resourceGroups/rg-dlz/providers/Microsoft.Kusto/clusters/adx1'));
    const bad = await run(c(`${OWNED}/../../x`));
    expect({ status: bad.status, sent }).toEqual({ status: 400, sent: [] });
    await reaches(c(OWNED));
    expect(sent[0]).toMatch(new RegExp(`^PUT ${OWNED}/providers/Microsoft.PolicyInsights/remediations/`));
    sent = [];
    await reaches(c(`/subscriptions/${SUB}`));
  });

  it('a capacity outside the deployment groups tells a tenant admin which groups count', async () => {
    const c: Call = { mod: () => import('@/app/api/admin/scaling/capacity/route'), verb: 'POST', body: { resourceId: CAP.replace('rg-dlz', 'rg-other'), sku: 'F8' } };
    h.dlz = true;
    expect((await (await run(c)).json()).error).not.toContain('rg-dlz');
    h.oid = 'admin';
    const { error } = await (await run(c)).json();
    expect(error).toContain('rg-dlz');
    expect(error).toContain('This one is in rg-other');
  });

  it('an incomplete inventory is reported as incomplete, not as a foreign resource', async () => {
    cutShort = true; h.dlz = true;
    vi.stubEnv('LOOM_KUSTO_RG', 'rg-cut'); // another set of groups: a fresh inventory read
    const r = await run({ mod: () => import('@/app/api/admin/scaling/capacity/route'), verb: 'POST', body: { resourceId: CAP, sku: 'F8' } });
    expect({ status: r.status, code: (await r.json()).code, sent }).toEqual({ status: 503, code: 'inventory_incomplete', sent: [] });
  });

  it('an action group outside the deployment is refused for an admin too', async () => {
    h.oid = 'admin';
    const id = rid('rg-other', 'Microsoft.Insights/actionGroups', 'ops');
    for (const body of [{ _action: 'test', actionGroupId: id }, { name: id, emails: ['a@b.c'] }]) {
      const r = await run({ mod: () => import('@/app/api/monitor/action-groups/route'), verb: 'POST', body });
      expect({ status: r.status, sent }).toEqual({ status: 400, sent: [] });
    }
  });
});

describe('AI Foundry account selection', () => {
  const list = (query = ''): Call => ({ mod: () => import('@/app/api/foundry/model-deployments/route'), verb: 'GET', query });
  it('the default account and one in the inventory are open to signed-in users', async () => {
    for (const q of ['', 'account=aoai-env', `account=AOAI-ENV&rg=RG-Foundry&sub=${SUB}`, `account=aoai-own&rg=rg-dlz&sub=${SUB}`]) {
      sent = [];
      await reaches(list(q));
    }
  });
  it.each([
    ['another name in the default group', 'account=other'],
    ['another group', `account=aoai-env&rg=rg-other`],
    ['another subscription', 'account=aoai-env&rg=rg-foundry&sub=00000000-0000-0000-0000-000000000009'],
    ['a name that starts like one in the inventory', `account=aoai-own2&rg=rg-dlz`],
  ])('%s needs a tenant admin', async (_n, q) => {
    await refused(list(q));
    h.oid = 'admin';
    await reaches(list(q));
  });
});
