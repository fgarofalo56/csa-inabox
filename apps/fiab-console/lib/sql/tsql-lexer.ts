/**
 * A small T-SQL lexer for classifying caller-authored SQL before it runs.
 *
 * It splits text into the tokens the SQL Server parser sees, with comments
 * removed. It feeds the query classifier
 * (`app/api/items/lakehouse/_lib/query-scope.ts`) and the Delta file check
 * (`lib/azure/delta-sql-scan.ts`), so every choice below leans the same way:
 * where this lexer and the server could disagree about where a token starts or
 * ends, the text is an error, and the caller refuses the statement.
 *
 *   - White space between tokens is a space, tab, CR or LF. Any other control or
 *     space character is an error, and U+0000 is one inside a string too.
 *   - A `--` comment ends at a line feed. Another line break in it (a CR on its
 *     own, U+0085, U+2028, U+2029) or another control character is an error.
 *   - `/* … *\/` comments NEST, as they do in T-SQL.
 *   - `'…'` and `N'…'` strings double `'` to escape it; `[…]` doubles `]`;
 *     `"…"` doubles `"`. An unterminated string, comment or identifier is an
 *     error, not end of input.
 *   - A number is its own token (`1`, `1.5e3`, `0x1F`, `$1`), and a word may
 *     follow it directly. Where its end is not certain (`1eFROM`, `0x1FROM`,
 *     `$FROM`) it is an error.
 *   - Outside strings, comments and quoted identifiers, only ASCII is accepted;
 *     with `letters`, other letters that do not stand for ASCII ones are too.
 *     A character with no T-SQL meaning here (`` ` ``, `\`, `?`) is an error that
 *     names the character. So are `{` and `}`, except, with `escapes`, those of
 *     `{oj}`, `{d}`, `{t}`, `{ts}` and `{fn}`.
 *
 * It is a lexer, not a parser: it does not decide what the tokens mean.
 *
 * Why not reuse the two existing scanners: `lib/util/sql-strip.ts`
 * (`stripSqlCommentsAndLiterals`) returns text with comments and literals
 * REPLACED, ends a block comment at the first `*\/` (no nesting) and treats an
 * unterminated region as running to end of input; `lib/sql/check-expression.ts`
 * (`consumeQuoted`) skips a quoted run without returning its content. A
 * classifier needs token values (a location string's content, a bracketed
 * name's unescaped value), nested comments, and a FAILURE on unterminated
 * input, so this is a separate lexer rather than a change to either.
 */

export type TsqlTokenKind = 'word' | 'quoted-ident' | 'string' | 'number' | 'variable' | 'punct';

export interface TsqlToken {
  kind: TsqlTokenKind;
  /** The token's text as written, including quotes and brackets. */
  text: string;
  /**
   * The token's meaning: a string's unescaped content, a quoted identifier's
   * unescaped name, and the text itself for every other kind.
   */
  value: string;
  /** Offset of the token's first character in the input. */
  pos: number;
}

export interface TsqlLexOptions {
  /** Accept letters outside ASCII in a word. */
  letters?: boolean;
  /** Accept the ODBC escapes in {@link ODBC_ESCAPES}. */
  escapes?: boolean;
}

export type TsqlLexResult =
  | { ok: true; tokens: TsqlToken[] }
  | { ok: false; reason: string; pos: number };

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);
/** Characters a line comment may not contain: a line break other than LF or CRLF, and other control characters. */
const NOT_IN_COMMENT = /[\p{Cc}\u2028\u2029]/u;
const ODBC_ESCAPES = new Set(['oj', 'd', 't', 'ts', 'fn']);
/** Words of T-SQL that start with `$`. */
const DOLLAR_WORDS = new Set(['$action', '$identity', '$rowguid', '$partition', '$node_id', '$edge_id', '$from_id', '$to_id']);
const PUNCT = new Set(['(', ')', ',', ';', '.', '+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', ':']);

function isWordStart(c: string): boolean {
  return /^[A-Za-z_#]$/.test(c);
}

function isWordPart(c: string | undefined): boolean {
  return c !== undefined && /^[A-Za-z0-9_#@$]$/.test(c);
}

/** A letter, mark or digit outside ASCII that shows, and that does not stand for an ASCII character (as a full-width one does). */
function isOtherLetter(c: string | undefined): boolean {
  return c !== undefined && c > '\x7f' && /^[\p{L}\p{M}\p{Nd}]$/u.test(c)
    && !/\p{Default_Ignorable_Code_Point}/u.test(c) && !/[\x00-\x7f]/.test(c.normalize('NFKC'));
}

/** A number at the start of the text: binary, money, decimal or float. */
const NUMBER = /0[xX][0-9A-Fa-f]*|\$[0-9]*(?:\.[0-9]*)?|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]*)?/y;

function describeChar(c: string): string {
  const code = c.codePointAt(0) ?? 0;
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  return code >= 0x21 && code <= 0x7e ? `'${c}' (${hex})` : hex;
}

/**
 * Read a quoted run starting at `start` (the opening character), where `close`
 * doubled is an escaped `close`. Returns the end offset (one past the closing
 * character) and the unescaped content, or null when it never closes.
 */
