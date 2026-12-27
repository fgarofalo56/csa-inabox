/**
 * GET    /api/items/data-pipeline/[id]/triggers?workspaceId=...
 *   List ADF triggers that reference this pipeline.
 *
 * POST   /api/items/data-pipeline/[id]/triggers?workspaceId=...
 *   body: { name, properties: { type, recurrence, ... } }
 *   Create a new ADF trigger and wire it to this pipeline. If the body
 *   already contains a `properties.pipelines` array, it is honored; otherwise
 *   a default pipeline ref is injected for this pipeline.
 *
 * PUT    /api/items/data-pipeline/[id]/triggers?workspaceId=...&triggerName=...&action=start|stop
 *   Start/stop an existing trigger.
 *
 * DELETE /api/items/data-pipeline/[id]/triggers?workspaceId=...&triggerName=...
 *   Delete a trigger.
 *
 * All operations go through adf-client against the deployed factory. No
 * mock data — empty pipelines just return triggers=[] because the factory
 * genuinely has no triggers wired to that pipeline yet.
 */
import { NextRequest, NextResponse } from 'next/server';
import { apiError } from '@/lib/api/respond';
import { changeAdfObject, deleteAdfObject, saveAdfObject, startAdfTrigger } from '@/lib/api/adf-definition-access';
import { getSession } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import {
  listTriggers, upsertTrigger, startTrigger, stopTrigger, deleteTrigger,
  type AdfTrigger,
} from '@/lib/azure/adf-client';
import { mayRunPoolSql } from '@/lib/api/shared-pool-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import {
  resolveParamBindings, paramSourceAvailability, type ParamBinding,
} from '@/lib/azure/trigger-param-resolver';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';



