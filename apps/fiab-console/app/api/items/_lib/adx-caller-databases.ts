/**
 * Which Azure Data Explorer databases a caller may name.
 *
 * Every workspace shares Loom's own cluster and the Console holds an admin role
 * on it, so a database name from a connection or a request is matched to the KQL
 * database / eventhouse items that own it, and the caller must be able to open
 * one of them. The platform databases belong to no item and are refused.
 *
 * On another cluster there is no owning item to match. A tenant admin may use a
 * database there. Everyone else needs a tenant admin's record for exactly that
 * cluster and database: on the item that runs the query, or on the caller's own
 * connection (`lib/azure/adx-target-record.ts`). Workspace and platform names
 * are refused on every cluster.
 */
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { itemRecordsAdxTarget, recordsAdxTarget, type AdxTargetRecord } from '@/lib/azure/adx-target-record';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { EndpointRefusedError, isLoomKustoCluster } from '@/lib/azure/endpoint-host-policy';
import { otherDatabaseReference } from '@/lib/azure/kql-database-reference';
import { contextlessDatabaseRefusal, isPlatformDatabase } from '@/lib/azure/kql-workspace-db';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { DATA_SOURCE_ITEM_TYPES } from './adx-data-source';
import { declaredDatabases, recordedItemDatabase } from './adx-item-scope';

/** The databases an item's server-owned records name. */
function databasesOf(item: WorkspaceItem): string[] {
  const own = recordedItemDatabase(item);
  return [...(own ? [own] : []), ...declaredDatabases(item)].filter((d) => !isPlatformDatabase(d));
}

/**
 * The databases of the KQL items the caller can open. With `only`, the answer is
 * limited to that name, so just the items that own it are checked. `write`
 * keeps those the caller can edit.
 */
export async function readableKqlDatabases(session: SessionPayload, only?: string, write = false): Promise<Set<string>> {
  const container = await itemsContainer();
  const { resources } = await container.items
    .query<WorkspaceItem>({
      query:
        'SELECT c.id, c.workspaceId, c.itemType, c.displayName, { "provisioning": c.state.provisioning, '
        + '"kqlDatabase": c.state.kqlDatabase, "database": c.state.database, "databaseName": c.state.databaseName, '
        + '"databases": c.state.databases, "adxCreatedDatabases": c.state.adxCreatedDatabases } AS state '
        + 'FROM c WHERE ARRAY_CONTAINS(@types, c.itemType)',
      parameters: [{ name: '@types', value: [...DATA_SOURCE_ITEM_TYPES] }],
    })
    .fetchAll();
  const byWorkspace = new Map<string, { item: WorkspaceItem; names: string[] }[]>();
  for (const item of resources) {
    // An item with no workspace has nothing to authorize the caller on.
    if (typeof item.workspaceId !== 'string' || !item.workspaceId.trim()) continue;
    const names = databasesOf(item).filter((d) => !only || d === only);
    if (!names.length) continue;
    byWorkspace.set(item.workspaceId, [...(byWorkspace.get(item.workspaceId) ?? []), { item, names }]);
  }
  const readable = new Set<string>();
  for (const [workspaceId, owners] of byWorkspace) {
    const whole = !(await authorizeWorkspace(session, workspaceId, { allowReadRoles: !write }));
    for (const { item, names } of owners) {
      // Without access to the workspace, the item can still be shared with the caller directly.
      const access = whole ? null : await resolveItemAccessByOid(session, item.id, item.itemType);
      if (whole || (access && (!write || access.canWrite))) for (const n of names) readable.add(n);
    }
  }
  return readable;
}

/**
 * Check the database a caller named, or throw {@link EndpointRefusedError}.
 * `clusterUri` absent means Loom's own cluster. `record` is the connection's
 * `adxTarget`, and `item` the item that runs the query, already authorized for
 * the caller. `kql`, when given, may refer to that database only. `write` is for
 * a database Loom writes to: the caller must be able to edit the item that owns it.
 */
export async function admitCallerDatabase(
  target: { database: string; clusterUri?: string; kql?: string; record?: AdxTargetRecord; item?: Pick<WorkspaceItem, 'state'> },
  session: SessionPayload | null = getSession(),
  { write = false }: { write?: boolean } = {},
): Promise<string> {
  const database = target.database.trim();
  if (target.clusterUri && !isLoomKustoCluster(target.clusterUri)) {
    const refused = contextlessDatabaseRefusal(database);
    if (refused) throw new EndpointRefusedError(refused);
    const recorded = recordsAdxTarget(target.record, target.clusterUri, database)
      || itemRecordsAdxTarget(target.item, target.clusterUri, database);
    if (!recorded && !(session && isTenantAdmin(session))) {
      throw new EndpointRefusedError(
        `The database "${database}" is on a cluster other than Loom's own, which Loom signs in to with its own identity, so using it needs a tenant admin.`
          + (target.item ? ' A tenant admin can connect it to this item.' : ''),
      );
    }
  } else {
    if (!session) throw new EndpointRefusedError('Reading a KQL database needs a signed-in user.', 401);
    if (!database || isPlatformDatabase(database)) {
      throw new EndpointRefusedError(
        "This names no database of its own, and Loom's default database is shared by every workspace, so it was not queried. "
          + 'Enter the database of a KQL database or eventhouse item you can open.',
      );
    }
    let readable: Set<string>;
    try {
      readable = await readableKqlDatabases(session, database, write);
    } catch (e) {
      throw new EndpointRefusedError(
        `Loom could not check which item owns the database "${database}" (${e instanceof Error ? e.message : String(e)}), so it was not queried.`,
        503,
      );
    }
    if (!readable.has(database)) {
      throw new EndpointRefusedError(
        `The database "${database}" does not belong to a KQL database or eventhouse item you can ${write ? 'edit' : 'open'}, so it was not ${write ? 'used' : 'queried'}. `
          + 'Ask for access to the workspace that owns it.',
      );
    }
  }
  const other = target.kql ? otherDatabaseReference(target.kql, database) : null;
  if (other) {
    throw new EndpointRefusedError(`This KQL refers to ${other}, which is not the connection's database ("${database}"), so it was not run.`);
  }
  return database;
}
