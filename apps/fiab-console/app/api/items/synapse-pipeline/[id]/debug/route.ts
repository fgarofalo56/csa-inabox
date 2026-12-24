/**
 * POST /api/items/synapse-pipeline/[id]/debug
 *   body: { params?: { ... } }
 *
 * Invokes the bound pipeline in DEBUG mode (?isDebugRun=true). Equivalent to
 * Synapse Studio's Debug button: evaluates activities against the saved spec
 * but tags the run as a debug run for filtering in the run history.
 *
 * `[id]` is the Loom item GUID; the Azure pipeline name is resolved from the
 * item's state.pipelineName binding. 412 when unbound.
 */

import { NextRequest, NextResponse } from 'next/server';
import { debugPipeline, getPipeline } from '@/lib/azure/synapse-dev-client';
import { resolveBinding, bindingErrorResponse } from '@/lib/azure/pipeline-binding';
import { withSession } from '@/lib/api/route-toolkit';
import { denySynapseObject } from '@/lib/api/synapse-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Accept the aliased persist form ('data-pipeline') alongside the native type —
// see pipeline-binding.ts loadPipelineItem for why.
const ACCEPTED_TYPES = ['synapse-pipeline', 'data-pipeline'];

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => ({}));
  let pipelineName: string;
  try {
    ({ pipelineName } = await resolveBinding(id, ACCEPTED_TYPES, session.claims.oid));
  } catch (e) {
    const { status, body: errBody } = bindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
  // Pre-check the pipeline actually exists in the workspace. A bound name whose
  // artifact failed to commit during install (or was deleted) otherwise yields
  // an opaque "Entity <name> not found" 400 from createRun. Surface an
  // actionable gate instead.
  try {
    await getPipeline(pipelineName);
  } catch (e: any) {
    const msg = e?.message || String(e);
    if (/not found|404|does not exist/i.test(msg)) {
      return NextResponse.json({
        ok: false,
        error: `Pipeline '${pipelineName}' is not present in the Synapse workspace.`,
        hint:
          `The pipeline's artifact did not commit during install — most often because it references a ` +
          `dataset / linked service / Spark pool that does not exist in this workspace. Re-run the app ` +
          `install (which now reports the exact commit error), or open the pipeline in the editor, fix the ` +
          `unresolved reference, and Save before running Debug.`,
        boundTo: pipelineName,
      }, { status: 409 });
    }
    // Other errors (auth/network) fall through to the debug attempt below.
  }
  const denied = await denySynapseObject(session, 'pipeline', pipelineName);
  if (denied) return denied;
  try {
    const res = await debugPipeline(pipelineName, body?.params || {}, {
      // U13 — recovery reruns from the in-canvas overlay ("Rerun from
      // failed" / "Rerun from this activity"): createRun isRecovery.
      referencePipelineRunId: body?.referencePipelineRunId,
      startActivityName: body?.startActivityName,
      startFromFailure: body?.startFromFailure === true,
    });
    return NextResponse.json({ ok: true, boundTo: pipelineName, ...res });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
