/**
 * GET  /api/items/prompt-flow?project=<name> — list flows in a project
 * POST /api/items/prompt-flow — create flow { project, flowName, flowType?, flowDefinition, description? }
 */
import { NextRequest, NextResponse } from 'next/server';
import { mlWorkItem, recordMlObject } from '@/lib/api/ml-object-access';
import { listPromptFlows, createPromptFlow, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';
import { withSession } from '@/lib/api/route-toolkit';
import { logSafeError } from '@/lib/util/log-safe';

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
    // Anyone may create a flow. The open item owns it, and its editors can change and run it later.
    const work = await mlWorkItem(req, session);
    const item = 'item' in work ? work.item : null;
    const flow = await createPromptFlow(body.project, {
      flowName: body.flowName,
      flowType: body.flowType || 'standard',
      flowDefinition: body.flowDefinition,
      description: body.description,
    });
    const recorded = !!item && await recordMlObject(item, 'prompt-flow', flow.flowId, body.project).then(() => !!flow.flowId, (e) => {
      console.warn('[prompt-flow] the owner of a new flow was not recorded:', logSafeError(e));
      return false;
    });
    return NextResponse.json({
      ok: true, flow,
      ...(recorded ? {} : {
        warning: item
          ? 'The flow was created, but Loom could not record this item as its owner. Until it is recorded, only a tenant admin or someone with the Scale role can change or run it.'
          : 'The flow was created without an item that owns it, so only a tenant admin or someone with the Scale role can change or run it. Create flows from a saved prompt flow item to keep them with the item.',
      }),
    });
  } catch (e: any) { return err(e); }
});
