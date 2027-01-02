/**
 * M3 — SQL transpile module (Snowflake / T-SQL → Loom SQL), HONEST + best-effort.
 *
 * "Loom SQL" is the bracket-quoted Synapse-serverless T-SQL dialect the Loom
 * warehouse / lakehouse SQL endpoints speak (the same dialect wells-to-sql.ts
 * and the A2 DAX fold engine emit). This module transpiles the source-view /
 * stored-routine SQL rows M1's ReadinessReport flags as translatable source.
 *
 * DIE-HARD HONESTY (mirrors A1's unsupportedDaxError): a construct this module
 * cannot translate with confidence is FLAGGED `needs-review` with the EXACT
 * reason and the source is preserved VERBATIM — a `needs-review` statement's
 * `loomSql` is `null`; it NEVER emits a fabricated / guessed translation. Only a
 * statement whose every construct is a confident, purely-mechanical rewrite
 * (identifier requoting + a same-meaning function rename + a view-header rename)
 * yields a translated `loomSql`.
 *
 * SNOWFLAKE: a statement is `auto-convertible` ONLY when the parser in
 * `snowflake-subset.ts` reads every token of it and raises no issue. That file
 * documents the grammar and what text cannot show (column types). The regex
 * tables below never permit a conversion. They run on statements the parser has
 * already rejected, to name what a reviewer will meet. A converted statement whose
 * result may depend on a column type carries {@link SqlCondition} entries.
 *
 * Every statement also carries a {@link MigrationVerdict}. `cannot-match` is used
 * only where a numbered row of section 6 of
 * `PRPs/backlog/snowflake-parity/REFERENCE-2026-08-25-full-draft.md` covers it.
 *
 * PURE + dependency-light: string/regex only. Identifier quoting goes through
 * the shared bracket-quoter (@/lib/sql/quoting) per the sql-quoting rule.
 * No Azure / Cosmos / React imports, so it unit-tests in isolation and runs in
 * the client editor's live diff and the server route with zero drift.
 */
import {
  SAME_MEANING_FUNCTIONS, STRING_COMPARISON_REASON, lexSnowflake, parseSubset, unlistedFunction,
  type SnowComment, type SnowToken, type SqlCondition, type SubsetIssue, type SubsetResult,
} from './snowflake-subset';

export { SAME_MEANING_FUNCTIONS };
export type { SqlCondition, SqlConditionCode } from './snowflake-subset';

/** The two inbound SQL dialects M3 transpiles from. */
export type SqlSourceDialect = 'snowflake' | 'tsql';

/** The three migration verdicts. `cannot-match` always names a section 6 row. */
export type MigrationVerdict = 'auto-convertible' | 'needs-review' | 'cannot-match';

/** The section 6 ("honest list") row a `cannot-match` rests on. */
export interface CannotMatchRef {
  /** Row number in the section 6 table (1-25). */
  row: number;
  /** The row's "Snowflake capability" cell, markdown stripped. */
  title: string;
  closestEquivalent: string;
  /** What a migrating user will see differently. */
  difference: string;
}

/**
 * The section 6 rows this module can detect in SQL text. Rows not listed here
 * (3, 6, 8, 11, 14, 17, 18, 20, 22, 25) are not visible in a statement, or the
 * row does not clearly cover the statement, so those come out `needs-review`.
 */
export const CANNOT_MATCH_ROWS: Readonly<Record<number, CannotMatchRef>> = Object.fromEntries(
  ([
    [1, 'Adaptive Warehouses', 'A per-warehouse windowed control loop.', 'Snowflake resizes between queries with no disconnect and does not bill an adaptive warehouse for existing. Loom bills wall-clock time and a Synapse DWU change disconnects running queries.'],
    [2, 'Replication groups (Snowgrid)', 'A coordinated group with per-plane consistency.', 'There is no single point in time or single failover verb. Each Azure service fails over on its own, to a different point.'],
    [4, 'Differential privacy (engine-enforced)', 'A k-anonymity tier plus an opt-in OpenDP aggregate service.', 'The noise applies only through that service. A direct query on the table gets none, so direct access must be revoked.'],
    [5, 'Instance roles / Snowflake classes', 'App install plus per-route API gating.', 'There is no class instance. Gating is per route, so a plain mapping can grant more than one method did.'],
    [7, 'Periodic rekeying', 'A lake rekey run as a transactional rewrite.', 'It rewrites the data, costs compute and changes file times. It is not transparent.'],
    [9, 'SQL-callable Python UDAF', 'A Spark GROUPED_AGG function.', 'It cannot be created in warehouse SQL, loads each group on one executor and can run out of memory on a skewed key.'],
    [10, 'MEMOIZABLE scalar SQL UDFs', 'A cache at the HTTP invoke boundary.', 'A T-SQL scalar function inside a query caches nothing. Rewrite as a join to a cached table or an indexed view.'],
    [12, 'Snowpark-optimized warehouse', 'Memory-optimized handler compute.', 'The Loom warehouse runs no Python, so this is a change of topology, not a resize.'],
    [13, 'Iceberg EXTERNAL_VOLUME = SNOWFLAKE_MANAGED', 'Loom-managed lifecycle on customer-owned storage.', 'Loom manages the lifecycle, but you still own the storage account.'],
    [15, 'Hybrid tables (Unistore)', 'A Postgres or Azure SQL row store with CDC to the lake.', 'There is no transaction across the row and analytic stores. Reads on the analytic side lag by seconds.'],
    [16, 'Search optimization — substring/regex', 'A separate Azure AI Search index.', 'The index has its own lag and access list, and a raw Spark or ad-hoc read does not use it.'],
    [19, 'USE SECONDARY ROLES ALL', 'Role selection that can only narrow.', 'Snowflake adds up the privileges of all activated roles. Loom does not; more access needs an Entra group grant.'],
    [21, 'Set-returning agent fan-out in SQL', 'A scalar call over a capped result set, with materialized enrichment.', 'An agent cannot be called once per row of a large table from SQL.'],
    [23, 'Query Profile (operator-level actuals)', 'Step-level actuals on Synapse dedicated.', 'There are no operator-level figures inside a step.'],
    [24, 'Micro-partition telemetry', 'Engine-named raw counters.', 'Partitions scanned and total do not exist on Synapse dedicated. They are absent, not zero.'],
  ] as Array<[number, string, string, string]>).map(([row, title, closestEquivalent, difference]) => [
    row, { row, title, closestEquivalent, difference },
  ]),
);