function readQuoted(sql: string, start: number, close: string): { end: number; value: string } | null {
  let i = start + 1;
  let value = '';
  while (i < sql.length) {
    const c = sql[i];
    if (c === close) {
      if (sql[i + 1] === close) {
        value += close;
        i += 2;
        continue;
      }
      return { end: i + 1, value };
    }
    value += c;
    i += 1;
  }
  return null;
}

export function lexTsql(sql: string, options: TsqlLexOptions = {}): TsqlLexResult {
  const tokens: TsqlToken[] = [];
  const n = sql.length;
  const inWord = (c: string | undefined) => isWordPart(c) || (options.letters === true && isOtherLetter(c));
  const unrecognised = (pos: number): TsqlLexResult => ({ ok: false, reason: `unrecognised character ${describeChar(sql[pos])}`, pos });
  const nul = sql.indexOf('\0');
  if (nul >= 0) return unrecognised(nul);
  /** ODBC escapes that are open. */
  let escapes = 0;
  let i = 0;
  while (i < n) {
    const c = sql[i];

    if (WHITESPACE.has(c)) {
      i += 1;
      continue;
    }

    // Line comment.
    if (c === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') {
        if (sql[i] !== '\t' && !(sql[i] === '\r' && sql[i + 1] === '\n') && NOT_IN_COMMENT.test(sql[i])) {
          return { ok: false, reason: `a -- comment contains ${describeChar(sql[i])}`, pos: i };
        }
        i += 1;
      }
      continue;
    }

    // Block comment, nesting.
    if (c === '/' && sql[i + 1] === '*') {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) return { ok: false, reason: 'unterminated /* comment', pos: start };
      continue;
    }

    // National string N'…' (the N must touch the quote).
    if ((c === 'N' || c === 'n') && sql[i + 1] === "'") {
      const q = readQuoted(sql, i + 1, "'");
      if (!q) return { ok: false, reason: "unterminated N'…' string", pos: i };
      tokens.push({ kind: 'string', text: sql.slice(i, q.end), value: q.value, pos: i });
      i = q.end;
      continue;
    }

    if (c === "'") {
      const q = readQuoted(sql, i, "'");
      if (!q) return { ok: false, reason: "unterminated '…' string", pos: i };
      tokens.push({ kind: 'string', text: sql.slice(i, q.end), value: q.value, pos: i });
      i = q.end;
      continue;
    }

    if (c === '[') {
      const q = readQuoted(sql, i, ']');
      if (!q) return { ok: false, reason: 'unterminated [identifier]', pos: i };
      tokens.push({ kind: 'quoted-ident', text: sql.slice(i, q.end), value: q.value, pos: i });
      i = q.end;
      continue;
    }

    if (c === '"') {
      const q = readQuoted(sql, i, '"');
      if (!q) return { ok: false, reason: 'unterminated "identifier"', pos: i };
      tokens.push({ kind: 'quoted-ident', text: sql.slice(i, q.end), value: q.value, pos: i });
      i = q.end;
      continue;
    }

    if (c === '@') {
      let j = i + 1;
      while (j < n && inWord(sql[j])) j += 1;
      const text = sql.slice(i, j);
      tokens.push({ kind: 'variable', text, value: text, pos: i });
      i = j;
      continue;
    }

    if (c === '$' && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
      let j = i + 1;
      while (j < n && inWord(sql[j])) j += 1;
      const text = sql.slice(i, j);
      if (!DOLLAR_WORDS.has(text.toLowerCase())) return unrecognised(i);
      tokens.push({ kind: 'word', text, value: text, pos: i });
      i = j;
      continue;
    }

    if (/^[0-9$]$/.test(c)) {
      NUMBER.lastIndex = i;
      const text = NUMBER.exec(sql)?.[0] ?? c;
      const end = i + text.length;
      // 1eFROM, 0x1FROM and $1FROM: where the number ends is not certain.
      if (inWord(sql[end]) && /^(?:0x|\$)|[eE][+-]?$/i.test(text)) {
        return { ok: false, reason: `a number is followed by ${describeChar(sql[end])}; put a space between them`, pos: end };
      }
      tokens.push({ kind: 'number', text, value: text, pos: i });
      i = end;
      continue;
    }

    if (isWordStart(c) || (options.letters && /\p{L}/u.test(c) && isOtherLetter(c))) {
      let j = i + 1;
      while (j < n && inWord(sql[j])) j += 1;
      const text = sql.slice(i, j);
      tokens.push({ kind: 'word', text, value: text, pos: i });
      i = j;
      continue;
    }

    if (options.escapes && c === '{') {
      const name = /^\{[ \t\r\n]*([A-Za-z]+)/.exec(sql.slice(i, i + 64))?.[1].toLowerCase();
      if (name && ODBC_ESCAPES.has(name)) {
        escapes += 1;
        tokens.push({ kind: 'punct', text: c, value: c, pos: i });
        i += 1;
        continue;
      }
    }
    if (c === '}' && escapes > 0) {
      escapes -= 1;
      tokens.push({ kind: 'punct', text: c, value: c, pos: i });
      i += 1;
      continue;
    }

    if (PUNCT.has(c)) {
      tokens.push({ kind: 'punct', text: c, value: c, pos: i });
      i += 1;
      continue;
    }

    return unrecognised(i);
  }
  return { ok: true, tokens };
}
