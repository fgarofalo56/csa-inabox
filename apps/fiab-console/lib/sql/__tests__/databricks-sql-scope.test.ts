/**
 * Which tables a Databricks SQL statement and a serverless T-SQL query name.
 *
 * What breaks a scope row: a form in which a table name is not seen, or a common
 * form that is refused.
 * What breaks a `problem` row: following a form that the engine reads otherwise.
 */
import { describe, expect, it } from 'vitest';
import { streamingScope } from '../streaming-sql-scope';
import { databricksScope, expressionProblem } from '../databricks-sql-scope';
import { tsqlNamedTables } from '../tsql-named-tables';

const read = (...reads: string[]) => ({ kind: 'read', reads });

describe('databricksScope', () => {
  it.each<[string, object]>([
    ['SELECT 1', read()],
    ['SELECT COUNT(*) AS c FROM `Main`.`Sales`.`Orders`;', read('main.sales.orders')],
    ['-- first\nSELECT * FROM a, main.s.b x JOIN c ON x.k = c.k', read('a', 'main.s.b', 'c')],
    ['SELECT * FROM a WHERE k IN (SELECT k FROM b) GROUP BY x, y HAVING count(*) > 1 ORDER BY 1, 2 LIMIT 5', read('a', 'b')],
    ['WITH x AS (SELECT * FROM a) SELECT * FROM X JOIN s.x', read('a', 's.x')],
    ['SELECT * FROM a UNION ALL SELECT * FROM b', read('a', 'b')],
    ['SELECT sum(x) OVER (PARTITION BY a, b ORDER BY c) FROM t', read('t')],
    ["SELECT * FROM t WHERE d > :since AND n = 'it\\'s FROM z'", read('t')],
    ['SELECT * FROM t LATERAL VIEW explode(items) i AS item', read('t')],
    ['SELECT * FROM t, LATERAL (SELECT max(x) FROM u)', read('t', 'u')],
    ['SELECT * FROM range(1, 5) AS r(id), a', read('a')],
    ['SELECT * FROM t LATERAL VIEW posexplode(items) i AS k, v WHERE v > 1', read('t')],
    ['SELECT sum(x) OVER w, sum(y) OVER z FROM t WINDOW w AS (PARTITION BY a), z AS (ORDER BY b, c)', read('t')],
    ["SELECT * FROM VALUES (1, 'a'), (2, NULL), (3, DATE '2026-01-01') AS v(id, n), a", read('a')],
    ['SELECT * EXCEPT (x, y) FROM t', read('t')],
    ['SELECT a FROM t EXCEPT (SELECT a FROM u) ORDER BY 1', read('t', 'u')],
    ['SELECT a FROM t UNION ALL BY NAME SELECT a FROM u MINUS DISTINCT VALUES (1)', read('t', 'u')],
    ['SELECT extract(YEAR FROM d), cast(x AS decimal(10, 2)), payload:a.b::int FROM t', read('t')],
    // Words that can also be names: what follows them can still be a table.
    ['SELECT * FROM t where, u', read('t', 'u')],
    ['SELECT * FROM where t', read('where')],
    ['SELECT * FROM only t', read('only')],
    ['SHOW TABLES IN main.s', read()],
    ['SHOW COLUMNS IN main.s.t', read('main.s.t')],
    ['SHOW CREATE TABLE main.s.t', read('main.s.t')],
    ['DESCRIBE TABLE EXTENDED main.s.t', read('main.s.t')],
    ['EXPLAIN SELECT * FROM t', read('t')],
    // A name in a comment or a string is not a table, and the text after a comment is.
    ["SELECT 'FROM a' AS x -- FROM b\nFROM c", read('c')],
    ['SELECT "FROM a", `from` FROM c', read('c')],
    // A WITH query hides a table of its name only after it, in its own parentheses, and only for a plain name.
    ['WITH a AS (SELECT * FROM a) SELECT * FROM a', read('a')],
    ['WITH x AS (SELECT * FROM y), y AS (SELECT * FROM b) SELECT * FROM x, y', read('y', 'b')],
    ['SELECT * FROM (WITH x AS (SELECT * FROM a) SELECT * FROM x) JOIN x', read('a', 'x')],
    ['WITH `X` AS (SELECT 1) SELECT * FROM x, main.s.x', read('main.s.x')],
    ['WITH x AS (WITH y AS (SELECT * FROM a) SELECT * FROM y) SELECT * FROM y', read('a', 'y')],
    // Queries in every place that takes a value.
    ['SELECT (SELECT max(k) FROM a), CASE WHEN EXISTS (SELECT 1 FROM b) THEN 1 END FROM c ORDER BY (SELECT 1 FROM d)', read('a', 'b', 'c', 'd')],
    ['SELECT * FROM a JOIN b ON a.k = (SELECT k FROM c) LEFT ANTI JOIN d USING (k)', read('a', 'b', 'c', 'd')],
    ['SELECT * FROM ((a JOIN b ON 1 = 1) CROSS JOIN c), d', read('a', 'b', 'c', 'd')],
    ['SELECT * FROM a VERSION AS OF 3 TABLESAMPLE (10 ROWS), b', read('a', 'b')],
    ['SELECT * FROM a |> JOIN b ON 1 = 1', read('a', 'b')],
    ['INSERT INTO t (a, b) SELECT a, b FROM u', { kind: 'write', target: 't', reads: ['u'] }],
    ['INSERT OVERWRITE TABLE t VALUES (1, 2)', { kind: 'write', target: 't', reads: [] }],
    ['UPDATE t SET a = 1, b = (SELECT max(b) FROM u) WHERE k = 2', { kind: 'write', target: 't', reads: ['u'] }],
    ['DELETE FROM t WHERE k IN (SELECT k FROM u)', { kind: 'write', target: 't', reads: ['u'] }],
    ['MERGE INTO t USING (SELECT * FROM u) s ON t.k = s.k WHEN MATCHED THEN UPDATE SET a = s.a, b = s.b WHEN NOT MATCHED THEN INSERT (k, a) VALUES (s.k, s.a)', { kind: 'write', target: 't', reads: ['u'] }],
    ['TRUNCATE TABLE t', { kind: 'write', target: 't', reads: [] }],
    ['DROP VIEW IF EXISTS t', { kind: 'drop', target: 't', reads: [] }],
    ['CREATE TABLE t USING DELTA AS SELECT * FROM u', { kind: 'create', target: 't', reads: ['u'] }],
    ["CREATE TABLE t (id INT COMMENT 'key', n decimal(10, 2)) CLUSTER BY (id)", { kind: 'create', target: 't', reads: [] }],
    ['CREATE OR REPLACE VIEW t (a) AS SELECT a FROM u', { kind: 'replace', target: 't', reads: ['u'] }],
    ['CREATE TABLE IF NOT EXISTS t AS SELECT 1', { kind: 'replace', target: 't', reads: [] }],
    ['CREATE MATERIALIZED VIEW t AS SELECT * FROM u', { kind: 'create', target: 't', reads: ['u'] }],
  ])('%s', (sql, scope) => {
    expect(databricksScope(sql)).toEqual(scope);
  });

  it.each([
    'GRANT SELECT ON TABLE t TO `a`', 'REVOKE ALL ON SCHEMA s FROM `a`', 'ALTER TABLE t OWNER TO `a`', 'SET x = 1', 'USE CATALOG c', "LIST '/Volumes'",
    'SELECT 1; SELECT * FROM a', 'SELECT * /* x */ FROM a', '-- x \\\n FROM a', '',
    'SELECT 1; DROP TABLE a;', 'SELECT * FROM a;;', 'SELECT * /*+ x */ FROM a', '-- x\r FROM a',
    // Files, other kinds of objects, and names that are only known in a run.
    'SELECT * FROM parquet.`x`', 'SELECT * FROM `Delta`.`x`', 'SELECT * FROM csv.x', "SELECT * FROM main.delta.`/x`", 'SELECT * FROM `/mnt/x`', "SELECT * FROM 's3://x'", 'SELECT * FROM "a"',
    'SELECT * FROM ${t}', 'SELECT * FROM {{ t }}', 'SELECT * FROM :t', 'SELECT * FROM ?', "SELECT * FROM TABLE('a')", 'SELECT * FROM TABLE(a)',
    "SELECT * FROM a, read_files('/x')", "SELECT * FROM remote_query('c', query => 'SELECT 1')", "SELECT * FROM cloud_files('/x')", "SELECT * FROM table_changes('a', 1)", "SELECT * FROM read_kafka()",
    "SELECT * FROM vector_search(index => 'a')", "SELECT * FROM `read_files`('/x')", "SELECT * FROM LATERAL read_files('/x')", "SELECT * FROM a LATERAL VIEW my_function(k) t",
    "SELECT http_request('x')", "SELECT list_secrets()", "SELECT java_method('a', 'b')", "SELECT reflect('a', 'b')", "SELECT `my_function`(1)",
    // Statements that set what later text means, or that run text.
    'SET VAR x = (SELECT 1)', 'DECLARE x INT', 'USE SCHEMA s', 'USE s', 'BEGIN SELECT 1; END', "EXECUTE IMMEDIATE x INTO y", 'CALL p()', 'CREATE TEMPORARY VIEW a AS SELECT 1',
    "COPY INTO a FROM '/x'", 'CACHE TABLE a', 'REFRESH TABLE a', 'OPTIMIZE a', 'VACUUM a', 'SHOW GRANTS ON TABLE a',
    // More names.
    'SELECT * FROM delta.`/mnt/x`', 'SELECT * FROM `a.b`.c', "SELECT * FROM read_files('/x')", 'SELECT * FROM IDENTIFIER(:t)', 'SELECT * FROM a.b.c.d',
    "EXECUTE IMMEDIATE 'SELECT 1'", 'SELECT * FROM a.b.f(1)', 'TABLE a', 'SELECT * FROM (TABLE a)', 'SELECT * FROM table a',
    // Functions that are not known to only compute a value.
    "SELECT secret('a', 'b')", 'SELECT s.f(1)', 'SELECT my_function(1)', "SELECT * FROM explode(array(http_request('x')))", "SELECT ai_query('m', 'p')",
    'SELECT * FROM stream t', 'SELECT * FROM stream s.t', 'SELECT * FROM a s.t', "SELECT TRANSFORM (a) USING 'cat' AS (b) FROM a", "SELECT TRANSFORM (a) ROW FORMAT DELIMITED USING 'cat' FROM a",
    'SELECT * FROM VALUES (1), (s.t)', 'SELECT * FROM VALUES (1), (SELECT 1 FROM t)', 'SELECT * FROM VALUES (1), (t)', 'SELECT * FROM all select, b', 'SELECT * FROM a UNION (x), b', 'SELECT * FROM a UNION ALL, b', 'SELECT * FROM a AS UNION SELECT 1',
    'SELECT * FROM a select, b', 'FROM a SELECT *', 'SELECT * FROM from b', 'SELECT * FROM lateral b', 'SELECT * FROM', 'SELECT * FROM (a', "SELECT r'a\\' FROM b",
    "CREATE TABLE t LOCATION 's' AS SELECT 1", 'CREATE TABLE t (a INT) USING PARQUET', 'CREATE FUNCTION f() RETURN 1', 'CREATE SCHEMA s', 'DROP SCHEMA s',
    'CREATE TABLE t (a INT MASK s.f)', 'CREATE TABLE t', 'EXPLAIN DELETE FROM a', 'DROP TABLE a, b', 'MERGE INTO t WHEN MATCHED THEN DELETE',
  ])('a problem: %s', (sql) => {
    const scope = databricksScope(sql);
    expect({ kind: scope.kind, reads: scope.reads }).toEqual({ kind: 'other', reads: [] });
    expect(scope.problem).toBeTruthy();
  });
});

