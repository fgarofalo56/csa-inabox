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
 * SCOPE OF THE DIALECT: until `MATRIX-dialect.md` exists, what this module knows
 * about Snowflake SQL is the tables in THIS FILE and nothing else. Function
 * calls are checked against an allow list ({@link SAME_MEANING_FUNCTIONS}), so an
 * unlisted function is `needs-review`. Syntax is checked against deny lists, so
 * `auto-convertible` means "nothing in these tables matched", not "proved to run".
 * Text alone cannot show column types, so these are NOT detected: string
 * comparisons between two columns (Snowflake is case-sensitive, the serverless
 * default collation is not), string grouping / DISTINCT, date or string
 * arithmetic with `+`, integer overflow, and a column name that is a T-SQL
 * reserved word.
 *
 * Every statement also carries a {@link MigrationVerdict}. `cannot-match` is used
 * only where a numbered row of section 6 of
 * `PRPs/backlog/snowflake-parity/REFERENCE-2026-08-25-full-draft.md` covers it.
 *
 * PURE + dependency-light: string/regex only, plus the shared bracket-quoter
 * (@/lib/sql/quoting — never inline identifier quoting per the sql-quoting rule).
 * No Azure / Cosmos / React imports, so it unit-tests in isolation and runs in
 * the client editor's live diff and the server route with zero drift.
 */
import { bracket } from '@/lib/sql/quoting';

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
}

// ── Literal / comment masking (so detection never fires inside a string) ──────

/** Opaque placeholder sentinel — a control char that never appears in SQL. */
const MASK = String.fromCharCode(1);
const PLACEHOLDER = new RegExp(`${MASK}(\\d+)${MASK}`, 'g');

type SpanKind = 'string' | 'dollar' | 'ident' | 'comment' | 'slash-comment';

interface Span {
  text: string;
  kind: SpanKind;
  /** False when the input ended before the closing delimiter. */
  closed: boolean;
}

/** Replace every string, quoted identifier and comment with an opaque
 * placeholder, so detection, rewrites and `;` splitting only ever see real SQL
 * code. Snowflake also has `$$…$$` literals, `//` comments and backslash escapes. */
