/**
 * Which SQL hosts Loom connects to, and every client that opens a TDS connection.
 *
 * Each refusal below is asserted as zero token requests AND zero pools: moving
 * the check after `getToken`, or after the pool lookup, turns it red.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tokens: [] as string[],
  pools: [] as any[],
  queries: [] as string[],
  hosts: [] as string[],
  incomplete: '',
  listed: [] as string[],
}));

vi.mock('@azure/identity', () => {
  class Cred {
    async getToken(scope: string) { h.tokens.push(scope); return { token: 'TOK', expiresOnTimestamp: Date.now() + 3_600_000 }; }
  }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('mssql', async () => {
  const real = await vi.importActual<any>('mssql');
  class ConnectionPool {
    static parseConnectionString = (s: string) => (real.default ?? real).ConnectionPool.parseConnectionString(s);
    connected = false;
    constructor(public config: any) { h.pools.push(config); }
    async connect() { this.connected = true; return this; }
    async close() { this.connected = false; }
    on() { /* pool errors */ }
    request() {
      return {
        on() { /* info */ },
        input() { return this; },
        cancel() { /* unused */ },
        query: async (q: string) => { h.queries.push(q); return { recordset: [], recordsets: [[]], rowsAffected: [0] }; },
        batch: async (q: string) => { h.queries.push(q); return { recordset: [], recordsets: [[]], rowsAffected: [0] }; },
      };
    }
  }
  return { default: { ...(real.default ?? real), ConnectionPool } };
});
vi.mock('../sql-host-inventory', () => ({
  listSqlHosts: async (sub: string) => { h.listed.push(sub); return { hosts: h.hosts, incomplete: h.incomplete }; },
}));

import {
  PLATFORM_DATABASE_REFUSAL, admitSqlHost, hostsPlatformDatabase, isPlatformSqlDatabase, normalizeSqlHost, resetSqlHostCache,
} from '../sql-host-policy';
import { executeParameterized, executeParameterizedWithAuth, executeQuery, executeQueryBatch } from '../azure-sql-client';
import { executeQuery as synapseQuery, executeQueryAsUser, dedicatedTarget } from '../synapse-sql-client';
import { tsql } from '@/lib/sql/trusted-sql';

const ENV = [
  'LOOM_SUBSCRIPTION_ID', 'LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS', 'LOOM_AZURE_SQL_DEFAULT_SERVER', 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER',
  'LOOM_WAREHOUSE_SERVER', 'LOOM_SYNAPSE_WORKSPACE', 'LOOM_SYNAPSE_DEDICATED_POOL', 'LOOM_AZURE_SQL_HOST_SUFFIX', 'LOOM_SYNAPSE_HOST_SUFFIX',
  'LOOM_COPYJOB_CONTROL_SQL_SERVER', 'LOOM_COPYJOB_CONTROL_SQL_DB', 'LOOM_PLAN_BACKING_SQL_SERVER', 'LOOM_PLAN_BACKING_SQL_DATABASE',
];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const MINE = 'mine.database.windows.net';
const PLATFORM = 'loomctl.database.windows.net';

beforeEach(() => {
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: 'sub-1',
    LOOM_AZURE_SQL_HOST_SUFFIX: 'database.windows.net',
    LOOM_SYNAPSE_HOST_SUFFIX: 'sql.azuresynapse.net',
    LOOM_SYNAPSE_WORKSPACE: 'loomsyn',
    LOOM_SYNAPSE_DEDICATED_POOL: 'pool1',
    LOOM_COPYJOB_CONTROL_SQL_SERVER: PLATFORM,
    LOOM_PLAN_BACKING_SQL_SERVER: 'loomctl',
  });
  h.tokens.length = 0; h.pools.length = 0; h.queries.length = 0; h.listed.length = 0;
  h.hosts = [MINE]; h.incomplete = '';
  resetSqlHostCache();
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

const nothingSent = () => { expect(h.tokens).toEqual([]); expect(h.pools).toEqual([]); };
const refused = (p: Promise<unknown>, status: number) => expect(p).rejects.toMatchObject({ status });

