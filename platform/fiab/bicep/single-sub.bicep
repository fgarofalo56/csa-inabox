// =====================================================================
// CSA Loom - single-sub topology (its own deploy unit)
//
// Split out of main.bicep (#5905): the in-subscription Data Landing Zone,
// its three admin-plane RBAC grants, the Console UAMI app-resources grant and
// the 29 deploy-planner `dp*` modules used to be gated on
// `useSingleDlz = deployLandingZones && effectiveTopology == 'single-sub'`.
// Every shipped params file pins topology 'tenant', so that gate was false on
// every shipped path while its ~800 KB of compiled template counted against the
// 4 MiB ARM cap on main.json. They now live here.
//
// HOW IT IS USED
//   1. Deploy the admin plane first with main.bicep (topology 'tenant').
//   2. Deploy this unit at the SAME subscription scope, passing the tenant
//      deployment's `topologyManifest` hub block as `hubCoordinates` (the same
//      object dlz-attach consumes). Dispatch-only workflow:
//      .github/workflows/deploy-single-sub.yml.
//
// WHAT CHANGED VERSUS THE OLD main.bicep single-sub BRANCH
//   - The admin plane no longer renders console env values derived from this
//     DLZ's resource group (LOOM_ADLS_ACCOUNT, LOOM_COSMOS_*, ...). On every
//     shipped path those were already '' (see the "MEASURED REACHABILITY"
//     note in main.bicep); the console binds to this DLZ through the adopt
//     plan (scripts/csa-loom/discover-dlz-adopt-plan.sh) like any other
//     brownfield DLZ.
//   - The adopt-or-create framework is a main.bicep concern; here each backend
//     flag simply creates (true) or skips (false).
//   - `loomConsoleCosmosEnabled` defaults FALSE here: the tenant admin plane
//     already provisions the Console's Cosmos account in the hub.
//
// Cloud parity: Commercial and GCC-High have a what-if / deploy lane;
// GCC is supported-in-code only (never exercised); IL5 / DoD are not wired.
// =====================================================================

targetScope = 'subscription'

@description('Azure region for every resource in this unit.')
param location string

@description('Deployment boundary.')
@allowed(['Commercial', 'GCC', 'GCC-High', 'DoD', 'IL5'])
param boundary string = 'Commercial'

@description('Hub coordinates from the tenant (main.bicep) deployment `topologyManifest` output: hubVnetId, lawId, appInsightsConnectionString, privateDnsZoneIds, adxClusterPrincipalId, consolePrincipalId, consoleUamiName, consoleUamiAppId, consoleUamiResourceId, activatorPrincipalId, catalogEndpoint, aiServicesAccountName, keyVaultId, adminPlaneRgName.')
param hubCoordinates object

@description('Hub admin-plane resource group name. Empty = hubCoordinates.adminPlaneRgName, else rg-csa-loom-admin-<location>.')
param adminPlaneRgNameOverride string = ''

@description('Tags applied to every resource.')
param complianceTags object = {}

@description('Estate id tag (loom-estate-id). Empty = derived from the subscription and the admin RG name, matching main.bicep.')
param loomEstateId string = ''

@description('Existing Azure ML workspace to reuse (skips provisioning the deploy-planner ML workspace). Empty = create when mlWorkspaceEnabled.')
param existingAmlWorkspace string = ''

@description('Existing Event Hubs namespace to reuse (skips provisioning in the DLZ). Empty = create.')
param existingEventHubNamespace string = ''

@description('Admin Entra group object ID for FiaB Admins')
param adminEntraGroupId string

@description('Deploy a multi-service Azure AI Services (Cognitive Services) account (Entra-only).')
param aiServicesEnabled bool = false

@description('Deploy an Azure App Service (Linux B1 plan + web app, HTTPS-only).')
param appServiceEnabled bool = false

@description('App Service Linux runtime stack (deploy-planner), e.g. NODE|20-lts, DOTNETCORE|8.0, PYTHON|3.12.')
param appServiceLinuxFxVersion string = 'NODE|20-lts'

@description('App Service plan SKU (deploy-planner).')
@allowed(['B1', 'B2', 'S1', 'P0v3', 'P1v3'])
param appServicePlanSku string = 'B1'

@description('Deploy an Azure Batch account (BatchService mode) + backing auto-storage (managed-identity auth). Day-one default ON (opt-out per loom_default_on_opt_out): a Batch account + its auto-storage are FREE at rest — only pools (VM fleets) incur spend, and pools are created on-demand from the Batch pool editor. Deploying the account day-one wires LOOM_BATCH_ACCOUNT so the Data Engineering "Batch pool" item works out of the box instead of honest-gating. Set false to opt out entirely.')
param batchEnabled bool = true

@description('Capacity SKU equivalence (drives Databricks + ADX + Power BI sizing)')
@allowed(['F2', 'F4', 'F8', 'F32', 'F64', 'F128', 'F512'])
param capacitySku string

@description('Deploy an Azure CDN profile (Standard Microsoft).')
param cdnEnabled bool = false

@description('CDN profile SKU (deploy-planner).')
@allowed(['Standard_Microsoft', 'Standard_Akamai', 'Standard_Verizon', 'Premium_Verizon'])
param cdnSkuName string = 'Standard_Microsoft'

@description('Grant the Console UAMI "Storage Account Contributor" on each DLZ storage account so the Customer-Managed Keys (F14) editor can PATCH encryption.keyVaultProperties. Shares the lifecycle grant. Off by default.')
param consolePrincipalNeedsCmkBind bool = false

@description('Grant the Console UAMI "Storage Account Contributor" on each DLZ storage account so the OneLake Lifecycle Management rules editor can read/write blob lifecycle policies (managementPolicies/default). Off by default.')
param consolePrincipalNeedsLifecycleWrite bool = false

@description('Container Instances vCPU cores (deploy-planner).')
@allowed([1, 2, 4])
param containerInstancesCpuCores int = 1

