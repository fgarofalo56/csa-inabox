/**
 * W1.2 — what a converted statement depends on (`conditions`), and the shapes that
 * must go to review instead. Expected codes were written by hand from the two
 * dialects' rules. Each test names the change that would break it.
 */
import { describe, it, expect } from 'vitest';
import { transpileSql, type SqlConditionCode } from '@/lib/migrate/sql-transpile';
import { CONDITION_MESSAGES } from '@/lib/migrate/snowflake-subset';
import { assessInventory, assessObject, type SourceObject } from '@/lib/migrate/assessment';
import { translateArtifact, translateBatch } from '@/lib/migrate/translate';

const run = (sql: string) => transpileSql(sql, 'snowflake');
const codes = (sql: string) => (run(sql).conditions ?? []).map((c) => c.code).sort();
const blocked = (sql: string) => run(sql).statements.flatMap((s) => s.flags).filter((f) => !f.supported);
const reasons = (sql: string, construct: string) => blocked(sql).filter((f) => f.construct === construct).map((f) => f.reason);

describe('statements that depend on no column type carry no condition', () => {
  // Breaks if a condition is attached to every converted statement, or if the field
  // is an empty list instead of absent.
  it.each([
    'SELECT a, b FROM t',
    'SELECT * FROM t',
    'CREATE VIEW v AS SELECT id, name AS n FROM core.customers WHERE id > 10',
    'SELECT a FROM t WHERE b IS NULL AND c IN (1, 2)',
    'SELECT id FROM t UNION ALL SELECT id FROM u',
    'SELECT COUNT(*) AS n FROM t',
    'SELECT SUM(CAST(amt AS DECIMAL(18, 2))) AS s FROM t',
    "SELECT 'a = b GROUP BY c - d' AS note FROM t -- SUM(x) a - b",
  ])('%s', (sql) => {
    const r = run(sql);
    expect(r.loomSql).not.toBeNull();
    expect('conditions' in r).toBe(false);
    expect('conditions' in r.statements[0]).toBe(false);
  });
});

