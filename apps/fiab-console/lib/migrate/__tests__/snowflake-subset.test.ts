/**
 * W1.2 — the parser that alone permits a Snowflake conversion. Each test names
 * the input or change that would break it.
 */
import { describe, it, expect } from 'vitest';
import { transpileSql } from '@/lib/migrate/sql-transpile';
import { lexSnowflake } from '@/lib/migrate/snowflake-subset';
import { CONVERTS, HOSTILE, REVIEWER_EXAMPLES } from './snowflake-subset-cases';

const run = (sql: string) => transpileSql(sql, 'snowflake');
const blockers = (sql: string) =>
  run(sql).statements.flatMap((s) => s.flags).filter((f) => !f.supported).map((f) => f.construct);

describe('portable Snowflake SQL converts', () => {
  // Breaks if the lists shrink below what the work item asked for.
  it('has enough cases', () => {
    expect(CONVERTS.length).toBeGreaterThanOrEqual(25);
    expect(CONVERTS.filter(([, out]) => out).length).toBeGreaterThanOrEqual(10);
    expect(HOSTILE.length).toBeGreaterThanOrEqual(25);
  });

  // Breaks if a check widens onto ordinary SQL, or a rewrite changes any other
  // character (spacing, comments, literals).
  it.each(CONVERTS)('%s', (sql, expected) => {
    expect(blockers(sql)).toEqual([]);
    expect(run(sql).verdict).toBe('auto-convertible');
    expect(run(sql).loomSql).toBe(expected ?? sql);
  });
});

describe('statements that are wrong on T-SQL do not convert', () => {
  // Each row breaks if its check is removed: the statement would come back
  // converted, or the named construct would be missing from the report.
  it.each([...REVIEWER_EXAMPLES, ...HOSTILE])('%s → %s', (sql, construct) => {
    const r = run(sql);
    expect(r.verdict).toBe('needs-review');
    expect(r.loomSql).toBeNull();
    expect(blockers(sql)).toContain(construct);
  });

  // Breaks if the reason stops naming the token the parser stopped at.
  it('says where it stopped', () => {
    const [stmt] = run('SELECT a FROM t INTERSECT SELECT a FROM u').statements;
    expect(stmt.flags.map((f) => f.reason)).toContain(
      'This syntax is outside the subset Loom converts automatically, near `INTERSECT`.');
  });

  // Breaks if two views are joined into one script, which T-SQL rejects.
  it('does not put two views in one script', () => {
    const r = run('CREATE VIEW a AS SELECT x FROM t; CREATE VIEW b AS SELECT x FROM t;');
    expect(r.statements.map((s) => s.verdict)).toEqual(['needs-review', 'needs-review']);
    expect(r.loomSql).toBeNull();
    // ...while the same view alone converts, with or without its `;`.
    expect(run('CREATE VIEW a AS SELECT x FROM t;').loomSql).toBe('CREATE VIEW a AS SELECT x FROM t');
  });

  // Breaks if the `;` lands inside the comment.
  it('keeps statements apart after a trailing comment', () => {
    expect(run('SELECT a FROM t -- one\n; WITH c AS (SELECT a FROM t) SELECT a FROM c').loomSql)
      .toBe('SELECT a FROM t -- one\n;\n\nWITH c AS (SELECT a FROM t) SELECT a FROM c');
  });

  // Breaks if an inner END closes the block: the last SELECT would convert alone.
  it.each([
    'BEGIN\n BEGIN SELECT a FROM t; END;\n SELECT b FROM u;\nEND;',
    'BEGIN\n IF (x > 1) THEN SELECT a FROM t; END IF;\n SELECT b FROM u;\nEND;',
    'BEGIN\n LET c := CASE WHEN x > 1 THEN 1 END;\n SELECT b FROM u;\nEND;',
    'CREATE TASK ops.t WAREHOUSE = w AS BEGIN SELECT a FROM t; SELECT b FROM u; END;',
  ])('keeps a nested scripting block whole: %s', (sql) => {
    expect(run(sql).statements.map((s) => s.verdict)).toEqual(['needs-review']);
  });
});