@description('Deploy an Azure Container Instances group (sample image, start/stop-able).')
param containerInstancesEnabled bool = false

@description('Container Instances memory in GB (deploy-planner).')
@minValue(1)
@maxValue(16)
param containerInstancesMemoryInGB int = 1

@description('Container platform — Container Apps (Commercial/GCC) or AKS (GCC-H/IL5)')
@allowed(['containerApps', 'aks'])
param containerPlatform string

@description('Deploy a Content Safety account (Entra-only). Day-one default ON so the Foundry content-safety surface resolves without a setup gate; set false to opt out (e.g. DoD regions where Content Safety is unavailable).')
param contentSafetyEnabled bool = true

@description('Deploy a Gremlin-capable Cosmos DB account (EnableGremlin) + NoSQL vector account in each DLZ. Backs the cosmos-gremlin-graph (graph editor) and vector-store editors. Default on — the graph editor requires a Gremlin account at create-time (a NoSQL account cannot be converted). Set false to skip ~2 Cosmos accounts/DLZ.')
param cosmosGraphVectorEnabled bool = true

@description('Deploy an Azure Data Factory (v2) for the ADF editors.')
param dataFactoryEnabled bool = false

@description('Databricks ACCOUNT id (GUID). Set this to configure Unity Catalog by DEFAULT: the deploy creates/assigns the regional UC metastore + a default catalog and grants the Console UAMI account_admin, so Browse > Unity Catalog shows a real configured catalog. Requires a one-time human step making the Console UAMI a Databricks account admin (docs/fiab/catalog/metastores.md). Empty = UC enabled later via the post-deploy bootstrap workflow (never a hard deploy blocker). Commercial + GCC only.')
param databricksAccountId string = ''

@description('Databricks SQL Warehouse availability')
param databricksSqlWarehouseEnabled bool

@description('Databricks Unity Catalog managed availability')
param databricksUnityCatalogEnabled bool

@description('Enable Microsoft Defender for Cloud Standard pricing tiers on the subscription.')
param defenderCloudEnabled bool = false

@description('Provision a per-DLZ dedicated PE-locked Event Grid custom topic backing the event-grid-topic navigator. Default true (opt-out). Set false to skip it — the navigator still lists the always-on business-events topic in the same DLZ RG. Azure-native, no Fabric.')
param deployEventGrid bool = true

@description('Provision a per-DLZ Service Bus namespace (Standard) backing the service-bus-namespace navigator (queues + topics). Default true (opt-out). Set false to skip the namespace cost — the editor then honest-gates (admin-plane blanks LOOM_SERVICEBUS_NAMESPACE). Azure-native, no Fabric.')
param deployServiceBus bool = true

@description('Deploy a Document Intelligence (FormRecognizer) account (Entra-only).')
param documentIntelligenceEnabled bool = false

@description('DR settings bag (R0/DR0) — rides to admin-plane (cosmosBackupTier → loom-console-cosmos.bicep) and to every landing-zone call (enableBlobPitr → storage.bicep). Add future DR/drill settings as typed properties here — NEVER as new scalar top-level params (256-param ARM cap; scripts/ci/check-bicep-param-cap.mjs).')
param drConfig object = {}

@description('Local admin password for the scaled self-hosted IR (SHIR) VMSS nodes in each DLZ. Empty → a strong password is auto-generated into the deployment (effShirAdminPassword) so the SHIR provisions by default per deploy-readiness; supply a Key-Vault-backed secret to override. The VMSS stays at capacity 0 (scale-to-0) so the credential is never used interactively — nothing needs to RDP.')
@secure()
param shirAdminPassword string = ''

@description('Deploy an Azure Event Grid custom topic (local-auth disabled). Day-one default ON so the business-events topics surface resolves without a setup gate; set false to opt out.')
param eventGridEnabled bool = true

@description('Spill Event Hubs namespaces (`<main>-spill<N>`) deployed beside each DLZ Event Hubs namespace (#5614 item 5). An Event Hubs Standard namespace caps at 10 hubs and Loom eventstreams share one hub per workspace, so when the main namespace is full the Console places the next shared hub in a spill namespace (LOOM_EVENTHUB_SPILL_NAMESPACES). Raise this when the Console reports eventhubs_capacity_exhausted; 0 disables spill-over. Same private-endpoint / DNS / public-access posture and Console UAMI grants as the main namespace. Also deployed beside an ADOPTED Event Hubs namespace when it is Loom-owned (resource group rg-csa-loom-*, or adopt eventhubs.extra.spill=true), never beside a customer-owned one (#5614 5c).')
@minValue(0)
@maxValue(8)
param eventHubSpillNamespaceCount int = 1

@description('Deploy an Azure Firewall (Standard AZFW_VNet) in its own VNet with AzureFirewallSubnet + static public IP.')
param firewallEnabled bool = false

@description('Azure Firewall tier (deploy-planner).')
@allowed(['Standard', 'Premium'])
param firewallTier string = 'Standard'

@description('Deploy an Azure Functions app (Consumption Linux plan + backing storage).')
param functionsEnabled bool = false

@description('Azure Functions Linux runtime version (deploy-planner), e.g. Node|20, Python|3.12.')
param functionsLinuxFxVersion string = 'Node|20'

@description('Azure Functions worker runtime (deploy-planner).')
@allowed(['node', 'python', 'dotnet-isolated', 'java'])
param functionsWorkerRuntime string = 'node'

@description('Deploy a single-kind Language (CognitiveServices TextAnalytics) account, Entra-only.')
param languageServicesEnabled bool = false

@description('Deploy an internal Standard Load Balancer (isolated VNet/subnet + frontend/pool/probe/rule).')
param loadBalancerEnabled bool = false

@description('Deploy a Consumption Logic App (empty editable workflow). Day-one default ON so the logic-app provisioner + approval/report-subscription delivery surfaces resolve without a setup gate; set false to opt out.')
param logicAppsEnabled bool = true

