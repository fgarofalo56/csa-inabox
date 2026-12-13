/**
 * #5614 (item 6c) - KQL data sources are referenced by ITEM ID, never by name.
 *
 * Several surfaces (Real-Time Dashboard tiles, graph-model sources, Tapestry
 * panes, semantic-model DirectQuery) read another item's KQL data. They used to
 * name it by raw database name, which cannot say WHOSE database it is: a caller
 * could reach a sibling's dedicated database just by naming it. Here the
 * reference is the id of a `kql-database` / `eventhouse` item. The server
 *
 *   1. loads that item,
 *   2. authorizes the CALLER on THAT item (`authorizeItemWorkspace`, the same
 *      item-level helper `guardAdxItemRequest` and the item GET routes use),
 *   3. refuses an item from another workspace (no cross-workspace sharing model
 *      exists for ADX data sources in this repo), and
 *   4. resolves its database SERVER-SIDE with `resolveItemDatabase`.
 *
 * Every refusal is classified (403 / 404 / 409) and names the ITEM id, never a
 * database. Nothing here falls back to the default database: an item with no
 * bound database of its own is refused, not quietly pointed at the platform DB.
 *
 * LEGACY CONTENT. Saved content written before this stored a database NAME.
 * {@link mapLegacyDatabaseToItem} maps such a name, at READ time and only for
 * SAVED state (never for a request body), to the unique same-workspace item
 * whose server-owned records own the database; zero or ambiguous owners yield a
 * `repick` outcome the surface renders as a guided state.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { authorizeItemWorkspace, authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { isPlatformDatabase } from '@/lib/azure/kql-workspace-db';
import { cosmosIdFromLoomId } from '@/app/api/items/_lib/loom-content-id';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  declaredDatabases,
  declaredForeignWorkspaceDatabase,
  declaredUnentitledDatabase,
  recordedItemDatabase,
  resolveItemDatabase,
  type AdxItemContext,
  type AdxScopedDatabase,
} from './adx-item-scope';

/** Item types a data source may reference. */
export const DATA_SOURCE_ITEM_TYPES = ['kql-database', 'eventhouse'] as const;

export type DataSourceResolution =
  | { ok: true; database: AdxScopedDatabase; item: WorkspaceItem }
  | { ok: false; status: 400 | 403 | 404 | 409; error: string; itemId: string; unbound?: WorkspaceItem };

function refuse(status: 400 | 403 | 404 | 409, itemId: string, error: string): DataSourceResolution {
  return { ok: false, status, error, itemId };
}

/**
 * Resolve a data-source item reference for `session`. `workspaceId` is the
 * workspace of the item that holds the reference (a dashboard, graph model...);
 * when known, the referenced item must belong to it. Null = the holder is
 * unsaved and has no workspace yet, so only the caller's authorization on the
 * referenced item applies.
 */