describe('the condition follows the shape of the statement', () => {
  // Each row breaks if the check at that construct is removed (code missing) or
  // widened onto a neighbouring construct (extra code).
  it.each<[string, SqlConditionCode[]]>([
    // Equality and grouping.
    ['SELECT country, SUM(amt) AS s FROM t GROUP BY country', ['integer-sum-overflow', 'text-equality']],
    ['SELECT country, COUNT(*) AS n FROM t GROUP BY country', ['text-equality']],
    ['SELECT DISTINCT a FROM t', ['text-equality']],
    ['SELECT DISTINCT * FROM t', ['text-equality']],
    ['SELECT a.x FROM a JOIN b ON a.id = b.id', ['text-equality']],
    ['SELECT a FROM t WHERE a <> b', ['text-equality']],
    ['SELECT a FROM t WHERE a IN (b, c)', ['text-equality']],
    ['SELECT a FROM t WHERE a IN (SELECT b FROM u)', ['text-equality']],
    ['SELECT a FROM t UNION SELECT a FROM u', ['text-equality']],
    ['SELECT * FROM t UNION SELECT * FROM u', ['text-equality']],
    ['SELECT COUNT(DISTINCT a) AS n FROM t', ['text-equality']],
    ['SELECT COUNT(*) OVER (PARTITION BY a) AS n FROM t', ['text-equality']],
    ['SELECT CASE a WHEN b THEN 1 ELSE 2 END AS c FROM t', ['text-equality']],
    ['SELECT NULLIF(a, b) AS c FROM t', ['text-equality']],
    ['SELECT q.a FROM (SELECT DISTINCT a FROM t) q', ['text-equality']],
    // Order.
    ['SELECT a FROM t WHERE a < b', ['text-order']],
    ['SELECT a FROM t WHERE a BETWEEN b AND c', ['text-order']],
    ['SELECT ROW_NUMBER() OVER (ORDER BY a) AS n FROM t', ['text-order']],
    ['SELECT MAX(a) AS m FROM t', ['boolean-min-max', 'text-order']],
    // Known numbers are neither text nor boolean.
    ['SELECT MAX(CAST(a AS DECIMAL(9, 2))) AS m FROM t', []],
    ['SELECT CAST(a AS DECIMAL(9, 2)) AS m, COUNT(*) AS n FROM t GROUP BY CAST(a AS DECIMAL(9, 2))', []],
    // Overflow.
    ['SELECT SUM(a) AS s FROM t', ['integer-sum-overflow']],
    ['SELECT SUM(CASE WHEN a > 1 THEN 1 ELSE 0 END) AS s FROM t', ['integer-sum-overflow']],
    ['SELECT SUM(CAST(a AS DECIMAL(18, 2))) AS s FROM t', []],
    // Text read as a date.
    ['SELECT CAST(a AS DATE) AS d FROM t', ['text-as-date']],
    ["SELECT CAST('2024-01-31' AS DATE) AS d FROM t", []],
    ['SELECT YEAR(a) AS y FROM t', ['text-as-date']],
    ["SELECT a FROM t WHERE a >= CAST('2024-01-01' AS DATE)", ['text-as-date']],
    // Arithmetic.
    ['SELECT price - discount AS net FROM t', ['date-arithmetic']],
    ['SELECT closed_on - opened_on AS days_open FROM t', ['date-arithmetic']],
    ['SELECT a + 1 AS b FROM t', ['date-arithmetic']],
    ['SELECT qty * price AS gross FROM t', ['date-arithmetic', 'multiplication-range']],
    ['SELECT a + b AS c FROM t', ['date-arithmetic', 'text-addition']],
    ['SELECT MAX(a - b) AS m FROM t', ['date-arithmetic']],
    ['SELECT YEAR(CAST(a AS DATE)) - 1 AS y FROM t', ['text-as-date']],
  ])('%s', (sql, expected) => {
    expect(blocked(sql)).toEqual([]);
    expect(codes(sql)).toEqual(expected);
  });

  // Breaks if the code is matched in text instead of parsed: comments and strings
  // would add codes, and a comment inside GROUP BY would lose one.
  it('reads the parsed statement, not its text', () => {
    expect(codes("SELECT a, 'GROUP BY x - y' AS n FROM t /* SUM(z) OVER (ORDER BY q) */")).toEqual([]);
    expect(codes('SELECT a FROM t GROUP /* x */ BY\n a')).toEqual(['text-equality']);
  });

  // Breaks if a repeated construct repeats its condition.
  it('lists each condition once per statement and once per input', () => {
    const r = run('SELECT a FROM t GROUP BY a, b; SELECT DISTINCT c FROM u; SELECT d FROM w');
    expect(r.statements.map((s) => s.conditions?.length)).toEqual([1, 1, undefined]);
    expect(r.conditions).toEqual([{ code: 'text-equality', message: CONDITION_MESSAGES['text-equality'] }]);
  });

  // Breaks if a rejected statement shows conditions: it has no output they could describe.
  it('puts none on a statement that needs review', () => {
    const r = run('SELECT a, SUM(b) AS s FROM t GROUP BY a; SELECT DISTINCT a FROM t LIMIT 1');
    expect(r.supported).toBe(false);
    expect(r.conditions).toBeUndefined();
    expect(r.statements[0].conditions?.length).toBe(2);
    expect(r.statements[1].conditions).toBeUndefined();
  });

  // Breaks if a message states a type as fact, loses its "if", or grows into a paragraph.
  it('words every message as a condition, in at most two sentences', () => {
    for (const [code, message] of Object.entries(CONDITION_MESSAGES)) {
      expect(message, code).toMatch(/^If /);
      expect(message.match(/\.( |$)/g)?.length, code).toBe(2);
    }
  });
});

