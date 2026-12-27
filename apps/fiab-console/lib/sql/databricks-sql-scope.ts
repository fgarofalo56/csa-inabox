/**
 * Which tables one Databricks SQL statement names, for the access check in
 * `lib/api/databricks-sql-access.ts`.
 *
 * It is strict: a statement, a function or a form that it does not know has a
 * `problem` and no answer, and a name that may be a table counts as one.
 */
import { closing, fail, isName, isOp, isWord, readQuery, ScopeProblem, type ReadDialect, type Token } from './streaming-sql-scope';

export interface DatabricksScope {
  /** `create` fails when the name is in use; `replace` does not. `other` has a problem. */
  kind: 'read' | 'write' | 'create' | 'replace' | 'drop' | 'other';
  /** The table or view that is written, created or dropped. */
  target?: string;
  /** Tables and views the statement reads. */
  reads: string[];
  /** Why the statement cannot be checked. */
  problem?: string;
}

const TOKENS = /([ \t\r\n]+)|(--[^\n]*(?:\n|$))|([A-Za-z_][A-Za-z0-9_]*)|`((?:[^`]|``)+)`|('(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*")|(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?(?:BD|[LSYDF])?)(?![A-Za-z0-9_.])|([-+*/%<>=!~^&|?@.,:()[\]])/iy;

function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  TOKENS.lastIndex = 0;
  while (TOKENS.lastIndex < sql.length) {
    const at = TOKENS.lastIndex;
    if (sql.startsWith('/*', at)) return fail('it contains a /* comment */');
    const m = TOKENS.exec(sql);
    if (!m) return fail(`it cannot follow the text at "${sql.slice(at, at + 12)}"`);
    // A backslash or a lone CR can move the end of a comment.
    if (m[2] !== undefined && /\\|\r(?!\n)/.test(m[2])) return fail('it has a comment with a backslash or a lone CR');
    if (m[3] !== undefined) {
      // r'..' and the like: the letters change how the text is read.
      if (/^['"]/.test(sql.slice(TOKENS.lastIndex))) return fail(`quotes follow the word "${m[3]}" directly`);
      out.push({ t: 'word', v: m[3].toLowerCase() });
    } else if (m[4] !== undefined) out.push({ t: 'quoted', v: m[4].replace(/``/g, '`').toLowerCase() });
    else if (m[5] !== undefined) out.push({ t: 'string', v: m[5] });
    else if (m[6] !== undefined) out.push({ t: 'number', v: m[6] });
    else if (m[7] !== undefined) out.push({ t: 'op', v: m[7] });
  }
  return out;
}

/** `delta.x` and the like read a path. */
const FILE_FORMATS = new Set(['delta', 'parquet', 'json', 'csv', 'text', 'avro', 'orc', 'xml', 'iceberg', 'binaryfile']);

/** A table name with one to three parts. A path in the place of a name is refused. */
function objectName(tokens: Token[], i: number): { name: string; next: number } {
  if (isWord(tokens[i], 'stream') && isName(tokens[i + 1])) return fail('it reads a stream');
  const parts: string[] = [];
  let at = i;
  for (;;) {
    if (!isName(tokens[at])) return fail('a table name is missing');
    if (isWord(tokens[at], 'identifier') && isOp(tokens[at + 1], '(')) return fail('IDENTIFIER(..) takes the name from a text');
    if (!/^[\p{L}\p{N}_$-][\p{L}\p{N}_$ -]*$/u.test(tokens[at].v)) return fail(`"${tokens[at].v}" is not a plain table name`);
    parts.push(tokens[at].v);
    at += 1;
    if (!isOp(tokens[at], '.')) break;
    at += 1;
  }
  if (parts.length === 2 && FILE_FORMATS.has(parts[0])) return fail(`"${parts.join('.')}" names a file format`);
  return parts.length > 3 ? fail(`"${parts.join('.')}" has more than three parts`) : { name: parts.join('.'), next: at };
}

/** The table that a statement changes. A parenthesis directly after its name can only start a list of columns. */
function targetName(tokens: Token[], i: number, columns = false): { name: string; next: number } {
  const target = objectName(tokens, i);
  if (isOp(tokens[target.next], '(') && !(columns && isName(tokens[target.next + 1]))) return fail(`a parenthesis follows "${target.name}"`);
  return target;
}

const set = (words: string) => new Set(words.trim().split(/\s+/));

