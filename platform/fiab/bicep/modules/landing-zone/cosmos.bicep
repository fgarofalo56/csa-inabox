// CSA Loom DLZ — Cosmos DB for application state
// Used by:
//   - Mirroring Engine: per-mirror configuration
//   - Activator Engine: per-rule state + suppression windows (Redis is
//                       primary; Cosmos is durable backup)
//   - Direct-Lake Shim: per-table refresh policy
//   - Loom Data Agents: per-agent configuration
//
// Single account per DLZ; separate databases per workload.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Domain name')
param domainName string

@description('Private endpoint subnet ID')
param privateEndpointSubnetId string

@description('Private DNS zone ID for cosmos. Empty (dlz-attach with no hub DNS coordinates) skips the private DNS zone group.')
param privateDnsZoneCosmosId string = ''

@description('Log Analytics workspace ID for diagnostic settings. Empty (dlz-attach with no hub LAW coordinate) skips the diagnostic setting.')
param workspaceId string = ''

@description('Loom Console UAMI principal ID — granted "DocumentDB Account Contributor" on this account so the Cosmos DB control-plane navigator (databases/containers/stored-procs) can CRUD via ARM AND the Connect panel can call listKeys / listConnectionStrings / regenerateKey. The account sets disableLocalAuth=true, so AAD RBAC is the only data-plane path. "Cosmos DB Operator" is NOT sufficient (it blocks key access). Empty skips the grant.')
param consolePrincipalId string = ''

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('Compliance tags')
param complianceTags object

@description('Allowed consistency')
@allowed(['Strong', 'BoundedStaleness', 'Session', 'ConsistentPrefix', 'Eventual'])
param defaultConsistency string = 'Session'

// ── CMK1 — customer-managed-key at-rest encryption (opt-in; IL5 mandate) ──
// Mirrors landing-zone/storage.bicep (requireCmk/cmkKeyUri/cmkIdentityId).
// Learn-grounded (verified 2026-07-24, cosmos-db/how-to-setup-customer-managed-keys):
//   - keyVaultKeyUri MUST be VERSIONLESS at account create ("The key itself must
//     be passed with no versions and no trailing backslashes") — rotation then
//     auto-tracks the latest enabled key version, so there is deliberately NO
//     cmkKeyVersion param here (unlike storage.bicep, whose ARM schema has a
//     separate keyversion field).
//   - This account runs Continuous (PITR) backup, and "to use continuous
//     backups on an account where customer-managed keys are enabled, you must
//     use a system-assigned or user-assigned managed identity" — the first-party
//     identity is NOT supported, and "currently, only user-assigned managed
//     identity is supported for CREATING continuous backup accounts" with CMK.
//     Hence defaultIdentity = the UAMI below.
//   - Enabling CMK on an EXISTING account is a supported hot update
//     (how-to-setup-customer-managed-keys-existing-accounts): for a
//     continuous-backup account, first add the UAMI + set it as defaultIdentity
//     (az cosmosdb update --default-identity UserAssignedIdentity=<id>), THEN
//     set the key (az cosmosdb update --key-uri <versionless-uri>). Flipping
//     requireCmk=true on an already-provisioned estate follows that same
//     two-step ARM path; document-id ≤990 bytes is a migration prerequisite.
@description('Require CMK at-rest on this Cosmos account (CMK1). Default OFF = service-managed keys, unchanged. Requires cmkKeyUri + cmkIdentityId.')
param requireCmk bool = false

@description('VERSIONLESS Key Vault key URI (https://<vault>.vault.azure.<suffix>/keys/<key> — no key version, no trailing slash). Required when requireCmk.')
param cmkKeyUri string = ''

@description('RESOURCE ID of the user-assigned managed identity holding "Key Vault Crypto Service Encryption User" on the key vault. Required when requireCmk (continuous-backup accounts must use a managed identity as defaultIdentity for CMK).')
param cmkIdentityId string = ''

// NOTE: a former `zoneRedundant` param was removed — this account runs in
// Serverless capacity mode, which mandates a single (non-zone-redundant) write
// region, so the option no longer applies. No caller passed it.

// dlz-attach may pass an EMPTY domainName — a bare interpolation would emit
// 'cosmos-loom--<hash>' and Cosmos rejects consecutive hyphens in account
// names ("The character '-' at index N is not allowed"). Collapse the segment.
var domainSegment = empty(domainName) ? '' : '${domainName}-'
var accountName = take('cosmos-loom-${domainSegment}${uniqueString(resourceGroup().id)}', 44)

