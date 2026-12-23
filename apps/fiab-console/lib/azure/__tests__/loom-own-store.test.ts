/**
 * Loom's own databases, at the two navigator clients and at each caller of them.
 *
 * The clients are REAL here. Only the AAD credential and `fetch` are replaced, so
 * "no request was sent" is measured at the network boundary.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ session: null as any, item: null as any, connection: null as any }));

vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/auth/session', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getSession: () => h.session,
}));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: async () => null }));
vi.mock('@/lib/auth/workspace-guard', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  authorizeItemWorkspace: async () => null,
  authorizeWorkspace: async () => null,
}));
vi.mock('@/lib/azure/cosmos-client', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  itemsContainer: async () => ({
    item: () => ({ read: async () => ({ resource: h.item }), replace: async () => ({}) }),
  }),
}));
vi.mock('@/lib/azure/connections-store', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  loadConnection: async () => h.connection,
}));
vi.mock('@/lib/azure/connection-auth', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  mirrorBindingMismatch: async () => null,
  withSourceAuth: async (_oid: string, src: unknown) => ({ src, descriptor: undefined }),
}));

import * as data from '../cosmos-data-client';
import * as arm from '../cosmos-account-client';
import { runMirrorSnapshot } from '../mirror-engine';
import { introspectCosmos } from '@/lib/report/navigator/introspect';

/** A database whose NAME has the shape of a resource id, listed on the account. */
const RID_SHAPED = '8vUgAA==';
const LISTED = ['control-db', 'loom', 'direct-lake-config', 'sales', RID_SHAPED];

let sent: { method: string; url: URL }[] = [];
let listFails = false;
const realFetch = global.fetch;