@description('Provision the per-DLZ scaled self-hosted IR (VMSS scale-to-0). Default ON — a strong admin password is auto-generated into the deployment (see effShirAdminPassword) so SHIR provisions without manual input. false skips the SHIR VMSS + blanks LOOM_SHIR_VMSS_NAME.')
param loomSelfHostedIrEnabled bool = true

@description('Idle time before the always-on default AML Compute Instance auto-shuts-down (ISO 8601 duration). Caps cost on the zero-gate notebook AML path.')
@allowed(['PT15M', 'PT30M', 'PT1H', 'PT3H'])
param mlComputeIdleTtl string = 'PT30M'

@description('Azure Machine Learning rich-display compute instance VM size (deploy-planner).')
@allowed(['Standard_DS3_v2', 'Standard_DS4_v2', 'Standard_D4s_v3', 'Standard_E4s_v3'])
param mlComputeVmSize string = 'Standard_DS3_v2'

@description('Deploy an Azure Database for MySQL Flexible Server + starter DB.')
param mysqlEnabled bool = false

@description('MySQL Flexible Server storage size in GB (deploy-planner).')
@minValue(20)
@maxValue(16384)
param mysqlStorageSizeGB int = 20

@description('MySQL Flexible Server version (deploy-planner).')
@allowed(['5.7', '8.0.21'])
param mysqlVersion string = '8.0.21'

@description('Assign a sample built-in audit policy at the subscription scope (Azure Policy navigator).')
param policyEnabled bool = false

@description('Deploy an Azure Database for PostgreSQL Flexible Server (Entra-only auth) + starter DB.')
param postgresEnabled bool = false

@description('Whether THIS deployment should attempt Microsoft.DBforPostgreSQL/flexibleServers. When false, every Postgres-backed component is SKIPPED so the rest of the estate still deploys and each affected editor honest-gates. WHY a given boundary sets it false is recorded in that boundary\'s .bicepparam next to the assignment — read it there. Do NOT read this flag as "the region/subscription lacks the service": both shipped Gov param files state, with Microsoft Learn citations, that PostgreSQL Flexible Server IS available in Azure Government, and pin it false as a deliberate posture hold. Not a Fabric dependency.')
param postgresQuotaAvailable bool = true

@description('PostgreSQL Flexible Server storage size in GB (deploy-planner).')
@allowed([32, 64, 128, 256, 512])
param postgresStorageSizeGB int = 32

@description('PostgreSQL Flexible Server major version (deploy-planner).')
@allowed(['13', '14', '15', '16'])
param postgresVersion string = '16'

@description('Power BI SKU (P-SKU for GCC; F-SKU elsewhere)')
param powerBiSku string

@description('Deploy ADX shared cluster (admin-plane) + per-DLZ ADX databases. Backs the RTI editor family — Eventhouse, KQL Database, KQL Queryset, KQL Dashboard, Eventstream. Default on as of 2026-05-27 (sweep-rti). Set false to skip ~$140/mo Dev SKU cluster.')
param adxEnabled bool = true

// =====================================================================
// Data-engineering backend opt-out flags (default ON — provision new).
// Forwarded to BOTH the admin-plane (env-blank mirror) and every DLZ
// (provision gate) so a stock deploy is "everything on, opt-out".
// =====================================================================
@description('Provision the per-DLZ Synapse workspace (Serverless + dedicated + Spark loompool). Default ON. false skips Synapse + blanks LOOM_SYNAPSE_WORKSPACE so the editor honest-gates.')
param loomSynapseEnabled bool = true

@description('Provision the per-DLZ Databricks workspace (+ Access Connector + Unity Catalog when supported). Default ON. false skips Databricks + blanks LOOM_DATABRICKS_HOSTNAME.')
param loomDatabricksEnabled bool = true

@description('Provision the per-DLZ Azure Data Factory. Default ON. false skips ADF + blanks LOOM_ADF_NAME.')
param loomDataFactoryEnabled bool = true

@description('Provision a NEW Event Hubs namespace in each DLZ (Real-Time Intelligence: Eventstream sources, Data Explorer receive, Mirroring CDC transport, event-schema-set Avro enforcement). Default true (opt-out). Set false to skip the ~namespace cost — the Eventstream / Data Explorer navigators then honest-gate. To REUSE an existing namespace instead of provisioning, set existingEventHubNamespace (the new namespace is skipped and the Console binds to the existing one). Entra-only auth, private-endpoint + servicebus DNS by default.')
param loomEventHubEnabled bool = true

@description('Provision the Console\'s own SERVERLESS metadata Cosmos (the `loom` database the BFF reads/writes: items, workspaces, configs, copilot sessions, tenant-topology, …) in the hub for tenant/dlz-attach topologies. Default true (opt-out). Serverless removes the 25-container shared-throughput cap that broke workspaces/domains live. Disable ONLY when reusing an existing account via existingCosmosAccount — otherwise the Console env still points at LOOM_COSMOS_ENDPOINT and all item/config CRUD fails. Single-sub hosts this `loom` DB via the DLZ landing-zone cosmos.bicep instead, so this flag is a no-op there.')
param loomConsoleCosmosEnabled bool = false

@description('Provision the per-DLZ Azure Stream Analytics starter job (backs the stream-analytics-job editor + the Eventstream transform node). Default true (opt-out). Set false to skip the streaming-units cost — the editor then surfaces an honest infra-gate naming LOOM_ASA_RG. Distinct from streamAnalyticsEnabled (the deploy-planner tile), which provisions a separate planner job.')
param loomStreamAnalyticsEnabled bool = true

@description('Deploy an Azure Machine Learning workspace + its KV/Storage/AppInsights dependencies. Default ON (zero-gate notebook AML path) — opt OUT for GCC-High/DoD or cost-sensitive deploys.')
param mlWorkspaceEnabled bool = true

@description('Soft-delete retention days for ADLS Gen2 blob/directory recovery (OneLake Recycle bin restore window). 1–365. Default 30. GA all clouds.')
@minValue(1)
@maxValue(365)
param recycleRetentionDays int = 30