resource account 'Microsoft.DocumentDB/databaseAccounts@2024-12-01-preview' = {
  name: accountName
  location: location
  tags: complianceTags
  kind: 'GlobalDocumentDB'
  // CMK1 — the UAMI must be assigned at create so it can serve as
  // defaultIdentity for Key Vault access (system-assigned stays on for the
  // non-CMK consumers of this account's identity).
  identity: requireCmk ? {
    type: 'SystemAssigned,UserAssigned'
    userAssignedIdentities: {
      '${cmkIdentityId}': {}
    }
  } : { type: 'SystemAssigned' }
  properties: {
    databaseAccountOfferType: 'Standard'
    // SERVERLESS — this account hosts the Console's `loom` database, whose
    // container count exceeds 25 (9 ARM-provisioned admin containers below +
    // the BFF's lazily-created tenant-settings / connections / copilot-* /
    // saved-queries / … via cosmos-client.ts ensure()). A shared-throughput
    // (provisioned/autoscale) database caps at 25 containers, which produced
    // live "collection count exceeded 25" 500s on workspaces/domains (PRP gap
    // #5). Serverless removes the cap and the per-DB/per-container throughput
    // requirement; consumption-billed and well-suited to these metadata/state
    // stores. Set via the top-level capacityMode property (NOT the legacy
    // 'EnableServerless' capability — never set both). Serverless requires a
    // single write region, no zone redundancy, no automatic failover.
    capacityMode: 'Serverless'
    consistencyPolicy: { defaultConsistencyLevel: defaultConsistency }
    locations: [
      { locationName: location, failoverPriority: 0, isZoneRedundant: false }
    ]
    enableAutomaticFailover: false
    publicNetworkAccess: 'Disabled'
    disableLocalAuth: true
    networkAclBypass: 'AzureServices'
    capabilities: []
    backupPolicy: {
      type: 'Continuous'
      continuousModeProperties: { tier: 'Continuous7Days' }
    }
    minimalTlsVersion: 'Tls12'
    // CMK1 — CMK-at-rest (null = service-managed keys, the default). The key
    // URI is VERSIONLESS (auto-rotate); defaultIdentity is the UAMI because
    // continuous-backup accounts do not support the first-party identity for
    // CMK (see the param-block Learn notes).
    keyVaultKeyUri: requireCmk ? cmkKeyUri : null
    defaultIdentity: requireCmk ? 'UserAssignedIdentity=${cmkIdentityId}' : null
  }
}

// Databases per workload
var databases = [
  { name: 'mirroring-config', containers: [
      { name: 'mirrors', partitionKey: '/workspaceId' }
      { name: 'mirror-status', partitionKey: '/mirrorId' }
    ] }
  { name: 'activator-state', containers: [
      { name: 'rules', partitionKey: '/workspaceId' }
      { name: 'object-state', partitionKey: '/objectId' }
      { name: 'action-history', partitionKey: '/ruleId' }
    ] }
  { name: 'direct-lake-config', containers: [
      { name: 'refresh-policies', partitionKey: '/semanticModelId' }
      { name: 'refresh-history', partitionKey: '/semanticModelId' }
    ] }
  { name: 'data-agents-config', containers: [
      { name: 'agents', partitionKey: '/workspaceId' }
      { name: 'verified-answers', partitionKey: '/agentId' }
      { name: 'example-queries', partitionKey: '/agentId' }
    ] }
  { name: 'workspace-registry', containers: [
      { name: 'workspaces', partitionKey: '/id' }
      { name: 'items', partitionKey: '/workspaceId' }
    ] }
]

// NOTE: The Loom Console creates additional containers lazily at runtime via
// apps/fiab-console/lib/azure/cosmos-client.ts `ensure()` (createIfNotExists),
// in the `loom` database (id = LOOM_COSMOS_DATABASE || 'loom'). The foundation
// admin containers (loom-workspaces, workspace-folders, task-flows, embed-codes,
// org-visuals, azure-connections) are ALSO ARM-provisioned below so a fresh
// environment has them before the Console starts; the createIfNotExists calls
// remain the idempotent fallback for hotfix deploys that skip bicep. The rest
// only require the Console UAMI to hold the Cosmos DB Built-in Data Contributor
// role at account scope (data-plane, not ARM RBAC — bootstrapped by
// scripts/csa-loom/grant-navigator-rbac.sh). Other lazily-created containers
// (PK /tenantId unless noted):
//   tenant-settings, feature-permissions, marketplace-listings, mcp-servers,
//   thread-edges, connections, maintenance-jobs,
//   agent-registry    ← WS-9 Sovereign Agent Mesh registered agents (PK /tenantId).
//     Loom-native governed multi-agent mesh — per-agent tool scope + egress profile.
//   attribute-groups  ← F17 (custom attributes / attribute groups schema store)
//   saved-queries     ← SQL-database "My Queries" / "Shared Queries" (PK /itemId)
//   folders           ← F10 nested folder hierarchy (PK /workspaceId)
//   task-flows        ← F11 task-flow visual step sequences (PK /workspaceId).
//     Loom-native (Fabric workspace "task flow" parity, no Fabric dependency).
//   task-flow-runs    ← F11 task-flow EXECUTION run history (PK /workspaceId).
//     Loom-native — Fabric task flows can't execute, so this exceeds Fabric.
//   lakehouse-shortcuts (PK /lakehouseId)  ← OneLake-parity internal shortcuts
//     registry (Azure-native, no Fabric). Internal shortcuts need no extra
//     RBAC beyond the UAMI's existing Storage Blob Data Reader on the
//     medallion ADLS account; external (s3/gcs/dataverse/delta_sharing) targets
//     resolve a Key Vault credentialRef via the flat /api/lakehouse/shortcuts.
//
// NOTE (F6 — admin Workspaces list & govern): GET /api/admin/workspaces does a
//   CROSS-PARTITION scan of the lazily-created `loom/workspaces` container
//   (SELECT * FROM c — NO partitionKey filter). This is required because each
//   workspace's tenantId = the CREATOR's OID (not a shared tenant GUID), so a
//   single-partition query would only ever return the admin's own workspaces.
//   The same Cosmos DB Built-in Data Contributor role at account scope (above)
//   authorises the fan-out; no extra RBAC grant is needed for the admin route.
//   copilot-sessions (PK /sessionId, defaultTtl=2419200 — 28-day TTL set by
//     cosmos-client.ts ensure() on create AND via a one-time container
//     replace() upgrade for pre-existing containers; chat sessions expire
//     automatically so "Clear chat" + the 28-day retention need no purge job)
//   copilot-feedback (PK /sessionId, NO TTL)  ← permanent audit log of the
//     per-message thumbs up/down written by PATCH /api/copilot/sessions/[id]
//     (Feedback + clear-chat + history feature). No extra RBAC beyond the
//     UAMI's existing Cosmos DB Built-in Data Contributor at account scope.


