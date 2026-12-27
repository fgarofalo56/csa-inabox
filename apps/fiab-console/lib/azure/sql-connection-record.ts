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
 * A record is for one database: its exact name and, on a logical server, the
 * creation date Azure reports. Both are checked at use, so a similar name, or a
 * database created later under the same name, needs its own record.
 *
 * The default Azure SQL database of the deployment needs no record. Its own Synapse
 * workspace is shared: a signed-in caller needs the Scale role for the dedicated
 * pool and tenant admin for the serverless endpoint (`shared-pool-access.ts`), and a
 * run without a caller needs a record.
 *
 * A stored connection that signs in as the Console identity carries the same
 * record on its own document (`consoleIdentityTarget`). A connection with its
 * own login needs none.
 */
import { itemsContainer } from '@/lib/azure/cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { updateItemState } from './item-state-update';
import { requestSession } from './endpoint-host-policy';
import { checkDatabaseIdentity, sameInstant, type SqlDatabaseIdentity } from './sql-database-identity';
import {
  PLATFORM_DATABASE_REFUSAL,
  SqlHostRefusedError,
  deploymentSynapseHosts,
  isPlatformSqlDatabase,
  sameSqlDatabase,
  sqlHostKey,
} from './sql-host-policy';

export interface RecordedSqlTarget extends SqlDatabaseIdentity {
  /** Normalized FQDN. */
  host: string;
  /** The database name as it was given; absent when only the server was connected. */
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
  code: 'admin_only' | 'platform_database' | 'database_not_ready' | 'database_not_found' | 'server_lookup_failed';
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
  identity: SqlDatabaseIdentity = {},
): RecordedSqlTarget {
  return {
    host: sqlHostKey(server),
    ...(database ? { database } : {}),
    ...identity,
    setBy: who.upn || who.oid,
    setByOid: who.oid,
    at: new Date().toISOString(),
  };
}

/** True for a server or database that the deployment itself configured, which every item shares. */
export function isSharedSqlTarget(server: string, database?: string): boolean {
  const host = sqlHostKey(server);
  return !!host && isDeploymentTarget(host, database);
}

/** A target the deployment itself configured for every item. */
function isDeploymentTarget(host: string, database: string | undefined): boolean {
  if (deploymentSynapseHosts().includes(host)) return true;
  const env = process.env;
  const server = env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER || env.LOOM_AZURE_SQL_DEFAULT_SERVER;
  const db = (env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB || env.LOOM_AZURE_SQL_DEFAULT_DB || '').trim();
  return !!server && !!db && !!database && sqlHostKey(server) === host && sameSqlDatabase(host, db, database);
}

const list = (v: RecordedSqlTarget[] | undefined) => (Array.isArray(v) ? v : []);

/** The records that name this database; `r.database` absent never matches a named one. */
const naming = (records: RecordedSqlTarget[] | undefined, host: string, database: string) =>
  list(records).filter((r) => r?.host === host && !!r.database && sameSqlDatabase(host, r.database, database));

const NOT_RECORDED: SqlTargetRefusal = { status: 403, code: 'admin_only', error: SQL_CONNECT_ADMIN_ONLY.reason };

/** How long a database Loom asked Azure to create may be missing before it counts as gone. */
const CREATE_GRACE_MS = 30 * 60_000;

/** Is the database a record names still the one it was made for? `null` when it is. */
async function refuseRecord(
  item: RecordedItem,
  rec: RecordedSqlTarget,
  provisioned: boolean,
): Promise<SqlTargetRefusal | null> {
  if (!rec.serverId || !(rec.createdAt || rec.provisionId)) return provisioned ? NOT_RECORDED : null;
  const name = rec.database!;
  try {
    const now = await checkDatabaseIdentity(rec, name);
    if (now.found === 'other') {
      return {
        ...NOT_RECORDED,
        error: `The database '${name}' on ${rec.host} is not the one recorded for this item: its identity in Azure is different. ${NOT_RECORDED.error}`,
      };
    }
    if (now.found === 'absent') {
      return !rec.createdAt && Date.now() - Date.parse(rec.at) < CREATE_GRACE_MS
        ? { status: 409, code: 'database_not_ready', error: `Azure does not list '${name}' yet. It was requested recently; try again in a few minutes.` }
        : { status: 404, code: 'database_not_found', error: `Azure does not list a database named '${name}' on ${rec.host}.` };
    }
    if (!rec.createdAt && now.createdAt) await pinCreation(item, rec, now.createdAt);
    return null;
  } catch (e: any) {
    return {
      status: 503, code: 'server_lookup_failed',
      error: `Could not check '${name}' with Azure Resource Manager: ${e?.message || String(e)}`,
    };
  }
}

