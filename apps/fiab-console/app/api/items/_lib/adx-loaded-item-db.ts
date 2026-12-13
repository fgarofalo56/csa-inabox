/**
 * #5614 (item 6d) - the database of a KQL item a route has ALREADY loaded and
 * authorized, resolved from the item's own records.
 *
 * `guardAdxItemRequest` (adx-item-scope.ts) does this for routes that authorize
 * through the workspace ladder. Routes that load the item with the owner-scoped
 * `loadKustoItem` keep that authorization unchanged and call this instead, so
 * they apply the same refusals and the same resolver:
 *   - the item records a database that belongs to another workspace -> 403;
 *   - the item records a database name the server did not derive for it -> 409
 *     (`needsRepick`), never run against the default database instead;
 *   - otherwise `resolveItemDatabase` (provisioning receipt first).
 * A request value is never an input. A null item resolves to the platform
 * default, exactly as the routes did before.
 */
import { NextResponse } from 'next/server';
import { defaultDatabase, loadKustoItemUnscoped, type KustoItem } from '@/lib/azure/kusto-client';
import type { SessionPayload } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { cosmosIdFromLoomId } from '@/app/api/items/_lib/loom-content-id';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { autoBindOnOpen } from '@/lib/azure/auto-bind';
import { kqlTableScope } from '@/lib/azure/kql-workspace-db';
import {
  declaredForeignWorkspaceDatabase, declaredUnentitledDatabase, receiptDatabase, resolveItemDatabase,
} from './adx-item-scope';
import { reconcileFollowerAttach, readFollowerAttach } from './follower-attach';

type LoadedItem = (Pick<WorkspaceItem, 'state'> & { workspaceId?: string; displayName?: string; itemType?: string }) | null | undefined;

export type LoadedItemDatabase =
  | { ok: true; database: string }
  | { ok: false; status: 403 | 409; error: string };

export function adxDatabaseOfLoadedItem(item: LoadedItem): LoadedItemDatabase {
  if (!item) return { ok: true, database: defaultDatabase() };
  const foreign = declaredForeignWorkspaceDatabase(item);
  if (foreign) {
    return {
      ok: false,
      status: 403,
      error: `This item names the database "${foreign}", which belongs to a different workspace. KQL databases are isolated per workspace, so the request was refused.`,
    };
  }
  const unentitled = declaredUnentitledDatabase(item);
  if (unentitled) {
    return {
      ok: false,
      status: 409,
      error: `This KQL item has no provisioning record, so the database it names ("${unentitled}") cannot be verified as its own. Its data is untouched.`,
    };
  }
  return { ok: true, database: resolveItemDatabase(item) };
}

/** Upper bound on the open-time bind, so a slow ARM never holds the open. */
const OPEN_BIND_DEADLINE_MS = 6000;

/**
 * Open-time bind of a `kql-database` / `eventhouse` item that has no record of
 * its workspace database yet (one whose create-time bind did not finish).
 *
 * Binding provisions in Azure and writes Cosmos, so it is allowed only for a
 * caller that passes the WRITE-scoped workspace authorization (no
 * `allowReadRoles`); a read-role member gets the item unchanged and reads the
 * workspace database through the resolver. Never throws, deadline-bounded,
 * idempotent (the engine probes before it creates). Returns the item as bound
 * on success, otherwise the item exactly as loaded.
 */
export async function bindKqlItemOnOpen<T extends KustoItem>(session: SessionPayload, item: T): Promise<T> {
  try {
    if ((item.itemType !== 'kql-database' && item.itemType !== 'eventhouse') || !item.workspaceId) return item;
    const recorded = !!receiptDatabase(item);
    if (item.state?.isFollower || readFollowerAttach(item.state)) return item;
    // An item that names a database it is not entitled to keeps its refusal; it is not re-pointed by a bind.
    if (declaredForeignWorkspaceDatabase(item) || declaredUnentitledDatabase(item)) return item;
    const denied = await authorizeItemWorkspace(session, {
      workspaceId: null,
      itemId: item.id,
      itemType: item.itemType,
      notFound: 'KQL database not found',
    });
    if (denied) return item;
    // An item that already has its record is touched again only to finish table
    // seeding that a create-time bind had to defer (the database was still being
    // created): its authored tables are missing from the shared database.
    if (recorded && !(await seedStillPending(item))) return item;
    // A copy: a bind that outlives the deadline must not mutate what the route is using.
    const copy = { ...item, state: { ...(item.state || {}) } } as T;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), OPEN_BIND_DEADLINE_MS); });
    try {
      const r = await Promise.race([autoBindOnOpen(copy as unknown as WorkspaceItem), deadline]);
      return r && r.bound ? copy : item;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (e) {
    // Never fails the open; the line names the item and error class only, so a stuck bind is diagnosable.
    console.warn('[kql-open-bind] open-time bind did not complete', JSON.stringify({
      itemId: item.id, error: e instanceof Error ? e.name : typeof e,
    }));
    return item;
  }
}

/** Does `item` author tables that its shared workspace database does not hold yet? Never throws. */
async function seedStillPending(item: KustoItem): Promise<boolean> {
  try {
    const content = item.state?.content as { tables?: unknown[] } | undefined;
    if (!content || !Array.isArray(content.tables) || content.tables.length === 0) return false;
    const database = String(receiptDatabase(item) || '');
    const scope = kqlTableScope(item, database);
    if (scope.mode !== 'shared') return false;
    const { sharedSlicePresent } = await import('@/lib/install/provisioners/kql-db-shared');
    return !(await sharedSlicePresent(database, scope.tablePrefix, { state: item.state as Record<string, unknown> }));
  } catch {
    return false;
  }
}

/**
 * Load a `kql-database` item for a READ route: found unscoped, then the caller is
 * authorized on the item's workspace through the same ladder the `/api/adx`
 * routes use (read roles admitted), so a workspace-shared member reads real data.
 * 404 when no such item exists, the ladder's own refusal (403/404) otherwise.
 */
export async function loadKqlDatabaseForRead(
  session: SessionPayload,
  itemId: string,
): Promise<{ item: KustoItem; res?: undefined } | { item?: undefined; res: NextResponse }> {
  const item = await loadKustoItemUnscoped(cosmosIdFromLoomId(itemId), 'kql-database');
  if (!item) return { res: NextResponse.json({ ok: false, error: 'KQL database not found' }, { status: 404 }) };
  const denied = await authorizeItemWorkspace(session, {
    workspaceId: null,
    itemId,
    itemType: 'kql-database',
    allowReadRoles: true,
    notFound: 'KQL database not found',
  });
  if (denied) return { res: denied };
  // A follower attach this item started and the cluster had not finished is settled
  // here, when the item is opened: one ARM read, and none for an item with no pending
  // attach. A failure leaves the item as loaded (the attach stays pending).
  let current: KustoItem = item;
  try {
    current = (await reconcileFollowerAttach(item)).item;
  } catch {
    current = item;
  }
  // An item whose create-time bind did not finish is bound here (write-authorized callers only).
  return { item: await bindKqlItemOnOpen(session, current) };
}

/** The JSON refusal for a failed {@link adxDatabaseOfLoadedItem}. */
export function refuseLoadedItemDatabase(r: Extract<LoadedItemDatabase, { ok: false }>): NextResponse {
  return NextResponse.json(
    { ok: false, error: r.error, ...(r.status === 409 ? { needsRepick: true } : {}) },
    { status: r.status },
  );
}