function maskLiterals(sql: string, dialect: SqlSourceDialect): { masked: string; spans: Span[] } {
  const snow = dialect === 'snowflake';
  const spans: Span[] = [];
  let out = '';
  let i = 0;
  const n = sql.length;
  const push = (end: number, kind: SpanKind, closed: boolean) => {
    out += `${MASK}${spans.length}${MASK}`;
    spans.push({ text: sql.slice(i, end), kind, closed });
    i = end;
  };
  while (i < n) {
    const ch = sql[i];
    const nx = sql[i + 1];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (snow && ch === "'" && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === ch && sql[j + 1] === ch) { j += 2; continue; }
        if (sql[j] === ch) { j += 1; closed = true; break; }
        j += 1;
      }
      push(Math.min(n, j), ch === "'" ? 'string' : 'ident', closed);
    } else if (snow && ch === '$' && nx === '$') {
      const end = sql.indexOf('$$', i + 2);
      push(end < 0 ? n : end + 2, 'dollar', end >= 0);
    } else if ((ch === '-' && nx === '-')
      // `file:///x` is not a comment, so `//` must follow a break.
      || (snow && ch === '/' && nx === '/' && (i === 0 || /[\s;,)]/.test(sql[i - 1])))) {
      let j = i + 2;
      while (j < n && sql[j] !== '\n') j += 1;
      push(j, ch === '/' ? 'slash-comment' : 'comment', true);
    } else if (ch === '/' && nx === '*') {
      const end = sql.indexOf('*/', i + 2);
      push(end < 0 ? n : end + 2, 'comment', end >= 0);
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

/** Code with literals reduced to stand-ins: strings → `''`, quoted identifiers →
 * `_qid_<name>`, comments → a space. T-SQL keeps quoted identifiers, so `"#tmp"` is seen. */
function codeOnly(masked: string, spans: Span[], dialect: SqlSourceDialect): string {
  return masked.replace(PLACEHOLDER, (_, d) => {
    const span = spans[Number(d)];
    if (span.kind === 'string' || span.kind === 'dollar') return "''";
    if (span.kind === 'ident') return dialect === 'snowflake' ? ` _qid_${span.text.slice(1, -1).replace(/\W/g, '_')} ` : span.text;
    return ' ';
  });
}

/** Split on `;`, keeping a Snowflake Scripting block (`BEGIN … END`, with or
 * without `DECLARE`) in one piece so its inner statements are never converted
 * on their own. A block whose end is not found swallows the rest of the input. */
function splitStatements(masked: string, spans: Span[], dialect: SqlSourceDialect): string[] {
  const parts = masked.split(';');
  const out: string[] = [];
  const code = (p: string) => codeOnly(p, spans, dialect).trim();
  const opensBlock = (c: string) =>
    /^DECLARE\b/i.test(c)
    || /^BEGIN\b(?!\s*$|\s+(TRANSACTION|WORK|NAME)\b)/i.test(c)
    || /^(CREATE|WITH)\b[\s\S]*\bPROCEDURE\b[\s\S]*\bAS\s+(BEGIN|DECLARE)\b/i.test(c);
  for (let i = 0; i < parts.length; i += 1) {
    let part = parts[i];
    if (dialect === 'snowflake' && opensBlock(code(part))) {
      while (i + 1 < parts.length) {
        i += 1;
        part += `;${parts[i]}`;
        if (/^END(\s+(?!(IF|FOR|LOOP|WHILE|REPEAT|CASE)\b)\w+)?$/i.test(code(parts[i]))) break;
      }
    }
    // A piece that is only whitespace / comments is not a statement.
    if (code(part) !== '') out.push(part.trim());
  }
  return out;
}

// ── Construct catalogs (the honest boundary of what we translate) ─────────────

/** Function rewrites that keep the meaning. `ISNULL` is NOT used for `NVL`: it
 * takes the first argument's type and can truncate. `LENGTH` has no rewrite:
 * `LEN` ignores trailing spaces. */
const SNOWFLAKE_RENAMES: Array<{ re: RegExp; to: string; label: string }> = [
  { re: /\bNVL\s*\(/gi, to: 'COALESCE(', label: 'NVL→COALESCE' },
  { re: /\bIFNULL\s*\(/gi, to: 'COALESCE(', label: 'IFNULL→COALESCE' },
  { re: /\bIFF\s*\(/gi, to: 'IIF(', label: 'IFF→IIF' },
];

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

/** Syntax that does not run, or means something else, on serverless T-SQL.
 * Checked on queries and view bodies. */
const SNOWFLAKE_QUERY_HAZARDS: Array<{ re: RegExp; construct: string; reason: string }> = [
  { re: /\bLIMIT\b|\bOFFSET\b|\bFETCH\s+(FIRST|NEXT)\b/i, construct: 'LIMIT/OFFSET', reason: 'LIMIT / OFFSET / FETCH is not valid serverless T-SQL in this form. Rewrite with TOP or ORDER BY … OFFSET and check which rows come back.' },
  { re: /\bORDER\s+BY\b/i, construct: 'ORDER BY', reason: 'Snowflake sorts NULLs last in ascending order, T-SQL sorts them first. A view also cannot keep ORDER BY without TOP.' },
  { re: /\bNULLS\s+(FIRST|LAST)\b/i, construct: 'NULLS FIRST/LAST', reason: 'T-SQL has no NULLS FIRST / NULLS LAST.' },
  { re: /\bI?LIKE\b|\bRLIKE\b|\bREGEXP\b/i, construct: 'pattern match', reason: 'Snowflake LIKE is case-sensitive and ILIKE / RLIKE / REGEXP do not exist in T-SQL. Serverless LIKE follows the collation.' },
  { re: /(<>|!=|<=|>=|(?<![-=])[<>]|=(?!>))\s*''|''\s*(<>|!=|<=|>=|[<>]|=(?!>))|\bIN\s*\(\s*''|\b(BETWEEN|WHEN)\s+''/i, construct: 'string comparison', reason: 'Snowflake compares strings case-sensitively and keeps trailing spaces. The serverless default collation is case-insensitive and ignores them.' },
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
  { re: /\bAS\s+(KEY|USER|PLAN|OPEN|FILE|PUBLIC|PERCENT|READ|RULE|SAVE|DUMP|LOAD|BACKUP|INDEX|IDENTITY)\b/i, construct: 'reserved alias', reason: 'This alias is a reserved word in T-SQL and needs brackets.' },
];

/** Functions with the same name and meaning on serverless T-SQL, at the listed
 * argument counts. `COUNT`/`MIN`/`MAX` over strings still follow the collation. */
export const SAME_MEANING_FUNCTIONS: Readonly<Record<string, number[]>> = {
  COUNT: [1], SUM: [1], MIN: [1], MAX: [1], COALESCE: [2, 3, 4, 5, 6, 7, 8], NULLIF: [2],
  ABS: [1], SIGN: [1], SQRT: [1], FLOOR: [1], ROUND: [2], UPPER: [1], LOWER: [1],
  TRIM: [1], LTRIM: [1], RTRIM: [1], LEFT: [2], RIGHT: [2], SUBSTRING: [3],
  YEAR: [1], MONTH: [1], DAY: [1],
  ROW_NUMBER: [0], RANK: [0], DENSE_RANK: [0], NTILE: [1], LAG: [1, 2, 3], LEAD: [1, 2, 3], FIRST_VALUE: [1],
  // Rewritten (see SNOWFLAKE_RENAMES); IFF is also checked for a predicate.
  NVL: [2], IFNULL: [2], IFF: [3],
  // Checked separately for the target type.
  CAST: [1],
};

/** Why a common function is not on the list. */
const FUNCTION_REASONS: Readonly<Record<string, string>> = {
  LENGTH: 'T-SQL LEN ignores trailing spaces and Snowflake LENGTH counts them, so LEN is not an exact rename.',
  LEN: 'T-SQL LEN ignores trailing spaces; Snowflake LEN counts them.',
  AVG: 'T-SQL AVG of an integer column returns an integer; Snowflake returns a decimal.',
  CONCAT: 'Snowflake CONCAT returns NULL if any argument is NULL; T-SQL treats NULL as an empty string.',
  REPLACE: 'T-SQL REPLACE follows the collation (case-insensitive by default); Snowflake is case-sensitive.',
  DATEADD: 'DATEADD differs in unit names and result type between the two engines.',
  DATEDIFF: 'DATEDIFF differs in unit names, week start and overflow behaviour between the two engines.',
  DECODE: 'DECODE matches NULL to NULL; a CASE rewrite needs IS NULL for that.',
  ZEROIFNULL: 'ZEROIFNULL does not exist in T-SQL; check the result type of a COALESCE(x, 0) rewrite.',
  LAST_VALUE: 'The default window frame differs, so LAST_VALUE can return another row.',
  POWER: 'T-SQL POWER returns the type of its first argument and can round to zero.',
  ISNULL: 'T-SQL ISNULL takes the first argument’s type and can truncate the second.',
};

/** Words that may precede `(` without being a function call. */
const NOT_FUNCTIONS = new Set(('AS IN EXISTS OVER ON AND OR NOT SELECT FROM JOIN WHERE HAVING WITH UNION ALL ANY SOME BY VALUES '
  + 'CASE WHEN THEN ELSE END DISTINCT TOP APPLY GROUP INTERSECT EXCEPT BETWEEN LIKE IS VIEW USING INTO LATERAL').split(' '));

/** The text inside the parenthesis opened at `open`, split on top-level commas. */
function argsAt(code: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) { args.push(code.slice(from, i).trim()); break; }
    } else if (code[i] === ',' && depth === 1) { args.push(code.slice(from, i).trim()); from = i + 1; }
  }
  return args.length === 1 && args[0] === '' ? [] : args;
}

function functionHazards(code: string): SqlConstructFlag[] {
  const found = new Map<string, SqlConstructFlag>();
  const add = (construct: string, reason: string) => found.set(construct, { construct, supported: false, reason });

  for (const m of code.matchAll(/\bCAST\s*\(/gi)) {
    const inner = argsAt(code, m.index! + m[0].length - 1).join(',');
    const type = inner.split(/\bAS\b/i).pop()!.trim();
    if (!/^((DECIMAL|NUMERIC)\s*\(\s*\d+\s*(,\s*\d+\s*)?\)|DATE)$/i.test(type)) {
      add('CAST target type', `CAST to ${type || 'an unknown type'}: default length, rounding or truncation can differ. Only DECIMAL(p,s), NUMERIC(p,s) and DATE pass.`);
    }
  }

  // Column lists after a CTE name or a table alias are not calls.
  const scan = code
    .replace(/(\bWITH\b|,)\s*\w+\s*\([^()]*\)\s*AS\s*\(/gi, '$1 _cte_ AS (')
    .replace(/\bAS\s+\w+\s*\([^()]*\)/gi, ' ');

  for (const m of scan.matchAll(/((?:[A-Za-z_][\w$]*\s*\.\s*)*)([A-Za-z_][\w$]*)\s*\(/g)) {
    const qualified = m[1] !== '';
    const name = m[2].toUpperCase();
    if (!qualified && NOT_FUNCTIONS.has(name)) continue;
    // Already reported under its own construct name.
    if (!qualified && SNOWFLAKE_UNSUPPORTED.some((u) => u.re.test(`${name}(`))) continue;
    const args = argsAt(scan, m.index! + m[0].length - 1);
    const counts = qualified ? undefined : SAME_MEANING_FUNCTIONS[name];
    if (!counts) {
      add(`function ${name}`, (!qualified && FUNCTION_REASONS[name])
        || `${name}() is not on this file’s list of functions that behave the same on Synapse serverless.`);
    } else if (name !== 'CAST' && !counts.includes(args.length)) {
      add(`function ${name}`, `${name}() with ${args.length} argument(s) does not mean the same in T-SQL.`);
    } else if (name === 'IFF' && !/[=<>]|\b(IS|LIKE|IN|BETWEEN|EXISTS)\b/i.test(args[0])) {
      add('IFF on a boolean value', 'T-SQL IIF needs a comparison as its first argument, not a boolean column.');
    } else if (name === 'NULLIF' && args.some((a) => a === "''")) {
      add('string comparison', 'NULLIF against a string follows the collation, which ignores case on serverless.');
    } else if (name === 'SUBSTRING' && args[1].includes('-')) {
      add('function SUBSTRING', 'A negative start counts from the end in Snowflake and does not in T-SQL.');
    }
  }
  return [...found.values()];
}

/** Hazards that depend on the shape of a SELECT list. */
function selectListHazards(code: string): SqlConstructFlag[] {
  const flags: SqlConstructFlag[] = [];
  const aliases = new Set<string>();
  let comparison = false;
  for (const m of code.matchAll(/\bSELECT\b/gi)) {
    // The list runs to the first FROM / set operator at this depth.
    const start = m.index! + m[0].length;
    let depth = 0;
    let end = start;
    for (; end < code.length; end += 1) {
      if (code[end] === '(') depth += 1;
      else if (code[end] === ')') { if (depth === 0) break; depth -= 1; }
      else if (depth === 0 && !/\w/.test(code[end - 1]) && /^(FROM|WHERE|UNION|INTERSECT|EXCEPT)\b/i.test(code.slice(end, end + 10))) break;
    }
    const list = code.slice(start, end);
    for (const item of argsAt(`(${list})`, 0)) {
      const alias = item.match(/^([\s\S]*?)\s+AS\s+([A-Za-z_]\w*)$/i);
      // `a.name AS name` does not introduce a new name.
      if (alias && !new RegExp(`^(\\w+\\s*\\.\\s*)*${alias[2]}$`, 'i').test(alias[1].trim())) aliases.add(alias[2]);
    }
    let bare = list.replace(/\bCASE\b(?:(?!\bCASE\b)[\s\S])*?\bEND\b/gi, ' ');
    while (/\([^()]*\)/.test(bare)) bare = bare.replace(/\([^()]*\)/g, ' ');
    if (/[<>=]|\b(IS|IN|NOT|AND|OR|BETWEEN|EXISTS)\b/i.test(bare)) comparison = true;
  }
  if (comparison) {
    flags.push({ construct: 'boolean column', supported: false, reason: 'A condition in the SELECT list is a boolean value in Snowflake. T-SQL rejects it, or reads `a = b` as naming the column a.' });
  }
  const clauses = code.split(/\b(?=WHERE\b|GROUP\s+BY\b|HAVING\b)/i).slice(1).join(' ');
  for (const a of aliases) {
    if (new RegExp(`(?<![.\\w])${a}(?![\\w.(])`, 'i').test(clauses)) {
      flags.push({ construct: 'alias reuse', supported: false, reason: `Column alias "${a}" is used in WHERE / GROUP BY / HAVING. T-SQL cannot see a SELECT alias there.` });
    }
  }
  return flags;
}

/** The value of `KEY = value` where KEY is real code (quoted or bare value). */
function optionValue(masked: string, spans: Span[], key: string): string {
  const m = masked.match(new RegExp(`\\b${key}\\s*=\\s*(?:${MASK}(\\d+)${MASK}|([\\w-]+))`, 'i'));
  if (!m) return '';
  return (m[2] ?? spans[Number(m[1])].text.replace(/^'|'$/g, '')).toUpperCase();
}

/** Section 6 rows this statement falls under (Snowflake only). */
function cannotMatchRows(code: string, masked: string, spans: Span[]): number[] {
  const head = code.trim();
  const create = '^CREATE\\s+(OR\\s+(REPLACE|ALTER)\\s+)?((SECURE|TEMP|TEMPORARY|TRANSIENT)\\s+)*';
  const creates = (what: string) => new RegExp(create + what, 'i').test(head);
  const warehouse = optionValue(masked, spans, 'WAREHOUSE_TYPE');
  const hits: Array<[number, boolean]> = [
    [1, creates('ADAPTIVE\\s+WAREHOUSE\\b') || warehouse === 'ADAPTIVE'],
    [2, creates('(REPLICATION|FAILOVER)\\s+GROUP\\b')],
    [4, creates('PRIVACY\\s+POLICY\\b') || /\b(ADD|SET|WITH)\s+PRIVACY\s+POLICY\b/i.test(head)],
    [5, creates('SNOWFLAKE\\s*\\.\\s*\\w+\\s*\\.\\s*\\w+') || /\bINSTANCE\s+ROLE\b|\b\w+!\w+\s*\(/i.test(head)
      || /^GRANT\b[\s\S]*\b\w+!\w+/i.test(head)],
    [7, optionValue(masked, spans, 'PERIODIC_DATA_REKEYING') === 'TRUE'],
    [9, creates('AGGREGATE\\s+FUNCTION\\b') && /\bLANGUAGE\s+PYTHON\b/i.test(head)],
    [10, creates('FUNCTION\\b') && /\bMEMOIZABLE\b/i.test(head)],
    [12, warehouse === 'SNOWPARK-OPTIMIZED'],
    [13, optionValue(masked, spans, 'EXTERNAL_VOLUME') === 'SNOWFLAKE_MANAGED'],
    [15, creates('HYBRID\\s+TABLE\\b')],
    [16, /\bADD\s+SEARCH\s+OPTIMIZATION\b[\s\S]*\bSUBSTRING\s*\(/i.test(head)],
    [19, /^USE\s+SECONDARY\s+ROLES\s+ALL\b/i.test(head)],
    [21, /\bDATA_AGENT_RUN\s*\(/i.test(head) && /\bFROM\b/i.test(head)],
    [23, /\bGET_QUERY_OPERATOR_STATS\s*\(/i.test(head)],
    [24, /\bPARTITIONS_(SCANNED|TOTAL)\b/i.test(head) && /\b(QUERY_HISTORY|ACCOUNT_USAGE|INFORMATION_SCHEMA)\b/i.test(head)],
  ];
  return hits.filter(([, hit]) => hit).map(([row]) => row);
}

/** A view header with nothing T-SQL lacks: name, optional plain column list, AS. */
const PLAIN_VIEW_HEADER = /^CREATE\s+(OR\s+(REPLACE|ALTER)\s+)?VIEW\s+[A-Za-z_]\w*(\s*\.\s*[A-Za-z_]\w*)*(\s*\(\s*[A-Za-z_]\w*(\s*,\s*[A-Za-z_]\w*)*\s*\))?\s+AS\b/i;

/** View options reported by name, as well as by the header check. */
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

/** Requote Snowflake double-quoted identifiers as Loom bracket identifiers. */
function requoteIdentifiers(masked: string, spans: Span[]): string {
  return masked.replace(PLACEHOLDER, (all, d) => {
    const span = spans[Number(d)];
    return span.kind === 'ident' ? bracket(span.text.slice(1, -1).replace(/""/g, '"')) : all;
  });
}

/** Everything in one Snowflake statement that blocks a confident translation. */
function snowflakeBlockers(rawMasked: string, code: string, spans: Span[], lead: LeadClass): SqlConstructFlag[] {
  const flags: SqlConstructFlag[] = [];
  const add = (f: { construct: string; reason: string }) => flags.push({ construct: f.construct, supported: false, reason: f.reason });
  const own = [...rawMasked.matchAll(PLACEHOLDER)].map((m) => spans[Number(m[1])]);

  for (const u of SNOWFLAKE_UNSUPPORTED) if (u.re.test(code)) add(u);
  if (/^\s*CREATE\b/i.test(code)) for (const o of VIEW_OPTIONS) if (o.re.test(code)) add(o);
  if (own.some((p) => !p.closed)) add({ construct: 'unterminated literal', reason: 'A string, identifier or comment is not closed, so the statement cannot be read.' });
  if (lead.kind === 'unsupported') return flags;

  let body = code.trim();
  if (lead.kind === 'view') {
    const header = body.match(PLAIN_VIEW_HEADER);
    if (header) body = body.slice(header[0].length);
    else add({ construct: 'view options', reason: 'The view header has options (comment, column policy, IF NOT EXISTS, …) that T-SQL does not accept.' });
  }
  // The AND of `BETWEEN x AND y` does not start a condition.
  const conditions = body.replace(/(\bBETWEEN\s+\S+\s+)AND\b/gi, '$1..');
  for (const h of SNOWFLAKE_QUERY_HAZARDS) if (h.re.test(conditions)) add(h);
  flags.push(...functionHazards(body), ...selectListHazards(body));
  if (own.some((p) => p.kind === 'dollar')) add({ construct: 'dollar quoting', reason: '`$$` quoting is not valid T-SQL.' });
  if (own.some((p) => p.kind === 'slash-comment')) add({ construct: '// comment', reason: 'T-SQL does not accept `//` comments.' });
  if (own.some((p) => p.kind === 'string' && p.text.includes('\\'))) add({ construct: 'backslash escape', reason: 'Snowflake reads backslash escapes in strings; T-SQL keeps the backslash as text.' });
  return flags;
}

function transpileStatement(rawMasked: string, spans: Span[], dialect: SqlSourceDialect): SqlStatementResult {
  const source = unmask(rawMasked, spans).trim();
  const code = codeOnly(rawMasked, spans, dialect);
  const flags: SqlConstructFlag[] = [];

  const lead = classifyLead(code);
  if (lead.kind === 'unsupported') {
    flags.push({ construct: lead.construct || 'unsupported', supported: false, reason: lead.reason || 'Needs review.' });
  }

  // Collect every unsupported construct present (report them ALL in one pass).
  if (dialect === 'snowflake') {
    flags.push(...snowflakeBlockers(rawMasked, code, spans, lead));
    for (const row of cannotMatchRows(code, rawMasked, spans)) {
      const ref = CANNOT_MATCH_ROWS[row];
      flags.push({
        construct: ref.title, supported: false, cannotMatch: ref,
        reason: `Cannot match (section 6, row ${row}). Closest: ${ref.closestEquivalent} ${ref.difference}`,
      });
    }
  } else if (lead.kind !== 'unsupported') {
    for (const u of TSQL_UNSUPPORTED) {
      if (u.re.test(code)) flags.push({ construct: u.construct, supported: false, reason: u.reason });
    }
  }
  if (flags.length > 0) {
    const verdict: MigrationVerdict = flags.some((f) => f.cannotMatch) ? 'cannot-match' : 'needs-review';
    return { source, supported: false, loomSql: null, flags, verdict };
  }

  // Confident mechanical translation only.
  let out = rawMasked;
  if (dialect === 'snowflake') {
    for (const r of SNOWFLAKE_RENAMES) {
      const next = out.replace(r.re, r.to);
      if (next !== out) {
        out = next;
        flags.push({ construct: r.label, supported: true, reason: 'Function rename to the Loom SQL (T-SQL) equivalent.' });
      }
    }
    if (lead.kind === 'view' && /\bCREATE\s+OR\s+REPLACE\s+VIEW\b/i.test(out)) {
      out = out.replace(/\bCREATE\s+OR\s+REPLACE\s+VIEW\b/i, 'CREATE OR ALTER VIEW');
      flags.push({ construct: 'OR REPLACE→OR ALTER', supported: true, reason: 'Snowflake CREATE OR REPLACE VIEW → Synapse CREATE OR ALTER VIEW (idempotent redefine).' });
    }
    const requoted = requoteIdentifiers(out, spans);
    if (requoted !== out) {
      out = requoted;
      flags.push({ construct: 'identifiers', supported: true, reason: 'Double-quoted identifiers requoted as Loom bracket identifiers.' });
    }
  } else {
    // T-SQL → Loom SQL: dialect-compatible; passes through verbatim.
    flags.push({ construct: 'passthrough', supported: true, reason: 'T-SQL is dialect-compatible with the Synapse-serverless Loom SQL endpoint — carried over verbatim.' });
  }

  const loomSql = unmask(out, spans).trim();
  return { source, supported: true, loomSql, flags, verdict: 'auto-convertible' };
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
  const { masked, spans } = maskLiterals(String(sql ?? ''), dialect);
  const statements = splitStatements(masked, spans, dialect).map((p) => transpileStatement(p, spans, dialect));
  const needsReviewCount = statements.filter((s) => !s.supported).length;
  const cannotMatchCount = statements.filter((s) => s.verdict === 'cannot-match').length;
  const supported = statements.length > 0 && needsReviewCount === 0;
  const loomSql = supported ? statements.map((s) => s.loomSql).join(';\n\n') : null;
  const verdict = worstVerdict(statements.map((s) => s.verdict));
  return { dialect, statements, supported, needsReviewCount, cannotMatchCount, verdict, loomSql };
}