/**
 * The marker is a table that must never go unseen. Each statement puts a word, a
 * way to combine queries or a comment before it, where an engine could read the
 * marker as a table. What breaks a case: an answer without a problem that does
 * not have the marker.
 */
describe('a table after a word that can be a name', () => {
  const MARKER = 'hr.pay.salaries';
  const WORDS = ['union', 'except', 'intersect', 'minus', 'all', 'distinct', 'select', 'values', 'with', 'where', 'group', 'order', 'having', 'limit', 'window', 'lateral',
    'view', 'outer', 'using', 'on', 'by', 'name', 'as', 'pivot', 'sort', 'cluster', 'distribute', 'qualify', 'stream', 'only', 'final', 'offset', 'for', 'option', 'apply', 'cross', 'natural'];
  const COMBINE = ['UNION', 'UNION ALL', 'EXCEPT', 'EXCEPT DISTINCT', 'INTERSECT', 'MINUS', 'UNION BY NAME', 'UNION ALL BY NAME'];
  const GAPS = [' ', '\n', ' -- , x\n'];
  const forms: ((w: string, m: string) => string)[] = [
    (w, m) => `SELECT * FROM a JOIN b ON ${w}, ${m}`, (w, m) => `SELECT * FROM a JOIN b ON x = ${w}, ${m}`, (w, m) => `SELECT * FROM a AS ${w}, ${m}`,
    (w, m) => `SELECT * FROM a ${w}, ${m}`, (w, m) => `SELECT * FROM ${w}, ${m}`, (w, m) => `SELECT * FROM ${w} ${w}, ${m}`, (w, m) => `SELECT * FROM a WHERE ${w}, ${m}`,
    (w, m) => `SELECT * FROM a JOIN b ON ${w}(x), ${m}`, (w, m) => `SELECT * FROM a ${w} (x), ${m}`, (w, m) => `SELECT * FROM a AS ${w} (select), ${m}`,
    (w, m) => `SELECT * FROM a ${w} (select x), ${m}`, (w, m) => `SELECT * FROM ${w} ${m}`,
    (w, m) => `SELECT ${w} FROM ${m}`, (w, m) => `SELECT x ${w} FROM a, ${m}`, (w, m) => `SELECT * FROM a JOIN b USING (${w}), ${m}`,
    (w, m) => `SELECT * FROM a LATERAL VIEW explode(x) ${w} AS ${w}, ${m}`, (w, m) => `SELECT sum(x) OVER ${w} FROM a WINDOW ${w} AS (ORDER BY x), ${m}`,
    (w, m) => `SELECT * FROM VALUES (1), (2) AS ${w}, ${m}`, (w, m) => `SELECT * FROM (a ${w}, ${m})`, (w, m) => `WITH ${w} AS (SELECT 1) SELECT * FROM a, ${m}`,
  ];
  const nest: ((q: string) => string)[] = [(q) => q, (q) => `SELECT * FROM (${q}) t`, (q) => `WITH c AS (${q}) SELECT * FROM c`, (q) => `SELECT 1 WHERE EXISTS (${q})`, (q) => `SELECT 1 FROM a UNION (${q})`];
  const queries: string[] = [];
  for (const gap of GAPS) for (const wrap of nest) {
    for (const word of WORDS) for (const form of forms) queries.push(wrap(form(word, MARKER).replace(/ /g, gap)));
    for (const word of COMBINE) for (const second of WORDS) for (const q of [
      `SELECT * FROM a ${word} SELECT * FROM ${MARKER}`, `SELECT * FROM a ${word} (SELECT * FROM b ${second}, ${MARKER})`, `SELECT * FROM a ${second} ${word} SELECT x FROM b, ${MARKER}`,
      `SELECT * FROM a JOIN b ON ${second} ${word}, ${MARKER}`, `SELECT * FROM a ${word} ${second}, ${MARKER}`,
    ]) queries.push(wrap(q.replace(/ /g, gap)));
  }
  const missed = (names: (sql: string) => { problem?: string; found: string[] }, marker = MARKER) => queries.filter((q) => { const r = names(q.replaceAll(MARKER, marker)); return !r.problem && !r.found.includes(marker.replace('public.', '')); });

  it('is reported, or the statement is refused, on Databricks', () => {
    expect(missed((q) => { const s = databricksScope(q); return { problem: s.problem, found: s.reads }; })).toEqual([]);
  });
  it('is reported, or the query is refused, in T-SQL', () => {
    expect(missed((q) => { const s = tsqlNamedTables(q); return { problem: s.problem, found: s.tables }; })).toEqual([]);
  });
  it('is reported, or the statement is refused, on the streaming engine', () => {
    // A name of another schema is always refused there, so the marker is one of `public`.
    expect(missed((q) => { const s = streamingScope(q); return { problem: s.problem, found: s.reads }; }, 'public.salaries')).toEqual([]);
    for (const sql of ['SELECT * FROM a AS having, salaries', 'SELECT * FROM a JOIN b ON having, salaries', 'SELECT * FROM a AS limit, salaries', 'SELECT * FROM a AS where, salaries']) {
      expect(streamingScope(sql).reads).toContain('salaries');
    }
    expect(streamingScope('SELECT * FROM a UNION ALL SELECT * FROM salaries').reads).toEqual(['a', 'salaries']);
  });
  it('and most of the plain combinations are followed', () => {
    // Breaks when the rule is met by refusing everything.
    for (const word of COMBINE) expect(databricksScope(`SELECT * FROM a ${word} SELECT * FROM ${MARKER}`)).toEqual(read('a', MARKER));
    expect(queries.length).toBeGreaterThan(20_000);
  });
});

