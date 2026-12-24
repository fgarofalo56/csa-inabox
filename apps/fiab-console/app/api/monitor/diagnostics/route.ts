/**
 * Monitor → Diagnostics coverage. Audits whether EVERY Loom Azure resource has
 * a diagnostic setting routing its logs + metrics to the Loom Log Analytics
 * workspace, and lets an admin turn it on for any that's missing — covering
 * runtime-created resources and config drift on top of the deploy-time bicep
 * (modules/shared/diagnostic-settings.bicep).
 *
 *   GET  /api/monitor/diagnostics            → { ok, data: { law, items: DiagCoverage[], summary } }
 *   POST /api/monitor/diagnostics
 *     body { resourceId }                     → enable on one resource
 *     body { all: true }                      → enable on every supported+missing resource
 *                                             → { ok, data: { enabled: [...], failed: [...] } }
 *
 * Honest gate: when LOOM_LOG_ANALYTICS_RESOURCE_ID / LOOM_SUBSCRIPTION_ID are
 * unset, returns { ok:false, gate } so the pane shows a precise MessageBar.
 * Real ARM REST only — no mocks (see .claude/rules/no-vaporware.md).
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession, withTenantAdmin } from '@/lib/api/route-toolkit';
import { denyUnlessDeploymentResource } from '@/lib/api/deployment-resource';
import { ArmScopeSegmentError } from '@/lib/azure/arm-scope-segment';
import { buildScopedCacheKey, getOrComputeCached } from '@/lib/azure/query-result-cache';
import {
  getDiagnosticsCoverage, enableDiagnostics, logAnalyticsResourceId,
  MonitorNotConfiguredError, MonitorError,
} from '@/lib/azure/monitor-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gateOrError(e: unknown) {
  if (e instanceof MonitorNotConfiguredError) {
    return NextResponse.json({ ok: false, gate: { missing: e.missing, message: e.message } });
  }
  const status = e instanceof MonitorError || e instanceof ArmScopeSegmentError ? e.status : 500;
  return NextResponse.json({ ok: false, error: (e as Error).message }, { status });
}

export const GET = withSession(async (req: NextRequest) => {
  try {
    // Cached 5 min + SWR: coverage enumerates diagnostic settings across the
    // estate (per-resource ARM reads) — cache one crawl for all users.
    const refresh = req?.nextUrl?.searchParams.get('refresh') === '1';
    const { value: items } = await getOrComputeCached(
      buildScopedCacheKey('monitor/diagnostics', {}),
      'monitor',
      () => getDiagnosticsCoverage(),
      { ttlMs: 5 * 60_000, staleWhileRevalidate: true, bypass: refresh, budgetMs: 22_000, serveStaleOnError: true },
    );
    const supported = items.filter((i) => i.supported);
    const summary = {
      total: items.length,
      supported: supported.length,
      covered: supported.filter((i) => i.routesToLoomLaw).length,
      missing: supported.filter((i) => !i.routesToLoomLaw).length,
      unsupported: items.length - supported.length,
    };
    return NextResponse.json({ ok: true, data: { law: logAnalyticsResourceId(), items, summary } });
  } catch (e) { return gateOrError(e); }
});

export const POST = withTenantAdmin(async (req: NextRequest) => {

  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }

  try {
    if (body?.all === true) {
      const items = await getDiagnosticsCoverage();
      const targets = items.filter((i) => i.supported && !i.routesToLoomLaw);
      const enabled: Array<{ id: string; name: string; mode: string }> = [];
      const failed: Array<{ id: string; name: string; error: string }> = [];
      // Enable-all does one ARM write per resource. With many resources the loop
      // outlived Front Door's ~30s edge budget, so FD returned an HTML 504 the
      // client tried to JSON.parse ("Unexpected token '<'"). Bound the batch to a
      // wall-clock budget UNDER the edge cut and report `remaining` so the client
      // re-invokes to finish — enableDiagnostics is idempotent, so re-runs skip
      // the already-enabled ones cheaply. (2026-07-17 operator report.)
      const BUDGET_MS = 22_000;
      const startedAt = Date.now();
      let processed = 0;
      for (const t of targets) {
        if (Date.now() - startedAt > BUDGET_MS) break;
        processed++;
        try {
          const r = await enableDiagnostics(t.id);
          enabled.push({ id: t.id, name: t.name, mode: r.mode });
        } catch (e) {
          failed.push({ id: t.id, name: t.name, error: (e as Error).message });
        }
      }
      const remaining = Math.max(0, targets.length - processed);
      return NextResponse.json({
        ok: true,
        data: { enabled, failed, attempted: processed, total: targets.length, remaining, partial: remaining > 0 },
      });
    }

    const resourceId = typeof body?.resourceId === 'string' ? body.resourceId.trim() : '';
    if (!resourceId) {
      return NextResponse.json({ ok: false, error: 'resourceId or all:true required' }, { status: 400 });
    }
    const foreign = await denyUnlessDeploymentResource(resourceId);
    if (foreign) return foreign;
    const r = await enableDiagnostics(resourceId);
    return NextResponse.json({ ok: true, data: { resourceId, ...r } });
  } catch (e) { return gateOrError(e); }
}, { reason: 'Changing diagnostic settings is restricted to tenant admins.' });
