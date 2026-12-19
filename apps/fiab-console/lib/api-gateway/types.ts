/**
 * API Gateway Plane — shared types (W1-1).
 *
 * Container names and partition key are the single source for the plane; the
 * accessors in lib/azure/cosmos-client.ts and the rows in
 * landing-zone/cosmos.bicep must agree with APIPLANE_CONTAINERS (a test pins it).
 */

export const APIPLANE_PARTITION_KEY = '/tenantId' as const;

export const APIPLANE_CONTAINERS = [
  'apiplane-desired',
  'apiplane-observed',
  'apiplane-plans',
  'apiplane-usage',
  'apiplane-notify',
] as const;

export type ApiplaneContainerName = (typeof APIPLANE_CONTAINERS)[number];

/** Every plane document is partitioned by tenant. */
export interface ApiplaneDoc {
  id: string;
  tenantId: string;
  /** Discriminator within a container (e.g. 'gateway', 'observedApi'). */
  docType: string;
  /** Optional per-document TTL seconds (containers run defaultTtl -1). */
  ttl?: number;
}

/** Administrator-authored areas that appear in audit kinds. */
export type ApiplaneAuditArea =
  | 'gateway'
  | 'environment'
  | 'publication'
  | 'entitlement'
  | 'costcenter'
  | 'budget'
  | 'settings';

export interface ApiplaneAuditRecord {
  id: string;
  /** audit-log container is partitioned by /itemId. */
  itemId: string;
  tenantId: string;
  who: string;
  actorOid: string;
  at: string;
  kind: string;
  action: string;
  target: string;
  /** The capability that authorised the call (Q9): 'apiplane-admin' or 'tenant-admin'. */
  capability: string;
  detail: { prior: unknown; next: unknown };
}

/** Minimal repository port the in-memory test double implements. */
export interface ApiplaneRepo<T extends ApiplaneDoc = ApiplaneDoc> {
  upsert(doc: T): Promise<T>;
  get(tenantId: string, id: string): Promise<T | undefined>;
  list(tenantId: string, docType?: string): Promise<T[]>;
  remove(tenantId: string, id: string): Promise<boolean>;
  /**
   * Insert only if absent (Cosmos `create`, 409 -> false). Optional: a repo without it gets the lease
   * module's read-after-write fallback, which narrows but cannot close the race window.
   */
  create?(doc: T): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Plan / apply / rollback engine documents (W2-1, ADR-002). The `apiplane-plans`
// container holds these; later PRPs keep their entity types in their own module
// directories and register steps through plan/registry.ts instead of editing here.
// ---------------------------------------------------------------------------

/** Resource kinds a plan step can address. Rank (dependency order) lives in the step registry, not here. */
export type PlanResourceType = string;

export type PlanKind = 'publish' | 'unpublish' | 'deployment';
export type PlanAction = 'create' | 'update' | 'delete' | 'noop';
export type FacetValue = string | number | boolean | null | string[] | number[];

/**
 * What a contributor wants to exist (or not exist) on the gateway. `payload` is STRUCTURED desired state
 * (never policy XML, ADR-003); handlers render at write time. `facets` are the semantic, redacted
 * description that is hashed into the plan digest; they must contain every field that should make a
 * reviewer re-review (limits, hosts, content digest) and nothing cosmetic (display names).
 */
export interface DesiredResource {
  resourceType: PlanResourceType;
  name: string;
  /** 'absent' = delete if this plane owns it. Default 'present'. */
  mode?: 'present' | 'absent';
  displayName?: string;
  facets: Record<string, FacetValue>;
  payload: Record<string, unknown>;
  /** Plain-language warnings shown at review (unclassified pairing, limits unavailable on this tier, ...). */
  warnings?: string[];
}

export interface PlanStep {
  id: string;
  resourceType: PlanResourceType;
  name: string;
  action: PlanAction;
  /** true = the resource already existed at plan time and this plane does not own it (or it is unchanged). */
  found: boolean;
  facets: Record<string, FacetValue>;
  displayName?: string;
  /** Structured desired fields the handler writes. Not part of the digest; facets are. */
  payload: Record<string, unknown>;
  warnings?: string[];
}

export interface PlanDoc extends ApiplaneDoc {
  docType: 'publishPlan' | 'unpublishPlan' | 'deploymentPlan';
  kind: PlanKind;
  gatewayId: string;
  /** Owner of the ownership list (a publication id, a deployment id). */
  ownerKey: string;
  steps: PlanStep[];
  /** The input the steps were derived from, kept so apply can re-plan against a fresh read of the gateway. */
  desired: DesiredResource[];
  /** Resource ids ("<type>:<name>") this owner's earlier applies created; only these may be deleted. */
  priorOwnership: string[];
  environmentFingerprint: string;
  appliedVersion: number;
  digest: string;
  warnings: string[];
  status: 'planned' | 'applied' | 'failed';
  createdAt: string;
  createdBy: string;
}

export type StepOutcome = 'created' | 'found' | 'updated' | 'deleted' | 'skipped' | 'failed';

export interface StepResult {
  stepId: string;
  /** "<resourceType>:<name>" */
  resourceId: string;
  resourceType: PlanResourceType;
  name: string;
  outcome: StepOutcome;
  /** Run that produced the outcome; rollback deletes only `created` results with this run id. */
  runId: string;
  /** Bounded, secret-free message (ApimError status + trimmed message). */
  error?: string;
}

export interface RollbackReport {
  deleted: string[];
  failed: Array<{ resourceId: string; error: string }>;
  /** Created by this run and still present; the operator must remove these (nothing reconciles orphans). */
  remaining: string[];
}

export interface RunDoc extends ApiplaneDoc {
  docType: 'publishRun' | 'deploymentRun';
  planId: string;
  gatewayId: string;
  ownerKey: string;
  state: 'running' | 'succeeded' | 'failed' | 'rolledBack' | 'rollbackPartial';
  results: StepResult[];
  /** Ownership after this run: prior ids + created, minus deleted. Merged, never replaced. */
  ownership: string[];
  startedAt: string;
  finishedAt?: string;
  startedBy: string;
  error?: string;
  rollback?: RollbackReport;
  recovered?: { by: string; at: string };
}

/** Per-gateway write lock (one run at a time). A lock whose lease expired while `running` is an interrupted run. */
export interface WriteLockDoc extends ApiplaneDoc {
  docType: 'writeLock';
  gatewayId: string;
  runId: string;
  holder: string;
  acquiredAt: string;
  expiresAt: string;
}
