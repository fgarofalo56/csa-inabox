/** Route plumbing for /api/admin/api-gateway/cost-centers/** (same shape as the environments helpers). */
import { tenantScopeId, type SessionPayload } from '@/lib/auth/session';
import { planeCapabilityUsed } from '@/lib/api-gateway/admin-gate';
import { apiError, apiOk, apiServerError } from '@/lib/api/respond';
import { getCostCenterDeps } from './deps';
import type { CcActor, CcResult, CostCenterDeps } from './types';

export interface CcContext { tenantId: string; actor: CcActor; deps: CostCenterDeps }

export function ccContext(s: SessionPayload): CcContext {
  return {
    tenantId: tenantScopeId(s),
    actor: { who: s.claims.upn || s.claims.email || s.claims.oid, oid: s.claims.oid, capability: planeCapabilityUsed(s) },
    deps: getCostCenterDeps(),
  };
}

export function respond<T extends object>(r: CcResult<T>, okStatus = 200) {
  return r.ok
    ? apiOk({ data: r.data }, { status: okStatus })
    : apiError(r.error, r.status, { code: r.code, ...(r.reasons ? { reasons: r.reasons } : {}) });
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
