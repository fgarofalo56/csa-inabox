/**
 * API Gateway Plane - register a key-authenticated model endpoint (W2-4).
 *
 *   POST /api/admin/api-gateway/endpoints/key
 *     { baseUrl, displayName?, deployments, apiKey | credentialSecretUri }
 *     -> 201 { ok, data: endpoint }
 *
 * A pasted `apiKey` is written ONCE to the environment Key Vault under a name Loom mints; the response and
 * the stored record carry only the versionless secret identifier. Hosts outside the Azure AI suffixes are refused.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { registerKeyEndpoint, type KeyEndpointInput } from '@/lib/api-gateway/registry/key-endpoints';
import { keyEndpointDeps } from '../_key-deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  let body: KeyEndpointInput;
  try {
    body = (await req.json()) as KeyEndpointInput;
  } catch {
    return NextResponse.json({ ok: false, error: 'Request body must be JSON.', code: 'invalid_json' }, { status: 400 });
  }
  const r = await registerKeyEndpoint(keyEndpointDeps(), actorFromSession(session), body ?? {});
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data }, { status: 201 });
}));
