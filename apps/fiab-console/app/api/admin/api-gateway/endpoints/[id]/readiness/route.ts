/**
 * API Gateway Plane - runtime readiness of an endpoint for a gateway (W2-3).
 *
 *   GET /api/admin/api-gateway/endpoints/[id]/readiness?gatewayId=<gw-id>
 *     -> { ok, data: { gatewayId, verdict } }
 *
 * The verdict is computed from the gateway identity's role data actions, deny assignments and the
 * account's network posture (lib/api-gateway/registry/readiness.ts). Reads only.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { assessEndpointReadiness } from '@/lib/api-gateway/registry/readiness';
import { endpointDeps } from '../../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const deps = endpointDeps();
  const tenantId = actorFromSession(session).tenantId;
  const endpoint = await deps.repo.get(tenantId, params.id);
  if (!endpoint || endpoint.docType !== 'modelEndpoint') {
    return NextResponse.json({ ok: false, error: `Endpoint ${params.id} is not registered.`, code: 'not_found' }, { status: 404 });
  }
  const gatewayId = req.nextUrl.searchParams.get('gatewayId') ?? '';
  const gw = gatewayId ? await deps.gateways.get(tenantId, gatewayId) : undefined;
  if (!gw || gw.docType !== 'gateway') {
    return NextResponse.json({ ok: false, error: 'gatewayId must name a registered gateway.', code: 'gateway_required' }, { status: 400 });
  }
  const verdict = await assessEndpointReadiness(deps.arm, endpoint, gw.capabilities.identity?.principalId);
  return NextResponse.json({ ok: true, data: { gatewayId, verdict } });
}));
