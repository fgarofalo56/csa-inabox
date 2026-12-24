/**
 * What KQL text reads or writes outside its own cluster, and which management
 * commands a user may send as text. Pure; `kql-source-guard.ts` applies it.
 *
 * Query text reaches outside through `externaldata` and through plugins. A
 * plugin is accepted when it is on `LOCAL_PLUGINS`; the addresses of an
 * `externaldata` are returned for a storage check. The same reading applies to
 * function bodies, materialized views and the query inside a table policy.
 *
 * Management text has many commands that name an address or an identity, so
 * `readCommand` accepts a fixed list for everyone and leaves the rest to tenant
 * admins.
 *
 * Comments, verbatim and multi-line literals and escapes are read by the
 * tokeniser in `kql-database-reference.ts`; adjacent literals, which Kusto
 * joins, are joined here.
 */
import { tokeniseKql, type TokenisedKql } from './kql-database-reference';

export interface KqlReading {
  /** What the text uses that Loom does not run, or null. */
  refused: string | null;
  /** Storage addresses to check before the text runs. */
  addresses: string[];
  /** The whole message, where "uses <refused>" does not say it. */
  message?: string;
}

/** Plugins that work on the rows they are given. */
const LOCAL_PLUGINS = new Set([
  'active_users_count', 'activity_counts_metrics', 'activity_engagement', 'activity_metrics', 'autocluster',
  'bag_unpack', 'basket', 'dcount_intersect', 'diffpatterns', 'diffpatterns_text', 'funnel_sequence',
  'funnel_sequence_completion', 'geo_line_lookup', 'geo_polygon_lookup', 'ipv4_lookup', 'ipv6_lookup', 'narrow',
  'new_activity_metrics', 'pivot', 'preview', 'rolling_percentile', 'rows_near', 'schema_merge', 'sequence_detect',
  'session_count', 'sliding_window_counts',
]);

const refusal = (what: string): KqlReading => ({ refused: what, addresses: [] });
const accepted = (addresses: string[] = []): KqlReading => ({ refused: null, addresses });

/** Text that the tokeniser does not accept. `stored` text must be exact, because it is not rewritten. */
function refusedText(tokens: TokenisedKql, stored?: string): KqlReading | null {
  const message = tokens.problem ?? (stored !== undefined && stored !== tokens.text
    ? 'This policy query has a non-standard space outside a string, so the command was not run. Replace it with a normal space.'
    : null);
  return message ? { refused: 'text that is not accepted', addresses: [], message } : null;
}

const LITERAL = /^(?:[hH]\s*)?\u0001(\d+)\u0001\s*/;

/** The literals of `text` when it holds nothing but literals and commas, else null. */
function literalList(text: string, strings: string[]): string[] | null {
  const out: string[] = [];
  let rest = text.trim();
  while (rest) {
    let value = '';
    let m = LITERAL.exec(rest);
    if (!m) return null;
    while (m) {
      value += strings[Number(m[1])];
      rest = rest.slice(m[0].length);
      m = LITERAL.exec(rest);
    }
    out.push(value);
    if (!rest) break;
    if (rest[0] !== ',') return null;
    rest = rest.slice(1).trimStart();
  }
  return out.length ? out : null;
}

function readExternalData({ code, strings }: TokenisedKql): KqlReading {
  const addresses: string[] = [];
  for (const m of code.matchAll(/\bexternal_?data\b/gi)) {
    const after = code.slice(m.index + m[0].length).trimStart();
    if (after[0] !== '(') continue; // a column of that name
    const close = after.indexOf(')');
    const list = close < 0 ? '' : after.slice(close + 1).trimStart();
    const end = list[0] === '[' ? list.indexOf(']') : -1;
    const found = end < 0 ? null : literalList(list.slice(1, end), strings);
    if (!found) return refusal('externaldata with an address that is not a plain string');
    addresses.push(...found);
  }
  return accepted(addresses);
}

const HINT = /^hint\.[a-z_]+\s*=\s*[a-z0-9_]+\s*/i;