describe('admitSqlHost', () => {
  it('returns the host ARM listed, for a name, an FQDN or a trailing dot', async () => {
    for (const ref of ['mine', 'MINE.database.windows.net', `${MINE}.`]) expect(await admitSqlHost(ref)).toBe(MINE);
    expect(h.listed).toEqual(['sub-1']); // one confirmation, then the 60 s cache
  });

  it('refuses a server ARM did not list, with the right suffix', async () => {
    await expect(admitSqlHost('other.database.windows.net')).rejects.toMatchObject({ status: 403, code: 'sql_host_refused' });
  });

  it('refuses another suffix without asking ARM', async () => {
    for (const ref of ['sql.example.com', 'database.windows.net.example.com', 'xdatabase.windows.net', '10.0.0.4']) {
      await refused(admitSqlHost(ref), 403);
    }
    expect(h.listed).toEqual([]);
  });

  it('refuses a value that is not a host name', async () => {
    for (const ref of ['', `${MINE},1433`, `tcp:${MINE}`, `${MINE}\\inst`, `a b.${MINE}`, `a..${MINE}`, `ünï.${MINE}`]) {
      await refused(admitSqlHost(ref), 400);
    }
  });

  it('says it could not confirm when ARM fails, and does not remember the failure', async () => {
    h.hosts = []; h.incomplete = 'listing Microsoft.Sql/servers returned HTTP 403';
    await expect(admitSqlHost(MINE)).rejects.toMatchObject({ status: 503, message: expect.stringContaining('Could not confirm') });
    h.hosts = [MINE]; h.incomplete = '';
    expect(await admitSqlHost(MINE)).toBe(MINE);
  });

  it('admits the deployment\'s own hosts without ARM', async () => {
    process.env.LOOM_AZURE_SQL_DEFAULT_SERVER = 'dflt';
    expect(await admitSqlHost('dflt')).toBe('dflt.database.windows.net');
    expect(await admitSqlHost('loomsyn-ondemand.sql.azuresynapse.net')).toBe('loomsyn-ondemand.sql.azuresynapse.net');
    expect(h.listed).toEqual([]);
  });

  it('uses this cloud\'s suffixes', async () => {
    process.env.LOOM_AZURE_SQL_HOST_SUFFIX = 'database.usgovcloudapi.net';
    h.hosts = ['gov.database.usgovcloudapi.net'];
    expect(await admitSqlHost('gov')).toBe('gov.database.usgovcloudapi.net');
    await refused(admitSqlHost(MINE), 403);
  });

  it('parses a long hostile name in linear time', () => {
    const t = Date.now();
    expect(normalizeSqlHost(`${'a.'.repeat(200_000)}!`)).toBe('');
    expect(normalizeSqlHost('.'.repeat(400_000))).toBe('');
    expect(Date.now() - t).toBeLessThan(1_000);
  });
});

describe('platform databases', () => {
  const names: Array<[string, string]> = [
    [PLATFORM, 'loom-control'], ['loomctl', 'LOOM-CONTROL '], [`tcp:${PLATFORM},1433`, 'loom-plan'],
    ['loomctl.privatelink.database.windows.net', '[loom-plan]'], [PLATFORM, 'master'], [PLATFORM, ''],
  ];
  it.each(names)('closes %s / %s to items', async (server, database) => {
    expect(isPlatformSqlDatabase(server, database)).toBe(true);
    await expect(admitSqlHost(server, { database, explicitAuth: true })).rejects.toThrow(PLATFORM_DATABASE_REFUSAL);
  });

  it('leaves other databases, and other servers, alone', () => {
    expect(isPlatformSqlDatabase(PLATFORM, 'sales')).toBe(false);
    expect(isPlatformSqlDatabase(MINE, 'loom-control')).toBe(false);
    expect(hostsPlatformDatabase('loomctl')).toBe(true);
    expect(hostsPlatformDatabase(MINE)).toBe(false);
  });

  it('opens them to platform calls, which reach nothing else', async () => {
    expect(await admitSqlHost('loomctl', { database: 'loom-plan', platform: true })).toBe(PLATFORM);
    await refused(admitSqlHost(MINE, { database: 'loom-plan', platform: true }), 403);
    await refused(admitSqlHost('loomctl', { database: 'sales', platform: true }), 403);
  });
});

