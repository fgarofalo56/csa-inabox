/**
 * GET  /api/admin/scaling/capacity — list Fabric + Power BI Premium capacities.
 * POST /api/admin/scaling/capacity — { resourceId, sku } scale a capacity.
 *
 * Reads Fabric REST /v1/capacities for the inventory list, then issues an
 * ARM PATCH against Microsoft.Fabric/capacities/{n} or
 * Microsoft.PowerBIDedicated/capacities/{n} based on the resource id.
 *
 * No mocks — every result hits real REST. If the UAMI lacks the Power BI
 * tenant SP toggle the GET surfaces the 401/403 verbatim so the admin
 * sees the precise remediation.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withDlzAccess } from '@/lib/api/route-toolkit';
import { denyUnlessDeploymentResource } from '@/lib/api/deployment-resource';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { readMonitorConfig } from '@/lib/azure/monitor-client';
import {
  listFabricCapacities,
  updateCapacitySku,
  fabricCapacityBackendEnabled,
  FABRIC_CAPACITY_OPT_IN_NOTE,
} from '@/lib/azure/fabric-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withDlzAccess('scaling', async () => {
  // Azure-native DEFAULT (no-fabric-dependency.md): the workspace-settings
  // Capacity dropdown and this Scale-by-SKU surface must NOT hard-call Fabric
  // nor surface an "enable Service principals can use Fabric APIs" error. Only
  // enumerate real capacities when the Fabric capacity backend is opted in.
  if (!fabricCapacityBackendEnabled()) {
    return NextResponse.json({ ok: true, capacities: [], fabricOptIn: false, note: FABRIC_CAPACITY_OPT_IN_NOTE });
  }
  try {
    const capacities = await listFabricCapacities();
    return NextResponse.json({ ok: true, capacities, fabricOptIn: true });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || String(e), hint: e?.hint },
      { status: e?.status === 401 || e?.status === 403 ? e.status : 502 },
    );
  }
});

export const POST = withDlzAccess('scaling', async (req: NextRequest, { session }) => {
  const body = await req.json().catch(() => ({})) as { resourceId?: string; sku?: string };
  if (!body?.resourceId) {
    return NextResponse.json({ ok: false, error: 'resourceId required (ARM id of the capacity)' }, { status: 400 });
  }
  if (!body?.sku) {
    return NextResponse.json({ ok: false, error: 'sku required (e.g. F8, F64, P1)' }, { status: 400 });
  }
  try {
    const foreign = await denyUnlessDeploymentResource(body.resourceId);
    if (foreign?.status === 403 && !requireTenantAdmin(session)) {
      const groups = readMonitorConfig().resourceGroups.join(', ');
      return NextResponse.json({
        ok: false,
        code: 'not_deployment_resource',
        error: `Loom resizes only capacities in its own resource groups (${groups}). This one is in ${body.resourceId.split('/')[4]}. Resize it in the Azure portal.`,
      }, { status: 403 });
    }
    if (foreign) return foreign;
    const result = await updateCapacitySku(body.resourceId, body.sku);
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, error: e?.message || String(e), hint: e?.hint },
      { status: e?.status || 502 },
    );
  }
});
