/**
 * POST /api/admin/api-gateway/cost-centers/backfill -> one-shot: a cost center for every existing workspace that has none.
 * Idempotent: the center id derives from the workspace id, so a second run reports created: 0.
 * Callers: an apiplane-admin / tenant-admin session, or the in-VNet runner e2e/run-apiplane-backfill-cost-centers.mjs
 * presenting the deploy-minted internal token (same pair of paths as /api/access-governance/sweep).
 */
import type { NextRequest } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { isSweepSystemCaller } from '@/lib/access/sweep-auth';
import { apiOk } from '@/lib/api/respond';
import { workspacesContainer } from '@/lib/azure/cosmos-client';
import { backfillCostCenters } from '@/lib/api-gateway/cost-centers/auto-bind';
import { getCostCenterDeps } from '@/lib/api-gateway/cost-centers/deps';
import { planeTenantFor, workspaceAdminOwners, type HookWorkspace } from '@/lib/api-gateway/cost-centers/workspace-hook';
import { serverError } from '@/lib/api-gateway/cost-centers/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function run(): Promise<Response> {
  try {
    const c = await workspacesContainer();
    const { resources } = await c.items
      .query<HookWorkspace & { state?: string }>('SELECT c.id, c.name, c.domain, c.tenantId, c.tid, c.ownerOid, c.state FROM c')
      .fetchAll();
    const live = resources.filter((w) => w.state !== 'Deleted');
    const items = [];
    for (const ws of live) items.push({ tenantId: planeTenantFor(ws), ws, owners: await workspaceAdminOwners(ws) });
    const report = await backfillCostCenters(getCostCenterDeps(), items);
    return apiOk({ data: { workspaces: live.length, ...report } });
  } catch (e) {
    return serverError(e);
  }
}

const adminRun = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async () => run()));

export async function POST(req: NextRequest) {
  if (req.headers && isSweepSystemCaller(req)) return run();
  return adminRun(req, { params: Promise.resolve({}) });
}
