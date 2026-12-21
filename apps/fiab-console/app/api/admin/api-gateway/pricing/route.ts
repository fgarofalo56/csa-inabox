/**
 * GET /api/admin/api-gateway/pricing -> { readDate, sources, prices (seed + recorded versions), overrides }
 * The seed is dated and source-cited (scripts/csa-loom/price-seed.py); recorded versions are tenant-authored.
 */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { pricingContext, readJson, respond, serverError } from '@/lib/api-gateway/pricing/route-helpers';
import { PRICE_FILE } from '@/lib/api-gateway/pricing/seed';
import { allPrices, getCloudOverrides } from '@/lib/api-gateway/pricing/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const ctx = pricingContext(session);
  try {
    const [prices, overrides] = await Promise.all([allPrices(ctx.deps, ctx.tenantId), getCloudOverrides(ctx.deps, ctx.tenantId)]);
    return apiOk({ data: { readDate: PRICE_FILE.readDate, currency: PRICE_FILE.currency, sources: PRICE_FILE.sources, prices, overrides } });
  } catch (e) {
    return serverError(e);
  }
}));
