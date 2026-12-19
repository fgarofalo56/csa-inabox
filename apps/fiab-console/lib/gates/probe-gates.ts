/**
 * Probe gates (#5201) - gates whose status is a LIVE check (a role / ARM read),
 * not an env var. SERVER-ONLY: the probes reach Cosmos (the gateway registry)
 * and ARM, so this module must never be imported by a client bundle. The
 * registry (lib/gates/registry) stays pure and only carries `kind: 'probe'` +
 * `probeId`; this file owns the check behind each probeId.
 *
 * Contract (deploy-integrity.md R6/R7, ux-baseline G2):
 *  - every probe runs with a bounded timeout;
 *  - a probe that throws, times out, or has nothing to probe yields status
 *    'unknown' with evidence saying exactly that - it is NEVER reported as
 *    'configured' (never pass on an unverified outcome);
 *  - evidence only states what was observed.
 */
import type { GateDef, GateProbeResult, GateStatus } from '@/lib/gates/registry/types';
import {
  API_GATEWAY_GATE_IDS,
  evaluateApiGatewayGates,
  readinessGapsFor,
  type ApiGatewayBoundary,
} from '@/lib/gates/registry/api-gateway';
import { GATES, allGateStatuses, isEnvGate } from '@/lib/gates/registry';
import {
  actionAllowed,
  preflightGateway,
  type ArmPort,
} from '@/lib/api-gateway/registry/preflight';
import { parseApimResourceId } from '@/lib/api-gateway/registry/resource-id';
import type { GatewayCloud, GatewayDoc } from '@/lib/api-gateway/registry/types';

export const PROBE_TIMEOUT_MS = 8000;
const PERMISSIONS_API = '2022-04-01';
/** The reads the telemetry card needs; Monitoring Reader (or Reader) grants both. */
export const TELEMETRY_ACTIONS = [
  'Microsoft.Insights/metrics/read',
  'Microsoft.Insights/diagnosticSettings/read',
] as const;

export interface ProbeContext {
  /** Tenant scope id whose registered gateways are probed. */
  tenantId: string;
}

export type ProbeFn = (ctx: ProbeContext) => Promise<GateProbeResult>;

/** Seams so tests drive the probes without Cosmos or ARM. */
export interface ProbeDeps {
  listGateways(tenantId: string): Promise<GatewayDoc[]>;
  arm(): ArmPort;
}

function boundaryOfCloud(cloud: GatewayCloud): ApiGatewayBoundary {
  switch (cloud) {
    case 'AzureUSGovernment': return 'GCC-High';
    case 'AzureDOD': return 'IL5';
    default: return 'Commercial';
  }
}

async function defaultDeps(): Promise<ProbeDeps> {
  const [{ registryDeps }, { listGateways }, { hostArmPort }] = await Promise.all([
    import('@/lib/api-gateway/registry/deps'),
    import('@/lib/api-gateway/registry/gateway-service'),
    import('@/lib/api-gateway/registry/arm-port'),
  ]);
  return {
    listGateways: (tenantId) => listGateways(registryDeps(), tenantId),
    arm: hostArmPort,
  };
}

const NO_GATEWAYS: GateProbeResult = {
  status: 'unknown',
  evidence: 'No API gateway is registered for this tenant, so there is no scope to probe. Nothing was established.',
};

/** Telemetry-read check at one APIM scope: 'ok' | 'denied' | 'unknown' (permissions call did not answer). */
export async function probeTelemetryRead(
  scope: string,
  arm: ArmPort,
): Promise<'ok' | 'denied' | 'unknown'> {
  const token = await arm.getToken();
  const r = await arm.get(
    `${arm.armBase()}${scope}/providers/Microsoft.Authorization/permissions?api-version=${PERMISSIONS_API}`,
    token,
  );
  const value = (r.body as { value?: unknown } | null)?.value;
  if (r.status !== 200 || !Array.isArray(value)) return 'unknown';
  const entries = value as Array<{ actions?: string[]; notActions?: string[] }>;
  return TELEMETRY_ACTIONS.every((a) => actionAllowed(entries, a)) ? 'ok' : 'denied';
}

type PerGateway = { gw: GatewayDoc; outcome: 'ok' | 'fail' | 'unknown'; note: string; fix?: string };

function fold(rows: PerGateway[], passText: string): GateProbeResult {
  const failed = rows.filter((r) => r.outcome === 'fail');
  const unknown = rows.filter((r) => r.outcome === 'unknown');
  if (failed.length > 0) {
    const fixes = failed.map((r) => r.fix).filter((f): f is string => !!f);
    return {
      status: 'fail',
      evidence:
        failed.map((r) => `${r.gw.displayName}: ${r.note}`).join(' | ') +
        (unknown.length ? ` | not established for ${unknown.map((r) => r.gw.displayName).join(', ')}` : ''),
      ...(fixes.length ? { fixScript: fixes.join('\n') } : {}),
    };
  }
  if (unknown.length > 0) {
    return {
      status: 'unknown',
      evidence: unknown.map((r) => `${r.gw.displayName}: ${r.note}`).join(' | '),
    };
  }
  return { status: 'pass', evidence: passText };
}

