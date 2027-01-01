/**
 * The subset of Snowflake SQL that Loom converts to Synapse-serverless T-SQL.
 *
 * {@link parseSubset} is the ONLY thing that permits a conversion. It reads the
 * whole token stream with a small recursive-descent parser; a statement converts
 * when every token was understood and no check raised an issue. Anything else is
 * `needs-review`, so a construct nobody thought of is rejected by default.
 *
 * GRAMMAR
 *   statement  := [CREATE [OR REPLACE|ALTER] VIEW [schema.]name [(cols)] AS] [WITH cte, …] query
 *   query      := term { UNION [ALL] term }          term := select | ( query )
 *   select     := SELECT [DISTINCT] items [FROM sources] [WHERE p] [GROUP BY e, …] [HAVING p]
 *   sources    := table or (query) alias, joined by `,` / CROSS JOIN / [INNER|LEFT|RIGHT|FULL] JOIN … ON p
 *   predicate  := AND / OR / NOT, comparisons, IN, BETWEEN, IS [NOT] NULL, EXISTS
 *   scalar     := + - *, CASE, CAST, listed functions, window functions, (query), columns, literals
 *
 * Scalars and predicates are different things here, as in T-SQL, so a bare
 * boolean column used as a condition cannot parse as one.
 *
 * NULL ORDER IN WINDOWS: Snowflake treats NULL as the highest value and T-SQL as
 * the lowest, so `ROW_NUMBER() OVER (ORDER BY ts DESC)` would number rows
 * differently as soon as one `ts` is NULL. Text cannot show whether a column is
 * nullable, and flagging every window would flag a very common, portable shape.
 * The order is therefore written out: a `CASE WHEN ts IS NULL …` sort key goes in
 * front. It is exact, and it leaves ties and frames alone. An explicit
 * NULLS FIRST / LAST gets the same treatment. (An account that changed
 * Snowflake's DEFAULT_NULL_ORDERING parameter is not visible in the text.)
 *
 * NOT VISIBLE IN TEXT, and so not detected: the type of a column. That covers
 * string columns compared, grouped or sorted under a case-insensitive collation,
 * date or string columns under `+`, boolean columns in SUM / MIN / MAX, integer
 * overflow, and decimal scale after `*`.
 *
 * PURE. Time is linear in the input: one pass to lex, one to parse, nesting
 * bounded by {@link MAX_DEPTH}, and no backtracking.
 */
import { bracket, nationalPrefix } from '@/lib/sql/quoting';

// ── Tokens ────────────────────────────────────────────────────────────────────

export interface SnowComment {
  text: string;
  kind: 'line' | 'slash' | 'block';
  closed: boolean;
}

export interface SnowToken {
  /** `bad` is text that is not a token in the dialect this file models. */
  kind: 'word' | 'ident' | 'string' | 'dollar' | 'number' | 'op' | 'bad';
  text: string;
  /** Upper-cased text of a `word` or `op`, else ''. */
  up: string;
  start: number;
  end: number;
  closed: boolean;
  /** Comments between the previous token and this one. */
  comments: SnowComment[];
}

const WORD = /[A-Za-z_][\w$]*/y;
const NUMBER = /(?:\d+(?:\.\d*)?|\.\d+)/y;
const RUN = /[\w$.]+/y;
const OPERATOR = /->>|\|>|<>|!=|<=|>=|=>|->|\|\||::|:=/y;

function matchAt(re: RegExp, s: string, i: number): string {
  re.lastIndex = i;
  return re.exec(s)?.[0] ?? '';
}

/** Lex Snowflake SQL. Never fails; comments after the last token come back as `tail`. */
export function lexSnowflake(sql: string): { tokens: SnowToken[]; tail: SnowComment[] } {
  const tokens: SnowToken[] = [];
  const n = sql.length;
  let comments: SnowComment[] = [];
  let i = 0;
  const push = (kind: SnowToken['kind'], end: number, closed = true) => {
    const text = sql.slice(i, end);
    tokens.push({ kind, text, up: kind === 'word' || kind === 'op' ? text.toUpperCase() : '', start: i, end, closed, comments });
    comments = [];
    i = end;
  };
  while (i < n) {
    const ch = sql[i];
    const two = sql.slice(i, i + 2);
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
    } else if (two === '--' || (two === '//' && (i === 0 || /[\s;,)]/.test(sql[i - 1])))) {
      // `file:///x` is not a comment, so `//` must follow a break.
      const nl = sql.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      comments.push({ text: sql.slice(i, end), kind: two === '--' ? 'line' : 'slash', closed: true });
      i = end;
    } else if (two === '/*') {
      const at = sql.indexOf('*/', i + 2);
      const end = at < 0 ? n : at + 2;
      comments.push({ text: sql.slice(i, end), kind: 'block', closed: at >= 0 });
      i = end;
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (ch === "'" && sql[j] === '\\') j += 2;
        else if (sql[j] !== ch) j += 1;
        else if (sql[j + 1] === ch) j += 2;
        else { j += 1; closed = true; break; }
      }
      push(ch === "'" ? 'string' : 'ident', Math.min(j, n), closed);
    } else if (two === '$$') {
      const at = sql.indexOf('$$', i + 2);
      push('dollar', at < 0 ? n : at + 2, at >= 0);
    } else if (/[A-Za-z_]/.test(ch)) {
      push('word', i + matchAt(WORD, sql, i).length);
    } else if (/\d/.test(ch) || (ch === '.' && /\d/.test(sql[i + 1] ?? ''))) {
      const num = matchAt(NUMBER, sql, i);
      // `1e5`, `0x1F`, `1a` and `1.2.3` are not plain numbers.
      const rest = matchAt(RUN, sql, i + num.length);
      push(rest ? 'bad' : 'number', i + num.length + rest.length);
    } else if (ch === '$') {
      push('bad', i + 1 + matchAt(RUN, sql, i + 1).length);
    } else {
      const op = matchAt(OPERATOR, sql, i);
      const size = op ? op.length : String.fromCodePoint(sql.codePointAt(i)!).length;
      push(op || /[-+*/%=<>(),.;:!@#&|^~?[\]{}]/.test(ch) ? 'op' : 'bad', i + size);
    }
  }
  return { tokens, tail: comments };
}

// ── Word lists ────────────────────────────────────────────────────────────────

const words = (s: string) => new Set(s.split(/\s+/));

/** Never a name when unquoted: Snowflake reserved words, plus words this grammar needs. */
const NEVER_NAMES = words(`ALL ALTER AND ANY AS BETWEEN BY CASE CAST CHECK COLUMN CONNECT CONNECTION CONSTRAINT CREATE
  CROSS CURRENT DATABASE DELETE DISTINCT DROP ELSE END EXCEPT EXISTS FALSE FOLLOWING FOR FROM FULL GRANT GROUP GSCLUSTER
  HAVING ILIKE IN INCREMENT INNER INSERT INTERSECT INTO IS ISSUE JOIN LATERAL LEFT LIKE LOCALTIME LOCALTIMESTAMP MINUS
  NATURAL NOT NULL OF ON OR ORDER ORGANIZATION QUALIFY REGEXP REVOKE RIGHT RLIKE ROW ROWS SAMPLE SCHEMA SELECT SET SOME
  START TABLE TABLESAMPLE THEN TO TRIGGER TRUE TRY_CAST UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHENEVER WHERE WITH`);

