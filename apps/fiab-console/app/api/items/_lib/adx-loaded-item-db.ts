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
import {
  declaredForeignWorkspaceDatabase, declaredUnentitledDatabase, resolveItemDatabase,
} from './adx-item-scope';
import { reconcileFollowerAttach } from './follower-attach';

type LoadedItem = (Pick<WorkspaceItem, 'state'> & { workspaceId?: string; displayName?: string }) | null | undefined;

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
  try {
    return { item: (await reconcileFollowerAttach(item)).item };
  } catch {
    return { item };
  }
}

/** The JSON refusal for a failed {@link adxDatabaseOfLoadedItem}. */
export function refuseLoadedItemDatabase(r: Extract<LoadedItemDatabase, { ok: false }>): NextResponse {
  return NextResponse.json(
    { ok: false, error: r.error, ...(r.status === 409 ? { needsRepick: true } : {}) },
    { status: r.status },
  );
}
