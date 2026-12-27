/**
 * The named tables and views that a T-SQL query reads: every table it names
 * that is not a query of its own WITH. Files read with OPENROWSET are not named
 * tables. A query this cannot follow has a `problem`.
 */
import { lexTsql, type TsqlToken } from './tsql-lexer';
import { fail, isName, isOp, readQuery, ScopeProblem, type ReadDialect, type Token } from './streaming-sql-scope';

const TSQL: ReadDialect = {
  objectName(tokens, i) {
    const parts: string[] = [];
    let at = i;
    for (;;) {
      if (!isName(tokens[at])) return fail('a table name is missing');
      parts.push(tokens[at].v);
      at += 1;
      if (!isOp(tokens[at], '.')) return { name: parts.join('.'), next: at };
      at += 1;
    }
  },
  tableFunctions: new Set(['openrowset', 'openjson', 'string_split', 'generate_series']),
  // The query classifier decides which functions may be called.
  checkCall: () => {},
  windowFunctions: new Set(),
  postgres: false,
  lateralView: false,
  combine: ['union', 'intersect', 'except'],
};

const KINDS = { word: 'word', 'quoted-ident': 'quoted', string: 'string', number: 'number', punct: 'op' } as const;

function toToken(t: TsqlToken): Token {
  if (t.kind === 'variable') return fail(`it has the variable ${t.text}`);
  const t2 = KINDS[t.kind];
  return { t: t2, v: t2 === 'word' || t2 === 'quoted' ? t.value.toLowerCase() : t.value };
}

export function tsqlNamedTables(sql: string): { tables: string[]; problem?: string } {
  const lexed = lexTsql(sql);
  if (!lexed.ok) return { tables: [], problem: lexed.reason };
  const reads = new Set<string>();
  try {
    let statement: Token[] = [];
    const end = () => { if (statement.length) readQuery(statement, new Set(), reads, TSQL); statement = []; };
    for (const t of lexed.tokens.map(toToken)) {
      if (isOp(t, ';')) end();
      else statement.push(t);
    }
    end();
  } catch (e) {
    if (e instanceof ScopeProblem) return { tables: [...reads], problem: e.message };
    throw e;
  }
  return { tables: [...reads] };
}
