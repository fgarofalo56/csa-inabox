/**
 * API Gateway Plane - suggested pools (W7-2).
 *
 *   GET /api/admin/api-gateway/pools/suggestions -> { ok, data: { suggestions } }
 *
 * Read only and advisory: the same deployment name serving the same model on two or more registered endpoints,
 * with no pool covering it yet. One endpoint never produces a suggestion.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { actorFromSession } from '@/lib/api-gateway/registry/actor';
import { suggestPools } from '@/lib/api-gateway/pools/health';
import { listPools, loadFacts } from '@/lib/api-gateway/pools/service';
import { poolDeps } from '../_deps';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const tenantId = actorFromSession(session).tenantId;
  const deps = poolDeps();
  const [facts, pools] = await Promise.all([loadFacts(deps, tenantId), listPools(deps, tenantId)]);
  return NextResponse.json({ ok: true, data: { suggestions: suggestPools(facts.endpoints, facts.deployments, pools), endpoints: facts.endpoints.length } });
}));