describe('Azure SQL client', () => {
  const calls: Array<[string, (s: string, d: string) => Promise<unknown>]> = [
    ['executeQuery', (s, d) => executeQuery(s, d, tsql`SELECT 1`)],
    ['executeQueryBatch', (s, d) => executeQueryBatch(s, d, tsql`SELECT 1`)],
    ['executeParameterized', (s, d) => executeParameterized(s, d, tsql`SELECT 1`, [])],
    ['executeParameterizedWithAuth without a login', (s, d) => executeParameterizedWithAuth(s, d, tsql`SELECT 1`, [])],
  ];

  it.each(calls)('%s sends no token to a refused host or platform database', async (_n, run) => {
    await refused(run('sql.example.com', 'd'), 403);
    await refused(run('other', 'd'), 403);
    await refused(run('loomctl', 'loom-control'), 403);
    nothingSent();
  });

  it.each(calls)('%s connects to an admitted host by its checked name', async (n, run) => {
    await run('MINE', `db-${n}`);
    expect(h.pools).toHaveLength(1);
    expect(h.pools[0].server).toBe(MINE);
    expect(h.tokens).toEqual(['https://database.windows.net/.default']);
  });

  it('checks again before it reuses an open pool', async () => {
    await executeQuery('mine', 'reuse', tsql`SELECT 1`);
    h.hosts = [];
    resetSqlHostCache();
    h.queries.length = 0;
    await refused(executeQuery('mine', 'reuse', tsql`SELECT 2`), 403);
    expect(h.queries).toEqual([]);
  });

  it('reaches the platform database only when the call says so', async () => {
    await executeQuery('loomctl', 'loom-control', tsql`SELECT 1`, { platform: true } as any);
    expect(h.pools[0]).toMatchObject({ server: PLATFORM, database: 'loom-control' });
    h.queries.length = 0;
    await refused(executeQuery('loomctl', 'loom-control', tsql`SELECT 1`), 403); // not through the pool just opened
    expect(h.queries).toEqual([]);
  });

  it('lets a SQL login or a connection string reach an external server, with no Loom token', async () => {
    await executeParameterizedWithAuth('sql.example.com', 'd', tsql`SELECT 1`, [], { user: 'u', password: 'p' });
    await executeParameterizedWithAuth('x', 'd', tsql`SELECT 1`, [], { connectionString: 'Server=sql.example.com;Database=d;User Id=u;Password=p' });
    expect(h.tokens).toEqual([]);
    expect(h.pools).toHaveLength(2);
    expect(h.pools[0]).toMatchObject({ server: 'sql.example.com', user: 'u' });
  });

  it('checks the target inside a connection string, and refuses a managed-identity one', async () => {
    const run = (connectionString: string) => executeParameterizedWithAuth('x', 'd', tsql`SELECT 1`, [], { connectionString });
    await refused(run(`Server=tcp:${PLATFORM},1433;Database=loom-control;User Id=u;Password=p`), 403);
    await refused(run('Server=sql.example.com;Database=d;Authentication=Active Directory Integrated'), 403);
    await refused(run('Server=sql.example.com;Database=d;Authentication=Active Directory Integrated;Client Id=c;Msi Endpoint=http://x'), 403);
    nothingSent();
  });
});

describe('Synapse client', () => {
  const target = (server: string, database = 'd') => ({ server, database, cacheKey: 'same-key' });

  it('sends no Console token to a refused host', async () => {
    await refused(synapseQuery(target('sql.example.com'), 'SELECT 1'), 403);
    await refused(synapseQuery(target('other.sql.azuresynapse.net'), 'SELECT 1'), 403);
    await refused(synapseQuery(target(PLATFORM, 'loom-plan'), 'SELECT 1'), 403);
    nothingSent();
  });

  it('sends no user token to a refused host', async () => {
    await refused(executeQueryAsUser(target('sql.example.com'), tsql`SELECT 1`, 'USER-TOKEN', 'oid-1'), 403);
    nothingSent();
  });

  it('uses the deployment workspace, and never one pool for two servers', async () => {
    await synapseQuery({ ...dedicatedTarget(), cacheKey: 'same-key' }, 'SELECT 1');
    await synapseQuery({ ...target(MINE), cacheKey: 'same-key' }, 'SELECT 1');
    expect(h.pools.map((p) => p.server)).toEqual(['loomsyn.sql.azuresynapse.net', MINE]);
  });
});
