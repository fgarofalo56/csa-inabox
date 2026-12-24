/**
 * The Databricks workspace host on the catalog routes. The real Unity Catalog
 * client runs; only its token, the network, ARM and the store are replaced, so
 * "refused" is read as zero token requests and zero requests to any host.
 *
 * What breaks these: removing the check in `ucFetch` or in the asset / lineage
 * routes (a refused host then gets a token), moving it after `dbxToken()`, or
 * dropping the admin gate on registration.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any,
  token: vi.fn(async () => ({ token: 'dbx', expiresOnTimestamp: Date.now() + 3_600_000 })),
  net: vi.fn(),
  list: vi.fn(),
  rows: [] as any[],
  upsert: vi.fn(),
}));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => h.session }));
vi.mock('@azure/identity', () => {
  class Cred { getToken = h.token; }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/azure/fetch-with-timeout', async (orig) => ({ ...(await orig<any>()), fetchWithTimeout: h.net }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: h.list }));
vi.mock('@/lib/azure/unity-audit', async (orig) => ({ ...(await orig<any>()), recordUnityCall: vi.fn() }));
vi.mock('@/lib/azure/databricks-discovery', () => ({ listDatabricksWorkspaces: vi.fn(async () => []) }));
vi.mock('@/lib/azure/onelake-catalog-client', () => ({
  listOneLakeWorkspaces: vi.fn(async () => []), getWorkspaceLineage: vi.fn(), OneLakeLineageNotSupportedError: class extends Error {},
}));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  auditLogContainer: async () => ({ items: { create: vi.fn() } }),
  metastoreRegistrationsContainer: async () => ({
    item: (id: string, pk: string) => ({ read: async () => ({ resource: h.rows.find((r) => r.id === id && r.tenantId === pk) }) }),
    items: {
      query: (q: any) => ({
        fetchAll: async () => {
          const tenants = q.parameters.map((p: any) => p.value);
          return { resources: h.rows.filter((r) => tenants.includes(r.tenantId)) };
        },
      }),
      upsert: async (d: any) => { h.upsert(structuredClone(d)); h.rows = [...h.rows.filter((r) => !(r.id === d.id && r.tenantId === d.tenantId)), d]; },
    },
  }),
}));

import { GET as ASSET } from '../asset/[id]/route';
import { GET as LINEAGE } from '../lineage/route';
import { GET as LIST, POST as REGISTER } from '../metastores/route';
import { resetEndpointCache } from '@/lib/azure/endpoint-host-policy';
import { assertUcHost, getTable, resolveWorkspaceHostnames } from '@/lib/azure/unity-catalog-client';

const ENV = ['LOOM_DATABRICKS_HOSTNAME', 'LOOM_DATABRICKS_HOSTNAMES', 'LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_UC_BACKEND', 'LOOM_UNITY_URL', 'LOOM_UNITY_TOKEN', 'LOOM_CLOUD'];
let saved: Record<string, string | undefined>;

const OWN = 'adb-1.1.azuredatabricks.net';
const OTHER = 'adb-9.9.azuredatabricks.net';
const member = { claims: { oid: 'member', tid: 'tenant-1' } };
const admin = { claims: { oid: 'admin', tid: 'tenant-1', upn: 'admin@x' } };
const url = (path: string) => ({ nextUrl: new URL(`https://loom.example${path}`) }) as any;
const post = (body: unknown) => ({ json: async () => body, nextUrl: new URL('https://loom.example/'), headers: new Headers() }) as any;
const asset = (host: string) => ASSET(url(`/x?source=unity-catalog&host=${encodeURIComponent(host)}`), { params: Promise.resolve({ id: 'c.s.t' }) });
const lineage = (host: string) => LINEAGE(url(`/x?source=unity-catalog&id=c.s.t&host=${encodeURIComponent(host)}`), {} as any);
const hosts = () => h.net.mock.calls.map((c) => new URL(String(c[0])).host);
const nothingSent = () => { expect(h.token).not.toHaveBeenCalled(); expect(h.net).not.toHaveBeenCalled(); };

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_DATABRICKS_HOSTNAME = OWN;
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  h.session = member;
  h.rows = [];
  h.token.mockClear();
  h.upsert.mockClear();
  h.net.mockReset().mockImplementation(async () => new Response(JSON.stringify({ catalogs: [{ name: 'main' }], upstreams: [], downstreams: [] }), { status: 200 }));
  h.list.mockReset().mockResolvedValue({ hosts: [], incomplete: '' });
  resetEndpointCache();
});
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe.each([['asset', asset], ['lineage', lineage]] as const)('GET /api/catalog/%s', (_n, call) => {
  it.each([
    ['another site', 'example.com'],
    ['a look-alike suffix', 'adb-1.azuredatabricks.net.example.com'],
    ['a host hidden behind user information', `${OWN}@example.com`],
    ['a host followed by a path', 'example.com/x'],
    ['a workspace outside the authorized subscriptions', OTHER],
  ])('refuses %s with no token and no request', async (_w, host) => {
    const res = await call(host);
    expect([400, 403]).toContain(res.status);
    expect((await res.json()).ok).toBe(false);
    nothingSent();
  });

  it('answers 503 when ARM cannot be read, with no token and no request', async () => {
    h.list.mockResolvedValue({ hosts: [], incomplete: 'HTTP 429' });
    expect((await call(OTHER)).status).toBe(503);
    nothingSent();
  });

  it('reads the configured workspace, and one ARM lists, from that host', async () => {
    expect((await call(OWN)).status).toBe(200);
    expect(new Set(hosts())).toEqual(new Set([OWN]));
    h.net.mockClear();
    h.list.mockResolvedValue({ hosts: [OTHER], incomplete: '' });
    expect((await call(OTHER)).status).toBe(200);
    expect(new Set(hosts())).toEqual(new Set([OTHER]));
    expect(h.token).toHaveBeenCalled();
  });
});

describe('the client itself', () => {
  // Breaks if the check moves out of `ucFetch` to the routes only.
  it('refuses a host for any caller, before the token', async () => {
    await expect(getTable('example.com', 'c.s.t')).rejects.toMatchObject({ status: 403 });
    nothingSent();
  });

  it('keeps using the Loom Unity server when that is the backend', async () => {
    process.env.LOOM_UC_BACKEND = 'oss';
    process.env.LOOM_UNITY_URL = 'http://loom-unity:8080';
    process.env.LOOM_UNITY_TOKEN = 'fixture';
    expect(await resolveWorkspaceHostnames()).toEqual(['loom-unity:8080']);
    expect(await assertUcHost('loom-unity:8080')).toBe('loom-unity:8080');
    await getTable('loom-unity:8080', 'c.s.t');
    expect(hosts()).toEqual(['loom-unity:8080']);
    expect(h.list).not.toHaveBeenCalled();
  });
});

const rec = (host: string, tid = 'tenant-1') => ({ host, tid, setBy: 'admin@x', setByOid: 'admin', at: 't' });
const row = (host: string, tenantId: string, adminRecord?: unknown) => ({ id: host, workspaceUrl: host, tenantId, ...(adminRecord ? { adminRecord } : {}) });

describe('registrations', () => {
  it("federates the caller's tenant's admin registrations and no other row", async () => {
    h.rows = [
      row('adb-2.2.azuredatabricks.net', 'tenant-1', rec('adb-2.2.azuredatabricks.net')),
      row('adb-3.3.azuredatabricks.net', 'tenant-1'), // no record
      row('adb-4.4.azuredatabricks.net', 'member'), // kept under the user's id
      row('adb-5.5.azuredatabricks.net', 'tenant-2', rec('adb-5.5.azuredatabricks.net', 'tenant-2')),
    ];
    expect(await resolveWorkspaceHostnames()).toEqual([OWN, 'adb-2.2.azuredatabricks.net']);
  });

  it('lists an older row as not in use, until the same workspace is registered', async () => {
    h.rows = [row(OTHER, 'member')];
    const before = await (await LIST(url('/x'), {} as any)).json();
    expect(before.registrations.map((r: any) => [r.workspaceUrl, r.adminRegistered])).toEqual([[OTHER, false]]);
    h.rows.push(row(OTHER, 'tenant-1', rec(OTHER)));
    const after = await (await LIST(url('/x'), {} as any)).json();
    expect(after.registrations.map((r: any) => [r.tenantId, r.adminRegistered])).toEqual([['tenant-1', true]]);
  });

  it('refuses a caller who is not a tenant admin before anything is sent or saved', async () => {
    const res = await REGISTER(post({ source: 'unity-catalog', hostname: OTHER }), {} as any);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, code: 'admin_only', remediation: expect.stringContaining('tenant admin') });
    nothingSent();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it.each(['example.com', 'adb-1.azuredatabricks.net.example.com', 'adb-1.1.databricks.azure.us', `x@${OTHER}`])(
    'refuses a tenant admin the host %s', async (hostname) => {
      h.session = admin;
      const res = await REGISTER(post({ source: 'unity-catalog', hostname }), {} as any);
      expect([400, 403]).toContain(res.status);
      nothingSent();
      expect(h.upsert).not.toHaveBeenCalled();
    });

  it("saves a tenant admin's registration with their record, and it is then in use for the tenant", async () => {
    h.session = admin;
    h.rows = [{ ...row(OTHER, 'admin'), workspaceName: 'Kept name', registeredAt: '2026-01-01T00:00:00Z' }];
    const res = await REGISTER(post({ source: 'unity-catalog', hostname: `https://${OTHER}/`, adminRecord: rec('example.com') }), {} as any);
    expect(res.status).toBe(200);
    expect(h.upsert.mock.calls[0][0]).toMatchObject({
      id: OTHER, tenantId: 'tenant-1', workspaceName: 'Kept name', registeredAt: '2026-01-01T00:00:00Z',
      adminRecord: { host: OTHER, tid: 'tenant-1', setByOid: 'admin' },
    });
    h.session = member;
    expect((await asset(OTHER)).status).toBe(200);
  });
});
