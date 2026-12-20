/**
 * POST /api/admin/api-gateway/pricing/versions -> record a price version (never edited; a duplicate id is 409).
 * Body: { cloud, model, deploymentType, effectiveFrom, inputPer1M?, outputPer1M?, ptuPerHour?, sourceId?, note? }
 */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { pricingContext, readJson, respond, serverError } from '@/lib/api-gateway/pricing/route-helpers';
import { recordPrice, type PriceInput } from '@/lib/api-gateway/pricing/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (req, { session }) => {
  const ctx = pricingContext(session);
  const body = await readJson(req);
  if (!body) return apiBadRequest('a JSON body is required');
  try {
    return respond(await recordPrice(ctx.deps, ctx.tenantId, ctx.actor, body as unknown as PriceInput), 201);
  } catch (e) {
    return serverError(e);
  }
}));
