/**
 * #5614 - item scoping for a Stream Analytics query that reads a SHARED
 * workspace Event Hub (`.claude/rules/shared-by-default.md` §3).
 *
 * Every eventstream in a workspace writes to one hub (`loom-ws-<ws>`). A
 * consumer group isolates READS, not data: the item's job sees every sibling's
 * events, and the only discriminator is the user property `loomItemId` that
 * the server stamps. So the item filter must be structurally out of reach of
 * anything a user writes:
 *
 *   WITH loomScoped AS (
 *     SELECT * FROM [input-eh] TIMESTAMP BY EventEnqueuedUtcTime
 *     WHERE GetMetadataPropertyValue([input-eh], '[User].[loomItemId]') = '<id>'
 *   )
 *   <user query, which reads ONLY from loomScoped>
 *
 * The scoping step is a complete, closed CTE emitted BEFORE any user text, so
 * no parenthesis, comment or literal in the user's text can reopen or widen it.
 * What the user could still do is name the raw input directly in a second
 * statement - so any reference to a stream input alias is REFUSED
 * (`findRawInputReference`), as is a user-supplied `loomScoped` definition.
 *
 * Pure and dependency-free apart from the shared property helpers.
 */
import { loomItemIdWhere } from './eventstream-item-events';

/** The CTE every scoped user query reads from. */
export const LOOM_SCOPED_ALIAS = 'loomScoped';
/** The ASA input alias `standUpEventstreamAzure` wires to the transport hub. */
export const EVENTSTREAM_ASA_INPUT_ALIAS = 'input-eh';
/** The event-time column `buildSaql` has always used for the transport input. */
export const EVENTSTREAM_TIMESTAMP_BY = 'TIMESTAMP BY EventEnqueuedUtcTime';

/** A query (or fragment) that would bypass or redefine the item scoping. Routes map it to 400. */
export class SaqlScopeError extends Error {
  readonly status = 400;
  readonly code = 'saql_scope_violation';
  constructor(message: string) {
    super(message);
    this.name = 'SaqlScopeError';
  }
}

/**
 * Item ids that may be interpolated into the scoping predicate: a Cosmos item
 * id (UUID or a slug of letters, digits, `-` and `_`). Anything else - a quote,
 * a bracket, whitespace - is refused before it gets near the query text, even
 * though `saqlStringLiteral` would escape it.
 */
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function assertScopableItemId(itemId: string): string {
  if (typeof itemId !== 'string' || !ITEM_ID_RE.test(itemId)) {
    throw new SaqlScopeError(
      `Item id '${String(itemId).slice(0, 64)}' is not a valid item id (letters, digits, '-' or '_'), so it cannot be used to scope the query.`,
    );
  }
  return itemId;
}

/**
 * Remove SAQL comments (`-- ...` to end of line, `/* ... *\/`) and single-quoted
 * string literals (`''` is an escaped quote). Comments are removed outright
 * (so `input/**\/-eh` collapses to `input-eh` and is still caught); literals
 * become `''`. An unterminated comment or literal consumes the rest of the text.
 */
