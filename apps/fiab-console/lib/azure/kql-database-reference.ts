/**
 * #5614 - the KQL text guard that keeps a query or a management command on the
 * database it is executed against.
 *
 * Pinning the `database` argument of `executeQuery` / `executeMgmtCommand` is
 * not enough on its own: the text can still name a database. This module finds
 * every spelling of such a reference and reports the ones that are not in the
 * caller's allowed set (normally just the item's own database):
 *
 *   query text        database('X')            cluster('c')
 *   management text   .alter database X ...    .show database ['X'] schema
 *                     .alter-merge database "X" ...   .drop database X
 *                     .create database X       .show databases   .show cluster
 *
 * Comments and string literals are tokenised the same way
 * `blankKqlLineComments` (adx-item-scope.ts) treats them: a `//` comment never
 * hides a reference, and the text inside a string literal (`print "database x"`)
 * is never mistaken for one. Verbatim (`@'..'`) and multi-line (triple backtick)
 * literals are handled, so a trailing backslash cannot desynchronise the scan.
 *
 * `tokeniseKql` returns the text to send, or why the text is not accepted. It
 * accepts the part of KQL that it reads the same way as Kusto: no control or
 * format character other than tab and line break, no `#` directive, a string that
 * ends on its own line, the escapes in `ESCAPES`, and no quote or comment inside a
 * typed literal such as `datetime(...)`. The Kusto client sends that text and
 * refuses the rest, so what is read here is what runs.
 *
 * A REFUSAL, never a rewrite of a reference. Fails closed: a `database(...)` whose argument is
 * not a plain string literal cannot be verified and is refused.
 *
 * Pure; no Azure client is imported.
 */

import { contextlessDatabaseRefusal } from './kql-workspace-db';

const MARK = '\u0001';

export interface TokenisedKql {
  /** Source with comments blanked and every string literal replaced by `\u0001<index>\u0001`. */
  code: string;
  /** The (unquoted) contents of each string literal, by index. */
  strings: string[];
  /** Source with only comments blanked (strings intact). */
  noComments: string;
  /** The text to send: typographic spaces and byte-order marks outside literals are plain spaces. */
  text: string;
  /** Why the text is not run, or null. */
  problem: string | null;
}

/** Typographic spaces and the byte-order mark. They come with pasted text and mean a space. */
const PASTED_SPACE = /[\p{Zs}\ufeff]/u;
/**
 * Control and format characters, the Unicode line and paragraph separators and
 * lone surrogates. Kusto reads some of them as a line break or a blank.
 */
const NOT_ACCEPTED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

