/**
 * Which hosts the PostgreSQL client connects to (postgres-host-policy.ts),
 * through the REAL client. Only the wire driver, the credential and the ARM
 * transport are replaced, so "no token was requested" is read off the credential.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getToken: vi.fn(async (_scope: string) => ({ token: 'entra-token', expiresOnTimestamp: 0 })),
  clients: [] as any[],
  arm: {} as Record<string, unknown[] | 'fail' | 'truncated'>,
  armUrls: [] as string[],
}));

vi.mock('@azure/identity', () => {
  class Cred { getToken = h.getToken; }
  return { ChainedTokenCredential: Cred, DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({
  AcaManagedIdentityCredential: class {},
  loomServerCredential: { getToken: h.getToken },
}));
vi.mock('pg', () => ({
  Client: class {
    constructor(cfg: any) { h.clients.push(cfg); }
    async connect() {}
    async query() { return { fields: [], rows: [], rowCount: 0 }; }
    async end() {}
  },
}));
vi.mock('@/lib/azure/arm-counted-fetch', () => ({
  armCountedFetch: async (url: string) => {
    h.armUrls.push(url);
    const sub = /\/subscriptions\/([^/]+)\//.exec(url)?.[1] || '';
    const rows = h.arm[sub] ?? [];
    if (rows === 'fail') return new Response('{"error":{"message":"denied"}}', { status: 403 });
    return new Response(JSON.stringify({ value: rows === 'truncated' ? [] : rows }), { status: 200 });
  },
}));

import { executePostgresBatch, executePostgresQuery } from '../postgres-flex-client';
import { normalizePgHost, resetPostgresHostCache } from '../postgres-host-policy';

const COM = '.postgres.database.azure.com';
const server = (sub: string, name: string, props: Record<string, unknown> = {}) => ({
  id: `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/${name}`,
  name,
  properties: { fullyQualifiedDomainName: `${name}${COM}`, ...props },
});
const pgTokenRequests = () => h.getToken.mock.calls.filter((c) => String(c[0]).includes('ossrdbms'));

const ENV = [
  'LOOM_SUBSCRIPTION_ID', 'LOOM_DLZ_SUBSCRIPTION_ID', 'LOOM_DLZ_SUB', 'LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS',
  'LOOM_POSTGRES_AAD_USER', 'LOOM_POSTGRES_HOST', 'LOOM_PGVECTOR_HOST', 'LOOM_WEAVE_PG_FQDN',
  'LOOM_DUCKLAKE_CATALOG_URL', 'LOOM_UNITY_DB_URL',
];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-admin';
  process.env.LOOM_DLZ_SUBSCRIPTION_ID = 'sub-dlz';
  process.env.LOOM_POSTGRES_AAD_USER = 'loom-console';
  process.env.LOOM_POSTGRES_HOST = `deploy-pg${COM}`;
  process.env.LOOM_WEAVE_PG_FQDN = `weave-byo${COM}`;
  process.env.LOOM_DUCKLAKE_CATALOG_URL = `postgresql://u:p@lake-byo${COM}:5432/ducklake`;
  h.arm = {
    'sub-admin': [server('sub-admin', 'app-db')],
    'sub-dlz': [
      server('sub-dlz', 'mirror-src'),
      server('sub-dlz', 'copy-of-weave', {
        sourceServerResourceId: server('sub-dlz', 'psql-loom-weave-default-abc').id,
      }),
    ],
    'sub-other': [server('sub-other', 'foreign-db')],
  };
  h.armUrls = [];
  h.clients.length = 0;
  h.getToken.mockClear();
  resetPostgresHostCache();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('the Console token goes only to an ARM-confirmed server', () => {
  // Breaks if the check is a host-suffix test: this host has the public suffix.
  it('requests no token and opens no connection for a refused host', async () => {
    await expect(executePostgresQuery(`someone-elses${COM}`, 'postgres', 'select 1'))
      .rejects.toMatchObject({ status: 403 });
    await expect(executePostgresBatch(`someone-elses${COM}`, 'postgres', [{ sql: 'select 1' }]))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
    expect(h.clients).toHaveLength(0);
  });

  // The positive half: refusing everything would break here.
  it('signs in to a server in either authorized subscription', async () => {
    await executePostgresQuery(`app-db${COM}`, 'postgres', 'select 1');
    await executePostgresQuery(`Mirror-Src${COM}`, 'postgres', 'select 1');
    expect(pgTokenRequests()).toHaveLength(2);
    expect(h.clients.map((c) => c.password)).toEqual(['entra-token', 'entra-token']);
  });

  // Breaks if subscriptions outside the authorized set are listed.
  it('refuses a server that exists only in an unauthorized subscription', async () => {
    await expect(executePostgresQuery(`foreign-db${COM}`, 'postgres', 'select 1'))
      .rejects.toMatchObject({ status: 403 });
    expect(h.armUrls.some((u) => u.includes('sub-other'))).toBe(false);
    expect(pgTokenRequests()).toHaveLength(0);
  });

  // Breaks if the match uses the composed `<name>.<suffix>` fallback.
  it('matches the FQDN ARM returns, never one composed from the name', async () => {
    h.arm['sub-admin'] = [{ ...server('sub-admin', 'no-fqdn'), properties: {} }];
    await expect(executePostgresQuery(`no-fqdn${COM}`, 'postgres', 'select 1'))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
  });

  it('accepts a Government FQDN that ARM returns', async () => {
    const fqdn = 'gov-db.postgres.database.usgovcloudapi.net';
    h.arm['sub-admin'] = [server('sub-admin', 'gov-db', { fullyQualifiedDomainName: fqdn })];
    await executePostgresQuery(fqdn, 'postgres', 'select 1');
    expect(pgTokenRequests()).toHaveLength(1);
  });

  it.each(['fail', 'truncated'] as const)('says it could not confirm when the listing is %s', async (mode) => {
    h.arm['sub-admin'] = mode;
    h.arm['sub-dlz'] = [];
    if (mode === 'truncated') {
      // An off-origin nextLink stops the walk with rows unread.
      process.env.LOOM_DLZ_SUBSCRIPTION_ID = 'sub-admin';
      h.arm['sub-admin'] = 'fail';
    }
    await expect(executePostgresQuery(`app-db${COM}`, 'postgres', 'select 1'))
      .rejects.toMatchObject({ status: 503 });
    expect(pgTokenRequests()).toHaveLength(0);
  });
});

describe("Loom's own platform servers", () => {
  const platform = [
    `weave-byo${COM}`,
    `weave-byo.privatelink${COM}`,
    `lake-byo${COM}`,
    `psql-loom-airflow-x1${COM}`,
    `psql-loom-unity-x1${COM}`,
    `psql-loom-ducklake-x1${COM}`,
    `psql-loom-weave-default-x1${COM}`,
    `WEAVE-BYO${COM}.`,
  ];

  // Each value breaks this if its rule (env host, URL env, prefix, case) is dropped.
  it.each(platform)('are refused to item, mirror, CDC and report callers: %s', async (host) => {
    h.arm['sub-admin'] = [server('sub-admin', host.split('.')[0].toLowerCase())];
    await expect(executePostgresQuery(host, 'postgres', 'select 1')).rejects.toMatchObject({ status: 403 });
    await expect(executePostgresQuery(host, 'postgres', 'select 1', { user: 'u', password: 'p' }))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
    expect(h.clients).toHaveLength(0);
  });

  it('refuses a replica or restored copy of a platform server', async () => {
    await expect(executePostgresQuery(`copy-of-weave${COM}`, 'postgres', 'select 1'))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
  });

  it('are reachable by a platform path for a configured host, without listing ARM', async () => {
    await executePostgresQuery(`weave-byo${COM}`, 'loom-weave', 'select 1', undefined, { platform: true });
    await executePostgresBatch(`deploy-pg${COM}`, 'postgres', [{ sql: 'select 1' }], { platform: true });
    expect(pgTokenRequests()).toHaveLength(2);
    expect(h.armUrls).toHaveLength(0);
  });

  // Breaks if `platform: true` alone were enough.
  it('a platform path may not name a host the deployment did not configure', async () => {
    await expect(executePostgresQuery(`app-db${COM}`, 'postgres', 'select 1', undefined, { platform: true }))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
  });
});

describe("the deployment's Lakebase server", () => {
  const host = `deploy-pg${COM}`;
  beforeEach(() => { h.arm['sub-admin'] = [server('sub-admin', 'deploy-pg')]; });

  // Breaks if mirrors, CDC or reports (no option) could reach it.
  it('is refused without an admin-bound lakebase item, with any credential', async () => {
    await expect(executePostgresQuery(host, 'postgres', 'select 1')).rejects.toMatchObject({ status: 403 });
    await expect(executePostgresQuery(host, 'postgres', 'select 1', { user: 'u', password: 'p' }))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
  });

  // Breaks if the binding is ignored, or if its cached yes carries to other callers.
  it('is reachable for that item only', async () => {
    await executePostgresQuery(host, 'postgres', 'select 1', undefined, { lakebaseBinding: true });
    expect(pgTokenRequests()).toHaveLength(1);
    await expect(executePostgresQuery(host, 'postgres', 'select 1')).rejects.toMatchObject({ status: 403 });
  });

  // Breaks if the option opens other platform servers, or this one when it is also the Weave server.
  it('the option opens no other platform server', async () => {
    const opts = { lakebaseBinding: true };
    await expect(executePostgresQuery(`weave-byo${COM}`, 'postgres', 'select 1', undefined, opts))
      .rejects.toMatchObject({ status: 403 });
    process.env.LOOM_WEAVE_PG_FQDN = host;
    await expect(executePostgresQuery(host, 'postgres', 'select 1', undefined, opts))
      .rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(0);
  });
});

describe('an explicit stored login', () => {
  it('reaches an external host with its own password and no token', async () => {
    await executePostgresQuery('db.partner.example', 'sales', 'select 1', { user: 'reader', password: 'pw' });
    expect(h.clients.map((c) => [c.host, c.user, c.password])).toEqual([['db.partner.example', 'reader', 'pw']]);
    expect(h.getToken).not.toHaveBeenCalled();
  });
});

// Every platform caller names an env host that item callers are refused, so each
// of these breaks if that caller drops `{ platform: true }`.
describe('platform callers reach their configured server', () => {
  it('pgvector store, feature store and Weave ontology', async () => {
    const { getPgVectorSchema } = await import('../pgvector-client');
    const { runOfflineSql } = await import('../feature-store-client');
    const { runCypher } = await import('../weave-ontology-store');
    await getPgVectorSchema('docs');
    await runOfflineSql('select 1', 'postgres');
    await runCypher('MATCH (n) RETURN n', []);
    expect(h.clients.map((c) => c.host)).toEqual([`deploy-pg${COM}`, `deploy-pg${COM}`, `weave-byo${COM}`]);
  });
});

// Breaks if schema capture drops the stored login: an external host is then refused.
describe('CDC schema capture', () => {
  it('reads an external PostgreSQL source with its stored login', async () => {
    const { captureSourceSchema } = await import('@/lib/cdc/schema-capture');
    await captureSourceSchema({
      sourceType: 'AzurePostgreSql', server: 'db.partner.example', database: 'sales',
      pgAuth: { user: 'reader', password: 'pw' },
    } as any);
    expect(h.clients.map((c) => [c.host, c.password])).toEqual([['db.partner.example', 'pw']]);
  });
});

describe('a copy of the deployment Lakebase server', () => {
  // Its own name is not reserved, so only ARM shows the source. Breaks if the
  // cached confirmation for an admin-bound item answers another caller.
  it('is confirmed for the bound item and refused to everyone else', async () => {
    const source = server('sub-admin', 'deploy-pg').id;
    h.arm['sub-admin'] = [server('sub-admin', 'dr-copy', { sourceServerResourceId: source })];
    await executePostgresQuery(`dr-copy${COM}`, 'postgres', 'select 1', undefined, { lakebaseBinding: true });
    await expect(executePostgresQuery(`dr-copy${COM}`, 'postgres', 'select 1')).rejects.toMatchObject({ status: 403 });
    expect(pgTokenRequests()).toHaveLength(1);
  });
});

describe('normalizePgHost', () => {
  it('drops trailing dots, spaces and letter case, and keeps inner dots', () => {
    // Breaks if a trailing dot survives: the host then differs from the FQDN ARM returns.
    expect(normalizePgHost(` My-PG${COM}.. `)).toBe(`my-pg${COM}`);
    expect(normalizePgHost('...')).toBe('');
    expect(normalizePgHost(undefined)).toBe('');
  });

  it('takes linear time on a long run of dots', () => {
    // Breaks with a pattern that retries from every dot: 200,000 dots then take seconds.
    const started = performance.now();
    expect(normalizePgHost(`${'.'.repeat(200_000)}x`)).toHaveLength(200_001);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
