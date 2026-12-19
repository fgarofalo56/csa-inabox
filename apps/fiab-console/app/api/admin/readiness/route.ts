/**
 * GET /api/admin/readiness — the capability dependency graph (H1) + workload
 * readiness scorecard (H2) in ONE call.
 *
 * Real data only (no-vaporware.md):
 *   - capability state comes from the REAL gate registry (lib/gates/registry —
 *     allGateStatuses(), the exact env-presence checks the per-client
 *     *ConfigGate() helpers gate on), and
 *   - live verification comes from the REAL self-audit probes (lib/admin/
 *     health-probes.ts — each a read-only call against the actual Azure backend
 *     as the Console UAMI). A capability with no live probe is honestly marked
 *     verified:'config-only', never a fabricated live green.
 *
 * The self-audit run is best-effort: if it throws/times out we still return the
 * gate-derived graph (probes empty), so the surface degrades honestly instead
 * of erroring. Admin-scoped to the same capability as the gate registry.
 *
 * Env gates only (ENV_GATES): the kind:'probe' api-gateway.* gates are not
 * capability nodes here yet (follow-up on #5201: they need a live evaluator).
 *
 * Route-toolkit: withCapability('admin.env-config', 'Admin') (R1/R3) — the
 * hand-rolled getSession() + enforceCapability prologue is now structural, so
 * there is no `if (gate) return gate;` line that can be deleted.
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { ENV_GATES, allGateStatuses, gateAdminDiagnostic } from '@/lib/gates/registry';
import { runRuntimeProducers } from '@/lib/admin/gate-registry';
import { buildReadiness, GATE_PROBE_MAP, type ProbeLite } from '@/lib/admin/readiness';
import { getOrComputeCached } from '@/lib/azure/query-result-cache';
import { detectLoomCloud } from '@/lib/azure/cloud-endpoints';
import { probeLakehouseSharedRoots } from '@/lib/admin/env-checks/lakehouse-shared-roots';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Pull the live probe results the readiness graph consumes from a self-audit
 *  run — narrowed to the probe ids the gate→probe map references. Best-effort.
 *
 *  The self-audit awaits a Promise.all of ~30 live backend probes, each bounded
 *  by a 6–8s per-probe timeout, so a single unreachable backend made the whole
 *  response take ~8s — long enough that the receipt harness only ever
 *  photographed the spinner (#2896). Cache the result with serve-stale so only
 *  the cold miss pays that cost: subsequent loads return instantly, and after
 *  the TTL a slightly-old copy is served while one background refresh runs.
 *  Health that is a few seconds stale beats an 8s spinner (operator directive
 *  2026-07-15, the same rationale getOrComputeCached was built for). */
async function collectProbesUncached(): Promise<{ probes: ProbeLite[]; probeError?: string }> {
  const wanted = new Set(Object.values(GATE_PROBE_MAP));
  try {
    const { runSelfAudit } = await import('@/lib/admin/self-audit');
    const report = await runSelfAudit(new Date().toISOString());
    const probes: ProbeLite[] = report.results
      .filter((r) => wanted.has(r.id))
      .map((r) => ({ id: r.id, status: r.status, detail: r.detail, remediation: r.remediation, inconclusive: r.inconclusive }));
    return { probes };
  } catch (e: any) {
    return { probes: [], probeError: e?.message || String(e) };
  }
}

/**
 * `refresh` (wired to `?refresh=1`) BYPASSES the 30 s probe cache and re-runs
 * every live probe.
 *
 * Without it a transient probe failure is served for its full TTL — and, with
 * `serveStaleOnError`, potentially longer. That is exactly how #3729 was
 * "reproduced twice": the operator loaded /admin/readiness, saw the ARM probe
 * blocked, clicked Refresh, and got the SAME cached result back. Two readings
 * of one measurement read as independent confirmation of a defect that had
 * already stopped happening.
 */
async function collectProbes(refresh: boolean): Promise<{ probes: ProbeLite[]; probeError?: string; stale?: boolean }> {
  const { value, meta } = await getOrComputeCached(
    'admin-readiness-probes',
    'readiness-v1',
    collectProbesUncached,
    { ttlMs: 30_000, backend: 'result-cache', staleWhileRevalidate: true, serveStaleOnError: true, bypass: refresh },
  );
  return { ...value, stale: meta.stale };
}

export const GET = withCapability('admin.env-config', 'Admin', async (req) => {
  const refresh = ['1', 'true'].includes((req.nextUrl.searchParams.get('refresh') || '').toLowerCase());
  // #4776 — run the runtime producers in THIS replica (bounded, in parallel with
  // the probes) BEFORE reading gate statuses: the produced-value store is
  // per-process, and the probe result below may be served from a cache that
  // another replica filled, so nothing else guarantees this replica ran them.
  const [, { probes, probeError, stale }, sharedRoots] = await Promise.all([
    runRuntimeProducers(),
    collectProbes(refresh),
    // Item ids are included here because this route is admin-only: the admin
    // needs to know WHICH lakehouses share a root to act on the group. The
    // probe never throws; a failed read comes back as an inconclusive warn.
    probeLakehouseSharedRoots({ includeIds: true }),
  ]);
  const statuses = allGateStatuses();
  const report = buildReadiness(
    { gates: ENV_GATES, statuses, probes },
    { generatedAt: new Date().toISOString(), cloud: detectLoomCloud() },
  );
  // #4776 — admin-only producer diagnostics keyed by gate id (e.g. what SCIM Me
  // measured about the Console identity). Never part of the gate detail above,
  // which non-admin readers share; this route is admin-capability gated.
  const diagnostics = Object.fromEntries(
    ENV_GATES.map((g) => [g.id, gateAdminDiagnostic(g.id)] as const).filter(([, d]) => !!d),
  );

  return NextResponse.json({
    ok: true,
    ...report,
    diagnostics,
    probed: probes.length,
    probeError,
    // true when the probes were served from an expired cache while a background
    // refresh runs — lets the surface show "health as of Ns ago" honestly.
    probesStale: stale ?? false,
    /** true when this response re-ran every probe instead of reading the cache. */
    probesRefreshed: refresh,
    /** Item-store checks that are not tied to one gate (lakehouse storage roots). */
    storageChecks: [sharedRoots],
  });
});