/** One construct the transpiler recognized in a statement. `supported` rewrites
 * were applied verbatim; an unsupported construct blocks a confident translation
 * and carries the exact human reason a reviewer needs. */
export interface SqlConstructFlag {
  /** Short construct label (e.g. `QUALIFY`, `LATERAL FLATTEN`, `NVL→COALESCE`). */
  construct: string;
  supported: boolean;
  reason: string;
  /** Present only when a section 6 row covers the construct. */
  cannotMatch?: CannotMatchRef;
}

/** Per-statement transpile result. `loomSql` is non-null ONLY when the whole
 * statement was confidently, mechanically translated; a `needs-review`
 * statement keeps `loomSql: null` and its `source` verbatim (never fabricated). */
export interface SqlStatementResult {
  /** The source statement verbatim (comments + strings preserved). */
  source: string;
  supported: boolean;
  loomSql: string | null;
  flags: SqlConstructFlag[];
  /** `auto-convertible` exactly when `supported`. */
  verdict: MigrationVerdict;
  /** What may differ on Synapse, depending on column types the text does not show.
   * Set only on a converted statement that has any; never an empty list. Show each
   * `message` beside `loomSql`. */
  conditions?: SqlCondition[];
}

/** Whole-input transpile result across every statement in the source. */
export interface SqlTranspileResult {
  dialect: SqlSourceDialect;
  statements: SqlStatementResult[];
  /** True when EVERY statement was confidently translated. */
  supported: boolean;
  needsReviewCount: number;
  /** The worst statement verdict; `needs-review` for an empty input. */
  verdict: MigrationVerdict;
  /** Statements with a `cannot-match` verdict (also counted in `needsReviewCount`). */
  cannotMatchCount: number;
  /** The joined Loom SQL when `supported`; `null` when any statement needs review. */
  loomSql: string | null;
  /** The conditions of every statement, one per code. Set only when `supported` and
   * there are any, because they describe `loomSql`. */
  conditions?: SqlCondition[];
}

// ── T-SQL literal / comment masking (so detection never fires inside a string) ─

/** Opaque placeholder sentinel — a control char that never appears in SQL. */
const MASK = String.fromCharCode(1);
const PLACEHOLDER = new RegExp(`${MASK}(\\d+)${MASK}`, 'g');

interface Span {
  text: string;
  kind: 'string' | 'ident' | 'comment';
}

/** Replace every T-SQL string, quoted identifier and comment with an opaque
 * placeholder, so detection and `;` splitting only ever see real SQL code. */
function maskLiterals(sql: string): { masked: string; spans: Span[] } {
  const spans: Span[] = [];
  let out = '';
  let i = 0;
  const n = sql.length;
  const push = (end: number, kind: Span['kind']) => {
    out += `${MASK}${spans.length}${MASK}`;
    spans.push({ text: sql.slice(i, end), kind });
    i = end;
  };
  while (i < n) {
    const ch = sql[i];
    const nx = sql[i + 1];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === ch && sql[j + 1] === ch) { j += 2; continue; }
        if (sql[j] === ch) { j += 1; break; }
        j += 1;
      }
      push(Math.min(n, j), ch === "'" ? 'string' : 'ident');
    } else if (ch === '-' && nx === '-') {
      let j = i + 2;
      while (j < n && sql[j] !== '\n') j += 1;
      push(j, 'comment');
    } else if (ch === '/' && nx === '*') {
      const end = sql.indexOf('*/', i + 2);
      push(end < 0 ? n : end + 2, 'comment');
    } else {
      out += ch;
      i += 1;
    }
  }
  return { masked: out, spans };
}

function unmask(masked: string, spans: Span[]): string {
  return masked.replace(PLACEHOLDER, (_, d) => spans[Number(d)]?.text ?? '');
}

/** T-SQL code with strings → `''` and comments → a space. Quoted identifiers
 * stay, so `"#tmp"` is seen. */
function codeOnly(masked: string, spans: Span[]): string {
  return masked.replace(PLACEHOLDER, (_, d) => {
    const span = spans[Number(d)];
    return span.kind === 'string' ? "''" : span.kind === 'ident' ? span.text : ' ';
  });
}

// ── Snowflake statement splitting ─────────────────────────────────────────────

/** One Snowflake statement: its tokens and its text range in the source. */
interface Piece {
  tokens: SnowToken[];
  from: number;
  to: number;
  /** Comments after the last token. */
  tail: SnowComment[];
}

const TRANSACTION_WORDS = new Set(['', ';', 'TRANSACTION', 'WORK', 'NAME']);
const LOOP_WORDS = new Set(['IF', 'FOR', 'LOOP', 'WHILE', 'REPEAT']);
const ROUTINE_WORDS = new Set(['PROCEDURE', 'FUNCTION', 'TASK', 'ALERT']);

/** Split on `;`, keeping a Snowflake Scripting block (`BEGIN … END`, with or
 * without `DECLARE`, alone or as a routine body) in one piece, so its inner
 * statements are never converted on their own. A block whose end is not found
 * swallows the rest of the input. */
