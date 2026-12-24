/**
 * Warm Spark session pool — status + control BFF.
 *
 *   GET  /api/spark/session-pool
 *        → pool status: warm / leased / shared / warming counts per
 *          pool/kind/sizing group, effective config, the resolved backend
 *          (+ honest gate when no Spark backend is configured), and the
 *          cross-replica lease-store mode (cosmos = shared / memory = per-replica).
 *
 *   POST /api/spark/session-pool   body: { action, ... }
 *        action:'warm'   → pre-provision (a tenant admin, or from an item the
 *                          caller can edit). Optional
 *                          { backend, poolName, kind } targets a specific pool;
 *                          defaults to the active backend's default Spark pool.
 *        action:'config' → set min / max / idleTtlMs / concurrent /
 *                          maxLeasesPerSession / enabled (TENANT ADMIN). The pool
 *                          is DEFAULT-ON; `{enabled:false}` is the admin kill
 *                          switch (opt-out), `{enabled:true}` re-enables.
 *
 * Session-gated (401 unauth). Config is admin-gated (403). No mocks — status
 * reflects REAL Livy/Databricks session state; warm provisions REAL sessions.
 */
import { NextRequest } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denySynapseWork } from '@/lib/api/synapse-access';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveSparkPool } from '@/lib/azure/spark-pool-resolver';
import { resolveAuthorizedClusterId } from '@/app/api/items/databricks-notebook/_lib/notebook-exec-scope';
import { isTenantAdminTier, TENANT_ADMIN_TIER_REMEDIATION, TENANT_ADMIN_BOOTSTRAP_ENV } from '@/lib/auth/domain-role';
import { apiOk, apiError, apiServerError } from '@/lib/api/respond';
import {
  getPoolStatus,
  warmPool,
  setSparkPoolConfig,
  sparkPoolBackendStatus,
  type SparkPoolBackend,
  type WarmTarget,
} from '@/lib/azure/spark-session-pool';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession(async () => {
  try {
    const status = getPoolStatus();
    return apiOk({ status });
  } catch (e) {
    return apiServerError(e);
  }
});

export const POST = withSession(async (req: NextRequest, { session: s }) => {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const action = typeof body?.action === 'string' ? body.action : '';

  if (action === 'warm') {
    const denied = await denySynapseWork(req, s);
    if (denied) return denied;
    // Honest gate: no Spark backend configured → nothing to warm against.
    const gate = sparkPoolBackendStatus();
    if (!gate.configured) {
      return apiError(
        `Spark backend not configured — set ${gate.missing} to enable the warm pool.`,
        200,
        { configured: false, backend: gate },
      );
    }
    try {
      const target: WarmTarget = {
        backend: (['synapse', 'databricks'].includes(String(body?.backend)) ? body.backend : undefined) as SparkPoolBackend | undefined,
        poolName: typeof body?.poolName === 'string' ? body.poolName : undefined,
        kind: typeof body?.kind === 'string' ? (body.kind as WarmTarget['kind']) : undefined,
      };
      // An editor warms only compute that exists and that Loom may use.
      if (target.poolName && requireTenantAdmin(s)) {
        const known = (target.backend ?? gate.backend) === 'databricks'
          ? await resolveAuthorizedClusterId(target.poolName, { autoStart: false })
          : await resolveSparkPool(target.poolName, { verifyRequested: true });
        if (!known.ok) return apiError(known.error, known.status);
        target.poolName = 'pool' in known ? known.pool : known.clusterId;
      }
      const res = await warmPool(target);
      return apiOk({ warmed: res.group, group: res.status, status: getPoolStatus() });
    } catch (e) {
      return apiServerError(e);
    }
  }

  if (action === 'config') {
    if (!isTenantAdminTier(s)) {
      return apiError('tenant admin required to change pool config', 403, {
        remediation: TENANT_ADMIN_TIER_REMEDIATION,
        bootstrapEnv: TENANT_ADMIN_BOOTSTRAP_ENV,
      });
    }
    try {
      const cfg = setSparkPoolConfig({
        enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
        min: typeof body?.min === 'number' ? body.min : undefined,
        max: typeof body?.max === 'number' ? body.max : undefined,
        idleTtlMs:
          typeof body?.idleTtlMs === 'number'
            ? body.idleTtlMs
            : typeof body?.idleTtlSecs === 'number'
            ? body.idleTtlSecs * 1000
            : undefined,
        concurrent: typeof body?.concurrent === 'boolean' ? body.concurrent : undefined,
        maxLeasesPerSession: typeof body?.maxLeasesPerSession === 'number' ? body.maxLeasesPerSession : undefined,
        reapEnabled: typeof body?.reapEnabled === 'boolean' ? body.reapEnabled : undefined,
        reapGraceMs:
          typeof body?.reapGraceMs === 'number'
            ? body.reapGraceMs
            : typeof body?.reapGraceSecs === 'number'
            ? body.reapGraceSecs * 1000
            : undefined,
      });
      return apiOk({ config: cfg, status: getPoolStatus() });
    } catch (e) {
      return apiServerError(e);
    }
  }

  return apiError('unsupported action — use "warm" or "config"', 400);
});