@description('Deploy a Redis cache (Entra auth enabled). Commercial gets Azure Managed Redis (Microsoft.Cache/redisEnterprise, Balanced_B0); sovereign boundaries get the retiring Azure Cache for Redis Basic C0, because Azure Managed Redis is Azure Public cloud only. See the redisBackend derivation.')
param redisEnabled bool = false

@description('Azure Cache for Redis SKU (deploy-planner). Family + capacity are derived to a valid pairing.')
@allowed(['Basic', 'Standard', 'Premium'])
param redisSkuName string = 'Basic'

@description('Deploy an Azure Service Bus namespace (Standard, SAS disabled) + starter queue/topic.')
param serviceBusEnabled bool = false

@description('Service Bus namespace SKU (deploy-planner). Basic is excluded — the module provisions a starter topic, which Basic does not support.')
@allowed(['Standard', 'Premium'])
param serviceBusSkuName string = 'Standard'

@description('Deploy an Azure SignalR Service (Standard_S1, AAD-only).')
param signalrEnabled bool = false

@description('SignalR unit count (deploy-planner). 1 unit ≈ 1,000 concurrent connections; Free_F1 is fixed at 1.')
@minValue(1)
@maxValue(100)
param signalrSkuCapacity int = 1

@description('SignalR SKU (deploy-planner). Free_F1 for dev, Standard_S1 for functional fan-out, Premium_P1 for isolation + autoscale.')
@allowed(['Free_F1', 'Standard_S1', 'Premium_P1'])
param signalrSkuName string = 'Standard_S1'

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('Deploy a single-kind Speech Services (CognitiveServices SpeechServices) account, Entra-only.')
param speechServicesEnabled bool = false

@description('Deploy an Azure Static Web App (standalone, no repo link).')
param staticWebAppsEnabled bool = false

@description('Static Web Apps SKU (deploy-planner). Free is the cheapest functional tier; Standard adds custom auth + SLA.')
@allowed(['Free', 'Standard'])
param staticWebAppsSkuName string = 'Standard'

@description('Private estate: deploy nothing with a public address (landing-zone/main.bicep privateEstate). The deploy-planner modules have no private endpoint wiring, so this also leaves out Batch, the second Content Safety account, the planner Event Grid topic and the ML workspace.')
param privateEstate bool = false

@description('Deploy a Storage Queues account (StorageV2, shared-key disabled) + starter queue.')
param storageQueuesEnabled bool = false

@description('Storage requires CMK (true at IL5)')
param storageRequireCmk bool = false

@description('DLZ lakehouse storage SKU (replication). Default Standard_ZRS = zone-redundant single region (shipped default DR posture). Opt into Standard_GZRS/Standard_GRS/Standard_RAGZRS for a cross-region geo-redundant DR tier — an operator cost/DR decision; see docs/fiab/operations/disaster-recovery.md.')
@allowed([
  'Standard_ZRS'
  'Standard_GZRS'
  'Standard_GRS'
  'Standard_RAGZRS'
])
param storageSkuName string = 'Standard_ZRS'

@description('Deploy an Azure Stream Analytics job (Standard, created Stopped).')
param streamAnalyticsEnabled bool = false

@description('Stream Analytics starting streaming units (deploy-planner).')
@allowed([1, 3, 6, 12, 18, 24, 30, 36, 42, 48])
param streamAnalyticsStreamingUnits int = 3

@description('Deploy a single-kind Translator (CognitiveServices TextTranslation) account, Entra-only. Backs the TranslateText AI-enrichment pipeline activity (SVC-1).')
param translatorEnabled bool = false

@description('Deploy a single-kind Computer Vision (CognitiveServices ComputerVision) account, Entra-only.')
param visionServicesEnabled bool = false

@description('SSH public key (OpenSSH) for the deploy-planner VM admin user. Required to actually boot the VM; password auth is disabled.')
@secure()
param vmAdminSshPublicKey string = ''

@description('Deploy a Linux Virtual Machine (isolated VNet/subnet + NIC, NO public IP, SSH-key auth).')
param vmEnabled bool = false

@description('Virtual Machine size (deploy-planner). Burstable/general-purpose Linux sizes; Standard_B2s is a low-cost starter.')
@allowed(['Standard_B1s', 'Standard_B2s', 'Standard_B2ms', 'Standard_D2s_v5', 'Standard_D4s_v5', 'Standard_D8s_v5'])
param vmSize string = 'Standard_B2s'

@description('Deploy the Weave (Semantic Ontology) PostgreSQL + Apache AGE graph store in each DLZ. Backs Palantir-class ontology object/link/action instance write-back (the Ontology editor Objects / Write-back actions surfaces). Default on — Palantir-class ontology write-back requires the graph store. Set false to skip ~1 Burstable PG flexible server/DLZ.')
param weaveOntologyEnabled bool = true

// ---------- derived values (the main.bicep equivalents) ----------

var effectiveBoundary = (boundary == 'DoD' || boundary == 'IL5') ? 'IL5' : (boundary == 'GCC-High' ? 'GCC-High' : (boundary == 'GCC' ? 'GCC' : 'Commercial'))
var adminPlaneRgName = !empty(adminPlaneRgNameOverride) ? adminPlaneRgNameOverride : (!empty(string(hubCoordinates.?adminPlaneRgName ?? '')) ? string(hubCoordinates.adminPlaneRgName) : 'rg-csa-loom-admin-${location}')
var effectiveLoomEstateId = !empty(loomEstateId) ? loomEstateId : 'loom:${substring(subscription().subscriptionId, 0, 8)}:${adminPlaneRgName}'
var loomTags = union(complianceTags, { 'loom-estate-id': effectiveLoomEstateId })

