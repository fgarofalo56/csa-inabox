/**
 * GET  /api/items/ml-model/[id]/endpoint  — list managed online endpoints in
 *      the bound model's workspace (so the editor can show existing endpoints).
 * POST /api/items/ml-model/[id]/endpoint  — create a managed online (real-time)
 *      endpoint + deployment serving the BOUND registered model version.
 *
 * `[id]` is the Loom item GUID; the AML model name + workspace come from the
 * persisted binding (state.modelName / state.workspaceName) — NOT the route id.
 * Real ARM PUTs against the bound workspace:
 *   1. PUT onlineEndpoints/{name}
 *   2. PUT onlineEndpoints/{name}/deployments/blue with model=azureml:<name>:<ver>
 *
 * Body (POST): { version?: string, instanceType?: string, endpointName?: string }
 * Changing or deleting an endpoint follows `lib/api/serving-endpoint-access`.
 *
 *   412 { ok:false, code:'unbound' } when the item isn't bound yet.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  getModel,
  listModelVersions,
  listOnlineEndpoints,
  listEndpointDeployments,
  createOnlineEndpoint,
  createOnlineDeployment,
  setEndpointTraffic,
  deleteOnlineEndpoint,
  FoundryError,
} from '@/lib/azure/foundry-client';
import {
  amlEndpointRef, createAmlEndpointFor, deleteEndpointAndRecord, denyServingEndpoint,
} from '@/lib/api/serving-endpoint-access';
import { NameInUseError } from '@/lib/azure/created-objects';
import {
  resolveModelBinding, modelBindingErrorResponse, ML_MODEL_ITEM_TYPE,
} from '@/lib/azure/model-binding';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function endpointNameFor(model: string): string {
  const base = `ep-${model}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 30);
  return `${base}-${Date.now().toString(36).slice(-4)}`;
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveModelBinding(id, ML_MODEL_ITEM_TYPE, session, 'read');
  } catch (e) {
    const { status, body } = modelBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  try {
    const endpoints = await listOnlineEndpoints(binding.workspaceName);
    // Deploy history per endpoint (blue/green deployments + their model/scale).
    const deployments = (await Promise.all(
      endpoints.map((ep) => listEndpointDeployments(ep.name, binding.workspaceName).catch(() => [])),
    )).flat();
    return NextResponse.json({ ok: true, endpoints, deployments });
  } catch (e: any) {
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveModelBinding(id, ML_MODEL_ITEM_TYPE, session, 'write');
  } catch (e) {
    const { status, body } = modelBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  try {
    const body = await req.json().catch(() => ({}));
    if (body?.endpointName && body?.deploymentName) {
      const existing = String(body.endpointName);
      const denied = await denyServingEndpoint(session, existing, await amlEndpointRef(existing, binding.workspaceName)); if (denied) return denied;
    }
    const model = await getModel(binding.modelName, binding.workspaceName);
    if (!model) return NextResponse.json({ ok: false, error: `model ${binding.modelName} not found` }, { status: 404 });
    const versions = await listModelVersions(binding.modelName, binding.workspaceName).catch(() => []);
    const version = String(body?.version || binding.version || model.latestVersion || versions[0]?.version || '1');
    const instanceType = body?.instanceType ? String(body.instanceType) : undefined;
    const instanceCount = Number.isFinite(Number(body?.instanceCount)) && Number(body.instanceCount) > 0 ? Number(body.instanceCount) : 1;

    // Blue-green: deploy a second/green deployment under an EXISTING endpoint.
    if (body?.endpointName && body?.deploymentName) {
      const deployment = await createOnlineDeployment(String(body.endpointName), String(body.deploymentName), {
        modelId: `azureml:${binding.modelName}:${version}`, instanceType, instanceCount, workspaceName: binding.workspaceName,
      });
      return NextResponse.json({ ok: true, deployment, message: `Deployment "${body.deploymentName}" provisioning ${binding.modelName}:${version} (count ${instanceCount}).` });
    }

    const endpointName = String(body?.endpointName || endpointNameFor(binding.modelName));
    const endpoint = await createAmlEndpointFor(session, binding.item, endpointName, binding.workspaceName,
      () => createOnlineEndpoint(endpointName, { authMode: 'Key', workspaceName: binding.workspaceName }));
    const deployment = await createOnlineDeployment(endpointName, 'blue', {
      modelId: `azureml:${binding.modelName}:${version}`, instanceType, instanceCount, workspaceName: binding.workspaceName,
    });
    return NextResponse.json({ ok: true, endpoint, deployment, message: `Real-time endpoint "${endpointName}" provisioning with ${binding.modelName}:${version}.` });
  } catch (e: any) {
    if (e instanceof NameInUseError) return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

/** Blue-green traffic split: { endpointName, traffic: { blue: 80, green: 20 } }. Real ARM PUT. */
export const PATCH = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try { binding = await resolveModelBinding(id, ML_MODEL_ITEM_TYPE, session, 'write'); }
  catch (e) { const { status, body } = modelBindingErrorResponse(e); return NextResponse.json(body, { status }); }
  try {
    const body = await req.json().catch(() => ({}));
    if (!body?.endpointName || !body?.traffic) return NextResponse.json({ ok: false, error: 'endpointName + traffic required' }, { status: 400 });
    const name = String(body.endpointName);
    const denied = await denyServingEndpoint(session, name, await amlEndpointRef(name, binding.workspaceName)); if (denied) return denied;
    const endpoint = await setEndpointTraffic(name, body.traffic as Record<string, number>, binding.workspaceName);
    return NextResponse.json({ ok: true, endpoint, message: 'Traffic split updated.' });
  } catch (e: any) {
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

/** Delete a managed online endpoint: ?endpoint=<name>. Real ARM DELETE. */
export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try { binding = await resolveModelBinding(id, ML_MODEL_ITEM_TYPE, session, 'write'); }
  catch (e) { const { status, body } = modelBindingErrorResponse(e); return NextResponse.json(body, { status }); }
  const name = req.nextUrl.searchParams.get('endpoint');
  if (!name) return NextResponse.json({ ok: false, error: 'endpoint query param required' }, { status: 400 });
  try {
    const ref = await amlEndpointRef(name, binding.workspaceName);
    const denied = await denyServingEndpoint(session, name, ref); if (denied) return denied;
    await deleteEndpointAndRecord(ref, () => deleteOnlineEndpoint(name, binding.workspaceName));
    return NextResponse.json({ ok: true, message: `Endpoint "${name}" deletion started.` });
  } catch (e: any) {
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
