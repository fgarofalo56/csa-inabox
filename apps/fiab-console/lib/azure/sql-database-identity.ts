/**
 * Which creation of an Azure SQL database a record is for. A name can be dropped
 * and created again, so a record also holds the server's ARM id and the
 * database's creation date. A create or restore that has not finished reports no
 * date yet: until it does, the record is matched on a tag that create set.
 */
import type { AzureSqlDatabase } from './azure-sql-client';
import { sqlAuthorizedSubscriptions } from './loom-subscriptions';
import { isLogicalSqlServerHost, sqlHostKey } from './sql-host-policy';

/** Tag a create or restore sets on the new database; its value is in the item's record. */
export const SQL_PROVISION_TAG = 'loom-provision-id';

export interface SqlDatabaseIdentity {
  /** ARM id of the logical server. */
  serverId?: string;
  /** `properties.creationDate` of the database. */
  createdAt?: string;
  provisionId?: string;
}

/** Two ARM timestamps for the same moment; the number of decimals may differ. */
export function sameInstant(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && (a === b || Date.parse(a) === Date.parse(b));
}

const SAME_TTL_MS = 60_000;
const same = new Map<string, number>();

/** Test hook: forget which databases Azure Resource Manager has confirmed. */
export function resetSqlIdentityCache(): void {
  same.clear();
}

export type IdentityCheck = { found: 'same'; createdAt?: string } | { found: 'other' } | { found: 'absent' };

/** Compare a recorded database with the one ARM has now. An ARM failure other than 404 is thrown. */
export async function checkDatabaseIdentity(id: SqlDatabaseIdentity, database: string): Promise<IdentityCheck> {
  const key = JSON.stringify([id.serverId, database, id.createdAt || id.provisionId]);
  if ((same.get(key) || 0) > Date.now()) return { found: 'same' };
  const { getDatabase } = await import('./azure-sql-client');
  let now: AzureSqlDatabase;
  try {
    now = await getDatabase(id.serverId!, database);
  } catch (e: any) {
    if (e?.status === 404) return { found: 'absent' };
    throw e;
  }
  const matches = id.createdAt
    ? sameInstant(now.creationDate, id.createdAt)
    : !!id.provisionId && now.tags?.[SQL_PROVISION_TAG] === id.provisionId;
  if (!matches) return { found: 'other' };
  same.set(key, Date.now() + SAME_TTL_MS);
  return { found: 'same', createdAt: now.creationDate };
}

/**
 * The identity of an existing database, for a record. `{}` when the host is not
 * a logical server ARM lists (a managed instance or a Synapse workspace): such a
 * record follows the name. A database that does not exist is thrown as a 404.
 */
export async function findDatabaseIdentity(host: string, database: string): Promise<SqlDatabaseIdentity> {
  if (!isLogicalSqlServerHost(host)) return {};
  const { getDatabase, listServers } = await import('./azure-sql-client');
  for (const sub of sqlAuthorizedSubscriptions()) {
    const server = (await listServers(sub)).find((s) => sqlHostKey(s.fqdn) === host);
    if (server) {
      const { creationDate } = await getDatabase(server.id, database);
      return creationDate ? { serverId: server.id, createdAt: creationDate } : {};
    }
  }
  return {};
}