var provisionAdx = adxEnabled
var provisionSynapse = loomSynapseEnabled
var provisionDatabricks = loomDatabricksEnabled
var provisionAdf = loomDataFactoryEnabled
var provisionConsoleCosmos = loomConsoleCosmosEnabled
var provisionEventHubs = loomEventHubEnabled
var provisionStreamAnalytics = loomStreamAnalyticsEnabled
var provisionAml = mlWorkspaceEnabled && !privateEstate && empty(existingAmlWorkspace)

// Hub values: the same shape main.bicep's `hub` var takes in its dlz-attach branch.
var hubKeyVaultId = string(hubCoordinates.?keyVaultId ?? '')
var hub = {
  hubVnetId: string(hubCoordinates.?hubVnetId ?? '')
  lawId: string(hubCoordinates.?lawId ?? '')
  appInsightsConnectionString: string(hubCoordinates.?appInsightsConnectionString ?? '')
  privateDnsZoneIds: (hubCoordinates.?privateDnsZoneIds ?? {})
  adxClusterPrincipalId: string(hubCoordinates.?adxClusterPrincipalId ?? '')
  consolePrincipalId: string(hubCoordinates.?consolePrincipalId ?? '')
  consoleUamiName: string(hubCoordinates.?consoleUamiName ?? '')
  consoleUamiAppId: string(hubCoordinates.?consoleUamiAppId ?? '')
  consoleUamiResourceId: string(hubCoordinates.?consoleUamiResourceId ?? '')
  activatorPrincipalId: string(hubCoordinates.?activatorPrincipalId ?? '')
  catalogEndpoint: string(hubCoordinates.?catalogEndpoint ?? '')
  aiServicesAccountName: string(hubCoordinates.?aiServicesAccountName ?? '')
}
var hubPrivateDnsZoneIds = hub.privateDnsZoneIds
var effHubLawId = hub.lawId

// Auto-generate a complexity-satisfying SHIR admin password when none is
// supplied, so loomSelfHostedIrEnabled=true provisions the VMSS on a stock
// deploy (a VMSS requires a local credential). Derived deterministically from
// resource ids — uniqueString returns 13 lowercase alphanumerics; toUpper +
// the literal suffix add upper/lower/digit/symbol classes for Windows policy.
// The VMSS is private + scale-to-0, so this is never an interactive login.
var effShirAdminPassword = !empty(shirAdminPassword)
  ? shirAdminPassword
  : '${toUpper(substring(uniqueString(subscription().subscriptionId, 'loom-shir'), 0, 9))}${substring(uniqueString(deployment().name, 'loom-shir-lower'), 0, 9)}!7xQ'

// #2642 — Azure Cache for Redis is retiring. Azure Managed Redis
// (Microsoft.Cache/redisEnterprise) is the successor.
//
// TIMELINE — REVISED BY MICROSOFT IN JULY 2026. Re-verified 2026-08-04 against
// https://learn.microsoft.com/azure/azure-cache-for-redis/cache-whats-new
// ("July 2026"): *"Microsoft is removing creation block timeline for Basic,
// Standard, and Premium tiers for ALL CLOUDS."* What survives is only:
//   2026-04-01  creation blocked for NEW customers — IN THE PUBLIC CLOUD ONLY
//   2028-10-01  all remaining Basic/Standard/Premium caches turned off
// The dates this comment used to carry — public/existing 2026-10-01, and the
// Azure Government pair 2026-10-01 (new) / 2027-04-01 (existing) — were
// WITHDRAWN by that update and are no longer operative. Do not reinstate them
// from a stale secondary source: the AVM `avm/res/cache/redis` README and
// several Advisor recommendation strings still print the old table.
//
// CONSEQUENCE FOR THIS DERIVATION: a from-scratch SOVEREIGN deploy on the
// classic provider is NOT blocked in 2026. The only hard date left for Gov is
// the 2028-10-01 turn-off, which is a migrate-before deadline, not a
// create-blocked-now one.
//
// AMR remains AZURE PUBLIC CLOUD ONLY (re-verified 2026-08-04):
//   "Azure Managed Redis is only available in the global Azure cloud"
//   https://learn.microsoft.com/azure/redis/planning-faq
//   "The Azure Redis Enterprise and Enterprise Flash tiers are available only
//    in the Public cloud"  (AMR *is* that redisEnterprise provider)
//   https://learn.microsoft.com/azure/azure-cache-for-redis/cache-planning-faq
// Microsoft Q&A, on Gov specifically: *"Azure Managed Redis is not available
// at this time, and there is no publicly announced ETA for when support will
// be introduced in Azure Government or other sovereign clouds."*
//   https://learn.microsoft.com/answers/a/12551338
//
// So the backend is DERIVED from the boundary rather than exposed as a new
// param (main.bicep is at the ARM 256-param ceiling): Commercial gets the
// forward path, every other boundary stays on the classic provider because the
// successor does not exist there. Written as an allowlist of ONE
// (`== 'Commercial'`) rather than a denylist of the three sovereign values on
// purpose: if the boundary @allowed list ever grows, an unrecognised boundary
// must fall to the universally-available classic provider, not to a
// Public-cloud-only one.
var redisBackend = boundary == 'Commercial' ? 'managed' : 'classic'

// Derive a valid Redis family + capacity for the chosen SKU (Premium uses the
// P family starting at capacity 1; Basic/Standard use the C family at 0).
// Applies only to the CLASSIC backend — see redisBackend below.
var redisIsPremium = redisSkuName == 'Premium'
var redisSkuFamily = redisIsPremium ? 'P' : 'C'
var redisSkuCapacity = redisIsPremium ? 1 : 0

// =====================================================================
// Resources (moved verbatim from main.bicep; `useSingleDlz` gate removed)
// =====================================================================

resource singleDlzRg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: 'rg-csa-loom-dlz-single-${location}'
  location: location
  tags: loomTags
}

// =====================================================================
// Data Landing Zone(s)
//
// Single-sub mode: 1 DLZ in same sub as Admin Plane
// Multi-sub mode:  per-DLZ subs, one module per element of dlzSubscriptionIds
// =====================================================================