function codePointName(c: string): string {
  return `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

function characterProblem(character: string): string {
  return `This KQL has the character ${character} outside a string, so it was not run. Replace it with a normal space or line break.`;
}

/** `.ingest inline ... <|`: what follows is rows, not KQL. */
const INLINE_ROWS = /^\s*\.\s*ingest\s+inline\b[^]*<\|$/i;

/** The escapes a string may use, besides `\xHH` and `\uHHHH`. */
const ESCAPES: Readonly<Record<string, string>> = { '\\': '\\', "'": "'", '"': '"', n: '\n', r: '\r', t: '\t' };

/** The character an escape stands for and the length of the escape, or null when it is not accepted. */
function unescapeAt(kql: string, i: number): [string, number] | null {
  const c = kql[i + 1] ?? '';
  const digits = c === 'u' ? 4 : c === 'x' ? 2 : 0;
  if (digits) {
    const hex = kql.slice(i + 2, i + 2 + digits);
    return hex.length === digits && /^[0-9a-f]+$/i.test(hex) ? [String.fromCharCode(parseInt(hex, 16)), 2 + digits] : null;
  }
  return Object.hasOwn(ESCAPES, c) ? [ESCAPES[c], 2] : null;
}

/** Types written as `type(raw text)`: Kusto reads up to the `)` without looking for strings or comments. */
const TYPED_LITERAL = /(?:datetime|date|time|timespan|guid|uuid|uniqueid|u?long|u?int(?:8|16|32|64)?|real|double|float|decimal|bool|boolean)\s*\(/iy;
/** What a Kusto name is made of. Any other letter ends the word before it. */
const WORD = /[A-Za-z0-9_$]/;
/** A bare GUID with a name character right after it. Kusto starts a new word there. */
const GUID_WITH_TAIL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[a-z_$]/i;

export function tokeniseKql(kql: string): TokenisedKql {
  let text = '';
  let problem: string | null = null;
  let rows = false;
  /** One character outside a literal, as it is sent. The marker never reaches `code`. */
  const plain = (at: number): string => {
    const c = kql[at];
    if (rows) { text += c; return c === MARK ? ' ' : c; }
    if (c === ' ' || c === '\n' || c === '\t' || (c === '\r' && kql[at + 1] === '\n')) { text += c; return c; }
    if (PASTED_SPACE.test(c)) { text += ' '; return ' '; }
    const point = kql.codePointAt(at) ?? 0;
    const before = at > 0 ? kql.codePointAt(at - 1) ?? 0 : 0;
    // The second half of a pair was judged with the first.
    if (before <= 0xffff && NOT_ACCEPTED.test(String.fromCodePoint(point))) problem ??= characterProblem(codePointName(String.fromCodePoint(point)));
    text += c;
    return c === MARK ? ' ' : c;
  };
  let code = '';
  let noComments = '';
  const strings: string[] = [];
  let i = 0;
  const n = kql.length;
  while (i < n) {
    const c = kql[i];
    if (rows) { const sent = plain(i); code += sent; noComments += sent; i++; continue; }
    if (c === '/' && kql[i + 1] === '/') {
      while (i < n && kql[i] !== '\n') { plain(i); code += ' '; noComments += ' '; i++; }
      continue;
    }
    // Triple-backtick / triple-tilde multi-line literal.
    const triple = kql.startsWith('```', i) ? '```' : kql.startsWith('~~~', i) ? '~~~' : null;
    if (triple) {
      if (triple === '~~~' && /[=!]/.test(kql[i - 1] ?? '')) {
        problem ??= 'This KQL has =~ or !~ directly before a ~~~ string, so it was not run. Put a space after the operator.';
      }
      const end = kql.indexOf(triple, i + 3);
      const stop = end === -1 ? n : end;
      if (end === -1) problem ??= `This KQL has a string that starts with ${triple} and does not end, so it was not run.`;
      strings.push(kql.slice(i + 3, stop));
      code += `${MARK}${strings.length - 1}${MARK}`;
      const literal = kql.slice(i, end === -1 ? n : end + 3);
      noComments += literal;
      text += literal;
      i += literal.length;
      continue;
    }
    // String literal, optionally prefixed `@` (verbatim) or `h`/`H` (obfuscated).
    let j = i;
    let verbatim = false;
    if ((c === '@' || ((c === 'h' || c === 'H') && !/[A-Za-z0-9_]/.test(kql[i - 1] ?? ''))) && (kql[i + 1] === '"' || kql[i + 1] === "'")) {
      verbatim = c === '@';
      j = i + 1;
    }
    const q = kql[j];
    if (q === '"' || q === "'") {
      let k = j + 1;
      let body = '';
      while (k < n) {
        const d = kql[k];
        if (d === '\n' || d === '\r') {
          problem ??= 'This KQL has a line break inside a string, so it was not run. Close the string on its own line, or use a ``` string.';
        }
        if (verbatim) {
          if (d === q && kql[k + 1] === q) { body += q; k += 2; continue; }
          if (d === q) break;
          body += d; k++;
          continue;
        }
        if (d === '\\') {
          const escape = unescapeAt(kql, k);
          if (!escape) {
            const shown = /^[!-~]$/.test(kql[k + 1] ?? '') ? ` \\${kql[k + 1]}` : '';
            problem ??= `This KQL has a string with an escape${shown} that Loom does not accept, so it was not run. `
              + 'Use \\\\ \\\' \\" \\n \\r \\t \\xHH or \\uHHHH, or start the string with @ to use backslashes as they are.';
          }
          const [ch, len] = escape ?? [kql[k + 1] ?? '', 2];
          body += ch; k += len;
          continue;
        }
        if (d === q) break;
        body += d; k++;
      }
      if (k >= n) problem ??= 'This KQL has a string without a closing quote, so it was not run.';
      strings.push(body);
      code += `${MARK}${strings.length - 1}${MARK}`;
      const literal = kql.slice(i, Math.min(k + 1, n));
      noComments += literal;
      text += literal;
      i += literal.length;
      continue;
    }
    if (c === '#') problem ??= 'This KQL has a # outside a string, so it was not run. Loom does not run # directives.';
    if (problem === null && /[a-z]/i.test(c) && !WORD.test(kql[i - 1] ?? '')) {
      TYPED_LITERAL.lastIndex = i;
      const typed = TYPED_LITERAL.exec(kql)?.[0];
      if (typed) {
        const close = kql.indexOf(')', i + typed.length);
        const raw = kql.slice(i + typed.length, close === -1 ? n : close);
        // An opening bracket here is not a value either, and ends the scan for the next one.
        if (close === -1 || /['"`~#(]|\/\//.test(raw)) {
          const type = typed.slice(0, -1).trim();
          problem = `This KQL has a quote, a comment or another bracket inside ${type}(...), so it was not run. Write the value without quotes, as in datetime(2024-01-31).`;
        }
      }
    }
    if (c === '-' && problem === null && GUID_WITH_TAIL.test(kql.slice(Math.max(0, i - 8), i + 29))) {
      problem = 'This KQL has a name directly after a GUID, so it was not run. Put a space between them.';
    }
    const sent = plain(i);
    code += sent;
    noComments += sent;
    i++;
    if (sent === '|' && !rows && kql[i - 2] === '<') rows = INLINE_ROWS.test(code);
  }
  return { code, strings, noComments, text, problem };
}

