/**
 * CSA Loom gate registry (G2) — the complete, typed manifest of every
 * day-one configuration gate in the console.
 *
 * DERIVED, not duplicated: the backbone is `lib/admin/self-audit.ts:ENV_CHECKS`
 * (the single declarative source of every runtime LOOM_ var — title, category,
 * severity, required/anyOf keys, remediation, provisionedBy bicep module, RBAC
 * role). This module ENRICHES each spec with the gate-specific metadata the
 * registry surfaces need:
 *   - `surfaces`   — where the gate fires (pages / editors / API routes),
 *   - `fixit`      — how the inline "Fix it" wizard resolves it (env-picker /
 *                    resource-picker with a REAL ARM options-loader / role-grant
 *                    / wizard),
 *   - `legacyCodes`— the bespoke `*_not_configured` error codes routes return
 *                    today, mapped to their canonical gate id,
 *   - `canAutoResolve` — true when a push-button deploy fills the values with
 *                    zero operator input (spec.derived / spec.optionalDefault).
 *
 * A unit test (lib/gates/__tests__/registry.test.ts) asserts GATE_META covers
 * EVERY ENV_CHECKS id and carries no orphans — the two can never drift.
 *
 * Resolution goes through the ONE shared write path (lib/admin/env-apply.ts →
 * the same ACA-revision / AKS-rolling-update + Cosmos + audit machinery as
 * PUT /api/admin/env-config). No second write path (no-vaporware.md).
 */
// IMPORTANT: import from the PURE declarative layer (env-checks), NOT
// self-audit — this module is consumed by client components (HonestGate,
// /admin/gates) and self-audit's probe section lazy-imports the Azure clients
// + copilot orchestrator, which reach next/headers and must never enter a
// client bundle.
import {
  ENV_CHECKS,
  VALUE_HINT,
  evalEnv,
  type Avail,
  type EnvSpec,
  type ServiceAvailability,
} from '@/lib/admin/env-checks';
// Pure host/cloud resolver (zero server-only imports) — safe in client bundles.
import { detectLoomCloud } from '@/lib/azure/cloud-endpoints';
// Pure, zero-import leaf — runtime-produced values/failures (#3744). Empty in a browser.
import { readRuntimeFailure, readRuntimeValue } from '@/lib/azure/runtime-produced-env';

export type { Avail, ServiceAvailability } from '@/lib/admin/env-checks';

export * from './types';
// API Gateway Plane gate family (W1-6): per-gateway state, not env-var presence,
// so it is exported beside GATES rather than inside it (see api-gateway.ts).
export * from './api-gateway';
import { API_GATEWAY_PROBE_GATES } from './api-gateway';
import {
  type GateDef,
  type GateFixit,
  type GateMeta,
  type GateRequiredSetting,
  type GateStatus,
} from './types';
import { IDENTITY_GATE_META } from './identity';
import { DATA_PLANE_GATE_META } from './data-plane';
import { PERMISSIONS_GATE_META } from './permissions';
import { AZURE_SERVICES_GATE_META } from './azure-services';
import { ENRICHMENT_GATE_META } from './enrichment';
import { BUILDERS_GATE_META } from './builders';
import { CATALOG_GOVERNANCE_GATE_META } from './catalog-governance';
import { AI_COPILOT_GATE_META } from './ai-copilot';
import { SECURITY_GATE_META } from './security';
import { OBSERVABILITY_GATE_META } from './observability';
import { HEALTH_GATE_META } from './health';

// ── the merged per-gate enrichment (R30: per-domain fragments, same shape) ──
// Every ENV_CHECKS id MUST have an entry in exactly one domain fragment
// (enforced by the registry test over the merged whole).
export const GATE_META: Record<string, GateMeta> = {
  ...IDENTITY_GATE_META,
  ...DATA_PLANE_GATE_META,
  ...PERMISSIONS_GATE_META,
  ...AZURE_SERVICES_GATE_META,
  ...ENRICHMENT_GATE_META,
  ...BUILDERS_GATE_META,
  ...CATALOG_GOVERNANCE_GATE_META,
  ...AI_COPILOT_GATE_META,
  ...SECURITY_GATE_META,
  ...OBSERVABILITY_GATE_META,
  ...HEALTH_GATE_META,
};

// ── registry composition ─────────────────────────────────────────────────────

function settingsFor(spec: EnvSpec, meta: GateMeta | undefined): GateRequiredSetting[] {
  const out: GateRequiredSetting[] = [];
  const seen = new Set<string>();
  const add = (key: string, required: boolean, aliasOf?: string[]) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      envVar: key,
      description: spec.title,
      valueHint: VALUE_HINT[key] || '',
      aliasOf: aliasOf && aliasOf.length > 1 ? aliasOf : undefined,
      required,
      loader: meta?.loaders?.[key],
    });
  };
  for (const k of spec.required || []) add(k, true);
  for (const group of spec.anyOf || []) for (const k of group) add(k, false, group);
  return out;
}