// Single-sub: 1 DLZ in same sub
module singleDlz 'modules/landing-zone/main.bicep' = {
  name: 'dlz-single'
  scope: singleDlzRg
  params: {
    location: location
    boundary: effectiveBoundary
    domainName: 'default'
    containerPlatform: containerPlatform
    capacitySku: capacitySku
    adminPlaneHubVnetId: hub.hubVnetId
    adminPlaneLawId: hub.lawId
    adminPlaneAppInsightsConnectionString: hub.appInsightsConnectionString
    adminPlanePrivateDnsZoneIds: hubPrivateDnsZoneIds
    adminPlaneAdxClusterRgName: adminPlaneRgName
    adxEnabled: provisionAdx
    loomSynapseEnabled: provisionSynapse
    loomDatabricksEnabled: provisionDatabricks
    loomDataFactoryEnabled: provisionAdf
    loomSelfHostedIrEnabled: loomSelfHostedIrEnabled
    adxClusterPrincipalId: hub.adxClusterPrincipalId
    adminEntraGroupId: adminEntraGroupId
    activatorPrincipalId: hub.activatorPrincipalId
    consolePrincipalId: hub.consolePrincipalId
    consoleUamiName: hub.consoleUamiName
    consoleUamiAppId: hub.consoleUamiAppId
    synapseSqlPrivateDnsZoneId: string(hubPrivateDnsZoneIds.?synapseSql ?? '')
    adfPrivateDnsZoneId: string(hubPrivateDnsZoneIds.?adf ?? '')
    catalogEndpoint: hub.catalogEndpoint
    databricksUnityCatalogEnabled: databricksUnityCatalogEnabled
    databricksSqlWarehouseEnabled: databricksSqlWarehouseEnabled
    databricksAccountId: databricksAccountId
    databricksUcScriptUamiId: hub.consoleUamiResourceId
    privateEstate: privateEstate
    storageRequireCmk: storageRequireCmk
    powerBiSku: powerBiSku
    complianceTags: loomTags
    skipRoleGrants: skipRoleGrants
    consolePrincipalNeedsLifecycleWrite: consolePrincipalNeedsLifecycleWrite
    consolePrincipalNeedsCmkBind: consolePrincipalNeedsCmkBind
    shirAdminPassword: effShirAdminPassword
    recycleRetentionDays: recycleRetentionDays
    storageSkuName: storageSkuName
    enableBlobPitr: drConfig.?enableBlobPitr ?? true
    // CMK1 — Cosmos CMK-at-rest opt-in trio (drConfig bag; default OFF =
    // service-managed keys). Applies to the DLZ state account AND the
    // graph/vector accounts in this landing zone.
    cosmosRequireCmk: drConfig.?cosmosRequireCmk ?? false
    cosmosCmkKeyUri: drConfig.?cosmosCmkKeyUri ?? ''
    cosmosCmkIdentityId: drConfig.?cosmosCmkIdentityId ?? ''
    cosmosGraphVectorEnabled: cosmosGraphVectorEnabled
    weaveOntologyEnabled: weaveOntologyEnabled
    // 3449d — the Weave AGE store is a Microsoft.DBforPostgreSQL/flexibleServers
    // deploy, so the landing zone must see the same quota gate the admin plane
    // consults. Without this forward the module keeps its `= true` default and
    // the DLZ path re-arms the exact failure the admin-plane fix removed.
    postgresQuotaAvailable: postgresQuotaAvailable
    // RTI (Real-Time Intelligence) opt-out flags + existing-namespace reuse.
    // Single-sub: the Eventstream/Data Explorer navigators bind to this DLZ's
    // namespace, so reuse-an-existing skips provisioning here AND the admin-plane
    // env points at the reused namespace (existingEventHubNamespace below).
    loomEventHubEnabled: provisionEventHubs
    eventHubSpillNamespaceCount: eventHubSpillNamespaceCount
    provisionCosmos: provisionConsoleCosmos
    existingEventHubNamespaceName: existingEventHubNamespace
    enableStreamAnalytics: provisionStreamAnalytics
    // Service Bus + Event Grid navigators (queues/topics + custom topics). Both
    // default-on (opt-out). Single-sub binds the admin-plane env to these names.
    deployServiceBus: deployServiceBus
    deployEventGrid: deployEventGrid
  }
}

// F8 (Manage Policies) / T14 — let the Console UAMI assign container-scoped
// Storage Blob Data roles on the lake account when an access request is
// approved. Constrained RBAC-Administrator (data-plane roles only) — see the
// module header. Scoped to the DLZ RG where the storage account lives.
module singleDlzAccessPolicyRbac 'modules/admin-plane/access-policy-rbac.bicep' = {
  name: 'dlz-single-access-policy-rbac'
  scope: singleDlzRg
  params: {
    consolePrincipalId: hub.consolePrincipalId
    storageAccountName: singleDlz!.outputs.storageAccountName
    skipRoleGrants: skipRoleGrants
  }
}

