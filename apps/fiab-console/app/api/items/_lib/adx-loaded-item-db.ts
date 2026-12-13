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
import { defaultDatabase } from '@/lib/azure/kusto-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  declaredForeignWorkspaceDatabase, declaredUnentitledDatabase, resolveItemDatabase,
} from './adx-item-scope';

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

/** The JSON refusal for a failed {@link adxDatabaseOfLoadedItem}. */
export function refuseLoadedItemDatabase(r: Extract<LoadedItemDatabase, { ok: false }>): NextResponse {
  return NextResponse.json(
    { ok: false, error: r.error, ...(r.status === 409 ? { needsRepick: true } : {}) },
    { status: r.status },
  );
}