export function stripSaqlCommentsAndStrings(text: string): string {
  let out = '';
  let i = 0;
  const s = String(text ?? '');
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (c === '-' && n === '-') {
      const end = s.indexOf('\n', i);
      i = end === -1 ? s.length : end;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end === -1 ? s.length : end + 2;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "'" && s[j + 1] === "'") { j += 2; continue; }
        if (s[j] === "'") break;
        j++;
      }
      out += "''";
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `name` as a whole identifier (bracketed or bare), case-insensitive. */
function identifierRe(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRe(name)}(?![A-Za-z0-9_])`, 'i');
}

/**
 * The first forbidden reference in `text`, or null.
 *
 * Forbidden: any of `inputAliases` (always including `input-eh`), bracketed or
 * not, in any case; and a definition of `loomScoped` (`WITH loomScoped`,
 * `loomScoped AS (`). The text is checked BOTH raw and with comments/literals
 * stripped: stripping catches a name split by a comment, and the raw check
 * means a lexer difference between this function and ASA can never hide a
 * real reference inside what this function took for a comment or a literal.
 * The cost is a false positive when a literal merely mentions the name, which
 * is refused too (fail closed).
 */
export function findRawInputReference(text: string, inputAliases: readonly string[] = []): string | null {
  const aliases = [...new Set([EVENTSTREAM_ASA_INPUT_ALIAS, ...inputAliases]
    .map((a) => String(a || '').trim())
    .filter((a) => a && a.toLowerCase() !== LOOM_SCOPED_ALIAS.toLowerCase()))];
  const views = [String(text ?? ''), stripSaqlCommentsAndStrings(String(text ?? ''))];
  for (const v of views) {
    for (const a of aliases) {
      if (identifierRe(a).test(v)) return `the stream input [${a}]`;
    }
    if (/(?<![A-Za-z0-9_])with\s+\[?loomScoped\]?(?![A-Za-z0-9_])/i.test(v)
      || /(?<![A-Za-z0-9_])\[?loomScoped\]?\s+as\s*\(/i.test(v)) {
      return `a definition of ${LOOM_SCOPED_ALIAS}`;
    }
  }
  return null;
}

/** Throw `SaqlScopeError` (a TRUE message naming what was found) when `text` bypasses the scoping. */
export function assertReadsOnlyLoomScoped(text: string, inputAliases: readonly string[] = [], what = 'The query'): void {
  const hit = findRawInputReference(text, inputAliases);
  if (hit) {
    throw new SaqlScopeError(
      `${what} references ${hit}. This eventstream is on the shared workspace Event Hub, which carries other `
      + `eventstreams' events, so its query must read only from [${LOOM_SCOPED_ALIAS}] - the server-built step `
      + `that keeps this item's events. Replace the reference with ${LOOM_SCOPED_ALIAS}, or turn on "Dedicated Event Hub" `
      + 'for this eventstream to read its own hub directly.',
    );
  }
}

/** The server-built scoping CTE body (no `WITH`). */
export function loomScopedStep(itemId: string, opts: { forSampleTest?: boolean; inputAlias?: string } = {}): string {
  const id = assertScopableItemId(itemId);
  const input = opts.inputAlias || EVENTSTREAM_ASA_INPUT_ALIAS;
  if (opts.forSampleTest) {
    // ASA Test Query feeds RAW sample events the caller typed: nothing from the
    // hub is read, and typed events carry no `loomItemId` property, so the
    // item predicate would empty every test. The live save never uses this.
    return `${LOOM_SCOPED_ALIAS} AS (\n  SELECT * FROM [${input}]\n)`;
  }
  return `${LOOM_SCOPED_ALIAS} AS (\n  SELECT * FROM [${input}] ${EVENTSTREAM_TIMESTAMP_BY}\n`
    + `  WHERE ${loomItemIdWhere(input, id)}\n)`;
}

/**
 * `WITH <loomScoped step>` followed by the user's query. The user query is
 * validated first (`assertReadsOnlyLoomScoped`). If it opens with its own
 * `WITH`, its CTEs are appended to the server's (`WITH loomScoped AS (...),
 * <user ctes>`), since a query has one WITH clause.
 */
export function scopeUserQuery(
  itemId: string,
  userQuery: string,
  opts: { inputAliases?: readonly string[]; forSampleTest?: boolean } = {},
): string {
  const step = loomScopedStep(itemId, { forSampleTest: opts.forSampleTest });
  const q = String(userQuery ?? '');
  assertReadsOnlyLoomScoped(q, opts.inputAliases);
  const lead = leadingCodeOffset(q);
  const rest = q.slice(lead);
  const m = /^with(?![A-Za-z0-9_])/i.exec(rest);
  if (m) return `WITH ${step},\n${q.slice(0, lead)}${rest.slice(m[0].length).replace(/^\s+/, '')}`;
  return `WITH ${step}\n${q}`;
}

/** Offset of the first character that is not whitespace or a comment. */
function leadingCodeOffset(s: string): number {
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s.startsWith('--', i)) {
      const end = s.indexOf('\n', i);
      if (end === -1) return s.length;
      i = end + 1;
      continue;
    }
    if (s.startsWith('/*', i)) {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) return s.length;
      i = end + 2;
      continue;
    }
    return i;
  }
}