function splitSnowflake(sql: string): Piece[] {
  const { tokens, tail } = lexSnowflake(sql);
  const out: Piece[] = [];
  const up = (i: number) => tokens[i]?.up ?? '';
  let first = 0;
  let from = 0;
  let routine = false;
  let inBlock = false;
  let open: string[] = [];
  for (let i = 0; i <= tokens.length; i += 1) {
    const t = tokens[i];
    if (!t || (t.up === ';' && !inBlock)) {
      // A piece that is only whitespace / comments is not a statement.
      if (i > first) out.push({ tokens: tokens.slice(first, i), from, to: t ? t.start : sql.length, tail: t ? t.comments : tail });
      first = i + 1;
      from = t?.end ?? sql.length;
      routine = false;
      open = [];
      continue;
    }
    const begins = t.up === 'BEGIN' && !TRANSACTION_WORDS.has(up(i + 1));
    if (ROUTINE_WORDS.has(t.up) && i - first < 8 && (up(first) === 'CREATE' || up(first) === 'WITH')) routine = true;
    if (!inBlock && (begins || t.up === 'DECLARE')) {
      inBlock = i === first || (routine && (up(i - 1) === 'AS' || up(i - 1) === 'THEN'));
    }
    if (!inBlock) continue;
    if (begins) open.push('BEGIN');
    else if (t.up === 'CASE' && up(i - 1) !== 'END') open.push('CASE');
    else if (t.up === 'END' && !LOOP_WORDS.has(up(i + 1)) && open.pop() === 'BEGIN' && open.length === 0) inBlock = false;
  }
  return out;
}

// ── Construct catalogs (the honest boundary of what we translate) ─────────────