function refusedPlugin(code: string): string | null {
  for (const m of code.matchAll(/\bevaluate\b/gi)) {
    let rest = code.slice(m.index + m[0].length).trimStart();
    // As a column name, `evaluate` is followed by an operator or a separator.
    if (!rest || ',)=<>!|+-*/.;:]'.includes(rest[0])) continue;
    for (let hint = HINT.exec(rest); hint; hint = HINT.exec(rest)) rest = rest.slice(hint[0].length);
    const name = /^[a-z_][a-z0-9_]*/i.exec(rest)?.[0].toLowerCase() ?? '';
    if (!LOCAL_PLUGINS.has(name)) return name ? `the ${name} plugin` : 'a plugin that has no plain name';
  }
  return null;
}

/** The strings a policy literal carries: the values of its JSON, or the literal itself. */
function policyTexts(literal: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && depth < 8) for (const x of Object.values(v)) walk(x, depth + 1);
  };
  try {
    walk(JSON.parse(literal), 0);
    return out;
  } catch {
    return [literal]; // A row-level-security query is plain text.
  }
}

const COMMAND = /^\s*\./;
const INLINE_INGEST = /^\s*\.\s*ingest\s+inline\b/i;

/** What a query, or the query text inside a command, reads from outside the cluster. */
export function readExternalSources(kql: string, nested = false): KqlReading {
  const tokens = tokeniseKql(kql);
  const text = refusedText(tokens, nested ? kql : undefined);
  if (text) return text;
  // The rows of an inline ingest are data.
  if (INLINE_INGEST.test(tokens.code) && tokens.code.includes('<|')) {
    tokens.code = tokens.code.slice(0, tokens.code.indexOf('<|'));
  }
  const external = readExternalData(tokens);
  if (external.refused) return external;
  const plugin = refusedPlugin(tokens.code);
  if (plugin) return refusal(plugin);
  const addresses = [...external.addresses];
  if (!nested && COMMAND.test(tokens.code) && /\bpolicy\b/i.test(tokens.code)) {
    for (const text of tokens.strings.flatMap(policyTexts)) {
      const inner = readExternalSources(text, true);
      if (inner.refused) return inner;
      addresses.push(...inner.addresses);
    }
  }
  return accepted(addresses);
}

/** Does the text start with a dot once comments and blanks are skipped? */
export function isKqlCommand(kql: string): boolean {
  return COMMAND.test(tokeniseKql(kql).code);
}

const NAME = String.raw`(?:\[[^\]]*\]|[^\s([]+)`;

const POLICIES = new Set([
  'auto_delete', 'caching', 'encoding', 'extent_tags_retention', 'ingestionbatching', 'ingestiontime', 'merge',
  'partitioning', 'restricted_view_access', 'retention', 'roworder', 'row_level_security', 'sharding',
  'streamingingestion', 'update',
]);