// Databases — one per workload
resource dbs 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-12-01-preview' = [for db in databases: {
  parent: account
  name: db.name
  properties: {
    resource: { id: db.name }
    // NO throughput options — the account is Serverless (capacityMode above),
    // which forbids provisioned/autoscale throughput on its databases/containers.
  }
}]

// Loom Console BFF database + foundation admin containers — provisioned at ARM
// deploy time so a fresh environment has the `loom` database and its core admin
// containers before the Console starts. cosmos-client.ts `ensure()` calls
// createIfNotExists for these (idempotent) on every cold start, so hotfix
// deploys that skip bicep still converge. Partition keys MUST match
// cosmos-client.ts exactly.
var loomDatabase = 'loom'

var loomContainers = [
  { name: 'loom-workspaces',   partitionKey: '/tenantId' }
  { name: 'workspace-folders', partitionKey: '/workspaceId' }
  { name: 'task-flows',        partitionKey: '/workspaceId' }
  { name: 'task-flow-runs',    partitionKey: '/workspaceId' }
  // WS-10.3 Time-Machine — time-branch (shadow-workspace) pins. One row per
  // named as-of snapshot over a workspace, PK /workspaceId → single-partition
  // list. createIfNotExists in cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'time-branches',     partitionKey: '/workspaceId' }
  { name: 'embed-codes',       partitionKey: '/tenantId' }
  { name: 'org-visuals',       partitionKey: '/tenantId' }
  { name: 'azure-connections', partitionKey: '/tenantId' }
  { name: 'env-config',        partitionKey: '/tenantId' }
  // Async app-install job tracking (task-019). PK /tenantId matches
  // cosmos-client.ts so every install-dialog poll is a single-partition
  // point-read. createIfNotExists in ensure() remains the hotfix fallback.
  { name: 'app-install-jobs',  partitionKey: '/tenantId' }
  // E2 (loom-next-level) — Copilot quality eval runs/results written by the
  // copilot-evaluator job, read by /admin/copilot-quality. PK /surface →
  // per-surface trend reads are single-partition. ttl -1 = TTL enabled with no
  // default expiry (eval-result docs carry ttl 180d; run rollups are retained).
  // createIfNotExists in cosmos-client.ts ensure() + the Function's client is
  // the hotfix fallback.
  { name: 'loom-copilot-evals', partitionKey: '/surface', ttl: -1 }
  // C3 (loom-next-level) — cost-anomaly watch rules read by the scheduled
  // cost-anomaly monitor (ACA Job → /api/internal/cost-anomaly/run) and edited
  // on /admin/finops. PK /scope → the monitor's per-scope read is
  // single-partition. No TTL (durable until an admin deletes/edits).
  // createIfNotExists in cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'loom-cost-anomaly-rules', partitionKey: '/scope' }
  // Tenant topology (audit-t157). One doc per tenant (id='tenant-topology')
  // holding the deployed hub's coordinates (VNet/LAW/DNS/ADX/Cosmos + Console
  // UAMI ids) written by the tenant deploy's post-bootstrap. The Setup Wizard
  // "Add landing zone" flow + the orchestrator's dlz-attach path read it so hub
  // coordinates are never free-typed. PK /tenantId → single-partition read.
  { name: 'tenant-topology',   partitionKey: '/tenantId' }
  // Item version history (Wave-2 W6). One row per saved snapshot of an item's
  // content, PK /itemId so every per-item history list + snapshot-cap prune hits
  // a single physical partition. Dedicated sidecar container (NOT `items`) so
  // version docs never pollute the untyped item-list/count/reindex queries.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'item-versions',     partitionKey: '/itemId' }
  // Access-governance entitlement ledger (access-governance W1). One row per
  // effective grant, PK /principalId → "what can principal X reach" is a
  // single-partition read. Every grant path (F16 workflow, F15 fulfillment,
  // workspace ACL) appends here; the who-has-access report reads it.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'access-assignments', partitionKey: '/principalId' }
  // Access-governance W2 — entitlement bundles + configurable approval policies,
  // PK /tenantId. createIfNotExists in cosmos-client.ts ensure() is the fallback.
  { name: 'access-packages',    partitionKey: '/tenantId' }
  { name: 'approval-policies',  partitionKey: '/tenantId' }
  // Access-governance W4 — recertification campaigns (scope, reviewers, cadence,
  // per-assignment decisions). PK /tenantId. createIfNotExists in
  // cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'access-reviews',     partitionKey: '/tenantId' }
  // loom-apex B-N19c' — APPEND-ONLY, hash-chained signed evidence records sealed
  // when a review campaign closes (campaign metadata + every decision + the
  // resulting revocations + a SHA-256 content hash linked to the prior record for
  // the tenant). PK /tenantId matches access-reviews so the chain-head read and
  // the per-campaign evidence-pack read stay single-partition. createIfNotExists
  // in cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'access-review-evidence', partitionKey: '/tenantId' }
  // WS-10.4 Living Marketplace (BTB-11) — the UNIFIED product exchange. One row
  // per published product across all five kinds (data|agent|mcp|app|ontology),
  // PK /tenantId so the exchange list + publish + subscribe all hit a single
  // physical partition. Auto-certification (gate registry run) + entitlement
  // (access-assignments) + LCU chargeback (cost-attribution) reference it.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'marketplace',        partitionKey: '/tenantId' }
  // Durable cross-session agent memory + per-agent thread persistence (AIF-14).
  // PK /agentId so every per-agent thread list + memory retrieve hits a single
  // physical partition. NO TTL — memory facts are durable; threads are retained
  // until the per-agent retention cap (LOOM_AGENT_THREAD_CAP) evicts the oldest.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-agent-memory', partitionKey: '/agentId' }
  // CTS-08 — long-term Copilot memory brain + its four sidecars. All PK /scopeKey
  // (`user:{oid}` / `workspace:{id}`) so a scope's recall/browse/audit is single-
  // partition and cross-scope leakage is structurally impossible. NO TTL — durable
  // until the per-scope cap (LOOM_COPILOT_MEMORY_CAP) or an explicit purge evicts.
  // Azure AI Search index `copilot-memory-vec` is the ANN mirror (provisioned by
  // the same bootstrap as loom-docs; honest-gates to a Cosmos keyword scan when
  // absent). createIfNotExists in cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'copilot-memory',                 partitionKey: '/scopeKey' }
  { name: 'copilot-memory-flush-log',       partitionKey: '/scopeKey' }
  { name: 'copilot-memory-write-audit',     partitionKey: '/scopeKey' }
  { name: 'copilot-memory-contradictions',  partitionKey: '/scopeKey' }
  { name: 'copilot-topic-pages',            partitionKey: '/scopeKey' }
  // Scoped API tokens (PAT, BR-PAT). One doc per token, PK /id so resolvePat()
  // — the hot path on every non-interactive API request — is a single-partition
  // point-read by the token id in the Authorization: Bearer header. Stores a
  // SHA-256 hash of the secret only (never the secret). createIfNotExists in
  // cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-pat-tokens',   partitionKey: '/id' }
  // BR-SCIM — SCIM 2.0 provisioned users + groups (PK /id). IdP (Entra) pushes
  // identities here via /api/scim/v2; every get/put/patch/delete is a
  // single-partition point-read by the SCIM resource id. createIfNotExists in
  // cosmos-client.ts ensure() is the hotfix fallback.
  { name: 'loom-scim-users',   partitionKey: '/id' }
  { name: 'loom-scim-groups',  partitionKey: '/id' }
  // FGC-25 — Capacity surge-protection policy. One doc per tenant (id=tenantId),
  // PK /tenantId → single-partition point-read. createIfNotExists in
  // cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'capacity-guardrails', partitionKey: '/tenantId' }
  // BR-COSTATTR — per-execution cost attribution ledger. Append-only, PK
  // /tenantId, TTL-enabled (default 90d) so the ledger self-evicts and never
  // grows unbounded. Each row carries its own `ttl`; the container-level
  // defaultTtl: -1 turns TTL ON without imposing a blanket expiry.
  { name: 'cost-attribution',    partitionKey: '/tenantId', ttl: -1 }
  // PSR-3 — warm Spark-session cross-replica lease registry. PK /groupKey so a
  // replica's "claim a warm session in this group" query hits one partition;
  // TTL-enabled (each lease doc carries its own `ttl`) so a crashed replica's
  // leases self-evict. createIfNotExists in cosmos-client.ts ensure() is the
  // hotfix fallback. Only used when the shared substrate is signalled
  // (LOOM_SPARK_POOL_REDIS / LOOM_SPARK_POOL_LEASE_CONTAINER); otherwise idle.
  { name: 'spark-warm-leases',   partitionKey: '/groupKey', ttl: -1 }
  // Brownfield Landing-Zone Service Registry (Phase 1). One doc per attached
  // existing Azure service (Synapse / ADX / ADLS / …) bound to a landing zone
  // (or the hub), PK /tenantId so the per-tenant "what belongs to Loom" list +
  // every per-LZ services read hit a single physical partition. The convergence
  // point for BOTH day-0 BYO (EXISTING_* seed) and the day-2 attach wizard.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'attached-services',   partitionKey: '/tenantId' }
  // Logical Landing-Zone registry (dlz-brownfield Phase A). One doc per
  // lightweight landing zone — a grouping target the attach wizard points
  // attached-services rows at — PK /tenantId so the per-tenant LZ list hits a
  // single physical partition. Distinct from the HEAVY greenfield DLZ (a full
  // ARM deploy discovered via Resource Graph): this store persists a LOGICAL
  // zone with zero Azure provisioning. createIfNotExists in cosmos-client.ts
  // ensure() remains the hotfix fallback.
  { name: 'landing-zones',       partitionKey: '/tenantId' }
  // Adopt-or-create deployment plans (deploy-integrity R5) — immutable,
  // append-only; a plan edit writes a NEW document that supersedes the old.
  { name: 'deployment-plans',    partitionKey: '/tenantId' }
  // CTS-07 — Copilot skills registry. `copilot-skills` holds one doc per skill,
  // PK /scope ('builtin' for the seeded MS + Power BI descriptors, or
  // 'tenant:<tid>' for tenant-authored custom skills) so each per-scope
  // enumeration hits a single physical partition. `copilot-skill-states` holds
  // the per-user toggle overrides + the tenant-default overlay, PK /userKey
  // ('user:<oid>' | 'tenant:<tid>'). createIfNotExists in cosmos-client.ts
  // ensure() remains the hotfix fallback. Azure-native — no Fabric dependency.
  { name: 'copilot-skills',        partitionKey: '/scope' }
  { name: 'copilot-skill-states',  partitionKey: '/userKey' }
  // CTS-11 — Copilot skill USAGE telemetry. One lightweight, redacted row per
  // Copilot turn (prompt sample + active-skill names + pane), PK /tenantId so the
  // per-tenant learner scan hits a single physical partition. TTL-enabled with a
  // 90-day container defaultTtl (7776000s) so the rolling telemetry window
  // self-evicts. The skill self-evolution learner reads it to draft SUGGESTED
  // skills (admin-reviewed, never auto-published). createIfNotExists in
  // cosmos-client.ts ensure() remains the hotfix fallback. Azure-native.
  { name: 'copilot-skill-usage',   partitionKey: '/tenantId', ttl: 7776000 }
  // W4 — canvas comments / sticky notes. One row per comment, PK /itemId so
  // every per-item canvas-comments read + the per-canvas retention-cap prune
  // hits a single physical partition (a per-item sidecar like item-versions, so
  // comment docs never pollute the untyped item-list queries). NO TTL — comments
  // are durable until the author deletes or the cap evicts the oldest.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'canvas-comments',       partitionKey: '/itemId' }
  // W5 — real-time co-authoring presence beacons. One deterministic row per
  // (item, canvas, oid) UPSERTed on heartbeat, PK /itemId so every per-item
  // presence read is a single-partition query. TTL-enabled (each beacon carries
  // its own `ttl` seconds; container-level defaultTtl: -1 turns TTL ON without a
  // blanket expiry) so a peer that closed the tab / crashed self-evicts without
  // an explicit "leave". createIfNotExists in cosmos-client.ts ensure() remains
  // the hotfix fallback.
  { name: 'canvas-presence',       partitionKey: '/itemId', ttl: -1 }
  // WS-10.5 — Parity Autopilot run ledger. One doc per autopilot run of a parity
  // surface (Playwright capture → vision-diff vs the parity doc → filed gap
  // issues), PK /tenantId so the per-tenant "recent autopilot runs" admin list
  // hits a single physical partition. TTL-enabled (each run doc carries a 180-day
  // `ttl`; container-level defaultTtl: -1 turns TTL ON without a blanket expiry)
  // so the ledger self-evicts. createIfNotExists in cosmos-client.ts ensure()
  // remains the hotfix fallback.
  { name: 'parity-autopilot-runs', partitionKey: '/tenantId', ttl: -1 }
  // WS-5.2 — A2A delegated tasks. One doc per delegated A2A task, PK /tenantId so
  // a caller's tasks/get is single-partition + tenant-isolated. TTL 7 days
  // (604800s) — delegated tasks are short-lived; tasks/get retrieves a recently
  // completed task. createIfNotExists in cosmos-client.ts ensure() remains the
  // hotfix fallback.
  { name: 'a2a-tasks',             partitionKey: '/tenantId', ttl: 604800 }
  // N10 — Answer-receipt governance audit trail. One doc per agentic Copilot
  // answer (exact SQL/KQL/Cypher + row counts, grounding sources, model tier,
  // token cost, and the Verified/Unverified/Refused verdict) written by the
  // orchestrator, read by the ReceiptPanel + governance audit. PK /sessionId so
  // every per-conversation receipt read is single-partition. TTL-enabled (each
  // doc carries a 90-day `ttl`; container-level ttl: -1 turns TTL ON without a
  // blanket expiry) so the trail self-evicts. createIfNotExists in
  // cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-answer-receipts',  partitionKey: '/sessionId', ttl: -1 }
  // N13 (Unified LLMOps) — governed PROMPT REGISTRY. Two doc kinds share the
  // partition: `prompt` (surface, owner, activeVersion) and `prompt-version`
  // (one semver'd version carrying its REAL copilot-evaluator score + the
  // audited approval record). PK /promptId so "every version of this prompt" is
  // a single-partition read. NO ttl — approval history is a permanent
  // governance artifact (ATO evidence). createIfNotExists in cosmos-client.ts
  // ensure() remains the hotfix fallback.
  { name: 'loom-prompt-registry',  partitionKey: '/promptId' }
  // N13 — per-workspace / per-agent TOKEN BUDGETS + the real-spend usage ledger.
  // Two doc kinds share the partition: `budget` (the configured cap, durable)
  // and `usage` (one accumulated-spend row per period, carrying its own 400-day
  // `ttl`). PK /scopeKey ('<scope>:<scopeId>') so the aoai-chat-client hot-path
  // check is a single-partition read. Container-level ttl: -1 turns TTL ON
  // without a blanket expiry. createIfNotExists in cosmos-client.ts ensure()
  // remains the hotfix fallback.
  { name: 'loom-token-budgets',    partitionKey: '/scopeKey', ttl: -1 }
  // N1 (Iceberg REST catalog + Delta<->Iceberg dual metadata) — per-(tenant,
  // lakehouse container) INTEROP state: which Delta tables also carry Apache
  // Iceberg metadata, the emit path that produced it (Delta UniForm / Apache
  // XTable), the metadata location in the customer's own ADLS Gen2, and the
  // catalog namespace the table is registered under. PK /tenantId so the
  // Interop tab's per-container read and the admin-overview count are both
  // single-partition. NO ttl — durable table configuration. createIfNotExists
  // in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-lakehouse-interop', partitionKey: '/tenantId' }
  // N4 — transformation-project PLAN/APPLY history. One `transform-plan` doc per
  // plan, stamped with the impact rows (incl. the breaking classification) the
  // operator actually saw and, when applied, the apply outcome — the audit
  // evidence for "which approved plan changed prod". PK /itemId so a project's
  // whole history is a single-partition read. Container-level ttl: -1 turns TTL
  // ON without a blanket expiry; each doc carries its own 365-day `ttl`.
  // createIfNotExists in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-transform-plans',  partitionKey: '/itemId', ttl: -1 }
  // N5 — SOFTWARE-DEFINED ASSET registry. One `asset` doc per asset key holding
  // the operator's freshness policy (cadence / grace / auto-or-manual / alert
  // severity), the materializer binding (SQLMesh-dbt project, Synapse pipeline
  // or Databricks job), and the run + Delta-version watermarks the
  // asset-reconciler writes. The asset GRAPH is always DERIVED from
  // unified-lineage (+ the N4 model DAG) — this container is a sidecar, never a
  // second source of truth for lineage. PK /tenantId so the whole-estate canvas
  // read and one reconciler pass are both single-partition. NO ttl — a policy is
  // durable configuration. createIfNotExists in cosmos-client.ts ensure()
  // remains the hotfix fallback.
  { name: 'loom-assets',           partitionKey: '/tenantId' }
  // N6 — ODCS 3.1 data contracts ENFORCED at ingestion. One doc per registered
  // `data-contract` item: the ODCS 3.1 JSON, the enforcement posture
  // (default-ON in the SAFE warn-quarantine mode — quarantine to the Bronze
  // `_rejected` dead-letter path, never drop the load), the ingestion bindings
  // (mirroring engine / pipeline sinks / eventstream), and a bounded pass/fail
  // run trend. PK /tenantId so BOTH the governance registry list and the
  // enforcement hot-path lookup are single-partition. NO ttl — a contract and
  // its enforcement history are durable governance evidence. createIfNotExists
  // in cosmos-client.ts ensure() remains the hotfix fallback.
  { name: 'loom-data-contracts',   partitionKey: '/tenantId' }
  // M2 — inbound-migration copy-in jobs. One doc per copy run (id
  // 'copy:<migrationId>') holding the authored ADF Copy pipeline + run id and
  // the per-object copy status + real row counts the /admin/migrate "Copy in"
  // monitor renders. PK /tenantId so the monitor's poll hits a single physical
  // partition. createIfNotExists in cosmos-client.ts ensure() remains the hotfix
  // fallback. No TTL — a migration copy record is durable evidence.
  { name: 'migration-copy-jobs',   partitionKey: '/tenantId' }
  // W9 (#3935) — Loom Brain GRAPH HISTORY. One doc per immutable, timestamped
  // graph version, written ONLY when the estate graph semantically changed
  // (`captureGraphVersion` content-addresses the projection and refuses to
  // store a duplicate), so this grows with real estate churn rather than with
  // the polling rate. It is the "before" that makes "an edge that should not
  // have formed" a detectable event and makes a prune recommendation safe —
  // a node unreachable across N consecutive versions, not in one snapshot.
  //
  // PK /estateId, NOT /tenantId: the Brain's graph is a property of the
  // deployed ESTATE, not of a tenant inside it, and every history read is
  // scoped to one estate → single physical partition.
  //
  // RETENTION, both halves, and they must stay in step with
  // apps/fiab-console/lib/brain/history/retention.ts:
  //   ttl 7776000 = 90 days — the BACKSTOP, for an estate that stops being
  //     captured (count-based pruning only runs when something writes).
  //   50 versions per estate — the PRIMARY bound, enforced on the write path
  //     in captureGraphVersion, which returns the ids it deleted.
  // A version is one ATOMIC document; a capture whose document would exceed
  // 1.6 MB fails with a named remediation rather than truncating or chunking,
  // because a half-written diff base reports mass deletion and reads as an
  // outage. createIfNotExists in the store remains the hotfix fallback.
  // INDEXING — `/content/*` IS EXCLUDED for this container (#4018). The
  // exclusion is declared in `containerExcludedPaths` BELOW rather than as a
  // fourth key on this row; see that variable for why the row shape is
  // deliberately left alone.
  { name: 'brain-graph-versions',  partitionKey: '/estateId', ttl: 7776000 }
  // W10 (#3936) — Loom Brain FINDINGS + SCAN RUNS. Two document kinds in one
  // container, discriminated by `docType`:
  //   'finding'   one doc per detector+subject fingerprint, carrying its
  //               lifecycle state (new -> acknowledged -> accepted -> fixed,
  //               and the fifth state that matters most, REGRESSED).
  //   'scan-run'  one doc per scheduled run: the verdict, the counts, and the
  //               per-detector examined counts the NEXT run compares against.
  //
  // PK /estateId, NOT /tenantId: the Brain's findings are a property of the
  // deployed ESTATE, not of a tenant inside it, and every reconcile reads one
  // estate's whole backlog -> single physical partition. Same key as
  // brain-graph-versions, for the same reason.
  //
  // ttl: -1 IS THE LOAD-BEARING SETTING, and it is the OPPOSITE of the choice
  // brain-graph-versions makes. -1 turns TTL ON with NO blanket expiry; each
  // doc opts in with its own `ttl` (the same pattern loom-transform-plans and
  // canvas-presence use). FINDING docs carry NO ttl and must never be given
  // one: a `fixed` finding is the ONLY thing that makes its next occurrence a
  // REGRESSION rather than a new finding, so expiring one silently downgrades
  // the loudest signal this lane produces to the quietest, with nothing in any
  // log to show for it. SCAN-RUN docs carry ttl 7776000 (90 days) — operational
  // telemetry, and losing an old one costs nothing.
  //
  // createIfNotExists in lib/brain/run/cosmos-finding-store.ts remains the
  // hotfix fallback for an account that predates this row; the deploy is the
  // primary path (auto-bind-by-default.md §5).
  { name: 'brain-findings',        partitionKey: '/estateId', ttl: -1 }
  // #4406 — cross-replica SQL cancel intents (#3400). PK /requestId so the
  // watcher's per-id existence check is a point read in its own partition.
  //
  // THE TTL IS WHY THIS ROW EXISTS. `createIfNotExists` settles on the READ when
  // the container is already there, so its `defaultTtl` argument is applied at
  // CREATION and never afterwards. With no ARM row the 120s self-eviction held
  // only if the lazy path happened to win the race that created the container;
  // any other creator (an operator, a script, a future template omitting the
  // TTL) left the intents durable, and there is no sweeper to compensate. That
  // is a silent, unbounded-growth failure mode — nothing errors. Declaring it
  // here makes the guarantee independent of which path creates it.
  //
  // KEEP 120 IN STEP with `CANCEL_INTENT_TTL_SECONDS` in
  // apps/fiab-console/lib/azure/azure-sql-cancel-intents.ts and with the sibling
  // declaration in admin-plane/loom-console-cosmos.bicep. Three places now hold
  // this number;
  // `apps/fiab-console/lib/azure/__tests__/azure-sql-cancel-intents-ttl-drift.test.ts`
  // fails if any of the three diverge — #4406 is closed.
  //
  // The lazy createIfNotExists STAYS — it is what makes a fresh estate work
  // before this template has run (auto-bind-by-default.md §5: the deploy is the
  // primary path, the lazy call is the idempotent fallback).
  // API Gateway Plane (W1-1) — five containers, PK /tenantId so every tenant read is a
  // single logical partition (PRP D1). ttl: -1 turns TTL ON without a blanket expiry; usage
  // facts and leases carry per-document ttl. Keep in step with the apiplane* accessors in
  // apps/fiab-console/lib/azure/cosmos-client.ts (lazy createIfNotExists is the fallback).
  { name: 'apiplane-desired',  partitionKey: '/tenantId', ttl: -1 }
  { name: 'apiplane-observed', partitionKey: '/tenantId', ttl: -1 }
  { name: 'apiplane-plans',    partitionKey: '/tenantId', ttl: -1 }
  { name: 'apiplane-usage',    partitionKey: '/tenantId', ttl: -1 }
  { name: 'apiplane-notify',   partitionKey: '/tenantId', ttl: -1 }
  { name: 'sql-cancel-intents',    partitionKey: '/requestId', ttl: 120 }
  // #5804 - per-run Spark ledger for the UAT clean-up. disableLocalAuth=true means the console
  // cannot create containers through data-plane RBAC, so the row must exist. KEEP IN STEP with
  // SPARK_LEDGER_TTL_SECONDS in apps/fiab-console/lib/azure/spark-run-ledger.ts and the sibling
  // resource in admin-plane/loom-console-cosmos.bicep (spark-run-ledger-drift.test.ts).
  { name: 'spark-run-ledger',      partitionKey: '/runTag', ttl: 86400 }
]

