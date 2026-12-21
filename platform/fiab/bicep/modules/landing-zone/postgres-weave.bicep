// CSA Loom — Weave (Semantic Ontology) graph store: Azure Database for
// PostgreSQL Flexible Server with the Apache AGE extension.
//
// Backs the Weave object/link/action *instance* write-back (lib/azure/
// weave-ontology-store.ts → ag_catalog cypher over the real PG wire protocol).
// Object instances are AGE vertices, link instances are AGE edges, action types
// run create/update/delete cypher in a PostgreSQL transaction (AGE is ACID).
//
// Default-on (weaveOntologyEnabled=true in the orchestrator) — Palantir-class
// ontology write-back REQUIRES a graph store, so this is provisioned by default
// (mirrors the cosmosGraphVectorEnabled default-on rationale). Set false to skip
// the ~1 Burstable PG flexible server / DLZ.
//
// Entra-only auth (passwordAuth disabled) so there is NO secret to manage — the
// Loom Console UAMI is the Entra administrator and connects token-only (scope
// https://ossrdbms-aad.database.azure.com/.default). This mirrors the proven
// deploy-planner/postgres.bicep pattern (public network + Entra-only + firewall),
// which the postgres-flex-client.ts query path already authenticates against.
//
// Apache AGE grounding (Microsoft Learn):
//   azure/postgresql/azure-ai/generative-ai-age-overview
//   azure/postgresql/extensions/concepts-extensions-considerations
//   - shared_preload_libraries MUST include AGE (else the cypher() call errors
//     with "unhandled cypher(cstring) function call"). Setting it triggers an
//     automatic server restart — the post-deploy bootstrap waits for Ready.
//   - azure.extensions must allowlist AGE before CREATE EXTENSION AGE works.
//   - age is Preview; PG16 → AGE 1.6.0 (pin postgresVersion '16').

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Cloud boundary — drives the PG data-plane host suffix (postgres.database.azure.com vs postgres.database.usgovcloudapi.net) wired to the Console.')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string = 'Commercial'

@description('Domain name (DLZ slug) — folded into the deterministic server name.')
param domainName string = 'default'

@description('Flexible-server SKU name (Burstable B1ms is the cheapest functional size).')
param skuName string = 'Standard_B1ms'

@description('Compute tier for the SKU.')
@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param tier string = 'Burstable'

@description('PostgreSQL major version. AGE on PG16 is version 1.6.0 (Preview).')
@allowed(['16'])
param postgresVersion string = '16'

@description('Storage size in GB.')
@allowed([32, 64, 128, 256, 512])
param storageSizeGB int = 32

@description('Console UAMI principal (object) ID — set as the Entra administrator so the BFF connects token-only. Empty → server is created Entra-only with no admin (operator wires one post-deploy).')
param consolePrincipalId string = ''

@description('Entra admin display name (the Console UAMI name). The post-deploy bootstrap registers this as a PG principal via pgaadauth_create_principal and sets LOOM_POSTGRES_AAD_USER.')
param entraAdminName string = 'loom-console'

@description('Tenant ID for the Entra administrator.')
param tenantId string = tenant().tenantId

@description('Log Analytics workspace ID for diagnostic settings.')
param workspaceId string = ''

@description('Compliance tags applied to every resource.')
param complianceTags object

var serverName = take('psql-loom-weave-${domainName}-${uniqueString(resourceGroup().id)}', 63)
var weaveDatabaseName = 'loom-weave'

// true = private endpoint + public access Disabled; needs privateEndpointSubnetId + postgresPrivateDnsZoneId. Admin-plane passes true; the DLZ call site passes false (no postgres zone is linked to the spoke VNet).
param privateEndpointsEnabled bool = true

// Hub snet-private-endpoints; empty = no endpoint.
param privateEndpointSubnetId string = ''

// The hub's single privatelink.postgres zone (never created here); empty = no endpoint.
param postgresPrivateDnsZoneId string = ''

var effectivePublicNetworkAccess = privateEndpointsEnabled ? 'Disabled' : 'Enabled'

