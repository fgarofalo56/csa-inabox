/**
 * The live role-policy probe (scripts/ci/role-policy-probe.mjs) claims its
 * PostgreSQL requests connect to nothing, request no token, run no SQL and
 * write nothing, and that a lookup of a random id answers them first. This runs
 * each one against the real handler, as a tenant admin (past any role check)
 * and as a caller with no role, over an empty store, with every way out of the
 * process recorded: token, fetch, PostgreSQL client, Cosmos write.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ oid: 'admin-oid', calls: [] as string[] }));

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => ({ claims: { oid: h.oid, groups: [], upn: 'p@automation.invalid' }, exp: 9_999_999_999 }),
}));
vi.mock('@/lib/auth/load-domains', () => ({ loadTenantDomains: async () => [] }));
/** The console records activity for every signed-in caller; the probe says so. */
vi.mock('@/lib/estate/estate-activity', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  recordHumanActivity: () => {},
}));
vi.mock('@azure/identity', async (importActual) => {
  class Recorded {
    async getToken(): Promise<never> {
      h.calls.push('token');
      throw new Error('no token in tests');
    }
  }
  const actual = await importActual<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual)
    .map(([name, value]) => [name, /Credential$/.test(name) ? Recorded : value]));
});
vi.mock('pg', () => {
  class Client {
    on() {}
    async connect() { h.calls.push('pg-connect'); throw new Error('no server in tests'); }
    async query() { h.calls.push('sql'); return { rows: [], fields: [] }; }
    async end() {}
  }
  return { Client, Pool: Client, default: { Client, Pool: Client } };
});
vi.mock('@/lib/azure/cosmos-client', async (importActual) => {
  const wrote = (what: string) => async () => { h.calls.push(`cosmos-${what}`); return {}; };
  const none = async () => ({ resources: [] });
  const container = {
    items: { query: () => ({ fetchAll: none, fetchNext: none }), create: wrote('create'), upsert: wrote('upsert') },
    item: () => ({
      read: async () => ({ resource: undefined }),
      replace: wrote('replace'), delete: wrote('delete'), patch: wrote('patch'),
    }),
  };
  const actual = await importActual<Record<string, unknown>>();
  return Object.fromEntries(Object.entries(actual).map(([name, value]) => [
    name, /Container$/.test(name) && typeof value === 'function' ? async () => container : value,
  ]));
});

interface ProbeRequest {
  route: string;
  method: string;
  body?: unknown;
  query?: Record<string, string>;
}

const probe: {
  PG_REQUESTS: ProbeRequest[];
  accessPath: (q: ProbeRequest, name: string) => string;
} = await import(/* @vite-ignore */ pathToFileURL(
  join(__dirname, '../../../../../../../scripts/ci/role-policy-probe.mjs'),
).href);

const NAME = 'role-policy-probe-0a1b2c3d';

async function invoke(q: ProbeRequest) {
  const url = `http://localhost${probe.accessPath(q, NAME)}`;
  const req: any = new Request(url, q.body === undefined
    ? { method: q.method }
    : { method: q.method, body: JSON.stringify(q.body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../../../${q.route}/route`);
  const res: Response = await mod[q.method](req, { params: Promise.resolve({ id: NAME, type: NAME, vertexId: NAME }) });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  h.calls = [];
  h.oid = 'admin-oid';
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  // Configured, so a missing setting is not what stops a request.
  vi.stubEnv('LOOM_SUBSCRIPTION_ID', '00000000-1111-2222-3333-444444444444');
  vi.stubEnv('LOOM_POSTGRES_AAD_USER', 'probe-principal');
  vi.stubEnv('LOOM_POSTGRES_HOST', 'probe.postgres.database.azure.com');
  vi.stubGlobal('fetch', async () => { h.calls.push('fetch'); throw new Error('no network in tests'); });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('the recorders', () => {
  // Without this, an empty call list below would mean nothing.
  it('see a handler that does reach the control plane', async () => {
    await invoke({ route: 'items/postgres-flexible-server', method: 'GET' });
    expect(h.calls).toContain('token');
  // The first import of a handler is slow on a cold cache; a timeout here would
  // record its late token call in the next test.
  }, 120_000);
});

describe.each(probe.PG_REQUESTS.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]))('%s', (_name, q) => {
  it('past any role check reaches no token, network, server or write', async () => {
    const r = await invoke(q);
    expect(h.calls).toEqual([]);
    expect([400, 404]).toContain(r.status);
  });

  it('answers a caller with no role with the lookup 404 the probe expects', async () => {
    h.oid = 'someone-else';
    const r = await invoke(q);
    expect([r.status, r.body.ok, h.calls]).toEqual([404, false, []]);
  });
});
