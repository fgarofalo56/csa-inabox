/**
 * GET    /api/admin/api-gateway/cost-centers/[id] -> one center
 * PUT    /api/admin/api-gateway/cost-centers/[id] -> edit { name?, owners?, keysAllowed?, limits?, domainId? } (code is immutable)
 * DELETE /api/admin/api-gateway/cost-centers/[id] -> 409 { code, reasons } for builtIn / tenantDefault / hasGrants / workspaceBound
 */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { ccContext, readJson, respond, serverError } from '@/lib/api-gateway/cost-centers/route-helpers';
import { deleteCostCenter, getCostCenter, updateCostCenter, type CostCenterPatch } from '@/lib/api-gateway/cost-centers/service';
import { apiNotFound } from '@/lib/api/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type P = { id: string };

export const GET = withPlaneGroupHint<P>(withCapability<P>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const ctx = ccContext(session);
  try {
    const c = await getCostCenter(ctx.deps, ctx.tenantId, params.id);
    return c ? apiOk({ data: { costCenter: c } }) : apiNotFound('Cost center not found.');
  } catch (e) {
    return serverError(e);
  }
}));

export const PUT = withPlaneGroupHint<P>(withCapability<P>(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session, params }) => {
  const ctx = ccContext(session);
  const body = await readJson(req);
  if (!body) return apiBadRequest('a JSON body is required');
  try {
    return respond(await updateCostCenter(ctx.deps, ctx.tenantId, ctx.actor, params.id, body as CostCenterPatch));
  } catch (e) {
    return serverError(e);
  }
}));

export const DELETE = withPlaneGroupHint<P>(withCapability<P>(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session, params }) => {
  const ctx = ccContext(session);
  try {
    return respond(await deleteCostCenter(ctx.deps, ctx.tenantId, ctx.actor, params.id));
  } catch (e) {
    return serverError(e);
  }
}));
