/**
 * Which objects of the shared streaming engine one SQL statement names, for the
 * access check in `lib/api/streaming-sql-access.ts`.
 *
 * It reads the words of the statement and is strict: a statement it cannot
 * follow has a `problem` and no answer. Where it cannot tell whether a name is a
 * table, it counts it as one. The one exception is a query of the statement's own
 * WITH that is in scope there.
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

interface Token { t: 'word' | 'quoted' | 'string' | 'number' | 'op'; v: string }

class ScopeProblem extends Error {}
const fail = (why: string): never => { throw new ScopeProblem(why); };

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

const isWord = (t: Token | undefined, ...words: string[]) => t?.t === 'word' && words.includes(t.v);
const isOp = (t: Token | undefined, v: string) => t?.t === 'op' && t.v === v;
const isName = (t: Token | undefined) => t?.t === 'word' || t?.t === 'quoted';

/** The index of the `)` that closes the `(` at `open`. */
function closing(tokens: Token[], open: number): number {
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
/** Reserved words after which a comma no longer separates tables. */
const ENDS_FROM = ['where', 'group', 'having', 'order', 'union', 'intersect', 'except'];

/** One pair of parentheses. `table`: a table name comes next. `inFrom`: after a comma, one does. */
interface Level { inFrom: boolean; table: boolean; fn?: string }

/** Add the objects a query reads to `reads`. `outer` are the WITH queries in scope. */
function readQuery(tokens: Token[], outer: ReadonlySet<string>, reads: Set<string>): void {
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
      readQuery(tokens.slice(i + 2, end), ctes, reads);
      // In scope only for what follows: before this, the name is that of an object.
      ctes.add(cte);
      i = end + 1;
      if (!isOp(tokens[i], ',')) break;
      i += 1;
    }
  }
  if (!isWord(tokens[i], 'select', 'values') && !isOp(tokens[i], '(')) return fail('it is not a SELECT');

  const levels: Level[] = [{ inFrom: false, table: false }];
  for (; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const level = levels[levels.length - 1];
    if (isOp(tok, '(')) {
      const wasTable = level.table;
      level.table = false;
      if (isWord(tokens[i + 1], 'select', 'with', 'values')) {
        const end = closing(tokens, i);
        readQuery(tokens.slice(i + 1, end), ctes, reads);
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
      level.table = level.inFrom;
      continue;
    }
    if (!level.table && isName(tok) && isOp(tokens[i + 1], '(')) checkCall(tokens, i);
    // After a dot, any word is a name.
    if (tok.t === 'word' && !isOp(tokens[i - 1], '.')) {
      if (tok.v === 'into') return fail('it has INTO');
      if (tok.v === 'from') {
        if (FROM_ARGUMENT.has(level.fn ?? '')) continue;
        level.inFrom = true;
        level.table = true;
        continue;
      }
      if (tok.v === 'join') { level.inFrom = true; level.table = true; continue; }
      if (tok.v === 'table') { level.table = true; continue; }
      if (tok.v === 'select' || ENDS_FROM.includes(tok.v)) {
        if (level.table) return fail('a table name is missing');
        level.inFrom = false;
        continue;
      }
      if (level.table && (tok.v === 'lateral' || tok.v === 'only')) continue;
    }
    if (!level.table) continue;
    if (!isName(tok)) return fail('a table name is missing');
    level.table = false;
    if (isOp(tokens[i + 1], '(')) {
      const args = closing(tokens, i + 1);
      if (tokens.slice(i + 2, args).some((x) => isWord(x, 'select', 'with', 'values', 'table'))) return fail(`${tok.v} contains a query`);
      for (let at = i + 2; at < args; at += 1) if (isName(tokens[at]) && isOp(tokens[at + 1], '(')) checkCall(tokens, at);
      if (tok.t === 'word' && WINDOW_FUNCTIONS.has(tok.v)) {
        const first = objectName(tokens, i + 2);
        if (!isOp(tokens[first.next], ',')) return fail(`${tok.v} has no table`);
        if (first.next !== i + 3 || !ctes.has(first.name)) reads.add(first.name);
      } else if (tok.t !== 'word' || !TABLE_FUNCTIONS.has(tok.v)) return fail(`it reads from the function "${tok.v}"`);
      i = args;
      continue;
    }
    const object = objectName(tokens, i);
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
    if (isOp(tokens[i], '(')) i = closing(tokens, i) + 1;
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
