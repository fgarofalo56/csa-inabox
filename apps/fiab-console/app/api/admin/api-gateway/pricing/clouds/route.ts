/** PUT /api/admin/api-gateway/pricing/clouds -> replace the host -> cloud overrides { overrides: { "<host>": "AzureUSGovernment" } } */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { pricingContext, readJson, respond, serverError } from '@/lib/api-gateway/pricing/route-helpers';
import { setCloudOverrides } from '@/lib/api-gateway/pricing/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const PUT = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  const ctx = pricingContext(session);
  const body = await readJson(req);
  if (!body || typeof body.overrides !== 'object' || body.overrides === null) return apiBadRequest('overrides (object) is required');
  try {
    return respond(await setCloudOverrides(ctx.deps, ctx.tenantId, ctx.actor, body.overrides as Record<string, unknown>));
  } catch (e) {
    return serverError(e);
  }
}));
