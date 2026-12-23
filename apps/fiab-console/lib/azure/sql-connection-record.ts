/**
 * Which SQL databases an item, or a stored connection, may use with the
 * Console's own identity.
 *
 * An item uses a database when Loom created it for the item, or when a tenant
 * admin connected it. That is recorded in `state.sqlBinding`, a server-owned
 * key: request bodies cannot set it and a new item starts without it. The
 * server and database an item names elsewhere in its state select a target and
 * permit nothing.
 *
 * Two targets need no record, because the deployment configured them: its own
 * Synapse workspace, and its default Azure SQL database.
 *
 * A stored connection that signs in as the Console identity carries the same
 * record on its own document (`consoleIdentityTarget`). A connection with its
 * own login needs none.
 */
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  PLATFORM_DATABASE_REFUSAL,
  SqlHostRefusedError,
  deploymentSynapseHosts,
  isPlatformSqlDatabase,
  sqlDatabaseKey,
  sqlHostKey,
} from './sql-host-policy';

export interface RecordedSqlTarget {
  /** Normalized FQDN. */
  host: string;
  /** Normalized database name; absent when only the server was connected. */
  database?: string;
  setBy: string;
  setByOid: string;
  at: string;
}

export interface SqlBinding {
  /** Connected by a tenant admin. */
  connected?: RecordedSqlTarget[];
  /** Created by Loom for this item. */
  provisioned?: RecordedSqlTarget[];
}

export const SQL_CONNECT_ADMIN_ONLY = {
  reason:
    'Connecting an existing SQL database needs a tenant admin, because Loom signs in to it with its own ' +
    'identity. Editors can use a database Loom created for this item, or one a tenant admin connected to it.',
};

export const SQL_CONNECTION_ADMIN_ONLY = {
  reason:
    'A SQL connection that signs in with the Loom managed identity needs a tenant admin. ' +
    'Use a SQL login or a connection string for your own connection.',
};

export interface SqlTargetRefusal {
  status: number;
  code: 'admin_only' | 'platform_database';
  error: string;
}

export function readSqlBinding(item: Pick<WorkspaceItem, 'state'> | null | undefined): SqlBinding {
  const raw = (item?.state as { sqlBinding?: unknown } | undefined)?.sqlBinding;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as SqlBinding) : {};
}

export function sqlTargetRecord(
  server: string,
  database: string | undefined,
  who: { oid: string; upn?: string },
): RecordedSqlTarget {
  const db = (database || '').trim();
  return {
    host: sqlHostKey(server),
    ...(db ? { database: sqlDatabaseKey(db) } : {}),
    setBy: who.upn || who.oid,
    setByOid: who.oid,
    at: new Date().toISOString(),
  };
}

/** A target the deployment itself configured for every item. */
function isDeploymentTarget(host: string, database: string | undefined): boolean {
  if (deploymentSynapseHosts().includes(host)) return true;
  const env = process.env;
  const server = env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER || env.LOOM_AZURE_SQL_DEFAULT_SERVER;
  const db = env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB || env.LOOM_AZURE_SQL_DEFAULT_DB;
  return !!server && !!db && !!database && sqlHostKey(server) === host && sqlDatabaseKey(db) === sqlDatabaseKey(database);
}

const list = (v: RecordedSqlTarget[] | undefined) => (Array.isArray(v) ? v : []);

/**
 * `null` when the item may use the target. Pass no `database` for an action on
 * the server itself; that needs an admin's connection to the server, and a
 * database Loom created there does not count.
 */
export function refuseItemSqlTarget(
  item: Pick<WorkspaceItem, 'state'> | null | undefined,
  server: string,
  database?: string,
): SqlTargetRefusal | null {
  if (database !== undefined && isPlatformSqlDatabase(server, database)) {
    return { status: 403, code: 'platform_database', error: PLATFORM_DATABASE_REFUSAL };
  }
  const host = sqlHostKey(server);
  const { connected, provisioned } = readSqlBinding(item);
  if (host) {
    if (isDeploymentTarget(host, database)) return null;
    if (database === undefined) {
      if (list(connected).some((r) => r?.host === host)) return null;
    } else {
      const db = sqlDatabaseKey(database);
      if ([...list(connected), ...list(provisioned)].some((r) => r?.host === host && r.database === db)) return null;
    }
  }
  return { status: 403, code: 'admin_only', error: SQL_CONNECT_ADMIN_ONLY.reason };
}

/** Write the record, updating `item` too. The caller has authorized the item. */
export async function saveSqlBinding(item: WorkspaceItem, binding: SqlBinding): Promise<void> {
  const next: WorkspaceItem = {
    ...item,
    state: { ...(item.state || {}), sqlBinding: binding },
    updatedAt: new Date().toISOString(),
  };
  const items = await itemsContainer();
  await items.item(item.id, item.workspaceId).replace<WorkspaceItem>(next);
  item.state = next.state;
}

/** The record with one more target; the same target is stored once. */
export function withTarget(existing: RecordedSqlTarget[] | undefined, added: RecordedSqlTarget): RecordedSqlTarget[] {
  return [...list(existing).filter((r) => r.host !== added.host || r.database !== added.database), added];
}

/**
 * The same check for a run that holds only the item's id (mirror and CDC runs).
 * An item that cannot be read is refused.
 */
export async function refuseItemSqlTargetById(
  itemId: string,
  workspaceId: string,
  server: string,
  database: string,
): Promise<SqlTargetRefusal | null> {
  const items = await itemsContainer();
  let item: WorkspaceItem | undefined;
  try {
    item = (await items.item(itemId, workspaceId).read<WorkspaceItem>()).resource;
  } catch (e: any) {
    if (e?.code !== 404) throw e;
  }
  return refuseItemSqlTarget(item, server, database);
}

/** The part of a stored connection this rule reads. */
export interface ConsoleIdentityConnection {
  type: string;
  authMethod: string;
  host?: string;
  database?: string;
  consoleIdentityTarget?: RecordedSqlTarget;
}

const SQL_CONNECTION_TYPES = new Set(['azure-sql', 'generic-sql', 'synapse-dedicated', 'synapse-serverless']);

/** Does this connection sign in to a SQL server as the Console identity? */
export function usesConsoleIdentityForSql(conn: Pick<ConsoleIdentityConnection, 'type' | 'authMethod'>): boolean {
  return SQL_CONNECTION_TYPES.has(conn.type) && conn.authMethod === 'entra-mi';
}

/** Does the connection need a tenant admin before it can be used? */
export function connectionNeedsAdmin(conn: ConsoleIdentityConnection): boolean {
  if (!usesConsoleIdentityForSql(conn)) return false;
  const host = sqlHostKey(conn.host || '');
  if (!host) return true;
  if (isDeploymentTarget(host, conn.database)) return false;
  const rec = conn.consoleIdentityTarget;
  return !rec || rec.host !== host || rec.database !== (conn.database ? sqlDatabaseKey(conn.database) : undefined);
}

/** Throw when a stored connection may not sign in as the Console identity. */
export function assertConnectionAllowed(conn: ConsoleIdentityConnection): void {
  if (connectionNeedsAdmin(conn)) throw new SqlHostRefusedError(SQL_CONNECTION_ADMIN_ONLY.reason, 403, 'admin_only');
}