/** Words that can stand before a parenthesis without being a call, and types with a length. */
const NOT_CALLS = set(`
  all and any as between by case cast char cluster cross cube dec decimal distinct distribute else except exists filter for from full group
  grouping having ilike in inner insert intersect interval is join left like limit lateral minus not numeric offset on or order outer over partition
  pivot qualify right rlike rollup select semi anti sets some sort tablesample then union unpivot using values varchar when where with`);

/** Built-in functions that only compute a value from their arguments. */
const FUNCTIONS = set(`
  ai_analyze_sentiment ai_classify ai_extract ai_fix_grammar ai_gen ai_mask ai_similarity ai_summarize ai_translate
  abs acos acosh add_months aggregate any_value approx_count_distinct approx_percentile approx_top_k array array_agg array_append array_compact
  array_contains array_distinct array_except array_insert array_intersect array_join array_max array_min array_position array_prepend
  array_remove array_repeat array_size array_sort array_union arrays_overlap arrays_zip ascii asin asinh atan atan2 atanh avg base64 bigint
  bin binary bit_and bit_count bit_get bit_length bit_or bit_xor bool_and bool_or boolean bround btrim cardinality cbrt ceil ceiling
  char_length character_length charindex chr coalesce collect_list collect_set concat concat_ws contains conv convert_timezone corr cos cosh
  cot count count_if count_min_sketch covar_pop covar_samp crc32 csc cume_dist curdate current_catalog current_database current_date
  current_schema current_timestamp current_timezone current_user date date_add date_diff date_format date_from_unix_date date_part date_sub
  date_trunc dateadd datediff day dayname dayofmonth dayofweek dayofyear decode degrees dense_rank div double e element_at elt encode endswith
  equal_null every exp explode explode_outer expm1 extract factorial find_in_set first first_value flatten float floor forall format_number
  format_string from_csv from_json from_unixtime from_utc_timestamp from_xml get get_json_object getbit getdate greatest grouping_id hash hex
  histogram_numeric hour hypot if iff ifnull initcap inline inline_outer instr int is_variant_null isdate isnan isnotnull isnull json_array_length
  json_object_keys json_tuple kurtosis lag last last_day last_value lcase lead least left len length levenshtein listagg ln localtimestamp
  locate log log10 log1p log2 lower lpad ltrim make_date make_dt_interval make_interval make_timestamp make_ym_interval map map_concat
  map_contains_key map_entries map_filter map_from_arrays map_from_entries map_keys map_values map_zip_with mask max max_by md5 mean measure
  median min min_by minute mod mode month months_between named_struct nanvl negative next_day now nth_value ntile nullif nullifzero nvl nvl2
  octet_length overlay parse_json parse_url percent_rank percentile percentile_approx percentile_cont percentile_disc pi pmod posexplode
  posexplode_outer position positive pow power quarter radians rand randn random range rank reduce regexp regexp_count regexp_extract
  regexp_extract_all regexp_instr regexp_like regexp_replace regexp_substr regr_avgx regr_avgy regr_count regr_intercept regr_r2 regr_slope
  regr_sxx regr_sxy regr_syy repeat replace reverse right rint round row_number rpad rtrim schema_of_json sec second sentences sequence
  session_window sha sha1 sha2 shiftleft shiftright shuffle sign signum sin sinh size skewness slice smallint some sort_array soundex space
  split split_part sqrt stack startswith std stddev stddev_pop stddev_samp str_to_map string string_agg struct substr substring
  substring_index sum tan tanh timediff timestamp timestamp_micros timestamp_millis timestamp_seconds timestampadd timestampdiff tinyint
  to_binary to_char to_csv to_date to_json to_number to_timestamp to_unix_timestamp to_utc_timestamp to_varchar transform transform_keys
  transform_values translate trim trunc try_add try_avg try_cast try_divide try_element_at try_multiply try_parse_json try_subtract try_sum
  try_to_binary try_to_date try_to_number try_to_timestamp try_variant_get typeof ucase unbase64 unhex unix_date unix_micros unix_millis
  unix_seconds unix_timestamp upper url_decode url_encode uuid var_pop var_samp variance variant_get weekday weekofyear width_bucket window
  xxhash64 year zeroifnull zip_with`);

