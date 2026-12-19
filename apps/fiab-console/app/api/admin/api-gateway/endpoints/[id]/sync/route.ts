/**
 * API Gateway Plane - re-read an endpoint's deployments (W2-3).
 *
 *   POST /api/admin/api-gateway/endpoints/[id]/sync -> { ok, data: endpoint }
 *
 * Reads the account's deployments (2024-10-01) into the observed inventory. A failed or truncated read
 * keeps what is stored and reports ok:false in lastDeploymentSync.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { refreshDeployments } from '@/lib/api-gateway/registry/endpoints';
import { endpointDeps } from '../../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const r = await refreshDeployments(endpointDeps(), actorFromSession(session), params.id);
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error, code: r.code }, { status: r.status });
  return NextResponse.json({ ok: true, data: r.data });
}));