export async function resolveDataSourceItem(
  session: SessionPayload,
  itemId: unknown,
  opts: { workspaceId?: string | null } = {},
): Promise<DataSourceResolution> {
  const id = typeof itemId === 'string' ? itemId.trim() : '';
  if (!id || id.length > 200) {
    return refuse(400, id.slice(0, 200), 'A data source must reference a KQL database or eventhouse item by its item id.');
  }
  const container = await itemsContainer();
  const { resources } = await container.items
    .query<WorkspaceItem>({
      query: 'SELECT * FROM c WHERE c.id = @id AND ARRAY_CONTAINS(@types, c.itemType)',
      parameters: [
        { name: '@id', value: cosmosIdFromLoomId(id) },
        { name: '@types', value: [...DATA_SOURCE_ITEM_TYPES] },
      ],
    })
    .fetchAll();
  const item = resources[0];
  if (!item) {
    return refuse(404, id, `Data source item "${id}" was not found as a KQL database or eventhouse item.`);
  }
  // `authorizeItemWorkspace` allows when the item records no workspace and the
  // lookup finds nothing, so an item with no `workspaceId` is refused here
  // instead of being authorized by default.
  if (typeof item.workspaceId !== 'string' || !item.workspaceId.trim()) {
    return refuse(403, id, `Data source item "${id}" has no workspace recorded, so the caller cannot be authorized on it and it was refused.`);
  }
  // Authorize the CALLER on the referenced item's own workspace, read-roles
  // admitted (a data source is read through). Done BEFORE the workspace
  // comparison so an unauthorized caller learns nothing about where it lives.
  const denied = await authorizeItemWorkspace(session, {
    workspaceId: item.workspaceId,
    itemId: item.id,
    itemType: item.itemType,
    allowReadRoles: true,
    notFound: `data source item "${id}" not found`,
  });
  if (denied) return refuse(403, id, `You are not authorized to use item "${id}" as a data source.`);
  const ws = (opts.workspaceId || '').trim();
  if (ws && item.workspaceId !== ws) {
    return refuse(
      403, id,
      `Data source item "${id}" belongs to a different workspace; a data source must be an item in the same workspace.`,
    );
  }
  if (declaredForeignWorkspaceDatabase(item)) {
    return refuse(403, id, `Data source item "${id}" names a database that belongs to a different workspace, so it was refused.`);
  }
  if (declaredUnentitledDatabase(item)) {
    return refuse(409, id, `Data source item "${id}" has no provisioning record for the database it names, so it cannot be used yet.`);
  }
  const database = resolveItemDatabase(item);
  if (isPlatformDatabase(database) || !recordedItemDatabase(item)) {
    // `unbound` lets a caller that may provision (auto-bind) bind the item's
    // own database and resolve again. This message states only what was found:
    // opening the item does not provision a database, so it does not say to.
    return {
      ok: false,
      status: 409,
      itemId: id,
      error: `Data source item "${id}" has no database recorded for it (no provisioning record), so none was used.`,
      unbound: item,
    };
  }
  return { ok: true, database, item };
}

export type LegacyMapping =
  | { kind: 'mapped'; item: WorkspaceItem; database: AdxScopedDatabase }
  | { kind: 'repick'; reason: 'none' | 'ambiguous' | 'unauthorized' };

/** The same-workspace data-source items, newest list the caller's workspace holds. */
export async function workspaceDataSourceItems(workspaceId: string): Promise<WorkspaceItem[]> {
  const container = await itemsContainer();
  const { resources } = await container.items
    .query<WorkspaceItem>(
      {
        query: 'SELECT * FROM c WHERE c.workspaceId = @w AND ARRAY_CONTAINS(@types, c.itemType) ORDER BY c.createdAt, c.id',
        parameters: [
          { name: '@w', value: workspaceId },
          { name: '@types', value: [...DATA_SOURCE_ITEM_TYPES] },
        ],
      },
      { partitionKey: workspaceId },
    )
    .fetchAll();
  return resources;
}

/** Does `item`'s SERVER-OWNED record own database `name`? */
function ownsDatabase(item: WorkspaceItem, name: string): boolean {
  if (recordedItemDatabase(item) === name) return true;
  return declaredDatabases(item).includes(name);
}

/**
 * Map a legacy saved database NAME to the one same-workspace item that owns it.
 * Used ONLY on state read from storage, never on a request body. Platform
 * databases are never owned by an item, so they map to nothing.
 */
export async function mapLegacyDatabaseToItem(
  session: SessionPayload,
  workspaceId: string,
  name: string,
): Promise<LegacyMapping> {
  const wanted = name.trim();
  if (!wanted || !workspaceId || isPlatformDatabase(wanted)) return { kind: 'repick', reason: 'none' };
  let owners: WorkspaceItem[];
  try {
    owners = (await workspaceDataSourceItems(workspaceId)).filter((it) => ownsDatabase(it, wanted));
  } catch {
    return { kind: 'repick', reason: 'none' };
  }
  if (owners.length === 0) return { kind: 'repick', reason: 'none' };
  if (owners.length > 1) return { kind: 'repick', reason: 'ambiguous' };
  const r = await resolveDataSourceItem(session, owners[0].id, { workspaceId });
  if (!r.ok) return { kind: 'repick', reason: 'unauthorized' };
  return { kind: 'mapped', item: r.item, database: r.database };
}

/**
 * For an item route that runs KQL against an optional caller-chosen data source
 * (Tapestry panes): the body names the source by `dataSourceItemId`, never by
 * database. No id -> the item's own resolved database. A non-empty
 * `body.database` is refused with 400 (a name is never accepted), BEFORE any
 * Cosmos or ADX call.
 */