/**
 * The same marker as the table that a statement changes. The word stands between
 * the statement and the marker, where an engine could read it as a keyword or as a
 * call that makes a name. In quotes the marker is text, so there only a problem is
 * right. What breaks a case: a target that is the word.
 */
describe('the table that a statement changes, after a word that can be a name', () => {
  const MARKER = 'hr.pay.salaries';
  const WORDS = ['identifier', 'IDENTIFIER', 'directory', 'local', 'table', 'view', 'only', 'into', 'overwrite', 'from', 'if', 'exists', 'not', 'or', 'replace', 'temporary', 'temp', 'global', 'live',
    'streaming', 'external', 'materialized', 'stream', 'with', 'schema', 'using', 'as', 'by', 'name', 'where', 'set', 'select', 'values', 'partition', 'lateral', 'delta', 'x', 'recursive', 'top', 'concurrently'];
  const PLACES: [string, string][] = [
    ['INSERT INTO', 'SELECT 1'], ['INSERT INTO TABLE', 'SELECT 1'], ['INSERT OVERWRITE', 'SELECT 1'], ['INSERT OVERWRITE TABLE', 'SELECT 1'], ['INSERT INTO', '(a) VALUES (1)'], ['DELETE FROM', ''], ['DELETE FROM', 'WHERE a = 1'],
    ['UPDATE', 'SET a = 1'], ['MERGE INTO', 'USING s ON a = b WHEN MATCHED THEN DELETE'], ['MERGE INTO', 't USING s ON a = b WHEN MATCHED THEN DELETE'], ['TRUNCATE TABLE', ''], ['DROP TABLE', ''], ['DROP TABLE IF EXISTS', ''], ['DROP VIEW', ''],
    ['CREATE TABLE', 'AS SELECT 1'], ['CREATE OR REPLACE TABLE', 'AS SELECT 1'], ['CREATE TABLE IF NOT EXISTS', '(a INT)'], ['CREATE VIEW', 'AS SELECT 1'], ['CREATE OR REPLACE VIEW', 'AS SELECT 1'],
    ['CREATE MATERIALIZED VIEW', 'AS SELECT 1'], ['DROP MATERIALIZED VIEW', ''], ['DROP MATERIALIZED VIEW IF EXISTS', ''], ['CREATE MATERIALIZED VIEW IF NOT EXISTS', 'AS SELECT 1'],
  ];
  const statements = PLACES.flatMap(([start, end]) => WORDS.flatMap((w) => [' ', '\n', ' -- , x\n'].flatMap((gap) => [
    [`${w} ${MARKER}`, false], [`${w}(${MARKER})`, false], [`${w} (${MARKER})`, false], [`${w}.${MARKER}`, false], [`${w}('${MARKER}')`, true], [`${w} ('${MARKER}')`, true], [`${w}(('${MARKER}'))`, true], [`${w}(:t)`, true],
    [`${w}("${MARKER}")`, true], [`${w} '${MARKER}'`, true], [`a.${w}('${MARKER}')`, true], [`${w}('hr').pay.salaries`, true],
  ].map(([name, text]) => ({ sql: `${start} ${name} ${end}`.trim().replaceAll(' ', gap), text })))));
  const missed = (scope: (sql: string) => { problem?: string; target?: string; reads: string[] }) => statements
    .filter(({ sql, text }) => { const s = scope(sql); return !s.problem && (text || !(s.target?.includes(MARKER) || s.reads.includes(MARKER))); }).map((s) => s.sql);
  it('is the target, or the statement is refused, on Databricks and on the streaming engine', () => {
    expect(statements.length).toBeGreaterThan(20_000);
    expect(missed(databricksScope)).toEqual([]);
    expect(missed((sql) => { const s = streamingScope(sql); return { ...s, target: s.name }; }).filter((sql) => !sql.includes('"'))).toEqual([]); // there "x" is a name, so v("x") names a column
    expect(streamingScope('CREATE MATERIALIZED VIEW v (a, b) AS SELECT 1, 2')).toMatchObject({ kind: 'create', name: 'v' });
  });
  it('and the message says why IDENTIFIER(..) is refused', () => {
    for (const start of ['INSERT OVERWRITE', 'DELETE FROM', 'DROP TABLE', 'DESCRIBE']) expect(databricksScope(`${start} IDENTIFIER('${MARKER}')`).problem, start).toContain('takes the name from a text');
  });
  it('and a plain target is followed', () => {
    // Breaks when the rule is met by refusing everything.
    for (const [start, end] of PLACES.filter(([s, e]) => !/MATERIALIZED/.test(s) && !e.startsWith('t '))) expect(databricksScope(`${start} ${MARKER} ${end}`), start).toMatchObject({ target: MARKER });
    for (const sql of [`DELETE FROM ${MARKER} AS t WHERE t.a = 1`, `UPDATE ${MARKER} t SET a = 1`, `UPDATE ${MARKER} AS set SET a = 1`, `MERGE INTO ${MARKER} AS t USING s ON t.a = s.a WHEN MATCHED THEN DELETE`]) expect(databricksScope(sql), sql).toMatchObject({ target: MARKER });
    expect(databricksScope('INSERT INTO `identifier` (a) SELECT 1')).toMatchObject({ kind: 'write', target: 'identifier' });
  });
  it('and T-SQL has queries only', () => {
    for (const { sql } of statements.slice(0, 2000)) expect(tsqlNamedTables(sql).problem, sql).toBeTruthy();
  });
});

