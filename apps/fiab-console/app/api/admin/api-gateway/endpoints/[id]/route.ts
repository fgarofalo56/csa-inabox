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
import { hostKeyVaultPort } from '@/lib/api-gateway/keyvault/key-vault-writer';
import { listObservedDeployments, removeEndpoint } from '@/lib/api-gateway/registry/endpoints';
import { deleteEndpointSecret } from '@/lib/api-gateway/registry/key-endpoints';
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
  const deps = endpointDeps();
  const tenantId = actorFromSession(session).tenantId;
  const r = await removeEndpoint(deps, actorFromSession(session), params.id);
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code, data: r.data }, { status: r.status });
  // A key this plane stored is deleted with its endpoint (W2-4); a referenced secret is never touched.
  // A secret another endpoint still names is left alone.
  const remaining = await deps.repo.list(tenantId, 'modelEndpoint');
  const secret = await deleteEndpointSecret(hostKeyVaultPort(), r.data.secretName, remaining);
  if (secret === 'failed') {
    // The record is gone but the vault delete failed: say so, never a silent ok.
    return NextResponse.json({
      ok: true,
      data: { id: r.data.id, secret },
      code: 'secret_orphaned',
      warning: `The endpoint was removed, but its stored key "${r.data.secretName}" could not be deleted from Key Vault and is orphaned. Delete it in the vault.`,
    });
  }
  return NextResponse.json({ ok: true, data: { id: r.data.id, secret } });
}));
