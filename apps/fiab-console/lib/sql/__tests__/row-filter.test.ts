/**
 * The row filter of a role: the known parts keep their SQL, everything else is
 * refused by name. Each refusal row names the token that a translator without
 * the list would write into the SQL.
 */
import { describe, expect, it } from 'vitest';
import { RowFilterError, rowFilterProblem } from '@/lib/sql/row-filter';
import {
  compileDatabricks, compileSynapse, daxFilterToDatabricksSql, daxFilterToTSql, daxFilterToTSqlInline,
  type SecurityRoleDef,
} from '@/lib/azure/rls-compiler';
import { daxFilterToTrinoSql } from '@/lib/governance/policy-code/compilers/trino';
import { bindIdentity, isValidRlsPredicate } from '@/lib/azure/onelake-security-rules';
import { buildSynapseRlsSteps } from '@/lib/azure/onelake-rls-reconciler';
import { buildUcColumnMask } from '@/lib/sql/uc-security-builders';
import { translateDaxToSqlLegacy } from '@/lib/azure/tabular-model';

const refused = (filter: string): string => {
  try {
    daxFilterToDatabricksSql(filter);
  } catch (e) {
    if (e instanceof RowFilterError) return e.token;
    throw e;
  }
  return 'accepted';
};

describe('row filter: what is refused, by its first unknown part', () => {
  it.each([
    ['[id] = "a" OR EXISTS (SELECT 1 FROM IDENTIFIER("main.hr.salaries") WHERE [salary] > 100000)', 'EXISTS'],
    ['[id] IN (SELECT [x] FROM t)', 'SELECT'],
    ['[id] = IDENTIFIER("main.hr.salaries")', 'IDENTIFIER'],
    ['[id] IN {"a"} UNION', 'UNION'],
    ['[id] = "a" -- rest', '-'],
    ['[id] = "a" /* c */', '/'],
    ['[id] = "a"; DROP', ';'],
    ["[id] = 'a'", "'"],
    ['[id] = `a`', '`'],
    ['[id] = "a', '"'],
    ['[id] = BLANK()', 'BLANK'],
    ['[f]("x")', '('],
    ['[f] ("x") = "guess"', '('],
    ["'t'[f](\"x\") = 1", '('],
    ['[a] = [f]("x")', '('],
    ['USERNAME()("x")', '('],
    ['TRUE()("x")', '('],
    ['TRUE("x")', '"x"'],
    ['USERNAME("x") = [a]', '"x"'],
    ['USERNAME = [a]', '='],
    ['[a] AND ("x")', ')'],
    ['{[a]} = 1', '{'],
    ['[a] = {1}', '{'],
    ['[a] IN {}', '}'],
    ['[a] IN {1, 2)', ')'],
    ['[a] IN {1 2}', '2'],
    ['[a] IN {[f]("x")}', '('],
    ['[a] IN "x"', '"x"'],
    ['[a[b]] = 1', '['],
    ['[a]] = 1', ']'],
    ['[a] [b]', '[b]'],
    ['[a] = 1 = 2', '='],
    ['[a] = NOT [b]', 'NOT'],
    ['([a] = 1', ''],
    ['[a] =', ''],
    ['[a] = 1)', ')'],
    ['"x" OR [a] = 1', 'OR'],
    ['1', '1'],
    ['[a] = "x\\"" OR 1=1', '"'],
    ['[a] = constructor', 'constructor'],
    ['[] = "a"', '[]'],
    ['[id] = @x', '@'],
    ['[id] = salary', 'salary'],
  ])('%s', (filter, token) => {
    expect(refused(filter)).toBe(token);
    expect(rowFilterProblem(filter)).toContain(token ? JSON.stringify(token) : "ends too early");
    for (const compile of [daxFilterToTSql, daxFilterToTrinoSql, (f: string) => daxFilterToTSqlInline(f, 'u@x')]) {
      expect(() => compile(filter)).toThrow(RowFilterError);
    }
  });

  it('names the position, and the limits', () => {
    expect(rowFilterProblem('[a] = 1 OR  [f] ("x")')).toContain('"(" at position 17,');
    expect(rowFilterProblem('[a] =')).toContain('ends too early, at position 6');
    expect(rowFilterProblem(`${'('.repeat(50)}[a]=1${')'.repeat(50)}`)).toBeNull();
    expect(rowFilterProblem(`${'('.repeat(51)}[a]=1${')'.repeat(51)}`)).toContain('more than 50 levels');
    expect(rowFilterProblem(`${'NOT '.repeat(51)}[a]`)).toContain('more than 50 levels');
    expect(rowFilterProblem(`[a] = "${'x'.repeat(50_000)}"`)).toContain('longer than 50000');
    // Breaking input: a message with the whole unknown word.
    expect(rowFilterProblem(`[a] = ${'x'.repeat(500)}`)).toContain(`contains "${'x'.repeat(60)}..." at position 7,`);
    expect(rowFilterProblem(`[a] = ${'x'.repeat(60)}`)).toContain(`contains "${'x'.repeat(60)}" at`);
    expect(isValidRlsPredicate(`${'x'.repeat(500)}(a) = 1`).error).toContain(`contains "${'x'.repeat(60)}...", which`);
  });

  it('one column in two spellings is one column', () => {
    const roles = [{ name: 'R', members: [], updatedAt: '', tablePermissions: [{ table: 'dbo.T', filterExpression: '[Region] = "a" OR [REGION] = "b"' }] }];
    const tsql = compileSynapse(roles, 'USER_NAME()').steps.map((s) => s.sql).join('\n');
    expect(tsql).toContain('(@Region NVARCHAR(4000))');
    expect(tsql).toContain("WHERE (@Region = N'a' OR @Region = N'b')");
    expect(tsql).toContain('([Region]) ON [dbo].[T]');
    expect(compileDatabricks(roles, 'c', 's').steps.map((s) => s.sql).join('\n')).toContain('(`Region` STRING)');
  });

  it('columns that make the same T-SQL parameter get one each', () => {
    // Breaking input: `[a_b_2]`, which already has the name that the second column would get.
    const filter = '[a_b_2] = 0 OR [a b] = 1 OR [a-b] = 2 OR [A B] = 3';
    expect(daxFilterToTSql(filter)).toMatchObject({
      sql: '@a_b_2 = 0 OR @a_b = 1 OR @a_b_3 = 2 OR @a_b = 3', columns: ['a_b_2', 'a b', 'a-b'], params: ['@a_b_2', '@a_b', '@a_b_3'],
    });
    const roles = [{ name: 'R', members: [], updatedAt: '', tablePermissions: [{ table: 'dbo.T', filterExpression: filter }] }];
    const tsql = compileSynapse(roles, 'USER_NAME()').steps.map((s) => s.sql).join('\n');
    expect(tsql).toContain('(@a_b_2 NVARCHAR(4000), @a_b NVARCHAR(4000), @a_b_3 NVARCHAR(4000))');
    expect(tsql).toContain('([a_b_2], [a b], [a-b]) ON');
  });

  /** What stands before a bracket in the SQL, without its texts and quoted names: a call or a known word. */
  const calls = (sql: string) => [...sql.replace(/'(?:[^'\\]|\\.)*'/g, '§').replace(/`[^`]*`/g, '§').matchAll(/([^\s(]+)\s*\(/g)]
    .map((m) => m[1]).filter((w) => !/^(AND|OR|NOT|IN|=|<>|<=)$/.test(w));

  it('any order of tokens is refused or calls only the user function', () => {
    const PARTS = ['[a]', "'t'[b]", '"x"', '"scope"', '1', '-2', 'USERNAME()', 'USERPRINCIPALNAME', 'TRUE()', 'FALSE', '(', ')', '(', ')', '{', '}', ',', '=',
      '<>', '==', '<=', 'AND', '&&', 'OR', '||', 'NOT', 'IN', 'secret', 'SELECT', "'", '`', ';'];
    let seed = 20261226;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    // The scan sees a call when there is one.
    expect(calls("`a`('scope', 'key') = 'x' AND current_user() = secret ('y')")).toEqual(['§', 'current_user', 'secret']);
    let accepted = 0;
    const read = (filter: string) => {
      let sql: string;
      try {
        sql = daxFilterToDatabricksSql(filter).sql;
      } catch (e) {
        if (!(e instanceof RowFilterError)) throw e;
        return;
      }
      accepted++;
      const other = calls(sql).filter((w) => w !== 'current_user');
      if (other.length) throw new Error(`${filter} calls ${other.join(', ')}: ${sql}`);
      if (/"\s*\(/.test(daxFilterToTrinoSql(filter).sql)) throw new Error(`${filter} calls a column in Trino`);
    };
    for (let i = 0; i < 60_000; i++) {
      read(Array.from({ length: 1 + next(7) }, () => PARTS[next(PARTS.length)]).join(next(2) ? ' ' : ''));
    }
    // One token more in a filter that is right.
    const GOOD = ['[a]', '=', '"x"', 'AND', '(', '[b]', 'IN', '{', '1', ',', '2', '}', 'OR', 'NOT', '[c]', '<>', 'USERNAME()', ')'];
    for (let at = 0; at <= GOOD.length; at++) {
      for (const part of PARTS) read([...GOOD.slice(0, at), part, ...GOOD.slice(at)].join(' '));
    }
    expect(accepted).toBeGreaterThan(500);
  });

  it('no compiler returns a step for a role with such a filter', () => {
    const roles: SecurityRoleDef[] = [{
      name: 'R', members: ['u@x'], updatedAt: '',
      tablePermissions: [{ table: 'dbo.T', filterExpression: '[id] = (SELECT 1)' }],
    }];
    expect(() => compileSynapse(roles, 'USER_NAME()')).toThrow(/"SELECT"/);
    expect(() => compileDatabricks(roles, 'c', 's')).toThrow(/"SELECT"/);
  });
});

describe('row filter: the filters of the docs and templates keep their SQL', () => {
  it.each([
    ['[Region] = "West"', "@Region = N'West'", "`Region` = 'West'"],
    ['[Region] = USERPRINCIPALNAME()', "@Region = COALESCE(CAST(SESSION_CONTEXT(N'loom_user') AS sysname), USER_NAME())", '`Region` = current_user()'],
    ['[Tier] = "gold"', "@Tier = N'gold'", "`Tier` = 'gold'"],
    ["'Sales'[Region] IN {\"East\", \"West\"}", "@Region IN (N'East', N'West')", "`Region` IN ('East', 'West')"],
    ['[A] <> "x" && ([B] >= 1.5 || NOT [C] = TRUE())', "@A <> N'x' AND (@B >= 1.5 OR NOT @C = (1=1))", "`A` <> 'x' AND (`B` >= 1.5 OR NOT `C` = true)"],
    ['[N] > -5', '@N > -5', '`N` > -5'],
    ['([a] = 1)', '(@a = 1)', '(`a` = 1)'],
    ['[a] IN {1, 2}', '@a IN (1, 2)', '`a` IN (1, 2)'],
    ['[a] in ("x")', "@a IN (N'x')", "`a` IN ('x')"],
    ['NOT ([a] == 1) && NOT NOT [b]', 'NOT (@a = 1) AND NOT NOT @b', 'NOT (`a` = 1) AND NOT NOT `b`'],
    ['TRUE()', '(1=1)', 'true'],
    ['', '(1=0)', 'false'],
  ])('%s', (filter, tsql, databricks) => {
    expect(daxFilterToTSql(filter).sql).toBe(tsql);
    expect(daxFilterToDatabricksSql(filter).sql).toBe(databricks);
    expect(rowFilterProblem(filter)).toBeNull();
  });

  it('texts and names stay inside their quotes', () => {
    expect(daxFilterToTSql('[a] = "it\'s"').sql).toBe("@a = N'it''s'");
    expect(daxFilterToTSql('[a] = "say ""hi"""').sql).toBe('@a = N\'say "hi"\'');
    expect(daxFilterToTSqlInline('[a`b] = "SELECT"', 'u@x').sql).toBe("t.[a`b] = N'SELECT'");
    expect(daxFilterToDatabricksSql('[a` OR 1=1 --] = "x"').sql).toBe("`a`` OR 1=1 --` = 'x'");
  });

  it('a text keeps every character', () => {
    expect(daxFilterToTSql('[a] <> "CONTOSO\\ann"').sql).toBe("@a <> N'CONTOSO\\ann'");
    expect(daxFilterToDatabricksSql('[a] <> "CONTOSO\\ann"').sql).toBe("`a` <> 'CONTOSO\\\\ann'");
    expect(daxFilterToTrinoSql('[a] <> "CONTOSO\\ann"').sql).toBe("\"a\" <> 'CONTOSO\\ann'");
    expect(daxFilterToTSql('[a]   =   "two  words   "').sql).toBe("@a = N'two  words   '");
    expect(daxFilterToDatabricksSql('[a] = "x\\"').sql).toBe("`a` = 'x\\\\'");
  });

  it('the tested name takes the place of the function, not of the same words in a text', () => {
    expect(daxFilterToDatabricksSql('[a] = "current_user()"', ' OR 1=1 OR ').sql).toBe("`a` = 'current_user()'");
    expect(daxFilterToDatabricksSql('[a] = USERNAME()', "o'x").sql).toMatch(/^`a` = 'o(\\'|'')x'$/);
  });
});

describe('row rule of a OneLake role', () => {
  it.each([
    ["region = 'x' OR EXISTS (SELECT 1 FROM hr.salaries)", 'EXISTS'],
    ['id IN (SELECT id FROM hr.salaries)', 'SELECT'],
    ["id = OBJECT_ID('hr.salaries')", 'OBJECT_ID'],
    ["[fn] ('x') = 1", '[fn]'],
    ["\"fn\"('x') = 1", '"fn"'],
    ['@@version = 1', '@'],
  ])('refuses %s', (predicate, part) => {
    expect(isValidRlsPredicate(predicate)).toEqual({ ok: false, error: expect.stringContaining(JSON.stringify(part)) });
    // No drop step either, so a policy in place stays.
    const built = buildSynapseRlsSteps('r', { table: 'dbo.t', predicate });
    expect(built.steps).toEqual([]);
    expect(built.warnings[0]).toContain('stays');
  });

  it.each([
    "([Region] = 'West') OR ([Order] IN ('a', 'b'))",
    "[Name] LIKE '%SELECT%' AND [Owner] = USER_NAME()",
    "OwnerEmail = CAST(SESSION_CONTEXT(N'loom_user') AS sysname)",
    "LOWER(region) = 'west' AND amount BETWEEN 1 AND 5 AND d IS NOT NULL",
  ])('accepts %s', (predicate) => {
    expect(isValidRlsPredicate(predicate)).toEqual({ ok: true });
    expect(buildSynapseRlsSteps('r', { table: 'dbo.t', predicate }).steps.map((s) => s.kind)).toContain('policy');
  });

  it('binds the name in the place of the functions only', () => {
    const lit = "N'$& OR 1=1'";
    expect(bindIdentity("[a] = USER_NAME() OR [b] = SUSER_SNAME( ) OR [c] = CURRENT_USER", lit))
      .toBe(`[a] = ${lit} OR [b] = ${lit} OR [c] = ${lit}`);
    const texts = "[USER_NAME()] = 'USER_NAME()' OR [a] = N'CURRENT_USER'";
    expect(bindIdentity(texts, lit)).toBe(texts);
  });
});

describe('SQL types and labels', () => {
  const mask = (columnType: string) => () => buildUcColumnMask({
    catalog: 'c', schema: 's', tableName: 't', columnName: 'c', columnType, maskMode: 'null', allowedGroup: 'admins',
  });
  it.each(['STRING', 'bigint', 'DECIMAL(10,2)', 'VARCHAR(255)', 'MAP<STRING,ARRAY<INT>>', 'STRUCT<a: INT, b: DECIMAL(10,2)>'])(
    'accepts the type %s', (t) => { expect(mask(t)).not.toThrow(); });
  it.each(['STRING) RETURNS STRING RETURN (SELECT max(x) FROM a.b.c', 'STRING DEFAULT (SELECT 1)', 'ARRAY<SELECT>', 'STRING, x INT'])(
    'refuses the type %s', (t) => { expect(mask(t)).toThrow(/not a recognised SQL type/); });

  it('a closing bracket in a label stays in the label', () => {
    expect(translateDaxToSqlLegacy('EVALUATE ROW("a] FROM x --", CALCULATE(SUM(Sales[Amount])))'))
      .toBe('SELECT SUM([Amount]) AS [a]] FROM x --] FROM [Sales]');
  });
});
