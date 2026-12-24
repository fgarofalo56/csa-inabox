/**
 * Which endpoints the Console signs in to (`endpoint-host-policy.ts`) and the
 * ARM listing behind it. The comment above each test names what would break it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetch: vi.fn(),
  token: vi.fn(),
  session: null as any,
  registrations: [] as any[],
  attached: [] as any[],
  storeDown: false,
}));
vi.mock('@/lib/azure/arm-counted-fetch', () => ({ armCountedFetch: h.fetch }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: h.token }) }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => h.session }));
vi.mock('@/lib/azure/cosmos-client', () => {
  // Answers by the query's own parameters, so a query that stops filtering by
  // tenant or kind returns the wrong rows here too.
  const container = (rows: () => any[]) => async () => {
    if (h.storeDown) throw new Error('store down');
    return {
      items: {
        query: (q: any) => ({
          fetchAll: async () => {
            const p = Object.fromEntries(q.parameters.map((x: any) => [x.name, x.value]));
            return { resources: rows().filter((r) => r.tenantId === p['@t'] && (!p['@k'] || r.kind === p['@k'])) };
          },
        }),
      },
    };
  };
  return {
    metastoreRegistrationsContainer: container(() => h.registrations),
    attachedServicesContainer: container(() => h.attached),
  };
});

import {
  admitDatabricksHost, admitKustoCluster, admitStorageAccount, endpointHost, EndpointRefusedError, isLoomKustoCluster,
  resetEndpointCache, storageAccountOf,
} from '../endpoint-host-policy';
import { listEndpointHosts } from '../endpoint-host-inventory';
import { armBase } from '../cloud-endpoints';

const ENV = [
  'AZURE_CLOUD', 'LOOM_CLOUD', 'LOOM_DATABRICKS_HOSTNAME', 'LOOM_DATABRICKS_HOSTNAMES', 'LOOM_KUSTO_CLUSTER_URI', 'LOOM_KUSTO_SUB',
  'LOOM_BRONZE_URL', 'LOOM_SILVER_URL', 'LOOM_GOLD_URL', 'LOOM_LANDING_URL', 'LOOM_CSV_IMPORTS_URL',
  'LOOM_SUBSCRIPTION_ID', 'LOOM_ADMIN_SUBSCRIPTION_ID', 'LOOM_DLZ_SUBSCRIPTION_ID', 'AZURE_TENANT_ID', 'LOOM_TENANT_ID',
];
let saved: Record<string, string | undefined>;
const none = vi.fn(async () => ({ hosts: [] as string[], incomplete: '' }));
const lists = (...hosts: string[]) => vi.fn(async () => ({ hosts, incomplete: '' }));
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(EndpointRefusedError);
  return e as EndpointRefusedError;
};

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  h.session = { claims: { oid: 'user-1', tid: 'tenant-1' } };
  h.registrations = [];
  h.attached = [];
  h.storeDown = false;
  h.fetch.mockReset();
  h.token.mockReset().mockResolvedValue({ token: 'T' });
  none.mockClear();
  resetEndpointCache();
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe('endpointHost', () => {
  // Breaks if the value is split by hand: each of these names another host, or none.
  it.each([
    'http://a.example', 'https://user@a.example', 'https://a.example:8443', 'https://a_b.example', 'ftp://a.example',
    'a.example.', '', '   ', 'https://', 'a..example', 'https://[::1]/',
  ])('refuses %j', (v) => { expect(endpointHost(v)).toBe(''); });

  it('returns the lower-case host of a bare name or an https URL', () => {
    expect(endpointHost(' ADB-1.2.AzureDatabricks.net ')).toBe('adb-1.2.azuredatabricks.net');
    expect(endpointHost('https://a.example/path?q=1#x')).toBe('a.example');
    // The URL class ends the host at a slash, a backslash, ? and #.
    expect(endpointHost('https://a.example\\.azuredatabricks.net')).toBe('a.example');
    expect(endpointHost('a.example#.azuredatabricks.net')).toBe('a.example');
  });

  it('reads a long value in linear time', () => {
    const started = Date.now();
    expect(endpointHost('.'.repeat(1_000_000))).toBe('');
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('admitDatabricksHost', () => {
  // Breaks if the suffix is matched as a substring or without its dot.
  it.each([
    'adb-1.azuredatabricks.net.example.com', 'evilazuredatabricks.net', 'azuredatabricks.net', 'adb-1.databricks.azure.us', 'example.com',
  ])('refuses %s without listing anything', async (host) => {
    expect((await refusal(admitDatabricksHost(host, {}, none))).status).toBe(403);
    expect(none).not.toHaveBeenCalled();
  });

  it('refuses a real suffix that is not in an authorized subscription, and says how to connect it', async () => {
    const e = await refusal(admitDatabricksHost('adb-9.9.azuredatabricks.net', {}, lists('adb-1.1.azuredatabricks.net')));
    expect(e.status).toBe(403);
    expect(e.message).toContain('Catalog > Metastores');
  });

  it('allows an env workspace, whatever its name, with no lookup', async () => {
    process.env.LOOM_DATABRICKS_HOSTNAMES = 'adb-1.1.azuredatabricks.net, dbx.corp.example';
    expect(await admitDatabricksHost('https://DBX.corp.example/', {}, none)).toBe('dbx.corp.example');
    expect(none).not.toHaveBeenCalled();
  });

  it('allows a workspace ARM lists, and asks for it once a minute', async () => {
    const list = lists('ADB-2.2.azuredatabricks.net');
    expect(await admitDatabricksHost('adb-2.2.azuredatabricks.net', {}, list)).toBe('adb-2.2.azuredatabricks.net');
    await admitDatabricksHost('adb-2.2.azuredatabricks.net', {}, list);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('databricks', 'sub-1');
  });

  const row = (over: Record<string, unknown> = {}) => ({
    tenantId: 'tenant-1', workspaceUrl: 'adb-3.3.azuredatabricks.net',
    adminRecord: { host: 'adb-3.3.azuredatabricks.net', tid: 'tenant-1', setBy: 'a', setByOid: 'a', at: 't' }, ...over,
  });
  it("allows a tenant admin's registration in the caller's tenant", async () => {
    h.registrations = [row()];
    expect(await admitDatabricksHost('adb-3.3.azuredatabricks.net', {}, none)).toBe('adb-3.3.azuredatabricks.net');
  });
  // Breaks if the record's presence alone is trusted.
  it.each([
    ['no admin record', { adminRecord: undefined }],
    ['a record for another host', { adminRecord: { host: 'adb-4.4.azuredatabricks.net', tid: 'tenant-1' } }],
    ['a record from another tenant', { adminRecord: { host: 'adb-3.3.azuredatabricks.net', tid: 'tenant-2' } }],
    ["a row in another tenant's partition", { tenantId: 'tenant-2', adminRecord: { host: 'adb-3.3.azuredatabricks.net', tid: 'tenant-2' } }],
  ])('refuses a registration with %s', async (_n, over) => {
    h.registrations = [row(over)];
    expect((await refusal(admitDatabricksHost('adb-3.3.azuredatabricks.net', {}, none))).status).toBe(403);
  });
  // Breaks if the confirmation is kept without the tenant it was made for.
  it('does not carry a confirmation to another tenant', async () => {
    h.registrations = [row()];
    await admitDatabricksHost('adb-3.3.azuredatabricks.net', {}, none);
    h.session = { claims: { oid: 'user-2', tid: 'tenant-2' } };
    expect((await refusal(admitDatabricksHost('adb-3.3.azuredatabricks.net', {}, none))).status).toBe(403);
  });

  it('while registering, checks the suffix and not the subscription', async () => {
    expect(await admitDatabricksHost('adb-7.7.azuredatabricks.net', { registering: true }, none)).toBe('adb-7.7.azuredatabricks.net');
    expect(none).not.toHaveBeenCalled();
    expect((await refusal(admitDatabricksHost('example.com', { registering: true }, none))).status).toBe(403);
  });

  // Breaks if a failed lookup is read as "not found" (403) or as allowed.
  it.each([
    ['a cut-short listing', async () => ({ hosts: [], incomplete: 'cut short' })],
    ['a failed listing', async () => { throw new Error('socket'); }],
  ])('answers 503 for %s', async (_n, list) => {
    expect((await refusal(admitDatabricksHost('adb-9.9.azuredatabricks.net', {}, list as any))).status).toBe(503);
  });
  it('answers 503 when the registrations cannot be read, unless ARM lists the workspace', async () => {
    h.storeDown = true;
    expect((await refusal(admitDatabricksHost('adb-9.9.azuredatabricks.net', {}, none))).status).toBe(503);
    expect(await admitDatabricksHost('adb-9.9.azuredatabricks.net', {}, lists('adb-9.9.azuredatabricks.net'))).toBe('adb-9.9.azuredatabricks.net');
  });

  it('uses the Azure Government suffix in Azure Government', async () => {
    process.env.LOOM_CLOUD = 'GCC-High';
    expect(await admitDatabricksHost('adb-1.1.databricks.azure.us', {}, lists('adb-1.1.databricks.azure.us'))).toBe('adb-1.1.databricks.azure.us');
    expect((await refusal(admitDatabricksHost('adb-1.1.azuredatabricks.net', {}, lists('adb-1.1.azuredatabricks.net')))).status).toBe(403);
  });
});

describe('admitKustoCluster', () => {
  const OWN = 'https://own.eastus2.kusto.windows.net';
  beforeEach(() => { process.env.LOOM_KUSTO_CLUSTER_URI = OWN; });

  // Breaks if `.kusto.` anywhere in the name is enough.
  it.each(['https://kusto.example.com', 'https://a.kusto.example.com', 'https://a.kusto.windows.net.example.com', 'https://kusto.windows.net'])(
    'refuses %s without listing anything', async (uri) => {
      expect((await refusal(admitKustoCluster(uri, none))).status).toBe(403);
      expect(none).not.toHaveBeenCalled();
    });
  it('refuses a real suffix that ARM does not list', async () => {
    expect((await refusal(admitKustoCluster('https://other.eastus2.kusto.windows.net', none))).status).toBe(403);
  });
  it('allows the configured cluster and one ARM lists, in LOOM_KUSTO_SUB too', async () => {
    expect(await admitKustoCluster(`${OWN.toUpperCase()}/x`, none)).toBe(OWN);
    process.env.LOOM_KUSTO_SUB = 'sub-kusto';
    const list = vi.fn(async (_k: string, sub: string) => ({ hosts: sub === 'sub-kusto' ? ['https://b.eastus2.kusto.windows.net'] : [], incomplete: '' }));
    expect(await admitKustoCluster('https://b.eastus2.kusto.windows.net', list)).toBe('https://b.eastus2.kusto.windows.net');
  });
  it("allows a cluster an administrator attached in the caller's tenant only", async () => {
    h.attached = [{
      tenantId: 'tenant-1', kind: 'adx', location: 'East US 2',
      armResourceId: '/subscriptions/x/resourceGroups/r/providers/Microsoft.Kusto/clusters/Att',
    }];
    expect(await admitKustoCluster('https://att.eastus2.kusto.windows.net', none)).toBe('https://att.eastus2.kusto.windows.net');
    h.session = { claims: { oid: 'u', tid: 'tenant-2' } };
    expect((await refusal(admitKustoCluster('https://att.eastus2.kusto.windows.net', none))).status).toBe(403);
  });
  it('knows its own cluster by host', () => {
    expect(isLoomKustoCluster(`${OWN}/`)).toBe(true);
    expect(isLoomKustoCluster('https://other.eastus2.kusto.windows.net')).toBe(false);
  });
});

describe('admitStorageAccount', () => {
  beforeEach(() => { process.env.LOOM_BRONZE_URL = 'https://lake1.dfs.core.windows.net/bronze'; });
  // Breaks if the name is put into a host unchecked: "x.example/" would change the host.
  it.each(['x.example/', 'a', 'A_B', 'acct#', ''])('refuses the name %j', async (n) => {
    expect((await refusal(admitStorageAccount(n, none))).status).toBe(400);
  });
  it('allows a deployment lake account, an ARM account and an attached one', async () => {
    expect(await admitStorageAccount('LAKE1', none)).toBe('lake1');
    expect(none).not.toHaveBeenCalled();
    expect(await admitStorageAccount('armacct', lists('https://armacct.blob.core.windows.net/'))).toBe('armacct');
    h.attached = [{ tenantId: 'tenant-1', kind: 'storage-adls', armResourceId: '/x/storageAccounts/attached1' }];
    expect(await admitStorageAccount('attached1', none)).toBe('attached1');
    expect((await refusal(admitStorageAccount('stranger', none))).status).toBe(403);
  });
  it('reads an account from a blob or dfs host of this cloud only', () => {
    expect(storageAccountOf('acct.dfs.core.windows.net')).toBe('acct');
    expect(storageAccountOf('acct.blob.core.windows.net')).toBe('acct');
    for (const host of ['acct.dfs.core.windows.net.example.com', 'a.b.dfs.core.windows.net', 'acct.dfs.core.usgovcloudapi.net', 'onelake.dfs.fabric.microsoft.com']) {
      expect(storageAccountOf(host)).toBe('');
    }
    process.env.LOOM_CLOUD = 'GCC-High';
    expect(storageAccountOf('acct.dfs.core.usgovcloudapi.net')).toBe('acct');
    expect(storageAccountOf('acct.dfs.core.windows.net')).toBe('');
  });
});

describe('listEndpointHosts', () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  it('reads the host fields of each type', async () => {
    h.fetch.mockResolvedValueOnce(ok({ value: [{ properties: { workspaceUrl: 'w' } }, {}] }));
    expect(await listEndpointHosts('databricks', 's')).toEqual({ hosts: ['w'], incomplete: '' });
    h.fetch.mockResolvedValueOnce(ok({ value: [{ properties: { uri: 'k' } }] }));
    expect(await listEndpointHosts('kusto', 's')).toEqual({ hosts: ['k'], incomplete: '' });
    h.fetch.mockResolvedValueOnce(ok({ value: [{ properties: { primaryEndpoints: { blob: 'b', dfs: 'd' } } }] }));
    expect(await listEndpointHosts('storage', 's')).toEqual({ hosts: ['b', 'd'], incomplete: '' });
    h.fetch.mockResolvedValueOnce(ok({ value: [{ properties: { endpoint: 'e', endpoints: { a: 'x', b: 'y' } } }] }));
    expect(await listEndpointHosts('foundry', 's')).toEqual({ hosts: ['e', 'x', 'y'], incomplete: '' });
  });
  // Breaks if a kind lists another resource type: an Azure Relay namespace has the Service Bus host suffix.
  it.each([
    ['servicebus', 'Microsoft.ServiceBus/namespaces', { serviceBusEndpoint: 'n' }],
    ['eventhubs', 'Microsoft.EventHub/namespaces', { serviceBusEndpoint: 'n' }],
    ['eventgrid', 'Microsoft.EventGrid/topics', { endpoint: 'n' }],
    ['eventgrid-domain', 'Microsoft.EventGrid/domains', { endpoint: 'n' }],
  ] as const)('lists %s from %s', async (kind, type, properties) => {
    h.fetch.mockResolvedValueOnce(ok({ value: [{ properties }] }));
    expect((await listEndpointHosts(kind, 's')).hosts).toEqual(['n']);
    expect(new URL(h.fetch.mock.calls[0][0]).pathname).toBe(`/subscriptions/s/providers/${type}`);
  });
  // Breaks if the origin check goes: the second fetch would carry the ARM token there.
  it('follows a next page on the ARM host only', async () => {
    h.fetch.mockResolvedValueOnce(ok({ value: [], nextLink: `${armBase()}/next` })).mockResolvedValueOnce(ok({ value: [{ properties: { uri: 'k2' } }], nextLink: 'https://elsewhere.example/next' }));
    const r = await listEndpointHosts('kusto', 's');
    expect(r.hosts).toEqual(['k2']);
    expect(r.incomplete).toContain('another host');
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });
  it('reports an HTTP failure, a missing token and an endless listing', async () => {
    h.fetch.mockResolvedValueOnce({ ok: false, status: 403 });
    expect((await listEndpointHosts('kusto', 's')).incomplete).toContain('HTTP 403');
    h.token.mockResolvedValueOnce(null);
    expect((await listEndpointHosts('kusto', 's')).incomplete).toContain('no Azure Resource Manager token');
    h.fetch.mockImplementation(async (url: string) => ok({ value: [], nextLink: url }));
    expect((await listEndpointHosts('kusto', 's')).incomplete).toContain('cut short');
  });
});
