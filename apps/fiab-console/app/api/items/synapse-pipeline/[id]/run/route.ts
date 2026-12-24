/**
 * POST /api/items/synapse-pipeline/[id]/run — invoke the bound pipeline.
 * body: { params?: { ... } }
 *
 * `[id]` is the Loom item GUID; the real Azure pipeline name comes from the
 * item's state.pipelineName binding (resolveBinding). 412 when unbound.
 */

import { NextRequest, NextResponse } from 'next/server';
import { denySynapseObject } from '@/lib/api/synapse-access';
import { runPipeline } from '@/lib/azure/synapse-dev-client';
import { resolveBinding, bindingErrorResponse } from '@/lib/azure/pipeline-binding';
import { withSession } from '@/lib/api/route-toolkit';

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
  const denied = await denySynapseObject(session, 'pipeline', pipelineName);
  if (denied) return denied;
  try {
    const res = await runPipeline(pipelineName, body?.params || {});
    return NextResponse.json({ ok: true, boundTo: pipelineName, ...res });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
