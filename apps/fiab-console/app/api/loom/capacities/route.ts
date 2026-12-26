/**
 * GET /api/loom/capacities — Fabric / Power BI Premium capacities the
 * Console UAMI can see. Drives the workspace-create Capacity dropdown
 * so the user picks a real, addressable capacity instead of typing
 * "F64" as free text.
 *
 * Returns 503 with a structured remediation hint when the UAMI is not
 * yet authorized in the Power BI tenant (matches the same pattern as
 * /api/powerbi/workspaces).
 */

import { refusedOwnAccount } from '@/lib/auth/own-account';
import { NextResponse } from 'next/server';
import {
  listFabricCapacities,
  FabricError,
  fabricHint,
  fabricCapacityBackendEnabled,
  FABRIC_CAPACITY_OPT_IN_NOTE,
} from '@/lib/azure/fabric-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async () => {
  // Azure-native DEFAULT (no-fabric-dependency.md): never call Fabric unless the
  // capacity backend is explicitly opted in. The workspace-create Capacity step
  // is optional, so an empty list keeps the Azure-native path silent.
  if (!fabricCapacityBackendEnabled()) {
    return NextResponse.json({ ok: true, capacities: [], fabricOptIn: false, note: FABRIC_CAPACITY_OPT_IN_NOTE });
  }
  try {
    const capacities = await listFabricCapacities();
    return NextResponse.json({ ok: true, capacities, fabricOptIn: true });
  } catch (e: any) {
    const status = e instanceof FabricError ? e.status : 502;
    return NextResponse.json(
      {
        ok: false,
        error: e?.message || String(e),
        endpoint: e?.endpoint,
        hint: refusedOwnAccount(e) ? undefined : fabricHint(status),
      },
      { status },
    );
  }
});
