/**
 * Governance Enrollment Service (GES) core types (DESIGN s5.1, s5.3).
 *
 * RECONCILE STATE MACHINE (W2-1 design note; the PR description carries the same text)
 *
 *   enroll(item, op) is a PURE desired-state fold plus ONE guarded write:
 *     1. resolve  : resolveBacking(type, state) + BACKING_STORE_BY_SLUG treatment.
 *                   N -> `not-applicable`; no key / unlocatable source -> `unresolved`
 *                   (no binding written, a reason is returned; never a guess).
 *     2. locate   : backing resource -> (dedupe key, scope). The dedupe key is the
 *                   lower-cased ARM id / account origin, NEVER the item id.
 *     3. fold     : binding id = hash(tenantKey|dedupeKey), so two items on one
 *                   source address the SAME document; the item joins `loomItemIds`
 *                   and its (workspace, scope) joins `scanScopes`.
 *     4. converge : if the folded doc equals the stored one (ignoring version, etag,
 *                   observed) -> NO WRITE, etag unchanged (idempotency). Else
 *                   replace with IfMatch(etag). 412/409 = another enroller won the
 *                   lease: re-read, re-fold, retry (bounded, MAX_LEASE_RETRIES), then
 *                   fail CLOSED with `lease-conflict`. The etag IS the per-binding lease.
 *
 *   reconcile(binding, port) reads Purview through an injected READ port and returns
 *   the phase + planned actions; it writes only `observed`/`drift`/`error`:
 *
 *     pending   : desired.register, source not observed        -> plan register-source
 *     in-sync   : source observed, every scope has a scan      -> no actions
 *     drifted   : source or scan missing / renamed             -> plan the repair
 *     unknown   : Purview unreachable                          -> NO actions, error.class
 *                 `network` (fail-closed, never `ok`; deploy-integrity R7)
 *     retired   : desired.register=false (no items left)       -> no actions
 *
 *   Scans, source writes and triggers are W4/W5a: this wave only PLANS them.
 */

export type GovernanceCloud = 'commercial' | 'gcc' | 'gcc-high' | 'il5' | 'dod';

export type BindingBackingKind =
  | 'adls' | 'synapse-sql' | 'azure-sql' | 'adx' | 'databricks-uc' | 'eventhubs' | 'none';

export type BindingDrift =
  | 'none' | 'missing-source' | 'missing-scan' | 'renamed' | 'rbac' | 'paused' | 'scope' | 'ruleset';

export type BindingErrorClass =
  | 'transient' | 'permission' | 'network' | 'quota' | 'config' | 'defect' | 'paused';

export interface ScanScope {
  workspaceId: string;
  /** container/path/database/schema the workspace owns on this source ('' = whole source). */
  scope: string;
  itemIds: string[];
}

export interface BindingScan {
  scanName: string;
  scopes: string[];
  rulesetName?: string;
  schedule?: string;
  authMethod?: string;
  lastRun?: {
    id: string; status: string; startedAt?: string; endedAt?: string;
    discoveredAssets?: number; classifiedAssets?: number;
  };
  state: 'planned' | 'created' | 'running' | 'scanned' | 'failed';
}

export interface GovernanceBinding {
  id: string;
  /** Partition key: the Entra tid of the tenant (DESIGN s5.13). */
  tenantKey: string;
  cloud: GovernanceCloud;
  loomItemIds: string[];
  /** Per-member treatment (S scan / A artifact / E entity). `desired.register|scan` = any member is S. */
  itemTreatments: Record<string, 'S' | 'A' | 'E'>;
  workspaceIds: string[];
  domainId?: string;
  /** The dedupe key (ARM id, or normalised account origin for URL-addressed stores). */
  backingResourceId: string;
  backingKind: BindingBackingKind;
  scanScopes: ScanScope[];
  purviewSourceName: string;
  purviewCollection: string;
  purviewSourceAdopted: boolean;
  scans: BindingScan[];
  /** sanitisation record: Loom name -> Purview name (auto-bind item 2). */
  nameMap: Record<string, string>;
  desired: { register: boolean; scan: boolean; schedule: boolean; classify: boolean; label: boolean; lineage: boolean };
  observed: { sourceExists: boolean | null; scanExists: boolean | null; permissionsOk: boolean | null; computePaused: boolean | null; lastReconciled?: string };
  drift: BindingDrift;
  error?: { class: BindingErrorClass; detail: string; remediation: string; since: string };
  version: number;
  /**
   * ISO time the binding first had no member items (D8: the source is deregistered only after the
   * retention window). Cleared when an item re-enrolls. Written by the W5a sweep only.
   */
  retiredAt?: string;
  /** Cosmos _etag, present on stored docs. Excluded from the equality check. */
  etag?: string;
}

/**
 * The tenant partition key. MUST be the Entra `tid` of the authenticated SESSION, never a value
 * taken from a request body, query or header. The brand makes a raw `string` a compile error
 * at `EnrollItem.tenantKey`; only `sessionTenantKey()` mints one, and its call site is the
 * place a reviewer checks. NOTE: a binding doc lists item ids across EVERY workspace of the
 * tenant, so a binding must never be returned to a workspace-scoped caller (admin/service use).
 */
export type SessionTenantKey = string & { readonly __brand: 'SessionTenantKey' };
export const sessionTenantKey = (tid: string): SessionTenantKey => tid as SessionTenantKey;

/** What `enroll` needs to know about a Loom item (all of it already on the item doc). */
export interface EnrollItem {
  id: string;
  type: string;
  name: string;
  workspaceId: string;
  workspaceName?: string;
  domainId?: string;
  domainName?: string;
  tenantKey: SessionTenantKey;
  cloud: GovernanceCloud;
  /** state-relative key path -> value, as `resolveBacking` consumes it. */
  values: Readonly<Record<string, unknown>>;
}

export type EnrollOp = 'create' | 'update' | 'delete';

/** READ-ONLY Purview port. W4 adds the writers; W2 never calls out. */
export type PurviewObserved =
  | { reachable: true; sourceExists: boolean; scanNames: readonly string[] }
  | { reachable: false; reason: string };

export interface PurviewReadPort {
  observeSource(sourceName: string): Promise<PurviewObserved>;
}

export type PlannedAction =
  | { kind: 'register-source'; sourceName: string; collection: string }
  | { kind: 'create-scan'; sourceName: string; scanName: string; scopes: string[] };