/** Management verbs that may precede `show`-style keywords instead of a database name. */
const SHOW_DB_KEYWORDS = new Set(['schema', 'cslschema', 'extents', 'datastats', 'details', 'principals', 'policies']);

function toAllowed(allowed: string | Iterable<string>): Set<string> {
  return new Set(typeof allowed === 'string' ? [allowed] : [...allowed]);
}

/**
 * The first reference in `kql` to a database that is not in `allowed`, or null.
 * The returned text names what was found (`database('x')`, `database x`,
 * `databases`, `cluster`).
 */
export function otherDatabaseReference(kql: string, allowed: string | Iterable<string>): string | null {
  const ok = toAllowed(allowed);
  const { code, strings, noComments } = tokeniseKql(kql);

  // cluster( - the query-text cross-cluster form. Never allowed.
  if (/\bcluster\s*\(/i.test(code) || /\bcluster\s*\(/i.test(noComments)) return 'cluster(...)';

  // database( - query-text form. Scan the literal-aware copy and the
  // comment-blanked raw copy; a bug in the tokeniser can then only over-refuse.
  const callRe = /\bdatabase\s*\(\s*(?:(['"])((?:(?!\1).)*)\1\s*\)|([^)]*)\)?)/gi;
  for (const text of [kql, noComments]) {
    for (const m of text.matchAll(callRe)) {
      if (m[1] !== undefined) {
        if (!ok.has(m[2])) return `database('${m[2]}')`;
      } else {
        const arg = (m[3] ?? '').trim();
        // An empty `database()` is the current database; anything else is unverifiable.
        if (arg) return `database(${arg})`;
      }
    }
  }
  const callTok = /\bdatabase\s*\(\s*(?:\u0001(\d+)\u0001\s*\)|([^)]*)\)?)/gi;
  for (const m of code.matchAll(callTok)) {
    if (m[1] !== undefined) {
      const name = strings[Number(m[1])];
      if (!ok.has(name)) return `database('${name}')`;
    } else if ((m[2] ?? '').trim()) {
      return `database(${m[2].trim()})`;
    }
  }

  // Management syntax. A management command begins with '.'.
  if (!/^\s*\./.test(code)) return null;
  const head = /^\s*\.\s*([a-z][a-z0-9-]*)\s+(?:(?:async|ifnotexists)\s+)?(databases|cluster)\b/i.exec(code);
  if (head) return `.${head[1].toLowerCase()} ${head[2].toLowerCase()}`;

  const verb = (/^\s*\.\s*([a-z][a-z0-9-]*)/i.exec(code)?.[1] ?? '').toLowerCase();
  const tokRe = /\bdatabase\b\s*(?:\[\s*\u0001(\d+)\u0001\s*\]|\u0001(\d+)\u0001|\[\s*([A-Za-z0-9_][A-Za-z0-9_\-. ]*)\s*\]|([A-Za-z0-9_][A-Za-z0-9_\-.]*))/gi;
  for (const m of code.matchAll(tokRe)) {
    const idx = m[1] ?? m[2];
    const name = idx !== undefined ? strings[Number(idx)] : (m[3] ?? m[4] ?? '').trim();
    if (!name) continue;
    if (idx === undefined && m[4] !== undefined && verb === 'show' && SHOW_DB_KEYWORDS.has(name.toLowerCase())) continue;
    if (!ok.has(name)) return `database ${name}`;
  }
  return null;
}

/**
 * For surfaces that run KQL for a caller but carry NO workspace context (the
 * Copilot ADX tools): `{ok:false,error}` when `database` is a workspace or
 * platform database, or when `kql` names a database other than `database`;
 * null when the call may proceed.
 */
export function contextlessKqlError(database: unknown, kql?: unknown): { ok: false; error: string } | null {
  const refused = contextlessDatabaseRefusal(database);
  if (refused) return { ok: false, error: refused };
  if (typeof kql !== 'string') return null;
  const other = otherDatabaseReference(kql, String(database));
  return other
    ? { ok: false, error: `The KQL refers to ${other}, which is not the database it runs against ("${String(database)}").` }
    : null;
}
