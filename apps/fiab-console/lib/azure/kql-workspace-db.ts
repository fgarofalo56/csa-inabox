/**
 * #5614 item 6 - the SHARED WORKSPACE ADX database for kql-database / eventhouse
 * items (`.claude/rules/shared-by-default.md`; operator decision 2026-12-10).
 *
 * Every KQL item in one Loom workspace lives in ONE database,
 * `loomws_<sanitised workspaceId>`. Isolation stays DATABASE-granular, at the
 * WORKSPACE boundary: there is NO table-scope guard between items of the same
 * workspace (the `restrict` statement is not a security boundary - see
 * `temp/shared-by-default/kql-scope-research.md`), so siblings can see each
 * other's tables. An item that needs isolation from its siblings opts into a
 * dedicated database (server-owned receipt flag, `/dedicated-db` route).
 *
 * Pure except for `node:crypto`; no Azure client is imported, so
 * `kusto-client`, the auto-bind provider and the route guards can all share the
 * ONE naming/placement decision.
 */
import { createHash } from 'node:crypto';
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

/**
 * The item's table prefix: `t<12 hex of sha256(itemId)>_`. Derived from the item
 * ID, NOT the display name (a rename must not orphan the tables; cf. #5624), and
 * fixed-length so it is prefix-free across items.
 */
export function kqlTablePrefix(itemId: string): string {
  const id = typeof itemId === 'string' ? itemId.trim() : '';
  if (!id) throw new KqlWorkspaceDbError('A KQL item id is required to derive its table prefix.');
  return `t${createHash('sha256').update(id).digest('hex').slice(0, 12)}_`;
}

/** The real ADX table name for an item's friendly table name. */
export function prefixedTableName(tablePrefix: string, friendly: string): string {
  return `${tablePrefix}${friendly}`;
}

/** The friendly name of a real table name when it carries `tablePrefix`, else null (a sibling's or an unprefixed table). */
export function friendlyTableName(tablePrefix: string, real: string): string | null {
  if (!tablePrefix || typeof real !== 'string' || !real.startsWith(tablePrefix)) return null;
  return real.slice(tablePrefix.length) || null;
}

/** Where a KQL item's tables live. */
export interface KqlPlacement {
  /**
   * `shared`    - the workspace database (default);
   * `dedicated` - the item's own database, opted into via the server-owned receipt;
   * `legacy`    - the item's own database from before #5614 (kept, never migrated).
   */
  mode: 'shared' | 'dedicated' | 'legacy';
  database: string;
  /** Table prefix; empty for an own database (its tables keep their names). */
  tablePrefix: string;
  /** Folder label; empty for an own database. */
  folder: string;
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
 * Decide a KQL item's database. Pure - the ONE decision the auto-bind provider,
 * the installer and the dedicated route share.
 *
 *   1. Already on an OWN database (recorded, not a `loomws_*` one) -> stay:
 *      `dedicated` when the receipt opted in, else `legacy` (never migrated).
 *   2. Dedicated opt-in recorded -> the item's own database, named from the display name.
 *   3. Otherwise -> the shared workspace database, with the item's prefix + folder.
 *
 * A top-level `state.dedicatedKqlDatabase` (writable through PUT) is NOT read.
 * Throws {@link KqlWorkspaceDbError} on the shared path when there is no workspace id.
 */
export function resolveKqlPlacement(input: {
  itemId: string;
  displayName: string;
  workspaceId: string;
  state?: StateBag;
}): KqlPlacement {
  const state = input.state || {};
  const dedicated = kqlDedicatedOptIn(state);
  const recorded = kqlRecordedDatabase(state, input.workspaceId);
  if (recorded && !isWorkspaceDatabaseName(recorded)) {
    return { mode: dedicated ? 'dedicated' : 'legacy', database: recorded, tablePrefix: '', folder: '' };
  }
  if (dedicated) {
    return { mode: 'dedicated', database: dedicatedKqlDatabaseName(input.displayName), tablePrefix: '', folder: '' };
  }
  const sids = ((state as Record<string, any>).provisioning?.secondaryIds || {}) as Record<string, unknown>;
  return {
    mode: 'shared',
    database: workspaceDatabaseName(input.workspaceId),
    tablePrefix: kqlTablePrefix(input.itemId),
    // The recorded folder is sticky: a rename must not make teardown/editor disagree with ADX.
    folder: str(sids.folder) || (input.displayName || '').trim() || input.itemId,
  };
}

/**
 * The table scope an item's routes apply to a listing of `database`: `shared`
 * (prefix + folder) ONLY when the item is on the workspace database AND
 * `database` is that database; anything else (an own database, a database the
 * caller named, an item whose placement cannot be decided) is unscoped.
 */
export function kqlTableScope(
  item: { id: string; displayName: string; workspaceId: string; state?: StateBag },
  database: string,
): { mode: 'shared' | 'dedicated' | 'legacy' | 'unresolved'; tablePrefix: string; folder: string; database: string } {
  try {
    const p = resolveKqlPlacement({ itemId: item.id, displayName: item.displayName, workspaceId: item.workspaceId, state: item.state });
    if (p.mode === 'shared' && p.database === database) return { mode: 'shared', tablePrefix: p.tablePrefix, folder: p.folder, database };
    return { mode: p.mode === 'shared' ? 'legacy' : p.mode, tablePrefix: '', folder: '', database };
  } catch {
    return { mode: 'unresolved', tablePrefix: '', folder: '', database };
  }
}

/**
 * The shared receipt a binding to the workspace database stamps
 * (`SharedAdxReceipt` in `resource-teardown.ts`): `{shared:true, database,
 * tablePrefix, folder}`.
 */
export function sharedKqlReceipt(p: KqlPlacement): { shared: true; database: string; tablePrefix: string; folder: string } {
  return { shared: true, database: p.database, tablePrefix: p.tablePrefix, folder: p.folder };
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
  if (!isWorkspaceDatabaseName(name) && !isMonitorDatabase(name)) return null;
  return `The database "${String(name).trim()}" is a workspace or platform database, and this surface has no workspace `
    + 'context to check it against, so it was not queried. Open the KQL database item in its workspace and query it there.';
}
