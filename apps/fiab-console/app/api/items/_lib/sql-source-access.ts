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
import { apiNotFound } from '@/lib/api/respond';
import { sqlTargetRefused } from '@/lib/api/sql-refusal';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { resolveSqlAuth } from '@/lib/azure/connection-auth';
import { loadConnection } from '@/lib/azure/connections-store';
import type { SqlExplicitAuth } from '@/lib/azure/azure-sql-client';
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
