/**
 * OneLake Security (F7) — pure validation + naming helpers, with NO Azure SDK
 * imports so they can be unit-tested in isolation (the Azure clients pull in
 * @azure/identity, which the symlinked pnpm store can't resolve under vitest).
 * `onelake-security-client.ts` re-exports everything here.
 */

import { quotePart } from '@/lib/sql/row-filter';

export type OneLakeSecurityItemType = 'lakehouse' | 'mirrored-database' | 'mirrored-catalog';
export type OneLakePermission = 'Read' | 'ReadWrite';
export type SecurityRoleMemberType = 'User' | 'Group' | 'ServicePrincipal';

/** cosmosId = `${itemId}:${roleName.toLowerCase()}` — one doc per role per item. */
export function roleDocId(itemId: string, roleName: string): string {
  return `${itemId}:${roleName.toLowerCase()}`;
}

/** Fabric's documented role-name rule: starts with a letter, alphanumeric,
 *  max 128 chars. We enforce the same so an opt-in Fabric sync never rejects. */
export const ROLE_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,127}$/;

/** A path is valid when it's '*' or starts with /Tables/ or /Files/. */
export function isValidRolePath(p: string): boolean {
  if (p === '*') return true;
  return /^\/(Tables|Files)\/.+/.test(p) || /^\/(Tables|Files)$/.test(p);
}

/** Mirrored items are read-only mirrors — only Read is a valid permission. */
export function allowedPermissions(itemType: OneLakeSecurityItemType): OneLakePermission[] {
  return itemType === 'lakehouse' ? ['Read', 'ReadWrite'] : ['Read'];
}

// ── Row-Level Security (RLS) + Column-Level Security (CLS) on a role ──────────
// Extend the OneLake security role with optional per-table RLS predicates + CLS
// allowed-column sets. The reconciler (onelake-rls-reconciler.ts) materializes
// them to the SOURCE engines (Synapse SECURITY POLICY + inline TVF for RLS,
// GRANT/DENY SELECT(col) for CLS, ADX row_level_security policy); the PDP
// (lib/auth/pdp) consumes them as obligations. These validators are PURE
// (no Azure SDK) so they run under vitest + at the API + UI layer alike.

/** A row filter on a table: a validated SQL WHERE-subset predicate. */
export interface RowLevelRule { table: string; predicate: string; }
/** A column allow-list on a table (CLS): only these columns are selectable. */
export interface ColumnLevelRule { table: string; allowedColumns: string[]; }

const RLS_PREDICATE_MAX = 4000;
// Whole-word DDL/DML/exec keywords that must never appear in a row predicate.
const RLS_FORBIDDEN =
  /\b(DROP|DELETE|INSERT|UPDATE|MERGE|ALTER|CREATE|GRANT|REVOKE|DENY|TRUNCATE|EXEC|EXECUTE|SHUTDOWN|WAITFOR|OPENROWSET|OPENQUERY|OPENDATASOURCE|BULK|RECONFIGURE|BACKUP|RESTORE)\b|xp_|sp_/i;
// Allowed chars: identifiers, string/number literals, comparison + logical
// operators, parens/brackets, and the SESSION_CONTEXT/USER identity functions.
const RLS_ALLOWED_CHARS = /^[A-Za-z0-9_\s'".,()[\]=<>!+\-*/%@:]+$/;

// Words a predicate may use in front of a parenthesis: functions, types and operators.
const RLS_BEFORE_PAREN: ReadonlySet<string> = new Set([
  'AND', 'OR', 'NOT', 'IN', 'LIKE', 'BETWEEN', 'IS',
  'SESSION_CONTEXT', 'USER_NAME', 'SUSER_NAME', 'SUSER_SNAME', 'CURRENT_USER', 'ORIGINAL_LOGIN', 'IS_MEMBER', 'IS_ROLEMEMBER',
  'CAST', 'CONVERT', 'TRY_CAST', 'TRY_CONVERT', 'COALESCE', 'ISNULL', 'NULLIF', 'LOWER', 'UPPER', 'LTRIM', 'RTRIM', 'TRIM',
  'LEN', 'SUBSTRING', 'LEFT', 'RIGHT', 'REPLACE', 'CHARINDEX', 'CONCAT', 'ABS', 'ROUND', 'YEAR', 'MONTH', 'DAY',
  'DATEADD', 'DATEDIFF', 'GETDATE', 'GETUTCDATE',
  'NVARCHAR', 'VARCHAR', 'NCHAR', 'CHAR', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DATETIME2',
]);
// Words of a query, which a predicate has no use for: it compares columns, texts and numbers.
const RLS_QUERY_WORDS: ReadonlySet<string> = new Set([
  'SELECT', 'FROM', 'WHERE', 'EXISTS', 'UNION', 'INTERSECT', 'EXCEPT', 'JOIN', 'APPLY', 'HAVING', 'GROUP', 'ORDER', 'WITH',
  'INTO', 'VALUES', 'TABLE', 'ALL', 'ANY', 'SOME', 'DECLARE', 'SET', 'USE', 'GO', 'FOR', 'OPENJSON', 'OPENXML',
]);
// text | "name" | [name] | @param | word | space, number, operator | anything else
const RLS_PART = /('(?:[^']|'')*')|("[^"]*")|(\[[^[\]]+\])|(@[A-Za-z_]\w*)|([A-Za-z_]\w*)|([\s\d.,()=<>!+\-*/%:])|([\s\S])/y;

