/**
 * Responses for a refused SQL target. One envelope, so every editor can show
 * the reason and, to a tenant admin, a Connect button (`SqlConnectNotice`).
 */
import type { NextResponse } from 'next/server';
import { apiError } from './respond';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import {
  connectionNeedsAdmin,
  refuseItemSqlTarget,
  usesConsoleIdentityForSql,
  type ConsoleIdentityConnection,
  type SqlTargetRefusal,
} from '@/lib/azure/sql-connection-record';
import type { WorkspaceItem } from '@/lib/types/workspace';

export function sqlTargetRefused(
  session: SessionPayload,
  refusal: SqlTargetRefusal,
  target: { server: string; database?: string },
): NextResponse {
  return apiError(refusal.error, refusal.status, {
    code: refusal.code,
    reason: refusal.error,
    ...(refusal.code === 'admin_only' ? { sqlTarget: target, canConnect: isTenantAdmin(session) } : {}),
  });
}

/** `null` when the item may use the target, else the response to return. */
export function denyItemSqlTarget(
  session: SessionPayload,
  item: Pick<WorkspaceItem, 'state'> | null | undefined,
  server: string,
  database?: string,
): NextResponse | null {
  const refusal = refuseItemSqlTarget(item, server, database);
  return refusal ? sqlTargetRefused(session, refusal, { server, ...(database ? { database } : {}) }) : null;
}

/** For a route that runs before its item exists: `null` when the caller can edit the workspace. */
export async function denyWorkspaceEdit(session: SessionPayload, workspaceId: unknown): Promise<NextResponse | null> {
  const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  return id ? authorizeWorkspace(session, id) : apiError('workspaceId is required', 400);
}

/** May this caller test the connection as the Console identity? */
export function mayProbeAsConsole(session: SessionPayload, conn: ConsoleIdentityConnection): boolean {
  return isTenantAdmin(session) || (usesConsoleIdentityForSql(conn) && !connectionNeedsAdmin(conn));
}

/** The response for an error the SQL host policy raised; `null` for any other error. */
export function sqlPolicyResponse(e: unknown): NextResponse | null {
  const err = e as { message?: unknown; status?: unknown; code?: unknown; body?: { code?: unknown } } | null | undefined;
  const code = err?.code ?? err?.body?.code;
  if ((code !== 'sql_host_refused' && code !== 'admin_only') || typeof err?.status !== 'number') return null;
  const message = String(err.message || 'The SQL target was refused.');
  return apiError(message, err.status, { code, reason: message });
}
