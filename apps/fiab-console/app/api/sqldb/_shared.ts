/**
 * Shared plumbing for the Azure SQL / Fabric SQL database object-navigator
 * BFF routes (`/api/sqldb/<group>`). Each route:
 *   1. validates the session cookie and the caller's access to the item
 *      (`?id=`): read access to list, write access to change,
 *   2. resolves the target TDS connection from the request, the item's
 *      connection or the env defaults, and checks the item may use it. An id
 *      that names no item is 404,
 *   3. applies the honest config gate ({@link sqlConfigGate}) when no
 *      connection can be resolved,
 *   4. runs real `sys.*` catalog queries over TDS and returns `{ ok, ... }`.
 *
 * Underscore-prefixed file — Next.js does not treat this as a route.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { consoleFabricTarget, denyFabricTarget } from '@/lib/auth/fabric-workspace-target';
import { asLoom } from '@/lib/auth/own-account';
import { readWorkspaceById } from '@/lib/auth/workspace-access';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import { getFabricSqlDatabaseConnection, FabricError } from '@/lib/azure/fabric-client';
import { AzureSqlError } from '@/lib/azure/azure-sql-client';
import { admitFabricSqlTarget, SqlHostRefusedError } from '@/lib/azure/sql-host-policy';
import { denyItemSqlTarget } from '@/lib/api/sql-refusal';
import { SQL_EDITOR_ITEM_TYPES, boundConnection, loadOwnedSqlItem } from '@/app/api/items/_lib/sql-server-scope';
import { sqlConfigGate } from '@/lib/azure/sql-objects-client';

export interface SqlDbRouteContext {
  server: string;
  database: string;
  oid: string;
  itemId: string | null;
}

export type SqlDbGuardResult =
  | { ctx: SqlDbRouteContext; res?: undefined }
  | { ctx?: undefined; res: NextResponse };

/**
 * Authorize the caller and resolve the TDS connection.
 *
 * `?id=` is a Loom SQL item: `?server=` / `?database=` select a target, else
 * the item's own connection, else the env defaults. Whichever it is, the item
 * must be allowed to use it (`denyItemSqlTarget`).
 *
 * `?id=` is a Fabric SQL database of `?workspaceId=` (opt-in, no Loom item):
 * the caller has the same access to the workspace, a tenant admin approved its
 * Fabric workspace, and the target is what Fabric returns for that id, else 404.
 * A server in the request and the env defaults are not used here.
 *
 * If neither yields a server the honest gate fires.
 */
export async function guardSqlDbRequest(req: NextRequest): Promise<SqlDbGuardResult> {
  const session = getSession();
  if (!session) {
    return { res: NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 }) };
  }

  const itemId = req.nextUrl.searchParams.get('id')?.trim() || null;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId')?.trim() || null;
  // Explicit Azure SQL connection override (Unified editor binds the
  // user-selected ARM server/database here).
  const serverOverride = req.nextUrl.searchParams.get('server')?.trim() || '';
  const databaseOverride = req.nextUrl.searchParams.get('database')?.trim() || '';

  if (!itemId || itemId === 'new') {
    return {
      res: NextResponse.json({
        ok: false, code: 'item_required', error: 'Save this item first, then browse its database.',
      }, { status: 400 }),
    };
  }

  const item = await loadOwnedSqlItem(itemId, session, SQL_EDITOR_ITEM_TYPES, {
    allowReadRoles: req.method === 'GET',
  });
  let server = '';
  let database = '';
  if (item) {
    const bound = boundConnection(item);
    server = serverOverride || bound.server;
    database = databaseOverride || (server === bound.server ? bound.database : '');
  } else if (!workspaceId) {
    return { res: NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 }) };
  } else {
    try {
      const denied = await authorizeWorkspace(session, workspaceId, { allowReadRoles: req.method === 'GET' });
      if (denied) return { res: denied };
      // Fabric is strictly opt-in: only resolve a Fabric SQL connection when a
      // Fabric workspace is actually bound. When it is not, the id names nothing
      // here and the answer is 404, never a "bind a Fabric workspace" gate.
      const fabricTarget = consoleFabricTarget(await readWorkspaceById(workspaceId));
      const notApproved = denyFabricTarget(session, fabricTarget);
      if (notApproved) return { res: notApproved };
      if (fabricTarget.id) {
        const conn = await asLoom('a tenant admin approved this Fabric workspace', () => getFabricSqlDatabaseConnection(fabricTarget.id, itemId));
        if (conn) { server = admitFabricSqlTarget(conn); database = conn.database; }
      }
    } catch (e: any) {
      const status = e instanceof FabricError || e instanceof SqlHostRefusedError ? e.status : 502;
      return { res: NextResponse.json({ ok: false, error: e?.message || String(e), hint: e?.hint }, { status }) };
    }
    // Neither a Loom item nor a database of the bound Fabric workspace.
    if (!server) return { res: NextResponse.json({ ok: false, error: 'item not found' }, { status: 404 }) };
  }

  // A saved item without a connection uses the env defaults (same vars the SQL editors read).
  if (!server) {
    server = (process.env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_SERVER || process.env.LOOM_AZURE_SQL_DEFAULT_SERVER || '').trim();
    database = database || (process.env.NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB || process.env.LOOM_AZURE_SQL_DEFAULT_DB || '').trim();
  }
  if (item && server && database) {
    const denied = await denyItemSqlTarget(session, item, server, database);
    if (denied) return { res: denied };
  }

  const gate = sqlConfigGate(server);
  if (gate) {
    return {
      res: NextResponse.json({
        ok: false,
        code: 'not_configured',
        error: `Azure SQL connection not configured: set ${gate.missing}.`,
        missing: gate.missing,
      }, { status: 503 }),
    };
  }
  if (!database) {
    return {
      res: NextResponse.json({
        ok: false,
        code: 'not_configured',
        error: 'Azure SQL database name not resolved (no bound connection and NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB unset).',
        missing: 'NEXT_PUBLIC_LOOM_AZURE_SQL_DEFAULT_DB',
      }, { status: 503 }),
    };
  }

  return { ctx: { server, database, oid: session.claims.oid, itemId } };
}

/** Map a thrown error to the right status + JSON envelope. */
export function sqlDbError(e: any): NextResponse {
  const status = e instanceof AzureSqlError ? e.status : 502;
  return NextResponse.json({
    ok: false,
    error: e?.message || String(e),
    code: e?.code,
    sqlNumber: e?.number,
  }, { status });
}