resource loomDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-12-01-preview' = {
  parent: account
  name: loomDatabase
  properties: {
    resource: { id: loomDatabase }
    // NO throughput options — Serverless account (capacityMode above) forbids
    // provisioned/autoscale throughput, and serverless removes the 25-container
    // shared-throughput cap that broke the Console's >25-container `loom` DB.
  }
}

// PER-CONTAINER INDEX EXCLUSIONS (#4018), keyed by container name.
//
// WHY A LOOKUP RATHER THAN A FOURTH KEY ON THE ROW. `loomContainers` rows are
// parsed by `lib/brain/run/__tests__/bicep-containers.test.ts`, the guard that
// proves this file and `admin-plane/loom-console-cosmos.bicep` declare the SAME
// Brain containers — the shape a one-sided merge resolution silently breaks.
// Its row regex ends the row after the optional `ttl`, so an extra key makes the
// guard stop seeing the row: it would report a set mismatch it did not measure,
// and a real one-sided drop would then be indistinguishable from this. Keeping
// the row shape untouched keeps that guard measuring what it claims to.
//
// The exclusion itself is still PER-CONTAINER — a container absent from this map
// keeps the previous policy byte-for-byte, so this cannot de-index the other 51
// containers sharing the loop below.
//
// WHAT IT BUYS: `content` is the full node/edge graph, 60-100 KB per version
// (docs/fiab/brain/graph-history.md). NOTHING queries inside it — the store's
// only access patterns are a partition-scoped list ordered by `capturedAt` and a
// point read by id — so indexing it cost write RU and index storage on every
// capture and was never read. Keep in step with the sibling declaration in
// `admin-plane/loom-console-cosmos.bicep` and with the `createIfNotExists`
// fallback in `apps/fiab-console/lib/brain/history/cosmos-store.ts`.
var containerExcludedPaths = {
  'brain-graph-versions': [ { path: '/content/*' } ]
}

