/**
 * The live role-policy probe (scripts/ci/role-policy-probe.mjs) claims that its
 * shared-service requests change nothing and read nothing real. This runs each
 * one against the real handler with only the session, the stores and the
 * network replaced, and records every way out of the process: HTTP call,
 * socket, store write.
 *   - as a caller with no role: the handler gives the refusal the probe expects
 *   - with the check removed: no changing call is made, and every read names
 *     the random name
 *   - an item named in `x-loom-item` is the one the rule looks up
 */
import dns from 'node:dns';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call { kind: string; method?: string; url?: string; body?: string }

/** A tenant admin passes every rule here, so the admin runs show a request with its check removed. */
const h = vi.hoisted(() => ({ oid: 'admin-oid', calls: [] as Call[], lookups: [] as string[] }));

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

/** A session made for the probe never signed in, so the sign-in cache holds no account for it. */
vi.mock('@/lib/auth/msal', async (importActual) => ({
  ...(await (importActual as Actual)()),
  getMsalClient: () => ({ getTokenCache: () => ({ getAllAccounts: async () => [] }) }),
}));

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

vi.mock('@/lib/auth/item-access', async (importActual) => {
  const m = await (importActual as Actual)();
  return {
    ...m,
    resolveItemAccessByOid: (session: unknown, id: string, type: string) => {
      h.lookups.push(`${type}/${id}`);
      return m.resolveItemAccessByOid(session, id, type);
    },
  };
});

interface ProbeRequest {
  route: string;
  method: string;
  body?: unknown;
  query?: Record<string, string>;
  refusal?: string | { status: number; code?: string; error?: string };
  accepts?: number;
  gated?: boolean;
  item?: string;
  underscored?: boolean;
}

const probe: {
  SHARED_REQUESTS: ProbeRequest[];
  SHARED_ROUTES: string[];
  FAMILY_CONTROLS: ProbeRequest[];
  accessItem: (q: ProbeRequest, name: string) => string | undefined;
  accessPath: (q: ProbeRequest, name: string) => string;
  accessBody: (q: ProbeRequest, name: string) => unknown;
} = await import(/* @vite-ignore */ pathToFileURL(
  join(__dirname, '../../../../../../scripts/ci/role-policy-probe.mjs'),
).href);

const NAME = 'role-policy-probe-0a1b2c3d';
const UNDERSCORED = NAME.replaceAll('-', '_');
const SUB = '00000000-1111-2222-3333-444444444444';
/** Configured, so a missing setting is not what stops a request. */
const CONFIGURED = {
  LOOM_SUBSCRIPTION_ID: SUB, LOOM_DLZ_RG: 'rg-dlz', LOOM_ADMIN_RG: 'rg-admin', LOOM_ADF_NAME: 'adf-own',
  LOOM_SYNAPSE_WORKSPACE: 'syn-own', LOOM_SYNAPSE_DEDICATED_POOL: 'poolown', LOOM_SYNAPSE_RG: 'rg-dlz',
  LOOM_AOAI_ENDPOINT: 'https://aoai-own.openai.azure.com', LOOM_AOAI_ACCOUNT: 'aoai-own',
  LOOM_FOUNDRY_NAME: 'foundry-own', LOOM_FOUNDRY_RG: 'rg-admin', LOOM_APIM_NAME: 'apim-own', LOOM_APIM_RG: 'rg-admin',
  LOOM_EVENTHUB_NAMESPACE: 'ehown', LOOM_EVENTHUB_RG: 'rg-dlz', LOOM_EVENTHUB_SUB: SUB,
  LOOM_KUSTO_CLUSTER_URI: 'https://adxown.eastus2.kusto.windows.net',
  LOOM_KUSTO_CLUSTER_NAME: 'adxown', LOOM_SERVICEBUS_NAMESPACE: 'sbown', LOOM_SERVICEBUS_RG: 'rg-dlz', LOOM_SERVICEBUS_SUB: SUB,
  LOOM_EVENTGRID_SUB: SUB, LOOM_EVENTGRID_RG: 'rg-dlz', LOOM_EVENTGRID_TOPICS_RG: 'rg-dlz',
  LOOM_DATABRICKS_HOSTNAME: 'adb-1.1.azuredatabricks.net', LOOM_DAB_RUNTIME_URL: 'http://dab.internal',
  LOOM_COSMOS_ENDPOINT: 'https://cosmosown.documents.azure.com',
};