export async function scopeDataSourceRequest(
  ctx: AdxItemContext,
  body: unknown,
): Promise<{ database: AdxScopedDatabase; res?: undefined } | { database?: undefined; res: NextResponse }> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b.database === 'string' && b.database.trim()) {
    return {
      res: NextResponse.json(
        { ok: false, error: 'A data source is referenced by its KQL database or eventhouse item id (dataSourceItemId); a database name is not accepted.' },
        { status: 400 },
      ),
    };
  }
  const ref = typeof b.dataSourceItemId === 'string' ? b.dataSourceItemId.trim() : '';
  if (!ref) return { database: ctx.database };
  const r = await resolveDataSourceItem(ctx.session, ref, { workspaceId: ctx.item.workspaceId });
  if (!r.ok) return { res: NextResponse.json({ ok: false, error: r.error }, { status: r.status }) };
  return { database: r.database };
}

/** A stored declaration that may carry a legacy `sourceDatabase` name. */
export interface LegacySourceDecl {
  sourceDatabase?: string;
  sourceItemId?: string;
  needsRepick?: boolean;
  legacySourceDatabase?: string;
}

/**
 * Read-time migration for stored declarations (graph-model nodes / edges): a
 * legacy `sourceDatabase` name becomes a `sourceItemId` when exactly one
 * authorized same-workspace item owns it; the model's own database
 * (`ownDb`) simply drops the name (the source is its own database); anything
 * else becomes `needsRepick` with the legacy name kept for display only.
 */
export async function migrateLegacySourceDecls<T extends LegacySourceDecl>(
  session: SessionPayload,
  workspaceId: string,
  ownDb: string,
  decls: T[],
): Promise<T[]> {
  const out: T[] = [];
  for (const d of decls) {
    const name = typeof d?.sourceDatabase === 'string' ? d.sourceDatabase.trim() : '';
    if (!d || !name || d.sourceItemId) {
      if (d && 'sourceDatabase' in d) { const { sourceDatabase: _drop, ...rest } = d; out.push(rest as T); } else out.push(d);
      continue;
    }
    const { sourceDatabase: _name, ...rest } = d;
    if (name === ownDb) { out.push(rest as T); continue; }
    const m = await mapLegacyDatabaseToItem(session, workspaceId, name);
    out.push(
      m.kind === 'mapped'
        ? ({ ...rest, sourceItemId: m.item.id } as T)
        : ({ ...rest, needsRepick: true, legacySourceDatabase: name } as T),
    );
  }
  return out;
}

/**
 * Used when the read-time migration itself fails: every declaration still
 * holding a stored database name becomes a guided `needsRepick` entry (name kept
 * for display only) instead of the raw name being returned to the client, which
 * materialize would then refuse with a 400.
 */
export function markLegacyDeclsNeedRepick<T extends LegacySourceDecl>(decls: T[]): T[] {
  return decls.map((d) => {
    const name = typeof d?.sourceDatabase === 'string' ? d.sourceDatabase.trim() : '';
    if (!d || !('sourceDatabase' in d)) return d;
    const { sourceDatabase: _drop, ...rest } = d;
    if (!name || d.sourceItemId) return rest as T;
    return { ...rest, needsRepick: true, legacySourceDatabase: name } as T;
  });
}

export interface DataSourceChoice { id: string; displayName: string; itemType: string }

/**
 * The picker list: the KQL database / eventhouse items of `workspaceId` the
 * caller may use. Names and ids only - a database name is never disclosed.
 */
export async function listDataSourceItems(
  session: SessionPayload,
  workspaceId: string,
): Promise<DataSourceChoice[]> {
  if (!workspaceId || !workspaceId.trim()) return [];
  // Authorize on the WORKSPACE itself (not on whichever item happens to be
  // first), so the check stays correct if item-level ACLs are added.
  const denied = await authorizeWorkspace(session, workspaceId, { allowReadRoles: true });
  if (denied) return [];
  const items = await workspaceDataSourceItems(workspaceId);
  return items
    .map((it) => ({ id: it.id, displayName: it.displayName, itemType: it.itemType }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
