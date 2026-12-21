/**
 * POST   /api/admin/api-gateway/cost-centers/[id]/members            { id, type: 'user'|'group', displayName? } -> add
 * DELETE /api/admin/api-gateway/cost-centers/[id]/members?principalId= -> remove; revokes dependent grants, may report pending
 */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { ccContext, readJson, respond, serverError } from '@/lib/api-gateway/cost-centers/route-helpers';
import { addMember, removeMember } from '@/lib/api-gateway/cost-centers/service';
import type { CcPrincipal } from '@/lib/api-gateway/cost-centers/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type P = { id: string };

export const POST = withPlaneGroupHint<P>(withCapability<P>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const ctx = ccContext(session);
  const body = await readJson(req);
  if (!body) return apiBadRequest('a JSON body is required');
  try {
    return respond(await addMember(ctx.deps, ctx.tenantId, ctx.actor, params.id, body as unknown as CcPrincipal));
  } catch (e) {
    return serverError(e);
  }
}));

export const DELETE = withPlaneGroupHint<P>(withCapability<P>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const ctx = ccContext(session);
  const principalId = new URL(req.url).searchParams.get('principalId');
  if (!principalId) return apiBadRequest('principalId is required');
  try {
    return respond(await removeMember(ctx.deps, ctx.tenantId, ctx.actor, params.id, principalId));
  } catch (e) {
    return serverError(e);
  }
}));