async function invoke(q: ProbeRequest) {
  const url = `http://localhost${probe.accessPath(q, NAME)}`;
  const body = probe.accessBody(q, NAME);
  const item = probe.accessItem(q, NAME);
  const req: any = new Request(url, {
    method: q.method,
    headers: { ...(item && { 'x-loom-item': item }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../../${q.route}/route`);
  // The Spark session pool lists its pools when its module loads; that is no part of the request.
  await new Promise((r) => { setTimeout(r, 0); });
  h.calls = [];
  const segment = q.underscored ? UNDERSCORED : NAME;
  const params = Promise.resolve(Object.fromEntries([...q.route.matchAll(/\[([^\]]+)\]/g)].map((m) => [m[1], segment])));
  const res: Response = await mod[q.method](req, { params });
  return { status: res.status, body: await res.json() };
}

const INVENTORY = /^\/subscriptions\/[^/]+\/resourceGroups\/rg-[a-z]+\/resources$/;

/** The traces of a run are in the App Insights of the deployment's own ML workspace, whose record names it. */
const OWN_WORKSPACE = `/subscriptions/${SUB}/resourceGroups/rg-admin/providers/Microsoft.MachineLearningServices/workspaces/foundry-own`;

/** Key reads are POST calls; each must name an object with the random name. */
const KEY_READ = /\/(listAuthKeys|listKeys|listSecrets)$/;

/** The recorded calls that are not a read of the random name. */
const unsafe = () => h.calls.filter((c) => {
  if (c.kind !== 'http') return true;
  const url = new URL(c.url!);
  const random = [NAME, UNDERSCORED].some((n) => decodeURIComponent(c.url!).includes(n));
  if (c.method === 'GET') return !(INVENTORY.test(url.pathname) || url.pathname === OWN_WORKSPACE || random);
  // The workspace client asks once where its own workspace is.
  if (url.pathname === '/providers/Microsoft.ResourceGraph/resources') return false;
  return !(c.method === 'POST' && KEY_READ.test(url.pathname) && random);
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
  h.lookups = [];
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
    ['an ARM write', { route: 'eventhubs/network', method: 'PUT', body: {} }, 'http'],
    ['a delete of the random name', { route: 'synapse/datasets', method: 'DELETE', query: { name: 'PROBE' } }, 'http'],
    ['a store write', { route: 'items/eventstream/[id]/business-events', method: 'POST', body: { action: 'define', eventType: 'PROBE' } }, 'store-upsert'],
  ] as Array<[string, ProbeRequest, string]>)('see %s', async (_name, q, kind) => {
    await invoke(q).catch(() => undefined);
    expect(unsafe().map((c) => c.kind)).toContain(kind);
  }, 120_000);
});

const cases = probe.SHARED_REQUESTS.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]);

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
  it.runIf(!q.gated && (q.refusal === undefined || q.refusal === 'forbidden'))('refuses the same on a console with nothing configured', async () => {
    h.oid = 'someone-else';
    configure({});
    const r = await invoke(q);
    expect([r.status, r.body.code ?? r.body.error]).toEqual([403, q.refusal ?? 'admin_only']);
  }, 120_000);

  // Red when the setting's answer has a shape the probe would call a defect.
  it.runIf(q.gated)('names the missing setting, or refuses, on a console with nothing configured', async () => {
    h.oid = 'someone-else';
    configure({ LOOM_COSMOS_ENDPOINT: CONFIGURED.LOOM_COSMOS_ENDPOINT });
    const r = await invoke(q);
    expect(r.body.code === 'not_configured' || Boolean(r.body.gate?.missing) || r.body.gated || r.body.code === 'admin_only'
      || (q.refusal === 'lookup' && r.status === 404)).toBe(true);
    expect(h.calls).toEqual([]);
  }, 120_000);

  // Red when the header is not sent, or names a type the rule does not take.
  it.runIf(q.item)('is refused after the rule looks up the item it names', async () => {
    h.oid = 'someone-else';
    await invoke(q);
    expect(h.lookups).toContain(`${q.item}/${NAME}`);
  }, 120_000);

  it('with the check removed makes no changing call and reads only the random name', async () => {
    const r = await invoke(q);
    // Red when the request never got past the check, which would make the next line empty.
    expect([401, 403, 409]).not.toContain(r.status);
    expect(unsafe()).toEqual([]);
  }, 120_000);
});

describe('admin controls', () => {
  const controls = probe.FAMILY_CONTROLS.filter((q) => probe.SHARED_ROUTES.includes(q.route));
  it.each(controls.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]))('%s', async (_name, q) => {
    const r = await invoke(q);
    // Red when validation answers another status, or the control reaches a service.
    expect([r.status, h.calls]).toEqual([q.accepts, []]);
  }, 120_000);
  it('has one per family', () => expect(controls).toHaveLength(7));
});
