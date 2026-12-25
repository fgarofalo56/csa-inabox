/**
 * POST /api/items/prompt-flow/[id]/run { project, inputs }: run a flow of a
 * Foundry project; `[id]` is the flow id.
 *
 * It needs read access to the item that created the flow. A flow that no item
 * created needs the Scale role.
 */
import { NextRequest, NextResponse } from 'next/server';
import { denyMlRead } from '@/lib/api/ml-object-access';
import { submitFlowRun, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const flowId = params.id;
  try {
    const body = await req.json();
    if (!body?.project) return NextResponse.json({ ok: false, error: 'project required' }, { status: 400 });
    const project = String(body.project);
    const denied = await denyMlRead(session, 'prompt-flow', flowId, project);
    if (denied) return denied;
    const result = await submitFlowRun(project, flowId, body.inputs || {});
    return NextResponse.json({ ok: true, result });
  } catch (e: any) {
    if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