describe('a NULL that a UNION has turned into an integer', () => {
  // Breaks if the check in query() is removed: every row would convert, and the last
  // branch would fail on Synapse when it holds text or a date.
  it.each([
    'SELECT id, NULL AS reason FROM a UNION ALL SELECT id, NULL FROM b UNION ALL SELECT id, reason FROM c',
    'SELECT NULL AS x FROM a UNION SELECT NULL FROM b UNION SELECT x FROM c',
    '(SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b) UNION ALL SELECT x FROM c',
    'SELECT x FROM c UNION ALL (SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b)',
    'SELECT q.x FROM (SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b UNION ALL SELECT x FROM c) q',
    'WITH q AS (SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b UNION ALL SELECT x FROM c) SELECT x FROM q',
    'WITH q AS (SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b) SELECT x FROM q UNION ALL SELECT x FROM c',
    'SELECT q.x FROM (SELECT NULL AS x FROM a) q UNION ALL SELECT x FROM c',
    'SELECT a.*, NULL AS x FROM a UNION ALL SELECT b.*, NULL FROM b UNION ALL SELECT c.* FROM c',
    'SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b UNION ALL SELECT * FROM c',
    "SELECT COALESCE((SELECT NULL AS n FROM u), 'x') AS c FROM t",
    'SELECT CASE WHEN a > 1 THEN NULL ELSE NULL END AS c FROM t',
    'SELECT COALESCE(NULL, NULL) AS c FROM t',
  ])('goes to review: %s', (sql) => {
    expect(run(sql).loomSql).toBeNull();
    expect(blocked(sql).map((f) => f.construct)).toEqual(['untyped NULL']);
  });

  // Breaks if the check widens onto a NULL that the next branch still gives a type.
  it.each([
    'SELECT id, NULL AS note FROM t UNION ALL SELECT id, note FROM u',
    'SELECT NULL AS x FROM a UNION ALL SELECT x FROM b UNION ALL SELECT NULL FROM c',
    'SELECT NULL AS x, y FROM a UNION ALL SELECT x, NULL FROM b UNION ALL SELECT x, y FROM c',
    'SELECT NULL AS x FROM a UNION ALL SELECT NULL FROM b',
  ])('still converts: %s', (sql) => {
    expect(blocked(sql)).toEqual([]);
    expect(run(sql).loomSql).toBe(sql);
  });
});

describe('recognisable date arithmetic goes to review', () => {
  // Breaks if the date check in arithmetic() is removed or its type is lost on the way.
  it.each([
    ['SELECT CAST(a AS DATE) - b AS d FROM t', 'date arithmetic'],
    ['SELECT MAX(CAST(a AS DATE)) - 1 AS d FROM t', 'date arithmetic'],
    ["SELECT a - CAST('2024-01-01' AS DATE) AS d FROM t", 'date arithmetic'],
    ["SELECT a - DATE '2024-01-01' AS d FROM t", 'typed literal'],
    ['SELECT CURRENT_DATE - a AS d FROM t', 'context function'],
    ['SELECT CURRENT_DATE() - a AS d FROM t', 'function CURRENT_DATE'],
    ['SELECT DATEADD(day, 1, a) - b AS d FROM t', 'function DATEADD'],
  ])('%s', (sql, construct) => {
    expect(run(sql).loomSql).toBeNull();
    expect(blocked(sql).map((f) => f.construct)).toContain(construct);
  });
});

describe('reasons are true for the statement they are on', () => {
  // Breaks if the reason goes back to talking about letter case only.
  it('explains a quoted date for both column types', () => {
    const [reason, ...rest] = reasons("SELECT a FROM t WHERE order_date >= '2024-01-01'", 'string comparison');
    expect(rest).toEqual([]);
    expect(reason).toMatch(/If the column holds text, .* If the column holds dates, .*CAST\('YYYY-MM-DD' AS DATE\)/);
  });

  // Breaks if UPPER(x) is again said to differ by case, or plain text stops being.
  it.each([
    ['SELECT UPPER(x) AS u FROM t GROUP BY UPPER(x)', 'trailing spaces'],
    ["SELECT a FROM t WHERE UPPER(x) = 'US'", 'trailing spaces'],
    ['SELECT TRIM(x) AS u FROM t GROUP BY TRIM(x)', 'letter case'],
    ["SELECT a FROM t WHERE x = 'us'", 'letter case and trailing spaces'],
    ["SELECT a FROM t WHERE UPPER(x) = 'us'", 'letter case and trailing spaces'],
  ])('%s → differs by %s', (sql, differs) => {
    expect(reasons(sql, 'string comparison')).toEqual([
      `Snowflake keeps text that differs only by ${differs} apart. Synapse serverless may treat it as equal, depending on the database or column collation.`]);
  });
});

