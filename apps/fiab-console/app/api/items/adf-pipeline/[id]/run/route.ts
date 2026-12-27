/**
 * POST /api/items/adf-pipeline/[id]/run — invoke the bound pipeline.
 * body: { params?: { ... } }
 *
 * `[id]` is the Loom item GUID; the real Azure pipeline name comes from the
 * item's state.pipelineName binding (resolveBinding). 412 when unbound.
 */

import { NextRequest, NextResponse } from 'next/server';
import { denyAdfRun, runAdfPipeline } from '@/lib/api/adf-definition-access';
import { runPipeline } from '@/lib/azure/adf-client';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import { prewarmShirForPipeline } from '@/lib/azure/shir-autoscale';
import { resolveBinding, bindingErrorResponse, bindingFactoryOverride } from '@/lib/azure/pipeline-binding';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Accept the aliased persist form ('data-pipeline') alongside the native type —
// see pipeline-binding.ts loadPipelineItem for why.
const ACCEPTED_TYPES = ['adf-pipeline', 'data-pipeline'];

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => ({}));
  let binding: Awaited<ReturnType<typeof resolveBinding>>;
  try {
    binding = await resolveBinding(id, ACCEPTED_TYPES, session.claims.oid);
  } catch (e) {
    const { status, body: errBody } = bindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
  const { pipelineName } = binding;
  // Target the SAME factory the item was bound against (persisted at bind time),
  // so the run — and the SHIR pre-warm — hit the selected factory, not the env
  // default. Absent selection → env default (unchanged).
  return withFactoryOverride(bindingFactoryOverride(binding), async () => {
    try {
      const denied = await denyAdfRun(session, 'pipeline', pipelineName); if (denied) return denied;
      // Scale the SHIR VMSS up first if this pipeline runs on a Self-Hosted IR.
      const shir = await prewarmShirForPipeline(pipelineName);
      const r = await runAdfPipeline(session, pipelineName, () => runPipeline(pipelineName, body?.params || {})); if ('denied' in r) return r.denied;
      return NextResponse.json({ ok: true, boundTo: pipelineName, ...r.run, ...(shir || {}) });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  });
});
