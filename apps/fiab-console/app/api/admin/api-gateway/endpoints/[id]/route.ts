/**
 * API Gateway Plane - one model endpoint (W2-3).
 *
 *   GET    /api/admin/api-gateway/endpoints/[id] -> { ok, data: { endpoint, deployments } }
 *   DELETE /api/admin/api-gateway/endpoints/[id] -> { ok, data: { id } }  (409 in_use while a publication fronts it)
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { listObservedDeployments, removeEndpoint } from '@/lib/api-gateway/registry/endpoints';
import { endpointDeps } from '../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const deps = endpointDeps();
  const tenantId = actorFromSession(session).tenantId;
  const endpoint = await deps.repo.get(tenantId, params.id);
  if (!endpoint || endpoint.docType !== 'modelEndpoint') {
    return NextResponse.json({ ok: false, error: `Endpoint ${params.id} is not registered.`, code: 'not_found' }, { status: 404 });
  }
  return NextResponse.json({ ok: true, data: { endpoint, deployments: await listObservedDeployments(deps, tenantId, params.id) } });
}));

export const DELETE = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const r = await removeEndpoint(endpointDeps(), actorFromSession(session), params.id);
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code, data: r.data }, { status: r.status });
  return NextResponse.json({ ok: true, data: { id: r.data.id } });
}));