describe('names and keys', () => {
  // Breaks if every CURRENT_* word is refused again.
  it('accepts a column whose name starts with CURRENT_', () => {
    const sql = 'SELECT current_balance, t.current_status AS current_state FROM t';
    expect(run(sql).loomSql).toBe(sql);
  });

  // Breaks if a real context function is taken for a column name.
  it.each(['CURRENT_DATE', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'CURRENT_ROLE', 'CURRENT_WAREHOUSE()', 'CURRENT_IP_ADDRESS()'])(
    'refuses %s', (fn) => {
      expect(run(`SELECT ${fn} AS c FROM t`).supported).toBe(false);
    });

  // Breaks if keys are compared as text: T-SQL rejects the same column twice.
  it.each(['t.a, a', 'a, t.a', 'a, A', '(a), a', 't.a DESC, b, t.a'])('finds the repeated key in ORDER BY %s', (keys) => {
    expect(blocked(`SELECT ROW_NUMBER() OVER (ORDER BY ${keys}) AS n FROM t`).map((f) => f.construct)).toEqual(['window key']);
  });

  // Breaks if the check ignores the qualifier of two different columns.
  it('keeps two tables’ columns of one name apart', () => {
    expect(blocked('SELECT ROW_NUMBER() OVER (ORDER BY t.a, u.a, t.b) AS n FROM t JOIN u ON t.id = u.id')).toEqual([]);
  });
});

describe('conditions reach the assessment and the translation', () => {
  const view = (name: string, body: string): SourceObject => ({ kind: 'sql-view', name, meta: { ddl: `CREATE VIEW ${name} AS ${body}` } });
  const equality = { code: 'text-equality', message: CONDITION_MESSAGES['text-equality'] };
  const sum = { code: 'integer-sum-overflow', message: CONDITION_MESSAGES['integer-sum-overflow'] };

  // Breaks if judge() drops the field, shares one list between objects, or repeats a code.
  it('assessment: per object, without duplicates', () => {
    const { objects, verdictTotals } = assessInventory({
      sourceType: 'snowflake',
      objects: [
        view('grouped', 'SELECT country, region, SUM(amt) AS s FROM t GROUP BY country, region'),
        view('plain', 'SELECT a, b FROM t'),
        view('uniq', 'SELECT DISTINCT a FROM t WHERE a = b'),
        view('limited', 'SELECT DISTINCT a FROM t LIMIT 1'),
      ],
    }, 'T');
    const policies = { code: 'attached-policies', message: CONDITION_MESSAGES['attached-policies'] };
    expect(objects.map((o) => o.conditions)).toEqual([[sum, equality, policies], [policies], [equality, policies], undefined]);
    expect('conditions' in objects[3]).toBe(false);
    // The verdict does not change.
    expect(verdictTotals).toEqual({ 'auto-convertible': 3, 'needs-review': 1, 'cannot-match': 0 });
  });

  // Breaks if a table that is not auto-convertible shows conditions of a conversion it does not get.
  it('assessment: only on auto-convertible objects', () => {
    const o = assessObject({ kind: 'relational-table', name: 'q', meta: { ddl: 'SELECT DISTINCT a FROM t' } }, 'snowflake');
    expect(o.verdict).toBe('needs-review');
    expect(o.conditions).toBeUndefined();
  });

  // Breaks if translateArtifact() drops the field or sets it on every artifact.
  it('translation: beside the generated SQL', () => {
    const { artifacts } = translateBatch([
      { kind: 'sql-view', name: 'a', sql: 'SELECT DISTINCT a FROM t' },
      { kind: 'sql-view', name: 'b', sql: 'SELECT a FROM t' },
    ]);
    expect(artifacts.map((a) => a.conditions)).toEqual([[equality], undefined]);
    expect(artifacts[0]).toMatchObject({ status: 'supported', verdict: 'auto-convertible', generated: 'SELECT DISTINCT a FROM t' });
    expect(translateArtifact({ kind: 'sql-view', name: 'c', dialect: 'tsql', sql: 'SELECT DISTINCT a FROM t' }).conditions).toBeUndefined();
  });
});

describe('policies attached outside the definition', () => {
  // Breaks if a view with no other condition can show as converted with nothing to
  // check: ALTER VIEW ... ADD ROW ACCESS POLICY need not appear in its text.
  it('every auto-convertible Snowflake view says they are not checked and must be recreated', () => {
    const o = assessObject({ kind: 'sql-view', name: 'v', meta: { ddl: 'CREATE VIEW v AS SELECT a FROM t' } }, 'snowflake');
    expect(o.verdict).toBe('auto-convertible');
    expect(o.conditions?.map((c) => c.code)).toEqual(['attached-policies']);
    expect(o.conditions?.[0].message).toMatch(/policy .*ALTER VIEW or ALTER TABLE.*not checked.*Recreate/);
  });
});
