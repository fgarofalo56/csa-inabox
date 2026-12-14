/**
 * #5614 - the PURE half of `kql-workspace-db.ts`: workspace-database naming and
 * the server-owned receipt readers. No `node:` import, so a client component
 * (the editors' placement badge) can import it without dragging a server-only
 * module into the browser bundle. `kql-workspace-db.ts` re-exports all of this,
 * so every existing import path keeps working; only `kqlTablePrefix` (which
 * needs `node:crypto`) lives there.
 */
import {
  ADX_DATABASE_NAME_RULES,
  sanitizeBackingName,
  safeAdxDatabaseName,
  shortNameHash,
} from './backing-name';

/** Reserved database-name prefix of a workspace database. */
export const WORKSPACE_DB_PREFIX = 'loomws_';

/**
 * Fixed length of an item's table prefix (`t` + 12 hex + `_`). Fixed so that no
 * item's prefix can be a prefix of another's (a variable-length prefix would let
 * teardown's `startsWith` drop a sibling's tables).
 */
export const KQL_TABLE_PREFIX_LENGTH = 14;

/** The reasons a placement cannot be decided; thrown by {@link workspaceDatabaseName}. */
export class KqlWorkspaceDbError extends Error {
  readonly code = 'kql_workspace_db_unresolvable';
}

/**
 * `loomws_<workspaceId>`, sanitised ONLY through `ADX_DATABASE_NAME_RULES`
 * (`[A-Za-z0-9_]`, 50 chars). A workspace id the rules would have to TRUNCATE or
 * that contains characters beyond the GUID punctuation gets `_<fnv1a(raw id)>`
 * appended, so two different workspace ids never share a database. Throws on an
 * empty id: a fallback name would merge every id-less workspace into one DB,
 * which is exactly the cross-workspace sharing this boundary prevents.
 */
export function workspaceDatabaseName(workspaceId: string): string {
  const raw = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!raw) {
    throw new KqlWorkspaceDbError(
      'This item has no workspace id, so its shared workspace KQL database cannot be named. '
      + 'Open the item from its workspace (or re-create it there).',
    );
  }
  const candidate = `${WORKSPACE_DB_PREFIX}${raw}`;
  const sanitized = sanitizeBackingName(candidate, ADX_DATABASE_NAME_RULES);
  // Hyphens (GUID punctuation) -> '_' is the expected, collision-safe change for
  // a GUID. Anything else the rules altered, or any truncation, needs the hash.
  const hyphenOnly = candidate.replace(/-/g, '_');
  const plain = sanitized.name === hyphenOnly && candidate.length <= ADX_DATABASE_NAME_RULES.maxLength;
  if (plain) return sanitized.name;
  const suffix = `_${shortNameHash(raw)}`;
  return `${sanitized.name.slice(0, ADX_DATABASE_NAME_RULES.maxLength - suffix.length)}${suffix}`;
}

/** True when `name` has the reserved workspace-database shape (any workspace). */
export function isWorkspaceDatabaseName(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase().startsWith(WORKSPACE_DB_PREFIX);
}

/**
 * True when `name` is a workspace database that is NOT `workspaceId`'s own - the
 * cross-workspace reach this boundary exists to prevent. An empty/unknown
 * workspace id makes EVERY workspace database foreign (fail closed).
 */
export function isForeignWorkspaceDatabase(name: unknown, workspaceId: unknown): boolean {
  if (!isWorkspaceDatabaseName(name)) return false;
  const ws = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  if (!ws) return true;
  try {
    return String(name).trim() !== workspaceDatabaseName(ws);
  } catch {
    return true;
  }
}

/**
 * Names of PLATFORM-owned databases: the workspace-monitor database and the
 * cluster default database (`LOOM_KUSTO_DEFAULT_DB`, plus its two historical
 * spellings). An item's own placement is never one of these, so a value naming
 * one in user-writable item state is never resolved.
 */
