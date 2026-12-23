/**
 * Workspace licensing model — one-for-one with the Fabric "License mode" the
 * workspace settings General → License panel exposes (Trial / Pro / Premium /
 * Embedded / Premium-Per-User), plus Loom's Azure-native default `Org` which
 * means "organizational Azure-native capacity, no Power BI / Fabric license
 * required". Persisted on the workspace doc; the Azure-native path NEVER
 * enforces a Power BI / Fabric license (see no-fabric-dependency.md) — the
 * value drives the settings UI + capacity-bind affordance only.
 */
export type WorkspaceLicenseMode =
  | 'Org' | 'Trial' | 'Pro' | 'Premium' | 'PremiumPerUser' | 'Embedded' | 'Delegated';

/**
 * Workspace image metadata — the small pointer kept on the workspace doc so the
 * header, cards, and switcher know a custom image exists (and can cache-bust on
 * change) WITHOUT bloating the workspace doc or the list query with the image
 * bytes. The bytes themselves live in a sidecar Cosmos doc in the tenant-settings
 * container (lib/azure/workspace-image-store) and are served by
 * GET /api/workspaces/[id]/image. This is the Power BI "workspace image" concept
 * — Azure-native (Cosmos), no new infra, no Fabric dependency.
 */
export interface WorkspaceImageMeta {
  /** MIME type of the stored image (png/jpeg/gif/webp). */
  contentType: string;
  /** Raw byte size of the stored image (<= 1 MiB). */
  size: number;
  updatedAt: string;
  /** UPN / oid of whoever last set the image. */
  updatedBy: string;
}

/**
 * Per-grant outcome of the I1 ensureWorkspaceGrants ARM role-assignment PUTs
 * (idempotent guid()-named assignments; 'exists' = re-run found it already
 * granted — the idempotent no-op, not an error).
 */
export interface WorkspaceGrantStatus {
  /** Backend the grant targets (the I2 matrix: 'adls-lake' | 'cosmos-data' |
   * 'synapse-sql' | 'adx-database' | 'eventhubs-receiver' | 'eventhubs-sender'
   * | 'key-vault' | 'monitor'). */
  backend: string;
  /** Grant mechanism (I2): ARM RBAC vs the data-plane grant families that do
   * NOT count against the 4,000-role-assignment subscription cap. */
  kind?: 'arm-rbac' | 'cosmos-data-rbac' | 'sql-data-plane' | 'kusto-data-plane';
  /** Built-in role definition GUID (ARM / Cosmos data-plane) or the symbolic
   * data-plane role set (e.g. 'db_datareader+db_datawriter', 'database-user'). */
  roleDefinitionId: string;
  /** Scope the grant was applied at (ARM id, or a symbolic data-plane scope
   * like 'synapse-dedicated:<ws>/<pool>' / 'kusto:<cluster>/<db>'). */
  scope: string;
  /** 'skipped' (I2) = backend not configured / not applicable in this
   * deployment — an honest no-op, recorded with the reason in `detail`. */
  status: 'granted' | 'exists' | 'failed' | 'skipped';
  /** Human note for granted/skipped rows (what was granted / why skipped). */
  detail?: string;
  error?: string;
}