/**
 * #3744 — for a spec whose vars the Console produces at runtime, the gate's
 * `remediation` and `fixit` are what the LAST ATTEMPT measured, not the static
 * pre-attempt text. Defined as enumerable getters so every SERVER-SIDE consumer
 * that reads a GateDef (readiness nodes, /api/admin/gates JSON, Copilot's gate
 * tools) sees the live value with no change on its side.
 *
 * NOT the browser: the runtime store is per-process and empty in a client
 * bundle, so a client component's `getGate()` returns the static def. A
 * surface that has the route's classified failure passes it to
 * `<HonestGate classified={...}>`, which applies the same rule (#4776).
 *
 *  - no failure recorded → the spec's own remediation + its declared Fix-it;
 *  - a classified failure → that failure's remediation (permission / network /
 *    quota / unknown — never "set LOOM_X" for a value the platform owns);
 *  - a PERMISSION failure → Fix-it becomes `role-grant` carrying the exact
 *    entitlement grant, because an entitlement only a workspace admin can give
 *    is the one thing the Console cannot do itself (ux-baseline.md G2: a
 *    Fix-it action, not a paragraph).
 */
function withRuntimeProducedOverlay(def: GateDef, spec: EnvSpec): GateDef {
  const vars = spec.runtimeProduced || [];
  const lastFailure = () => {
    for (const k of vars) {
      const f = readRuntimeFailure(k);
      if (f && !readRuntimeValue(k)) return f;
    }
    return undefined;
  };
  const staticRemediation = def.remediation;
  const staticFixit = def.fixit;
  Object.defineProperty(def, 'remediation', {
    enumerable: true,
    get: () => lastFailure()?.remediation || staticRemediation,
  });
  Object.defineProperty(def, 'fixit', {
    enumerable: true,
    get: (): GateFixit => {
      const f = lastFailure();
      return f?.kind === 'permission' ? { kind: 'role-grant', grantNote: f.remediation } : staticFixit;
    },
  });
  return def;
}

/** The env-backed gates — exactly one per ENV_CHECKS spec, enriched (the census set). */
export const ENV_GATES: GateDef[] = ENV_CHECKS.map((spec) => {
  const meta = GATE_META[spec.id];
  const def: GateDef = {
    id: spec.id,
    kind: 'env',
    title: spec.title,
    category: spec.category,
    severity: spec.severity,
    surfaces: meta?.surfaces || [],
    requiredSettings: settingsFor(spec, meta),
    role: spec.role,
    provisionedBy: spec.provisionedBy,
    remediation: spec.remediation,
    docs: spec.docs,
    canAutoResolve: !!(spec.derived || spec.optionalDefault),
    autoResolveNote: meta?.autoResolveNote,
    fixit: meta?.fixit || { kind: 'env-picker' },
    legacyCodes: meta?.legacyCodes || [],
    availability: spec.availability,
  };
  return spec.runtimeProduced?.length ? withRuntimeProducedOverlay(def, spec) : def;
});

/** True for a gate whose status is an env-presence check (kind 'env'). */
export function isEnvGate(g: GateDef): boolean {
  return g.kind === 'env';
}

/**
 * The complete gate registry: every env-backed gate plus the probe gates whose
 * status is a live check (API Gateway family, #5201). Consumers that need an
 * env-presence status (readiness, gateStatus) iterate ENV_GATES; the Admin
 * gate page and Copilot list GATES and evaluate probe gates server-side via
 * lib/gates/probe-gates.ts.
 */
export const GATES: GateDef[] = [...ENV_GATES, ...API_GATEWAY_PROBE_GATES];

const GATES_BY_ID = new Map(GATES.map((g) => [g.id, g]));

export function getGate(id: string): GateDef | undefined {
  return GATES_BY_ID.get(id);
}

/** Map a bespoke legacy error code (e.g. 'adls_not_configured') to its gate. */
export function gateForLegacyCode(code: string): GateDef | undefined {
  return GATES.find((g) => g.legacyCodes.includes(code));
}

const SPECS_BY_ID = new Map(ENV_CHECKS.map((s) => [s.id, s]));

/**
 * #4776 — ADMIN-ONLY. The diagnostic a runtime producer recorded on its last
 * failure for this gate (e.g. what SCIM Me measured about the Console identity:
 * display name, application id, entitlements, groups), or undefined.
 *
 * This is deliberately NOT part of `gateStatus()` / `evalEnv` detail, because
 * that detail reaches NON-admin readers (GET /api/admin/self-audit, the Copilot
 * self-audit tool). Call it only from an admin-capability route:
 * /api/admin/gates, /api/admin/readiness and the diagnostics bundle.
 */