/** The probe table for the API gateway family. Exported for tests (injected deps). */
export function makeApiGatewayProbes(loadDeps: () => Promise<ProbeDeps> = defaultDeps): Record<string, ProbeFn> {
  // One in-flight load shared by the three probes (they run in parallel); a failed load is not cached.
  let depsPromise: Promise<ProbeDeps> | undefined;
  const getDeps = (): Promise<ProbeDeps> => {
    depsPromise ??= loadDeps().catch((e) => {
      depsPromise = undefined;
      throw e;
    });
    return depsPromise;
  };
  async function forEachGateway(
    ctx: ProbeContext,
    one: (gw: GatewayDoc, arm: ArmPort) => Promise<Omit<PerGateway, 'gw'>>,
  ): Promise<PerGateway[] | null> {
    const deps = await getDeps();
    const gws = await deps.listGateways(ctx.tenantId);
    if (gws.length === 0) return null;
    const arm = deps.arm();
    return Promise.all(
      gws.map(async (gw) => {
        try {
          return { gw, ...(await one(gw, arm)) };
        } catch (e) {
          return { gw, outcome: 'unknown' as const, note: `the check could not run (${errText(e)}); nothing was established` };
        }
      }),
    );
  }

  return {
    [API_GATEWAY_GATE_IDS.gatewayRole]: async (ctx) => {
      const rows = await forEachGateway(ctx, async (gw, arm) => {
        const target = parseApimResourceId(gw.resourceId);
        if (!target) return { outcome: 'unknown', note: `stored resource id ${gw.resourceId} is not a valid APIM id` };
        const access = await preflightGateway(target, arm);
        const hit = evaluateApiGatewayGates({
          boundary: boundaryOfCloud(gw.cloud),
          resourceId: gw.resourceId,
          access,
          managementMode: gw.managementMode,
          telemetryProbe: 'unprobed',
          llmLogs: 'offered',
        }).find((i) => i.gate.id === API_GATEWAY_GATE_IDS.gatewayRole);
        if (!hit) return { outcome: 'ok', note: 'host identity has the required access' };
        return {
          outcome: 'fail',
          note: `host identity lacks ${hit.roleGrant?.roleName ?? 'access'} at ${gw.resourceId}`,
          fix: hit.roleGrant?.azCommand,
        };
      });
      return rows ? fold(rows, `Host identity has the required access at ${rows.length} registered gateway scope(s).`) : NO_GATEWAYS;
    },

    [API_GATEWAY_GATE_IDS.monitoringReader]: async (ctx) => {
      const rows = await forEachGateway(ctx, async (gw, arm) => {
        const target = parseApimResourceId(gw.resourceId);
        if (!target) return { outcome: 'unknown', note: `stored resource id ${gw.resourceId} is not a valid APIM id` };
        const read = await probeTelemetryRead(target.resourceId, arm);
        if (read === 'ok') return { outcome: 'ok', note: 'telemetry reads allowed' };
        if (read === 'unknown') {
          return { outcome: 'unknown', note: 'the effective-permissions read at the scope did not answer; nothing was established' };
        }
        const hit = evaluateApiGatewayGates({
          boundary: boundaryOfCloud(gw.cloud),
          resourceId: gw.resourceId,
          access: gw.access,
          managementMode: 'observe',
          telemetryProbe: 'denied',
          llmLogs: 'offered',
        }).find((i) => i.gate.id === API_GATEWAY_GATE_IDS.monitoringReader);
        return {
          outcome: 'fail',
          note: `effective permissions at ${gw.resourceId} do not include ${TELEMETRY_ACTIONS.join(' and ')}`,
          fix: hit?.roleGrant?.azCommand,
        };
      });
      return rows
        ? fold(rows, `Effective permissions include ${TELEMETRY_ACTIONS.join(' and ')} at ${rows.length} registered gateway scope(s).`)
        : NO_GATEWAYS;
    },

    [API_GATEWAY_GATE_IDS.llmLogsUnavailable]: async (ctx) => {
      const rows = await forEachGateway(ctx, async (gw) => {
        const boundary = boundaryOfCloud(gw.cloud);
        if (boundary === 'Commercial') return { outcome: 'ok', note: 'GatewayLlmLogs offered (W0 measurement)' };
        const gap = readinessGapsFor(boundary).find((g) => g.gap.startsWith('GatewayLlmLogs') || g.gap.startsWith('Everything'));
        return {
          outcome: 'fail',
          note: `GatewayLlmLogs is ${boundary === 'GCC-High' ? 'not offered (measured)' : 'not measured'} in ${boundary}${gap ? `; owner: ${gap.owner}` : ''}`,
        };
      });
      return rows ? fold(rows, 'GatewayLlmLogs is offered in every registered gateway boundary (W0 measurement).') : NO_GATEWAYS;
    },
  };
}

