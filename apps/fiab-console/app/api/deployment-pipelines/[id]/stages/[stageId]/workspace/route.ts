/**
 * Stage ↔ workspace assignment for a Fabric deployment pipeline stage.
 *
 *   POST   /api/deployment-pipelines/[id]/stages/[stageId]/workspace
 *            body { workspaceId }  → assign a (vacant) workspace to the stage
 *   DELETE /api/deployment-pipelines/[id]/stages/[stageId]/workspace
 *            → unassign the workspace (loses that stage's history + rules)
 *
 * Real Fabric REST:
 *   POST /v1/deploymentPipelines/{id}/stages/{sid}/assignWorkspace
 *     https://learn.microsoft.com/rest/api/fabric/core/deployment-pipelines/assign-workspace-to-stage
 *   POST /v1/deploymentPipelines/{id}/stages/{sid}/unassignWorkspace
 *     https://learn.microsoft.com/rest/api/fabric/core/deployment-pipelines/unassign-workspace-from-stage
 *
 * Shape: { ok:true, data: { assigned|unassigned: true } }
 * Gate: Fabric 401/403 → 200 { ok:false, gate }.
 *
 * Access: tenant admin.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  assignWorkspaceToStage,
  unassignWorkspaceFromStage,
  listDeploymentPipelineStages,
  FabricError,
  fabricHint,
} from '@/lib/azure/fabric-client';
import { apiServerError } from '@/lib/api/respond';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { FABRIC_ALM_ADMIN_ONLY } from '@/lib/api/fabric-alm-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gateOrError(e: unknown) {
  // Stage↔workspace assignment is Fabric-only. SPN-unauthorized responses come
  // back not only as 401/403 but also as a Fabric `UnknownError` / 5xx — the
  // audit (B2) flagged those falling through to a raw 500. Map ALL FabricError
  // to the honest authorization gate.
  if (e instanceof FabricError) {
    return NextResponse.json({
      ok: false,
      gate: {
        missing: ['Fabric API authorization', 'Pipeline admin + workspace admin role'],
        message: e.hint || fabricHint(e.status) || (e as Error).message ||
          'Fabric returned an unexpected error. Assigning a workspace to a pipeline stage requires the Console UAMI to be authorized for Fabric with pipeline + workspace admin rights.',
      },
    });
  }
  return apiServerError(e);
}

export const POST = withTenantAdmin<{ id: string; stageId: string }>(async (req: NextRequest, { session: s, params }) => {
  const { id, stageId } = params;
  if (!id || !stageId) return NextResponse.json({ ok: false, error: 'pipeline id and stageId required' }, { status: 400 });

  const body = await req.json().catch(() => ({}));
  const workspaceId = String(body?.workspaceId || '').trim();
  if (!workspaceId) return NextResponse.json({ ok: false, error: 'workspaceId required' }, { status: 400 });

  try {
    // A workspace can only belong to one stage of a pipeline
    // (learn.microsoft.com/fabric/cicd/deployment-pipelines/assign-pipeline,
    // limitation 1.2). Reject re-using a workspace already assigned to a
    // different stage up front, with a clear message, instead of letting a
    // later promote fail as an opaque "self-modification" error.
    try {
      const stages = await listDeploymentPipelineStages(id);
      const conflict = stages.find((st) => st.id !== stageId && st.workspaceId === workspaceId);
      if (conflict) {
        return NextResponse.json(
          {
            ok: false,
            error: `That workspace is already assigned to stage "${conflict.displayName}". Each stage needs its own workspace so content can be promoted between stages.`,
            code: 'duplicate_workspace',
          },
          { status: 400 },
        );
      }
    } catch (e) {
      if (!(e instanceof FabricError && (e.status === 401 || e.status === 403))) throw e;
    }

    await assignWorkspaceToStage(id, stageId, workspaceId);
    return NextResponse.json({ ok: true, data: { assigned: true } });
  } catch (e) {
    return gateOrError(e);
  }
}, FABRIC_ALM_ADMIN_ONLY);

export const DELETE = withTenantAdmin<{ id: string; stageId: string }>(async (_req: NextRequest, { params }) => {
  const { id, stageId } = params;
  if (!id || !stageId) return NextResponse.json({ ok: false, error: 'pipeline id and stageId required' }, { status: 400 });

  try {
    await unassignWorkspaceFromStage(id, stageId);
    return NextResponse.json({ ok: true, data: { unassigned: true } });
  } catch (e) {
    return gateOrError(e);
  }
}, FABRIC_ALM_ADMIN_ONLY);