// Estate Power (#5099 phase B): the apps that connect to this server. The Weave ontology
// store (weave-ontology-store.ts) is read and written by the Console (LOOM_WEAVE_PG_FQDN,
// Entra token auth as the console UAMI), which is never paused, so this server is never
// stopped. Tag only; no behavioural change to the deployment.
@description('Estate Power consumers tag (loom-estate-pause-consumers): comma-separated Container App names that use this server. Absent/empty means "consumers unknown" and the server is never stopped; the literal value none certifies no running app uses it.')
param estatePauseConsumers string = 'loom-console'

resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: serverName
  location: location
  tags: union(complianceTags, { 'loom-estate-pause-consumers': estatePauseConsumers })
  sku: {
    name: skuName
    tier: tier
  }
  properties: {
    version: postgresVersion
    storage: {
      storageSizeGB: storageSizeGB
    }
    authConfig: {
      activeDirectoryAuth: 'Enabled'
      passwordAuth: 'Disabled'
      tenantId: tenantId
    }
    network: {
      publicNetworkAccess: effectivePublicNetworkAccess
    }
    highAvailability: {
      mode: 'Disabled'
    }
  }
}

// Entra administrator — Loom Console UAMI (so the BFF can connect token-only).
resource pgAdmin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2024-08-01' = if (!empty(consolePrincipalId)) {
  parent: pg
  name: consolePrincipalId
  properties: {
    principalName: entraAdminName
    principalType: 'ServicePrincipal'
    tenantId: tenantId
  }
}

// AGE prerequisite #1: load the AGE library at server start. Setting
// shared_preload_libraries triggers an automatic restart — the post-deploy
// bootstrap polls getServer until state == 'Ready' before CREATE EXTENSION.
// dependsOn pgAdmin: the Entra-admin write is an AAD control-plane op that fails
// if the server is mid-restart/updating (AadAuthOperationCannotBePerformedWhenServer
// IsNotAccessible, hit on the dlz-attach provision). Ordering the admin write
// BEFORE this restart-triggering config is therefore NECESSARY.
//
// IT IS NOT SUFFICIENT, AND THIS COMMENT USED TO CLAIM IT WAS (#3839,
// deploy-integrity.md R7). The previous wording ended "…guarantees the server is
// Ready when the admin is set." That word was false, and it cost an
// investigation: it sent a reader hunting for an ordering bug that was already
// handled correctly here.
//
// THE DISPROOF, stated only as far as it is established: GitHub Actions run
// 32341450273 (`deploy-fiab-commercial`, 2026-08-20T06:52:39Z, conclusion
// FAILURE) hit AadAuthOperationCannotBePerformedWhenServerIsNotAccessible on a
// `psql-loom-weave-default-…` server that Resource Graph independently reported
// as Ready — i.e. with this ordering already in force. So the ordering REDUCES
// the window; it does not eliminate it, and on an idempotent RE-APPLY (as
// opposed to a first provision) it demonstrably did not.
//
// WHAT HELD THE SERVER non-Entra-operable during that reconcile is NOT KNOWN and
// is deliberately NOT asserted here — the ARM activity log for that resource
// around 06:55Z would settle it and has not been read. #3839 records three
// unmeasured hypotheses; the leading one is that the idempotent re-apply
// re-issues this `shared_preload_libraries` write when the value is ALREADY
// correct, re-triggering a restart that a first-deploy ordering never contends
// with. Unmeasured is recorded as unmeasured (R7).
//
// MITIGATION STATUS: #3827 added a retry taxonomy for this exact class and is
// deployed, but as of #3839 it is UNEXERCISED — the following scheduled run went
// green without encountering the condition (0 occurrences, 0 retries), so its
// ~2-3 minute budget (`--max-attempts 4 --backoff 45`) is unproven. If it proves
// too short, widen the BUDGET, never the matcher.
resource cfgPreload 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: pg
  name: 'shared_preload_libraries'
  properties: {
    value: 'AGE'
    source: 'user-override'
  }
  dependsOn: [
    pgAdmin
  ]
}

