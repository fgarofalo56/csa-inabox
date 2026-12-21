/** Route plumbing for /api/admin/api-gateway/pricing/**. */
import { tenantScopeId, type SessionPayload } from '@/lib/auth/session';
import { planeCapabilityUsed } from '@/lib/api-gateway/admin-gate';
import { apiError, apiOk, apiServerError } from '@/lib/api/respond';
import { getPricingDeps } from './deps';
import type { PricingActor, PricingResult } from './service';
import type { PricingDeps } from './types';

export interface PricingContext { tenantId: string; actor: PricingActor; deps: PricingDeps }

export function pricingContext(s: SessionPayload): PricingContext {
  return {
    tenantId: tenantScopeId(s),
    actor: { who: s.claims.upn || s.claims.email || s.claims.oid, oid: s.claims.oid, capability: planeCapabilityUsed(s) },
    deps: getPricingDeps(),
  };
}

export function respond<T extends object>(r: PricingResult<T>, okStatus = 200) {
  return r.ok ? apiOk({ data: r.data }, { status: okStatus }) : apiError(r.error, r.status, { code: r.code });
}

export function serverError(e: unknown) {
  return apiServerError(e, 'Could not reach the API Gateway Plane store. Cosmos DB is required; set LOOM_COSMOS_ENDPOINT and grant the Console UAMI "Cosmos DB Built-in Data Contributor".');
}

export async function readJson(req: Request): Promise<Record<string, unknown> | undefined> {
  try {
    const v = await req.json();
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