/** From the first use on, a created database is matched on its creation date. */
async function pinCreation(item: RecordedItem, rec: RecordedSqlTarget, createdAt: string): Promise<void> {
  if (!item?.id || !item.workspaceId) return;
  try {
    await saveSqlBinding(item as Pick<WorkspaceItem, 'id' | 'workspaceId' | 'state'>, (b) => ({
      ...b,
      provisioned: list(b.provisioned).map((r) => (r.provisionId === rec.provisionId ? { ...r, createdAt } : r)),
    }));
  } catch (e: any) {
    // The tag matched, so the use goes ahead; the next one pins it.
    console.warn('[sql-connection] creation date not recorded:', e?.message || e);
  }
}

type RecordedItem = (Pick<WorkspaceItem, 'state'> & Partial<Pick<WorkspaceItem, 'id' | 'workspaceId'>>) | null | undefined;

/**
 * `null` when the item may use the target. Pass no `database` for an action on
 * the server itself; that needs an admin's connection to the server, and a
 * database Loom created there does not count.
 */
export async function refuseItemSqlTarget(
  item: RecordedItem,
  server: string,
  database?: string,
): Promise<SqlTargetRefusal | null> {
  if (database !== undefined && isPlatformSqlDatabase(server, database)) {
    return { status: 403, code: 'platform_database', error: PLATFORM_DATABASE_REFUSAL };
  }
  const host = sqlHostKey(server);
  const { connected, provisioned } = readSqlBinding(item);
  if (host) {
    const shared = deploymentSynapseHosts().includes(host);
    if (shared) {
      const { mayRunAnySqlAt, POOL_SQL_REFUSED, synapseEndpoint } = await import('@/lib/api/shared-pool-access');
      const session = requestSession();
      const endpoint = synapseEndpoint(host)!;
      if (await mayRunAnySqlAt(endpoint, session)) return null;
      if (session) {
        return {
          status: 403, code: 'admin_only',
          error: endpoint === 'pool' ? `${POOL_SQL_REFUSED}.` : 'Using the serverless SQL endpoint of this deployment by its server name needs a tenant admin.',
        };
      }
    } else if (isDeploymentTarget(host, database)) return null;
    if (database === undefined) {
      if (list(connected).some((r) => r?.host === host)) return null;
    } else {
      let refusal: SqlTargetRefusal | null = null;
      for (const rec of naming(connected, host, database)) {
        refusal = await refuseRecord(item, rec, false);
        if (!refusal) return null;
      }
      for (const rec of naming(provisioned, host, database)) {
        refusal = await refuseRecord(item, rec, true);
        if (!refusal) return null;
      }
      if (refusal) return refusal;
    }
  }
  return NOT_RECORDED;
}

/**
 * Was a dropped database one of this item's? Its name and the creation date
 * Azure reports for it must both match a record.
 */
export function recordsDroppedDatabase(
  item: Pick<WorkspaceItem, 'state'>,
  server: string,
  dropped: { databaseName: string; creationDate?: string },
): boolean {
  const host = sqlHostKey(server);
  const { connected, provisioned } = readSqlBinding(item);
  return !!host && !!dropped.creationDate && [...list(connected), ...list(provisioned)].some(
    (r) => r?.host === host && !!r.database && sameSqlDatabase(host, r.database, dropped.databaseName)
      && sameInstant(r.createdAt, dropped.creationDate),
  );
}

/**
 * Change the record on the item as it is stored now, updating `item.state` too.
 * The caller has authorized the item.
 */
export async function saveSqlBinding(
  item: Pick<WorkspaceItem, 'id' | 'workspaceId' | 'state'>,
  change: (binding: SqlBinding) => SqlBinding,
): Promise<void> {
  const next = await updateItemState(item, (state) => ({ ...state, sqlBinding: change(readSqlBinding({ state })) }));
  item.state = next.state;
}

/** Does a record name exactly this target (a server alone when `database` is absent)? */
export function isSameTarget(rec: RecordedSqlTarget, host: string, database: string | undefined): boolean {
  if (rec.host !== host || !rec.database !== !database) return false;
  return !database || sameSqlDatabase(host, rec.database!, database);
}

/** The record with one more target; the same target is stored once. */
export function withTarget(existing: RecordedSqlTarget[] | undefined, added: RecordedSqlTarget): RecordedSqlTarget[] {
  return [...list(existing).filter((r) => !isSameTarget(r, added.host, added.database)), added];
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
  return !rec || !isSameTarget(rec, host, conn.database || undefined);
}

/** Throw when a stored connection may not sign in as the Console identity. */
export function assertConnectionAllowed(conn: ConsoleIdentityConnection): void {
  if (connectionNeedsAdmin(conn)) throw new SqlHostRefusedError(SQL_CONNECTION_ADMIN_ONLY.reason, 403, 'admin_only');
}
