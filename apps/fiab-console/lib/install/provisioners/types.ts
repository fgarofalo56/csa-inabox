/**
 * Phase 2 — shared types for the install-time provisioning engine.
 *
 * Each provisioner takes:
 *   - the Cosmos item that was just created by createOwnedItem(),
 *   - the bundle content stamped onto state.content,
 *   - the deployment mode (shared vs dedicated),
 *   - a target descriptor that resolves which Fabric workspace / ADX
 *     database / Synapse server / etc. to provision against.
 *
 * And returns a structured result that includes either the live resource
 * id(s) created in Azure, or a remediation envelope explaining exactly
 * what the tenant admin must do to unblock the next attempt.
 *
 * Per .claude/rules/no-vaporware.md, every provisioner calls REAL Azure
 * REST. There are no mock branches in the production path — only the
 * environment / authorization gates that surface as structured remediation
 * when the surrounding tenant config is not in place yet.
 */
import type { SessionPayload } from '@/lib/auth/session';

export type ProvisionerSession = SessionPayload;

/** What this Phase 2 install creates the artifact in. */
export type DeploymentMode = 'shared' | 'dedicated';

/** Resolved per-app provisioning target.  When `mode==='shared'`, every
 * field below points at the customer's existing tenant-wide Fabric /
 * Synapse / ADX / etc. — the same resources powering every other Loom
 * editor.  When `mode==='dedicated'`, the install wizard pre-provisioned
 * an isolated set and the fields point at those instead. */
export interface ProvisionTarget {
  mode: DeploymentMode;
  /** Fabric workspace id to create notebooks / lakehouses / pipelines / activator rules in. */
  fabricWorkspaceId?: string;
  /** ADX cluster URI for KQL-backed items. */
  kustoClusterUri?: string;
  /** ADX database name for KQL-backed items. */
  kustoDatabase?: string;
  /** Synapse workspace name for Synapse-backed items. */
  synapseWorkspace?: string;
  /** Azure SQL / Fabric Warehouse server. */
  warehouseServer?: string;
  /** Warehouse database name. */
  warehouseDatabase?: string;
  /** AI Search service name (without .search.windows.net suffix). */
  aiSearchService?: string;
  /** ADLS Gen2 account + container for Lakehouse / Bronze-Silver-Gold. */
  adlsAccount?: string;
  adlsContainer?: string;
  /**
   * Per-item backend selectors (see .claude/rules/no-fabric-dependency.md).
   * Each DEFAULTS to its Azure-native option; 'fabric' is opt-in only and
   * additionally requires a bound fabricWorkspaceId. No item may hard-gate on
   * Fabric — when fabric is selected but no workspace is bound, the provisioner
   * silently falls back to the Azure-native path.
   */
  pipelineBackend?: 'synapse' | 'adf' | 'fabric';   // data-pipeline → Synapse (default) / ADF / Fabric
  eventBackend?: 'eventhubs' | 'fabric';            // eventstream → Event Hubs (default) / Fabric
  activatorBackend?: 'azure-monitor' | 'fabric';    // activator → Azure Monitor alert (default) / Fabric Reflex
  dashboardBackend?: 'adx' | 'fabric';              // kql-dashboard → Loom-native over ADX (default) / Fabric RTD
  mirrorBackend?: 'adf-cdc' | 'synapse-link' | 'fabric'; // mirrored-database → ADF CDC → ADLS Bronze (default) / Fabric Mirroring
  lakehouseBackend?: 'adls' | 'fabric';             // lakehouse → ADLS Gen2 + Delta (default) / OneLake
  semanticBackend?: 'loom-native' | 'analysis-services' | 'powerbi'; // semantic-model → Loom-native tabular over warehouse (default)
  /** Event Hubs namespace for the eventstream Azure-native backend. */
  eventhubsNamespace?: string;
}

export type ProvisionStatus =
  | 'created'           // resource newly provisioned
  | 'exists'            // resource already provisioned, content updated
  | 'skipped'           // user opted out
  | 'remediation'       // failed with structured remediation; user clicks Retry
  | 'failed';           // unexpected error; user can Skip and continue

export interface RemediationGate {
  /** Short reason e.g. "Fabric workspace not bound to capacity." */
  reason: string;
  /** Specific env var, role, or admin step required to unblock. */
  remediation: string;
  /** Optional URL to docs / portal blade. */
  link?: string;
  /**
   * G2 (`.claude/rules/ux-baseline.md`) — the canonical gate-registry id
   * (`lib/gates/registry`) whose Fix-it resolves THIS remediation.
   *
   * Why this field exists: `HonestGate` already renders a real inline "Fix it"
   * button + `GateFixitDialog` for any registry gate, and `/admin/gates` already
   * lists every gate with its owning surfaces. But a provisioner's remediation
   * had NO way to name the gate it belongs to, so all 114 install-time
   * remediations resolved to NOTHING — no registry row, no Fix-it, invisible to
   * Copilot. That is the same defect class `svc-databricks-system-tables` fixed
   * for the UC system-tables error codes in #2624, and the same linking
   * mechanism as `GateDef.legacyCodes` / `gateForLegacyCode()`.
   *
   * Populated ONLY where the named gate genuinely resolves the remediation —
   * i.e. its `requiredSettings` are the very env vars the provisioner checked.
   * A gate id that does not resolve the remediation would be a Fix-it button
   * that cannot fix, which is worse than none.
   *
   * `lib/install/provisioners/__tests__/remediation-gate-registry.test.ts`
   * asserts every id used here is a REAL registry gate, so the two cannot drift.
   */
  gateId?: string;
}