const DATABRICKS: ReadDialect = {
  objectName,
  tableFunctions: set('explode explode_outer generate_series inline inline_outer json_tuple posexplode posexplode_outer range stack variant_explode variant_explode_outer'),
  checkCall(tokens, i, isTable) {
    if (isTable) return;
    const name = tokens[i].v;
    if (isOp(tokens[i - 1], '.')) fail(`it calls the function "${name}" of a schema`);
    // AS t(a, b) names columns.
    if (isWord(tokens[i - 1], 'as') || FUNCTIONS.has(name) || (tokens[i].t === 'word' && NOT_CALLS.has(name))) return;
    fail(`Loom does not know the function "${name}"`);
  },
  windowFunctions: new Set(),
  postgres: false,
  lateralView: true,
  combine: ['union', 'intersect', 'except', 'minus'],
};

function query(tokens: Token[]): string[] {
  const reads = new Set<string>();
  readQuery(tokens, new Set(), reads, DATABRICKS);
  return [...reads];
}
/** Tables read inside the clauses of a statement that is not a query, for example in a WHERE. */
const clauses = (tokens: Token[]) => query([{ t: 'word', v: 'select' }, ...tokens]);

const UNKNOWN = 'it is not one of the statements that Loom can check';
const LISTS = new Set(['catalogs', 'schemas', 'databases', 'tables', 'views']);

/** SHOW and DESCRIBE. The lists of names are open to every signed-in user. */
function metadata(tokens: Token[]): string[] {
  const only = (at: number) => {
    const o = objectName(tokens, at);
    return o.next === tokens.length ? [o.name] : fail(UNKNOWN);
  };
  if (isWord(tokens[0], 'describe', 'desc')) {
    let i = 1;
    while (isWord(tokens[i], 'table', 'extended', 'formatted', 'detail', 'history') && isName(tokens[i + 1])) i += 1;
    return only(i);
  }
  if (isWord(tokens[1], 'create') && isWord(tokens[2], 'table', 'view')) return only(3);
  if (isWord(tokens[1], 'columns') && isWord(tokens[2], 'in', 'from')) return only(3);
  if (tokens[1]?.t !== 'word' || !LISTS.has(tokens[1].v)) return fail(UNKNOWN);
  if (tokens.length > 2 && !(isWord(tokens[2], 'in', 'from') && objectName(tokens, 3).next === tokens.length)) return fail(UNKNOWN);
  return [];
}

/** The index of `word` outside parentheses, from `i`. */
function find(tokens: Token[], i: number, word: string): number {
  for (let at = i; at < tokens.length; at += 1) {
    if (isOp(tokens[at], '(')) at = closing(tokens, at);
    else if (isWord(tokens[at], word)) return at;
  }
  return fail(`it has no ${word.toUpperCase()}`);
}

/** The target of DELETE, UPDATE and MERGE: a name, perhaps with an alias, and then `word`. */
function changedTable(tokens: Token[], i: number, word: string): { name: string; next: number } {
  const { name, next } = targetName(tokens, i);
  let at = next;
  if (isWord(tokens[at], 'as')) at += 1;
  if (isName(tokens[at]) && (at > next || !isWord(tokens[at], word))) at += 1;
  return isWord(tokens[at], word) || (word === 'where' && at === tokens.length) ? { name, next: at } : fail(`it has no ${word.toUpperCase()} after "${name}"`);
}

function create(tokens: Token[]): DatabricksScope {
  const orReplace = isWord(tokens[1], 'or') && isWord(tokens[2], 'replace');
  let i = orReplace ? 3 : 1;
  const materialized = isWord(tokens[i], 'materialized');
  if (materialized) i += 1;
  const isTable = isWord(tokens[i], 'table') && !materialized;
  if (!isTable && !isWord(tokens[i], 'view')) return fail(UNKNOWN);
  i += 1;
  const checked = isWord(tokens[i], 'if') && isWord(tokens[i + 1], 'not') && isWord(tokens[i + 2], 'exists');
  if (checked) i += 3;
  const target = targetName(tokens, i, true);
  i = target.next;
  const columns = isOp(tokens[i], '(');
  if (columns) {
    const end = closing(tokens, i);
    // Column names with types and comments; anything else can name other objects.
    if (tokens.slice(i + 1, end).some((t) => isOp(t, '.') || isWord(t, 'references', 'mask', 'default', 'generated', 'check', 'select'))) return fail(UNKNOWN);
    i = end + 1;
  }
  for (;;) {
    if (isWord(tokens[i], 'using') && isWord(tokens[i + 1], 'delta') && isTable) i += 2;
    else if (isWord(tokens[i], 'comment') && tokens[i + 1]?.t === 'string') i += 2;
    else if (isWord(tokens[i], 'cluster', 'partitioned') && isWord(tokens[i + 1], 'by') && isOp(tokens[i + 2], '(')) i = closing(tokens, i + 2) + 1;
    else break;
  }
  const kind = orReplace || checked ? 'replace' : 'create';
  if (i === tokens.length && isTable && columns) return { kind, target: target.name, reads: [] };
  if (!isWord(tokens[i], 'as')) return fail(UNKNOWN);
  return { kind, target: target.name, reads: query(tokens.slice(i + 1)) };
}