beforeEach(() => {
  data.clearDatabaseNameCache();
  sent = [];
  listFails = false;
  h.session = { claims: { oid: 'admin-oid', groups: [] }, exp: 9_999_999_999 };
  h.item = null;
  h.connection = null;
  global.fetch = vi.fn(async (input: any, init?: any) => {
    const url = new URL(String(input));
    sent.push({ method: init?.method || 'GET', url });
    const isList = url.pathname.endsWith('/sqlDatabases');
    if (isList && listFails) return new Response('{}', { status: 500 });
    const body = isList
      ? { value: LISTED.map((name) => ({ id: name, name })) }
      : { value: [{ name: 'c' }], Documents: [], properties: { resource: {} } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as any;
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin-oid');
  vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
  vi.stubEnv('LOOM_SUBSCRIPTION_ID', 'sub');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_RG', 'rg');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-loom');
  vi.stubEnv('LOOM_COSMOS_ACCOUNT_ENDPOINT', '');
  vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://acct-loom.documents.azure.com:443/');
  vi.stubEnv('LOOM_COSMOS_DATABASE', 'control-db');
});
afterEach(() => { global.fetch = realFetch; vi.unstubAllEnvs(); });

const otherAccount = () => vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-customer');
/** Requests that reach a database: everything but the account's database list. */
const reached = () => sent.filter((r) => !r.url.pathname.endsWith('/sqlDatabases'));
const refused = { status: 403, code: 'loom_own_store' };

// ── the chokepoints ────────────────────────────────────────────────────────

const DATA_CALLS: Record<string, (db: string, coll?: string) => Promise<unknown>> = {
  queryItems: (db, c = 'c') => data.queryItems(db, c, 'SELECT * FROM c'),
  getItem: (db, c = 'c') => data.getItem(db, c, 'x', 'x'),
  upsertItem: (db, c = 'c') => data.upsertItem(db, c, { id: 'x' }, 'x'),
  deleteItem: (db, c = 'c') => data.deleteItem(db, c, 'x', 'x'),
  executeStoredProcedure: (db, c = 'c') => data.executeStoredProcedure(db, c, 's', { partitionKey: 'x' }),
  assertCosmosReadTarget: (db, c = 'c') => data.assertCosmosReadTarget(db, c),
};

const ARM_CALLS: Record<string, (db: string) => Promise<unknown>> = {
  createSqlDatabase: (db) => arm.createSqlDatabase({ id: db }),
  deleteSqlDatabase: (db) => arm.deleteSqlDatabase(db),
  listContainers: (db) => arm.listContainers(db),
  createContainer: (db) => arm.createContainer(db, { id: 'c', partitionKey: '/id' }),
  getContainer: (db) => arm.getContainer(db, 'c'),
  updateContainerSettings: (db) => arm.updateContainerSettings(db, 'c', { defaultTtl: 1 }),
  getContainerThroughput: (db) => arm.getContainerThroughput(db, 'c'),
  updateContainerThroughput: (db) => arm.updateContainerThroughput(db, 'c', 'manual', 400),
  migrateContainerToAutoscale: (db) => arm.migrateContainerToAutoscale(db, 'c'),
  migrateContainerToManual: (db) => arm.migrateContainerToManual(db, 'c'),
  deleteContainer: (db) => arm.deleteContainer(db, 'c'),
  listStoredProcedures: (db) => arm.listStoredProcedures(db, 'c'),
  listTriggers: (db) => arm.listTriggers(db, 'c'),
  listUserDefinedFunctions: (db) => arm.listUserDefinedFunctions(db, 'c'),
  listContainerScripts: (db) => arm.listContainerScripts(db, 'c'),
  getStoredProcedure: (db) => arm.getStoredProcedure(db, 'c', 'n'),
  upsertStoredProcedure: (db) => arm.upsertStoredProcedure(db, 'c', { id: 'n', body: 'b' }),
  deleteStoredProcedure: (db) => arm.deleteStoredProcedure(db, 'c', 'n'),
  getTrigger: (db) => arm.getTrigger(db, 'c', 'n'),
  upsertTrigger: (db) => arm.upsertTrigger(db, 'c', { id: 'n', body: 'b', triggerType: 'Pre', triggerOperation: 'All' }),
  deleteTrigger: (db) => arm.deleteTrigger(db, 'c', 'n'),
  getUdf: (db) => arm.getUdf(db, 'c', 'n'),
  upsertUdf: (db) => arm.upsertUdf(db, 'c', { id: 'n', body: 'b' }),
  deleteUdf: (db) => arm.deleteUdf(db, 'c', 'n'),
};

describe('client chokepoints', () => {
  it('lists every exported function, so a new one has to be placed', () => {
    const exported = (m: object) => Object.entries(m)
      .filter(([, v]) => typeof v === 'function' && !/^class\s/.test(String(v)))
      .map(([k]) => k);
    const dataPure = ['cosmosDataEndpoint', 'buildAadAuthHeader', 'partitionKeyValueFromDoc', 'clearDatabaseNameCache'];
    const accountLevel = [
      'cosmosConfigGate', 'cosmosAccountResourceId', 'listSqlDatabases', 'getAccountInfo',
      'accountEndpointFallback', 'listAccountKeys', 'listConnectionStrings', 'regenerateKey',
      'getAccountManagement', 'updateAccountConsistency', 'updateAccountLocations',
      'updateAccountReplication', 'updateAccountBackupPolicy', 'updateAccountNetworking',
    ];
    expect(exported(data).sort()).toEqual([...Object.keys(DATA_CALLS), ...dataPure].sort());
    expect(exported(arm).sort()).toEqual([...Object.keys(ARM_CALLS), ...accountLevel].sort());
  });

  it.each(Object.keys(DATA_CALLS))("data %s refuses Loom's database with nothing sent", async (name) => {
    await expect(DATA_CALLS[name]('control-db')).rejects.toMatchObject(refused);
    expect(sent).toEqual([]);
  });

  it.each(Object.keys(ARM_CALLS))("account %s refuses Loom's database with nothing sent", async (name) => {
    await expect(ARM_CALLS[name]('control-db')).rejects.toMatchObject(refused);
    expect(sent).toEqual([]);
  });

  it.each(Object.keys(DATA_CALLS))('data %s serves a customer database on the same account', async (name) => {
    await DATA_CALLS[name]('sales');
    expect(reached().length).toBe(name === 'assertCosmosReadTarget' ? 0 : 1);
  });

  it.each(Object.keys(DATA_CALLS))('data %s ignores the name in another account', async (name) => {
    otherAccount();
    await DATA_CALLS[name]('control-db');
    expect(sent.length).toBe(name === 'assertCosmosReadTarget' ? 0 : 1);
  });

  it('lets an opted-in read through, and no write', async () => {
    await data.queryItems('control-db', 'c', 'SELECT * FROM c', { ownStoreRead: true });
    await data.getItem('control-db', 'c', 'x', 'x', { ownStoreRead: true });
    await arm.listContainers('control-db', { ownStoreRead: true });
    expect(reached().length).toBe(3);
    await expect(data.queryItems('control-db', 'c', 'q')).rejects.toMatchObject(refused);
  });

  it("lists Loom's database by name without reading its throughput", async () => {
    const dbs = await arm.listSqlDatabases({ withThroughput: true });
    expect(dbs.map((d) => d.name)).toContain('control-db');
    const read = reached().map((r) => r.url.pathname.split('/sqlDatabases/')[1].split('/')[0]);
    expect(read).toContain('sales');
    expect(read).not.toContain('control-db');
  });
});

describe('the reason a settings form is read-only', () => {
  const get = async (path: string, url: string) => {
    const req: any = new Request(url);
    req.nextUrl = new URL(url);
    const mod = await import(/* @vite-ignore */ path);
    return (await mod.GET(req, { params: Promise.resolve({}) })).json();
  };
  const account = () => get('@/app/api/cosmos/account-management/route', 'http://localhost/x');
  const container = (db: string) =>
    get('@/app/api/cosmos/container-settings/route', `http://localhost/x?db=${db}&container=c`);

  // Breaks on: no reason sent (undefined), or a reason sent for every account.
  it("is sent for Loom's account only", async () => {
    expect((await account()).readOnlyReason).toContain('managed by the deployment');
    otherAccount();
    const other = await account();
    expect(other.ok).toBe(true);
    expect(other.readOnlyReason).toBeUndefined();
  });

  // Breaks on: the account-wide test used here (a reason on "sales" too).
  it("is sent for Loom's databases only", async () => {
    expect((await container('control-db')).readOnlyReason).toContain('"control-db"');
    const sales = await container('sales');
    expect(sales.ok).toBe(true);
    expect(sales.readOnlyReason).toBeUndefined();
  });
});

describe('the database list cache', () => {
  const lists = () => sent.filter((r) => r.url.pathname.endsWith('/sqlDatabases')).length;
  const read = (db = 'sales') => data.queryItems(db, 'c', 'SELECT * FROM c');
  let now = 0;

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => { vi.mocked(Date.now).mockRestore(); LISTED.splice(5); });

  // Breaks on: no cache (2 lists), or a cache that never expires (1 after the last read).
  it('reads the list once a minute', async () => {
    await read();
    now += 59_000;
    await read();
    expect(lists()).toBe(1);
    now += 2_000;
    await read();
    expect(lists()).toBe(2);
  });

  // Breaks on: caching the result only, with no shared in-flight read (5 lists).
  it('shares one read between concurrent callers', async () => {
    await Promise.all([read(), read(), read(), read(), read()]);
    expect(lists()).toBe(1);
    expect(reached().length).toBe(5);
  });

  // Breaks on: answering a miss from the cache (the new database is refused).
  it('reads again for a name the cached list lacks', async () => {
    await read();
    LISTED.push('just-made');
    await read('just-made');
    expect(lists()).toBe(2);
    await expect(read('never-made')).rejects.toMatchObject(refused);
    expect(lists()).toBe(3);
  });

  // Breaks on: caching a failure (the second read is refused), or the code
  // `loom_own_store` (which names an owner a failed lookup cannot establish).
  it('refuses an unreadable list, says so, and keeps nothing', async () => {
    listFails = true;
    await expect(read()).rejects.toMatchObject({
      status: 403,
      code: 'database_list_unreadable',
      message: 'The account\'s database list could not be read, so "sales" was not opened.',
    });
    expect(reached()).toEqual([]);
    listFails = false;
    await read();
    expect(reached().length).toBe(1);
  });

  // Breaks on: one cache for every account (1 list).
  it('keeps one list per account', async () => {
    await read();
    vi.stubEnv('LOOM_COSMOS_ACCOUNT', 'acct-second');
    vi.stubEnv('LOOM_COSMOS_ENDPOINT', 'https://acct-second.documents.azure.com:443/');
    await read();
    expect(lists()).toBe(2);
  });
});

describe('names that are not the listed name', () => {
  it.each([
    ['a listed name in the shape of a resource id', RID_SHAPED],
    ['percent encoded', '8vUgAA%3D%3D'],
    ['encoded twice', '8vUgAA%253D%253D'],
    ['padded', ` ${RID_SHAPED} `],
    ['with a trailing slash', `${RID_SHAPED}/`],
    ['an unlisted resource id', 'Ab+C-d=='],
    ["another casing of Loom's", 'CONTROL-DB'],
    ["whitespace around Loom's", '\tcontrol-db\n'],
    ["an encoding of Loom's", 'control%2Ddb'],
    ['another casing of a listed name', 'SALES'],
    ['a padded listed name', ' sales'],
  ])('refuses %s', async (_label, db) => {
    await expect(DATA_CALLS.queryItems(db)).rejects.toMatchObject(refused);
    await expect(DATA_CALLS.upsertItem(db)).rejects.toMatchObject(refused);
    expect(reached()).toEqual([]);
  });

  it('refuses a resource-id container', async () => {
    await expect(DATA_CALLS.queryItems('sales', '8vUgAKbcdEf=')).rejects.toMatchObject(refused);
    await expect(DATA_CALLS.executeStoredProcedure('sales', '8vUgAKbcdEf%3D')).rejects.toMatchObject(refused);
    expect(reached()).toEqual([]);
  });

  it('refuses when the database list cannot be read', async () => {
    listFails = true;
    await expect(DATA_CALLS.queryItems('sales'))
      .rejects.toMatchObject({ status: 403, code: 'database_list_unreadable' });
    expect(reached()).toEqual([]);
  });

  it('leaves another account alone', async () => {
    otherAccount();
    await DATA_CALLS.queryItems(RID_SHAPED, '8vUgAKbcdEf=');
    expect(sent.length).toBe(1);
  });
});

// ── each caller ────────────────────────────────────────────────────────────

type Outcome = { status: number; code?: string };

async function route(path: string, method: string, url: string, body?: unknown, params: object = { id: 'i1' }): Promise<Outcome> {
  const req: any = new Request(url, body === undefined
    ? { method }
    : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  req.nextUrl = new URL(url);
  const mod = await import(/* @vite-ignore */ path);
  const res: Response = await mod[method](req, { params: Promise.resolve(params) });
  return { status: res.status, code: (await res.json()).code };
}

const mirrorItem = (db: string) => ({
  id: 'i1', workspaceId: 'w1', itemType: 'mirrored-database', displayName: 'm',
  state: { sourceType: 'CosmosDb', database: db },
});

const CALLERS: Record<string, (db: string) => Promise<Outcome>> = {
  'connection preview (report resolver)': (db) => {
    h.connection = { id: 'i1', name: 'n', type: 'cosmos', database: db };
    return route('@/app/api/connections/[id]/preview/route', 'POST', 'http://localhost/x',
      { objectRef: { mode: 'table', table: 'c' } });
  },
  'mirror run (saved source)': async (db) => {
    try {
      await runMirrorSnapshot('i1', 'w1', { sourceType: 'CosmosDb', server: '', database: db, tables: [] } as any);
      return { status: 200 };
    } catch (e: any) {
      return { status: e.status, code: e.code };
    }
  },
  'mirror start route': (db) => {
    h.item = mirrorItem(db);
    return route('@/app/api/items/mirrored-database/[id]/state/route', 'POST',
      'http://localhost/x?workspaceId=w1', { action: 'start' });
  },
  'mirror lifecycle route': (db) => {
    h.item = mirrorItem(db);
    return route('@/app/api/items/mirrored-database/[id]/lifecycle/route', 'POST',
      'http://localhost/x?workspaceId=w1', { action: 'start' });
  },
  'source tables': (db) => route('@/app/api/items/mirrored-database/source-tables/route', 'POST',
    'http://localhost/x', { workspaceId: 'w1', sourceType: 'CosmosDb', database: db }),
  'saved mirror tables': (db) => {
    h.item = mirrorItem(db);
    return route('@/app/api/items/mirrored-database/[id]/tables/route', 'GET', 'http://localhost/x?workspaceId=w1');
  },
  'navigator containers (introspect)': async (db) => {
    const out: any = await introspectCosmos({ name: 'n', database: db } as any, 'table' as any);
    return Array.isArray(out) ? { status: 200 } : { status: out.status, code: (await out.json()).code };
  },
  'navigator catalog (introspect)': async (db) => {
    const out: any = await introspectCosmos({ name: 'n', database: db } as any, 'catalog');
    return Array.isArray(out) ? { status: 200 } : { status: out.status, code: (await out.json()).code };
  },
};

describe.each(Object.keys(CALLERS))('%s', (name) => {
  it("refuses Loom's database with 403 loom_own_store", async () => {
    expect(await CALLERS[name]('control-db')).toEqual(refused);
    expect(reached()).toEqual([]);
  });

  it('accepts a customer database on the same account', async () => {
    expect((await CALLERS[name]('sales')).status).toBe(200);
  });

  it('accepts the same name in another account', async () => {
    otherAccount();
    expect((await CALLERS[name]('control-db')).status).toBe(200);
  });
});

describe("account keys and settings on Loom's account", () => {
  const keys = (method: 'GET' | 'POST') => route('@/app/api/items/cosmos-db/[id]/keys/route', method,
    'http://localhost/x', method === 'POST' ? { keyKind: 'primary' } : undefined);
  const settings = () => route('@/app/api/cosmos/account-management/route', 'PATCH', 'http://localhost/x',
    { section: 'consistency', consistencyPolicy: { defaultConsistencyLevel: 'Session' } });

  it.each(['GET', 'POST'] as const)('keys %s needs a tenant admin', async (method) => {
    h.session = { claims: { oid: 'domain-admin', groups: [] }, exp: 9_999_999_999 };
    expect(await keys(method)).toEqual({ status: 403, code: 'admin_only' });
    expect(sent).toEqual([]);
    otherAccount();
    expect((await keys(method)).status).toBe(200);
  });

  it.each(['GET', 'POST'] as const)('keys %s serves a tenant admin', async (method) => {
    expect((await keys(method)).status).toBe(200);
  });

  it('refuses a settings change, even from an admin', async () => {
    expect(await settings()).toEqual(refused);
    expect(sent).toEqual([]);
  });
});

// ── who imports the clients ────────────────────────────────────────────────

const ROOT = join(__dirname, '..', '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sources(full);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [full] : [];
  });
}