export interface Workspace {
  id: string;
  /**
   * Cosmos partition key. For historical reasons this holds the OWNER's Entra
   * `oid` (the workspace container is partitioned by `/tenantId`), NOT the Entra
   * tenant id. Do not "fix" this in place — existing docs are keyed by it and
   * the partition key is immutable. Multi-user sharing is layered on via the
   * `workspace-roles` ACL + the `tid`/`ownerOid` fields below (rel-T11).
   */
  tenantId: string;
  /**
   * Entra tenant id (`tid` claim) this workspace belongs to. Recorded on create
   * going forward (rel-T11) so the access resolver can enforce the tenant
   * boundary on the shared read path. Absent on docs created before rel-T11
   * (see scripts/csa-loom/backfill-workspace-tid.mjs).
   */
  tid?: string;
  /**
   * Owning user's Entra `oid`, recorded explicitly on create going forward
   * (rel-T11). Equals `tenantId` today but is a distinct, honest field so a
   * future migration can move the partition key to `tid` without losing the
   * owner identity.
   */
  ownerOid?: string;
  name: string;
  description?: string;
  /** Lifecycle state. Absent on older docs (treated as 'Active' by readers). */
  state?: 'Active' | 'Provisioning' | 'Suspended' | 'Deleted';
  /** Selected Fabric/Power BI capacity id (or SKU label for legacy free-text). */
  capacity?: string;
  /** Selected Loom-managed business domain id. */
  domain?: string;
  /** Licensing model (workspace settings → License tab). Defaults to 'Org'. */
  licenseMode?: WorkspaceLicenseMode;
  /**
   * Workspace contacts — UPNs / group display names assigned in the create
   * wizard's "Contact list" step (workspace admins / members beyond the
   * creator). Mirrors the Fabric "Contact list" workspace setting.
   */
  contacts?: string[];
  /**
   * Linked Microsoft 365 unified-group object id (workspace settings →
   * "Teams and SharePoint" / M365 tab). Set when the workspace is linked to
   * (or creates) an M365 group; the group's SharePoint document library is
   * the workspace's OneLake-adjacent file collaboration surface in Fabric.
   * Optional — the Azure-native workspace works without it.
   */
  m365GroupId?: string;
  /** SharePoint site URL of the linked M365 group (from Graph site root webUrl). */
  m365SiteUrl?: string;
  /** Display name of the linked M365 group (cached for the settings UI). */
  m365GroupName?: string;
  /** Dedicated backing Azure resource group provisioned for this workspace, when requested. */
  backingRgName?: string;
  /** Outcome of the optional post-create backing-RG ARM provision. */
  backingRgProvision?: {
    status: 'provisioned' | 'failed';
    rgName?: string;
    /** True only when Loom itself created the RG (GET 404 then PUT). Cascade delete requires it. */
    createdByLoom?: boolean;
    /** True when a pre-existing RG was bound without being tagged or owned. */
    adopted?: boolean;
    creationEvidence?: string;
    error?: string;
    at?: string;
  };
  /** Bound Power BI / Fabric group id (created lazily on first PBI-backed artifact). */
  fabricGroupId?: string;
  /**
   * Explicit operator mapping of this Loom workspace to an EXISTING Power BI /
   * Fabric workspace (workspace settings → Power BI tab). Distinct from the
   * lazily-created `fabricGroupId`: this is a deliberate binding an admin sets so
   * PBI integrations (report publish, embed, semantic-model refresh) target the
   * right PBI workspace under user-passthrough (OBO) auth. Optional — the
   * Azure-native workspace works with no PBI mapping (see no-fabric-dependency).
   */
  pbiWorkspaceMapping?: {
    /** Power BI workspace (group) GUID. */
    pbiWorkspaceId: string;
    /** Display name cached for the settings UI. */
    pbiWorkspaceName?: string;
    /** UPN/oid of the admin who set the mapping. */
    mappedBy: string;
    /** ISO timestamp the mapping was set. */
    mappedAt: string;
    /** Set by the server when a tenant admin saved it: the Console's own identity may use it. */
    consoleAccess?: boolean;
  };
  /**
   * ARM resource id of the storage account explicitly bound to this workspace
   * for OneLake lifecycle management (and shortcut resolution). When absent, the
   * global DLZ account (LOOM_SUBSCRIPTION_ID + LOOM_DLZ_RG + LOOM_*_URL) is used.
   * Shape: /subscriptions/{sub}/resourceGroups/{rg}/providers/
   *   Microsoft.Storage/storageAccounts/{name}
   */
  storageAccountId?: string;
  /** F16 — ARM resource id of the ADLS Gen2 account bound for dataflow staging. */
  adlsConnectionId?: string;
  /** F16 — Log Analytics workspace GUID (customerId) bound for query-log export. */
  lawConnectionId?: string;
  /** Outcome of the post-create Capacity assignment side-effect — captured so the
   * UI can show whether it succeeded, is pending, or failed with a reason. */
  capacityAssignment?: {
    status: 'pending' | 'assigned' | 'queued' | 'failed';
    capacityId?: string;
    queuedReason?: string;   // e.g. "no bound Fabric group yet — assignment queued for first PBI artifact"
    error?: string;
    at?: string;
  };
  /** Outcome of the post-create Purview registration + marketplace publish. */
  domainRegistration?: {
    status: 'pending' | 'registered' | 'failed';
    purviewAssetGuid?: string;
    marketplaceListingId?: string;
    error?: string;
    at?: string;
  };
  /**
   * Custom workspace image (Power BI-style). Small metadata pointer only; the
   * bytes live in a sidecar doc served by GET /api/workspaces/[id]/image. Absent
   * = render the default initial/Building glyph. Set/cleared via
   * POST/DELETE /api/workspaces/[id]/image.
   */
  image?: WorkspaceImageMeta;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** ISO timestamp of the most recent open. Optional — older docs may lack it. */
  lastAccessedAt?: string;
  /** Aggregated item count. Only present on GET /api/workspaces?count=true. */
  itemCount?: number;
  /**
   * Customer-managed keys (F14) binding state for the workspace's backing ADLS
   * Gen2 storage account (and, optionally, its Cosmos account). Set when a
   * customer key is bound via /api/admin/workspaces/{id}/cmk. The live ARM
   * state is always re-read on GET; this is a cached convenience copy.
   */
  /**
   * I1 — outcome of the per-workspace managed-identity provisioning side-effect
   * (uami-ws-<id> + scoped grants), recorded on create alongside the sibling
   * lifecycle blocks above. ADDITIVE + optional: pre-I1 docs simply lack the
   * field (no MIG1 migrator needed — readers treat absence as "never
   * attempted"). 'skipped' = mode off / config gate (the day-one default);
   * 'queued' is reserved for the bulk-topology path.
   */
  workspaceIdentity?: {
    status: 'provisioned' | 'queued' | 'failed' | 'skipped';
    uamiName?: string;
    uamiClientId?: string;
    principalId?: string;
    grants?: WorkspaceGrantStatus[];
    mode?: 'shadow' | 'enforce';
    /**
     * I6 — per-workspace enforcement flag. When true (and the global
     * `LOOM_WORKSPACE_IDENTITY_MODE` is not 'off'), the credential factory
     * (workspace-credential-factory) mints this workspace's own `uami-ws-<id>`
     * for its data-plane calls (fail-safing to the shared Console UAMI when the
     * UAMI/grant is missing or ARM is unreachable — the I7 rollback guarantee).
     * This is DATA on the workspace doc, NOT an env var: it is flipped only by a
     * tenant admin through the Identity settings panel / the enforce route, which
     * REFUSES to enable until the I7 grant-check preflight is ready, the 14-day
     * shadow divergence is zero, AND the I9 AppSec review is signed off. Absent /
     * false = shadow-or-observe only (the shared UAMI, unchanged). */
    enforce?: boolean;
    /** ISO timestamp the enforce flag was last toggled (enable OR disable). */
    enforceAt?: string;
    /** UPN / oid of the tenant admin who last toggled the enforce flag. */
    enforceBy?: string;
    at?: string;
    error?: string;
  };
  cmkBinding?: {
    status: 'bound' | 'unbound' | 'pending' | 'error';
    vaultUri?: string;
    keyName?: string;
    /** '' = auto-rotate to latest; a hex string = pinned version. */
    keyVersion?: string;
    /** ARM resource id of the UAMI used as the storage encryption identity. */
    uamiResourceId?: string;
    /** True when the Cosmos account was also bound to the customer key. */
    cosmosBound?: boolean;
    boundAt?: string;
    error?: string;
  };
}

export interface WorkspaceItem {
  id: string;
  workspaceId: string;
  itemType: string;
  displayName: string;
  description?: string;
  /** Optional folder this item lives in (null/undefined = workspace root). */
  folderId?: string | null;
  state?: Record<string, unknown>;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFolder {
  id: string;
  workspaceId: string;
  name: string;
  /** Optional parent folder id (null/undefined = root folder). */
  parent?: string | null;
  createdBy: string;
  createdAt: string;
}
