/**
 * W1.2 — three-way verdicts over the synthetic corpus, the section 6 citations,
 * and the assessment report. Each test names the input that would break it.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { transpileSql, CANNOT_MATCH_ROWS, type MigrationVerdict } from '@/lib/migrate/sql-transpile';
import { assessInventory, type SourceObject } from '@/lib/migrate/assessment';
import { translateArtifact, translateBatch } from '@/lib/migrate/translate';
import { escapeSqlLiteral } from '@/lib/sql/quoting';
import { SNOWFLAKE_CORPUS } from './snowflake-ddl-corpus';

const run = (sql: string) => transpileSql(sql, 'snowflake');
const blockers = (sql: string) =>
  run(sql).statements.flatMap((s) => s.flags).filter((f) => !f.supported).map((f) => f.construct);

describe('synthetic Snowflake corpus', () => {
  it('is big enough and covers every object category', () => {
    // Breaks if entries are deleted below 40 or a category loses its last entry.
    expect(SNOWFLAKE_CORPUS.length).toBeGreaterThanOrEqual(40);
    expect(new Set(SNOWFLAKE_CORPUS.map((e) => e.id)).size).toBe(SNOWFLAKE_CORPUS.length);
    expect(new Set(SNOWFLAKE_CORPUS.map((e) => e.category))).toEqual(new Set(
      ['table', 'view', 'procedure', 'udf', 'task', 'stream', 'stage', 'pipe', 'policy', 'tag', 'warehouse', 'grant']));
    // Breaks if the views expected to convert are re-labelled ("flag everything").
    expect(SNOWFLAKE_CORPUS.filter((e) => e.verdict === 'auto-convertible').length).toBeGreaterThanOrEqual(9);
  });

  // Breaks if an entry's verdict, cited rows or reported constructs change, or if
  // one entry splits into several statements (a `;` inside a body).
  it.each(SNOWFLAKE_CORPUS)('$id → $verdict', (e) => {
    const r = run(e.sql);
    expect(r.statements).toHaveLength(1);
    const flags = r.statements[0].flags;
    const blocked = flags.filter((f) => !f.supported).map((f) => f.construct);
    expect(r.verdict, `blocked by: ${blocked.join(', ')}`).toBe(e.verdict);
    expect(flags.flatMap((f) => (f.cannotMatch ? [f.cannotMatch.row] : []))).toEqual(e.rows ?? []);
    expect(flags.map((f) => f.construct)).toEqual(expect.arrayContaining(e.has ?? []));
    // Output exists exactly for auto-convertible: breaks on a converted-but-flagged statement.
    expect(r.loomSql === null).toBe(e.verdict !== 'auto-convertible');
  });
});

describe('named unsupported constructs', () => {
  const named: Array<[string, string, string]> = [
    ['LATERAL FLATTEN', 'LATERAL FLATTEN', 'SELECT v FROM t, LATERAL FLATTEN(input => t.a)'],
    [':: cast', ':: cast', 'SELECT a::int AS a FROM t'],
    ['PIVOT', 'PIVOT/UNPIVOT', "SELECT * FROM t PIVOT (SUM(a) FOR m IN ('x'))"],
    ['GENERATOR', 'GENERATOR', 'SELECT 1 AS one FROM TABLE(GENERATOR(ROWCOUNT => 5))'],
    ['SECURE VIEW', 'SECURE VIEW', 'CREATE SECURE VIEW v AS SELECT a FROM t'],
  ];
  // Breaks if that construct's rule is deleted (the named flag disappears).
  it.each(named)('%s is never converted', (_n, construct, sql) => {
    const r = run(sql);
    expect(r.supported).toBe(false);
    expect(r.loomSql).toBeNull();
    expect(blockers(sql)).toContain(construct);
  });

  // Breaks if masking of strings, comments or quoted identifiers is removed.
  it.each(named)('%s inside a literal or comment is not flagged', (_n, _c, sql) => {
    const text = escapeSqlLiteral(sql);
    for (const wrapped of [
      `SELECT '${text}' AS note FROM t`,
      `SELECT a FROM t -- ${sql}`,
      `SELECT a /* ${sql} */ FROM t`,
      `SELECT "${sql}; x" FROM t`,
    ]) {
      expect(run(wrapped).statements).toHaveLength(1);
      expect(blockers(wrapped)).toEqual([]);
      expect(run(wrapped).supported).toBe(true);
    }
  });
});

describe('constructs that would not run, or would mean something else', () => {
  // Each row breaks if its rule is removed: the statement would come back converted.
  it.each([
    ['SELECT a FROM t LIMIT 10', 'LIMIT/OFFSET'],
    ["SELECT a FROM t WHERE n ILIKE 'x%'", 'pattern match'],
    ['SELECT a || b AS c FROM t', '|| concatenation'],
    ['SELECT a FROM t JOIN u USING (id)', 'JOIN … USING'],
    ['SELECT a FROM t WHERE flag = TRUE', 'boolean literal'],
    ['SELECT a FROM t WHERE is_active', 'boolean predicate'],
    ['SELECT a > 1 AS big FROM t', 'boolean column'],
    ['SELECT a IS NULL AS f FROM t', 'boolean column'],
    ['SELECT a IN (1, 2) AS f FROM t', 'boolean column'],
    ['SELECT NOT flag AS f FROM t', 'boolean column'],
    ['SELECT a FROM t WHERE a > 1 AND flag', 'boolean predicate'],
    ['SELECT a FROM t WHERE (a, b) IN (SELECT a, b FROM u)', 'row value comparison'],
    ["SELECT DATE '2024-01-01' AS d", 'typed literal'],
    ['SELECT a FROM t WHERE a IS DISTINCT FROM b', 'IS DISTINCT FROM'],
    ['SELECT a + 1 AS "b" FROM t WHERE "b" > 1', 'alias reuse'],
    ['SELECT a, COUNT(*) AS n FROM t GROUP BY ALL', 'GROUP BY ALL'],
    ['SELECT a, COUNT(*) AS n FROM t GROUP BY 1', 'GROUP BY position'],
    ['SELECT * RENAME (a AS b) FROM t', 'SELECT * EXCLUDE/REPLACE/RENAME'],
    ['SELECT src:name AS n FROM t', 'variant path'],
    ['SELECT DATEADD(day, 1, d) AS d2 FROM t', 'function DATEADD'],
    ['SELECT DATEDIFF(week, a, b) AS w FROM t', 'function DATEDIFF'],
    ['SELECT DECODE(a, 1, 2) AS x FROM t', 'function DECODE'],
    ['SELECT ZEROIFNULL(a) AS x FROM t', 'function ZEROIFNULL'],
    ['SELECT LENGTH(a) AS x FROM t', 'function LENGTH'],
    ['SELECT AVG(qty) AS x FROM t', 'function AVG'],
    ['SELECT CONCAT(a, b) AS x FROM t', 'function CONCAT'],
    ['SELECT util.vat(a) AS x FROM t', 'function VAT'],
    ['SELECT a FROM t BEFORE(STATEMENT => 1)', 'time travel'],
    ['SELECT * FROM t MATCH_RECOGNIZE (PATTERN (a))', 'MATCH_RECOGNIZE'],
    ['SELECT * FROM t ASOF JOIN u MATCH_CONDITION (t.a >= u.a)', 'ASOF JOIN'],
    ['SELECT $$a;b$$ AS x FROM t', 'dollar quoting'],
    ["SELECT 'it\\'s; fine' AS x FROM t", 'backslash escape'],
    ['SELECT a FROM t // note', '// comment'],
    ['SELECT a / b AS r FROM t', 'division'],
    ["SELECT a FROM t WHERE status = 'open'", 'string comparison'],
    ['SELECT CAST(a AS VARCHAR) AS s FROM t', 'CAST target type'],
    ['SELECT IFF(flag, 1, 0) AS x FROM t', 'IFF on a boolean value'],
    ['SELECT UPPER(a) AS u FROM t WHERE u IS NULL', 'alias reuse'],
    ['SELECT CURRENT_DATE AS d', 'context function'],
    ["SELECT 'open", 'unterminated literal'],
  ])('%s → %s', (sql, construct) => {
    const r = run(sql);
    expect(r.statements).toHaveLength(1);
    expect(blockers(sql)).toContain(construct);
    expect(r.loomSql).toBeNull();
  });

  // Each breaks if a hazard rule widens onto ordinary SQL ("flag everything").
  it.each([
    'SELECT a FROM t WHERE x BETWEEN 1 AND y',
    'SELECT a FROM t WHERE x IS NOT NULL AND y > 1',
    'SELECT a AS "Total" FROM t WHERE "Id" > 1',
    'SELECT COUNT(DISTINCT a) AS n FROM t',
  ])('still converts %s', (sql) => {
    expect(blockers(sql)).toEqual([]);
  });

  // Breaks if a scripting block is split on its inner `;` (its SELECT would convert alone).
  it('keeps a Snowflake Scripting block whole', () => {
    const r = run('BEGIN\n  SELECT a FROM t;\n  SELECT b FROM u;\nEND;\nSELECT c FROM v');
    expect(r.statements.map((s) => s.verdict)).toEqual(['needs-review', 'auto-convertible']);
  });

  // Breaks if a trailing comment counts as a statement (supported would be false).
  it('ignores a comment-only trailing piece', () => {
    expect(run('SELECT a FROM t; -- done').supported).toBe(true);
    // ...and a comment alone is never a conversion.
    expect(run('-- nothing here').verdict).toBe('needs-review');
  });

  // Breaks if `""` or `]` inside a quoted identifier is requoted wrongly.
  it('requotes escaped quotes and brackets in identifiers', () => {
    expect(run('SELECT "a""b", "c]d" FROM t').loomSql).toBe('SELECT [a"b], [c]]d] FROM t');
  });
});

describe('section 6 citations', () => {
  const doc = readFileSync(
    resolve(__dirname, '../../../../../PRPs/backlog/snowflake-parity/REFERENCE-2026-08-25-full-draft.md'), 'utf8');
  const section = doc.slice(doc.indexOf('\n## 6.'), doc.indexOf('\n## 7.'));
  const titles = new Map<number, string>();
  for (const m of section.matchAll(/^\| (\d+) \| (.*?) \| /gm)) titles.set(Number(m[1]), m[2].replace(/[*`]/g, '').trim());

  // Breaks if a row number is outside 1-25 or a title drifts from the document.
  it('every cited row exists and carries the document title', () => {
    expect(titles.size).toBe(25);
    for (const [key, ref] of Object.entries(CANNOT_MATCH_ROWS)) {
      expect(ref.row).toBe(Number(key));
      expect(ref.row).toBeGreaterThanOrEqual(1);
      expect(ref.row).toBeLessThanOrEqual(25);
      expect(ref.title).toBe(titles.get(ref.row));
      expect(ref.closestEquivalent.length).toBeGreaterThan(10);
      expect(ref.difference.length).toBeGreaterThan(10);
    }
  });

  // Breaks if a detectable row has no corpus statement exercising it.
  it('every detectable row is exercised by the corpus', () => {
    expect([...new Set(SNOWFLAKE_CORPUS.flatMap((e) => e.rows ?? []))].sort((a, b) => a - b))
      .toEqual(Object.keys(CANNOT_MATCH_ROWS).map(Number));
  });
});

