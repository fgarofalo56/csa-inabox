/**
 * How a SQL source may be read before its mirror or connector is saved.
 *
 * A stored connection with its own login is used as it is. Otherwise the Console
 * identity reads the source, and the same rule applies as for a saved item: the
 * database is a deployment target, or it is on the record of the item being
 * edited or of the stored connection. A tenant admin may read any other one. The
 * route has already checked that the caller can edit the workspace.
 */
import type { NextResponse } from 'next/server';
import { apiError, apiNotFound } from '@/lib/api/respond';
import { sqlTargetRefused } from '@/lib/api/sql-refusal';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { resolvePgAuthDescribed, resolveSqlAuth } from '@/lib/azure/connection-auth';
import { loadConnection } from '@/lib/azure/connections-store';
import type { SqlExplicitAuth } from '@/lib/azure/azure-sql-client';
import { unusableLogin } from '@/lib/azure/mirror-sql-gate';
import { verifyRecordedPostgresServer } from '@/lib/azure/postgres-connection-record';
import { connectionRecordsPostgres } from '@/lib/azure/postgres-sign-in';
import type { PgExplicitAuth } from '@/lib/azure/postgres-flex-client';
import {
  SQL_CONNECT_ADMIN_ONLY,
  connectionNeedsAdmin,
  refuseItemSqlTarget,
  usesConsoleIdentityForSql,
} from '@/lib/azure/sql-connection-record';
import { loadOwnedItem } from './item-crud';

export interface SqlSourceRequest {
  server: string;
  database: string;
  connectionId?: string;
  /** The saved item being edited, when there is one. */
  itemId?: unknown;
  itemType: string;
  /** The caller only reads the item. */
  readOnly?: boolean;
}

export async function sqlSourceAccess(
  session: SessionPayload,
  src: SqlSourceRequest,
): Promise<{ denied: NextResponse; auth?: undefined } | { denied?: undefined; auth?: SqlExplicitAuth }> {
  const auth = await resolveSqlAuth(session.claims.oid, src.connectionId);
  if (auth) return { auth };

  const itemId = typeof src.itemId === 'string' ? src.itemId.trim() : '';
  const item = itemId ? await loadOwnedItem(itemId, src.itemType, session.claims.oid, { session }) : null;
  if (itemId && !item) return { denied: apiNotFound() };
  let refusal = await refuseItemSqlTarget(item, src.server, src.database);
  if (refusal?.code !== 'admin_only') return refusal ? { denied: sqlTargetRefused(session, refusal, src) } : {};

  const conn = src.connectionId ? await loadConnection(session.claims.oid, src.connectionId) : null;
  if (conn?.consoleIdentityTarget && usesConsoleIdentityForSql(conn) && !connectionNeedsAdmin(conn)) {
    const connected = { state: { sqlBinding: { connected: [conn.consoleIdentityTarget] } } };
    refusal = await refuseItemSqlTarget(connected, src.server, src.database);
  }
  const denied = refusal ? requireTenantAdmin(session, SQL_CONNECT_ADMIN_ONLY) : null;
  return denied ? { denied } : {};
}

export const POSTGRES_SOURCE_ADMIN_ONLY = {
  reason:
    'Listing the tables of a PostgreSQL server that is not connected to this item needs a tenant admin. '
    + 'Use a connection with its own username and password, or type the tables as schema.table.',
};

/** The same rule for a PostgreSQL source, whose record names a server. */
export async function postgresSourceAccess(
  session: SessionPayload,
  src: Omit<SqlSourceRequest, 'database'>,
): Promise<{ denied: NextResponse; auth?: undefined } | { denied?: undefined; auth?: PgExplicitAuth }> {
  const { auth, descriptor } = await resolvePgAuthDescribed(session.claims.oid, src.connectionId);
  if (auth) return { auth };

  const itemId = typeof src.itemId === 'string' ? src.itemId.trim() : '';
  const item = itemId ? await loadOwnedItem(itemId, src.itemType, session.claims.oid, { session, allowReadRoles: src.readOnly }) : null;
  if (itemId && !item) return { denied: apiNotFound() };
  // A connection whose own login cannot be used is not replaced by the Console
  // identity, on a server the item has a record of either.
  if (descriptor.fallbackReason) {
    return { denied: apiError(unusableLogin(descriptor.fallbackReason), 400, { code: 'no_login' }) };
  }
  if (item) {
    const recorded = await verifyRecordedPostgresServer(item, src.server);
    if (recorded.ok) return {};
    if (recorded.code !== 'admin_only') return { denied: apiError(recorded.error, recorded.status, { code: recorded.code }) };
  }
  const conn = src.connectionId ? await loadConnection(session.claims.oid, src.connectionId) : null;
  if (conn && await connectionRecordsPostgres(conn, src.server)) return {};
  const denied = requireTenantAdmin(session, POSTGRES_SOURCE_ADMIN_ONLY);
  return denied ? { denied } : {};
}
