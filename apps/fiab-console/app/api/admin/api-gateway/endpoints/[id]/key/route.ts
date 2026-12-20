/**
 * API Gateway Plane - the stored key of a key-authenticated endpoint (W2-4).
 *
 *   GET  /api/admin/api-gateway/endpoints/[id]/key?gatewayId=<gw-id>
 *        -> { ok, data: { credential, vaultReadiness } }   (the key is never returned: only the identifier and check)
 *   POST /api/admin/api-gateway/endpoints/[id]/key  { apiKey }
 *        -> { ok, data: endpoint }   Replace API key: writes a new version of the same secret.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { assessKeyVaultReadiness, replaceEndpointKey } from '@/lib/api-gateway/registry/key-endpoints';
import { keyEndpointDeps } from '../../_key-deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const deps = keyEndpointDeps();
  const tenantId = actorFromSession(session).tenantId;
  const endpoint = await deps.repo.get(tenantId, params.id);
  if (!endpoint || endpoint.docType !== 'modelEndpoint') {
    return NextResponse.json({ ok: false, error: `Endpoint ${params.id} is not registered.`, code: 'not_found' }, { status: 404 });
  }
  if (endpoint.auth !== 'key' || !endpoint.credential) {
    return NextResponse.json({ ok: false, error: 'This endpoint authenticates with the gateway identity, not an API key.', code: 'not_applicable' }, { status: 409 });
  }
  const gatewayId = req.nextUrl.searchParams.get('gatewayId') ?? '';
  const gw = gatewayId ? await deps.gateways.get(tenantId, gatewayId) : undefined;
  const vaultReadiness = gw && gw.docType === 'gateway'
    ? await assessKeyVaultReadiness(deps, deps.vault.vaultBase(), gw.capabilities.identity?.principalId)
    : null;
  return NextResponse.json({ ok: true, data: { credential: endpoint.credential, vaultReadiness } });
}));

export const POST = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  let body: { apiKey?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, error: 'Request body must be JSON.', code: 'invalid_json' }, { status: 400 });
  }
  const r = await replaceEndpointKey(keyEndpointDeps(), actorFromSession(session), params.id, body ?? {});
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data });
}));
