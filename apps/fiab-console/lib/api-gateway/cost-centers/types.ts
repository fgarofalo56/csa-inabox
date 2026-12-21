/**
 * Cost centers (W4-1, ADR-006). Types live here, not in lib/api-gateway/types.ts
 * (W2a owns that file in this program). Documents sit in `apiplane-desired`,
 * partitioned by the Entra tenant id.
 */
import type { ApiplaneAuditRecord, ApiplaneDoc, ApiplaneRepo } from '../types';

export const GENERAL_CODE = 'general';
export const GENERAL_ID = 'cc-general';
export const SETTINGS_ID = 'cc-settings';
/** Workspace-bound centers use a deterministic id, so one workspace can never own two (backfill dedupe). */
export const workspaceCostCenterId = (workspaceId: string): string => `cc-ws-${workspaceId}`;

export interface CcPrincipal {
  id: string;
  type: 'user' | 'group';
  displayName?: string;
}

export interface PooledQuota {
  id: string;
  kind: 'monthlyTokens' | 'monthlyCalls';
  limit: number;
  /** Per-publication pool; absent = every publication. */
  publicationId?: string;
}

export interface PerPersonDefaults {
  tokensPerMinute?: number;
  monthlyTokens?: number;
  callsPerMinute?: number;
}

export interface RecheckEntry {
  principalId: string;
  since: string;
  reason: string;
}

export interface CostCenterDoc extends ApiplaneDoc {
  docType: 'costCenter';
  code: string;
  name: string;
  builtIn?: boolean;
  owners: CcPrincipal[];
  members: CcPrincipal[];
  keysAllowed: boolean;
  limits: { perPersonDefaults: PerPersonDefaults; pooled: PooledQuota[] };
  workspaceId?: string;
  domainId?: string;
  /** Members removed whose dependent grants could not all be revoked yet ("Recheck pending"). */
  recheckPending: RecheckEntry[];
  createdAt: string;
  createdBy: string;
  updatedAt: string;
}

export interface CostCenterSettingsDoc extends ApiplaneDoc {
  docType: 'costCenterSettings';
  /** The tenant default center: everyone may charge it. */
  defaultCostCenterId: string;
}

export type CcDoc = CostCenterDoc | CostCenterSettingsDoc;
export type CostCenterStore = ApiplaneRepo<CcDoc>;

/** Grants (apigw-W03a) plug in through this port; until they ship nothing depends on a center. */
export interface GrantsPort {
  /** Grants that charge this center (deletion blocker). */
  countForCostCenter(tenantId: string, costCenterId: string): Promise<number>;
  /** Revoke grants that relied on this principal's membership. `locked` = could not be revoked yet. */
  revokeForMember(tenantId: string, costCenterId: string, principalId: string, reason: string): Promise<{ revoked: number; locked: number }>;
}

export interface CostCenterDeps {
  store: CostCenterStore;
  grants?: GrantsPort;
  /** True when the workspace still exists (blocks deleting its center). Absent = unknown, not blocking. */
  workspaceExists?: (workspaceId: string) => Promise<boolean>;
  writeAudit: (rec: ApiplaneAuditRecord) => Promise<void>;
  now?: () => Date;
}

export interface CcActor {
  who: string;
  oid: string;
  capability: 'apiplane-admin' | 'tenant-admin';
}

export type CcResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; code: string; reasons?: string[] };
