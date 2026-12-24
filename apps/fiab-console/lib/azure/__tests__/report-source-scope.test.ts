/**
 * What a report's Get Data source, a connection test and the Real-Time hub
 * picker may read as the Console identity.
 *
 * Replaced: Synapse, Kusto's credential and network, ARM, the store and item
 * access. The real resolver, storage check, database check and Kusto client run.
 *
 * What breaks these: building the executor before the check, letting the
 * resolver turn a refusal into an "unbound" gate, or trusting a cluster or
 * database name from the connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  session: null as any,
  token: vi.fn(async () => ({ token: 'k', expiresOnTimestamp: Date.now() + 3_600_000 })),
  net: vi.fn(),
  synapse: vi.fn(),
  list: vi.fn(),
  access: vi.fn(),
  conn: null as any,
  items: [] as any[],
  itemsDown: false,
  dfs: vi.fn(),
}));
vi.hoisted(() => { process.env.LOOM_KUSTO_CLUSTER_URI = 'https://own.eastus2.kusto.windows.net'; });
vi.mock('@/lib/auth/session', () => ({ getSession: () => h.session }));
vi.mock('@/lib/azure/workspace-credential-factory', async (orig) => ({ ...(await orig<any>()), workspaceScopedCredential: () => ({ getToken: h.token }) }));
vi.mock('@/lib/azure/arm-counted-fetch', async (orig) => ({ ...(await orig<any>()), armCountedFetch: h.net }));
vi.mock('@/lib/azure/endpoint-host-inventory', () => ({ listEndpointHosts: h.list }));
vi.mock('@/lib/azure/synapse-sql-client', async (orig) => ({
  ...(await orig<any>()), executeQuery: h.synapse, serverlessTarget: () => ({ server: 's', database: 'master' }),
}));
vi.mock('@/lib/azure/adls-client', async (orig) => ({
  ...(await orig<any>()), downloadFile: vi.fn(async () => { throw new Error('none'); }), getServiceClientFor: h.dfs,
}));
vi.mock('@/lib/azure/connections-store', async (orig) => ({ ...(await orig<any>()), loadConnection: async () => h.conn }));
vi.mock('@/lib/auth/item-access', () => ({ resolveItemAccessByOid: h.access }));
vi.mock('@/lib/auth/workspace-guard', async (orig) => ({
  ...(await orig<any>()), authorizeWorkspace: async (_s: any, ws: string) => (ws === 'mine' ? null : new Response(null, { status: 404 })),
}));
vi.mock('@/lib/azure/lakehouse-abfss', async (orig) => ({
  ...(await orig<any>()),
  listLakehouseRootFacts: async () => [{ id: 'lh1', lakehouseRoot: 'lakehouses/Sales--lh1', adlsContainer: 'bronze' }],
  resolveLakehouseStorage: async () => ({
    ok: true, bound: { abfss: 'abfss://bronze@lake.dfs.core.windows.net/lakehouses/Sales--lh1', container: 'bronze', root: 'lakehouses/Sales--lh1' },
  }),
}));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<any>()),
  attachedServicesContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
  itemsContainer: async () => {
    if (h.itemsDown) throw new Error('store down');
    return { items: { query: () => ({ fetchAll: async () => ({ resources: h.items }) }) } };
  },
}));

import { GET as DATABASES } from '@/app/api/realtime-hub/databases/route';
import { POST as HUB_PREVIEW } from '@/app/api/realtime-hub/preview/route';
import { resetStorageReadCache } from '@/app/api/lakehouse/_lib/storage-read';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { introspectAdx } from '@/lib/report/navigator/introspect';
import { probeConnection } from '../connection-probe';
import { resetEndpointCache } from '../endpoint-host-policy';
import { buildConnectionExecutor } from '../report-model-resolver';

const ENV = ['LOOM_BRONZE_URL', 'LOOM_SUBSCRIPTION_ID', 'LOOM_TENANT_ADMIN_OID', 'LOOM_CLOUD'];
let saved: Record<string, string | undefined>;
const OWN = 'https://own.eastus2.kusto.windows.net';
const LISTED = 'https://listed.eastus2.kusto.windows.net';
const kql = (id: string, workspaceId: string, database: string) => ({
  id, workspaceId, itemType: 'kql-database', state: { provisioning: { status: 'created', secondaryIds: { database } } },
});
const nothingSent = () => {
  expect(h.token).not.toHaveBeenCalled();
  expect(h.net).not.toHaveBeenCalled();
  expect(h.synapse).not.toHaveBeenCalled();
};
const sentTo = () => h.net.mock.calls.map((c) => [new URL(String(c[0])).origin, JSON.parse(c[1].body).db]);

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_BRONZE_URL = 'https://lake.dfs.core.windows.net/bronze';
  process.env.LOOM_SUBSCRIPTION_ID = 'sub';
  process.env.LOOM_TENANT_ADMIN_OID = 'admin';
  h.session = { claims: { oid: 'member', tid: 't1' } };
  h.items = [kql('k1', 'mine', 'sales_db'), kql('k2', 'theirs', 'hr_db')];
  h.itemsDown = false;
  h.token.mockClear();
  h.net.mockReset().mockImplementation(async () => new Response(JSON.stringify({
    Tables: [{ Columns: [{ ColumnName: 'DatabaseName' }], Rows: [['sales_db'], ['hr_db'], ['loomdb_default']] }],
  }), { status: 200 }));
  h.synapse.mockReset().mockResolvedValue({ columns: ['a'], rows: [[1]], truncated: false });
  h.list.mockReset().mockResolvedValue({ hosts: [LISTED], incomplete: '' });
  h.access.mockReset().mockImplementation(async (_s: any, id: string) => (id === 'lh1' ? { item: { id, workspaceId: 'mine' }, canWrite: false } : null));
  h.dfs.mockReset().mockReturnValue({ listFileSystems: () => ({ byPage: () => ({ next: async () => ({}) }) }) });
  resetEndpointCache();
  resetStorageReadCache();
});
afterEach(() => { for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

const REL = 'lakehouses/Sales--lh1/Files/a.csv';
const fileSources = (path: string): Array<[string, () => Promise<any>]> => [
  ['file-upload', () => buildConnectionExecutor({ kind: 'file-upload', fileName: 'f', containerPath: path, format: 'csv' } as any, 'member')],
  ['storage-adls', () => {
    h.conn = { id: 'c', name: 'c', type: 'storage-adls', authMethod: 'entra-mi' };
    return buildConnectionExecutor({ kind: 'connection', connectionId: 'c', objectRef: { mode: 'file', containerPath: path, format: 'csv' } } as any, 'member');
  }],
];

describe('report file sources', () => {
  it.each([
    ['another site', 'https://example.com/bronze/a.csv', 403],
    ['an account outside the deployment', `https://stranger.dfs.core.windows.net/bronze/${REL}`, 403],
    ["a path outside the caller's lakehouses", 'bronze/lakehouses/Hr--lh2/Files/a.csv', 403],
    ['a path that climbs out', 'bronze/lakehouses/Sales--lh1/../Hr--lh2/a.csv', 400],
    ['a wildcard above the lakehouse root', 'bronze/lakehouses/*/Files/a.csv', 403],
  ])('refuse %s, before any query', async (_n, path, status) => {
    for (const [, build] of fileSources(path)) {
      const e = await build().then(() => null, (x) => x);
      expect(ownStoreResponse(e)?.status).toBe(status);
    }
    nothingSent();
  });
  it('refuse an adls-file source outside the caller\'s lakehouses', async () => {
    await expect(buildConnectionExecutor({ kind: 'adls-file', container: 'bronze', path: 'lakehouses/Hr--lh2/a.csv', format: 'csv' } as any, 'member'))
      .rejects.toMatchObject({ code: 'endpoint_refused', status: 403 });
    nothingSent();
  });
  it('refuse a read with no signed-in user', async () => {
    h.session = null;
    await expect(fileSources(`bronze/${REL}`)[0][1]()).rejects.toMatchObject({ status: 401 });
  });
  it.each([`bronze/${REL}`, `https://lake.dfs.core.windows.net/bronze/${REL}`, `abfss://bronze@lake.dfs.core.windows.net/${REL}`])(
    'read %s in a lakehouse the caller can open', async (path) => {
      for (const [, build] of fileSources(path)) {
        const built = await build();
        await built.executor.preview(5);
        expect(h.synapse.mock.calls.at(-1)![1]).toContain(`BULK N'https://lake.dfs.core.windows.net/bronze/${REL}'`);
      }
    });
});

