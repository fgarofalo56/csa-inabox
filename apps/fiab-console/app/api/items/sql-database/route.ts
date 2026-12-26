/**
 * SQL Database list + create — Azure-native by DEFAULT (no-fabric-dependency.md).
 *
 * The canonical SQL editor (UnifiedSqlDatabaseEditor) is fully ARM/TDS-native:
 * it lists the tenant database inventory from `/api/items/sql-databases`
 * (Microsoft.Sql/servers · managedInstances · Microsoft.DBforPostgreSQL/
 * flexibleServers) and drives objects through `/api/sqldb/*` over TDS. This
 * legacy per-item route is therefore NOT the UI's data source; it remains
 * resolvable so any legacy caller gets a graceful Azure-native response instead
 * of the old `NO_FABRIC_WS` 503 (which both violated no-fabric-dependency.md and
 * was dead for the UI).
 *
 * DEFAULT PATH (no env opt-in): GET returns an Azure-native empty payload that
 * points the caller at the unified ARM inventory; POST returns an honest Azure
 * infra-gate (never a "bind a Fabric workspace" message).
 *
 * Fabric is STRICTLY opt-in: set `LOOM_SQL_DATABASE_BACKEND=fabric` AND bind a
 * Fabric workspace to the Loom workspace. Only then are the Fabric REST calls
 * reached. Absent either, Loom stays on the Azure-native path silently.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { readWorkspaceById } from '@/lib/auth/workspace-access';
import { authorizeWorkspace } from '@/lib/auth/workspace-guard';
import {
  listFabricSqlDatabases, createFabricSqlDatabase,
} from '@/lib/azure/fabric-client';
import { apiError } from '@/lib/api/respond';
import { consoleFabricTarget, denyFabricTarget } from '@/lib/auth/fabric-workspace-target';
import { asLoom } from '@/lib/auth/own-account';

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

export const GET = withSession(async (req, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);

  // ---- Fabric path: STRICTLY opt-in (env + bound workspace) ----
  if (fabricBackendOptedIn()) {
    try {
      const denied = await authorizeWorkspace(s, workspaceId, { allowReadRoles: true });
      if (denied) return denied;
      const target = consoleFabricTarget(await readWorkspaceById(workspaceId));
      const notApproved = denyFabricTarget(s, target);
      if (notApproved) return notApproved;
      const fabricWs = target.id;
      if (fabricWs) {
        const value = await asLoom('a tenant admin approved this Fabric workspace', () => listFabricSqlDatabases(fabricWs));
        return NextResponse.json({
          ok: true, workspaceId, backend: 'fabric', fabricWorkspaceId: fabricWs,
          sqlDatabases: value.map(v => ({
            id: v.id, displayName: v.displayName, description: v.description, type: v.type,
          })),
        });
      }
      // Opted into Fabric but no workspace bound → fall through to Azure-native.
    } catch (e: any) {
      return err(e?.message || String(e), e?.status || 500, e?.hint ? { hint: e.hint } : undefined);
    }
  }

  // ---- Azure-native DEFAULT path ----
  // This legacy per-item route is not the UI's data source; the canonical
  // editor reads the unified ARM inventory. Return an Azure-native empty payload
  // and point the caller there — never a Fabric gate.
  return NextResponse.json({
    ok: true,
    workspaceId,
    backend: 'azure-sql',
    sqlDatabases: [],
    inventoryEndpoint: AZURE_INVENTORY_ENDPOINT,
    hint:
      'SQL databases are inventoried Azure-natively from the unified ARM endpoint ' +
      `(${AZURE_INVENTORY_ENDPOINT}: Microsoft.Sql/servers · managedInstances · ` +
      'Microsoft.DBforPostgreSQL/flexibleServers) and edited via the unified Azure SQL editor. ' +
      'No Fabric workspace is required.',
  });
});

export const POST = withSession(async (req, { session: s }) => {
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return err('workspaceId required', 400);
  const body = await req.json().catch(() => ({}));
  const displayName = String(body?.displayName || '').trim();
  if (!displayName) return err('displayName required', 400);

  // ---- Fabric path: STRICTLY opt-in (env + bound workspace) ----
  if (fabricBackendOptedIn()) {
    try {
      const denied = await authorizeWorkspace(s, workspaceId);
      if (denied) return denied;
      const target = consoleFabricTarget(await readWorkspaceById(workspaceId));
      const notApproved = denyFabricTarget(s, target);
      if (notApproved) return notApproved;
      const fabricWs = target.id;
      if (fabricWs) {
        const created = await asLoom('a tenant admin approved this Fabric workspace', () => createFabricSqlDatabase(fabricWs, {
          displayName,
          description: body?.description,
          definition: body?.definition,
        }));
        return NextResponse.json({ ok: true, backend: 'fabric', sqlDatabase: created });
      }
      // Opted in but no workspace bound → fall through to the Azure infra-gate.
    } catch (e: any) {
      return err(e?.message || String(e), e?.status || 500, e?.hint ? { hint: e.hint } : undefined);
    }
  }

  // ---- Azure-native DEFAULT path ----
  // Provisioning an Azure SQL database is an ARM PUT against an existing logical
  // server (Microsoft.Sql/servers/databases) — done through the unified Azure SQL
  // editor's Provision tab, which targets the canonical inventory endpoint. This
  // legacy route does not own that server selection, so return an honest Azure
  // infra-gate (never a "bind a Fabric workspace" message).
  return err(
    'Create an Azure SQL database from the unified Azure SQL editor (Provision tab). ' +
    'It issues an ARM PUT on Microsoft.Sql/servers/databases against an existing logical server; ' +
    'the console UAMI must hold Contributor (or SQL DB Contributor) on the target server\'s resource group.',
    501,
    {
      code: 'AZURE_NATIVE_PROVISION',
      backend: 'azure-sql',
      inventoryEndpoint: AZURE_INVENTORY_ENDPOINT,
      hint:
        'Use the unified Azure SQL editor → Provision (ARM PUT Microsoft.Sql/servers/databases). ' +
        'Required: an existing logical server in inventory and the console UAMI granted Contributor / ' +
        'SQL DB Contributor on its resource group. No Fabric workspace is required.',
    },
  );
});
