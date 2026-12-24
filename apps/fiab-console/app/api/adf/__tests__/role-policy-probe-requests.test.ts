/**
 * The live role-policy probe (scripts/ci/role-policy-probe.mjs) claims that its
 * Azure resource requests change nothing and read nothing real. This runs each
 * one against the real handler with only the session, the stores and the
 * network replaced, and records every way out of the process: HTTP call,
 * socket, store write.
 *   - as a caller with no role: the handler gives the refusal the probe expects
 *   - with the check removed: no changing call is made, and every read names
 *     the random name
 */
import dns from 'node:dns';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call { kind: string; method?: string; url?: string; body?: string }

/** `open` removes the rules that also bind a tenant admin. */
const h = vi.hoisted(() => ({ oid: 'admin-oid', open: false, calls: [] as Call[] }));

type Actual = () => Promise<Record<string, any>>;

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await (importActual as Actual)()),
  getSession: () => ({ claims: { oid: h.oid, groups: [], upn: 'p@automation.invalid' }, exp: 9_999_999_999 }),
}));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
/** The console records activity for every signed-in caller; the probe says so. */
vi.mock('@/lib/estate/estate-activity', async (importActual) => ({
  ...(await (importActual as Actual)()),
  recordHumanActivity: () => {},
}));
vi.mock('@azure/identity', async (importActual) => {
  class Fake {
    async getToken() { return { token: 'unit', expiresOnTimestamp: Date.now() + 3_600_000 }; }
  }
  return Object.fromEntries(Object.entries(await (importActual as Actual)())
    .map(([name, value]) => [name, /Credential$/.test(name) ? Fake : value]));
});

/** An empty store that records writes. */
const store = vi.hoisted(() => {
  const wrote = (what: string) => async () => { h.calls.push({ kind: `store-${what}` }); return { resource: {} }; };
  const none = async () => ({ resources: [] });
  return {
    items: { query: () => ({ fetchAll: none, fetchNext: none }), create: wrote('create'), upsert: wrote('upsert') },
    item: () => ({
      read: async () => ({ resource: undefined }),
      replace: wrote('replace'), delete: wrote('delete'), patch: wrote('patch'),
    }),
  };
});
vi.mock('@/lib/azure/cosmos-client', async (importActual) =>
  Object.fromEntries(Object.entries(await (importActual as Actual)()).map(([name, value]) => [
    name, /Container$/.test(name) && typeof value === 'function' ? async () => store : value,
  ])));
/** The schedule store opens its own client. */
vi.mock('@azure/cosmos', async (importActual) => {
  class CosmosClient {
    databases = {
      createIfNotExists: async () => ({
        database: { containers: { createIfNotExists: async () => ({ container: store }) } },
      }),
    };
  }
  return { ...(await (importActual as Actual)()), CosmosClient };
});

vi.mock('@/lib/api/deployment-resource', async (importActual) => {
  const m = await (importActual as Actual)();
  return { ...m, denyUnlessDeploymentResource: async (id: string) => (h.open ? null : m.denyUnlessDeploymentResource(id)) };
});
vi.mock('@/app/api/items/_lib/adx-caller-databases', async (importActual) => {
  const m = await (importActual as Actual)();
  return {
    ...m,
    admitCallerDatabase: async (target: { database: string }, ...rest: unknown[]) =>
      (h.open ? target.database : m.admitCallerDatabase(target, ...rest)),
  };
});

interface ProbeRequest {
  route: string;
  method: string;
  body?: unknown;
  query?: Record<string, string>;
  refusal?: string | { status: number; code?: string; error?: string };
  accepts?: number;
}

const probe: {
  RESOURCE_REQUESTS: ProbeRequest[];
  RESOURCE_ROUTES: string[];
  FAMILY_CONTROLS: ProbeRequest[];
  INVENTORY_INCOMPLETE: string;
  accessPath: (q: ProbeRequest, name: string) => string;
  accessBody: (q: ProbeRequest, name: string) => unknown;
} = await import(/* @vite-ignore */ pathToFileURL(
  join(__dirname, '../../../../../../scripts/ci/role-policy-probe.mjs'),
).href);

