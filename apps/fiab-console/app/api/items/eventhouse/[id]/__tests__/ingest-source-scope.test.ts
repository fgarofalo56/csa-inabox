/**
 * The storage source of the eventhouse Get Data preview and ingest step.
 *
 * The real storage check runs (`admitStorageRead`, `admitSasUrl`, the endpoint
 * policy). Replaced: the item guard, item access, the lakehouse binding, ARM,
 * the storage token and the network. "Refused" is read as zero token requests,
 * zero fetches and zero Kusto commands.
 *
 * What breaks these: requesting the token before the check, following a
 * redirect, adding a token to a SAS URL, or handing the caller's own string to
 * the fetch or to `.ingest`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: { claims: { oid: 'member', tid: 't1' } } as any,
  denied: null as Response | null,
  token: vi.fn(async () => ({ token: 'store' })),
  net: vi.fn(),
  kusto: vi.fn(async () => ({ executionMs: 1, rowCount: 1 })),
  list: vi.fn(),
  access: vi.fn(),
  storage: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: () => h.session }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: h.token }) }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: h.list }));
vi.mock('@/lib/azure/cosmos-client', () => ({
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; }, executeMgmtCommand: h.kusto, ingestInline: vi.fn(),
}));
vi.mock('@/lib/auth/item-access', () => ({ resolveItemAccessByOid: h.access }));
vi.mock('@/lib/azure/lakehouse-abfss', () => ({
  buildLakehouseAbfssUri: (c: string, a: string, p: string) => `abfss://${c}@${a}.dfs.core.windows.net/${p}`,
  lakehouseStorageWithheldFields: vi.fn(),
  listLakehouseRootFacts: vi.fn(async () => [
    { id: 'lh1', lakehouseRoot: 'lakehouses/Sales--lh1', adlsContainer: 'bronze' },
    { id: 'lh2', lakehouseRoot: 'lakehouses/Hr--lh2', adlsContainer: 'bronze' },
    { id: 'lh3', lakehouseRoot: 'lakehouses/Old--lh3' }, // a row that records no container
  ]),
  resolveLakehouseStorage: h.storage,
}));
const ITEM = { id: 'eh-1', itemType: 'eventhouse', workspaceId: 'ws-1', state: {} };
vi.mock('../../../_lib/adx-item-scope', () => ({
  guardAdxItemRequest: vi.fn(async () => (h.denied ? { res: h.denied } : { ctx: { item: ITEM, session: h.session } })),
  scopeAdxDatabase: vi.fn(async (_i: unknown, db: string) => ({ ok: true, database: db })),
}));

import { resetEndpointCache } from '@/lib/azure/endpoint-host-policy';
import { resetStorageReadCache } from '@/app/api/lakehouse/_lib/storage-read';
import { POST as PREVIEW } from '../ingest/preview/route';
import { POST as INGEST } from '../ingest/route';

const ENV = ['LOOM_BRONZE_URL', 'LOOM_LANDING_URL', 'LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_CLOUD'];
let saved: Record<string, string | undefined>;
const ctx = { params: Promise.resolve({ id: 'eh-1' }) } as any;
const req = (body: unknown) => ({ headers: { get: () => 'application/json' }, json: async () => body }) as any;
const preview = (url: string) => PREVIEW(req({ url }), ctx);
const ingest = (path: string) => INGEST(req({ kind: 'onelake', database: 'db', table: 'T', oneLakePath: path }), ctx);
const DFS = 'https://lake.dfs.core.windows.net';
const MINE = 'lakehouses/Sales--lh1/Files/a b.csv';

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_BRONZE_URL = `${DFS}/bronze`;
  process.env.LOOM_SUBSCRIPTION_ID = 'sub';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  h.session = { claims: { oid: 'member', tid: 't1' } };
  h.denied = null;
  for (const m of [h.token, h.kusto]) m.mockClear();
  h.net.mockReset().mockImplementation(async () => new Response('id,name\n1,x\n', { status: 206 }));
  vi.stubGlobal('fetch', h.net);
  h.list.mockReset().mockResolvedValue({ hosts: [], incomplete: '' });
  // The caller can open lakehouse lh1 and report rep-1.
  h.access.mockReset().mockImplementation(async (_s: any, id: string, type: string) =>
    ((id === 'lh1' || id === 'lh3') && type === 'lakehouse') || (id === 'rep-1' && type === 'report') ? { item: { id, workspaceId: 'w' }, canWrite: false } : null);
  h.storage.mockReset().mockImplementation(async (id: string) => {
    const root = id === 'lh3' ? 'lakehouses/Old--lh3' : 'lakehouses/Sales--lh1';
    return { ok: true, bound: { abfss: `abfss://bronze@lake.dfs.core.windows.net/${root}`, container: 'bronze', root } };
  });
  resetEndpointCache();
  resetStorageReadCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

const REFUSED: Array<[string, string, number]> = [
  ['another site', 'https://example.com/bronze/x.csv', 403],
  ['a look-alike storage host', 'https://lake.dfs.core.windows.net.example.com/bronze/x.csv', 403],
  ['a host hidden behind user information', 'https://lake.dfs.core.windows.net@example.com/bronze/x.csv', 400],
  ['an abfss path to another site', 'abfss://bronze@example.com/x.csv', 403],
  ['an account outside the deployment', `https://stranger.dfs.core.windows.net/bronze/${MINE}`, 403],
  ['the Azure Government host in Commercial', `https://lake.dfs.core.usgovcloudapi.net/bronze/${MINE}`, 403],
  ["another lakehouse's file", `${DFS}/bronze/lakehouses/Hr--lh2/Files/a.csv`, 403],
  ['a root that only starts the same', `${DFS}/bronze/lakehouses/Sales--lh1-old/a.csv`, 403],
  ['the same path in another container', `${DFS}/silver/${MINE}`, 403],
  ['a path that climbs out', `abfss://bronze@lake.dfs.core.windows.net/lakehouses/Sales--lh1/../Hr--lh2/a.csv`, 400],
  ['a doubly encoded path', `${DFS}/bronze/lakehouses/Sales--lh1/%252e%252e/Hr--lh2/a.csv`, 400],
  ["another report's upload", `${DFS}/landing/report-uploads/rep-2/a.csv`, 403],
  ['a query without a signature', `${DFS}/bronze/lakehouses/Sales--lh1/a.csv?x=1`, 400],
];

describe('ingest preview', () => {
  it.each(REFUSED)('refuses %s, with no token and no fetch', async (_n, url, status) => {
    const res = await preview(url);
    expect(res.status).toBe(status);
    expect((await res.json()).error).toEqual(expect.any(String));
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });

  it('asks for the item first', async () => {
    h.denied = new Response('{"ok":false}', { status: 404 });
    expect((await preview(`${DFS}/bronze/${MINE}`)).status).toBe(404);
    expect(h.token).not.toHaveBeenCalled();
    expect(h.net).not.toHaveBeenCalled();
  });

  // Breaks if a failed lookup is read as access.
  it('answers 503 when access cannot be checked', async () => {
    h.access.mockRejectedValue(new Error('store down'));
    expect((await preview(`${DFS}/bronze/${MINE}`)).status).toBe(503);
    expect(h.token).not.toHaveBeenCalled();
  });

  it.each([
    ['https', `${DFS}/bronze/lakehouses/Sales--lh1/Files/a%20b.csv`],
    ['abfss', `abfss://bronze@lake.dfs.core.windows.net/${MINE}`],
  ])("reads a file in the caller's lakehouse (%s) with the token, and does not follow redirects", async (_n, url) => {
    const res = await preview(url);
    expect(res.status).toBe(200);
    expect((await res.json()).columns.length).toBe(2);
    const [target, init] = h.net.mock.calls[0];
    expect(target).toBe(`${DFS}/bronze/lakehouses/Sales--lh1/Files/a%20b.csv`);
    expect(init.redirect).toBe('manual');
    expect(init.headers.Authorization).toBe('Bearer store');
  });

  // Breaks if only the path is compared with the lakehouse, and not the account and the container.
  it("refuses the lakehouse's path on another account or container of the deployment", async () => {
    h.list.mockResolvedValue({ hosts: ['https://other.dfs.core.windows.net/'], incomplete: '' });
    for (const url of [`https://other.dfs.core.windows.net/bronze/${MINE}`, `${DFS}/silver/lakehouses/Old--lh3/a.csv`]) {
      const res = await preview(url);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toContain('not in the storage of a lakehouse you can open');
    }
    expect(h.token).not.toHaveBeenCalled();
    expect((await preview(`${DFS}/bronze/lakehouses/Old--lh3/a.csv`)).status).toBe(200);
  });

  it('reads an upload of a report the caller can open', async () => {
    expect((await preview(`${DFS}/landing/report-uploads/rep-1/a.csv`)).status).toBe(200);
  });

  it('answers 502 for a redirect, without a second request', async () => {
    h.net.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://example.com/' } }));
    expect((await preview(`${DFS}/bronze/${MINE}`)).status).toBe(502);
    expect(h.net).toHaveBeenCalledTimes(1);
  });

  it('lets a tenant admin read any path, on an account of the deployment only', async () => {
    h.session = { claims: { oid: 'admin', tid: 't1' } };
    expect((await preview(`${DFS}/bronze/lakehouses/Hr--lh2/Files/a.csv`)).status).toBe(200);
    h.token.mockClear();
    expect((await preview('https://stranger.dfs.core.windows.net/bronze/a.csv')).status).toBe(403);
    expect(h.token).not.toHaveBeenCalled();
  });

  // Breaks if a SAS read is given the token, or if `sig=` alone lifts the host check.
  it('reads a SAS URL without a token, on a storage host only', async () => {
    const sas = 'https://partner.blob.core.windows.net/c/a.csv?sv=1&sig=abc';
    expect((await preview(sas)).status).toBe(200);
    expect(h.net.mock.calls[0][0]).toBe(sas);
    expect(h.net.mock.calls[0][1].headers.Authorization).toBeUndefined();
    expect(h.net.mock.calls[0][1].redirect).toBe('manual');
    h.net.mockClear();
    expect((await preview('https://example.com/a.csv?sig=abc')).status).toBe(403);
    expect(h.net).not.toHaveBeenCalled();
    expect(h.token).not.toHaveBeenCalled();
  });
});

describe('ingest from storage', () => {
  it.each(REFUSED)('refuses %s, with no Kusto command', async (_n, url, status) => {
    expect((await ingest(url)).status).toBe(status);
    expect(h.kusto).not.toHaveBeenCalled();
  });
  it.each([`${DFS}/bronze/a.csv;secretkey`, 'https://partner.blob.core.windows.net/c/a.csv?sig=abc;managed_identity=other'])(
    'refuses the option in %s', async (path) => {
      expect((await ingest(path)).status).toBe(400);
      expect(h.kusto).not.toHaveBeenCalled();
    });
  it('runs the command with the rebuilt address and a known option', async () => {
    expect((await ingest(`abfss://bronze@lake.dfs.core.windows.net/lakehouses//Sales--lh1/a.csv;managed_identity=system`)).status).toBe(200);
    expect(h.kusto).toHaveBeenCalledWith('db', expect.stringContaining("(h'abfss://bronze@lake.dfs.core.windows.net/lakehouses/Sales--lh1/a.csv;managed_identity=system')"));
  });
});
