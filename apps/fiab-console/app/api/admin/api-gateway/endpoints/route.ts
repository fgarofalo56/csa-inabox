/**
 * API Gateway Plane - model endpoint registry (W2-3).
 *
 *   GET  /api/admin/api-gateway/endpoints  -> { ok, data: { endpoints } }
 *   POST /api/admin/api-gateway/endpoints  { resourceId, displayName? } -> { ok, data: endpoint }
 *        Registers an Azure AI / Foundry / Azure OpenAI account by ARM resource id (a project id maps to
 *        its account). Reads the account and its deployments; writes nothing to Azure.
 *
 * Gated by the apiplane-admin capability (tenant admins a superset).
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { listEndpoints, registerEndpoint } from '@/lib/api-gateway/registry/endpoints';
import { endpointDeps } from './_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const endpoints = await listEndpoints(endpointDeps(), actorFromSession(session).tenantId);
  return NextResponse.json({ ok: true, data: { endpoints } });
}));

export const POST = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  let body: { resourceId?: unknown; displayName?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: 'Request body must be JSON.', code: 'invalid_json' }, { status: 400 });
  }
  const r = await registerEndpoint(endpointDeps(), actorFromSession(session), body ?? {});
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code, data: r.data }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data }, { status: 201 });
}));