/** Commands on the item's own database: what may follow each verb. */
const COMMANDS = new Map<string, RegExp>([
  ['show', /^(?:(?:tables?|columns?|schema|database|functions?|materialized-views?|external tables?|continuous-exports?|extents?|entity_groups?|graph_models?|version|capacity|ingestion (?:[a-z]+ )?mappings?)\b|operations \(? ?[0-9a-f]{8}-)/],
  ['create', /^(?:tables?|function|materialized-view)\b/],
  ['create-merge', /^tables?\b/],
  ['create-or-alter', /^(?:function|materialized-view|table)\b/],
  ['alter', /^(?:tables?|function|materialized-view|column|database\b.*\bpolicy)\b/],
  ['alter-merge', /^(?:tables?|materialized-view|database\b.*\bpolicy)\b/],
  ['delete', /^(?:table|materialized-view|database\b.*\bpolicy)\b/],
  ['drop', /^(?:tables?|functions?|materialized-view|columns?|external table|continuous-export|extents?)\b/],
  ['rename', /^(?:tables?|columns?|materialized-view)\b/],
  ['undo', /^drop table\b/],
  ['clear', /^(?:table|materialized-view)\b/],
  ['enable', /^materialized-view\b/],
  ['disable', /^(?:materialized-view|continuous-export)\b/],
  ['move', /^extents\b/],
  ['replace', /^extents\b/],
  ['set', /<\|/],
  ['append', /<\|/],
  ['set-or-append', /<\|/],
  ['set-or-replace', /<\|/],
]);

const PRINCIPALS = new RegExp(
  String.raw`^(?:tables?|functions?|materialized-view|external table|database) ${NAME} (?:admins|ingestors|monitors|unrestrictedviewers|users|viewers)\b`,
);
const POLICY_KIND = / policy ([^\s]+)/;
const INGEST_TARGET = new RegExp(String.raw`^\s*\.\s*ingest\s+(?:async\s+)?into\s+(?:table\s+)?${NAME}\s*`, 'i');

/** The addresses of `.ingest into T (...)`, or null when one is not a plain string. */
function ingestAddresses({ code, strings }: TokenisedKql): string[] | null {
  const target = INGEST_TARGET.exec(code);
  if (!target) return null;
  let list = code.slice(target[0].length);
  const options = /\bwith\s*\(/i.exec(list);
  if (options) list = list.slice(0, options.index);
  list = list.trim();
  return literalList(list.startsWith('(') && list.endsWith(')') ? list.slice(1, -1) : list, strings);
}

function readTokens(tokens: TokenisedKql): KqlReading {
  const text = refusedText(tokens);
  if (text) return text;
  const m = /^\s*\.\s*([a-z][a-z-]*)/i.exec(tokens.code);
  if (!m) return refusal('text that is not a management command');
  const verb = m[1].toLowerCase();
  if (verb === 'ingest') {
    if (INLINE_INGEST.test(tokens.code)) return accepted();
    const addresses = ingestAddresses(tokens);
    return addresses ? accepted(addresses) : refusal('.ingest with an address that is not a plain string');
  }
  const rest = tokens.code.slice(m[0].length).replace(/\s+/g, ' ').trim().toLowerCase()
    .replace(/^(?:async |ifnotexists )+/, '');
  if (!COMMANDS.get(verb)?.test(rest) || (verb !== 'show' && PRINCIPALS.test(rest))) {
    const object = /^[a-z_-]+/.exec(rest)?.[0] ?? '';
    return refusal(`.${verb}${object ? ` ${object}` : ''}`);
  }
  if (verb.startsWith('alter') || verb === 'delete') {
    const kind = POLICY_KIND.exec(rest)?.[1];
    if (kind && !POLICIES.has(kind)) return refusal(`the ${kind} policy`);
  }
  // `<| .show ...` runs a second command and stores its result.
  const pipe = tokens.code.indexOf('<|');
  const inner = pipe < 0 ? '' : tokens.code.slice(pipe + 2);
  return COMMAND.test(inner) ? readTokens({ ...tokens, code: inner }) : accepted();
}

/** Read a management command that a user wrote. `refused` names what is left to a tenant admin. */
export function readCommand(kql: string): KqlReading {
  return readTokens(tokeniseKql(kql));
}

/** For a tenant admin: the addresses that a command outside the list names. */
export function readAdminCommand(kql: string): KqlReading {
  const listed = readCommand(kql);
  if (!listed.refused || listed.message) return listed;
  const { code, strings } = tokeniseKql(kql);
  if (/\bkind\s*=\s*(?:sql|mysql|postgresql|cosmosdb)\b|\bto\s+sql\b/i.test(code)) {
    return refusal('a database connection string');
  }
  const addresses: string[] = [];
  for (const run of code.matchAll(/\u0001\d+\u0001(?:[\shH]*\u0001\d+\u0001)*/g)) {
    const value = [...run[0].matchAll(/\u0001(\d+)\u0001/g)].map((x) => strings[Number(x[1])]).join('');
    if (value.includes('://')) addresses.push(value);
  }
  return accepted(addresses);
}
