/** GET /api/admin/api-gateway/pricing/unpriced -> every registered deployment with its price or the reason it has none. */
import { withCapability } from '@/lib/api/route-toolkit';
import { PLANE_ADMIN_CAPABILITY, withPlaneGroupHint } from '@/lib/api-gateway/admin-gate';
import { apiBadRequest, apiOk } from '@/lib/api/respond';
import { pricingContext, readJson, respond, serverError } from '@/lib/api-gateway/pricing/route-helpers';
import { priceDeployments } from '@/lib/api-gateway/pricing/unpriced';
import { listDeployments } from '@/lib/api-gateway/pricing/deps';
import { allPrices, getCloudOverrides } from '@/lib/api-gateway/pricing/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withPlaneGroupHint(withCapability(PLANE_ADMIN_CAPABILITY, 'Admin', async (_req, { session }) => {
  const ctx = pricingContext(session);
  try {
    const [facts, rows, overrides] = await Promise.all([listDeployments(ctx.tenantId), allPrices(ctx.deps, ctx.tenantId), getCloudOverrides(ctx.deps, ctx.tenantId)]);
    const today = new Date().toISOString().slice(0, 10);
    return apiOk({ data: { deployments: priceDeployments(facts, rows, overrides, today), at: today } });
  } catch (e) {
    return serverError(e);
  }
}));
