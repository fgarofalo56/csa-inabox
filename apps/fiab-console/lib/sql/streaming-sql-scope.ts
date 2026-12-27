/**
 * Which objects of the shared streaming engine one SQL statement names, for the
 * access check in `lib/api/streaming-sql-access.ts`.
 *
 * It reads the words of the statement and is strict: a statement it cannot
 * follow has a `problem` and no answer. Where it cannot tell whether a name is a
 * table, it counts it as one. The one exception is a query of the statement's own
 * WITH that is in scope there.
 *
 * `readQuery` also follows Databricks SQL (`databricks-sql-scope.ts`) and T-SQL
 * (`tsql-named-tables.ts`), each with its own tokens and {@link ReadDialect}.
 */

export interface StreamingScope {
  /** `create` and `drop` are of one materialized view. */
  kind: 'read' | 'create' | 'drop' | 'other';
  /** The view that is created or dropped. */
  name?: string;
  /** Objects the statement reads. */
  reads: string[];
  /** Why the statement cannot be checked. */
  problem?: string;
}

export interface Token { t: 'word' | 'quoted' | 'string' | 'number' | 'op'; v: string }

export class ScopeProblem extends Error {}
export const fail = (why: string): never => { throw new ScopeProblem(why); };

const TOKENS = /([ \t\r\n]+|--[^\n]*(?:\n|$))|([A-Za-z_][A-Za-z0-9_$]*)|"((?:[^"]|"")+)"|('(?:[^']|'')*')|(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)(?![A-Za-z0-9_.$])|([-+*/%<>=!~^&|#?@.,:()[\]])/y;

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  TOKENS.lastIndex = 0;
  while (TOKENS.lastIndex < sql.length) {
    const at = TOKENS.lastIndex;
    if (sql.startsWith('/*', at)) return fail('it contains a /* comment */');
    const m = TOKENS.exec(sql);
    if (!m) return fail(`it cannot follow the text at "${sql.slice(at, at + 12)}"`);
    if (m[2] !== undefined) {
      // U&"..", E'..' and the like: the letters change how the quotes are read.
      if (/^(["']|&["'])/.test(sql.slice(TOKENS.lastIndex, TOKENS.lastIndex + 2))) return fail(`quotes follow the word "${m[2]}" directly`);
      out.push({ t: 'word', v: m[2].toLowerCase() });
    } else if (m[3] !== undefined) {
      const name = m[3].replace(/""/g, '"');
      if (name !== name.trim()) return fail('a quoted name starts or ends with a space');
      out.push({ t: 'quoted', v: name });
    } else if (m[4] !== undefined) {
      if (m[4].includes("\\'")) return fail('it has a backslash before a quote');
      out.push({ t: 'string', v: m[4] });
    } else if (m[5] !== undefined) out.push({ t: 'number', v: m[5] });
    else if (m[6] !== undefined) out.push({ t: 'op', v: m[6] });
  }
  return out;
}

export const isWord = (t: Token | undefined, ...words: string[]) => t?.t === 'word' && words.includes(t.v);
export const isOp = (t: Token | undefined, v: string) => t?.t === 'op' && t.v === v;
export const isName = (t: Token | undefined) => t?.t === 'word' || t?.t === 'quoted';

/** The index of the `)` that closes the `(` at `open`. */
export function closing(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (isOp(tokens[i], '(')) depth += 1;
    if (isOp(tokens[i], ')')) { depth -= 1; if (!depth) return i; }
  }
  return fail('its parentheses do not match');
}

/** Names in the engine's own catalogs. */
export const SYSTEM_NAME = /^(pg|rw)_/i;

/** `name` or `public.name` at `i`, and the index after it. */
function objectName(tokens: Token[], i: number): { name: string; next: number } {
  const parts: string[] = [];
  let at = i;
  for (;;) {
    if (!isName(tokens[at])) return fail('a name is missing');
    parts.push(tokens[at].v);
    at += 1;
    if (!isOp(tokens[at], '.')) break;
    at += 1;
  }
  if (parts.length > 2 || (parts.length === 2 && parts[0] !== 'public')) return fail(`it names "${parts.join('.')}", which is in another schema`);
  const name = parts[parts.length - 1];
  // The engine looks these up in its own catalogs before the public schema.
  if (SYSTEM_NAME.test(name)) return fail(`it names "${name}", which is a name of the engine itself`);
  return { name, next: at };
}

/** Words that can stand before `(` without a call, then types with a length. */
const NO_CALL = new Set((
  'all and any array as between by case cube distinct else except exists filter from group having ilike in intersect is join '
  + 'lateral like limit not offset on or over rollup row select sets some then union using values when where '
  + 'bit char character dec decimal float numeric time timestamp timestamptz varchar varying'
).split(' '));
/** The functions a statement may call: each computes a value from its arguments. */
const FUNCTIONS = new Set((
  // Totals and windows.
  'approx_count_distinct approx_percentile array_agg avg bit_and bit_or bit_xor bool_and bool_or corr count covar_pop covar_samp every '
  + 'first_value grouping json_agg json_object_agg jsonb_agg jsonb_object_agg last_value max min mode percentile_cont percentile_disc '
  + 'stddev_pop stddev_samp string_agg sum var_pop var_samp dense_rank lag lead rank row_number '
  // Conditions, types and numbers.
  + 'cast try_cast coalesce greatest least nullif abs acos asin atan atan2 cbrt ceil ceiling cos cot degrees exp floor ln log log10 mod '
  + 'pow power radians round sign sin sqrt tan trunc width_bucket '
  // Text.
  + 'ascii bit_length btrim char_length character_length chr concat concat_ws convert_from convert_to decode encode format initcap left '
  + 'length lower lpad ltrim md5 octet_length overlay position regexp_count regexp_match regexp_matches regexp_replace regexp_split_to_array '
  + 'repeat replace reverse right rpad rtrim sha1 sha224 sha256 sha384 sha512 split_part starts_with strpos substr substring to_char '
  + 'to_hex to_number translate trim upper '
  // Dates and times.
  + 'date_bin date_part date_trunc extract make_date make_time make_timestamp now proctime to_date to_timestamp '
  // JSON and arrays.
  + 'array_append array_cat array_contains array_distinct array_join array_length array_max array_min array_position array_prepend '
  + 'array_remove array_sort array_sum array_to_string cardinality generate_series json_array_length json_build_array json_build_object '
  + 'json_extract_path json_extract_path_text json_typeof jsonb_array_length jsonb_build_array jsonb_build_object jsonb_extract_path '
  + 'jsonb_extract_path_text jsonb_typeof string_to_array to_jsonb unnest'
).split(' '));

/** The name at `i` stands before a `(`: refuse a call of a function that is not in the list. */
function checkCall(tokens: Token[], i: number): void {
  const { t, v } = tokens[i];
  // `AS t(a, b)` names columns, and `CAST(x AS text(5))` a type.
  if (isWord(tokens[i - 1], 'as')) return;
  if (t === 'word' && !isOp(tokens[i - 1], '.') && (NO_CALL.has(v) || FUNCTIONS.has(v))) return;
  fail(`it calls the function "${v}", which is not on Loom's list`);
}

/** Functions in the place of a table. The first argument of a window function is a table. */
const WINDOW_FUNCTIONS = new Set(['tumble', 'hop']);
const TABLE_FUNCTIONS = new Set(['generate_series', 'jsonb_array_elements', 'unnest']);
/** `f(a FROM b)`: here FROM names a value. */
const FROM_ARGUMENT = new Set(['extract', 'trim', 'substring', 'overlay']);

/** One pair of parentheses. `table`: a table name comes next. `inFrom`: after a comma, one does. `windows`: in a WINDOW clause. */
interface Level { inFrom: boolean; table: boolean; fn?: string; windows?: boolean }

/** What differs between SQL dialects where a query names tables. */
export interface ReadDialect {
  /** The table name at `i`, and the index after it. */
  objectName(tokens: Token[], i: number): { name: string; next: number };
  /** Functions in the place of a table that read no object. */
  tableFunctions: ReadonlySet<string>;
  /** Fails for the call at `i` when it can do more than compute a value. */
  checkCall(tokens: Token[], i: number, isTable: boolean): void;
  /** Functions whose first argument is a table. */
  windowFunctions: ReadonlySet<string>;
  /** `TABLE t` is a query of the table t, and `FROM ONLY t` reads t. */
  postgres: boolean;
  /** It has `LATERAL VIEW f(..) name AS a, b`. */
  lateralView: boolean;
  /** Words that combine two queries. */
  combine: readonly string[];
}

const STREAMING: ReadDialect = {
  objectName,
  tableFunctions: TABLE_FUNCTIONS,
  checkCall: (tokens, i, isTable) => { if (!isTable) checkCall(tokens, i); },
  windowFunctions: WINDOW_FUNCTIONS,
  postgres: true,
  lateralView: false,
  combine: ['union', 'intersect', 'except'],
};

/**
 * True when the word at `i` ends the tables of a FROM. Words such as WHERE, HAVING and
 * LIMIT do not: they can also be names, after which a comma still separates tables.
 */
const endsFrom = (tokens: Token[], i: number) => isWord(tokens[i], 'group', 'order', 'sort', 'cluster', 'distribute') && isWord(tokens[i + 1], 'by');

/**
 * The index of the query that the word at `i`, such as UNION, adds to the one
 * before it, or undefined when that word is a name. A form that can be read both
 * ways is refused, because after a name a comma still separates tables.
 */
function combinedQuery(tokens: Token[], i: number, combine: readonly string[]): number | undefined {
  let at = i + 1;
  if (isWord(tokens[at], 'all', 'distinct')) at += 1;
  if (isWord(tokens[at], 'by') && isWord(tokens[at + 1], 'name')) at += 2;
  const query = isWord(tokens[at], 'select', 'values');
  if (!query && !isOp(tokens[at], '(')) return at === i + 1 ? undefined : fail(`it is not clear what "${tokens[i].v}" means`);
  if (isWord(tokens[i - 1], 'as')) return fail(`it uses "${tokens[i].v}" as a name`);
  if (query) return !tokens[at + 1] || isOp(tokens[at + 1], ',') ? fail(`it is not clear what "${tokens[i].v}" means`) : at;
  const after = closing(tokens, at) + 1;
  const ends = !tokens[after] || isOp(tokens[after], ')') || isWord(tokens[after], ...combine, 'limit', 'offset', 'for', 'option') || endsFrom(tokens, after);
  const inner = isOp(tokens[at + 1], '(') || isWord(tokens[at + 1], 'select', 'with', 'values', 'from');
  return ends && inner ? at : fail(`it is not clear what "${tokens[i].v}" means`);
}

/** The index after `LATERAL VIEW [OUTER] f(..) [name] [AS a, b]` at `i`, whose commas separate columns, not tables. */
function lateralView(tokens: Token[], i: number): number {
  let at = isWord(tokens[i + 2], 'outer') ? i + 3 : i + 2;
  if (!isName(tokens[at]) || !isOp(tokens[at + 1], '(')) return fail('it has LATERAL VIEW without a function');
  at = closing(tokens, at + 1) + 1;
  if (isName(tokens[at]) && isWord(tokens[at + 1], 'as')) at += 1;
  if (!isWord(tokens[at], 'as') || !isName(tokens[at + 1])) return at;
  at += 2;
  while (isOp(tokens[at], ',') && isName(tokens[at + 1]) && !isOp(tokens[at + 2], '.') && !isOp(tokens[at + 2], '(')) at += 2;
  return at;
}

/** The index of the last token of `VALUES (..), (..)` at `i`. A row holds constants and calls, so no name of a table. */
function inlineRows(tokens: Token[], i: number, dialect: ReadDialect): number {
  let at = i;
  do {
    const end = closing(tokens, at + 1);
    for (let k = at + 2; k < end; k += 1) {
      if (!isName(tokens[k])) continue;
      if (isOp(tokens[k + 1], '(')) dialect.checkCall(tokens, k, false);
      else if (!isWord(tokens[k], 'null', 'true', 'false', 'as') && !isWord(tokens[k - 1], 'as')
        && !(isWord(tokens[k], 'date', 'timestamp') && tokens[k + 1]?.t === 'string')) return fail('its VALUES have more than constants');
    }
    at = end;
    if (!isOp(tokens[at + 1], ',') || !isOp(tokens[at + 2], '(')) return at;
    at += 1;
  } while (at < tokens.length);
  return at;
}

/** Add the objects a query reads to `reads`. `outer` are the WITH queries in scope. */
export function readQuery(tokens: Token[], outer: ReadonlySet<string>, reads: Set<string>, dialect: ReadDialect = STREAMING): void {
  const ctes = new Set(outer);
  let i = 0;
  if (isWord(tokens[0], 'with')) {
    i = isWord(tokens[1], 'recursive') ? 2 : 1;
    for (;;) {
      if (!isName(tokens[i])) return fail('a WITH query has no name');
      const cte = tokens[i].v;
      i += 1;
      if (isOp(tokens[i], '(')) i = closing(tokens, i) + 1;
      if (!isWord(tokens[i], 'as') || !isOp(tokens[i + 1], '(')) return fail('a WITH query is not in the form name AS (query)');
      const end = closing(tokens, i + 1);
      readQuery(tokens.slice(i + 2, end), ctes, reads, dialect);
      // In scope only for what follows: before this, the name is that of an object.
      ctes.add(cte);
      i = end + 1;
      if (!isOp(tokens[i], ',')) break;
      i += 1;
    }
  }
  if (!isWord(tokens[i], 'select', 'values') && !isOp(tokens[i], '(')) return fail('it is not a SELECT');

  const start = i;
  const levels: Level[] = [{ inFrom: false, table: false }];
  let columnsUntil = 0;
  for (; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const level = levels[levels.length - 1];
    if (isOp(tok, '(')) {
      const wasTable = level.table;
      level.table = false;
      if (isWord(tokens[i + 1], 'select', 'with', 'values')) {
        const end = closing(tokens, i);
        readQuery(tokens.slice(i + 1, end), ctes, reads, dialect);
        i = end;
        continue;
      }
      const before = tokens[i - 1];
      levels.push({ inFrom: wasTable, table: wasTable, fn: !wasTable && before?.t === 'word' ? before.v : undefined });
      continue;
    }
    if (isOp(tok, ')')) {
      if (level.table || levels.length === 1) return fail('its parentheses do not match');
      levels.pop();
      continue;
    }
    if (isOp(tok, ',')) {
      if (level.table) return fail('a table name is missing');
      const column = i < columnsUntil || (level.windows && isName(tokens[i + 1]) && isWord(tokens[i + 2], 'as') && isOp(tokens[i + 3], '('));
      level.table = level.inFrom && !column;
      continue;
    }
    if (isName(tok) && isOp(tokens[i + 1], '(')) dialect.checkCall(tokens, i, level.table);
    // After a dot, any word is a name.
    if (tok.t === 'word' && !isOp(tokens[i - 1], '.')) {
      if (tok.v === 'into') return fail('it has INTO');
      if (tok.v === 'table' && !dialect.postgres) return fail('it has TABLE');
      if (level.table && (tok.v === 'from' || tok.v === 'join' || tok.v === 'table')) return fail('a table name is missing');
      if (tok.v === 'using' && tokens[i + 1]?.t === 'string') return fail('it runs a script');
      if (tok.v === 'select' && i !== start && (level.inFrom || !isWord(tokens[i - 1], ...dialect.combine, 'all', 'distinct', 'name'))) return fail('it has a second SELECT');
      if (level.inFrom && !level.table && dialect.combine.includes(tok.v)) {
        const next = combinedQuery(tokens, i, dialect.combine);
        if (next === undefined) continue;
        level.inFrom = false;
        level.windows = false;
        i = isOp(tokens[next], '(') ? next - 1 : next;
        continue;
      }
      if (!level.table && tok.v === 'lateral' && isWord(tokens[i + 1], 'view')) {
        if (!dialect.lateralView) return fail('it has LATERAL VIEW');
        columnsUntil = lateralView(tokens, i);
        continue;
      }
      if (level.inFrom && !level.table && tok.v === 'window' && isName(tokens[i + 1]) && isWord(tokens[i + 2], 'as') && isOp(tokens[i + 3], '(')) { level.windows = true; continue; }
      if (level.table && tok.v === 'values' && isOp(tokens[i + 1], '(')) {
        i = inlineRows(tokens, i, dialect);
        level.table = false;
        continue;
      }
      if (dialect.postgres && tok.v === 'only' && level.table && !isOp(tokens[i + 1], '.')) return fail('it has ONLY');
      if (tok.v === 'apply' && isWord(tokens[i - 1], 'cross', 'outer')) { level.inFrom = true; level.table = true; continue; }
      if (level.table && tok.v === 'lateral') {
        if (isOp(tokens[i + 1], '(') || (isName(tokens[i + 1]) && isOp(tokens[i + 2], '('))) continue;
        return fail('it has LATERAL without a query or a function');
      }
      if (tok.v === 'from') {
        if (FROM_ARGUMENT.has(level.fn ?? '')) continue;
        level.inFrom = true;
        level.table = true;
        continue;
      }
      if (tok.v === 'join') { level.inFrom = true; level.table = true; continue; }
      if (tok.v === 'table') { level.table = true; continue; }
      if (endsFrom(tokens, i)) {
        if (level.table) return fail('a table name is missing');
        level.inFrom = false;
        continue;
      }
    }
    if (!level.table) continue;
    if (!isName(tok)) return fail('a table name is missing');
    level.table = false;
    if (isOp(tokens[i + 1], '(')) {
      const args = closing(tokens, i + 1);
      if (tokens.slice(i + 2, args).some((x) => isWord(x, 'select', 'with', 'values', 'table'))) return fail(`${tok.v} contains a query`);
      for (let k = i + 2; k < args; k += 1) {
        if (isName(tokens[k]) && isOp(tokens[k + 1], '(')) dialect.checkCall(tokens, k, false);
      }
      if (tok.t === 'word' && dialect.windowFunctions.has(tok.v)) {
        const first = objectName(tokens, i + 2);
        if (!isOp(tokens[first.next], ',')) return fail(`${tok.v} has no table`);
        if (first.next !== i + 3 || !ctes.has(first.name)) reads.add(first.name);
      } else if (tok.t !== 'word' || !dialect.tableFunctions.has(tok.v)) return fail(`it reads from the function "${tok.v}"`);
      i = args;
      continue;
    }
    const object = dialect.objectName(tokens, i);
    if (isOp(tokens[object.next], '(')) return fail(`it calls the function "${object.name}"`);
    if (isName(tokens[object.next]) && isOp(tokens[object.next + 1], '.')) return fail(`it is not clear what follows "${object.name}"`);
    if (object.next !== i + 1 || !ctes.has(object.name)) reads.add(object.name);
    i = object.next - 1;
  }
  if (levels.length > 1 || levels[0].table) fail('it is not complete');
}

const LISTS = new Set(['tables', 'views', 'materialized views', 'sources', 'sinks']);
const OBJECT_KINDS = /^(materialized view|view|table|source|sink)$/;

function statementScope(tokens: Token[]): StreamingScope {
  const [first, second, third] = tokens;
  const words = (from: number, to: number) => tokens.slice(from, to).map((t) => (t.t === 'word' ? t.v : '?')).join(' ');
  const only = (at: number): StreamingScope => {
    const o = objectName(tokens, at);
    return o.next === tokens.length ? { kind: 'read', reads: [o.name] } : fail('it is not one of the known forms');
  };
  if (isWord(first, 'explain')) {
    const inner = statementScope(tokens.slice(isOp(second, '(') ? closing(tokens, 1) + 1 : 1));
    return inner.kind === 'drop' ? fail('it is not one of the known forms') : { kind: 'read', reads: inner.reads };
  }
  if (isWord(first, 'describe', 'desc')) return only(1);
  if (isWord(first, 'show')) {
    if (LISTS.has(words(1, tokens.length))) return { kind: 'read', reads: [] };
    if (isWord(second, 'columns') && isWord(third, 'from')) return only(3);
    const at = isWord(third, 'materialized') ? 4 : 3;
    if (isWord(second, 'create') && OBJECT_KINDS.test(words(2, at))) return only(at);
    return fail('it is not one of the known forms');
  }
  if (isWord(first, 'create', 'drop') && isWord(second, 'materialized') && isWord(third, 'view')) {
    const checked = isWord(tokens[3], 'if');
    if (isWord(first, 'drop')) {
      const at = objectName(tokens, checked && isWord(tokens[4], 'exists') ? 5 : 3);
      return at.next === tokens.length ? { kind: 'drop', name: at.name, reads: [] } : fail('it drops more than one object');
    }
    if (checked) return fail('it has IF NOT EXISTS, so Loom cannot tell whether the view is new');
    const at = objectName(tokens, 3);
    let i = at.next;
    if (isOp(tokens[i], '(')) {
      const end = closing(tokens, i);
      if (!tokens.slice(i + 1, end).every((t) => isName(t) || isOp(t, ','))) return fail('its list of columns has more than names');
      i = end + 1;
    }
    if (isWord(tokens[i], 'with') && isOp(tokens[i + 1], '(')) i = closing(tokens, i + 1) + 1;
    if (!isWord(tokens[i], 'as')) return fail('it has no AS');
    const reads = new Set<string>();
    readQuery(tokens.slice(i + 1), new Set(), reads);
    return { kind: 'create', name: at.name, reads: [...reads] };
  }
  if (isWord(first, 'select', 'with', 'values') || isOp(first, '(')) {
    const reads = new Set<string>();
    readQuery(tokens, new Set(), reads);
    return { kind: 'read', reads: [...reads] };
  }
  return fail('it is not a query, or CREATE or DROP MATERIALIZED VIEW');
}

/** The scope of one statement. A `;` anywhere but at the end is a problem. */
export function streamingScope(sql: string): StreamingScope {
  try {
    return statementScope(tokenize(sql.trim().replace(/;$/, '')));
  } catch (e) {
    if (e instanceof ScopeProblem) return { kind: 'other', reads: [], problem: e.message };
    throw e;
  }
}
