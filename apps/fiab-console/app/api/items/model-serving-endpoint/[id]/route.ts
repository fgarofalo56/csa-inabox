/**
 * Model Serving endpoint — item BFF (WS-1.2).
 *
 *   GET    /api/items/model-serving-endpoint/[id]           → backend + gate + endpoints + bound detail
 *   POST   /api/items/model-serving-endpoint/[id]           → create a serving endpoint (traffic 100→blue) + bind
 *   PATCH  /api/items/model-serving-endpoint/[id]           → bind an EXISTING endpoint to this item
 *   DELETE /api/items/model-serving-endpoint/[id]?endpoint= → delete a serving endpoint
 *
 * `[id]` is the Loom Cosmos GUID, NEVER a serving-endpoint name. GET needs read
 * access to the item, the rest edit access; an endpoint follows
 * `lib/api/serving-endpoint-access`. Real backends: Azure ML managed online endpoints
 * (default) or Databricks Mosaic serving (opt-in). Honest gate via
 * servingConfigGate when no serving backend is configured (no-vaporware.md).
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  resolveServingBackend, servingConfigGate,
  listServingEndpoints, getServingEndpoint, createServingEndpoint, deleteServingEndpoint,
  ServingError, type ServingCreateSpec,
} from '@/lib/azure/model-serving-client';
import {
  resolveServingItem, persistServingItem, servingItemErrorResponse,
} from '@/lib/azure/model-serving-item';
import {
  createServingFor, deleteEndpointAndRecord, denyServingEndpoint, servingEndpointRef,
} from '@/lib/api/serving-endpoint-access';
import { adoptUnowned } from '@/lib/api/recorded-object-access';
import { NameInUseError, ObjectBusyError } from '@/lib/azure/created-objects';
import { listModels } from '@/lib/azure/foundry-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveServingItem(id, session, 'read');
  } catch (e) {
    const { status, body } = servingItemErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const backend = resolveServingBackend();
  const gate = servingConfigGate();
  if (gate) {
    // Full surface still renders — honest gate names the exact Fix-it var.
    return NextResponse.json({
      ok: true, backend, gate, binding: { endpointName: binding.endpointName, modelName: binding.modelName, modelVersion: binding.modelVersion },
      endpoints: [], endpoint: null, models: [],
    });
  }
  try {
    const [endpoints, models] = await Promise.all([
      listServingEndpoints(),
      backend === 'aml' ? listModels().catch(() => []) : Promise.resolve([]),
    ]);
    const endpoint = binding.endpointName ? await getServingEndpoint(binding.endpointName).catch(() => null) : null;
    return NextResponse.json({
      ok: true, backend, gate: null,
      binding: { endpointName: binding.endpointName, modelName: binding.modelName, modelVersion: binding.modelVersion },
      endpoints, endpoint, models,
    });
  } catch (e: any) {
    const status = e instanceof ServingError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveServingItem(id, session, 'write');
  } catch (e) {
    const { status, body } = servingItemErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const gate = servingConfigGate();
  if (gate) return NextResponse.json({ ok: false, code: 'not_configured', gate, error: gate.hint }, { status: 503 });
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const name = String(body?.name || '').trim();
  const modelName = String(body?.modelName || '').trim();
  const modelVersion = String(body?.modelVersion || '').trim();
  if (!name || !modelName || !modelVersion) {
    return NextResponse.json({ ok: false, error: 'name, modelName and modelVersion are required' }, { status: 400 });
  }
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(name)) {
    return NextResponse.json({ ok: false, error: 'name must be 2-31 chars, lowercase letters/digits/hyphens, starting with a letter' }, { status: 400 });
  }
  const scaleType = body?.scaleType === 'auto' ? 'auto' : 'manual';
  const spec: ServingCreateSpec = {
    name, modelName, modelVersion,
    instanceType: body?.instanceType ? String(body.instanceType) : undefined,
    scaleType,
    instanceCount: Number.isFinite(Number(body?.instanceCount)) && Number(body.instanceCount) > 0 ? Number(body.instanceCount) : 1,
    minInstances: Number.isFinite(Number(body?.minInstances)) ? Number(body.minInstances) : undefined,
    maxInstances: Number.isFinite(Number(body?.maxInstances)) ? Number(body.maxInstances) : undefined,
    scaleToZero: body?.scaleToZero !== false,
    authMode: body?.authMode === 'AMLToken' ? 'AMLToken' : 'Key',
  };
  try {
    const endpoint = await createServingFor(session, binding.item, name, () => createServingEndpoint(spec));
    await persistServingItem(id, session, {
      endpointName: name, modelName, modelVersion, backend: resolveServingBackend(),
    });
    return NextResponse.json({ ok: true, endpoint, message: `Serving endpoint "${name}" provisioning ${modelName}:${modelVersion}.` });
  } catch (e: any) {
    if (e instanceof NameInUseError) return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    const status = e instanceof ServingError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});

export const PATCH = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveServingItem(id, session, 'write');
  } catch (e) {
    const { status, body } = servingItemErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const endpointName = String(body?.endpointName || '').trim();
  if (!endpointName) return NextResponse.json({ ok: false, error: 'endpointName is required' }, { status: 400 });
  const gate = servingConfigGate();
  if (gate) return NextResponse.json({ ok: false, code: 'not_configured', gate, error: gate.hint }, { status: 503 });
  try {
    const denied = await denyServingEndpoint(session, endpointName); if (denied) return denied;
    if (!(await adoptUnowned(binding.item, await servingEndpointRef(endpointName)))) {
      const busy = new ObjectBusyError('serving endpoint', endpointName);
      return NextResponse.json({ ok: false, code: busy.code, error: busy.message }, { status: busy.status });
    }
    await persistServingItem(id, session, { endpointName, backend: resolveServingBackend() });
    return NextResponse.json({ ok: true, message: `Bound to serving endpoint "${endpointName}".` });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding;
  try {
    binding = await resolveServingItem(id, session, 'write');
  } catch (e) {
    const { status, body } = servingItemErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const name = req.nextUrl.searchParams.get('endpoint')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'endpoint query param is required' }, { status: 400 });
  try {
    const denied = await denyServingEndpoint(session, name); if (denied) return denied;
    await deleteEndpointAndRecord(await servingEndpointRef(name), () => deleteServingEndpoint(name));
    if (binding.endpointName === name) await persistServingItem(id, session, { endpointName: '' });
    return NextResponse.json({ ok: true, message: `Endpoint "${name}" deletion started.` });
  } catch (e: any) {
    const status = e instanceof ServingError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