const PLATFORM_DATABASES = ['loomdb_workspace_monitor', 'loomdb_default', 'loomdb-default'];
/** The workspace-monitor database (platform-owned; never an item's database). */
export function isMonitorDatabase(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase() === 'loomdb_workspace_monitor';
}

export function isPlatformDatabase(name: unknown): boolean {
  if (typeof name !== 'string' || !name.trim()) return false;
  const n = name.trim().toLowerCase();
  if (PLATFORM_DATABASES.includes(n)) return true;
  const envDefault = (process.env.LOOM_KUSTO_DEFAULT_DB || '').trim().toLowerCase();
  return !!envDefault && n === envDefault;
}

/**
 * The database named by the item's SERVER-OWNED `state.provisioning` receipt
 * (created/exists), or null. Never a platform database or another workspace's.
 */
export function kqlReceiptDatabase(
  state: Record<string, unknown> | null | undefined,
  workspaceId: unknown,
): string | null {
  const prov = (state as Record<string, any> | null | undefined)?.provisioning;
  if (!prov || (prov.status !== 'created' && prov.status !== 'exists')) return null;
  for (const v of [prov.secondaryIds?.database, prov.resourceId]) {
    const n = typeof v === 'string' && v.trim() ? v.trim() : null;
    if (n && !isForeignWorkspaceDatabase(n, workspaceId) && !isPlatformDatabase(n)) return n;
  }
  return null;
}

type StateBag = Record<string, unknown> | null | undefined;

/** The dedicated opt-in, read ONLY from the server-owned `state.provisioning` receipt. */
export function kqlDedicatedOptIn(state: StateBag): boolean {
  const prov = (state as Record<string, any> | null | undefined)?.provisioning;
  return !!prov && typeof prov === 'object' && (prov as Record<string, unknown>).dedicatedKqlDatabase === true;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * The database an item is already on: the auto-bind record's `state.kqlDatabase`
 * (Gotcha 9 - this key used to be ignored by every resolver), else the legacy
 * `state.database`, else the installer receipt's `secondaryIds.database`. A
 * workspace database that is not `workspaceId`'s own is NEVER returned.
 */
export function kqlRecordedDatabase(state: StateBag, workspaceId: unknown): string | null {
  const s = (state || {}) as Record<string, any>;
  const prov = s.provisioning;
  const provDb = prov && (prov.status === 'created' || prov.status === 'exists')
    ? str(prov.secondaryIds?.database) || str(prov.resourceId)
    : null;
  for (const v of [str(s.kqlDatabase), str(s.database), provDb]) {
    if (v && !isForeignWorkspaceDatabase(v, workspaceId) && !isPlatformDatabase(v)) return v;
  }
  return null;
}

/** A dedicated (opt-in) database's name: the pre-#5614 display-name mapping, never in the reserved `loomws_` namespace. */
export function dedicatedKqlDatabaseName(displayName: string): string {
  const n = safeAdxDatabaseName(displayName);
  return isWorkspaceDatabaseName(n)
    ? `kql_${n}`.slice(0, ADX_DATABASE_NAME_RULES.maxLength)
    : n;
}

/**
 * Surfaces that run KQL for a caller but carry NO workspace context (the
 * Copilot ADX tools, the real-time hub catalog) cannot tell which `loomws_*`
 * database is the caller's own, so they refuse every workspace database and the
 * workspace-monitor database. (The cluster default database stays reachable: it
 * is where pre-shared-database items keep their data.) Returns the refusal
 * text, or null when allowed.
 */
export function contextlessDatabaseRefusal(name: unknown): string | null {
  // #5614g: the cluster default database is shared by every workspace, so a surface with no
  // workspace context cannot scope it either.
  if (!isWorkspaceDatabaseName(name) && !isMonitorDatabase(name) && !isPlatformDatabase(name)) return null;
  return `The database "${String(name).trim()}" is a workspace or platform database, and this surface has no workspace `
    + 'context to check it against, so it was not queried. Open the KQL database item in its workspace and query it there.';
}