describe('expressionProblem', () => {
  it.each(['region', 'sum(amount) / count(DISTINCT k)', "status = 'FROM a' AND extract(YEAR FROM d) > 2020", "CASE WHEN x IN (1, 2) THEN y END", 'source.amount * 2'])('none: %s', (expr) => {
    expect(expressionProblem(expr)).toBeUndefined();
  });
  it.each([
    '(SELECT max(k) FROM a)', 'k IN (SELECT 1)', 'k FROM a', 'k FROM a JOIN b', '(TABLE a)', '1) FROM a WHERE (1 = 1', 'my_function(k)', 's.f(k)', "read_files('/x')", '1; 2', 'k -- \\', '1 UNION SELECT 2',
  ])('a problem: %s', (expr) => {
    expect(expressionProblem(expr)).toBeTruthy();
  });
});

describe('tsqlNamedTables', () => {
  const FILE = "OPENROWSET(BULK 'https://lake.dfs.core.windows.net/a/b.parquet', FORMAT = 'PARQUET')";
  it.each<[string, string[]]>([
    [`SELECT TOP 5 * FROM ${FILE} WITH (a int, b varchar(10)) AS r ORDER BY a, b`, []],
    [`WITH x AS (SELECT * FROM ${FILE} AS r) SELECT * FROM X; SELECT * FROM x`, ['x']],
    [`SELECT * FROM ${FILE} AS r CROSS APPLY OPENJSON(r.j) AS j CROSS APPLY dbo.v`, ['dbo.v']],
    ['SELECT * FROM [INFORMATION_SCHEMA].[TABLES] t, [dbo].[Sales] s', ['information_schema.tables', 'dbo.sales']],
    ['SELECT * FROM (SELECT * FROM a) t JOIN b ON t.k = b.k', ['a', 'b']],
    // MINUS is not a word of T-SQL, so it is a name.
    ['SELECT * FROM INFORMATION_SCHEMA.TABLES AS minus, dbo.v', ['information_schema.tables', 'dbo.v']],
    ['SELECT a FROM t EXCEPT SELECT a FROM u ORDER BY 1, 2', ['t', 'u']],
  ])('%s', (sql, tables) => {
    expect(tsqlNamedTables(sql)).toEqual({ tables });
  });

  it.each(['SELECT 1 SELECT * FROM a', 'SELECT * FROM OPENQUERY(s, 1)', 'SELECT * FROM @t', 'SELECT * INTO b FROM a'])('a problem: %s', (sql) => {
    expect(tsqlNamedTables(sql).problem).toBeTruthy();
  });
});