function statementScope(tokens: Token[]): DatabricksScope {
  const [first, second] = tokens;
  if (isWord(first, 'select', 'with', 'values') || isOp(first, '(')) return { kind: 'read', reads: query(tokens) };
  if (isWord(first, 'show', 'describe', 'desc')) return { kind: 'read', reads: metadata(tokens) };
  if (isWord(first, 'explain')) {
    const inner = statementScope(tokens.slice(isWord(second, 'extended', 'formatted', 'cost', 'codegen') ? 2 : 1));
    return inner.kind === 'read' ? inner : fail(UNKNOWN);
  }
  if (isWord(first, 'create')) return create(tokens);
  if (isWord(first, 'drop') && isWord(second, 'table', 'view')) {
    const target = objectName(tokens, isWord(tokens[2], 'if') && isWord(tokens[3], 'exists') ? 4 : 2);
    return target.next === tokens.length ? { kind: 'drop', target: target.name, reads: [] } : fail(UNKNOWN);
  }
  if (isWord(first, 'truncate') && isWord(second, 'table')) {
    const target = objectName(tokens, 2);
    return target.next === tokens.length ? { kind: 'write', target: target.name, reads: [] } : fail(UNKNOWN);
  }
  if (isWord(first, 'insert') && isWord(second, 'into', 'overwrite')) {
    const at = isWord(tokens[2], 'table') && isName(tokens[3]) ? 3 : 2;
    const target = targetName(tokens, at, true);
    let i = target.next;
    if (isOp(tokens[i], '(') && !isWord(tokens[i + 1], 'select', 'with', 'values')) {
      const end = closing(tokens, i);
      if (!tokens.slice(i + 1, end).every((t) => isName(t) || isOp(t, ','))) return fail('its list of columns has more than names');
      i = end + 1;
    }
    if (isWord(tokens[i], 'by') && isWord(tokens[i + 1], 'name')) i += 2;
    return { kind: 'write', target: target.name, reads: query(tokens.slice(i)) };
  }
  if (isWord(first, 'delete') && isWord(second, 'from')) {
    const target = changedTable(tokens, 2, 'where');
    return { kind: 'write', target: target.name, reads: clauses(tokens.slice(target.next)) };
  }
  if (isWord(first, 'update')) {
    const target = changedTable(tokens, 1, 'set');
    return { kind: 'write', target: target.name, reads: clauses(tokens.slice(target.next)) };
  }
  if (isWord(first, 'merge') && isWord(second, 'into')) {
    const target = changedTable(tokens, 2, 'using');
    const using = target.next;
    const on = find(tokens, using, 'on');
    const from = query([{ t: 'word', v: 'select' }, { t: 'word', v: 'from' }, ...tokens.slice(using + 1, on)]);
    return { kind: 'write', target: target.name, reads: [...new Set([...from, ...clauses(tokens.slice(on))])] };
  }
  return fail(UNKNOWN);
}

/** Why an expression of a metric view can do more than compute a value from the columns of its source. */
export function expressionProblem(expr: string): string | undefined {
  try {
    const tokens = tokenize(expr);
    if (tokens.some((t) => isWord(t, 'select', 'with', 'values', 'union', 'intersect', 'except', 'minus', 'join'))) return 'it contains a query';
    return clauses(tokens).length ? 'it names a table' : undefined;
  } catch (e) {
    if (e instanceof ScopeProblem) return e.message;
    throw e;
  }
}

/** The scope of one statement. A `;` anywhere but at the end is a problem. */
export function databricksScope(sql: string): DatabricksScope {
  try {
    return statementScope(tokenize(sql.trim().replace(/;$/, '')));
  } catch (e) {
    if (e instanceof ScopeProblem) return { kind: 'other', reads: [], problem: e.message };
    throw e;
  }
}