// F16 (Notebook AI functions) — grant the DLZ Spark identities (Synapse
// workspace MSI + Databricks Access Connector MSI) Cognitive Services OpenAI
// User on the admin-plane AOAI account, so ai.summarize / classify / extract /
// translate / sentiment in a PySpark/pandas notebook cell can call AOAI. The
// AOAI account lives in the Admin Plane RG (deployed before the DLZ), so the
// grant is made here (orchestrator) at admin-plane scope, fed the Spark
// identities from the DLZ outputs. The module no-ops (its role assignments are
// guarded on !empty(aiServicesAccountName)) when admin-plane used an existing
// external AOAI account — the operator grants the role manually then.
module singleDlzAoaiSparkRbac 'modules/admin-plane/aoai-spark-rbac.bicep' = {
  name: 'dlz-single-aoai-spark-rbac'
  scope: resourceGroup(adminPlaneRgName)
  params: {
    aiServicesAccountName: hub.aiServicesAccountName
    synapseWorkspacePrincipalId: singleDlz!.outputs.synapseManagedIdentityPrincipalId
    databricksAccessConnectorPrincipalId: singleDlz!.outputs.databricksAccessConnectorPrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// Mirrored-database auto-bind (Snowflake): grant the DLZ Data Factory's MI
// "Key Vault Secrets User" on the admin-plane Loom Key Vault, so the linked
// service the Console auto-binds can dereference the Loom Connection secret
// instead of embedding it. Same orchestrator shape as the AOAI/Spark grant
// above and for the same reason: the vault is deployed by the admin plane
// (before the DLZ), so the factory principal only exists at this point.
module singleDlzAdfKeyVaultRbac 'modules/admin-plane/adf-keyvault-rbac.bicep' = if (!empty(hubKeyVaultId)) {
  name: 'dlz-single-adf-keyvault-rbac'
  scope: resourceGroup(adminPlaneRgName)
  params: {
    keyVaultName: last(split(hubKeyVaultId, '/'))
    dataFactoryPrincipalId: singleDlz!.outputs.adfFactoryPrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// Console UAMI at the Admin Plane RG + each DLZ RG, so one-click resource
// attaches can assign the apps UAMI its data-plane roles (see the module
// header for the exact allowed-role ABAC constraint). Shipped imperatively
// 2026-07-18; encoded here for from-scratch parity.
//
// COLLISION GATING (2026-08-07). ARM enforces uniqueness on the (scope,
// principalId, roleDefinitionId) TRIPLE, and workspace-rbac.bicep grants the
// SAME RBAC-Admin role to the SAME Console UAMI at `loomDlzRg` — which is
// `useSingleDlz ? singleDlzRg.name : adminPlaneRgName` (see the admin-plane
// params above). So exactly one of the two may exist per scope:
//
//   useSingleDlz = true  → workspaceRbac lands on singleDlzRg
//                          ⇒ admin RG is free  → deploy adminAppResourcesRbac
//                          ⇒ singleDlz RG taken → SKIP singleDlzAppResourcesRbac
//   useSingleDlz = false → workspaceRbac lands on adminPlaneRgName
//                          ⇒ admin RG taken    → SKIP adminAppResourcesRbac
//                          (per-domain DLZ RGs are untouched by workspaceRbac,
//                           so the multi-DLZ loop below still deploys)
//
// In every skipped case the roles are NOT lost — workspace-rbac.bicep carries
// them in its union ABAC condition. Before this gating the app-resources leaf
// failed RoleAssignmentExists on EVERY deploy in BOTH topologies; it only ever
// "worked" because the grant was created imperatively on 2026-07-18.
module adminAppResourcesRbac 'modules/admin-plane/app-resources-rbac.bicep' = {
  name: 'admin-app-resources-rbac'
  scope: resourceGroup(adminPlaneRgName)
  params: {
    consolePrincipalId: hub.consolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

var dpConsolePrincipalId = hub.consolePrincipalId

// 3449d — `postgresQuotaAvailable` is in the predicate for the same reason it
// gates every other flexibleServers consumer: `postgresEnabled` says the
// OPERATOR wants a Lakebase Postgres, it does not say the SUBSCRIPTION can
// create one. In a boundary whose bicepparam pins the quota gate false, opting
// in here WOULD produce the same ParameterOutOfRange 'Version' should be in: []
// hard-failure the Weave server produced — an empty permitted-version set that
// no postgresVersion value satisfies.
//
// "WOULD", not "did": `postgresEnabled` defaults false (see its param above) and
// NO shipped .bicepparam sets it, so no Gov deploy has ever opted in and that
// event has not been observed. The observed one is the Weave leaf —
// psql-loom-weave-default-*, GitHub Actions run 32019775757 (deploy-fiab-gcch,
// 2026-08-17). Stating an unobserved event in the past tense is the R7 shape
// this repo has already paid for.
//
// Skipping instead leaves LOOM_POSTGRES_HOST empty, which svc-postgres already
// reads as its honest gate (#2755). Commercial is unaffected:
// postgresQuotaAvailable defaults true and no shipped Commercial bicepparam sets
// it false.
module dpPostgres 'modules/deploy-planner/postgres.bicep' = if (postgresEnabled && postgresQuotaAvailable) {
  name: 'dp-postgres'
  scope: singleDlzRg
  params: {
    location: location
    postgresVersion: postgresVersion
    storageSizeGB: postgresStorageSizeGB
    entraAdminObjectId: dpConsolePrincipalId
    entraAdminName: hub.consoleUamiName
    complianceTags: loomTags
  }
}

module dpMysql 'modules/deploy-planner/mysql.bicep' = if (mysqlEnabled) {
  name: 'dp-mysql'
  scope: singleDlzRg
  params: {
    location: location
    mysqlVersion: mysqlVersion
    storageSizeGB: mysqlStorageSizeGB
    entraAdminObjectId: dpConsolePrincipalId
    entraAdminName: hub.consoleUamiName
    complianceTags: loomTags
  }
}

module dpRedis 'modules/deploy-planner/redis.bicep' = if (redisEnabled) {
  name: 'dp-redis'
  scope: singleDlzRg
  params: {
    location: location
    redisBackend: redisBackend
    skuName: redisSkuName
    skuFamily: redisSkuFamily
    skuCapacity: redisSkuCapacity
    consolePrincipalId: dpConsolePrincipalId
    complianceTags: loomTags
  }
}

module dpEventGrid 'modules/deploy-planner/event-grid.bicep' = if (eventGridEnabled && !privateEstate) {
  name: 'dp-eventgrid'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpServiceBus 'modules/deploy-planner/service-bus.bicep' = if (serviceBusEnabled) {
  name: 'dp-servicebus'
  scope: singleDlzRg
  params: {
    location: location
    skuName: serviceBusSkuName
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpSignalr 'modules/deploy-planner/signalr.bicep' = if (signalrEnabled) {
  name: 'dp-signalr'
  scope: singleDlzRg
  params: {
    location: location
    skuName: signalrSkuName
    skuCapacity: signalrSkuCapacity
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpStorageQueues 'modules/deploy-planner/storage-queues.bicep' = if (storageQueuesEnabled) {
  name: 'dp-storagequeues'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpAiServices 'modules/deploy-planner/cognitive-account.bicep' = if (aiServicesEnabled) {
  name: 'dp-aiservices'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'CognitiveServices'
    nameFragment: 'aiservices'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpDocIntel 'modules/deploy-planner/cognitive-account.bicep' = if (documentIntelligenceEnabled) {
  name: 'dp-docintel'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'FormRecognizer'
    nameFragment: 'docintel'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpContentSafety 'modules/deploy-planner/cognitive-account.bicep' = if (contentSafetyEnabled && !privateEstate) {
  name: 'dp-contentsafety'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'ContentSafety'
    nameFragment: 'contentsafety'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpAppService 'modules/deploy-planner/app-service.bicep' = if (appServiceEnabled) {
  name: 'dp-appservice'
  scope: singleDlzRg
  params: {
    location: location
    planSku: appServicePlanSku
    linuxFxVersion: appServiceLinuxFxVersion
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpFunctions 'modules/deploy-planner/functions.bicep' = if (functionsEnabled) {
  name: 'dp-functions'
  scope: singleDlzRg
  params: {
    location: location
    functionsWorkerRuntime: functionsWorkerRuntime
    linuxFxVersion: functionsLinuxFxVersion
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpContainerInstances 'modules/deploy-planner/container-instances.bicep' = if (containerInstancesEnabled) {
  name: 'dp-aci'
  scope: singleDlzRg
  params: {
    location: location
    cpuCores: containerInstancesCpuCores
    memoryInGB: containerInstancesMemoryInGB
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpStreamAnalytics 'modules/deploy-planner/stream-analytics.bicep' = if (streamAnalyticsEnabled) {
  name: 'dp-streamanalytics'
  scope: singleDlzRg
  params: {
    location: location
    startingStreamingUnits: streamAnalyticsStreamingUnits
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpDataFactory 'modules/deploy-planner/data-factory.bicep' = if (dataFactoryEnabled) {
  name: 'dp-datafactory'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpVm 'modules/deploy-planner/virtual-machine.bicep' = if (vmEnabled) {
  name: 'dp-vm'
  scope: singleDlzRg
  params: {
    location: location
    vmSize: vmSize
    adminSshPublicKey: vmAdminSshPublicKey
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpBatch 'modules/deploy-planner/batch.bicep' = if (batchEnabled && !privateEstate) {
  name: 'dp-batch'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpLogicApps 'modules/deploy-planner/logic-app.bicep' = if (logicAppsEnabled) {
  name: 'dp-logicapps'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpStaticWebApps 'modules/deploy-planner/static-web-app.bicep' = if (staticWebAppsEnabled) {
  name: 'dp-staticwebapps'
  scope: singleDlzRg
  params: {
    location: location
    skuName: staticWebAppsSkuName
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpCdn 'modules/deploy-planner/cdn.bicep' = if (cdnEnabled) {
  name: 'dp-cdn'
  scope: singleDlzRg
  params: {
    location: location
    skuName: cdnSkuName
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpLoadBalancer 'modules/deploy-planner/load-balancer.bicep' = if (loadBalancerEnabled) {
  name: 'dp-loadbalancer'
  scope: singleDlzRg
  params: {
    location: location
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpFirewall 'modules/deploy-planner/firewall.bicep' = if (firewallEnabled) {
  name: 'dp-firewall'
  scope: singleDlzRg
  params: {
    location: location
    firewallTier: firewallTier
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpVision 'modules/deploy-planner/cognitive-account.bicep' = if (visionServicesEnabled) {
  name: 'dp-vision'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'ComputerVision'
    nameFragment: 'vision'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpSpeech 'modules/deploy-planner/cognitive-account.bicep' = if (speechServicesEnabled) {
  name: 'dp-speech'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'SpeechServices'
    nameFragment: 'speech'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpLanguage 'modules/deploy-planner/cognitive-account.bicep' = if (languageServicesEnabled) {
  name: 'dp-language'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'TextAnalytics'
    nameFragment: 'language'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

// SVC-1 — Translator (TextTranslation) account backing the TranslateText
// AI-enrichment pipeline activity. Console UAMI granted Cognitive Services User.
module dpTranslator 'modules/deploy-planner/cognitive-account.bicep' = if (translatorEnabled) {
  name: 'dp-translator'
  scope: singleDlzRg
  params: {
    location: location
    kind: 'TextTranslation'
    nameFragment: 'translator'
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
  }
}

module dpMlWorkspace 'modules/deploy-planner/ml-workspace.bicep' = if (provisionAml) {
  name: 'dp-mlworkspace'
  scope: singleDlzRg
  params: {
    location: location
    richDisplayComputeVmSize: mlComputeVmSize
    mlComputeIdleTtl: mlComputeIdleTtl
    consolePrincipalId: dpConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: loomTags
    // Route AML workspace diagnostics (AmlComputeJobEvent / AmlComputeClusterEvent /
    // Spark job telemetry) to the central Loom LAW — universal Spark telemetry.
    // Empty in dlz-attach with no hub LAW coordinate → diag skipped honestly.
    workspaceId: effHubLawId
  }
}

// Subscription-scoped deploy-planner toggles. Defender pricings + Azure Policy
// assignments are subscription resources, so these modules deploy at sub scope.
module dpDefenderCloud 'modules/deploy-planner/defender-cloud.bicep' = if (defenderCloudEnabled) {
  name: 'dp-defendercloud'
  scope: subscription()
}

module dpPolicy 'modules/deploy-planner/policy-assignment.bicep' = if (policyEnabled) {
  name: 'dp-policy'
  scope: subscription()
}