/** Usable as a column name, but a clause keyword where an alias without AS could stand. */
const NOT_BARE_ALIASES = words(`ANTI ASC ASOF AT BEFORE CHANGES COLLATE DESC DIRECTED EXCLUDE FETCH IGNORE INTERVAL LIMIT
  MATCH_CONDITION MATCH_RECOGNIZE NULLS OFFSET OUTER OVER PIVOT RENAME REPLACE RESAMPLE RESPECT SEMI UNPIVOT WINDOW WITHIN`);

/** T-SQL reserved words, and words T-SQL could read as a hint or a new statement. Written in brackets. */
const BRACKETED = new Set([...NOT_BARE_ALIASES, ...words(`ADD APPLY AUTHORIZATION BACKUP BEGIN BREAK BROWSE BULK CASCADE
  CHECKPOINT CLOSE CLUSTERED COALESCE COMMIT COMPUTE CONTAINS CONTAINSTABLE CONTINUE CONVERT CURSOR DBCC DEALLOCATE
  DECLARE DEFAULT DENY DISABLE DISK DISTRIBUTED DOUBLE DUMP ENABLE ERRLVL ESCAPE EXEC EXECUTE EXIT EXTERNAL FILE FILLFACTOR
  FOREIGN FREETEXT FREETEXTTABLE FUNCTION GO GOTO HASH HOLDLOCK IDENTITY IDENTITY_INSERT IDENTITYCOL IF INDEX KEY KILL
  LINENO LOAD LOOP MERGE NATIONAL NOCHECK NONCLUSTERED NULLIF OFF OFFSETS OPEN OPENDATASOURCE OPENQUERY OPENROWSET OPENXML
  OPTION PERCENT PLAN PRECISION PRIMARY PRINT PROC PROCEDURE PUBLIC RAISERROR READ READTEXT RECONFIGURE REDISTRIBUTE REDUCE
  REFERENCES REMOTE REPLICATE REPLICATION RESTORE RESTRICT RETURN REVERT ROLLBACK ROWCOUNT ROWGUIDCOL RULE SAVE SECURITYAUDIT
  SEMANTICKEYPHRASETABLE SEMANTICSIMILARITYDETAILSTABLE SEMANTICSIMILARITYTABLE SESSION_USER SETUSER SHUTDOWN STATISTICS
  SYSTEM_USER TEXTSIZE THROW TOP TRAN TRANSACTION TRUNCATE TRY_CONVERT TSEQUAL UPDATETEXT USE USER VARYING WAITFOR WHILE
  WRITETEXT`)]);

/** Functions with the same name and meaning on serverless T-SQL, at the listed
 * argument counts. The parser also checks the arguments of several of them. */
export const SAME_MEANING_FUNCTIONS: Readonly<Record<string, number[]>> = {
  COUNT: [1], SUM: [1], MIN: [1], MAX: [1], COALESCE: [2, 3, 4, 5, 6, 7, 8], NULLIF: [2],
  ABS: [1], SIGN: [1], SQRT: [1], FLOOR: [1], ROUND: [2], UPPER: [1], LOWER: [1],
  TRIM: [1], LTRIM: [1], RTRIM: [1], LEFT: [2], RIGHT: [2], SUBSTRING: [3],
  YEAR: [1], MONTH: [1], DAY: [1],
  ROW_NUMBER: [0], RANK: [0], DENSE_RANK: [0], NTILE: [1], LAG: [1, 2, 3], LEAD: [1, 2, 3], FIRST_VALUE: [1],
  // Rewritten (see RENAMES); IFF also needs a predicate.
  NVL: [2], IFNULL: [2], IFF: [3],
  // Checked separately for the target type.
  CAST: [1],
};

/** Renames that keep the meaning. `ISNULL` is NOT used for `NVL`: it takes the
 * first argument's type and can truncate. `LENGTH` has no rename: `LEN` ignores
 * trailing spaces. */
const RENAMES: Readonly<Record<string, string>> = { NVL: 'COALESCE', IFNULL: 'COALESCE', IFF: 'IIF' };

const AGGREGATES = words('COUNT SUM MIN MAX');
const RANKING = words('ROW_NUMBER RANK DENSE_RANK NTILE LAG LEAD FIRST_VALUE');
const TEXT_FUNCTIONS = words('UPPER LOWER TRIM LTRIM RTRIM LEFT RIGHT SUBSTRING');
const NUMBER_FUNCTIONS = words('SUM ABS SIGN SQRT FLOOR ROUND');
const DATE_FUNCTIONS = words('YEAR MONTH DAY');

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

/** The issue for a function call that is not on the list. */
export function unlistedFunction(name: string, qualified: boolean): SubsetIssue {
  const known = !qualified && Object.hasOwn(FUNCTION_REASONS, name) ? FUNCTION_REASONS[name] : '';
  return {
    construct: `function ${name}`,
    reason: known || `${name}() is not on this file’s list of functions that behave the same on Synapse serverless.`,
  };
}

// ── Parser ────────────────────────────────────────────────────────────────────

export interface SubsetIssue { construct: string; reason: string }

export interface SubsetResult {
  /** True only when every token was parsed and no check raised an issue. */
  ok: boolean;
  isView: boolean;
  /** Empty exactly when `ok`. */
  issues: SubsetIssue[];
  /** Index of the token the parser stopped at, or -1 when it read them all. */
  stoppedAt: number;
  /** T-SQL text. Meaningful only when `ok`. */
  sql: string;
  /** Labels of the rewrites made in `sql`. */
  rewrites: string[];
}

/** Nesting of parentheses, CASE and subqueries this parser follows. */
const MAX_DEPTH = 64;
/** T-SQL limits. */
const MAX_SUBQUERIES = 32;
const MAX_CASE = 10;
const MAX_COLUMNS = 1024;
const MAX_NAME = 128;
const INT_MAX = 2147483647;

/** What the text shows about a value's type. `any` is a column: unknown. */
type ValueType = 'any' | 'num' | 'str' | 'date' | 'null';

interface Name { canon: string; lower: string }

interface Ref {
  qual?: Name;
  name: Name;
  clause: 'select' | 'from' | 'where' | 'group' | 'having';
  item: number;
  /** Only sources before this index are visible (an ON clause sees no later table). */
  limit: number;
  inAggregate: boolean;
  /** Came up from a subquery. */
  nested: boolean;
}

interface Scope {
  parent: Scope | null;
  sources: Map<string, { name: Name; index: number }>;
  sourceCount: number;
  refs: Ref[];
  clause: Ref['clause'];
  item: number;
  limit: number;
  aggregate: boolean;
}

