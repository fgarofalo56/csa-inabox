/**
 * The file check for Delta tables read with OPENROWSET, through the real
 * `executeQuery`. Replaced: mssql, the credential, and the storage calls.
 *
 * What breaks these: a check that runs after the statement, that reads only the
 * JSON commits or only the checkpoints, that misses a spelling of `..`, or that
 * lets a log it could not read pass.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  process.env.LOOM_SYNAPSE_WORKSPACE = 'loomsyn';
  const state = {
    ran: [] as string[], candidates: [] as string[], listed: [] as string[], read: [] as string[],
    files: {} as Record<string, string>, listError: null as any,
  };
  class ConnectionPool {
    connected = true;
    async connect() { return this; }
    on() { return this; }
    request() {
      return {
        on() { return this; }, input() { return this; },
        async query(q: string) {
          state.ran.push(q);
          return { recordset: q.includes('$.add.path') ? state.candidates.map((p) => ({ p })) : [{ n: 1 }], rowsAffected: [1] };
        },
      };
    }
  }
  return { state, ConnectionPool };
});
vi.mock('mssql', () => ({ default: { ConnectionPool: h.ConnectionPool, NVarChar: () => 'nvarchar', MAX: -1 } }));
vi.mock('@/lib/azure/workspace-credential-factory', () => ({
  workspaceScopedCredential: () => ({ getToken: async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }) }),
}));
vi.mock('../adls-client', async (orig) => ({
  ...(await orig<any>()),
  listPaths: async (container: string, dir: string, _n: number, account: string) => {
    h.state.listed.push(`${account}/${container}/${dir}`);
    if (h.state.listError) throw h.state.listError;
    return Object.keys(h.state.files).map((name) => ({ name: `${dir}/${name}`, isDirectory: false, size: 1, etag: `e-${name}` }));
  },
  downloadFile: async (_c: string, name: string) => {
    h.state.read.push(name);
    return { body: Buffer.from(h.state.files[name.split('/').pop()!]) };
  },
}));

import { escapeSqlLiteral } from '@/lib/sql/quoting';
import { executeQuery } from '../synapse-sql-client';
import { checkpointSql, commitStaysInside, deltaLocations, isDeltaLogPath, isInsideTable, resetDeltaLogCache } from '../delta-log-check';

const TARGET = { server: 'loomsyn-ondemand.sql.azuresynapse.net', database: 'master', cacheKey: 'delta-check' };
const URL1 = 'https://lake.dfs.core.windows.net/bronze/lh/Tables/t';
const delta = (url = URL1) => `SELECT * FROM OPENROWSET(BULK '${url}', FORMAT = 'DELTA') AS r`;
const add = (path: string) => JSON.stringify({ add: { path, size: 1, partitionValues: {} } });
const GOOD = 'part-00000.parquet';

beforeEach(() => {
  Object.assign(h.state, { ran: [], candidates: [], listed: [], read: [], files: { '00000000000000000000.json': add(GOOD) }, listError: null });
  resetDeltaLogCache();
});

const OUTSIDE = [
  '../other/a.parquet', 'x/../../other/a.parquet', '..%2fother/a.parquet', '%2e%2e/other/a.parquet', '%2E%2e%2Fother', '%252e%252e/other',
  '.%2e/other/a.parquet', '..\\other', '%5c..%5cother', '/bronze/other/a.parquet', '%2fbronze/other', 'abfss://bronze@lake.dfs.core.windows.net/x',
  'https://lake.dfs.core.windows.net/bronze/x', 'file:/etc/x', '',
];
const INSIDE = [GOOD, 'day=2026-01-01/part-1.parquet', 'ts=2026-01-01%2000%253A00%253A00/part-1.parquet', 'a..b/part-1.parquet', 'p=50%/x.parquet'];

describe('isInsideTable', () => {
  it.each(OUTSIDE)('no: %s', (p) => expect(isInsideTable(p)).toBe(false));
  it.each(INSIDE)('yes: %s', (p) => expect(isInsideTable(p)).toBe(true));
});

describe('a statement that reads a Delta table', () => {
  it('runs when every file is in the table, and does not read a log file twice', async () => {
    h.state.files['00000000000000000001.checkpoint.parquet'] = '';
    h.state.candidates = ['ts=2026-01-01%2000%253A00%253A00/part-1.parquet'];
    await executeQuery(TARGET, delta());
    expect(h.state.listed).toEqual(['lake/bronze/lh/Tables/t/_delta_log']);
    expect(h.state.ran).toEqual([checkpointSql(`${URL1}/_delta_log/00000000000000000001.checkpoint.parquet`), delta()]);
    await executeQuery(TARGET, delta());
    expect(h.state.read).toHaveLength(1);
    expect(h.state.ran).toHaveLength(3);
  });

  it.each(OUTSIDE.filter(Boolean))('does not run when a commit names %s', async (p) => {
    h.state.files['00000000000000000001.json'] = `${add(GOOD)}\n${add(p)}\n`;
    await expect(executeQuery(TARGET, delta())).rejects.toMatchObject({ code: 'endpoint_refused' });
    expect(h.state.ran).toEqual([]);
  });

  it.each([
    ['a repeated key', '{"add":{"path":"../x","path":"a.parquet"}}'],
    ['a repeated action', '{"add":{"path":"../x"},"add":{"path":"a.parquet"}}'],
    ['an escaped key', '{"add":{"p\\u0061th":"../x"}}'],
    ['another case', '{"Add":{"Path":"../x"}}'],
    ['a change file', '{"cdc":{"path":"../x"}}'],
    ['a deletion vector by address', '{"add":{"path":"a.parquet","deletionVector":{"storageType":"p","pathOrInlineDv":"abfss://c@a/x"}}}'],
    ['text that is not JSON', '{"add":{"path":"../x"}'],
  ])('refuses a commit with %s', (_n, line) => expect(commitStaysInside(line)).toBe(false));
  it('reads partition values and tags named path as data', () => {
    expect(commitStaysInside('{"add":{"path":"a.parquet","partitionValues":{"path":"/x"},"tags":{"path":"../y"}}}\n{"commitInfo":{"path":"/z"}}')).toBe(true);
  });

  it('does not run when a checkpoint names a file elsewhere, or has too many to check', async () => {
    h.state.files = { '00000000000000000010.checkpoint.0000000001.0000000002.parquet': '' };
    for (const candidates of [['../other/a.parquet'], Array(1001).fill('ts=00:00/x.parquet')]) {
      h.state.candidates = candidates;
      h.state.ran = [];
      await expect(executeQuery(TARGET, delta())).rejects.toMatchObject({ code: 'endpoint_refused' });
      expect(h.state.ran).toHaveLength(1);
    }
  });

  it('does not run when the log cannot be read, and leaves a folder without a log to the engine', async () => {
    h.state.listError = Object.assign(new Error('denied'), { statusCode: 403 });
    await expect(executeQuery(TARGET, delta())).rejects.toMatchObject({ status: 503 });
    expect(h.state.ran).toEqual([]);
    h.state.listError = Object.assign(new Error('gone'), { statusCode: 404 });
    await executeQuery(TARGET, delta());
    expect(h.state.ran).toEqual([delta()]);
  });

  it.each([
    'https://lake.dfs.core.windows.net/bronze/lh/../x', 'https://lake.dfs.core.windows.net/bronze/lh/%2e%2e/x',
    'https://lake.dfs.core.windows.net/bronze/*', 'https://example.com/bronze/t', 'https://lake.dfs.core.windows.net/bronze',
  ])('refuses the location %s', async (url) => {
    await expect(executeQuery(TARGET, delta(url))).rejects.toMatchObject({ status: 400 });
    expect(h.state.ran).toEqual([]);
  });
});

describe('deltaLocations', () => {
  it.each([
    ['a comment between the parts', `SELECT * FROM OPENROWSET /* x /* ' */ */ ( BULK -- '\n N'${URL1}', FORMAT='delta') r`, [URL1]],
    ['a list', `SELECT * FROM OPENROWSET(BULK ('${URL1}', 'https://b'), FORMAT='DELTA') r`, [URL1, 'https://b']],
    ['two reads', `${delta('https://a')} UNION ALL ${delta('https://b')}`, ['https://a', 'https://b']],
    ['the text of an EXEC', `EXEC('CREATE VIEW v AS ${escapeSqlLiteral(delta())}')`, [URL1]],
    ['a bracketed name before it', `SELECT 1 AS [it's], x.* FROM ${delta().slice(14)}`, [URL1]],
    ['another format', `SELECT 'delta' FROM OPENROWSET(BULK '${URL1}', FORMAT='PARQUET') r`, []],
    ['wide letters', `SELECT * FROM OPENROWSET(BULK '${URL1}', FORMAT='\uff24\uff25LTA') r`, [URL1]],
    ['a data source', `SELECT * FROM OPENROWSET(BULK 't', DATA_SOURCE='d', FORMAT='DELTA') r`, []],
    ['a comment', `SELECT 1 -- ${delta()}`, []],
  ])('%s', (_n, sql, want) => expect(deltaLocations(sql)).toEqual(want));
});

it('isDeltaLogPath finds the folder at any depth and in any case', () => {
  for (const p of ['t/_delta_log', 't/_DELTA_LOG/0.json', '_delta_log/x']) expect(isDeltaLogPath(p)).toBe(true);
  for (const p of ['t/_delta_logs/x', 't/a_delta_log']) expect(isDeltaLogPath(p)).toBe(false);
});