const FILES = ['app', 'lib'].flatMap((d) => sources(join(ROOT, d)))
  .map((full) => [relative(ROOT, full).split('\\').join('/'), readFileSync(full, 'utf8')] as const);

/**
 * admin: tenant-admin navigator route (may opt a read in).
 * guarded: reaches a database for a session; the clients refuse Loom's.
 * account: account-level or type/constant imports only.
 */
const IMPORTERS: Record<string, 'admin' | 'guarded' | 'account'> = {
  'app/api/cosmos/_shared.ts': 'account',
  'app/api/cosmos/account/route.ts': 'admin',
  'app/api/cosmos/account-management/route.ts': 'admin',
  'app/api/cosmos/container-settings/route.ts': 'admin',
  'app/api/cosmos/container-throughput/route.ts': 'admin',
  'app/api/cosmos/containers/route.ts': 'admin',
  'app/api/cosmos/databases/route.ts': 'admin',
  'app/api/cosmos/items/action/route.ts': 'admin',
  'app/api/cosmos/items/rerank/route.ts': 'admin',
  'app/api/cosmos/items/route.ts': 'admin',
  'app/api/cosmos/scripts/execute/route.ts': 'admin',
  'app/api/cosmos/scripts/route.ts': 'admin',
  'app/api/items/cosmos-db/[id]/gremlin/route.ts': 'account',
  'app/api/items/cosmos-db/[id]/keys/route.ts': 'account',
  'app/api/items/cosmos-db/[id]/metrics/route.ts': 'account',
  'app/api/items/mirrored-database/[id]/tables/route.ts': 'guarded',
  'app/api/items/mirrored-database/source-tables/route.ts': 'guarded',
  'lib/admin/health-probes.ts': 'account',
  'lib/azure/cosmos-data-client.ts': 'account',
  'lib/azure/mirror-engine.ts': 'guarded',
  'lib/azure/report-model-resolver.ts': 'guarded',
  'lib/components/cosmos/cosmos-container-wizard.tsx': 'account',
  'lib/components/cosmos/cosmos-policy-editors.tsx': 'account',
  'lib/components/cosmos/cosmos-settings-panel.tsx': 'account',
  'lib/editors/cosmos-account-editor.tsx': 'account',
  'lib/report/navigator/introspect.ts': 'guarded',
};

