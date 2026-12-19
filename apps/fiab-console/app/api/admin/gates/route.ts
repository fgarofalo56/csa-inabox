/**
 * GET /api/admin/gates — the COMPLETE gate registry + live status in ONE call.
 *
 * Returns every gate in lib/gates/registry (env gates derived from self-audit
 * ENV_CHECKS, plus kind:'probe' gates whose status is a live role/ARM read)
 * with its LIVE evaluation: 'configured' (every required value present, or the
 * probe passed), 'blocked' (missing values / the probe failed; the owning
 * surfaces honest-gate) or 'unknown' (a probe that could not be established). The evaluation
 * is the REAL env-presence check the per-client *ConfigGate() helpers gate on
 * — no synthetic status (no-vaporware.md). Also reports whether the runtime
 * env-write path (ACA revision / AKS rolling update) is available so the UI
 * can be honest about what "Fix it" will do.
 *
 * Read-scoped to the same admin capability as env-config (the registry names
 * every deployment env var, an estate-level concern).
 *
 * Route-toolkit: withCapability('admin.env-config', 'Admin') — the hand-rolled
 * getSession() + enforceCapability prologue is now structural (#4776 touched
 * this route, so the boy-scout rule migrated it).
 */
import { NextResponse } from 'next/server';
import { withCapability } from '@/lib/api/route-toolkit';
import { GATES, gateAdminDiagnostic } from '@/lib/gates/registry';
import { allGateStatusesWithProbes } from '@/lib/gates/probe-gates';
import { tenantScopeId } from '@/lib/auth/session';
import { envWriteAvailability } from '@/lib/admin/env-apply';
import { detectLoomCloud } from '@/lib/azure/cloud-endpoints';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withCapability('admin.env-config', 'Admin', async (_req, { session }) => {
  // Env gates are a sync presence check; probe gates (kind 'probe') run a live,
  // bounded role/ARM read and report 'unknown' when it cannot be established.
  const statuses = await allGateStatusesWithProbes({ tenantId: tenantScopeId(session) });
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const gates = GATES.map((g) => {
    const st = byId.get(g.id);
    const diagnostic = gateAdminDiagnostic(g.id);
    return {
      ...g,
      // No status object = the gate was never evaluated: say so, never 'blocked'/'configured'.
      status: st?.status ?? 'unknown',
      missing: st?.missing ?? [],
      detail: st?.check.detail,
      // #4776 — a runtime producer's admin-only diagnostic (e.g. what SCIM Me
      // measured about the Console identity). Never in `detail`, which the
      // non-admin self-audit readers share; attached here because this route
      // is admin-capability gated.
      ...(diagnostic ? { diagnostic } : {}),
      portalSteps: st?.check.portalSteps,
      fixScript: st?.check.fixScript,
      // X2 — availability in the ACTIVE cloud + the fallback note (present when
      // the backing service is 'limited'/'unavailable' here).
      cloudAvailability: st?.availability,
      fallbackNote: st?.fallbackNote,
    };
  });
  const configured = gates.filter((g) => g.status === 'configured').length;
  // opt-in (additive feature, not deployed) and cloud-unavailable (no such
  // backend in this cloud) are NOT blockers — counting them as blocked was what
  // made "5 blocked" alarm on deliberately-optional features (#2756).
  const optIn = gates.filter((g) => g.status === 'opt-in').length;
  const cloudUnavailable = gates.filter((g) => g.status === 'cloud-unavailable').length;
  const blocked = gates.filter((g) => g.status === 'blocked').length;
  // 'unknown' = a probe gate whose live check could not be established.
  const unknown = gates.filter((g) => g.status === 'unknown').length;
  const { platform, writeConfigured, writeError } = envWriteAvailability();

  return NextResponse.json({
    ok: true,
    count: gates.length,
    configured,
    optIn,
    cloudUnavailable,
    blocked,
    unknown,
    gates,
    platform,
    writeConfigured,
    writeError,
    cloud: detectLoomCloud(),
  });
});
