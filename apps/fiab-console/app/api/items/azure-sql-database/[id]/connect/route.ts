/**
 * POST /api/items/azure-sql-database/[id]/connect
 *   body { family, server, database }
 *   Binds the selected Azure database (SQL DB / MI / PostgreSQL flexible
 *   server) to the Loom item's persisted state in Cosmos, so the editor
 *   re-opens on the same connection AND the /query + /copilot routes can derive
 *   their execution target from it (authority binding — #2723). Mirrors the
 *   catalog item to AI Search (via updateOwnedItem).
 *
 * `id === 'new'` is rejected — the editor must create the item first
 * (POST /api/items/azure-sql-database) before binding a connection.
 *
 * ITEM TYPE IS RESOLVED, NOT ASSUMED (GHSA-v8r7-c2p5-mjf2, second pass).
 * `UnifiedSqlDatabaseEditor` is registered for THREE slugs — `azure-sql-database`,
 * `postgres-flexible-server` and `sql-database` (lib/editors/registry.ts) — and
 * it posts every bind here regardless of which one the item actually is. With
 * `ITEM_TYPE` hard-coded, a `postgres-flexible-server` item (a real creatable
 * slug: `searchOnly:true` hides it from browse, but the search branch of
 * `new-item-dialog.tsx` deliberately does not filter searchOnly) could NEVER
 * bind — and once the execution routes started deriving their target from the
 * binding, that turned into a 404 on every one of them. So this route resolves
 * the id across the editor's whole family and writes back against the type the
 * item actually has.
 */

import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { apiNotFound } from '@/lib/api/respond';
import {
  SQL_EDITOR_ITEM_TYPES, admitGovernedServer, boundConnection, loadOwnedSqlItem, scopeRefused,
} from '@/app/api/items/_lib/sql-server-scope';
import { getServer } from '@/lib/azure/postgres-flex-client';
import { auditPostgresConnection } from '@/lib/azure/postgres-connection-audit';
import { updateOwnedItem, jerr } from '../../../_lib/item-crud';
import { isPlatformPostgres, PLATFORM_SERVER_REFUSAL } from '@/lib/azure/postgres-host-policy';
import { denyItemSqlTarget } from '@/lib/api/sql-refusal';
import {
  creationDate, readPostgresBinding, savePostgresBinding, verifyRecordedPostgresServer, POSTGRES_CONNECT_ADMIN_ONLY,
} from '@/lib/azure/postgres-connection-record';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FAMILIES = new Set(['azure-sql', 'managed-instance', 'postgres']);

export const POST = withSession<{ id: string }>(async (req, { session, params }) => {
  const { id } = params;
  if (!id) return apiNotFound();

  // Owner-scoped resolution across every slug this editor serves. Each candidate
  // runs the same `loadOwnedItem` owner / workspace-ACL check, so trying several
  // cannot widen access — a foreign item resolves for none of them.
  const item = await loadOwnedSqlItem(id, session, SQL_EDITOR_ITEM_TYPES);
  if (!item) return apiNotFound();

  const body = await req.json().catch(() => ({}));
  const family = String(body?.family || '').trim();
  const server = String(body?.server || '').trim();
  const database = String(body?.database || '').trim();
  if (!FAMILIES.has(family)) return jerr('family must be one of azure-sql | managed-instance | postgres', 400);
  if (!server) return jerr('server is required', 400);

  if (family === 'postgres' && isPlatformPostgres({ name: server, fqdn: server })) {
    return jerr(PLATFORM_SERVER_REFUSAL, 403);
  }

  // An Azure SQL database the item has no record of is connected first, by a
  // tenant admin (`/api/items/[type]/[id]/sql-connection`). Selecting only a
  // server is saved as before: it permits nothing.
  if (family !== 'postgres' && database) {
    const denied = await denyItemSqlTarget(session, item, server, database);
    if (denied) return denied;
  }

  // An existing PostgreSQL server the item has no record of needs a tenant
  // admin, and the record says who connected which server.
  const previous = boundConnection(item);
  let recordedNow = false;
  if (family === 'postgres') {
    const recorded = await verifyRecordedPostgresServer(item, server);
    if (!recorded.ok && recorded.code !== 'admin_only') return jerr(recorded.error, recorded.status);
    if (!recorded.ok) {
      const denied = requireTenantAdmin(session, POSTGRES_CONNECT_ADMIN_ONLY);
      if (denied) return denied;
      const admitted = admitGovernedServer(server, 'postgres');
      if (!admitted.ok) return scopeRefused(admitted);
      let found;
      let createdAt: string;
      try {
        found = await getServer(admitted.server);
        createdAt = creationDate(found);
      } catch (e: any) {
        return jerr(`Could not read PostgreSQL server '${server}': ${e?.message || String(e)}`, e?.status || 502);
      }
      await savePostgresBinding(item, (b) => ({
        ...b,
        connected: {
          server,
          id: found.id,
          createdAt,
          setBy: session.claims.upn || session.claims.oid,
          setByOid: session.claims.oid,
          at: new Date().toISOString(),
        },
      }));
      recordedNow = true;
    }
  }

  // MERGE the connection into the item's existing state (never replace it): the
  // /query + /copilot routes DERIVE their authority from state.connection
  // (#2723), and binding must not wipe sibling state (mirror status, sensitivity
  // label, …). `item` is the owner-scoped item resolved above; its OWN itemType
  // is what the write-back is keyed on.
  // The records are left out of the body: the update carries the stored ones.
  const { postgresBinding: _postgres, sqlBinding: _sql, ...state } = (item.state ?? {}) as Record<string, unknown>;
  const updated = await updateOwnedItem(id, item.itemType, session.claims.oid, {
    state: {
      ...state,
      connection: { family, server, database: database || undefined, boundAt: new Date().toISOString() },
    },
  });
  if (!updated) return jerr('item not found or not owned by your tenant', 404);
  if (family === 'postgres' && (recordedNow || previous.server !== server)) {
    await auditPostgresConnection(session, item, previous.family === 'postgres' ? previous.server : '', server);
  }
  return NextResponse.json({ ok: true, item: updated });
});

/**
 * GET — the item's connection, who connected its PostgreSQL server when that is
 * recorded, and whether this caller may connect an existing one.
 */
export const GET = withSession<{ id: string }>(async (_req, { session, params }) => {
  const item = params.id
    ? await loadOwnedSqlItem(params.id, session, SQL_EDITOR_ITEM_TYPES, { allowReadRoles: true })
    : null;
  if (!item) return apiNotFound();
  const connection = boundConnection(item);
  const { connected } = readPostgresBinding(item);
  const current = connected && connected.server === connection.server ? connected : null;
  const recorded = connection.server
    ? (await verifyRecordedPostgresServer(item, connection.server)).ok
    : false;
  return NextResponse.json({
    ok: true,
    connection,
    connectedBy: current ? { setBy: current.setBy, at: current.at } : null,
    recorded,
    canConnectExisting: isTenantAdmin(session),
    reason: POSTGRES_CONNECT_ADMIN_ONLY.reason,
  });
});