describe('trivia between tokens', () => {
  // The verdict must not depend on where comments and line breaks stand. Breaks
  // if a rewrite or a check matches text instead of tokens: `NVL /* x */ (a, b)`
  // would come back unchanged, so its rewritten words would differ.
  const words = (sql: string) => lexSnowflake(sql).tokens.map((t) => t.text);

  it.each(CONVERTS)('same verdict and same tokens: %s', (sql) => {
    const { tokens } = lexSnowflake(sql);
    const plain = words(run(sql).loomSql!);
    expect(tokens.length).toBeGreaterThan(1);
    for (const filler of ['/* ; NVL( */', '\n', ' -- it\'s; "x\n']) {
      for (const t of tokens.slice(1)) {
        const changed = `${sql.slice(0, t.start)}${filler}${sql.slice(t.start)}`;
        const r = run(changed);
        expect(r.verdict, changed).toBe('auto-convertible');
        expect(words(r.loomSql!), changed).toEqual(plain);
        // The comment itself survives. (A line break may go with a dropped NULLS FIRST.)
        if (filler.trim()) expect(r.loomSql, changed).toContain(filler);
      }
    }
  });

  // The other direction: trivia must not make a rejected statement convert.
  it.each([...REVIEWER_EXAMPLES, ...HOSTILE])('still rejected: %s', (sql) => {
    for (const t of lexSnowflake(sql).tokens.slice(1)) {
      for (const filler of ['/* x */', '\n']) {
        const changed = `${sql.slice(0, t.start)}${filler}${sql.slice(t.start)}`;
        expect(run(changed).supported, changed).toBe(false);
      }
    }
  });
});

describe('time is linear in the length', () => {
  const fill = (unit: string, size = 100_000) => unit.repeat(Math.ceil(size / unit.length));

  // [name, input, converts]. Breaks if a pattern or loop rescans its input: the
  // 50,000-character name took 3.6 s before.
  it.each<[string, string, boolean]>([
    ['one long name', `SELECT ${fill('a')} FROM t`, false],
    ['one long quoted name', `SELECT "${fill('a')}" FROM t`, false],
    ['one long string', `SELECT '${fill('a')}' AS s FROM t`, true],
    ['one long comment', `SELECT a /* ${fill('x ')} */ FROM t`, true],
    ['a long condition', `SELECT a FROM t WHERE a = 1${fill(' OR b = 2')}`, true],
    ['a long IN list', `SELECT a FROM t WHERE a IN (1${fill(', 2')})`, true],
    ['a long UNION', `SELECT a FROM t${fill(' UNION ALL SELECT a FROM t')}`, true],
    ['a wide first branch', `SELECT 1${fill(', 1', 50_000)}${fill(' UNION ALL SELECT 1', 50_000)}`, false],
    ['many statements', fill('SELECT a FROM t;'), true],
    ['open parentheses', `SELECT ${fill('(')}`, false],
    ['nested calls', `SELECT ${fill('f(')}`, false],
    ['nested subqueries', fill('SELECT ('), false],
    ['repeated GROUP BY', `SELECT a FROM t LIMIT ${fill('GROUP BY a ')}`, false],
    ['repeated BETWEEN', `SELECT a FROM t LIMIT ${fill('BETWEEN a ')}`, false],
    ['repeated search clause', `ALTER TABLE t ${fill('ADD SEARCH OPTIMIZATION ')}`, false],
    ['repeated PROCEDURE', `CREATE ${fill('PROCEDURE AS ')}`, false],
    ['spaces', `SELECT a${fill(' ')}FROM t`, true],
    ['dashes', `SELECT a ${fill('- ')}`, false],
    ['open quote', `SELECT '${fill("''")}`, false],
  ])('%s', (_name, sql, converts) => {
    expect(sql.length).toBeGreaterThanOrEqual(100_000);
    const start = performance.now();
    const r = run(sql);
    const ms = performance.now() - start;
    expect(r.supported).toBe(converts);
    expect(ms).toBeLessThan(900);
  });
});