interface Expr {
  predicate: boolean;
  type: ValueType;
  /** Depends on rows: mentions a column, or is COUNT(*). */
  column: boolean;
  aggregate: boolean;
  window: boolean;
  subquery: boolean;
  /** Set when the expression is one plain column reference. */
  ref?: Ref;
  /** Set when the expression is a constant integer. */
  int?: number;
  /** Set when the expression is one plain string literal. */
  text?: string;
  /** The whole expression is a parenthesized query. */
  isQuery?: boolean;
}

interface Column { star: boolean; name?: Name; type: ValueType }

interface QueryShape {
  columns: Column[];
  /** One `*` over one table, in every branch. */
  loneStar: boolean;
}

class Stop {
  constructor(readonly issue: SubsetIssue) {}
}

const COMPARISONS = words('= <> != < > <= >=');

class Parser {
  private at = 0;
  private depth = 0;
  private caseDepth = 0;
  private queryDepth = 0;
  private scope!: Scope;
  private isView = false;
  private readonly issues = new Map<string, SubsetIssue>();
  private readonly rewrites = new Set<string>();
  /** Token index → new text ('' drops the token). */
  private readonly replaced = new Map<number, string>();
  /** Token index → text inserted in front of it. */
  private readonly before = new Map<number, string>();
  private readonly ctes = new Map<string, Name>();
  /** One-part table names that did not match a CTE when they were read. */
  private readonly plainTables = new Set<string>();
  private readonly tables: Array<{ schema?: string; table: string }> = [];

  constructor(
    private readonly tokens: SnowToken[],
    private readonly sql: string,
    private readonly from: number,
    private readonly to: number,
  ) {}

  run(): SubsetResult {
    let stoppedAt = -1;
    try {
      this.statement();
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      stoppedAt = this.at;
      this.issue(e.issue.construct, e.issue.reason);
    }
    const issues = [...this.issues.values()];
    return {
      ok: stoppedAt < 0 && issues.length === 0,
      isView: this.isView,
      issues,
      stoppedAt,
      sql: this.render(0, this.tokens.length, this.from, this.to),
      rewrites: [...this.rewrites],
    };
  }

  // ── Token helpers ──

  private issue(construct: string, reason: string): void {
    this.issues.set(`${construct}\n${reason}`, { construct, reason });
  }

  private stop(construct = 'unsupported syntax', why = 'This syntax is outside the subset Loom converts automatically'): never {
    const t = this.tokens[this.at];
    const near = t ? `near \`${t.text.length > 40 ? `${t.text.slice(0, 40)}…` : t.text}\`` : 'at the end of the statement';
    throw new Stop({ construct, reason: `${why}, ${near}.` });
  }

  private is(up: string, ahead = 0): boolean {
    return this.tokens[this.at + ahead]?.up === up;
  }

  private accept(up: string): boolean {
    if (!this.is(up)) return false;
    this.at += 1;
    return true;
  }

  private expect(up: string): void {
    if (!this.accept(up)) this.stop();
  }