export function gateAdminDiagnostic(id: string): string | undefined {
  for (const k of SPECS_BY_ID.get(id)?.runtimeProduced || []) {
    const f = readRuntimeFailure(k);
    if (f?.diagnostic && !readRuntimeValue(k)) return f.diagnostic;
  }
  return undefined;
}

// ── X2 — availability-gate convention ────────────────────────────────────────

/** The ServiceAvailability key for the active sovereign boundary. Commercial +
 * GCC read `commercial` (GCC runs on Commercial Azure endpoints); GCC-High
 * reads `gccHigh`; DoD deployments carry the IL5 air-gap posture → `il5`. */
export function activeCloudAvailabilityKey(): keyof Pick<ServiceAvailability, 'commercial' | 'gccHigh' | 'il5'> {
  switch (detectLoomCloud()) {
    case 'GCC-High':
      return 'gccHigh';
    case 'DoD':
      return 'il5';
    default:
      return 'commercial';
  }
}

/** The structured per-cloud availability declared on the gate's ENV_CHECKS
 * spec (X-MATRIX as data). Undefined = no declaration = GA everywhere. */
export function availabilityFor(id: string): ServiceAvailability | undefined {
  return ENV_CHECKS.find((s) => s.id === id)?.availability;
}

/** The service's availability in the ACTIVE cloud ('ga' when undeclared). */
export function availabilityInActiveCloud(id: string): Avail {
  return availabilityFor(id)?.[activeCloudAvailabilityKey()] ?? 'ga';
}

/** False ONLY when the backing service is structurally 'unavailable' in the
 * active cloud — 'limited' still counts as available (round-3 clarification:
 * 'limited' renders the surface normally + a non-blocking info note; only
 * 'unavailable' produces the cloud-unavailable gate). */
export function isAvailableInActiveCloud(id: string): boolean {
  return availabilityInActiveCloud(id) !== 'unavailable';
}

/**
 * Evaluate the LIVE status of one gate — the same env-presence evaluation the
 * self-audit runs (evalEnv), reduced to configured/blocked for the registry UI.
 * Real check: the per-client *ConfigGate() helpers gate on exactly these vars.
 */
export function gateStatus(id: string): GateStatus | undefined {
  const spec = ENV_CHECKS.find((s) => s.id === id);
  if (!spec) return undefined;
  const check = evalEnv(spec);
  const missing = check.status === 'pass'
    ? []
    : (check.detail.match(/Missing: (.+)\.$/)?.[1]?.split(', ') || []).map((m) =>
        m.includes(' | ') ? m.split(' | ')[0].trim() : m.trim());
  // X2 — cloud availability overlay. A PASSING check always stays 'configured'
  // (e.g. the ADX graph-twin satisfying svc-digital-twins in Gov). A FAILING
  // check in a cloud where the backing service is 'unavailable' becomes the
  // distinct 'cloud-unavailable' state (fallbackNote, no Fix-it) — telling the
  // operator to set an env var for a service that does not exist in their cloud
  // would be dishonest. 'limited' never changes the state: it only attaches the
  // non-blocking info note.
  const avail = spec.availability ? availabilityInActiveCloud(id) : 'ga';
  const fallbackNote = avail !== 'ga' ? spec.availability?.fallbackNote : undefined;
  // A feature that is opt-in BY DESIGN (spec.optIn) whose absence removes NO
  // capability — e.g. svc-loom-trino (private AKS cluster, real cost; SQL Lab
  // keeps working on DuckDB). evalEnv returns status:'warn' for these; without
  // this branch the flatten below turned that warn into 'blocked', so a
  // deliberately-unset opt-in read identically to a real misconfiguration
  // (issue #2753). This is an EXPLICIT flag, NOT inferred from severity —
  // most optional gates are "not deployed yet" (a real blocker to fix).
  //
  // PRECEDENCE: cloud-unavailable OUTRANKS opt-in. When the backing service is
  // structurally absent in the active cloud (X2), the honest state is
  // 'cloud-unavailable' (names the fallback, no Fix-it) — NOT "opt-in", which
  // would wrongly imply you could deploy it here.
  const isOptIn = check.status !== 'pass' && spec.optIn === true && avail !== 'unavailable';
  const status: GateStatus['status'] = check.status === 'pass'
    ? 'configured'
    : avail === 'unavailable' ? 'cloud-unavailable'
      : isOptIn ? 'opt-in'
        : 'blocked';
  return {
    id,
    status,
    check,
    missing,
    availability: spec.availability ? avail : undefined,
    fallbackNote,
  };
}

/** Evaluate every ENV gate (one cheap in-process pass — no network). Probe
 * gates need a live check: use evaluateProbeGate / allGateStatusesWithProbes
 * from lib/gates/probe-gates.ts (server-only). */
export function allGateStatuses(): GateStatus[] {
  return ENV_GATES.map((g) => gateStatus(g.id)!).filter(Boolean);
}