const NAME = 'role-policy-probe-0a1b2c3d';
const SUB = '00000000-1111-2222-3333-444444444444';
/** Configured, so a missing setting is not what stops a request. */
const CONFIGURED = {
  LOOM_SUBSCRIPTION_ID: SUB, LOOM_DLZ_RG: 'rg-dlz', LOOM_ADMIN_RG: 'rg-admin', LOOM_ADF_NAME: 'adf-own',
  LOOM_SYNAPSE_WORKSPACE: 'syn-own', LOOM_SYNAPSE_DEDICATED_POOL: 'poolown', LOOM_SYNAPSE_RG: 'rg-dlz',
  LOOM_AOAI_ENDPOINT: 'https://aoai-own.openai.azure.com', LOOM_AOAI_ACCOUNT: 'aoai-own',
  LOOM_FOUNDRY_NAME: 'foundry-own', LOOM_FOUNDRY_RG: 'rg-admin', LOOM_APIM_NAME: 'apim-own', LOOM_APIM_RG: 'rg-admin',
  LOOM_EVENTHUB_NAMESPACE: 'ehown', LOOM_EVENTHUB_RG: 'rg-dlz', LOOM_EVENTHUB_SUB: SUB,
  LOOM_KUSTO_CLUSTER_URI: 'https://adxown.eastus2.kusto.windows.net',
  LOOM_BRONZE_URL: 'https://lakeown.dfs.core.windows.net/bronze',
  LOOM_LOG_ANALYTICS_WORKSPACE_ID: SUB, LOOM_FLIGHTSQL_URL: 'https://flight.internal', LOOM_FLIGHT_TICKET_SECRET: 'unit',
  LOOM_DUCKDB_URL: 'http://duckdb.internal', LOOM_COSMOS_ENDPOINT: 'https://cosmosown.documents.azure.com',
};