describe('callers on disk', () => {
  const importsClient = /(?:from\s+|import\(\s*|require\(\s*)['"][^'"]*cosmos-(?:data|account)-client['"]/;

  it('classifies every importer of the two clients', () => {
    const found = FILES.filter(([, s]) => importsClient.test(s)).map(([f]) => f);
    expect(found.sort()).toEqual(Object.keys(IMPORTERS).sort());
  });

  it('lets only the admin navigator routes opt a read in', () => {
    const own = ['lib/azure/loom-own-store.ts', 'lib/azure/cosmos-data-client.ts', 'lib/azure/cosmos-account-client.ts'];
    const optingIn = FILES.filter(([f, s]) => s.includes('ownStoreRead') && !own.includes(f)).map(([f]) => f);
    expect(optingIn.length).toBeGreaterThan(0);
    expect(optingIn.filter((f) => IMPORTERS[f] !== 'admin')).toEqual([]);
  });

  it('maps the refusal in every route that resolves a report connection', () => {
    const resolving = FILES.filter(([f, s]) =>
      f.endsWith('/route.ts') && /await (?:resolveReportModel|buildConnectionExecutor)\(|=> resolveReportModel\(/.test(s));
    expect(resolving.length).toBeGreaterThanOrEqual(9);
    expect(resolving.filter(([, s]) => !s.includes('ownStoreResponse(e)')).map(([f]) => f)).toEqual([]);
  });
});
