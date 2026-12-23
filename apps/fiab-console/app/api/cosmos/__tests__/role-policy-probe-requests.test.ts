/**
 * The live role-policy probe (scripts/ci/role-policy-probe.mjs) claims its
 * requests change nothing even if the check they probe were missing. This runs
 * each one PAST the role check, as a tenant admin, and records which Azure
 * client functions it reaches.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => ({ claims: { oid: 'admin-oid', groups: [] }, exp: 9_999_999_999 }),
}));

function recording(actual: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    const isClass = typeof value === 'function' && /^class\s/.test(Function.prototype.toString.call(value));
    out[name] = typeof value !== 'function' || isClass
      ? value
      : async () => { h.calls.push(name); return {}; };
  }
  return out;
}

vi.mock('@/lib/azure/cosmos-account-client', async (importActual) => ({
  ...recording(await importActual<Record<string, unknown>>()),
  cosmosConfigGate: () => null,
}));
vi.mock('@/lib/azure/cosmos-data-client', async (importActual) =>
  recording(await importActual<Record<string, unknown>>()));

interface ProbeRequest { route: string; method: string; body?: unknown }

const probe: {
  PROBE_REQUESTS: ProbeRequest[];
  adminWriteRequest: (db: string) => ProbeRequest;
} = await import(/* @vite-ignore */ pathToFileURL(
  join(__dirname, '../../../../../../scripts/ci/role-policy-probe.mjs'),
).href);

async function invoke(q: ProbeRequest) {
  const url = `http://localhost/api/cosmos/${q.route}`;
  const req: any = new Request(url, q.body === undefined
    ? { method: q.method }
    : { method: q.method, body: JSON.stringify(q.body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ `../${q.route}/route`);
  const res: Response = await mod[q.method](req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  h.calls = [];
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://acct-loom.documents.azure.us:443/');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-loom');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_ENDPOINT', '');
  vi.stubEnv('LOOM_COSMOS_DATABASE', 'control-db');
});
afterEach(() => { vi.unstubAllEnvs(); });

/** The only client functions a probe request may reach: reads that take no name. */
const NAMELESS_READS: Record<string, string> = {
  'GET account': 'getAccountInfo',
  'GET account-management': 'getAccountManagement',
  'GET databases': 'listSqlDatabases',
};

describe.each(probe.PROBE_REQUESTS.map((q): [string, ProbeRequest] => [`${q.method} ${q.route}`, q]))(
  '%s',
  (name, q) => {
    // Account settings are refused on Loom's own account, so use another one too.
    it.each(['acct-loom', 'acct-customer'])('reaches no write on %s', async (account) => {
      vi.stubEnv('LOOM_COSMOS_ACCOUNT', account);
      await invoke(q);
      expect(h.calls).toEqual(NAMELESS_READS[name] ? [NAMELESS_READS[name]] : []);
    });
  },
);

describe('the admin write request', () => {
  it('is refused as loom_own_store before any client call', async () => {
    const r = await invoke(probe.adminWriteRequest('control-db'));
    expect([r.status, r.body.code, h.calls]).toEqual([403, 'loom_own_store', []]);
  });

  it('reaches only a delete when that refusal does not apply', async () => {
    vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
    await invoke(probe.adminWriteRequest('control-db'));
    expect(h.calls).toEqual(['deleteItem']);
  });
});
