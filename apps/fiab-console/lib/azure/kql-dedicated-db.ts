/**
 * #5614 - the "Dedicated KQL database" opt-in for one kql-database / eventhouse
 * item (`.claude/rules/shared-by-default.md` §2: off by default, recorded ONLY in
 * the server-owned `state.provisioning` receipt, cost-disclosed in the gate
 * registry, never a gate).
 *
 * Called only by `POST /api/items/{kql-database,eventhouse}/[id]/dedicated-db`.
 * The generic PATCH cannot reach the flag: `provisioning` is a
 * SERVER_DERIVED_SCOPE key, and the placement reads ONLY `state.provisioning`.
 *
 * Transitions:
 *   shared (no tables yet) -> dedicated  records the flag and un-binds the shared
 *                         database; the next open binds the item's own database.
 *   shared (has tables)    -> dedicated  REFUSED (409, `dedicated_kql_has_tables`):
 *                         the platform never moves or deletes data automatically.
 *   unbound / legacy own   -> dedicated  records the flag.
 *   own database (bound)   -> off        REFUSED (409): same reason, in reverse.
 *   unbound                -> off        records the flag cleared.
 *
 * Server-only.
 */
import {
  kqlDedicatedOptIn,
  kqlRecordedDatabase,
  isWorkspaceDatabaseName,
  resolveKqlPlacement,
  type KqlPlacement,
} from './kql-workspace-db';

export interface DedicatedKqlItem {
  id: string;
  displayName: string;
  workspaceId: string;
  state: Record<string, unknown>;
}

export interface DedicatedKqlDeps {
  /** Names of the tables in `database` whose name starts with `prefix` (this item's tables). */
  listItemTables(database: string, prefix: string): Promise<string[]>;
}

export type DedicatedKqlOutcome =
  | { ok: true; changed: boolean; dedicated: boolean; patch: Record<string, unknown> | null; steps: string[] }
  | { ok: false; status: number; code: string; error: string };

/** The placement summary the editor toggle renders. */
export function dedicatedKqlStatus(item: DedicatedKqlItem): {
  dedicated: boolean; mode: KqlPlacement['mode'] | 'unresolved'; database: string | null; bound: boolean; tablePrefix: string; folder: string;
} {
  const bound = !!kqlRecordedDatabase(item.state, item.workspaceId);
  try {
    const p = resolveKqlPlacement({ itemId: item.id, displayName: item.displayName, workspaceId: item.workspaceId, state: item.state });
    return { dedicated: kqlDedicatedOptIn(item.state), mode: p.mode, database: p.database, bound, tablePrefix: p.tablePrefix, folder: p.folder };
  } catch {
    return { dedicated: kqlDedicatedOptIn(item.state), mode: 'unresolved', database: null, bound, tablePrefix: '', folder: '' };
  }
}

function provisioningOf(state: Record<string, unknown>): Record<string, unknown> {
  const p = state.provisioning;
  return p && typeof p === 'object' && !Array.isArray(p) ? { ...(p as Record<string, unknown>) } : {};
}

/** Apply the opt-in choice. Returns the state patch for the caller to persist. */
export async function setDedicatedKqlDatabase(
  item: DedicatedKqlItem,
  dedicated: boolean,
  deps: DedicatedKqlDeps,
): Promise<DedicatedKqlOutcome> {
  const state = item.state || {};
  const prov = provisioningOf(state);
  const recorded = kqlRecordedDatabase(state, item.workspaceId);

  if (kqlDedicatedOptIn(state) === dedicated) {
    return { ok: true, changed: false, dedicated, patch: null, steps: ['No change: the item already has this setting.'] };
  }

  if (!dedicated) {
    if (recorded && !isWorkspaceDatabaseName(recorded)) {
      return {
        ok: false,
        status: 409,
        code: 'dedicated_kql_in_use',
        error:
          `This item is live on its own KQL database '${recorded}'. Moving it back into the shared workspace database is a `
          + 'data move that is not automated (ADR 0013: existing databases are kept, never deleted by a setting). Keep the '
          + 'dedicated database, or create a new item (shared by default), copy the data across, and delete this one.',
      };
    }
    return { ok: true, changed: true, dedicated, patch: { provisioning: { ...prov, dedicatedKqlDatabase: false } }, steps: ['Dedicated KQL database turned off.'] };
  }

  // dedicated === true
  if (recorded && isWorkspaceDatabaseName(recorded)) {
    const sids = (prov.secondaryIds && typeof prov.secondaryIds === 'object' ? prov.secondaryIds : {}) as Record<string, string>;
    const place = resolveKqlPlacement({ itemId: item.id, displayName: item.displayName, workspaceId: item.workspaceId, state });
    const prefix = (typeof sids.tablePrefix === 'string' && sids.tablePrefix) || place.tablePrefix;
    const tables = await deps.listItemTables(recorded, prefix);
    if (tables.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'dedicated_kql_has_tables',
        error:
          `This item already has ${tables.length} table(s) in the shared workspace database '${recorded}'. Switching to a dedicated `
          + 'database would leave them behind, and the platform never moves or deletes data automatically: move the data first '
          + `(for example export the tables, create the dedicated item, and ingest them there), then switch.`,
      };
    }
    // No tables of this item's: un-bind the shared database so the next open binds its own.
    const { shared: _s, tablePrefix: _p, folder: _f, database: _d, ...rest } = sids;
    // The installer's receipt also names the shared database in `resourceId`; drop it so nothing resolves to it.
    const { resourceId: _r, ...provRest } = prov;
    return {
      ok: true,
      changed: true,
      dedicated,
      patch: {
        autoBind: null,
        kqlDatabase: null,
        provisioning: { ...provRest, dedicatedKqlDatabase: true, secondaryIds: { ...rest, shared: 'false' } },
      },
      steps: [`Recorded the dedicated setting and un-bound the shared workspace database '${recorded}' (it held none of this item's tables); the item gets its own database on its next open.`],
    };
  }
  return {
    ok: true,
    changed: true,
    dedicated,
    patch: { provisioning: { ...prov, dedicatedKqlDatabase: true } },
    steps: [recorded
      ? `Recorded the dedicated setting; the item is already on its own database '${recorded}'.`
      : 'Recorded the dedicated setting; the item gets its own database when it is bound.'],
  };
}