async function invoke(q: ProbeRequest) {
  const url = `http://localhost${probe.accessPath(q, NAME)}`;
  const body = probe.accessBody(q, NAME);
  const req: any = new Request(url, body === undefined
    ? { method: q.method }
    : { method: q.method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../../${q.route}/route`);
  const params = Promise.resolve({ id: NAME, name: NAME, type: NAME, jobId: NAME, batchId: NAME });
  const res: Response = await mod[q.method](req, { params });
  return { status: res.status, body: await res.json() };
}

const INVENTORY = /^\/subscriptions\/[^/]+\/resourceGroups\/rg-[a-z]+\/resources$/;

/** The recorded calls that are not a read of the random name. */
const unsafe = () => h.calls.filter((c) => {
  if (c.kind !== 'http') return true;
  const url = new URL(c.url!);
  // The deployment's own list, read by the check itself, and the tag query of a failed factory read.
  if (c.method === 'GET') return !(INVENTORY.test(url.pathname) || decodeURIComponent(c.url!).includes(NAME));
  if (url.pathname === '/providers/Microsoft.ResourceGraph/resources') return false;
  if (url.pathname === '/v1/rest/mgmt') {
    const sent = JSON.parse(c.body ?? '{}') as { db?: string; csl?: string };
    return !(sent.db === NAME && /^\.show /.test(sent.csl ?? ''));
  }
  return true;
});

const configure = (env: Record<string, string>) => {
  vi.unstubAllEnvs();
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
};

const connect = Socket.prototype.connect;
const { lookup } = dns;
beforeAll(() => {
  (Socket.prototype as any).connect = function record(this: Socket) {
    h.calls.push({ kind: 'socket' });
    process.nextTick(() => this.destroy(new Error('no socket in tests')));
    return this;
  };
  // A driver resolves the host first, and a test host never resolves.
  (dns as any).lookup = (_host: string, ...rest: any[]) => {
    h.calls.push({ kind: 'socket' });
    process.nextTick(() => rest[rest.length - 1](Object.assign(new Error('no DNS in tests'), { code: 'ENOTFOUND' })));
  };
});
afterAll(() => { Socket.prototype.connect = connect; dns.lookup = lookup; });

beforeEach(() => {
  h.calls = [];
  h.oid = 'admin-oid';
  h.open = false;
  configure(CONFIGURED);
  vi.stubGlobal('fetch', async (input: any, init: RequestInit = {}) => {
    const url = String(input?.url ?? input);
    h.calls.push({ kind: 'http', method: init.method ?? 'GET', url, body: typeof init.body === 'string' ? init.body : undefined });
    return INVENTORY.test(new URL(url).pathname)
      ? new Response(JSON.stringify({ value: [] }))
      : new Response(JSON.stringify({ error: { code: 'NotFound', message: 'not found' } }), { status: 404 });
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the recorders', () => {
  // Without these, an empty list below would mean nothing.
  it.each([
    ['an ARM write', { route: 'items/synapse-spark-pool/[id]', method: 'PUT', body: {} }, 'http'],
    ['a store write', { route: 'duckdb/query', method: 'POST', body: { sql: 'SELECT 1' } }, 'store-create'],
    ['a SQL connection', { route: 'lakehouse/preview', method: 'GET', query: { container: 'bronze', path: 'a.csv' } }, 'socket'],
  ] as Array<[string, ProbeRequest, string]>)('see %s', async (_name, q, kind) => {
    await invoke(q).catch(() => undefined);
    expect(unsafe().map((c) => c.kind)).toContain(kind);
  }, 120_000);
});

const cases = probe.RESOURCE_REQUESTS.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]);

describe.each(cases)('%s', (_name, q) => {
  // Red when the handler answers another status, code or text than the probe expects.
  it('refuses a caller with no role as the probe expects', async () => {
    h.oid = 'someone-else';
    const r = await invoke(q);
    const { refusal } = q;
    if (refusal === 'lookup') expect([r.status, r.body.ok]).toEqual([404, false]);
    else if (refusal === 'forbidden') expect([r.status, r.body.error]).toEqual([403, 'forbidden']);
    else if (typeof refusal === 'object') {
      expect(r.status).toBe(refusal.status);
      if (refusal.code) expect(r.body.code).toBe(refusal.code);
      else expect(r.body.error).toBe(refusal.error);
    } else expect([r.status, r.body.code]).toEqual([403, 'admin_only']);
    // Red on any call before the refusal other than the read of the deployment's own list.
    expect(h.calls.filter((c) => !(c.kind === 'http' && c.method === 'GET' && INVENTORY.test(new URL(c.url!).pathname)))).toEqual([]);
  }, 120_000);

  // An unset setting must not answer before the role rule, or the probe would call it a defect.
  it.runIf(q.refusal === undefined || q.refusal === 'forbidden')('refuses the same on a console with nothing configured', async () => {
    h.oid = 'someone-else';
    configure({});
    const r = await invoke(q);
    expect([r.status, r.body.code ?? r.body.error]).toEqual([403, q.refusal ?? 'admin_only']);
  }, 120_000);

  // The storage rule is not one that `open` removes; see the next block.
  it.runIf(q.route !== 'duckdb/query')('with the check removed makes no changing call and reads only the random name', async () => {
    h.open = true;
    const r = await invoke(q);
    // Red when the request never got past the check, which would make the next line empty.
    expect([401, 403, 409]).not.toContain(r.status);
    expect(unsafe()).toEqual([]);
  }, 120_000);
});

describe('duckdb/query', () => {
  it('is refused by the storage rule before any call in another format too', async () => {
    h.oid = 'someone-else';
    const q = probe.RESOURCE_REQUESTS.find((x) => x.route === 'duckdb/query')!;
    // Red when the storage rule covers only Iceberg.
    const body = JSON.parse(JSON.stringify(q.body).replace('iceberg', 'delta'));
    const r = await invoke({ ...q, body });
    expect([r.status, r.body.code, h.calls]).toEqual([403, 'endpoint_refused', []]);
  }, 120_000);
});

describe('admin controls', () => {
  const controls = probe.FAMILY_CONTROLS.filter((q) => probe.RESOURCE_ROUTES.includes(q.route));
  it.each(controls.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]))('%s', async (_name, q) => {
    const r = await invoke(q);
    // Red when validation answers another status, or the control reaches a service.
    expect([r.status, h.calls]).toEqual([q.accepts, []]);
  }, 120_000);
  it('has one per family', () => expect(controls).toHaveLength(10));
});

describe('the incomplete-list answer', () => {
  it('is the text the probe reports as unmeasured', async () => {
    h.oid = 'someone-else';
    vi.resetModules();
    const { denyUnlessDeploymentResource } = await vi.importActual<any>('@/lib/api/deployment-resource');
    vi.stubEnv('LOOM_ADMIN_RG', 'rg-other');
    const next = 'https://management.azure.com/subscriptions/s/resourceGroups/rg-other/resources?page=2';
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ value: [], nextLink: next })));
    const res: Response = await denyUnlessDeploymentResource(
      `/subscriptions/${SUB}/resourceGroups/${NAME}/providers/Microsoft.CognitiveServices/accounts/${NAME}`,
    );
    const body = await res.json();
    expect([res.status, body.code, body.error]).toEqual([503, 'inventory_incomplete', probe.INVENTORY_INCOMPLETE]);
  }, 120_000);
});
