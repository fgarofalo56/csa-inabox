/**
 * API Gateway Plane - endpoint discovery (W2-3, deploy-integrity R5).
 *
 *   GET /api/admin/api-gateway/endpoints/candidates
 *     -> { ok, data: { candidates, subscriptionsScanned, partial, failures, scannedAt } }
 *
 * Read only: lists the AI accounts in every subscription the Console identity can read. partial:true
 * means at least one read failed (failures carry the real ARM status), so an empty list proves nothing.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { scanEndpointCandidates } from '@/lib/api-gateway/registry/endpoints';
import { endpointDeps } from '../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const data = await scanEndpointCandidates(endpointDeps(), actorFromSession(session).tenantId);
  return NextResponse.json({ ok: true, data });
}));