/** Constructs with NO confident mechanical translation → needs-review + reason. */
const SNOWFLAKE_UNSUPPORTED: Array<{ re: RegExp; construct: string; reason: string }> = [
  { re: /\bLATERAL\b|\bFLATTEN\s*\(/i, construct: 'LATERAL FLATTEN', reason: 'Snowflake LATERAL FLATTEN over a VARIANT has no direct Synapse T-SQL equivalent — re-express with OPENJSON + CROSS APPLY by hand.' },
  { re: /\bQUALIFY\b/i, construct: 'QUALIFY', reason: 'The QUALIFY clause has no T-SQL equivalent — wrap the window function in a subquery/CTE and filter it in a WHERE.' },
  { re: /::/, construct: ':: cast', reason: 'Snowflake `::` cast shorthand — rewrite each occurrence as CAST(expr AS type); the target type mapping needs review.' },
  { re: /\bPARSE_JSON\s*\(|\bOBJECT_CONSTRUCT\s*\(|\bARRAY_CONSTRUCT\s*\(|\bVARIANT\b|\bGET_PATH\s*\(/i, construct: 'semi-structured/VARIANT', reason: 'Semi-structured JSON/VARIANT construction or access — map to OPENJSON / JSON_VALUE / JSON_QUERY manually.' },
  { re: /\bLISTAGG\s*\(/i, construct: 'LISTAGG', reason: 'LISTAGG differs from T-SQL STRING_AGG (WITHIN GROUP ordering + delimiter placement) — translate by hand and verify ordering.' },
  { re: /\bTO_VARCHAR\s*\(|\bTO_TIMESTAMP\s*\(|\bTO_NUMBER\s*\(|\bTO_DATE\s*\(/i, construct: 'TO_* conversion', reason: 'Snowflake TO_* conversion with a format model — map to CAST / CONVERT / FORMAT with an explicit style code; the format string needs review.' },
  { re: /\bDATE_TRUNC\s*\(/i, construct: 'DATE_TRUNC', reason: 'DATE_TRUNC — use DATETRUNC (verify the grain literal) or a DATEADD/DATEDIFF rewrite; needs review.' },
  { re: /\bMERGE\b/i, construct: 'MERGE', reason: 'A MERGE statement is data-modifying — a Loom SQL view is read-only; re-express as a lakehouse pipeline / dataflow.' },
  { re: /\bPIVOT\b|\bUNPIVOT\b/i, construct: 'PIVOT/UNPIVOT', reason: 'PIVOT/UNPIVOT syntax differs between Snowflake and T-SQL — translate and verify the aggregate + value list manually.' },
  { re: /\bSAMPLE\b|\bTABLESAMPLE\b/i, construct: 'SAMPLE', reason: 'Row-sampling syntax differs — re-express with T-SQL TABLESAMPLE and verify the sampling semantics.' },
  { re: /\bGENERATOR\s*\(|\bSEQ[1248]\s*\(/i, construct: 'GENERATOR', reason: 'Snowflake table generators have no T-SQL equivalent — use a numbers table / recursive CTE.' },
  { re: /\bCONNECT\s+BY\b/i, construct: 'CONNECT BY', reason: 'Hierarchical CONNECT BY — re-express with a recursive CTE (WITH … UNION ALL).' },
];

const STRING_COMPARISON = 'string comparison';

/** Syntax that does not run, or means something else, on serverless T-SQL. Names
 * only: used on queries and view bodies the parser has already rejected. */
const SNOWFLAKE_QUERY_HAZARDS: Array<{ re: RegExp; construct: string; reason: string }> = [
  { re: /\bLIMIT\b|\bOFFSET\b|\bFETCH\s+(FIRST|NEXT)\b/i, construct: 'LIMIT/OFFSET', reason: 'LIMIT / OFFSET / FETCH is not valid serverless T-SQL in this form. Rewrite with TOP or ORDER BY … OFFSET and check which rows come back.' },
  { re: /\bORDER\s+BY\b/i, construct: 'ORDER BY', reason: 'Snowflake sorts NULLs last in ascending order, T-SQL sorts them first. A view also cannot keep ORDER BY without TOP.' },
  { re: /\bNULLS\s+(FIRST|LAST)\b/i, construct: 'NULLS FIRST/LAST', reason: 'T-SQL has no NULLS FIRST / NULLS LAST.' },
  { re: /\bI?LIKE\b|\bRLIKE\b|\bREGEXP\b/i, construct: 'pattern match', reason: 'Snowflake LIKE is case-sensitive and ILIKE / RLIKE / REGEXP do not exist in T-SQL. Serverless LIKE follows the collation.' },
  { re: /(<>|!=|<=|>=|(?<![-=])[<>]|=(?!>))\s*''|''\s*(<>|!=|<=|>=|[<>]|=(?!>))|\bIN\s*\(\s*''|\b(BETWEEN|WHEN)\s+''/i, construct: STRING_COMPARISON, reason: STRING_COMPARISON_REASON },
  { re: /''\s*\+|\+\s*''/, construct: 'string +', reason: 'T-SQL `+` between strings concatenates; Snowflake `+` adds numbers.' },
  { re: /\|\|/, construct: '|| concatenation', reason: '`||` is not valid serverless T-SQL, and CONCAT treats NULL as an empty string, which `||` does not.' },
  { re: /\//, construct: 'division', reason: 'T-SQL divides two integers to an integer; Snowflake returns a decimal. Check the operand types.' },
  { re: /\b(TRUE|FALSE)\b/i, construct: 'boolean literal', reason: 'T-SQL has no TRUE / FALSE literals.' },
  { re: /\b(WHERE|HAVING|ON|AND|OR|NOT)\s+(?!(NULL|TRUE|FALSE|EXISTS)\b)([A-Za-z_]\w*\s*\.\s*)*[A-Za-z_]\w*\s*(?=$|\)|\b(AND|OR|GROUP|ORDER|QUALIFY|UNION|LIMIT)\b)/i, construct: 'boolean predicate', reason: 'A column used alone as a condition is not valid T-SQL. Compare it to a value.' },
  { re: /\b(WHERE|AND|OR|ON|NOT)\s*\(\s*[\w.]+(\s*,\s*[\w.]+)+\s*\)/i, construct: 'row value comparison', reason: 'T-SQL cannot compare a row of columns, such as (a, b) IN (…).' },
  { re: /\b(DATE|TIME|TIMESTAMP(_NTZ|_LTZ|_TZ)?)\s+''/i, construct: 'typed literal', reason: 'T-SQL has no DATE / TIMESTAMP literal prefix.' },
  { re: /\bIS\s+(NOT\s+)?DISTINCT\s+FROM\b/i, construct: 'IS DISTINCT FROM', reason: 'IS DISTINCT FROM is not available on serverless.' },
  { re: /\bUSING\s*\(/i, construct: 'JOIN … USING', reason: 'T-SQL has no USING clause. An ON clause also changes which columns SELECT * returns.' },
  { re: /\bNATURAL\b/i, construct: 'NATURAL JOIN', reason: 'T-SQL has no NATURAL JOIN.' },
  { re: /\bGROUP\s+BY\s+ALL\b/i, construct: 'GROUP BY ALL', reason: 'T-SQL needs the grouping columns listed.' },
  { re: /\bGROUP\s+BY\s+([^()]*?,\s*)?\d+\b/i, construct: 'GROUP BY position', reason: 'T-SQL cannot group by a column position.' },
  { re: /\*\s*(EXCLUDE|REPLACE|RENAME|ILIKE)\b/i, construct: 'SELECT * EXCLUDE/REPLACE/RENAME', reason: 'T-SQL has no column modifiers on `*`. List the columns.' },
  { re: /(?<!:):(?!:)/, construct: 'variant path', reason: '`col:field` path access has no T-SQL form. Use JSON_VALUE / OPENJSON and check the types.' },
  { re: /\[|\{/, construct: 'array/object syntax', reason: 'Snowflake array indexing and object literals have no T-SQL equivalent.' },
  { re: /=>|->/, construct: 'named argument / lambda', reason: 'Named arguments, lambdas and the pipe operator have no T-SQL form here.' },
  { re: /(?<![\w$])\$\w/, construct: '$ reference', reason: 'Session variables and positional columns (`$name`, `$1`) do not exist in a Loom SQL view.' },
  { re: /@/, construct: 'stage reference', reason: 'A `@stage` reference has no T-SQL form. Point at the lake location instead.' },
  { re: /\b(AT|BEFORE)\s*\(\s*(TIMESTAMP|OFFSET|STATEMENT|STREAM)\b/i, construct: 'time travel', reason: 'Time travel AT / BEFORE has no serverless view equivalent. Delta versions are read another way.' },
  { re: /\bCHANGES\s*\(/i, construct: 'CHANGES', reason: 'The CHANGES clause has no T-SQL equivalent.' },
  { re: /\bMATCH_RECOGNIZE\b/i, construct: 'MATCH_RECOGNIZE', reason: 'Row pattern matching has no T-SQL equivalent.' },
  { re: /\bASOF\b/i, construct: 'ASOF JOIN', reason: 'T-SQL has no ASOF JOIN. A rewrite with CROSS APPLY needs tie-break rules checked.' },
  { re: /\bMINUS\b/i, construct: 'MINUS', reason: 'T-SQL spells this EXCEPT. Check column order and types.' },
  { re: /\bUNION\s+(ALL\s+)?BY\s+NAME\b/i, construct: 'UNION BY NAME', reason: 'T-SQL unions by position only.' },
  { re: /\bRECURSIVE\b/i, construct: 'RECURSIVE', reason: 'T-SQL has no RECURSIVE keyword and serverless limits recursive queries.' },
  { re: /\bFROM\s+VALUES\b/i, construct: 'FROM VALUES', reason: 'T-SQL needs `(VALUES …) AS alias(columns)`.' },
  { re: /\bINTERVAL\b/i, construct: 'INTERVAL', reason: 'T-SQL has no INTERVAL literal.' },
  { re: /,\s*FROM\b/i, construct: 'trailing comma', reason: 'A trailing comma before FROM is a syntax error in T-SQL.' },
  { re: /\bWINDOW\s+\w+\s+AS\b/i, construct: 'WINDOW clause', reason: 'A named WINDOW clause is not available on serverless.' },
  { re: /\bAS\s+PROCEDURE\b/i, construct: 'anonymous procedure', reason: 'WITH … AS PROCEDURE has no T-SQL equivalent.' },
  { re: /\bCURRENT_(DATE|TIME|TIMESTAMP|USER|ROLE|WAREHOUSE|DATABASE|SCHEMA|ACCOUNT|SESSION)\b|\bLOCALTIME(STAMP)?\b/i, construct: 'context function', reason: 'Snowflake context functions differ in name, type or time zone on Synapse.' },
];

/** Words that may precede `(` without being a function call. */
const NOT_FUNCTIONS = new Set(('AS IN EXISTS OVER ON AND OR NOT SELECT FROM JOIN WHERE HAVING WITH UNION ALL ANY SOME BY VALUES '
  + 'CASE WHEN THEN ELSE END DISTINCT TOP APPLY GROUP INTERSECT EXCEPT BETWEEN LIKE IS VIEW USING INTO LATERAL').split(' '));

/** Names and quoted names longer than this are cut in {@link codeText}. */
const MAX_CODE_NAME = 128;

/** Snowflake tokens as the plain code the tables below match: strings → `''`,
 * quoted identifiers → `_qid_<name>`, each gap → one space. ORDER and NULLS inside
 * OVER (…) are blanked, because the parser converts those. */
function codeParts(tokens: SnowToken[]): string[] {
  const overs: boolean[] = [];
  return tokens.map((t, i) => {
    const prev = tokens[i - 1];
    if (t.up === '(') overs.push(prev?.up === 'OVER');
    else if (t.up === ')') overs.pop();
    const gap = prev && t.start > prev.end ? ' ' : '';
    if (t.kind === 'string' || t.kind === 'dollar') return `${gap}''`;
    if (t.kind === 'ident') return ` _qid_${t.text.slice(1, MAX_CODE_NAME).replace(/"$/, '').replace(/\W/g, '_')} `;
    if ((t.up === 'ORDER' || t.up === 'NULLS') && overs[overs.length - 1]) return `${gap}_`;
    return gap + t.text.slice(0, MAX_CODE_NAME);
  });
}

/** Overlapping stretches of the code. Some table patterns look ahead without a
 * bound, so matching them stretch by stretch keeps the total time linear. */
function codeWindows(parts: string[], size = 4000, step = 3000): string[] {
  const out: string[] = [];
  for (let start = 0; ;) {
    let end = start;
    let next = start;
    let length = 0;
    while (end < parts.length && length < size) {
      length += parts[end].length;
      end += 1;
      if (length < step) next = end;
    }
    const last = end >= parts.length;
    // A stretch that is cut short must not look like the end of the statement.
    out.push(parts.slice(start, end).join('') + (last ? '' : ' ;'));
    if (last) return out;
    start = Math.max(next, start + 1);
  }
}

/** Unlisted functions from token `from` on: the part the parser did not reach. */
function unreachedFunctions(tokens: SnowToken[], from: number): SubsetIssue[] {
  const out: SubsetIssue[] = [];
  for (let i = Math.max(from, 0); i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'word' || tokens[i + 1]?.up !== '(') continue;
    const qualified = tokens[i - 1]?.up === '.';
    const name = t.up.slice(0, MAX_CODE_NAME);
    if (!qualified && (NOT_FUNCTIONS.has(name) || Object.hasOwn(SAME_MEANING_FUNCTIONS, name))) continue;
    // Already reported under its own construct name.
    if (!qualified && SNOWFLAKE_UNSUPPORTED.some((u) => u.re.test(`${name}(`))) continue;
    // `name (a, b) AS`, and the columns after `AS name`, are not calls.
    let j = i + 2;
    while (tokens[j] && (tokens[j].up === ',' || tokens[j].kind === 'word' || tokens[j].kind === 'ident')) j += 1;
    if (tokens[j]?.up === ')' && (tokens[j + 1]?.up === 'AS' || tokens[i - 1]?.up === 'AS')) continue;
    out.push(unlistedFunction(name, qualified));
  }
  return out;
}

/** The value of the first `KEY = value` (quoted or bare), upper-cased. */
function optionValue(tokens: SnowToken[], key: string): string {
  const i = tokens.findIndex((t, at) => t.up === key && tokens[at + 1]?.up === '=');
  const first = tokens[i + 2];
  if (i < 0 || !first) return '';
  if (first.kind === 'string') return first.text.replace(/^'|'$/g, '').toUpperCase();
  let value = first.text;
  // `SNOWPARK-OPTIMIZED` is three tokens when it is not quoted.
  for (let j = i + 3; tokens[j]?.start === tokens[j - 1].end && /^[\w-]/.test(tokens[j].text); j += 1) value += tokens[j].text;
  return value.toUpperCase();
}

/** Section 6 rows this statement falls under. `head` is its code text. */
function cannotMatchRows(head: string, tokens: SnowToken[]): number[] {
  const create = '^CREATE\\s+(OR\\s+(REPLACE|ALTER)\\s+)?((SECURE|TEMP|TEMPORARY|TRANSIENT)\\s+)*';
  const creates = (what: string) => new RegExp(create + what, 'i').test(head);
  const search = head.search(/\bADD\s+SEARCH\s+OPTIMIZATION\b/i);
  const warehouse = optionValue(tokens, 'WAREHOUSE_TYPE');
  const hits: Array<[number, boolean]> = [
    [1, creates('ADAPTIVE\\s+WAREHOUSE\\b') || warehouse === 'ADAPTIVE'],
    [2, creates('(REPLICATION|FAILOVER)\\s+GROUP\\b')],
    [4, creates('PRIVACY\\s+POLICY\\b') || /\b(ADD|SET|WITH)\s+PRIVACY\s+POLICY\b/i.test(head)],
    [5, creates('SNOWFLAKE\\s*\\.\\s*\\w+\\s*\\.\\s*\\w+') || /\bINSTANCE\s+ROLE\b|\b\w+!\w+\s*\(/i.test(head)
      || (/^GRANT\b/i.test(head) && /\w!\w/.test(head))],
    [7, optionValue(tokens, 'PERIODIC_DATA_REKEYING') === 'TRUE'],
    [9, creates('AGGREGATE\\s+FUNCTION\\b') && /\bLANGUAGE\s+PYTHON\b/i.test(head)],
    [10, creates('FUNCTION\\b') && /\bMEMOIZABLE\b/i.test(head)],
    [12, warehouse === 'SNOWPARK-OPTIMIZED'],
    [13, optionValue(tokens, 'EXTERNAL_VOLUME') === 'SNOWFLAKE_MANAGED'],
    [15, creates('HYBRID\\s+TABLE\\b')],
    [16, search >= 0 && /\bSUBSTRING\s*\(/i.test(head.slice(search))],
    [19, /^USE\s+SECONDARY\s+ROLES\s+ALL\b/i.test(head)],
    [21, /\bDATA_AGENT_RUN\s*\(/i.test(head) && /\bFROM\b/i.test(head)],
    [23, /\bGET_QUERY_OPERATOR_STATS\s*\(/i.test(head)],
    [24, /\bPARTITIONS_(SCANNED|TOTAL)\b/i.test(head) && /\b(QUERY_HISTORY|ACCOUNT_USAGE|INFORMATION_SCHEMA)\b/i.test(head)],
  ];
  return hits.filter(([, hit]) => hit).map(([row]) => row);
}

/** View options reported by name, beside the parser’s own stop at the header. */
const VIEW_OPTIONS: Array<{ re: RegExp; construct: string; reason: string }> = [
  { re: /\bCOPY\s+GRANTS\b/i, construct: 'COPY GRANTS', reason: 'COPY GRANTS has no T-SQL form. Grant access on the new view explicitly.' },
  { re: /\bMASKING\s+POLICY\b/i, construct: 'masking policy', reason: 'A column masking policy is not carried by a view. Re-apply it in Loom governance before exposing the data.' },
  { re: /\bROW\s+ACCESS\s+POLICY\b/i, construct: 'row access policy', reason: 'A row access policy is not carried by a view. Without it every row is visible.' },
  { re: /\bTAG\s*\(/i, construct: 'tag', reason: 'Object and column tags are not carried by a view. Re-apply them in the catalog.' },
];

/** Constructs unsupported when landing T-SQL on Synapse-serverless Loom SQL. */
const TSQL_UNSUPPORTED: Array<{ re: RegExp; construct: string; reason: string }> = [
  { re: /#[A-Za-z_]/, construct: 'temp table', reason: 'A #temp table is not supported on the Synapse-serverless Loom SQL endpoint — materialize to a lakehouse Delta table (CETAS) instead.' },
  { re: /@[A-Za-z_]\w*\s+TABLE\b/i, construct: 'table variable', reason: 'A TABLE variable is not supported on Synapse-serverless — restructure into a CTE or a lakehouse table.' },
  { re: /\bMERGE\b/i, construct: 'MERGE', reason: 'MERGE is not supported on the Synapse-serverless Loom SQL endpoint — re-express as an INSERT/UPDATE pipeline over the lakehouse.' },
  { re: /\bSELECT\b[\s\S]*\bINTO\b\s+(?!@)/i, construct: 'SELECT … INTO', reason: 'SELECT … INTO is not supported on Synapse-serverless — use CETAS (CREATE EXTERNAL TABLE AS SELECT) into the lakehouse.' },
  { re: /\bCURSOR\b|\bWHILE\b|\bFETCH\b/i, construct: 'procedural loop', reason: 'Cursor / WHILE procedural loops have no place in a read-only Loom SQL view — re-implement as a notebook or user-data-function.' },
  { re: /\bIDENTITY\s*\(/i, construct: 'IDENTITY', reason: 'IDENTITY columns are not supported on Synapse-serverless — assign keys in the ingesting pipeline.' },
];

interface LeadClass {
  kind: 'query' | 'view' | 'unsupported';
  construct?: string;
  reason?: string;
}

/** `CREATE [OR …] <modifiers> <object type>`. */
const CREATE_HEAD = /^CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?((?:(?:SECURE|MATERIALIZED|RECURSIVE|FORCE|TEMP|TEMPORARY|TRANSIENT|VOLATILE|LOCAL|GLOBAL|HYBRID|DYNAMIC|ICEBERG|EXTERNAL|EVENT|ADAPTIVE|AGGREGATE)\s+)*)(ROW\s+ACCESS\s+POLICY|FILE\s+FORMAT|[A-Za-z_]+(?:\s+(?:POLICY|GROUP|INTEGRATION)\b)?)/i;

function classifyCreate(c: string): LeadClass {
  const m = c.match(CREATE_HEAD);
  const mods = (m?.[1] || '').toUpperCase().trim();
  const type = (m?.[2] || '').toUpperCase().replace(/\s+/g, ' ');
  const no = (construct: string, reason: string): LeadClass => ({ kind: 'unsupported', construct, reason });
  if (type === 'VIEW') {
    if (/\bSECURE\b/.test(mods)) return no('SECURE VIEW', 'A Snowflake SECURE VIEW hides its definition and enforces row/column security — re-express the access policy through Loom governance; the view body still needs review.');
    if (/\bMATERIALIZED\b/.test(mods)) return no('MATERIALIZED VIEW', 'A materialized view maps to a scheduled Loom pipeline that writes a lakehouse Delta table — not a plain SQL view; needs review.');
    if (mods === '') return { kind: 'view' };
    return no('view modifier', `A ${mods} view has no plain T-SQL form; needs review.`);
  }
  if (type === 'PROCEDURE' || type === 'FUNCTION') return no('stored routine', 'A stored procedure / UDF has no 1:1 Loom item — re-implement it as a Loom user-data-function or notebook (mirrors M1 stored-routine → needs-review).');
  if (type === 'TABLE') return no('CREATE TABLE', 'A source table lands as a lakehouse Delta table via a data-copy pass (M1/M2), not by executing DDL on the Loom SQL endpoint; needs review.');
  if (/^(TASK|STREAM|STAGE|PIPE|SEQUENCE|WAREHOUSE|DATABASE|SCHEMA|FILE FORMAT)$/.test(type)) return no('Snowflake object DDL', 'This Snowflake object (task / stream / stage / pipe / sequence / warehouse) has a distinct Loom analog (pipeline / eventstream / linked service) — provision it there, not as SQL.');
  if (/(POLICY|^TAG|^ROLE)$/.test(type)) return no('governance object', 'A policy, tag or role is set up in Loom governance and Entra, not by running SQL; check that it protects the same rows and columns.');
  return no('DDL', 'Unrecognized CREATE/DDL statement — provision the target through the matching Loom item type, not raw SQL; needs review.');
}

/** Classify a statement by its leading keyword (literals already reduced). */
function classifyLead(code: string): LeadClass {
  const c = code.trim();
  const word = (c.match(/^([A-Za-z_]+)/)?.[1] || '').toUpperCase();
  if (word === 'SELECT' || word === 'WITH') return { kind: 'query' };
  if (word === 'CREATE') return classifyCreate(c);
  if (['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'ALTER', 'DROP', 'GRANT', 'REVOKE', 'CALL', 'EXEC', 'EXECUTE', 'USE', 'SET', 'BEGIN', 'DECLARE'].includes(word)) {
    return { kind: 'unsupported', construct: word, reason: `A ${word} statement is not a translatable read-only artifact — a Loom SQL view is SELECT-only; move this logic into a pipeline / function.` };
  }
  if (word === '') return { kind: 'unsupported', construct: 'unrecognized', reason: 'The statement does not start with a keyword this module knows; needs review.' };
  return { kind: 'unsupported', construct: word, reason: `Unrecognized leading keyword "${word}" — cannot classify this statement; needs review.` };
}

// ── Per-dialect statement transpile ───────────────────────────────────────────

/** Text that is a literal or comment in Snowflake and not the same one in T-SQL. */
function literalIssues(piece: Piece): SubsetIssue[] {
  const comments = [...piece.tokens.flatMap((t) => t.comments), ...piece.tail];
  const some = (kind: SnowToken['kind'], re: RegExp) => piece.tokens.some((t) => t.kind === kind && re.test(t.text));
  const out: Array<[boolean, string, string]> = [
    [some('dollar', /^/), 'dollar quoting', '`$$` quoting is not valid T-SQL.'],
    [comments.some((c) => c.kind === 'slash'), '// comment', 'T-SQL does not accept `//` comments.'],
    [some('string', /\\/), 'backslash escape', 'Snowflake reads backslash escapes in strings; T-SQL keeps the backslash as text.'],
    [comments.some((c) => c.kind === 'block' && c.text.indexOf('/*', 2) > 0), 'nested comment', 'T-SQL nests `/* … */` comments and Snowflake does not, so a second `/*` leaves the comment open.'],
    [comments.some((c) => c.kind === 'line' && /[\r\u0085\u2028\u2029]./.test(c.text)), 'line break in comment', 'A `--` comment holds an unusual line break that the two engines can read differently.'],
    // eslint-disable-next-line no-control-regex
    [[...piece.tokens, ...comments].some((t) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(t.text)), 'control character', 'The statement holds a control character.'],
  ];
  return out.filter(([hit]) => hit).map(([, construct, reason]) => ({ construct, reason }));
}

/** Everything that blocks a confident translation of one Snowflake statement.
 * `parsed` is absent for a statement that is not a query or a view. */
function snowflakeBlockers(piece: Piece, parts: string[], parsed: SubsetResult | undefined): SubsetIssue[] {
  const all: SubsetIssue[] = [];
  const comments = [...piece.tokens.flatMap((t) => t.comments), ...piece.tail];
  if (!parsed?.ok) {
    const windows = codeWindows(parts);
    // The AND of `BETWEEN x AND y` does not start a condition.
    const conditions = windows.map((w) => w.replace(/(\bBETWEEN\s+\S+\s+)AND\b/gi, '$1..'));
    all.push(...SNOWFLAKE_UNSUPPORTED.filter((u) => windows.some((w) => u.re.test(w))));
    if (piece.tokens[0].up === 'CREATE') all.push(...VIEW_OPTIONS.filter((o) => windows.some((w) => o.re.test(w))));
    if (parsed) {
      // Where the parser read everything, it gives a more exact reason itself.
      const hazards = SNOWFLAKE_QUERY_HAZARDS.filter((h) => h.construct !== STRING_COMPARISON || parsed.stoppedAt >= 0);
      all.push(...hazards.filter((h) => conditions.some((w) => h.re.test(w))), ...parsed.issues);
      if (parsed.stoppedAt >= 0) all.push(...unreachedFunctions(piece.tokens, parsed.stoppedAt));
    }
  }
  if (parsed) all.push(...literalIssues(piece));
  if (piece.tokens.some((t) => !t.closed) || comments.some((c) => !c.closed)) {
    all.push({ construct: 'unterminated literal', reason: 'A string, identifier or comment is not closed, so the statement cannot be read.' });
  }
  return [...new Map(all.map(({ construct, reason }) => [`${construct}\n${reason}`, { construct, reason }])).values()];
}

/** Why a rewrite the parser made keeps the meaning. */
const REWRITE_REASONS: Readonly<Record<string, string>> = {
  'OR REPLACE→OR ALTER': 'Snowflake CREATE OR REPLACE VIEW → Synapse CREATE OR ALTER VIEW (idempotent redefine).',
  identifiers: 'Double-quoted identifiers requoted as Loom bracket identifiers.',
  'reserved words': 'Names that are reserved words in T-SQL are written in brackets.',
  "'…'→N'…'": 'Text with characters outside ASCII gets the N prefix, so they are not lost.',
  'NULL order in OVER': 'Snowflake sorts NULL as the highest value, T-SQL as the lowest. An extra sort key keeps the Snowflake order.',
};

function transpileSnowflake(piece: Piece, sql: string, alone: boolean): SqlStatementResult {
  const source = sql.slice(piece.from, piece.to).trim();
  const parts = codeParts(piece.tokens);
  const code = parts.join('').trim();
  // A query may open with parentheses: `(SELECT …) UNION ALL (SELECT …)`.
  const lead = classifyLead(code.replace(/^[( ]+/, ''));
  const parsed = lead.kind === 'unsupported' ? undefined : parseSubset(piece.tokens, sql, piece.from, piece.to);

  const flags: SqlConstructFlag[] = [];
  if (lead.kind === 'unsupported') {
    flags.push({ construct: lead.construct || 'unsupported', supported: false, reason: lead.reason || 'Needs review.' });
  }
  flags.push(...snowflakeBlockers(piece, parts, parsed).map((f) => ({ ...f, supported: false })));
  if (parsed?.ok && parsed.isView && !alone) {
    flags.push({ construct: 'view in a script', supported: false, reason: 'T-SQL needs CREATE VIEW to be the only statement in its batch. Convert each view on its own.' });
  }
  for (const row of cannotMatchRows(code, piece.tokens)) {
    const ref = CANNOT_MATCH_ROWS[row];
    flags.push({
      construct: ref.title, supported: false, cannotMatch: ref,
      reason: `Cannot match (section 6, row ${row}). Closest: ${ref.closestEquivalent} ${ref.difference}`,
    });
  }
  // The parser has to have read the whole statement: an empty flag list is not enough.
  if (!parsed?.ok || flags.length > 0) return needsReview(source, flags);

  return {
    source, supported: true, loomSql: parsed.sql.trim(), verdict: 'auto-convertible',
    ...(parsed.conditions.length > 0 ? { conditions: parsed.conditions } : {}),
    flags: parsed.rewrites.map((construct) => ({
      construct, supported: true, reason: REWRITE_REASONS[construct] ?? 'Function rename to the Loom SQL (T-SQL) equivalent.',
    })),
  };
}

function needsReview(source: string, flags: SqlConstructFlag[]): SqlStatementResult {
  const verdict: MigrationVerdict = flags.some((f) => f.cannotMatch) ? 'cannot-match' : 'needs-review';
  return { source, supported: false, loomSql: null, flags, verdict };
}

/** T-SQL → Loom SQL: dialect-compatible, so it passes through verbatim unless flagged. */
function transpileTsql(rawMasked: string, spans: Span[]): SqlStatementResult {
  const source = unmask(rawMasked, spans).trim();
  const code = codeOnly(rawMasked, spans);
  const flags: SqlConstructFlag[] = [];
  const lead = classifyLead(code);
  if (lead.kind === 'unsupported') {
    flags.push({ construct: lead.construct || 'unsupported', supported: false, reason: lead.reason || 'Needs review.' });
  } else {
    for (const u of TSQL_UNSUPPORTED) {
      if (u.re.test(code)) flags.push({ construct: u.construct, supported: false, reason: u.reason });
    }
  }
  if (flags.length > 0) return needsReview(source, flags);
  flags.push({ construct: 'passthrough', supported: true, reason: 'T-SQL is dialect-compatible with the Synapse-serverless Loom SQL endpoint — carried over verbatim.' });
  return { source, supported: true, loomSql: source, flags, verdict: 'auto-convertible' };
}

// ── Public API ────────────────────────────────────────────────────────────────

/** The worst of a set of verdicts; an empty set is `needs-review`, never converted. */
function worstVerdict(verdicts: MigrationVerdict[]): MigrationVerdict {
  if (verdicts.includes('cannot-match')) return 'cannot-match';
  if (verdicts.length === 0 || verdicts.includes('needs-review')) return 'needs-review';
  return 'auto-convertible';
}

/**
 * Transpile a Snowflake / T-SQL source (one or many `;`-separated statements)
 * into Loom SQL. Every statement is classified independently; a statement with
 * any unsupported construct is flagged with the exact reason and its `loomSql`
 * stays `null` — never a fabricated translation.
 */
export function transpileSql(sql: string, dialect: SqlSourceDialect): SqlTranspileResult {
  const text = String(sql ?? '');
  const pieces = dialect === 'snowflake' ? splitSnowflake(text) : [];
  let statements = pieces.map((p) => transpileSnowflake(p, text, pieces.length === 1));
  if (dialect === 'tsql') {
    const { masked, spans } = maskLiterals(text);
    // A piece that is only whitespace / comments is not a statement.
    statements = masked.split(';').filter((p) => codeOnly(p, spans).trim() !== '').map((p) => transpileTsql(p.trim(), spans));
  }
  const needsReviewCount = statements.filter((s) => !s.supported).length;
  const cannotMatchCount = statements.filter((s) => s.verdict === 'cannot-match').length;
  const supported = statements.length > 0 && needsReviewCount === 0;
  // A `;` after a trailing `--` comment would be part of the comment.
  const ends = (i: number) => (pieces[i]?.tail.at(-1)?.kind === 'line' ? '\n;' : ';');
  const loomSql = supported
    ? statements.map((s, i) => s.loomSql + (i < statements.length - 1 ? `${ends(i)}\n\n` : '')).join('')
    : null;
  const verdict = worstVerdict(statements.map((s) => s.verdict));
  const conditions = [...new Map(statements.flatMap((s) => s.conditions ?? []).map((c) => [c.code, c])).values()];
  return {
    dialect, statements, supported, needsReviewCount, cannotMatchCount, verdict, loomSql,
    ...(supported && conditions.length > 0 ? { conditions } : {}),
  };
}
