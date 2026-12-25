/**
 * GET  /api/items/prompt-flow?project=<name> — list flows in a project
 * POST /api/items/prompt-flow — create flow { project, flowName, flowType?, flowDefinition, description? }
 */
import { NextRequest, NextResponse } from 'next/server';
import { mlWorkItem, recordMlObject } from '@/lib/api/ml-object-access';
import { listPromptFlows, createPromptFlow, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  if (e instanceof NotDeployedError) {
    return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  }
  const status = e instanceof FoundryError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const project = req.nextUrl.searchParams.get('project');
  if (!project) return NextResponse.json({ ok: false, error: 'project query param required' }, { status: 400 });
  try {
    const flows = await listPromptFlows(project);
    return NextResponse.json({ ok: true, flows, project });
  } catch (e: any) { return err(e); }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  try {
    const body = await req.json();
    if (!body?.project || !body?.flowName || !body?.flowDefinition) {
      return NextResponse.json({ ok: false, error: 'project, flowName, flowDefinition required' }, { status: 400 });
    }
    const flow = await createPromptFlow(body.project, {
      flowName: body.flowName,
      flowType: body.flowType || 'standard',
      flowDefinition: body.flowDefinition,
      description: body.description,
    });
    // Anyone may create a flow. The open item owns it, and its editors can change it later.
    const work = await mlWorkItem(req, session);
    if ('item' in work) await recordMlObject(work.item, 'prompt-flow', flow.flowId, body.project);
    return NextResponse.json({ ok: true, flow });
  } catch (e: any) { return err(e); }
});