let defaultProbes: Record<string, ProbeFn> | undefined;
function probesTable(): Record<string, ProbeFn> {
  return (defaultProbes ??= makeApiGatewayProbes());
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 300 ? `${m.slice(0, 300)}...` : m;
}

class ProbeTimeout extends Error {}

/** Run one probe bounded; a throw / timeout / malformed result is 'unknown', never pass. */
export async function runProbe(
  gate: Pick<GateDef, 'id' | 'probeId'>,
  ctx: ProbeContext,
  opts: { probes?: Record<string, ProbeFn>; timeoutMs?: number } = {},
): Promise<GateProbeResult> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const fn = gate.probeId ? (opts.probes ?? probesTable())[gate.probeId] : undefined;
  if (!fn) {
    return { status: 'unknown', evidence: `No probe is registered for gate ${gate.id}; nothing was established.` };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      fn(ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeout()), timeoutMs);
      }),
    ]);
    if (!r || (r.status !== 'pass' && r.status !== 'fail' && r.status !== 'unknown') || typeof r.evidence !== 'string') {
      return { status: 'unknown', evidence: `Probe for ${gate.id} returned a malformed result; nothing was established.` };
    }
    return r;
  } catch (e) {
    return {
      status: 'unknown',
      evidence: e instanceof ProbeTimeout
        ? `Probe for ${gate.id} did not finish within ${timeoutMs} ms; nothing was established.`
        : `Probe for ${gate.id} could not run: ${errText(e)}. Nothing was established.`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reduce a probe result to the registry's GateStatus shape. */
export function probeResultToStatus(gate: GateDef, r: GateProbeResult): GateStatus {
  const status: GateStatus['status'] = r.status === 'pass' ? 'configured' : r.status === 'fail' ? 'blocked' : 'unknown';
  return {
    id: gate.id,
    status,
    missing: [],
    check: {
      id: gate.id,
      category: gate.category,
      title: gate.title,
      severity: gate.severity,
      status: r.status === 'pass' ? 'pass' : r.status === 'fail' ? 'fail' : 'warn',
      detail: r.evidence,
      remediation: gate.remediation,
      ...(r.status === 'unknown' ? { inconclusive: true } : {}),
      ...(r.fixScript ? { fixScript: r.fixScript } : {}),
    },
  };
}

/** Evaluate one probe gate. */
export async function evaluateProbeGate(
  gate: GateDef,
  ctx: ProbeContext,
  opts?: { probes?: Record<string, ProbeFn>; timeoutMs?: number },
): Promise<GateStatus> {
  return probeResultToStatus(gate, await runProbe(gate, ctx, opts));
}

/** Every gate's status: the env gates (sync) plus every probe gate (live, bounded, parallel). */
export async function allGateStatusesWithProbes(
  ctx: ProbeContext,
  opts?: { probes?: Record<string, ProbeFn>; timeoutMs?: number },
): Promise<GateStatus[]> {
  const probeGates = GATES.filter((g) => !isEnvGate(g));
  const probed = await Promise.all(probeGates.map((g) => evaluateProbeGate(g, ctx, opts)));
  return [...allGateStatuses(), ...probed];
}

/** Copilot `loom_list_gates`: every gate (env + probe) with live status, as markdown. */
export async function listGatesForCopilot(
  ctx: ProbeContext,
  filter: string,
): Promise<{ md: string; summary: string }> {
  const statuses = new Map((await allGateStatusesWithProbes(ctx)).map((s) => [s.id, s]));
  const lines: string[] = [];
  let blocked = 0;
  let unknown = 0;
  for (const g of GATES) {
    const st = statuses.get(g.id);
    // No status object = never evaluated: unknown, not blocked and not configured.
    const stat = st?.status ?? 'unknown';
    if (stat === 'blocked') blocked += 1;
    if (stat === 'unknown') unknown += 1;
    if (filter !== 'all' && stat !== filter) continue;
    const miss = st?.missing?.length
      ? ` - missing: ${st.missing.join(', ')}`
      : g.kind === 'probe' && st ? ` - ${st.check.detail}` : '';
    const auto = g.canAutoResolve ? ' (auto-resolves on a push-button deploy)' : '';
    const icon = stat === 'configured' ? '✅' : stat === 'unknown' ? '❔' : '⚠️';
    lines.push(`- ${icon} **${g.title}** (\`${g.id}\`, ${g.severity})${miss}${auto}`);
  }
  const ok = GATES.length - blocked - unknown;
  const md = [
    `## Gate registry - ${GATES.length} gates, ${ok} configured · ${blocked} blocked${unknown ? ` · ${unknown} unknown (live check not established)` : ''}`,
    '',
    ...lines,
    '',
    'Use loom_explain_gate for the exact remediation of one gate, or loom_resolve_gate (tenant admin) to set its values. Full UI: /admin/gates.',
  ].join('\n');
  return { md, summary: `Gates · ${ok}/${GATES.length} configured` };
}