export interface ProvisionResult {
  status: ProvisionStatus;
  /** When status==='created' or 'exists', the live Azure / Fabric resource id. */
  resourceId?: string;
  /** Optional secondary identifiers — e.g. lakehouse id + onelake path. */
  secondaryIds?: Record<string, string>;
  /** When status==='remediation' or 'failed'. */
  error?: string;
  /** When status==='remediation'. */
  gate?: RemediationGate;
  /** Best-effort step log shown in the wizard UI. */
  steps?: string[];
}

/**
 * Infra / permission signal detector for catch-block + non-OK-status residuals.
 *
 * Per .claude/rules/no-vaporware.md, a MISSING-INFRA or MISSING-PERMISSION
 * condition (env unset, resource 404, UAMI lacks a role, quota=0, throttling)
 * must surface as an honest `remediation` gate — NOT a hard `failed` that the
 * full-visual UAT treats as an app install failure. A `failed` is reserved for
 * genuine unexpected errors (real bug, malformed input, logic error).
 *
 * Provisioners already return precise `remediation` gates for the auth/config
 * cases they can name explicitly (401/403, missing env var). This helper covers
 * the *residual* path: the final `catch(e)` after those explicit checks, and
 * non-OK REST statuses, where the error may STILL be an infra/permission cause
 * that wasn't separately matched (404, "does not exist", 429 throttling, an
 * unprovisioned workspace/namespace/pool/cluster). The real error text is
 * always preserved in the gate so the receipt stays debuggable.
 */
const INFRA_SIGNAL_RE =
  /not found|does not exist|no such|forbidden|unauthorized|authorizationfailed|not configured|quota|\bthrottl|too many requests|\b429\b|\b403\b|\b404\b|no .{0,40}(workspace|namespace|pool|cluster|endpoint)/i;

/** True when the error/status looks like a missing-infra / missing-permission
 *  condition rather than a genuine code/logic/input bug. */
export function isInfraOrPermissionError(e: unknown, status?: number): boolean {
  if (status === 401 || status === 403 || status === 404 || status === 429) return true;
  const anyE = e as any;
  // @azure/cosmos ErrorResponse carries the HTTP status on `code` (a number) and
  // has NO `status`/`statusCode` — so a Cosmos 403/429 was reaching the regex as
  // prose alone and classifying as a genuine `failed`. Only a NUMERIC `code` is
  // read: a Node system error's `code` is a string ('ENOTFOUND') and must not be
  // mistaken for a status.
  const s = anyE?.status ?? anyE?.statusCode ?? (typeof anyE?.code === 'number' ? anyE.code : undefined);
  if (s === 401 || s === 403 || s === 404 || s === 429) return true;
  const msg =
    typeof e === 'string'
      ? e
      : anyE?.message
        ? String(anyE.message)
        : e != null
          ? String(e)
          : '';
  return INFRA_SIGNAL_RE.test(msg);
}

/**
 * Resolve a residual error into either an honest `remediation` gate (when it
 * matches an infra/permission signal) or a genuine `failed`. Use at the bottom
 * of a catch block / after a non-OK status, *after* the provisioner's explicit
 * 401/403/config checks have already run.
 *
 * @param e            the caught error (or an already-stringified message)
 * @param remediation  the precise, actionable remediation text (env var to set
 *                     / role to grant + scope / resource to provision)
 * @param opts.reason  short gate reason; defaults to the error message
 * @param opts.link    optional docs / portal link
 * @param opts.errorPrefix optional prefix applied to the `failed` error text
 * @param opts.steps   the running step log to attach
 * @param opts.status  HTTP status when known (for non-exception residuals)
 * @param opts.resourceId / opts.secondaryIds  carried onto the result
 */
export function resolveInfraResidual(
  e: unknown,
  remediation: string,
  opts: {
    reason?: string;
    link?: string;
    errorPrefix?: string;
    steps?: string[];
    status?: number;
    resourceId?: string;
    secondaryIds?: Record<string, string>;
  } = {},
): ProvisionResult {
  const raw =
    typeof e === 'string' ? e : (e as any)?.message ? String((e as any).message) : String(e);
  if (isInfraOrPermissionError(e, opts.status)) {
    return {
      status: 'remediation',
      ...(opts.resourceId ? { resourceId: opts.resourceId } : {}),
      ...(opts.secondaryIds ? { secondaryIds: opts.secondaryIds } : {}),
      gate: {
        reason: opts.reason || raw,
        remediation: `${remediation} (underlying error: ${raw.slice(0, 300)})`,
        ...(opts.link ? { link: opts.link } : {}),
      },
      steps: opts.steps,
    };
  }
  return {
    status: 'failed',
    error: opts.errorPrefix ? `${opts.errorPrefix}${raw}` : raw,
    ...(opts.resourceId ? { resourceId: opts.resourceId } : {}),
    ...(opts.secondaryIds ? { secondaryIds: opts.secondaryIds } : {}),
    steps: opts.steps,
  };
}

export interface ProvisionerInput {
  session: ProvisionerSession;
  target: ProvisionTarget;
  cosmosItemId: string;
  workspaceId: string;
  displayName: string;
  /** state.content from the bundle (NotebookContent / KqlDatabaseContent / ...). */
  content: unknown;
  /** Bundle's source app id e.g. 'app-iot-realtime'. */
  appId: string;
  /**
   * #5691: the caller asked for NO paid runs (Databricks run-now / notebook
   * submits that start a cluster). The item is still created and the
   * definition provisioned, but nothing is executed. Set only by automated
   * tests; the default (undefined/false) is the unchanged user behaviour.
   */
  skipRuns?: boolean;
}

export type Provisioner = (input: ProvisionerInput) => Promise<ProvisionResult>;