/** The first part of the predicate that Loom does not accept, or null. */
function refusedPredicatePart(p: string): string | null {
  const re = new RegExp(RLS_PART.source, 'y');
  let m: RegExpExecArray | null;
  while ((m = re.exec(p)) !== null) {
    const beforeParen = /^\s*\(/.test(p.slice(re.lastIndex));
    if (m[7] !== undefined) return m[7];
    if ((m[2] ?? m[3] ?? m[4]) !== undefined && beforeParen) return m[0];
    if (m[5] !== undefined) {
      const word = m[5].toUpperCase();
      if (RLS_QUERY_WORDS.has(word) || (beforeParen && !RLS_BEFORE_PAREN.has(word))) return m[5];
    }
  }
  return null;
}

/**
 * Put `literal` (a quoted SQL text) in the place of the functions that return the
 * current user. Texts and quoted names in the predicate stay as they are.
 */
export function bindIdentity(predicate: string, literal: string): string {
  return predicate.replace(
    /N?'(?:[^']|'')*'|"[^"]*"|\[[^\]]*\]|\b(?:ORIGINAL_LOGIN|SUSER_SNAME|SUSER_NAME|USER_NAME)\s*\(\s*\)|\bCURRENT_USER\b/gi,
    (part) => (/^(?:N?'|"|\[)/i.test(part) ? part : literal),
  );
}

/**
 * Validate a row-level-security predicate as a SAFE SQL WHERE subset
 * (defense-in-depth — the reconciler still parameterizes the identity value
 * where it can). Rejects statement terminators, SQL comments, backslashes,
 * DDL/DML/exec keywords, disallowed characters, unbalanced parens/quotes, and
 * every query word or function that is not on the lists above (named in `error`).
 */
export function isValidRlsPredicate(predicate: string): { ok: boolean; error?: string } {
  const p = String(predicate || '').trim();
  if (!p) return { ok: false, error: 'predicate is empty' };
  if (p.length > RLS_PREDICATE_MAX) return { ok: false, error: `predicate exceeds ${RLS_PREDICATE_MAX} characters` };
  if (p.includes(';')) return { ok: false, error: 'predicate may not contain a statement terminator (;)' };
  if (p.includes('--') || p.includes('/*') || p.includes('*/')) return { ok: false, error: 'predicate may not contain SQL comments' };
  if (p.includes('\\')) return { ok: false, error: 'predicate may not contain a backslash' };
  if (RLS_FORBIDDEN.test(p)) return { ok: false, error: 'predicate may not contain DDL/DML/exec keywords' };
  if (!RLS_ALLOWED_CHARS.test(p)) return { ok: false, error: 'predicate contains disallowed characters' };
  let depth = 0;
  for (const ch of p) {
    if (ch === '(') depth++;
    else if (ch === ')') { depth--; if (depth < 0) return { ok: false, error: 'unbalanced parentheses' }; }
  }
  if (depth !== 0) return { ok: false, error: 'unbalanced parentheses' };
  if ((p.match(/'/g) || []).length % 2 !== 0) return { ok: false, error: 'unbalanced single quotes' };
  const refused = refusedPredicatePart(p);
  if (refused) {
    return { ok: false, error: `the predicate contains ${quotePart(refused)}, which a row rule cannot use. Compare columns with texts, numbers or USER_NAME()` };
  }
  return { ok: true };
}

/** A SQL/Kusto-safe column identifier: letter/underscore start, alphanumerics,
 *  optionally bracket-quoted, ≤128 chars. */
const COLUMN_IDENT_RE = /^\[?[A-Za-z_][A-Za-z0-9_ ]{0,127}\]?$/;

/** Validate a CLS allowed-column list — each a safe identifier; non-empty. */
export function isValidColumnList(cols: string[]): { ok: boolean; error?: string } {
  if (!Array.isArray(cols) || cols.length === 0) return { ok: false, error: 'at least one column is required' };
  for (const c of cols) {
    if (typeof c !== 'string' || !COLUMN_IDENT_RE.test(c.trim())) {
      return { ok: false, error: `invalid column identifier: ${JSON.stringify(c)}` };
    }
  }
  return { ok: true };
}