async function loadPipeline(id: string, workspaceId: string): Promise<WorkspaceItem | null> {
  const { resource } = await (await itemsContainer()).item(id, workspaceId).read<WorkspaceItem>();
  return resource?.itemType === 'data-pipeline' ? resource : null;
}
const adfNameOf = (item: WorkspaceItem | null): string | null => (item?.state as any)?.adfPipelineName || null;
const getAdfName = async (id: string, workspaceId: string) => adfNameOf(await loadPipeline(id, workspaceId));

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const { id } = await ctx.params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, read-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'data-pipeline',
      allowReadRoles: true,
      notFound: 'pipeline not found',
    });
    if (denied) return denied;
  }
  try {
    const adfName = await getAdfName(id, workspaceId);
    if (!adfName) return NextResponse.json({ ok: true, triggers: [], paramSources: paramSourceAvailability() });
    const all = await listTriggers();
    const mine = all.filter((t) =>
      (t.properties?.pipelines || []).some((p) => p.pipelineReference?.referenceName === adfName),
    );
    return NextResponse.json({
      ok: true,
      paramSources: paramSourceAvailability(),
      triggers: mine.map((t) => ({
        name: t.name,
        type: t.properties?.type,
        runtimeState: t.properties?.runtimeState,
        description: t.properties?.description,
        properties: t.properties,
      })),
    });
  } catch (e: any) {
    return apiError(e?.message || String(e), e?.status || 502);
  }
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const { id } = await ctx.params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  if (!workspaceId) return apiError('workspaceId required', 400);
  const body = await req.json().catch(() => null) as {
    name?: string;
    properties?: AdfTrigger['properties'];
    parameterBindings?: Record<string, ParamBinding>;
  } | null;
  if (!body?.name || !body?.properties) return apiError('body must be { name, properties }', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'data-pipeline',
      notFound: 'pipeline not found',
    });
    if (denied) return denied;
  }
  try {
    const item = await loadPipeline(id, workspaceId);
    const adfName = adfNameOf(item);
    if (!adfName) return apiError('Pipeline has no ADF backing — save first', 409);
    const type = body.properties.type || 'ScheduleTrigger';
    const pipelineRef = { referenceName: adfName, type: 'PipelineReference' as const };
    // Resolve the per-parameter value bindings (direct / Key Vault / App Config)
    // into plain literals. KV/App Config reads happen here, server-side, at
    // trigger-creation time (snapshot semantics). Errors (missing env var, 403)
    // surface verbatim with the right status — no mock fallback.
    // They are read with Loom's identity, and the author of the pipeline sees them.
    if (Object.values(body.parameterBindings ?? {}).some((b) => b?.source && b.source !== 'direct') && !(await mayRunPoolSql(s))) {
      const denied = requireTenantAdmin(s, {
        reason: 'A trigger parameter from the key vault or App Configuration is read with Loom\'s own identity. Only a tenant admin or someone with the Scale role can use one.',
        remediation: 'Type the value, or ask someone with the Scale role to create the trigger.',
      });
      if (denied) return denied;
    }
    const resolvedParams = await resolveParamBindings(body.parameterBindings);
    // Wire the trigger to this pipeline if the caller didn't already. Tumbling
    // window triggers reference a SINGLE pipeline under `pipeline` (singular);
    // schedule/event triggers use the `pipelines[]` array.
    const props: any = { ...body.properties, type };
    if (type === 'TumblingWindowTrigger') {
      // The wizard may emit a parameters-only `pipeline` scaffold (trigger-output
      // mappings) without a pipelineReference — always (re)bind it to THIS
      // pipeline so the upsert has a valid one-to-one reference.
      if (!props.pipeline) props.pipeline = { parameters: {} };
      props.pipeline.pipelineReference = pipelineRef;
      props.pipeline.parameters = { ...(props.pipeline.parameters || {}), ...resolvedParams };
      delete props.pipelines;
    } else if (!(props.pipelines && props.pipelines.length > 0)) {
      props.pipelines = [{ pipelineReference: pipelineRef, parameters: { ...resolvedParams } }];
    } else {
      // Honor any caller-supplied parameters (trigger-output @-expressions) but
      // ensure the first reference always points at this pipeline.
      props.pipelines[0].pipelineReference = props.pipelines[0].pipelineReference || pipelineRef;
      props.pipelines[0].parameters = { ...(props.pipelines[0].parameters || {}), ...resolvedParams };
    }
    const wired: AdfTrigger = { name: body.name, properties: props };
    const { name } = body;
    const r = await saveAdfObject(s, item, 'trigger', name, props, () => upsertTrigger(name, wired)); if ('denied' in r) return r.denied;
    const trigger = r.saved;
    return NextResponse.json({ ok: true, trigger });
  } catch (e: any) {
    return apiError(e?.message || String(e), e?.status || 502);
  }
}

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const { id } = await ctx.params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  const triggerName = req.nextUrl.searchParams.get('triggerName');
  const action = req.nextUrl.searchParams.get('action');
  if (!workspaceId) return apiError('workspaceId required', 400);
  if (!triggerName) return apiError('triggerName required', 400);
  if (action !== 'start' && action !== 'stop') return apiError('action must be start|stop', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'data-pipeline',
      notFound: 'pipeline not found',
    });
    if (denied) return denied;
  }
  try {
    const adfName = await getAdfName(id, workspaceId);
    if (!adfName) return apiError('Pipeline has no ADF backing', 409);
    if (action === 'start') {
      const refusal = await startAdfTrigger(s, triggerName, () => startTrigger(triggerName)); if (refusal) return refusal;
    } else {
      const refusal = await changeAdfObject(s, 'trigger', triggerName, () => stopTrigger(triggerName)); if (refusal) return refusal;
    }
    return NextResponse.json({ ok: true, triggerName, action });
  } catch (e: any) {
    return apiError(e?.message || String(e), e?.status || 502);
  }
}

export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const s = getSession();
  if (!s) return apiError('unauthenticated', 401);
  const { id } = await ctx.params;
  const workspaceId = req.nextUrl.searchParams.get('workspaceId');
  const triggerName = req.nextUrl.searchParams.get('triggerName');
  if (!workspaceId) return apiError('workspaceId required', 400);
  if (!triggerName) return apiError('triggerName required', 400);
  // #2947 — was owner-only `assertOwner` ("did you CREATE this workspace"),
  // which 404'd a tenant admin / shared member. Canonical ladder, write-scoped.
  {
    const denied = await authorizeItemWorkspace(s, {
      workspaceId, itemId: (await ctx.params).id, itemType: 'data-pipeline',
      notFound: 'pipeline not found',
    });
    if (denied) return denied;
  }
  try {
    const adfName = await getAdfName(id, workspaceId);
    if (!adfName) return apiError('Pipeline has no ADF backing', 409);
    const refusal = await deleteAdfObject(s, 'trigger', triggerName, () => deleteTrigger(triggerName)); if (refusal) return refusal;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return apiError(e?.message || String(e), e?.status || 502);
  }
}
