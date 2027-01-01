/**
 * Snowflake read-only guard for `loom.snowflake.query`.
 *
 * A port of `assert_read_only` in `apps/loom-migrate/app/snowflake.py`, so a
 * statement the reader would refuse is refused here, before any request leaves
 * this process. The reader still runs its own copy. Change both together.
 *
 * One statement starting SELECT, WITH, SHOW, DESCRIBE or DESC. Comments,
 * strings, `$$` strings and quoted identifiers are masked before the checks.
 * Neither guard can see what a user-defined or external function does, so the
 * connection's Snowflake role is the real limit on writes.
 */
import { LoomApiError } from '@csa-loom/sdk';

export const MAX_SQL_CHARS = 100_000;

/** Python's `str.isspace()` set, which differs from JS `\s` (U+0085, U+001C-1F, U+FEFF). */
const SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const IS_SPACE = new RegExp(`^[${SPACE}]$`);
const LEADING_SPACE = new RegExp(`^[${SPACE}]+`);
const IDENTIFIER_CALL = new RegExp(`(?<![A-Z0-9_$])IDENTIFIER[${SPACE}]*\\(`);

// Python's `\b` is Unicode-aware and JS's is ASCII only, so `İSELECT` would pass
// a JS `\bSELECT\b`. Python's IGNORECASE also counts ı, İ, ſ and the Kelvin sign
// as ASCII letters, so the reader refuses them straight after the first word.
const WORD = '[\\p{L}\\p{N}_]';
const word = (alternatives: string) => new RegExp(`(?<!${WORD})(?:${alternatives})(?!${WORD})`, 'u');
const FIRST_WORD = /^(SELECT|WITH|SHOW|DESCRIBE|DESC)(?![A-Za-z0-9_$ıİſ\u212a])/i;
const SEQUENCE_ADVANCE = word('(?:GET)?NEXTVAL');
const WITH_WRITE = word('CALL|PROCEDURE|INSERT|UPDATE|DELETE|MERGE');
const HAS_SELECT = word('SELECT');

function refuse(reason: string): LoomApiError {
  return new LoomApiError(`Statement refused: ${reason}`, 400, 'query_not_read_only');
}

function trimEndSpace(s: string): string {
  let end = s.length;
  while (end > 0 && IS_SPACE.test(s.charAt(end - 1))) end--;
  return s.slice(0, end);
}

/** A CR with no LF after it in `sql[start, end)` may or may not end a line. */
function refuseBareCr(sql: string, start: number, end: number): void {
  // One character past `end` is kept, so a CR in last place can still see its LF.
  const found = /\r(?!\n)/.exec(sql.slice(start, end + 1));
  if (found && found.index < end - start) {
    throw refuse('it has a carriage return with no line feed outside a string.');
  }
}

/** `sql` with comments removed and quoted text blanked, plus the quoted identifiers. */
function mask(sql: string): { masked: string; identifiers: string[] } {
  const out: string[] = [];
  const identifiers: string[] = [];
  const n = sql.length;
  let i = 0;
  // True from an `@` until the unquoted stage path it starts has ended.
  let inStagePath = false;
  while (i < n) {
    const ch = sql.charAt(i);
    const two = sql.slice(i, i + 2);
    if (inStagePath) {
      if (IS_SPACE.test(ch) || ';,()'.includes(ch)) inStagePath = false;
      else if (ch === "'" || two === '--' || two === '//' || two === '/*' || two === '$$') {
        throw refuse('a stage path runs into a comment or quote marker; quote the path or add a space.');
      }
    }
    if (two === '--' || two === '//') {
      while (i < n && sql.charAt(i) !== '\r' && sql.charAt(i) !== '\n') i++;
      out.push(' ');
    } else if (two === '/*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw refuse('a block comment is not closed.');
      if (sql.slice(i + 2, end).includes('/*')) throw refuse('a block comment contains another /*.');
      refuseBareCr(sql, i, end);
      i = end + 2;
      out.push(' ');
    } else if (two === '$$') {
      // `$` is legal inside an unquoted identifier, so what `a$$` means is not clear here.
      // The last code point is tested on its own: V8 can miss an astral letter
      // with an `…$` pattern, even with the `u` flag.
      const previous = [...sql.slice(Math.max(0, i - 2), i)].pop() ?? '';
      if (/^[\p{L}\p{N}_$]$/u.test(previous)) {
        throw refuse('$$ directly follows a name or number; add a space.');
      }
      const end = sql.indexOf('$$', i + 2);
      if (end < 0) throw refuse('a $$ string is not closed.');
      i = end + 2;
      out.push(" '' ");
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= n) throw refuse('a quoted string or identifier is not closed.');
        if (ch === "'" && sql.charAt(j) === '\\') j += 2;
        else if (sql.charAt(j) === ch) {
          if (sql.charAt(j + 1) !== ch) break;
          j += 2;
        } else j += 1;
      }
      if (ch === '"') {
        refuseBareCr(sql, i, j);
        identifiers.push(sql.slice(i + 1, j));
      }
      out.push(ch === "'" ? " '' " : ' "_" ');
      i = j + 1;
    } else {
      refuseBareCr(sql, i, i + 1);
      inStagePath = inStagePath || ch === '@';
      out.push(ch);
      i += 1;
    }
  }
  return { masked: out.join(''), identifiers };
}

/** Throw unless `sql` is ONE read statement. Makes no request. */
export function assertReadOnlySnowflake(sql: string): void {
  if (!trimEndSpace(sql)) throw refuse('it is empty.');
  if ([...sql].length > MAX_SQL_CHARS) throw refuse(`it is longer than ${MAX_SQL_CHARS} characters.`);
  const { masked, identifiers } = mask(sql);
  let body = trimEndSpace(masked.replace(LEADING_SPACE, ''));
  if (body.endsWith(';')) body = trimEndSpace(body.slice(0, -1));
  if (body.includes(';') || body.includes('->>')) throw refuse('only one statement is allowed.');
  const first = FIRST_WORD.exec(body);
  if (!first) throw refuse('it must start with SELECT, WITH, SHOW or DESCRIBE.');
  const upper = body.toUpperCase();
  const quoted = identifiers.map((name) => name.toUpperCase());
  if (upper.includes('SYSTEM$') || quoted.some((name) => name.startsWith('SYSTEM$'))) {
    throw refuse('SYSTEM$ functions are not allowed.');
  }
  // IDENTIFIER('...') names a function from a string, and Snowflake decodes
  // escapes such as \x24 to `$`, so the text cannot be checked. It always takes
  // parentheses, so a column named `identifier` is allowed.
  if (IDENTIFIER_CALL.test(upper)) throw refuse('IDENTIFIER() is not allowed; write the name itself.');
  if (SEQUENCE_ADVANCE.test(upper) ||quoted.some((name) => name === 'NEXTVAL' || name === 'GETNEXTVAL')) {
    throw refuse('advancing a sequence changes it.');
  }
  if ((first[1] ?? '').toUpperCase() === 'WITH') {
    // `WITH p AS PROCEDURE ... CALL p()` runs arbitrary code.
    if (WITH_WRITE.test(upper) || !HAS_SELECT.test(upper)) {
      throw refuse('a WITH statement may only feed a SELECT.');
    }
  }
}
