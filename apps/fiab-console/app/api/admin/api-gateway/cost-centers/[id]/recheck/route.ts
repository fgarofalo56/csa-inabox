/** POST /api/admin/api-gateway/cost-centers/[id]/recheck -> "Check grants again": retries pending revokes. */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { ccContext, respond, serverError } from '@/lib/api-gateway/cost-centers/route-helpers';
import { recheckGrants } from '@/lib/api-gateway/cost-centers/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withPlaneGroupHint<{ id: string }>(withCapability<{ id: string }>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const ctx = ccContext(session);
  try {
    return respond(await recheckGrants(ctx.deps, ctx.tenantId, ctx.actor, params.id));
  } catch (e) {
    return serverError(e);
  }
}));