describe('assessment report over inventory + definitions', () => {
  const objects: SourceObject[] = [
    { kind: 'sql-view', name: 'ok', meta: { ddl: 'CREATE VIEW ok AS SELECT id FROM t' } },
    { kind: 'sql-view', name: 'flat', meta: { ddl: 'CREATE VIEW flat AS SELECT a::int AS a FROM t' } },
    { kind: 'stored-routine', name: 'memo', meta: { ddl: "CREATE FUNCTION memo() RETURNS INT MEMOIZABLE AS '1'" } },
    { kind: 'relational-table', name: 'q', meta: { ddl: 'SELECT id FROM t' } },
    { kind: 'sql-view', name: 'blind' },
    { kind: 'semantic-model', name: 'model', meta: { ddl: '   ' } },
  ];
  const report = assessInventory({ sourceType: 'snowflake', objects }, 'T');
  const by = (n: string) => report.objects.find((o) => o.name === n)!;

  // Breaks if a verdict is derived from kind / effort instead of the definition.
  it('gives a per-object verdict and totals per verdict', () => {
    expect(report.objects.map((o) => o.verdict)).toEqual<MigrationVerdict[]>(
      ['auto-convertible', 'needs-review', 'cannot-match', 'needs-review', 'needs-review', 'needs-review']);
    expect(report.verdictTotals).toEqual({ 'auto-convertible': 1, 'needs-review': 4, 'cannot-match': 1 });
    expect(by('flat').constructs.map((c) => c.construct)).toContain(':: cast');
    expect(by('memo').cannotMatch.map((c) => c.row)).toEqual([10]);
  });

  // Breaks if a missing or blank definition is treated as read or convertible
  // (`model` is a 1:1 kind, so an effort-based verdict would pass it).
  it('reports "definition not read" and never converts on that basis', () => {
    for (const n of ['blind', 'model']) {
      expect(by(n)).toMatchObject({ definitionRead: false, verdict: 'needs-review', verdictReasons: ['definition not read'] });
    }
    expect(by('model').effort).toBe('1:1');
  });

  // Breaks if a non-view is marked convertible because its text happens to parse.
  it('does not call a table auto-convertible', () => {
    expect(by('q')).toMatchObject({ definitionRead: true, verdict: 'needs-review' });
  });

  // Breaks if non-Snowflake text is run through the Snowflake tables.
  it('does not judge another source’s definition', () => {
    const r = assessInventory({ sourceType: 'databricks-uc', objects: [objects[0]] }, 'T');
    expect(r.objects[0]).toMatchObject({ definitionRead: false, verdict: 'needs-review' });
  });
});

describe('translate artifacts carry the verdict', () => {
  // Breaks if a routine with a convertible body is marked auto-convertible, or
  // cannot-match collapses into needs-review.
  it('sets verdict, cited rows and verdict totals', () => {
    expect(translateArtifact({ kind: 'stored-routine', name: 'r', sql: 'SELECT a FROM t' }).verdict).toBe('needs-review');
    const res = translateBatch([
      { kind: 'sql-view', name: 'a', sql: 'SELECT a FROM t' },
      { kind: 'sql-view', name: 'b', sql: 'USE SECONDARY ROLES ALL' },
      { kind: 'sql-view', name: 'c', sql: 'SELECT a FROM t LIMIT 1' },
    ]);
    expect(res.verdictTotals).toEqual({ 'auto-convertible': 1, 'needs-review': 1, 'cannot-match': 1 });
    expect(res.artifacts[1].cannotMatch.map((c) => c.row)).toEqual([19]);
    expect(res.artifacts[1].reason).toContain('row(s) 19');
    // The older two-way totals keep their meaning.
    expect(res.totals).toEqual({ total: 3, supported: 1, needsReview: 2 });
  });
});