const RECORD = { host: 'listed.eastus2.kusto.windows.net', database: 'other', setBy: 'a', setByOid: 'admin', at: 'x' };
const asAdmin = () => { h.session = { claims: { oid: 'admin', tid: 't1' } }; };
const adx = (over: Record<string, unknown>, ref: Record<string, unknown> = { mode: 'table', table: 'T' }, item?: any) => {
  h.conn = { id: 'c', name: 'c', type: 'adx', authMethod: 'entra-mi', ...over };
  return buildConnectionExecutor({ kind: 'connection', connectionId: 'c', objectRef: ref } as any, 'member', item);
};

describe('report Azure Data Explorer sources', () => {
  it.each([
    ["another workspace's database", { database: 'hr_db' }],
    ["another workspace's database, naming Loom's cluster", { host: OWN, database: 'hr_db' }],
    ['a database no item owns', { database: 'unknown_db' }],
    ['the shared default database', {}],
    ['the monitor database', { database: 'loomdb_workspace_monitor' }],
    ['a workspace database on another cluster', { host: LISTED, database: 'loomws_x' }],
    ['a database on a listed cluster, with no record', { host: LISTED, database: 'other' }],
    ['another database than the record names', { host: LISTED, database: 'other2', adxTarget: RECORD }],
    ['another cluster than the record names', { host: 'https://two.eastus2.kusto.windows.net', database: 'other', adxTarget: RECORD }],
  ])('refuse %s', async (_n, over) => {
    const e = await adx(over).then(() => null, (x) => x);
    expect(ownStoreResponse(e)?.status).toBe(403);
    nothingSent();
  });
  it.each([
    ['a storage path in another lakehouse', `externaldata(a:string)[h@'https://lake.dfs.core.windows.net/bronze/lakehouses/Hr--lh2/a.csv']`],
    ['a web address', "externaldata(a:string)['https://example.com/bronze/a.csv']"],
    ['a plugin that calls a service', "evaluate http_request('https://example.com')"],
  ])('refuse KQL with %s', async (_n, text) => {
    const built: any = await adx({ database: 'sales_db' }, { mode: 'kql', kql: text });
    await expect(built.executor.preview(1)).rejects.toMatchObject({ status: 403 });
    nothingSent();
  });
  it('refuse KQL that names another database', async () => {
    await expect(adx({ database: 'sales_db' }, { mode: 'kql', kql: "database('hr_db').T" })).rejects.toMatchObject({ status: 403 });
    nothingSent();
  });
  it('answer 503 when the owner cannot be read', async () => {
    h.itemsDown = true;
    await expect(adx({ database: 'sales_db' })).rejects.toMatchObject({ status: 503 });
    nothingSent();
  });
  it('send nothing to a cluster outside the authorized subscriptions', async () => {
    asAdmin();
    const built: any = await adx({ host: 'https://stranger.eastus2.kusto.windows.net', database: 'd' });
    await expect(built.executor.preview(1)).rejects.toMatchObject({ status: 403 });
    nothingSent();
  });
  it("read the caller's own database, and one a tenant admin saved a connection for", async () => {
    await ((await adx({ database: 'sales_db' })) as any).executor.preview(1);
    await ((await adx({ host: LISTED, database: 'other', adxTarget: RECORD })) as any).executor.preview(1);
    expect(sentTo()).toEqual([[OWN, 'sales_db'], [LISTED, 'other']]);
  });
  // Breaks if the report is not passed on, or its record is read without comparing the database.
  it('read a database that a tenant admin connected to the report, and no other', async () => {
    const report = (database: string) => ({
      id: 'r1', itemType: 'report', workspaceId: 'w',
      state: { adxBinding: { connected: [{ ...RECORD, database }] } },
    }) as any;
    const mine = { type: 'adx', host: LISTED, database: 'other' } as any;
    await expect(adx({ host: LISTED, database: 'other' }, undefined, report('else'))).rejects.toMatchObject({ status: 403 });
    await expect(introspectAdx(mine, 'tables', report('else'))).rejects.toMatchObject({ status: 403 });
    nothingSent();
    await ((await adx({ host: LISTED, database: 'other' }, undefined, report('other'))) as any).executor.preview(1);
    await introspectAdx(mine, 'tables', report('other'));
    expect(new Set(sentTo().map(([o]) => o))).toEqual(new Set([LISTED]));
  });
  it('list tables under the same rule, on the cluster of the connection', async () => {
    await expect(introspectAdx({ type: 'adx', database: 'hr_db' } as any, 'tables')).rejects.toMatchObject({ status: 403 });
    nothingSent();
    await introspectAdx({ type: 'adx', host: LISTED, database: 'other', adxTarget: RECORD } as any, 'tables');
    expect(new Set(sentTo().map(([o]) => o))).toEqual(new Set([LISTED]));
  });
});