// `includedPaths: ['/*']` is emitted ONLY alongside an exclusion, because it is
// what the service defaults to anyway — stating it on every container would be a
// no-op template diff on each one.
resource loomDbContainers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-12-01-preview' = [for c in loomContainers: {
  parent: loomDb
  name: c.name
  properties: {
    resource: union({
      id: c.name
      partitionKey: { paths: [c.partitionKey], kind: 'Hash' }
      indexingPolicy: union(
        { indexingMode: 'consistent', automatic: true },
        (containerExcludedPaths[?c.name] != null)
          ? { includedPaths: [ { path: '/*' } ], excludedPaths: containerExcludedPaths[c.name] }
          : {}
      )
    }, (c.?ttl != null) ? { defaultTtl: c.?ttl } : {})
  }
}]

// Containers — first container per DB only. Nested loops aren't
// directly supported in Bicep top-level resources; production
// flattens via a deploy-script post-step or a sub-module.
// Using full slash-path resource name + dependsOn since `parent:`
// can't take an array-indexed expression directly.
resource containers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-12-01-preview' = [for (db, i) in databases: {
  parent: dbs[i]
  name: db.containers[0].name
  properties: {
    resource: {
      id: db.containers[0].name
      partitionKey: { paths: [db.containers[0].partitionKey], kind: 'Hash' }
      indexingPolicy: { indexingMode: 'consistent', automatic: true }
    }
  }
}]