// AGE prerequisite #2: allowlist the AGE extension so CREATE EXTENSION succeeds.
// Sequenced after the preload config so the two configuration writes don't race
// (PG flexible-server serialises configuration changes; an explicit dependsOn
// makes the order deterministic in the ARM graph).
//
// VECTOR IS ALLOWLISTED ALONGSIDE AGE (#3372). pgvector-client.ts and
// feature-store-client.ts both resolve their host as
// `LOOM_PGVECTOR_HOST || LOOM_POSTGRES_HOST`, so pgvector needs SOME PG flexible
// server in the estate with the VECTOR extension allowlisted. Before this change
// the only module that allowlisted VECTOR was landing-zone/postgres-flexible.bicep
// (Lakebase), which is a deliberately STANDALONE, METERED, opt-in module its own
// header says is "NOT wired into an orchestrator" — so on a default deploy nothing
// allowlisted VECTOR and nothing set either host var. Serving both extensions from
// THIS server keeps the fix cost-neutral (one B1ms flexible server, not a second
// one) and makes pgvector work by default on every boundary, which is what
// auto-bind-by-default.md §5 requires.
//
// `azure.extensions` is a comma-separated SET and both `age` and `vector` are in
// the allowed values for PG16 — grounded in
// learn.microsoft.com/azure/postgresql/parameters/concepts-parameters#supported-parameters
// and .../extensions/how-to-allow-extensions (the CLI example passes
// `--value "<extension_name>,<extension_name>"`).
//
// Allowlisting is NOT installing: CREATE EXTENSION still has to run. The
// post-deploy bootstrap already does that for AGE; the app-side "Enable pgvector"
// action performs `CREATE EXTENSION vector` over the pg wire protocol, and this
// allowlist is the prerequisite that makes it succeed instead of erroring.
// Adding a name here costs nothing at rest.
resource cfgExtensions 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: pg
  name: 'azure.extensions'
  properties: {
    value: 'AGE,VECTOR'
    source: 'user-override'
  }
  dependsOn: [
    cfgPreload
  ]
}

// Private endpoint (same shape as data-plane/ducklake-catalog-postgres.bicep). An
// existing public-access flexible server takes a private endpoint in place.
var pgPrivateActive = privateEndpointsEnabled && !empty(privateEndpointSubnetId) && !empty(postgresPrivateDnsZoneId)

resource pgPe 'Microsoft.Network/privateEndpoints@2024-05-01' = if (pgPrivateActive) {
  name: 'pe-${serverName}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'loom-weave-pg'
        properties: {
          privateLinkServiceId: pg.id
          groupIds: ['postgresqlServer']
        }
      }
    ]
  }
}

resource pgPeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (pgPrivateActive) {
  parent: pgPe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'postgres-zone', properties: { privateDnsZoneId: postgresPrivateDnsZoneId } }
    ]
  }
}

// Allow Azure-internal services (Container Apps egress) to reach the server.
// Declared only on the public-access path (privateEndpointsEnabled=false); when
// private, public access is Disabled and this rule is not declared. An
// incremental deploy never deletes a rule an earlier deploy created, so on a
// server that predates the endpoint the old rule stays, inert while public
// access is Disabled. Entra-only auth gates every connection either way.
resource fwAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = if (!privateEndpointsEnabled) {
  parent: pg
  name: 'AllowAllAzureServicesAndResourcesWithinAzureIps'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

// Starter database for the Weave graph (the bootstrap creates the AGE graph here).
resource pgDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: pg
  name: weaveDatabaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// Diagnostic settings → Loom LAW (skipped when no workspace is wired).
resource pgDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: pg
  name: 'diag-loom-weave'
  properties: {
    workspaceId: workspaceId
    logs: [
      { category: 'PostgreSQLLogs', enabled: true }
      { category: 'PostgreSQLFlexSessions', enabled: true }
    ]
    metrics: [{ category: 'AllMetrics', enabled: true }]
  }
}

// PG data-plane host suffix is sovereign-cloud-specific: Commercial / GCC use
// postgres.database.azure.com; GCC-High / IL5 use postgres.database.usgovcloudapi.net.
// fullyQualifiedDomainName from ARM already carries the right suffix per cloud,
// so we emit it directly — this var is documentation of the per-cloud contract
// the Console's LOOM_POSTGRES_HOST_SUFFIX / LOOM_POSTGRES_AAD_SCOPE mirror.
var pgHostSuffix = (boundary == 'GCC-High' || boundary == 'IL5') ? 'postgres.database.usgovcloudapi.net' : 'postgres.database.azure.com'

output weavePgServerName string = pg.name
output weavePgFqdn string = pg.properties.fullyQualifiedDomainName
output weavePgDatabase string = pgDb.name
output weavePgHostSuffix string = pgHostSuffix
