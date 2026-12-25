/**
 * Resource-binding endpoint for an ml-model Loom item.
 *
 *   GET  /api/items/ml-model/[id]/bind
 *        ?workspaceName=<ws>   (optional — list models in that workspace)
 *        → { ok, bound:{ modelName, workspaceName?, version? }|null,
 *            workspaces:[{name,kind,isHub}], models:[{name,latestVersion}],
 *            workspacesError?, modelsError? }
 *
 *   POST /api/items/ml-model/[id]/bind
 *        body: { modelName, workspaceName?, version? }   → bind the Loom item
 *
 * `[id]` is the Loom Cosmos item GUID. Binding is persisted to the item's
 * `state.modelName` / `state.workspaceName` / `state.version`. Real AML REST
 * via foundry-client (ARM workspaces + model registry list); real Cosmos write
 * via persistModelBinding. No mocks.
 */
import { NextRequest, NextResponse } from 'next/server';
import { denyIfNoDlzAccess } from '@/lib/auth/dlz-gate';
import { mlRef } from '@/lib/api/ml-object-access';
import { adoptUnowned } from '@/lib/api/recorded-object-access';
import { listMlWorkspaces, listModels } from '@/lib/azure/foundry-client';
import {
  openModelItem, persistModelBinding, readModelBindingFromState,
  modelBindingErrorResponse, ML_MODEL_ITEM_TYPE, ML_WORKSPACE_NAME_RE, MODEL_NAME_RE,
} from '@/lib/azure/model-binding';
import { mlModelContentFromItem } from '../../../_lib/ai-content-fallback';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const url = new URL(req.url);
  const workspaceName = url.searchParams.get('workspaceName')?.trim() || undefined;
  try {
    const item = await openModelItem(id, ML_MODEL_ITEM_TYPE, session, 'read');
    const bound = readModelBindingFromState(item);

    // Best-effort: list real AML workspaces for the picker. Env-gate / RBAC
    // failures surface as a message, not a hard failure of the whole response.
    let workspaces: Array<{ name: string; kind?: string; isHub?: boolean }> = [];
    let workspacesError: string | undefined;
    try {
      workspaces = (await listMlWorkspaces()).map((w) => ({ name: w.name, kind: w.kind, isHub: w.isHub }));
    } catch (e: any) {
      workspacesError = e?.message || String(e);
    }

    // List models in the selected (or already-bound) workspace.
    const wsForModels = workspaceName || bound.workspaceName;
    let models: Array<{ name: string; latestVersion?: string }> = [];
    let modelsError: string | undefined;
    try {
      models = (await listModels(wsForModels)).map((m) => ({ name: m.name, latestVersion: m.latestVersion }));
    } catch (e: any) {
      modelsError = e?.message || String(e);
    }

    return NextResponse.json({
      ok: true,
      bound: bound.modelName ? bound : null,
      workspaces,
      models,
      workspacesError,
      modelsError,
      // Bundle-installed ml-model: surface the stamped MlModelContent
      // (algorithm + framework + hyperparameters + features + trainingCode) so
      // the editor renders the full definition even before the model is
      // registered/bound. Null for hand-created items.
      content: mlModelContentFromItem(item),
    });
  } catch (e) {
    const { status, body } = modelBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => ({}));
  const modelName = typeof body?.modelName === 'string' ? body.modelName.trim() : '';
  const workspaceName = typeof body?.workspaceName === 'string' ? body.workspaceName.trim() : undefined;
  const version = typeof body?.version === 'string' ? body.version.trim() : undefined;
  if (!modelName) {
    return NextResponse.json({ ok: false, error: 'modelName is required' }, { status: 400 });
  }
  if (!MODEL_NAME_RE.test(modelName) || (version && !MODEL_NAME_RE.test(version))) {
    return NextResponse.json({ ok: false, error: 'modelName and version must be 1-255 chars: letters, digits, . _ or -' }, { status: 400 });
  }
  if (workspaceName && !ML_WORKSPACE_NAME_RE.test(workspaceName)) {
    return NextResponse.json({ ok: false, error: 'workspaceName must start with a letter or digit and hold only letters, digits, _ or -' }, { status: 400 });
  }
  try {
    const item = await persistModelBinding(id, ML_MODEL_ITEM_TYPE, session, { modelName, workspaceName, version });
    // A model no item owns becomes this item's when someone with the Scale role binds it.
    const noScaleRole = await denyIfNoDlzAccess(session, 'scaling');
    const recorded = noScaleRole ? true : await adoptUnowned(item, mlRef('aml-model', modelName, workspaceName));
    return NextResponse.json({
      ok: true, bound: { modelName, workspaceName, version }, item,
      ...(recorded ? {} : { warning: 'The model is bound, but Loom could not record this item as its owner, because another request is changing the model. Bind it again to record it.' }),
    });
  } catch (e) {
    const { status, body: errBody } = modelBindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
});
