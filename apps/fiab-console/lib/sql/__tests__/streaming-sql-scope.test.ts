/**
 * Which streaming objects a statement names. A wrong answer here is a wrong
 * access check, so each form is either followed or reported as a problem.
 *
 * What breaks a `reads` row: a form in which a table name is not seen.
 * What breaks a `problem` row: following a form that the engine reads otherwise.
 */
import { describe, expect, it } from 'vitest';
import { streamingScope } from '../streaming-sql-scope';

const V = 'CREATE MATERIALIZED VIEW v AS ';

describe('streamingScope', () => {
  it.each([
    ['SELECT 1', []],
    ['SELECT * FROM a', ['a']],
    ['-- first\n-- second\nSELECT * FROM a;', ['a']],
    ['SELECT * FROM a, b x, "C d" AS y', ['a', 'b', 'C d']],
    ['SELECT * FROM A JOIN public.b ON a.k = b.k LEFT JOIN "public"."C" USING (k)', ['a', 'b', 'C']],
    ['SELECT * FROM (a CROSS JOIN b), c', ['a', 'b', 'c']],
    ['SELECT * FROM (SELECT * FROM a UNION ALL SELECT * FROM b) t', ['a', 'b']],
    ['SELECT (SELECT max(x) FROM a), y FROM b WHERE k IN (SELECT k FROM c) ORDER BY 1, 2', ['a', 'b', 'c']],
    ['SELECT * FROM a WHERE EXISTS (TABLE b)', ['a', 'b']],
    ['SELECT * FROM a UNION SELECT * FROM b', ['a', 'b']],
    // A WITH query hides an object only where it is in scope, and not one with a schema.
    ['WITH x AS (SELECT * FROM a) SELECT * FROM x', ['a']],
    ['WITH x AS (SELECT * FROM x) SELECT * FROM x', ['x']],
    ['WITH x AS (SELECT 1) SELECT * FROM public.x', ['x']],
    ['SELECT * FROM (WITH x AS (SELECT 1) SELECT * FROM x) t, x', ['x']],
    // Windows and set functions.
    ["SELECT window_start, count(*) FROM TUMBLE(orders, ts, INTERVAL '1 MINUTE') GROUP BY window_start", ['orders']],
    ['SELECT * FROM generate_series(1, 5) AS g, a', ['a']],
    // Listed functions, with and without a table argument, and types with a length.
    ["SELECT date_trunc('day', ts), coalesce(sum(x) FILTER (WHERE x > 0), 0) OVER (PARTITION BY k), CAST(n AS varchar(5)), n::numeric(4, 2) FROM a", ['a']],
    ['SELECT * FROM generate_series(1, greatest(2, 3)) AS g(n)', []],
    ["SELECT 'pg_class', rw_total FROM a", ['a']],
    // FROM inside these is not a table.
    ["SELECT EXTRACT(YEAR FROM ts), TRIM(BOTH ' ' FROM n), substring(n FROM 2) FROM a", ['a']],
    ['SELECT a.table, t.from FROM a', ['a']],
    ["SELECT 'FROM b', \"FROM c\" FROM a", ['a']],
    // Read as a table when it is not clear: more is checked, not less.
    ['SELECT a IS DISTINCT FROM b FROM t', ['b', 't']],
    ['SHOW TABLES', []],
    ['SHOW CREATE MATERIALIZED VIEW a', ['a']],
    ['DESCRIBE a', ['a']],
    ['EXPLAIN SELECT * FROM a', ['a']],
    [`EXPLAIN (VERBOSE) ${V}SELECT * FROM a`, ['a']],
  ])('reads: %s', (sql, reads) => {
    expect(streamingScope(sql)).toEqual({ kind: 'read', reads });
  });

  it('one materialized view', () => {
    expect(streamingScope(`${V}SELECT * FROM a`)).toEqual({ kind: 'create', name: 'v', reads: ['a'] });
    expect(streamingScope('CREATE MATERIALIZED VIEW public."V" (x, y) WITH (k = 1) AS SELECT * FROM a')).toEqual({ kind: 'create', name: 'V', reads: ['a'] });
    expect(streamingScope('DROP MATERIALIZED VIEW IF EXISTS v;')).toEqual({ kind: 'drop', name: 'v', reads: [] });
    expect(streamingScope('-- old\nDROP MATERIALIZED VIEW v')).toEqual({ kind: 'drop', name: 'v', reads: [] });
  });

  it.each([
    'SELECT 1; SELECT * FROM a',
    `${V}SELECT 1; DROP MATERIALIZED VIEW b`,
    'SELECT * /* x */ FROM a',
    // Text and names with their own escapes.
    "SELECT E'\\'' , '", "SELECT E'\\' FROM b --'", 'SELECT * FROM U&"\\0061"', "SELECT 'a\\' FROM b", 'SELECT * FROM " a"',
    'SELECT $$ FROM a $$', 'SELECT * FROM "a', "SELECT 'a",
    // White space the engine may read otherwise, and a number that runs into a word.
    'SELECT * FROM\u00a0a', 'SELECT 1.from b', 'SELECT 1from b',
    'SELECT * FROM rw_catalog.rw_sources', 'SELECT * FROM dev.public.a', "SELECT pg_read_file('x')",
    // The engine finds these names in its own catalogs, whatever the case or the quotes.
    'SELECT * FROM pg_class', 'SELECT * FROM RW_SOURCES', 'SELECT * FROM "Pg_User"', 'SELECT * FROM public.rw_sinks', 'SELECT * FROM a, rw_users', 'DESCRIBE pg_class',
    'SELECT * FROM HOP(rw_sources, ts, 1, 2)', 'CREATE MATERIALIZED VIEW rw_v AS SELECT 1', 'DROP MATERIALIZED VIEW pg_v',
    // Functions that are not on the list, in every place of a call.
    "SELECT postgres_query('h', 1)", "SELECT a, MYSQL_QUERY('h') FROM a", "SELECT * FROM a WHERE k = file_scan('x')", "SELECT max(postgres_query('h'))", "SELECT (postgres_query('h')).x",
    "SELECT \"file_scan\"('x')", "SELECT public.file_scan('x')", 'SELECT "sum"(x) FROM a', 'SELECT public.sum(x) FROM a', "SELECT * FROM generate_series(1, mysql_query('h'))", "SELECT * FROM TUMBLE(a, ts, file_scan('x'))",
    "VALUES (file_scan('x'))", "SELECT * FROM a JOIN b ON file_scan('x')", `${V}SELECT file_scan('x')`, "WITH x AS (SELECT file_scan('x')) SELECT 1",
    'SELECT * FROM TUMBLE((SELECT * FROM a), ts, 1)', 'SELECT * FROM my_function(1)', 'SELECT * FROM generate_series(1, (SELECT max(x) FROM a))',
    'SELECT * INTO b FROM a', 'SELECT * FROM', 'SELECT * FROM (a', 'SELECT 1)',
    'CREATE MATERIALIZED VIEW IF NOT EXISTS v AS SELECT 1',
    'DROP MATERIALIZED VIEW v CASCADE', 'DROP MATERIALIZED VIEW v, w', 'DROP SOURCE s', 'CREATE SINK s FROM v', 'ALTER MATERIALIZED VIEW v RENAME TO w',
    'EXPLAIN DROP MATERIALIZED VIEW v', 'EXPLAIN DELETE FROM a', 'WITH x AS (DELETE FROM a) SELECT 1', 'GRANT ALL ON a TO b', '',
  ])('a problem: %s', (sql) => {
    const scope = streamingScope(sql);
    expect({ kind: scope.kind, reads: scope.reads }).toEqual({ kind: 'other', reads: [] });
    expect(scope.problem).toBeTruthy();
  });

  it('says why IF NOT EXISTS is not followed', () => {
    expect(streamingScope('CREATE MATERIALIZED VIEW IF NOT EXISTS v AS SELECT 1').problem).toMatch(/IF NOT EXISTS/);
  });
});
