/**
 * The file check for Delta tables read with OPENROWSET, through the real
 * `executeQuery`. Replaced: mssql, the credential, and the storage calls.
 *
 * What breaks these: a check that runs after the statement, that reads only the
 * JSON commits or only the checkpoints, that misses a spelling of `..`, that
 * lets a log it could not read pass, that stops at the name of a view, an
 * external table or a data source, or that runs a statement it cannot follow.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  process.env.LOOM_SYNAPSE_WORKSPACE = 'loomsyn';
  const state = {
    ran: [] as string[], candidates: [] as string[], listed: [] as string[], read: [] as string[],
    files: {} as Record<string, string>, listError: null as any, catalog: [] as string[],
    /** `database.name` of each view (its definition), external table and data source. */
    views: {} as Record<string, string | null>, tables: {} as Record<string, (string | null)[]>, sources: {} as Record<string, string>,
    /** `database.name` of an object that is neither, with its type. */
    others: {} as Record<string, string>,
  };
  class ConnectionPool {
    connected = true;
    async connect() { return this; }
    on() { return this; }
    request() {
      return {
        on() { return this; }, input() { return this; },
        async query(q: string) {
          const db = /\bFROM \[((?:[^\]]|\]\])+)\]\.sys\./.exec(q)?.[1];
          if (db) {
            state.catalog.push(q);
            const named = (all: Record<string, any>) => Object.entries(all)
              .filter(([k]) => k.startsWith(`${db}.`) && q.toLowerCase().includes(`n'${k.slice(db.length + 1).toLowerCase()}'`))
              .map(([k, v]) => [k.slice(db.length + 1).replaceAll("''", "'"), v]);
            if (q.includes('.objects o')) {
              return { recordset: [
                ...named(state.views).map(([n, d]) => ({ n, d, t: 'V' })), ...named(state.tables).map(([n]) => ({ n, d: null, t: 'U' })),
                ...named(state.others).map(([n, t]) => ({ n, d: null, t })),
              ] };
            }
            if (q.includes('.external_tables')) return { recordset: named(state.tables).map(([n, [p, b, f, s]]) => ({ n, p, b, f, s: s ?? null })) };
            return { recordset: named(state.sources).map(([n, l]) => ({ n, l })) };
          }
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
import { deltaTableViewDdl, externalDataSourceDdl } from '@/lib/install/provisioners/_serverless-ddl';
import { buildDeltaOpenRowsetSql, executeQuery } from '../synapse-sql-client';
import { deltaLocations, scanSql } from '../delta-sql-scan';
import { checkpointSql, commitStaysInside, isDeltaLogPath, isInsideTable, resetDeltaLogCache } from '../delta-log-check';

const TARGET = { server: 'loomsyn-ondemand.sql.azuresynapse.net', database: 'master', cacheKey: 'delta-check' };
const URL1 = 'https://lake.dfs.core.windows.net/bronze/lh/Tables/t';
const delta = (url = URL1) => `SELECT * FROM OPENROWSET(BULK '${url}', FORMAT = 'DELTA') AS r`;
const add = (path: string) => JSON.stringify({ add: { path, size: 1, partitionValues: {} } });
const GOOD = 'part-00000.parquet';

beforeEach(() => {
  Object.assign(h.state, { ran: [], candidates: [], listed: [], read: [], files: { '00000000000000000000.json': add(GOOD) }, listError: null,
    catalog: [], views: {}, tables: {}, sources: {}, others: {},
  });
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

describe('a statement that names what it reads', () => {
  const T = 'https://lake.dfs.core.windows.net/bronze/lh/Tables';
  const rel = "SELECT * FROM OPENROWSET(BULK 't', DATA_SOURCE = 'src', FORMAT = 'DELTA') AS r";
  const run = (q: string, database = 'loom') => executeQuery({ ...TARGET, database, cacheKey: database }, q);
  const LIST = ['lake/bronze/lh/Tables/t/_delta_log'];
  /** A view that reads no file. */
  const ONE = 'CREATE VIEW x AS SELECT 1 AS a';
  /** Each way to reach the table `t` of the lake. */
  const WAYS: Array<[string, object, string]> = [
    ['a data source', { sources: { 'loom.src': `${T}/` } }, rel],
    ['a data source without a last slash', { sources: { 'loom.src': 'abfss://bronze@lake.dfs.core.windows.net/lh/Tables' } }, rel],
    ['a view', { views: { 'loom.v': `CREATE VIEW dbo.v AS ${delta()}` } }, 'SELECT TOP 5 * FROM dbo.v'],
    ['a view over a data source', { views: { 'loom.v': `CREATE VIEW v AS ${rel}` }, sources: { 'loom.src': T } }, 'SELECT * FROM [dbo].[V] AS x'],
    ['a view of a view in another database', {
      views: { 'loom.v': 'CREATE VIEW v AS SELECT * FROM lake..w JOIN x ON 1=1', 'loom.x': ONE, 'lake.w': `CREATE VIEW w AS ${rel}` }, sources: { 'lake.src': T },
    }, 'WITH c AS (SELECT 1 a) SELECT * FROM c, "v"'],
    ['a view named in full', { views: { 'other.v': `CREATE VIEW v AS ${delta()}` } }, 'SELECT * FROM other.dbo.v'],
    ['a view after USE', { views: { 'other.v': `CREATE VIEW v AS ${delta()}` } }, 'USE other; SELECT * FROM v'],
    ['a procedure', { views: { 'loom.p': `CREATE PROC p AS EXEC('${escapeSqlLiteral(delta())}')` } }, 'EXEC @r = dbo.p 1'],
    ['a function', { views: { 'loom.f': `CREATE FUNCTION f() RETURNS TABLE AS RETURN (${delta()})` } }, 'SELECT * FROM (SELECT 1 a) q CROSS APPLY dbo.f() z'],
    ['an external table', { views: { 'loom.a': ONE }, tables: { 'loom.e': ['t', T, 'DELTA'] } }, "EXEC('SELECT * FROM (dbo.a JOIN e ON 1=1)')"],
    ['sp_executesql with a literal', { tables: { 'loom.e': ['t', T, 'DELTA'] } }, "EXEC sys.sp_executesql @stmt = N'SELECT * FROM e WHERE a = @p', N'@p int', @p = 1"],
    ['a procedure named by sp_executesql', { views: { 'loom.p': `CREATE PROC p WITH EXECUTE AS OWNER AS ${delta()}` } }, "EXEC sp_executesql N'EXEC dbo.p'"],
    ...['1FROM', '1.0FROM', '1e5FROM', "'x'FROM", '[a]FROM'].map((x): [string, object, string] => [
      `${x} with no space`, { tables: { 'loom.e': ['t', T, 'DELTA'] } }, `SELECT ${x} dbo.e`]),
    ['an ODBC join', { views: { 'loom.a': ONE }, tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'SELECT * FROM {oj a LEFT OUTER JOIN e ON 1 = 1}'],
    ['a later table after a name with a reserved word', { views: { 'loom.a': ONE }, tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'SELECT * FROM a JOIN a b ON a.order = b.x, e'],
    ['the source of a MERGE', { tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'MERGE INTO #t AS t USING e ON t.a = e.a WHEN MATCHED THEN DELETE OUTPUT $action;'],
    ['a table with new statistics', { tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'CREATE STATISTICS s ON dbo.e (a) WITH FULLSCAN'],
    ['an alias that only looks like a keyword', { views: { 'loom.a': ONE }, tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'SELECT * FROM a un\u0131on, e'],
    ['a word with letters outside ASCII', { tables: { 'loom.caf\u00e9': ['t', T, 'DELTA'] } }, 'SELECT * FROM caf\u00e9'],
    ['the second table of a list', { views: { 'loom.a': ONE }, tables: { 'loom.e': ['t', T, 'DELTA'] } }, 'SELECT TRIM(a FROM b), * FROM a login, e'],
    ['an external table whose format is not known', { tables: { 'loom.e': ['/t', T, null] } }, 'SELECT * FROM e'],
  ];
  it.each(WAYS)('checks the table behind %s', async (_n, objects, sql) => {
    Object.assign(h.state, objects);
    await run(sql);
    expect(h.state.listed).toEqual(LIST);
    expect(h.state.ran).toEqual([sql]);
    // Breaks if the name is not followed: the same statement with a log that names another folder.
    resetDeltaLogCache();
    h.state.ran = [];
    h.state.files['00000000000000000000.json'] = add('../other/a.parquet');
    await expect(run(sql)).rejects.toMatchObject({ code: 'endpoint_refused', status: 403 });
    expect(h.state.ran).toEqual([]);
  });

  it.each([
    ['a data source that is not there', {}, rel],
    ['an address inside a data source path', { sources: { 'loom.src': T } }, rel.replace("'t'", "'https://example.com/t'")],
    ['a data source outside Azure Storage', { sources: { 'loom.src': 's3://bucket/x' } }, rel],
    ['a view whose text is hidden', { views: { 'loom.v': null } }, 'SELECT * FROM v'],
    ['a chain of views longer than Loom follows', { views: Object.fromEntries(Array.from({ length: 14 }, (_x, i) => [`loom.v${i}`, `CREATE VIEW v${i} AS SELECT * FROM v${i + 1}`])) }, 'SELECT * FROM v0'],
  ])('refuses %s', async (_n, objects, sql) => {
    Object.assign(h.state, objects);
    await expect(run(sql)).rejects.toMatchObject({ code: 'endpoint_refused', status: 400 });
    expect(h.state.ran).toEqual([]);
  });

  const V = { views: { 'loom.v': ONE, 'loom.w': ONE, 'loom.p': 'CREATE PROC p AS SELECT * FROM v', 'loom.viewWithout': `CREATE VIEW x AS ${delta(`${T}/t\u0142`)}` }, sources: { 'loom.src': T }, tables: { 'loom.e': ['x/*.csv', T, 'CSV', 'src'] } };
  const D = escapeSqlLiteral(delta());
  // Every name in these is in the catalog and every log is in order, so only the named rule refuses them.
  it.each([
    ['EXEC of a variable text', "DECLARE @s varchar(max) = 'SELECT 1'; EXEC(@s)", 'one plain text literal'],
    ['EXEC of a joined text', "EXEC('SELECT * FROM ' + 'v')", 'one plain text literal'],
    ['EXECUTE of a text in double quotes', 'EXECUTE("SELECT 1")', 'one plain text literal'],
    ['EXEC of a variable procedure', "DECLARE @p sysname = 'p'; EXEC @p", 'one plain text literal'],
    ['EXEC of a variable procedure with a result', 'DECLARE @r int; EXEC @r = @p', 'one plain text literal'],
    ['sp_executesql of a variable', "DECLARE @s nvarchar(max) = N'SELECT 1'; EXEC sp_executesql @s", 'one plain text literal'],
    ['sp_executesql of a named variable', 'EXEC master.sys.sp_executesql @stmt = @s', 'one plain text literal'],
    ['sp_executesql of a joined text', "EXEC sp_executesql N'SELECT 1' + N' AS a'", 'one plain text literal'],
    ['sp_executesql without EXEC', 'sp_executesql @s', 'Write EXEC before'],
    ...['dbo.p', '[dbo].[p] 1', ';p', ' ; dbo.p', '/* x */ p', 'GO', 'SELECT 1; p', "EXEC('p')", "EXEC sp_executesql N'dbo.p'", '1PRINT 1'].map((q) => [
      `the start ${q}`, q, 'Write EXEC before']),
    ['a leading THROW', "THROW 50000, 'x', 1", 'cannot start with THROW'],
    ['a leading label', 'again: SELECT 1', 'A label (name:)'],
    ['an option of OPENROWSET in brackets', `SELECT * FROM OPENROWSET(BULK '${URL1}', [FORMAT] = 'DELTA') r`, 'without quotes or brackets'],
    ['an option of OPENROWSET in double quotes', `SELECT * FROM OPENROWSET(BULK '${URL1}', "FORMAT" = 'DELTA') r`, 'without quotes or brackets'],
    // The server converts a literal without N, so another folder than the checked one could be read.
    ...[
      delta(`${T}/t\u0142`), delta(`${T}/caf\u00e9`), delta(`${T}/\uff0e\uff0e\uff0fx`),
      `SELECT * FROM OPENROWSET(BULK (N'${T}/a\u0142', '${T}/t\u0142'), FORMAT = 'DELTA') r`,
      `EXEC('SELECT * FROM OPENROWSET(BULK N''${T}/t\u0142'', FORMAT = ''DELTA'') r')`,
      `EXEC('EXEC(N''SELECT * FROM OPENROWSET(BULK N''''${T}/t\u0142'''', FORMAT = ''''DELTA'''') r'')')`,
      `EXEC(N'EXEC(''SELECT * FROM OPENROWSET(BULK N''''${T}/t\u0142'''', FORMAT = ''''DELTA'''') r'')')`,
      `EXEC(N'SELECT * FROM OPENROWSET(BULK ''${T}/t\u0142'', FORMAT = ''DELTA'') r')`,
      `EXEC('CREATE VIEW x AS SELECT * FROM OPENROWSET(BULK N''t\u0142'', DATA_SOURCE = ''src'', FORMAT = ''DELTA'') r')`,
      "SELECT * FROM OPENROWSET(BULK 't', DATA_SOURCE = 'sr\u0109', FORMAT = 'DELTA') r",
      'SELECT * FROM viewWithout',
    ].map((q) => [`a literal that the server may change: ${q}`, q, "Write N before the quote: BULK N'...'."]),
    ['an external data source at such a folder', "CREATE EXTERNAL DATA SOURCE s2 WITH (LOCATION = 'https://lake.dfs.core.windows.net/bronze/t\u0142')", 'takes ASCII characters'],
    ['an external table at such a folder', `EXEC('CREATE EXTERNAL TABLE t2 (a int) WITH (DATA_SOURCE = src, LOCATION = N''t\u0142'', FILE_FORMAT = f)')`, 'takes ASCII characters'],
    ...['1eFROM', '1.eFROM', '1e+FROM', '$1FROM', '$FROM', '0x1FROM', '0xFROM'].map((x) => [`${x} with no space`, `SELECT ${x} dbo.v`, 'could not be read']),
    ...['\u0000', '\u0001', '\u000b', '\u000c', '\u001f', '\u007f', '\u0085', '\u00a0', '\u200b', '\u2003', '\u2028', '\u3000', '\ufeff', '\u3164'].map((c) => [
      `U+${c.charCodeAt(0).toString(16)} between words`, `SELECT * FROM${c}dbo.v`, 'could not be read']),
    ...['\r', '\u000b', '\u0085', '\u2028', '\u2029'].map((c) => [
      `U+${c.charCodeAt(0).toString(16)} in a line comment`, `SELECT 1 -- a${c}SELECT * FROM v`, 'a -- comment contains']),
    ...['{call dbo.p}', '{?=call p}', '{call sp_executesql(@s)}', '{ call p }', 'SELECT 1 {x y}', 'SELECT 1 }'].map((q) => [`the escape ${q}`, q, 'could not be read']),
    ['an ODBC function where a table is expected', 'SELECT * FROM {fn p()}', 'need the name of a table'],
    ['a table name that starts with a dot', 'SELECT * FROM ..v', 'need the name of a table'],
    ['a number before a table name', 'SELECT * FROM 1v', 'need the name of a table'],
    ['a word in full-width letters', 'SELECT * \uff26\uff32\uff2f\uff2d v', 'could not be read'],
    ['U+0 in a string', "SELECT 'a\u0000' b FROM v", 'could not be read'],
    ['U+0 in a comment', 'SELECT 1 /* \u0000 */ FROM v', 'could not be read'],
    ['an open string', "SELECT * FROM v WHERE a = 'x", 'could not be read'],
    ['a keyword that becomes one without N', "EXEC('SELECT * FR\u014dM v')", 'needs N before the quote'],
    ['a mark that may become a quote without N', "EXEC('SELECT ''a\u02bc FROM v --''')", 'needs N before the quote'],
    ['a literal that runs a variable', "EXEC('DECLARE @s varchar(9) = ''p''; EXEC(@s)')", 'one plain text literal'],
    ['a sp_executesql literal that runs a variable', "EXEC sp_executesql N'EXEC(@s)', N'@s varchar(9)', @s = 'p'", 'one plain text literal'],
    ['a system function that describes a variable text', 'SELECT * FROM sys.dm_exec_describe_first_result_set(@s, NULL, 0)', 'one plain text literal'],
    ['literals nested too deep', [1, 2, 3, 4, 5].reduce((q) => `EXEC('${escapeSqlLiteral(q)}')`, 'SELECT 1'), 'nested too deep'],
    ['a variable location', "SELECT * FROM OPENROWSET(BULK @p, FORMAT = 'DELTA') r", 'as text in single quotes'],
    ['a location built from a parameter', `EXEC sp_executesql N'SELECT * FROM OPENROWSET(BULK ''${URL1}'' + @p, FORMAT = ''DELTA'') r', N'@p varchar(9)', @p = 'x'`, 'as text in single quotes'],
    ['a list with a variable', `SELECT * FROM OPENROWSET(BULK ('${URL1}', @p), FORMAT = 'DELTA') r`, 'as text in single quotes'],
    ['a location in double quotes', `SELECT * FROM OPENROWSET(BULK "${URL1}", FORMAT = 'DELTA') r`, 'as text in single quotes'],
    ['a format in double quotes', `SELECT * FROM OPENROWSET(BULK '${URL1}', FORMAT = "DELTA") r`, 'as text in single quotes'],
    ['a data source in double quotes', `SELECT * FROM OPENROWSET(BULK 't', DATA_SOURCE = "src", FORMAT = 'DELTA') r`, 'as text in single quotes'],
    ['QUOTED_IDENTIFIER OFF', 'SET QUOTED_IDENTIFIER OFF; SELECT 1', 'stay ON'],
    ['QUOTED_IDENTIFIER OFF in a list', 'SET QUOTED_IDENTIFIER, ANSI_NULLS OFF', 'stay ON'],
    ['ANSI_DEFAULTS OFF in a literal', "EXEC('SET ANSI_DEFAULTS OFF')", 'stay ON'],
    ['a view that the batch creates in a literal', `EXEC('CREATE OR ALTER VIEW dbo.V AS ${D}'); SELECT * FROM v`, "creates 'V'"],
    ['a view that the batch changes in sp_executesql', `EXEC sp_executesql N'ALTER VIEW [v ] AS ${D}'; SELECT * FROM v`, 'in the same batch'],
    ['a view that a followed procedure reads', `EXEC('ALTER VIEW v AS ${D}'); EXEC p`, "creates 'v'"],
    ['an external table that the batch creates', "DROP EXTERNAL TABLE e; CREATE EXTERNAL TABLE dbo.e (a int) WITH (LOCATION = 't', DATA_SOURCE = src, FILE_FORMAT = f); SELECT * FROM e", "creates 'e'"],
    ['a data source that the batch creates', `CREATE EXTERNAL DATA SOURCE src WITH (LOCATION = 'https://other'); ${rel}`, "creates 'src'"],
    ['the data source of a table that is read', "CREATE EXTERNAL DATA SOURCE src WITH (LOCATION = 'https://other'); SELECT * FROM e", "creates 'src'"],
    ['a created name in letters outside ASCII', "EXEC('ALTER VIEW [\u0142] AS SELECT 1'); SELECT * FROM v", 'in the same batch'],
    ['a name that the catalog does not have', 'SELECT * FROM v JOIN dbo.gone g ON 1=1', "Invalid object name 'gone'"],
    ['a procedure that the catalog does not have', "EXEC sp_prepexec @h OUTPUT, NULL, N'SELECT 1'", "'sp_prepexec' is not listed by database 'loom', or is a system object"],
    ['a missing view with such a name', 'SELECT * FROM reports.sp_new', "'sp_new' is not listed by database 'loom', or is a system object"],
    ['a table with updated statistics that the catalog does not have', 'UPDATE STATISTICS dbo.gone', "Invalid object name 'gone'"],
    ['a common table name used in another text', "WITH c AS (SELECT 1 a) SELECT * FROM c; EXEC('SELECT * FROM c')", "Invalid object name 'c'"],
    ['a name with four parts', 'SELECT * FROM srv.loom.dbo.v', 'at most three parts'],
  ])('refuses %s', async (_n, sql, says) => {
    Object.assign(h.state, V);
    await expect(run(sql)).rejects.toMatchObject({ code: 'endpoint_refused', status: 400, message: expect.stringContaining(says) });
    expect(h.state.ran).toEqual([]);
  });

  /**
   * Each statement below with one character or number put in at every word
   * boundary. Breaks if a change makes a name go missing while the statement
   * still runs: it may only be refused, or be followed as far as before.
   */
  describe('a small change to a statement', () => {
    const texts = [
      'SELECT * FROM dbo.v', 'SELECT 1 FROM v JOIN dbo.w b ON 1 = 1', 'SELECT * FROM v, w', 'SELECT a.x FROM v AS a CROSS APPLY (SELECT 1 y FROM w) z',
      'WITH c AS (SELECT * FROM v) SELECT * FROM c', 'SELECT * FROM (SELECT 1 a FROM v) q WHERE a IN (SELECT a FROM w)', 'SELECT 1 a UNION ALL SELECT 2 FROM v',
      "SELECT * FROM e WHERE a = 'x' ORDER BY a", 'SELECT TOP 5 * FROM loom.dbo.v GROUP BY a HAVING 1 = 1', 'SELECT * FROM {oj v LEFT OUTER JOIN w ON 1 = 1}',
      'EXEC dbo.p', 'DECLARE @r int; EXEC @r = p 1', "EXEC('SELECT * FROM v')", "EXEC sp_executesql N'SELECT * FROM v WHERE a = @a', N'@a int', @a = 1",
      'SELECT * INTO #t FROM v; SELECT * FROM #t JOIN w ON 1 = 1', 'IF 1 = 1 SELECT * FROM v ELSE SELECT * FROM w', 'SELECT * FROM v -- note\nUNION ALL SELECT * FROM w',
      'SELECT * FROM v /* note */ JOIN w ON 1 = 1', 'INSERT INTO #t SELECT * FROM v', 'MERGE INTO #t t USING v ON t.a = v.a WHEN MATCHED THEN DELETE;', delta(), rel,
    ];
    const CONTROL = Array.from({ length: 32 }, (_x, i) => String.fromCharCode(i));
    const CHANGES = [...CONTROL, '\u007f', '\u0085', '\u00a0', '\u200b', '\u2003', '\u2028', '\u2029', '\u3000', '\ufeff',
      '1', '1.', '1.0', '.5', '1e', '1e5', '1e+', '0x', '0x1', '$', '$1', '$1.', '$.5', ';', '{', '}', '.', '\\', '?', '`', '\uff11', '\u0660'];
    /** What a run looks up and reads, or null when it is refused. */
    const follows = async (sql: string): Promise<Set<string> | null> => {
      Object.assign(h.state, V, { catalog: [], listed: [], ran: [] });
      resetDeltaLogCache();
      try { await run(sql); } catch (e) {
        expect((e as { code?: string }).code).toBe('endpoint_refused');
        expect(h.state.ran).toEqual([]);
        return null;
      }
      return new Set([...h.state.listed, ...h.state.catalog.flatMap((q) => [...(/ IN \((.*)\)$/.exec(q)?.[1] ?? '').matchAll(/N'([^']*)'/g)].map((m) => m[1].toLowerCase()))]);
    };
    it.each(texts)('%s', async (sql) => {
      const want = await follows(sql);
      expect(want?.size).toBeGreaterThan(0);
      const ran = new Set<string>();
      const lost: string[] = [];
      // A value or a comment is not changed: only the text that runs, which for EXEC is its first literal.
      let literals = 0;
      const masked = sql.replace(/'[^']*'|--[^\n]*|\/\*.*?\*\//g, (m) => (m.startsWith("'") && sql.startsWith('EXEC') && literals++ === 0 ? m : '\u0001'.repeat(m.length)));
      for (const at of [0, ...[...masked.matchAll(/\b(?=\w)|(?<=\w)\b| /g)].map((m) => m.index)]) {
        for (const c of CHANGES) {
          // FROM1 is another word.
          if (/^[\w$\u0660]/.test(c) && /\w/.test(sql[at - 1] ?? '')) continue;
          for (const text of [sql.slice(0, at) + c + sql.slice(at), ...(sql[at] === ' ' ? [sql.slice(0, at) + c + sql.slice(at + 1)] : [])]) {
            const got = await follows(text);
            if (!got) continue;
            ran.add(c);
            if ([...want!].some((n) => !got.has(n))) lost.push(JSON.stringify(text));
          }
        }
      }
      expect(lost).toEqual([]);
      // Breaks if everything is refused, or a control character is let through.
      expect(CONTROL.filter((c) => ran.has(c))).toEqual(['\t', '\n', '\r']);
    }, 60_000);
  });

  // Breaks if any object the catalog lists counts as followed.
  it.each([['a synonym', 'SN'], ['a table that is not external', 'U'], ['a CLR procedure', 'PC']])('refuses %s', async (_n, type) => {
    h.state.others = { 'loom.s': type };
    await expect(run('SELECT * FROM s')).rejects.toMatchObject({ code: 'endpoint_refused', status: 400 });
    expect(h.state.ran).toEqual([]);
  });

  // Breaks if a name that is not a table, or text that is not run, counts as a missing object.
  it.each([
    ['a common table expression', 'WITH c AS (SELECT * FROM v), d (a) AS (SELECT 1) SELECT * FROM c JOIN d ON 1=1'],
    ['a temporary table and a table variable', 'SELECT * INTO #t FROM v; DECLARE @t TABLE (a int); SELECT * FROM #t, @t x'],
    ['joins, aliases and derived tables', 'SELECT a.x FROM v AS a LEFT JOIN dbo.w b ON a.x = b.x CROSS APPLY (SELECT 1 y) z, (VALUES (1), (2)) q (n) ORDER BY 1, 2'],
    ['built-in functions', "SELECT TRIM('x' FROM name), CASE WHEN a IS NOT DISTINCT FROM b THEN 1 END, c FROM v CROSS APPLY OPENJSON(v.j) WITH (a int, b int) o, STRING_SPLIT('a,b', ',') s FOR JSON PATH, ROOT('r')"],
    ['a procedure', 'EXEC dbo.p; DECLARE @r int; EXEC @r = [dbo].[p] 1, @x = 2'],
    ['a literal', "EXEC('SELECT * FROM v')"],
    ['system procedures', "EXEC sp_addrolemember 'r', 'u'; EXEC sys.sp_set_session_context @key = N'k', @value = 1"],
    ['grants', "GRANT EXECUTE ON dbo.p TO u; REVOKE SELECT, INSERT ON v FROM u, [x@y]; SELECT 1 a, 2 b FROM v"],
    ['a login', "CREATE LOGIN [a] FROM EXTERNAL PROVIDER; CREATE USER u FROM LOGIN l"],
    ['ODBC escapes', "SELECT {d '2026-01-01'} a, {ts '2026-01-01 00:00:00'} b, {fn NOW()} c FROM v"],
    ['numbers and comments', 'SELECT 1.5e3 a, 0x1F b, $1.5 c, -.5 d, 1d2 /* {x} \u2028 */ FROM v -- it\'s caf\u00e9 {x}\r\nWHERE 1=1\r'],
    ['statements in a row', ";;WITH c AS (SELECT 1 a) SELECT * FROM c; ; (SELECT 2 b); BEGIN TRY; SELECT 1; END TRY BEGIN CATCH; THROW; END CATCH; PRINT 'x'"],
    ['letters outside ASCII in a literal', "EXEC('CREATE VIEW caf\u00e9 AS SELECT 1 AS a -- \u2013'); EXEC('SELECT ''caf\u00e9'' a FROM v'); EXEC(N'SELECT 1 AS caf\u00e9')"],
    ['text that is not run', "SELECT 'a {b} \u200b $x `y`' a; SELECT * FROM v WHERE note = 'dbo.p; from {x}'"],
    ['text that names a procedure and is not run', "SELECT * FROM v WHERE note = 'from Paris; EXEC(@x)' OR note = 'EXEC @p'"],
    ['QUOTED_IDENTIFIER ON', 'SET QUOTED_IDENTIFIER ON; SELECT "a" FROM "v"'],
    ['a shortcut view created again', `IF OBJECT_ID('dbo.v','V') IS NOT NULL DROP VIEW dbo.v;\nEXEC('CREATE VIEW dbo.v AS SELECT * FROM OPENROWSET(BULK ''t'', DATA_SOURCE = ''new'', FORMAT = ''DELTA'') AS r');`],
  ])('runs %s', async (_n, sql) => {
    Object.assign(h.state, V);
    await run(sql);
    expect(h.state.ran).toEqual([sql]);
  });

  it('refuses when the catalog cannot be read', async () => {
    Object.defineProperty(h.state, 'views', { configurable: true, get: () => { throw new Error('no catalog'); } });
    try {
      await expect(run('SELECT * FROM v')).rejects.toMatchObject({ code: 'endpoint_refused', status: 503 });
      expect(h.state.ran).toEqual([]);
    } finally {
      Object.defineProperty(h.state, 'views', { configurable: true, writable: true, enumerable: true, value: {} });
    }
  });

  // Breaks if every statement pays for a catalog query, or if a definition is refused before its data source exists.
  it.each([
    ['no table', "SELECT 1 AS a, 'x' AS b"],
    ['a file', `SELECT TOP 5 a, b FROM OPENROWSET(BULK '${URL1}/*.parquet', FORMAT = 'PARQUET') AS r, (SELECT 1 x) y WHERE a IN (1, 2) ORDER BY a, b`],
    ['the catalog', 'SELECT * FROM sys.objects o JOIN loom.INFORMATION_SCHEMA.TABLES t ON 1=1'],
    ['a new view', `EXEC('CREATE OR ALTER VIEW v AS ${escapeSqlLiteral(rel)}')`],
  ])('asks the catalog nothing for %s', async (_n, sql) => {
    await run(sql);
    expect(h.state.catalog).toEqual([]);
    expect(h.state.ran).toEqual([sql]);
  });

  it('leaves a view over other formats alone', async () => {
    h.state.views = { 'loom.v': `CREATE VIEW v AS SELECT * FROM OPENROWSET(BULK 'x/*.csv', DATA_SOURCE='src', FORMAT='CSV') r` };
    h.state.tables = { 'loom.e': ['x/*.parquet', T, 'PARQUET'], 'loom.n': ['x/*.parquet', T, null] };
    await run('SELECT * FROM v, e, n');
    expect(h.state.listed).toEqual([]);
    expect(h.state.ran).toHaveLength(1);
  });

  it('asks the catalog nothing on a dedicated pool', async () => {
    await executeQuery({ server: 'loomsyn.sql.azuresynapse.net', database: 'pool', cacheKey: 'ded' }, 'SELECT * FROM v');
    expect(h.state.catalog).toEqual([]);
    expect(h.state.ran).toHaveLength(1);
  });

  it.each([
    ['a statement', `SELECT * FROM OPENROWSET(BULK N'${T}/caf\u00e9', FORMAT = 'DELTA') r`],
    ['a literal with N in a literal with N', `EXEC(N'SELECT * FROM OPENROWSET(BULK N''${T}/caf\u00e9'', FORMAT = ''DELTA'') r')`],
    ['a stored view', 'SELECT * FROM vn'],
    ['a Loom preview', buildDeltaOpenRowsetSql(`${T}/caf\u00e9`)],
    ['a Loom view', deltaTableViewDdl('s', 't', `${T}/caf\u00e9`)],
  ])('reads a folder with letters outside ASCII in %s', async (_n, sql) => {
    h.state.views = { 'loom.vn': `CREATE VIEW vn AS SELECT * FROM OPENROWSET(BULK N'${T}/caf\u00e9', FORMAT = 'DELTA') r` };
    h.state.files['00000000000000000001.checkpoint.parquet'] = '';
    await run(sql);
    expect(h.state.listed).toEqual(['lake/bronze/lh/Tables/caf\u00e9/_delta_log']);
    // Breaks if the check reads the checkpoint of another folder than it lists.
    expect(h.state.ran[0]).toMatch(/OPENROWSET\(BULK N'https:.*checkpoint\.parquet'/);
    expect(h.state.ran.at(-1)).toBe(sql);
  });

  // Breaks if the check refuses the data source that Loom writes for a lakehouse whose name has such letters.
  it.each(['Caf\u00e9 Orders', 'Orders'])('runs the external data source of a lakehouse named %s', async (name) => {
    const sql = externalDataSourceDdl('loom_ds', `abfss://bronze@lake.dfs.core.windows.net/lakehouses/${name}`);
    await run(sql);
    expect(h.state.ran.at(-1)).toBe(sql);
  });

  // Breaks if a new query writes a storage location without N.
  it('every location that the Console writes into SQL has N', () => {
    const root = join(__dirname, '../../..');
    const code = ['app', 'lib'].flatMap((d) => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).map((f) => join(root, d, f)))
      .filter((f) => /\.tsx?$/.test(f) && !f.includes('__tests__') && !/\.test\.tsx?$/.test(f))
      .map((f) => readFileSync(f, 'utf8')).map((s) => s.split('\n').filter((l) => !/^\s*(?:\*|\/[/*])/.test(l)).join('\n'));
    const found = code.flatMap((s) => s.match(/BULK\s+\(?\s*N?(?:\\?'|&apos;)[^\n]{0,40}/g) ?? []);
    // Queries, and the fixed examples and help texts that people copy.
    expect(found.filter((m) => m.includes('${')).length).toBeGreaterThan(30);
    expect(found.filter((m) => !m.includes('${')).length).toBeGreaterThan(10);
    expect(found.filter((m) => !/^BULK\s+\(?\s*N/.test(m))).toEqual([]);
    // LOCATION of an external data source or table has N only when the value needs it.
    const locations = code.flatMap((s) => s.match(/\bLOCATION\s*=\s*(?:N|\$\{[^}\n]*\})?\\?'[^\n]{0,40}/g) ?? []);
    expect(locations.length).toBeGreaterThan(2);
    expect(locations.filter((m) => !/^LOCATION\s*=\s*\$\{(?:n|nationalPrefix\([\w.]+\))\}'/.test(m))).toEqual([]);
  });

  it('refuses text it cannot read on a dedicated pool only when that names OPENROWSET', async () => {
    const pool = { server: 'loomsyn.sql.azuresynapse.net', database: 'pool', cacheKey: 'ded' };
    await expect(executeQuery(pool, `SELECT 1eFROM ${delta().slice(14)}`)).rejects.toMatchObject({ code: 'endpoint_refused', status: 400 });
    await expect(executeQuery(pool, delta(`${T}/t\u0142`))).rejects.toMatchObject({ code: 'endpoint_refused', status: 400, message: expect.stringContaining('Write N before') });
    expect(h.state.ran).toEqual([]);
    await executeQuery(pool, 'SELECT 1eFROM v');
    expect(h.state.ran).toHaveLength(1);
  });

  it('finds names with letters outside ASCII, and quotes them', async () => {
    expect(scanSql("SELECT * FROM [x]].y].[o'v], Stra\u00dfe").objects).toEqual([{ name: "o'v", mustExist: true }, { name: 'Stra\u00dfe', mustExist: true }]);
    h.state.views = { "a]]b.o''v": ONE };
    await run("SELECT * FROM [a]]b].dbo.[o'v]");
    expect(h.state.catalog[0]).toContain('[a]]b].sys.');
    expect(h.state.catalog[0]).toContain("N'o''v'");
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