// Private endpoint
resource pe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-${accountName}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'cosmos-link'
        properties: {
          privateLinkServiceId: account.id
          groupIds: ['Sql']
        }
      }
    ]
  }
}

resource peDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (!empty(privateDnsZoneCosmosId)) {
  parent: pe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'cosmos-zone', properties: { privateDnsZoneId: privateDnsZoneCosmosId } }
    ]
  }
}

// Diagnostic settings → standardized Loom LAW
resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: account
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: [
      { category: 'DataPlaneRequests', enabled: true }
      { category: 'MongoRequests', enabled: true }
      { category: 'QueryRuntimeStatistics', enabled: true }
      { category: 'PartitionKeyStatistics', enabled: true }
      { category: 'PartitionKeyRUConsumption', enabled: true }
      { category: 'ControlPlaneRequests', enabled: true }
      { category: 'CassandraRequests', enabled: true }
      { category: 'GremlinRequests', enabled: true }
      { category: 'TableApiRequests', enabled: true }
    ]
    metrics: [
      { category: 'Requests', enabled: true }
    ]
  }
}

// Console UAMI — DocumentDB Account Contributor for the control-plane navigator
// (databases / containers / stored-procedure listing via ARM) AND the Connect
// panel (ARM listKeys / listConnectionStrings / regenerateKey, api-version
// 2024-11-15). The databaseAccounts/* wildcard in this role covers the key
// actions; "Cosmos DB Operator" (230815da-…) is NOT sufficient — it explicitly
// excludes key access. NOTE: this account sets disableLocalAuth=true, so the
// keys exist in ARM but the data plane rejects them (RBAC-only) — the Connect
// panel discloses that honestly.
resource cosmosNavRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: account
  name: guid(account.id, consolePrincipalId, '5bd9cd88-fe45-4216-938b-f97437e15450')
  properties: {
    // DocumentDB Account Contributor
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '5bd9cd88-fe45-4216-938b-f97437e15450')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Console UAMI → Cosmos DB Built-in Data Contributor (data-plane RBAC) on the
// DLZ account. ARM "DocumentDB Account Contributor" above is a CONTROL-plane
// role only — with disableLocalAuth=true the data plane is AAD-RBAC-only, and
// item read/upsert/query (the BFF's app/api/* Cosmos calls — e.g. user-prefs,
// workspaces, items, notifications, tabs-state) all 403 without this SQL role.
// Mirrors the gremlin/vector data-plane grant in cosmos-graph-vector.bicep.
// Built-in Data Contributor definition id is the well-known 00000000-…-000002.
resource cosmosDataRole 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-12-01-preview' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  parent: account
  name: guid(account.id, consolePrincipalId, '00000000-0000-0000-0000-000000000002')
  properties: {
    roleDefinitionId: '${account.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'
    principalId: consolePrincipalId
    scope: account.id
  }
}

output accountId string = account.id
output accountName string = account.name
output endpoint string = account.properties.documentEndpoint
