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
 * A REFUSAL, never a rewrite. Fails closed: a `database(...)` whose argument is
 * not a plain string literal cannot be verified and is refused.
 *
 * Pure; no Azure client is imported.
 */

import { contextlessDatabaseRefusal } from './kql-workspace-db';

const MARK = '\u0001';

interface Tokenised {
  /** Source with comments blanked and every string literal replaced by `\u0001<index>\u0001`. */
  code: string;
  /** The (unquoted) contents of each string literal, by index. */
  strings: string[];
  /** Source with only comments blanked (strings intact). */
  noComments: string;
}

function tokenise(kql: string): Tokenised {
  let code = '';
  let noComments = '';
  const strings: string[] = [];
  let i = 0;
  const n = kql.length;
  while (i < n) {
    const c = kql[i];
    if (c === '/' && kql[i + 1] === '/') {
      while (i < n && kql[i] !== '\n') { code += ' '; noComments += ' '; i++; }
      continue;
    }
    // Triple-backtick / triple-tilde multi-line literal.
    const triple = kql.startsWith('```', i) ? '```' : kql.startsWith('~~~', i) ? '~~~' : null;
    if (triple) {
      const end = kql.indexOf(triple, i + 3);
      const stop = end === -1 ? n : end;
      strings.push(kql.slice(i + 3, stop));
      code += `${MARK}${strings.length - 1}${MARK}`;
      noComments += kql.slice(i, end === -1 ? n : end + 3);
      i = end === -1 ? n : end + 3;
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
        if (verbatim) {
          if (d === q && kql[k + 1] === q) { body += q; k += 2; continue; }
          if (d === q) break;
          body += d; k++;
          continue;
        }
        if (d === '\\') { body += kql[k + 1] ?? ''; k += 2; continue; }
        if (d === q) break;
        body += d; k++;
      }
      strings.push(body);
      code += `${MARK}${strings.length - 1}${MARK}`;
      noComments += kql.slice(i, Math.min(k + 1, n));
      i = Math.min(k + 1, n);
      continue;
    }
    code += c;
    noComments += c;
    i++;
  }
  return { code, strings, noComments };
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
  const { code, strings, noComments } = tokenise(kql);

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
