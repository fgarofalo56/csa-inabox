/**
 * SQL Database detail / delete — Azure-native by DEFAULT (no-fabric-dependency.md).
 *
 * Mirrors the sibling list/create route (`../route.ts`). The canonical SQL editor
 * (UnifiedSqlDatabaseEditor, registered for `sql-database`) is fully ARM/TDS-native:
 * it reads the tenant database inventory from `/api/items/sql-databases`
 * (Microsoft.Sql/servers · managedInstances · Microsoft.DBforPostgreSQL/
 * flexibleServers) and drives objects through `/api/sqldb/*` over TDS. This legacy
 * per-item route is therefore NOT the UI's data source; it remains resolvable so any
 * legacy caller gets a graceful Azure-native response instead of the old
 * `NO_FABRIC_WS` 503 (which both violated no-fabric-dependency.md and was dead for
 * the UI).
 *
 * DEFAULT PATH (no env opt-in): GET returns an Azure-native record that points the
 * caller at the unified ARM inventory; DELETE returns an honest Azure infra-gate
 * (never a "bind a Fabric workspace" message).
 *
 * Fabric is STRICTLY opt-in: set `LOOM_SQL_DATABASE_BACKEND=fabric` AND bind a
 * Fabric workspace to the Loom workspace. Only then are the Fabric REST calls
 * reached. Absent either, Loom stays on the Azure-native path silently.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { workspacesContainer } from '@/lib/azure/cosmos-client';
import {
  getFabricSqlDatabase, deleteFabricSqlDatabase,
} from '@/lib/azure/fabric-client';
import type { Workspace } from '@/lib/types/workspace';
import { apiError } from '@/lib/api/respond';
import { fabricWorkspaceTarget } from '@/lib/auth/fabric-workspace-target';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Canonical Azure-native inventory the UnifiedSqlDatabaseEditor actually reads. */
const AZURE_INVENTORY_ENDPOINT = '/api/items/sql-databases';

/** Fabric is opt-in only (per no-fabric-dependency.md). */
function fabricBackendOptedIn(): boolean {
  return process.env.LOOM_SQL_DATABASE_BACKEND === 'fabric';
}

function err(error: string, status: number, extra?: Record<string, unknown>) {
  return apiError(error, status, extra);
}

async function loadWs(id: string, tenantId: string): Promise<Workspace | null> {
  const c = await workspacesContainer();
  try {
    const { resource } = await c.item(id, tenantId).read<Workspace>();
    return resource?.tenantId === tenantId ? resource : null;
  } catch (e: any) { if (e?.code === 404) return null; throw e; }
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return err('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);
  const id = (await ctx.params).id;

  // ---- Fabric path: STRICTLY opt-in (env + bound workspace) ----
  if (fabricBackendOptedIn()) {
    try {
      const ws = await loadWs(workspaceId, s.claims.oid);
      if (!ws) return err('workspace not found', 404);
      const { id: fabricWs, denied } = fabricWorkspaceTarget(s, ws);
      if (denied) return denied;
      if (fabricWs) {
        const value = await getFabricSqlDatabase(fabricWs, id);
        return NextResponse.json({ ok: true, backend: 'fabric', fabricWorkspaceId: fabricWs, sqlDatabase: value });
      }
      // Opted into Fabric but no workspace bound → fall through to Azure-native.
    } catch (e: any) {
      return err(e?.message || String(e), e?.status || 500, e?.hint ? { hint: e.hint } : undefined);
    }
  }

  // ---- Azure-native DEFAULT path ----
  // This legacy per-item route is not the UI's data source; the canonical editor
  // reads the unified ARM inventory and opens individual databases from there.
  // Return an Azure-native record that points the caller at the unified inventory —
  // never a Fabric gate.
  return NextResponse.json({
    ok: true,
    workspaceId,
    backend: 'azure-sql',
    sqlDatabase: {
      id,
      backend: 'azure-sql',
      inventoryEndpoint: AZURE_INVENTORY_ENDPOINT,
    },
    inventoryEndpoint: AZURE_INVENTORY_ENDPOINT,
    hint:
      'SQL databases are inventoried Azure-natively from the unified ARM endpoint ' +
      `(${AZURE_INVENTORY_ENDPOINT}: Microsoft.Sql/servers · managedInstances · ` +
      'Microsoft.DBforPostgreSQL/flexibleServers) and opened via the unified Azure SQL editor. ' +
      'No Fabric workspace is required.',
  });
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return err('unauthenticated', 401);
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);
  const id = (await ctx.params).id;

  // ---- Fabric path: STRICTLY opt-in (env + bound workspace) ----
  if (fabricBackendOptedIn()) {
    try {
      const ws = await loadWs(workspaceId, s.claims.oid);
      if (!ws) return err('workspace not found', 404);
      const { id: fabricWs, denied } = fabricWorkspaceTarget(s, ws);
      if (denied) return denied;
      if (fabricWs) {
        await deleteFabricSqlDatabase(fabricWs, id);
        return NextResponse.json({ ok: true, backend: 'fabric' });
      }
      // Opted in but no workspace bound → fall through to the Azure infra-gate.
    } catch (e: any) {
      return err(e?.message || String(e), e?.status || 500, e?.hint ? { hint: e.hint } : undefined);
    }
  }

  // ---- Azure-native DEFAULT path ----
  // Deleting an Azure SQL database is an ARM DELETE against an existing logical
  // server (Microsoft.Sql/servers/databases) — done through the unified Azure SQL
  // editor, which targets the canonical inventory endpoint. This legacy route does
  // not own that server selection, so return an honest Azure infra-gate (never a
  // "bind a Fabric workspace" message).
  return err(
    'Delete an Azure SQL database from the unified Azure SQL editor. ' +
    'It issues an ARM DELETE on Microsoft.Sql/servers/databases against the owning logical server; ' +
    'the console UAMI must hold Contributor (or SQL DB Contributor) on the target server\'s resource group.',
    501,
    {
      code: 'AZURE_NATIVE_DELETE',
      backend: 'azure-sql',
      inventoryEndpoint: AZURE_INVENTORY_ENDPOINT,
      hint:
        'Use the unified Azure SQL editor to delete this database (ARM DELETE ' +
        'Microsoft.Sql/servers/databases against its owning logical server). ' +
        'Required: the console UAMI granted Contributor / SQL DB Contributor on the ' +
        'server\'s resource group. No Fabric workspace is required.',
    },
  );
}
