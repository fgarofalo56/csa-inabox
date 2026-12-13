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
import { ADX_DATABASE_NAME_RULES } from './backing-name';
import {
  KqlWorkspaceDbError,
  workspaceDatabaseName,
  isWorkspaceDatabaseName,
  kqlRecordedDatabase,
  kqlDedicatedOptIn,
  dedicatedKqlDatabaseName,
} from './kql-workspace-db-core';

// The pure half (naming + receipt readers) lives in the core module; re-exported
// so every existing import of this file keeps working.
export * from './kql-workspace-db-core';

type StateBag = Record<string, unknown> | null | undefined;

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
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
