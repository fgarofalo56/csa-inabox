/**
 * GET  /api/admin/api-gateway/cost-centers -> { centers, defaultCostCenterId } (seeds the built-in General on first read)
 * POST /api/admin/api-gateway/cost-centers -> create { code, name?, owners?, members?, keysAllowed?, limits?, domainId? }
 * PUT  /api/admin/api-gateway/cost-centers -> set the tenant default { defaultCostCenterId }
 * Gated by the apiplane-admin capability (tenant admins a superset); every write is audited.
 */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { ccContext, readJson, respond, serverError } from '@/lib/api-gateway/cost-centers/route-helpers';
import { createCostCenter, ensureGeneral, setTenantDefault } from '@/lib/api-gateway/cost-centers/service';
import type { CostCenterInput } from '@/lib/api-gateway/cost-centers/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const ctx = ccContext(session);
  try {
    const { centers, settings } = await ensureGeneral(ctx.deps, ctx.tenantId);
    return apiOk({ data: { centers, defaultCostCenterId: settings.defaultCostCenterId } });
  } catch (e) {
    return serverError(e);
  }
}));

export const POST = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  const ctx = ccContext(session);
  const body = await readJson(req);
  if (!body || typeof body.code !== 'string') return apiBadRequest('code is required');
  try {
    return respond(await createCostCenter(ctx.deps, ctx.tenantId, ctx.actor, body as unknown as CostCenterInput), 201);
  } catch (e) {
    return serverError(e);
  }
}));

export const PUT = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  const ctx = ccContext(session);
  const body = await readJson(req);
  if (!body || typeof body.defaultCostCenterId !== 'string') return apiBadRequest('defaultCostCenterId is required');
  try {
    return respond(await setTenantDefault(ctx.deps, ctx.tenantId, ctx.actor, body.defaultCostCenterId));
  } catch (e) {
    return serverError(e);
  }
}));