  private nest<T>(body: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) this.stop('deep nesting', `This statement nests more than ${MAX_DEPTH} levels deep`);
    const out = body();
    this.depth -= 1;
    return out;
  }

  /** Whether the next token can be a name. */
  private atName(bare: boolean): boolean {
    const t = this.tokens[this.at];
    if (!t) return false;
    if (t.kind === 'ident') return true;
    return t.kind === 'word' && !NEVER_NAMES.has(t.up) && !/^(CURRENT_|METADATA\$)/.test(t.up)
      && !(bare && NOT_BARE_ALIASES.has(t.up));
  }

  private name(bare = false): Name {
    if (!this.atName(bare)) this.stop();
    const t = this.tokens[this.at];
    let canon = t.up;
    if (t.kind === 'ident') {
      canon = t.text.slice(1, -1).replace(/""/g, '"');
      this.replaced.set(this.at, bracket(canon));
      this.rewrites.add('identifiers');
      if (canon === '' || canon.endsWith(' ')) this.issue('identifier', 'A name that is empty or ends with a space does not survive in T-SQL.');
    } else if (BRACKETED.has(t.up)) {
      this.replaced.set(this.at, bracket(t.text));
      this.rewrites.add('reserved words');
    }
    if (canon.length > MAX_NAME) this.issue('identifier', `A name is longer than the ${MAX_NAME} characters T-SQL allows.`);
    this.at += 1;
    return { canon, lower: canon.toLowerCase() };
  }

  /** A table, view, CTE or table-alias name. `#x` would be a temp table in T-SQL. */
  private objectName(bare = false): Name {
    const n = this.name(bare);
    if (n.canon.startsWith('#')) this.issue('identifier', 'A table name that starts with # is a temp table in T-SQL.');
    return n;
  }

  /** The names up to `)`; the `(` is already read. */
  private nameList(): Name[] {
    const out: Name[] = [];
    do out.push(this.name()); while (this.accept(','));
    this.expect(')');
    return out;
  }

  /** Tokens [a, b) as source text with the recorded rewrites applied. `compact`
   * turns every gap into one space, which also leaves comments out. */
  private render(a: number, b: number, from: number, to: number, compact = false): string {
    const out: string[] = [];
    let last = '';
    const put = (s: string) => { if (s) { out.push(s); last = s[s.length - 1]; } };
    let pos = from;
    for (let i = a; i < b; i += 1) {
      const t = this.tokens[i];
      const text = this.replaced.get(i) ?? t.text;
      const head = this.before.get(i) ?? '';
      const gap = this.sql.slice(pos, t.start);
      // A dropped token takes plain spacing with it, never a comment.
      if (text !== '' || t.comments.length > 0) put(compact && gap ? ' ' : gap);
      // `THEN'é'` must not become `THENN'é'`.
      if (/\w/.test(last) && /^\w/.test(head || text) && (head || text !== t.text)) put(' ');
      put(head);
      put(text);
      pos = t.end;
    }
    put(this.sql.slice(pos, to));
    return out.join('');
  }

  // ── Statement ──

  private statement(): void {
    let view: { schema?: Name; name: Name } | undefined;
    let list: Name[] | undefined;
    if (this.accept('CREATE')) {
      this.isView = true;
      try {
        if (this.accept('OR') && !this.accept('ALTER')) {
          if (!this.is('REPLACE')) this.stop();
          this.replaced.set(this.at, 'ALTER');
          this.rewrites.add('OR REPLACE→OR ALTER');
          this.at += 1;
        }
        this.expect('VIEW');
        const parts = [this.objectName()];
        while (this.accept('.')) parts.push(this.objectName());
        if (parts.length > 2) this.issue('view name', 'T-SQL does not allow a database name in CREATE VIEW. Use schema.view and run it in the target database.');
        view = { schema: parts[parts.length - 2], name: parts[parts.length - 1] };
        if (this.accept('(')) list = this.nameList();
        this.expect('AS');
      } catch (e) {
        if (!(e instanceof Stop)) throw e;
        this.stop('view options', 'The view header has options (comment, column policy, IF NOT EXISTS, …) that T-SQL does not accept');
      }
    }
    if (this.accept('WITH')) {
      do this.cte(); while (this.accept(','));
    }
    const shape = this.query(null, true);
    if (this.at < this.tokens.length) this.stop();
    if (!view) return;
    this.checkColumns(shape, 'a view', list, false);
    for (const t of this.tables) {
      if (t.table === view.name.lower && !this.ctes.has(t.table) && (!t.schema || !view.schema || t.schema === view.schema.lower)) {
        this.issue('view name', 'The view reads from an object with its own name.');
      }
    }
  }

  private cte(): void {
    const name = this.objectName();
    const list = this.accept('(') ? this.nameList() : undefined;
    this.expect('AS');
    this.expect('(');
    const shape = this.query(null, true);
    this.expect(')');
    this.checkColumns(shape, 'a CTE', list, true);
    // T-SQL reads a CTE that names itself as recursive.
    if (this.plainTables.has(name.lower)) this.issue('CTE name', `"${name.canon}" is used as a table name before or inside the CTE of that name.`);
    if (this.ctes.has(name.lower)) this.issue('CTE name', `Two CTEs are called "${name.canon}" once upper and lower case are treated as equal.`);
    this.ctes.set(name.lower, name);
  }

  /** T-SQL needs every column of a view, CTE or derived table named, once. */
  private checkColumns(shape: QueryShape, what: string, list: Name[] | undefined, strictStar: boolean): void {
    const stars = shape.columns.some((c) => c.star);
    if (list && !stars && list.length !== shape.columns.length) this.issue('column list', `The column list of ${what} does not match the number of columns selected.`);
    // Snowflake itself rejects a view with a repeated column, but lets a CTE have one.
    if (stars && strictStar && !shape.loneStar) this.issue('SELECT *', `\`*\` beside other columns or over a join in ${what} can repeat a column name, which T-SQL rejects.`);
    if (Math.max(list?.length ?? 0, shape.columns.length) > MAX_COLUMNS) this.issue('column list', `T-SQL allows at most ${MAX_COLUMNS} columns here.`);
    const seen = new Set<string>();
    for (const n of list ?? shape.columns.filter((c) => !c.star).map((c) => c.name)) {
      if (!n) this.issue('unnamed column', `T-SQL needs a name for every column of ${what}. Add an alias.`);
      else if (seen.has(n.lower)) this.issue('repeated column', `Two columns of ${what} are called "${n.canon}" once upper and lower case are treated as equal.`);
      else seen.add(n.lower);
    }
    if (shape.columns.some((c) => c.type === 'null')) this.issue('untyped NULL', 'A column that is only NULL becomes an integer in T-SQL and text in Snowflake. CAST it.');
  }

  // ── Queries ──

  /** `parens` allows the whole query to be wrapped in parentheses. */
  private query(parent: Scope | null, parens = false): QueryShape {
    this.queryDepth += 1;
    if (this.queryDepth > MAX_SUBQUERIES) this.stop('deep nesting', `T-SQL allows ${MAX_SUBQUERIES} levels of subquery; this statement has more`);
    const star = (s: QueryShape) => s.columns.some((c) => c.star);
    const text = (s: QueryShape) => s.columns.some((c) => c.type === 'str');
    const shape = this.term(parent, parens);
    let open = star(shape);
    let hasText = text(shape);
    while (this.accept('UNION')) {
      const all = this.accept('ALL');
      const next = this.term(parent, true);
      open ||= star(next);
      hasText ||= text(next);
      if (!open && shape.columns.length !== next.columns.length) {
        this.issue('UNION', 'The branches of this UNION do not have the same number of columns.');
        open = true;
      }
      if (!open) shape.columns = shape.columns.map((c, i) => ({ ...c, type: this.merge([c.type, next.columns[i].type], true) }));
      shape.loneStar &&= next.loneStar;
      if (!all && hasText) this.noText(['str']);
    }
    this.queryDepth -= 1;
    return shape;
  }

  private term(parent: Scope | null, parens: boolean): QueryShape {
    if (parens && this.accept('(')) {
      const shape = this.nest(() => this.query(parent, true));
      this.expect(')');
      return shape;
    }
    this.noWith();
    const outer = this.scope;
    const shape = this.nest(() => this.select(parent));
    this.scope = outer;
    return shape;
  }

  private noWith(): void {
    if (this.is('WITH')) this.stop('nested WITH', 'T-SQL allows WITH only at the start of the statement or view body');
  }

  private select(parent: Scope | null): QueryShape {
    this.expect('SELECT');
    const scope: Scope = {
      parent, sources: new Map(), sourceCount: 0, refs: [], clause: 'select', item: 0, limit: Infinity, aggregate: false,
    };
    this.scope = scope;
    const distinct = this.accept('DISTINCT');

    const columns: Column[] = [];
    const named: Array<{ name: Name; item: number; expr: Expr }> = [];
    do {
      scope.item = columns.length;
      if (this.accept('*')) {
        columns.push({ star: true, type: 'any' });
      } else if (this.is('.', 1) && this.is('*', 2)) {
        const qual = this.name();
        scope.refs.push(this.newRef({ canon: '*', lower: '*' }, qual));
        this.at += 2;
        columns.push({ star: true, type: 'any' });
      } else {
        const expr = this.scalar();
        let name = expr.ref?.name;
        if (this.accept('AS')) name = this.name();
        else if (this.atName(true)) name = this.name(true);
        if (name) named.push({ name, item: scope.item, expr });
        columns.push({ star: false, name, type: expr.type });
      }
    } while (this.accept(','));
    if (distinct) this.noText(columns.map((c) => c.type));

    if (this.accept('FROM')) {
      this.sources();
      if (this.accept('WHERE')) {
        scope.clause = 'where';
        this.plainCondition('WHERE');
      }
      if (this.accept('GROUP')) {
        this.expect('BY');
        this.groupBy();
      }
      if (this.accept('HAVING')) {
        const grouped = scope.clause === 'group';
        scope.clause = 'having';
        if (this.condition().window) this.issue('window function', 'A window function cannot be used in HAVING.');
        if (!grouped && !scope.aggregate) this.issue('HAVING', 'HAVING needs GROUP BY or an aggregate in T-SQL.');
      }
    }
    this.checkScope(scope, named, columns);
    return { columns, loneStar: columns.length === 1 && columns[0].star && scope.sourceCount === 1 };
  }

  private groupBy(): void {
    this.scope.clause = 'group';
    do {
      const e = this.scalar();
      if (!e.column) this.issue(e.int === undefined ? 'GROUP BY constant' : 'GROUP BY position', 'T-SQL cannot group by a column position or a constant.');
      if (e.aggregate || e.window || e.subquery) this.issue('GROUP BY expression', 'T-SQL cannot group by an aggregate, a window function or a subquery.');
      this.noText([e.type]);
    } while (this.accept(','));
  }

  private sources(): void {
    const scope = this.scope;
    scope.clause = 'from';
    this.source();
    let comma = false;
    let join = false;
    for (;;) {
      if (this.accept(',')) {
        comma = true;
        this.source();
        continue;
      }
      if (this.accept('CROSS')) {
        this.expect('JOIN');
        join = true;
        this.source();
        continue;
      }
      if (this.accept('LEFT') || this.accept('RIGHT') || this.accept('FULL')) {
        this.accept('OUTER');
        this.expect('JOIN');
      } else if (this.accept('INNER')) {
        this.expect('JOIN');
      } else if (!this.accept('JOIN')) {
        break;
      }
      join = true;
      this.source();
      if (this.accept('ON')) {
        scope.limit = scope.sourceCount;
        this.plainCondition('ON');
        scope.limit = Infinity;
      } else {
        this.issue('JOIN without ON', 'T-SQL needs an ON clause here. Use CROSS JOIN if every pair of rows is meant.');
      }
    }
    if (comma && join) this.issue('comma join', 'A comma beside JOIN: T-SQL joins first, so ON cannot see the table before the comma.');
  }

  private source(): void {
    const scope = this.scope;
    let exposed: Name | undefined;
    if (this.accept('(')) {
      this.noWith();
      const shape = this.query(null);
      this.expect(')');
      if (this.accept('AS')) exposed = this.objectName();
      else if (this.atName(true)) exposed = this.objectName(true);
      else this.issue('derived table alias', 'T-SQL needs an alias after a subquery in FROM.');
      const list = exposed && this.accept('(') ? this.nameList() : undefined;
      this.checkColumns(shape, 'a derived table', list, true);
    } else {
      const parts = [this.objectName()];
      while (this.accept('.')) parts.push(this.objectName());
      exposed = parts[parts.length - 1];
      this.table(parts);
      if (this.accept('AS')) exposed = this.objectName();
      else if (this.atName(true)) exposed = this.objectName(true);
    }
    if (exposed) {
      if (scope.sources.has(exposed.lower)) this.issue('table alias', `Two tables in one FROM are both called "${exposed.canon}". Give each its own alias.`);
      scope.sources.set(exposed.lower, { name: exposed, index: scope.sourceCount });
    }
    scope.sourceCount += 1;
  }

  private table(parts: Name[]): void {
    if (parts.length > 3) this.stop();
    const table = parts[parts.length - 1];
    const schema = parts[parts.length - 2];
    this.tables.push({ schema: schema?.lower, table: table.lower });
    if (parts.slice(0, -1).some((p) => ['information_schema', 'snowflake', 'sys'].includes(p.lower))) {
      this.issue('system catalog', 'Snowflake system views have no same-shape view on Synapse serverless.');
    }
    if (schema) return;
    const cte = this.ctes.get(table.lower);
    if (!cte) {
      this.plainTables.add(table.lower);
      if (table.lower === 'dual') this.issue('DUAL', 'T-SQL has no DUAL table. Leave out the FROM clause.');
    } else {
      this.sameCase(table, cte);
    }
  }

  private sameCase(a: Name, b: Name): void {
    if (a.canon !== b.canon) this.issue('identifier case', `"${a.canon}" and "${b.canon}" differ only by case, which T-SQL treats as the same name.`);
  }

  /** Name checks that need the whole SELECT. */
  private checkScope(scope: Scope, named: Array<{ name: Name; item: number; expr: Expr }>, columns: Column[]): void {
    const own = scope.refs.filter((r) => !r.nested);

    // Qualifiers: a table of this SELECT, else of an outer one.
    for (const r of scope.refs) {
      const src = r.qual && scope.sources.get(r.qual.lower);
      if (src && r.qual) {
        this.sameCase(r.qual, src.name);
        if (src.index >= r.limit) this.issue('join order', `An ON clause uses "${r.qual.canon}" before that table is joined.`);
      } else if (scope.parent) {
        // T-SQL runs an aggregate over outer columns in the outer query.
        if (r.qual && r.inAggregate) this.issue('outer aggregate', `An aggregate in a subquery uses "${r.qual.canon}" from the outer query.`);
        const up = scope.parent;
        up.refs.push({ ...r, clause: up.clause, item: up.item, limit: up.limit, inAggregate: false, nested: true });
      } else if (r.qual) {
        this.issue('unknown table', `"${r.qual.canon}" is not a table or alias this part of the statement can see.`);
      }
    }
    const complete = !this.tokens[this.at] || this.is(')') || this.is('UNION');
    if (complete && scope.sourceCount === 0 && (columns.some((c) => c.star) || (!scope.parent && own.length > 0))) {
      this.issue('missing FROM', 'A column is selected without a FROM clause.');
    }

    // Column names that Snowflake keeps apart and T-SQL does not.
    const spellings = new Map<string, { all: Map<string, Name>; bare: boolean; byTable: Map<string, Name> }>();
    for (const r of own) {
      const s = spellings.get(r.name.lower) ?? { all: new Map<string, Name>(), bare: false, byTable: new Map<string, Name>() };
      spellings.set(r.name.lower, s);
      const table = r.qual?.lower ?? '';
      this.sameCase(r.name, s.byTable.get(table) ?? r.name);
      s.byTable.set(table, r.name);
      s.all.set(r.name.canon, r.name);
      s.bare ||= !r.qual;
      if (s.bare && s.all.size > 1) this.sameCase(...([...s.all.values()].slice(0, 2) as [Name, Name]));
    }

    // Snowflake lets the rest of the SELECT use an alias; T-SQL does not. Where a
    // column has the alias's name, Snowflake clauses use the column, like T-SQL. That
    // is documented for clauses, so only WHERE, GROUP BY and aggregates count on it
    // here: reading `SUM(a) AS a, MAX(a)` the other way would nest two aggregates.
    const usedBy = new Map<number, Set<string>>();
    for (const r of own) {
      if (r.clause !== 'select' || r.qual) continue;
      if (!usedBy.has(r.item)) usedBy.set(r.item, new Set());
      usedBy.get(r.item)!.add(r.name.lower);
    }
    const aliases = new Map<string, { item: number; overColumn: boolean; aggregate: boolean }>();
    for (const { name, item, expr } of named) {
      const same = expr.ref?.name.lower === name.lower && (!expr.ref.qual || scope.sourceCount < 2);
      if (!same) aliases.set(name.lower, { item, overColumn: usedBy.get(item)?.has(name.lower) ?? false, aggregate: expr.aggregate });
    }
    for (const r of scope.refs) {
      const a = r.qual ? undefined : aliases.get(r.name.lower);
      if (!a || (r.clause === 'select' && r.item === a.item)) continue;
      if (a.overColumn && (r.clause === 'group' || r.clause === 'where' || (a.aggregate && r.inAggregate))) continue;
      this.issue('alias reuse', `"${r.name.canon}" is the name of a selected column and is used again in the same SELECT. T-SQL cannot see a SELECT alias there.`);
    }

    // Grouped queries.
    const keys = new Set(own.filter((r) => r.clause === 'group').map((r) => r.name.lower));
    if (keys.size === 0 && !scope.aggregate) return;
    if (columns.some((c) => c.star)) this.issue('SELECT *', '`*` cannot be used in a grouped query.');
    for (const r of own) {
      if ((r.clause === 'select' || r.clause === 'having') && !r.inAggregate && r.name.lower !== '*' && !keys.has(r.name.lower)) {
        this.issue('ungrouped column', `"${r.name.canon}" is neither grouped nor aggregated.`);
      }
    }
  }

  // ── Expression checks ──

  private newRef(name: Name, qual?: Name): Ref {
    const { clause, item, limit } = this.scope;
    return { qual, name, clause, item, limit, inAggregate: false, nested: false };
  }

  private needScalar(e: Expr): Expr {
    if (e.predicate) this.issue('boolean column', 'A condition is used as a value. T-SQL has no boolean values: it rejects this, or reads `a = b` in a SELECT list as naming the column a.');
    return e;
  }

  private needPredicate(e: Expr, construct = 'boolean predicate'): Expr {
    if (!e.predicate) this.issue(construct, 'A column or value used alone as a condition is not valid T-SQL. Compare it to a value.');
    return e;
  }

  private scalar(): Expr { return this.needScalar(this.expr()); }

  private condition(): Expr { return this.needPredicate(this.expr()); }

  private plainCondition(where: string): void {
    const e = this.condition();
    if (e.aggregate || e.window) this.issue(`aggregate in ${where}`, `An aggregate or window function cannot be used in ${where}.`);
  }

  /** Flag an operation that compares values, when one is known to be text. */
  private noText(types: ValueType[]): void {
    if (types.includes('str')) this.issue('string comparison', 'Snowflake compares strings case-sensitively and keeps trailing spaces. The serverless default collation is case-insensitive and ignores them.');
  }

  /** The common type of values that end up in one column. */
  private merge(types: ValueType[], allowNull = false): ValueType {
    const known = new Set(types.filter((t) => t !== 'any' && t !== 'null'));
    if (known.size > 1) this.issue('mixed types', 'Text, number and date values are mixed in one column. T-SQL converts them by its own order of types, and can fail.');
    if (known.size > 0) return [...known][0];
    if (types.includes('any')) return 'any';
    if (!allowNull) this.issue('untyped NULL', 'T-SQL needs at least one value here that is not a plain NULL.');
    return 'null';
  }

  private compare(a: Expr, b: Expr): void {
    this.needScalar(a);
    this.needScalar(b);
    const types = [a.type, b.type];
    this.noText(types);
    if (types.includes('num') && types.includes('date')) this.issue('mixed types', 'A date is compared with a number.');
  }

  private join(type: ValueType, predicate: boolean, parts: Expr[]): Expr {
    return {
      predicate, type,
      column: parts.some((p) => p.column), aggregate: parts.some((p) => p.aggregate),
      window: parts.some((p) => p.window), subquery: parts.some((p) => p.subquery),
    };
  }

  // ── Expressions ──

  private expr(): Expr { return this.nest(() => this.or()); }

  private or(): Expr {
    let left = this.and();
    while (this.accept('OR')) left = this.join('any', true, [this.needPredicate(left), this.needPredicate(this.and())]);
    return left;
  }

  private and(): Expr {
    let left = this.not();
    while (this.accept('AND')) left = this.join('any', true, [this.needPredicate(left), this.needPredicate(this.not())]);
    return left;
  }

  private not(): Expr {
    if (!this.accept('NOT')) return this.predicate();
    return this.join('any', true, [this.needPredicate(this.predicate())]);
  }

  private predicate(): Expr {
    const left = this.additive();
    if (COMPARISONS.has(this.tokens[this.at]?.up ?? '')) {
      this.at += 1;
      const right = this.additive();
      this.compare(left, right);
      return this.join('any', true, [left, right]);
    }
    if (this.accept('IS')) {
      this.accept('NOT');
      this.expect('NULL');
      return this.join('any', true, [this.needScalar(left)]);
    }
    if (this.is('NOT') && (this.is('IN', 1) || this.is('BETWEEN', 1))) this.at += 1;
    if (this.accept('BETWEEN')) {
      const low = this.additive();
      this.expect('AND');
      const high = this.additive();
      this.compare(left, low);
      this.compare(left, high);
      return this.join('any', true, [left, low, high]);
    }
    if (!this.accept('IN')) return left;
    this.expect('(');
    if (this.is('SELECT')) {
      const sub = this.subquery();
      this.compare(left, sub);
      return this.join('any', true, [left, sub]);
    }
    let all = this.needScalar(left);
    do {
      const item = this.expr();
      if (item.isQuery) this.issue('subquery in IN list', 'T-SQL can read a subquery inside an IN list as a set of rows.');
      this.compare(left, item);
      all = this.join('any', true, [all, item]);
    } while (this.accept(','));
    this.expect(')');
    return all;
  }

  private additive(): Expr {
    let left = this.multiplicative();
    while (this.is('+') || this.is('-')) {
      const op = this.tokens[this.at].up;
      this.at += 1;
      left = this.arithmetic(op, left, this.multiplicative());
    }
    return left;
  }

  private multiplicative(): Expr {
    let left = this.unary();
    while (this.is('*') || this.is('/') || this.is('%')) {
      const op = this.tokens[this.at].up;
      this.at += 1;
      if (op === '/') this.issue('division', 'T-SQL divides two integers to an integer; Snowflake returns a decimal. Check the operand types.');
      if (op === '%') this.issue('modulo', 'T-SQL % fails on float columns. Check the operand types.');
      left = this.arithmetic(op, left, this.unary());
    }
    return left;
  }

  private arithmetic(op: string, a: Expr, b: Expr): Expr {
    const types = [this.needScalar(a).type, this.needScalar(b).type];
    if (types.includes('str')) this.issue(op === '+' ? 'string +' : 'mixed types', 'Arithmetic on text: T-SQL `+` joins two strings, and Snowflake turns them into numbers.');
    if (types.includes('date')) this.issue('date arithmetic', 'Adding to or subtracting from a DATE is not valid T-SQL. Use DATEADD / DATEDIFF.');
    if (types.includes('null')) this.issue('untyped NULL', 'Arithmetic on a plain NULL needs review.');
    const out = this.join(types.includes('num') ? 'num' : 'any', false, [a, b]);
    if (a.int !== undefined && b.int !== undefined) {
      out.int = op === '+' ? a.int + b.int : op === '-' ? a.int - b.int : a.int * b.int;
      if (Math.abs(out.int) > INT_MAX) this.issue('integer overflow', 'This constant does not fit a T-SQL int, so the calculation fails there.');
    }
    return out;
  }

  private unary(): Expr {
    if (!this.accept('-')) return this.primary();
    const e = this.needScalar(this.primary());
    if (e.type !== 'num' && e.type !== 'any') this.issue('mixed types', 'A minus sign in front of a value that is not a number.');
    return { ...this.join(e.type, false, [e]), int: e.int === undefined ? undefined : -e.int };
  }

  private primary(): Expr {
    const t = this.tokens[this.at];
    if (!t) return this.stop();
    if (t.kind === 'number') {
      this.at += 1;
      if (t.text.replace('.', '').length > 38) this.issue('number literal', 'This number has more digits than a T-SQL decimal can hold.');
      return { ...this.join('num', false, []), int: /^\d{1,15}$/.test(t.text) ? Number(t.text) : undefined };
    }
    if (t.kind === 'string') {
      // Without N, characters outside the database code page can be lost.
      const prefix = nationalPrefix(t.text);
      if (prefix) {
        this.replaced.set(this.at, prefix + t.text);
        this.rewrites.add("'…'→N'…'");
      }
      this.at += 1;
      return { ...this.join('str', false, []), text: t.text.slice(1, -1) };
    }
    if (this.accept('(')) {
      if (this.is('SELECT')) return this.subquery();
      const e = this.expr();
      if (this.is(',')) this.stop('row value comparison', 'T-SQL cannot compare a row of columns, such as (a, b) IN (…)');
      this.expect(')');
      return { ...e, ref: undefined };
    }
    if (this.accept('NULL')) return this.join('null', false, []);
    if (this.accept('CASE')) return this.caseExpr();
    if (this.accept('EXISTS')) {
      this.expect('(');
      this.query(this.scope);
      this.expect(')');
      return { ...this.join('any', true, []), subquery: true };
    }
    if (t.kind === 'word' && this.is('(', 1)) {
      if (t.up === 'CAST') return this.cast();
      if (!NEVER_NAMES.has(t.up) || t.up === 'LEFT' || t.up === 'RIGHT') return this.call(t.up);
    }

    const parts = [this.name()];
    while (this.accept('.')) parts.push(this.name());
    if (this.accept('(')) {
      const fn = unlistedFunction(parts[parts.length - 1].canon, true);
      this.issue(fn.construct, fn.reason);
      return this.join('any', false, this.args());
    }
    if (parts.length > 2) this.stop('column name', 'A column written with more than a table name in front needs review');
    const ref = parts.length === 2 ? this.newRef(parts[1], parts[0]) : this.newRef(parts[0]);
    this.scope.refs.push(ref);
    return { ...this.join('any', false, []), column: true, ref };
  }

  /** A query used as one value, or as the set after IN. The `(` is already read. */
  private subquery(): Expr {
    const { columns } = this.query(this.scope);
    this.expect(')');
    if (columns.length !== 1 || columns[0].star) this.issue('subquery columns', 'A subquery used as a value or after IN must select exactly one named column.');
    return { ...this.join(columns[0].type, false, []), subquery: true, isQuery: true };
  }

  private deeperCase<T>(body: () => T): T {
    this.caseDepth += 1;
    if (this.caseDepth > MAX_CASE) this.issue('deep nesting', `T-SQL allows ${MAX_CASE} levels of nested CASE.`);
    const out = body();
    this.caseDepth -= 1;
    return out;
  }

  private caseExpr(): Expr {
    return this.deeperCase(() => {
      const operand = this.is('WHEN') ? undefined : this.scalar();
      const parts: Expr[] = operand ? [operand] : [];
      const results: ValueType[] = [];
      this.expect('WHEN');
      do {
        const when = operand ? this.expr() : this.condition();
        if (operand) this.compare(operand, when);
        this.expect('THEN');
        const then = this.scalar();
        results.push(then.type);
        parts.push(when, then);
      } while (this.accept('WHEN'));
      if (this.accept('ELSE')) {
        const other = this.scalar();
        results.push(other.type);
        parts.push(other);
      }
      this.expect('END');
      return this.join(this.merge(results), false, parts);
    });
  }

  private cast(): Expr {
    this.at += 2;
    const e = this.scalar();
    this.expect('AS');
    const from = this.at;
    const type = this.castType();
    if (!type) {
      // Read past the type, so the rest of the statement is still checked.
      this.at = from;
      for (let depth = 0; this.at < this.tokens.length && !(depth === 0 && this.is(')')); this.at += 1) {
        if (this.is('(')) depth += 1;
        else if (this.is(')')) depth -= 1;
      }
      this.issue('CAST target type', `CAST to ${this.tokens[from]?.text.slice(0, 40) || 'an unknown type'}: default length, rounding or truncation can differ. Only DECIMAL(p,s), NUMERIC(p,s) and DATE pass.`);
    } else if (type === 'date' && (e.type === 'num' || (e.type === 'str' && !/^\d{4}-\d{2}-\d{2}$/.test(e.text ?? '')))) {
      this.issue('CAST source value', 'Only a date column or a text in the form YYYY-MM-DD is read the same way by both engines.');
    } else if (type === 'num' && (e.type === 'str' || e.type === 'date')) {
      this.issue('CAST source value', 'Text and dates do not turn into numbers the same way in both engines.');
    }
    this.expect(')');
    return this.join(type ?? 'any', false, [e]);
  }

  /** DATE, DECIMAL(p[,s]) or NUMERIC(p[,s]) right before the closing `)`; else undefined. */
  private castType(): ValueType | undefined {
    if (this.accept('DATE')) return this.is(')') ? 'date' : undefined;
    if (!(this.accept('DECIMAL') || this.accept('NUMERIC')) || !this.accept('(')) return undefined;
    const digits = () => {
      const t = this.tokens[this.at];
      if (t?.kind !== 'number' || !/^\d{1,2}$/.test(t.text)) return NaN;
      this.at += 1;
      return Number(t.text);
    };
    const p = digits();
    const s = this.accept(',') ? digits() : 0;
    return p >= 1 && p <= 38 && s >= 0 && s <= p && this.accept(')') && this.is(')') ? 'num' : undefined;
  }

  /** Arguments up to and including the closing parenthesis. */
  private args(): Expr[] {
    const out: Expr[] = [];
    if (this.accept(')')) return out;
    do out.push(this.expr()); while (this.accept(','));
    this.expect(')');
    return out;
  }

  private call(name: string): Expr {
    const at = this.at;
    const scope = this.scope;
    const firstRef = scope.refs.length;
    const aggregate = AGGREGATES.has(name);
    const ranking = RANKING.has(name);
    const bad = (why: string) => this.issue(`function ${name}`, why);

    this.at += 2;
    const distinct = aggregate && this.accept('DISTINCT');
    const star = name === 'COUNT' && !distinct && this.accept('*');
    let args: Expr[] = [];
    if (star) this.expect(')');
    else args = name === 'IFF' ? this.deeperCase(() => this.args()) : this.args();
    const argRefs = scope.refs.length;
    const over = this.accept('OVER');
    const keys = over ? this.window(name, aggregate, ranking) : [];

    if (!Object.hasOwn(SAME_MEANING_FUNCTIONS, name)) {
      const fn = unlistedFunction(name, false);
      this.issue(fn.construct, fn.reason);
    } else if (!star && !SAME_MEANING_FUNCTIONS[name].includes(args.length)) {
      bad(`${name}() with ${args.length} argument(s) does not mean the same in T-SQL.`);
    }
    if (Object.hasOwn(RENAMES, name)) {
      this.replaced.set(at, RENAMES[name]);
      this.rewrites.add(`${name}→${RENAMES[name]}`);
    }
    args.forEach((a, i) => (name === 'IFF' && i === 0 ? this.needPredicate(a, 'IFF on a boolean value') : this.needScalar(a)));

    // Where the call may stand, and what it may contain.
    if (ranking && !over) bad(`${name}() needs an OVER clause.`);
    if (over && !ranking && !aggregate) this.issue('window function', `${name}() cannot be used with OVER here.`);
    if (aggregate || ranking) {
      if (distinct && over) this.issue('DISTINCT in a window', 'T-SQL does not allow DISTINCT in an aggregate with OVER.');
      if (args.some((a) => a.subquery)) bad(`T-SQL does not allow a subquery inside ${name}().`);
      if (args.some((a) => a.window || (!over && a.aggregate))) bad(`${name}() over another aggregate or window function needs review.`);
      if (distinct || name === 'MIN' || name === 'MAX') this.noText(args.map((a) => a.type));
    }
    if (aggregate && !over) {
      scope.aggregate = true;
      for (let i = firstRef; i < argRefs; i += 1) scope.refs[i].inAggregate = true;
    }

    const out = this.join(this.callType(name, args, star, bad), false, [...args, ...keys]);
    if (star) out.column = true;
    if (aggregate && !over) out.aggregate = true;
    if (over) out.window = true;
    return out;
  }

  /** Check the argument types and constants of a call, and give its result type. */
  private callType(name: string, args: Expr[], star: boolean, bad: (why: string) => void): ValueType {
    const [first, second, third] = args;
    const types = args.map((a) => a.type);
    const firstIs = (...ok: ValueType[]) => !first || ok.includes(first.type);
    const whole = (e: Expr | undefined, min: number) => e?.int !== undefined && e.int >= min;

    if (name === 'IFF') return this.merge(types.slice(1));
    if (['COALESCE', 'NVL', 'IFNULL', 'MIN', 'MAX', 'FIRST_VALUE'].includes(name)) return this.merge(types);
    if (name === 'NULLIF') {
      this.noText(types);
      if (!firstIs('any', 'num', 'date', 'str')) this.issue('untyped NULL', 'NULLIF needs a first value that is not a plain NULL.');
      return this.merge(types);
    }
    if (name === 'LAG' || name === 'LEAD') {
      if (second && !whole(second, 0)) bad(`${name}() passes only with a whole-number offset of 0 or more. A negative offset looks the other way in Snowflake and fails in T-SQL.`);
      return this.merge([first?.type ?? 'any', third?.type ?? 'null']);
    }
    if (TEXT_FUNCTIONS.has(name)) {
      if (!firstIs('any', 'str')) bad(`${name}() on a value that is not text formats it differently.`);
      if ((name === 'LEFT' || name === 'RIGHT') && !whole(second, 0)) bad(`${name}() passes only with a whole-number length. T-SQL fails on a negative one; Snowflake returns an empty string.`);
      if (name === 'SUBSTRING' && !(whole(second, 1) && whole(third, 0))) {
        bad('SUBSTRING() passes only with a whole-number start of 1 or more and a whole-number length. Snowflake reads start 0 as 1 and a negative start from the end; T-SQL does neither.');
      }
      return 'str';
    }
    if (NUMBER_FUNCTIONS.has(name)) {
      if (!firstIs('any', 'num')) bad(`${name}() on a value that is not a number needs review.`);
      if (name === 'ROUND' && first && !first.column) bad('ROUND() of a constant keeps the constant’s own precision in T-SQL and can overflow.');
      if (name === 'ROUND' && second?.int === undefined) bad('ROUND() passes only with a whole number of digits.');
      return 'num';
    }
    if (DATE_FUNCTIONS.has(name)) {
      if (!firstIs('any', 'date')) bad(`${name}() on a value that is not a date depends on the language setting.`);
      return 'num';
    }
    if (name === 'COUNT') {
      if (!star && !firstIs('any', 'num', 'str', 'date')) this.issue('untyped NULL', 'T-SQL cannot count a plain NULL.');
      return 'num';
    }
    if (name === 'NTILE' && !whole(first, 1)) bad('NTILE() passes only with a positive whole number.');
    return RANKING.has(name) ? 'num' : 'any';
  }

  /** `OVER` is already read. Returns the keys. */
  private window(name: string, aggregate: boolean, ranking: boolean): Expr[] {
    this.expect('(');
    const keys: Expr[] = [];
    const check = (e: Expr) => {
      if (e.window || e.subquery || !e.column) this.issue('window key', 'A PARTITION BY or ORDER BY key in OVER must use a column, and no subquery or other window function.');
      this.noText([e.type]);
      keys.push(e);
    };
    if (this.accept('PARTITION')) {
      this.expect('BY');
      do check(this.scalar()); while (this.accept(','));
    }
    const ordered = this.accept('ORDER');
    if (ordered) {
      this.expect('BY');
      const seen = new Set<string>();
      do {
        const key = this.orderKey(check);
        if (seen.has(key)) this.issue('window key', 'The same ORDER BY key appears twice in one OVER.');
        seen.add(key);
      } while (this.accept(','));
    } else if (ranking) {
      this.issue('window without ORDER BY', `T-SQL needs ORDER BY in the OVER clause of ${name}().`);
    }
    if (this.accept('ROWS')) {
      if (!ordered || !(aggregate || name === 'FIRST_VALUE')) this.issue('window frame', `A ROWS frame is not valid T-SQL for ${name}() here.`);
      this.expect('BETWEEN');
      if (!this.accept('UNBOUNDED')) {
        if (!/^\d{1,9}$/.test(this.tokens[this.at]?.text ?? '')) this.stop();
        this.at += 1;
      }
      this.expect('PRECEDING');
      this.expect('AND');
      if (this.accept('CURRENT')) {
        this.expect('ROW');
      } else {
        this.expect('UNBOUNDED');
        this.expect('FOLLOWING');
      }
    }
    this.expect(')');
    return keys;
  }

  /** One ORDER BY key in OVER, with its NULL order written out (see the file header). */
  private orderKey(check: (e: Expr) => void): string {
    const start = this.at;
    check(this.scalar());
    const key = this.render(start, this.at, this.tokens[start].start, this.tokens[this.at - 1].end, true);
    const desc = this.accept('DESC');
    if (!desc) this.accept('ASC');
    let nullsFirst = desc;
    if (this.is('NULLS')) {
      nullsFirst = this.is('FIRST', 1);
      if (!nullsFirst && !this.is('LAST', 1)) this.stop();
      this.replaced.set(this.at, '');
      this.replaced.set(this.at + 1, '');
      this.at += 2;
    }
    // On its own, T-SQL puts NULLs first ascending and last descending.
    if (nullsFirst === desc) {
      this.before.set(start, `CASE WHEN ${key} IS NULL THEN ${nullsFirst ? '0 ELSE 1' : '1 ELSE 0'} END, `);
      this.rewrites.add('NULL order in OVER');
    }
    return key;
  }
}

/** Parse one statement. `from` / `to` bound its text in `sql`, outer comments included. */
export function parseSubset(tokens: SnowToken[], sql: string, from: number, to: number): SubsetResult {
  return new Parser(tokens, sql, from, to).run();
}