describe('connection test', () => {
  const probe = (over: Record<string, unknown>) => probeConnection({ authMethod: 'entra-mi', ...over } as any);
  it.each([
    [{ type: 'adx', host: 'https://stranger.eastus2.kusto.windows.net', database: 'd' }],
    [{ type: 'adx', database: 'hr_db' }],
    [{ type: 'storage-adls', host: 'stranger' }],
    [{ type: 'storage-adls', host: 'stranger.dfs.core.windows.net' }],
  ])('refuses %o', async (over) => {
    expect(await probe(over)).toMatchObject({ ok: false, status: 403 });
    nothingSent();
    expect(h.dfs).not.toHaveBeenCalled();
  });
  // Breaks if the account is cut at the first dot: "lake.example.com" would test the account "lake".
  it('refuses a host that is not a storage host', async () => {
    expect(await probe({ type: 'storage-adls', host: 'lake.example.com' })).toMatchObject({ ok: false, status: 400 });
    expect(h.dfs).not.toHaveBeenCalled();
  });
  it('tests the deployment account and the caller\'s database', async () => {
    expect(await probe({ type: 'storage-adls', host: 'https://lake.dfs.core.windows.net/' })).toMatchObject({ ok: true });
    expect(h.dfs).toHaveBeenCalledWith('lake');
    expect(await probe({ type: 'adx', database: 'sales_db' })).toMatchObject({ ok: true });
  });
});

describe('Real-Time hub', () => {
  const get = (qs: string) => DATABASES({ nextUrl: new URL(`https://loom.example/x${qs}`) } as any, {} as any);
  const hubPreview = (body: unknown) => HUB_PREVIEW({ headers: new Headers({ 'content-type': 'application/json' }), json: async () => body } as any, {} as any);
  it.each(['?database=hr_db', `?database=hr_db&clusterUri=${encodeURIComponent(OWN)}`, '?database=loomdb_default'])(
    'lists no tables for %s', async (qs) => {
      expect((await get(qs)).status).toBe(403);
      nothingSent();
    });
  it.each(['', `?clusterUri=${encodeURIComponent(OWN)}`])("lists only the caller's databases on Loom's cluster (%s)", async (qs) => {
    expect((await (await get(qs)).json()).databases.map((d: any) => d.name)).toEqual(['sales_db']);
  });
  it('needs a tenant admin on another cluster', async () => {
    const other = encodeURIComponent(LISTED);
    for (const res of [
      await get(`?clusterUri=${other}`), await get(`?database=d&clusterUri=${other}`),
      await hubPreview({ clusterUri: LISTED, database: 'd', table: 'T' }),
    ]) expect(res.status).toBe(403);
    nothingSent();
  });
  it('leaves platform databases out on a listed cluster', async () => {
    asAdmin();
    const j = await (await get(`?clusterUri=${encodeURIComponent(LISTED)}`)).json();
    expect(j.databases.map((d: any) => d.name)).toEqual(['sales_db', 'hr_db']);
  });
  it.each(['https://stranger.eastus2.kusto.windows.net', 'https://kusto.example.com'])('sends nothing to %s', async (clusterUri) => {
    asAdmin();
    for (const res of [
      await get(`?clusterUri=${encodeURIComponent(clusterUri)}`),
      await get(`?database=d&clusterUri=${encodeURIComponent(clusterUri)}`),
      await hubPreview({ clusterUri, database: 'd', table: 'T' }),
    ]) expect([400, 403]).toContain(res.status);
    nothingSent();
  });
  it('previews a table on a listed cluster for a tenant admin', async () => {
    asAdmin();
    expect((await hubPreview({ clusterUri: LISTED, database: 'd', table: 'T' })).status).toBe(200);
    expect(sentTo()).toEqual([[LISTED, 'd']]);
  });
});
