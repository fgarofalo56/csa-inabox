// CSA Loom — Admin Plane orchestrator
// Deployment scope: resource group (rg-csa-loom-admin-<region>)

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Cloud boundary (Commercial / GCC / GCC-High / IL5)')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

// Allow App Insights telemetry ingestion over the public endpoint. Keep true
// unless an Azure Monitor Private Link Scope is separately provisioned to carry
// ingestion privately — disabling it without an AMPLS silently drops all custom
// events (copilot.usage etc.) and breaks the /admin Copilot usage panel.
// Forwarded to monitoring.bicep. Declared as a `var` (not a `param`) to keep
// admin-plane/main.bicep under the hard ARM 256-parameter cap — it was
// default-only (never set in any *.bicepparam), so this is behavior-preserving.
// A boundary that provisions an AMPLS should set publicIngestionEnabled=false in
// monitoring.bicep directly.
var monitorPublicIngestionEnabled = true

@description('AZURE_CLOUD two-value discriminator. When non-empty, overrides the AZURE_CLOUD env var regardless of boundary. Commercial / GCC deployments pass AzureCloud; GCC-High / IL5 deployments pass AzureUSGovernment. When empty (default), AZURE_CLOUD is derived from boundary (GCC-High|IL5 → AzureUSGovernment; otherwise AzureCloud).')
@allowed(['', 'AzureCloud', 'AzureUSGovernment'])
param loomAzureCloud string = ''

@description('Container platform — containerApps or aks')
@allowed(['containerApps', 'aks'])
param containerPlatform string

@description('Optional registry/host prefix MCP catalog images are mirrored to (e.g. an ACR login server for air-gapped boundaries). Empty pulls from the upstream Docker MCP catalog / mcr.microsoft.com. Read by lib/azure/mcp-catalog.ts resolveCatalogImage().')
param loomMcpCatalogRegistry string = ''

// functionsHostSku (reserved for v3.x) was removed from this module: it was an
// unused pass-through and admin-plane/main.bicep had hit the 256-parameter
// Bicep/ARM limit (max-params Error). The parent main.bicep still declares it
// for forward-compat; the Functions host wiring will re-introduce it here when
// that work lands.

@description('APIM SKU')
param apimSku string

@description('Seed a self-contained sample API + product + active subscription in the Loom-provisioned APIM so the API Marketplace Try console + curl samples work out of the box. Ignored for BYO-APIM (existingApimName).')
param seedSampleApi bool = true

@description('Catalog primary')
param catalogPrimary string

// capacitySku (reserved for v3.x) and agentOrchestrator were removed from this
// module: both were unused pass-throughs here (capacitySku's live consumers are
// the landing-zone + capacity modules; agentOrchestrator's behavior is driven by
// copilotMafEnabled + the Setup Orchestrator's dedicated module — the parent
// main.bicep still declares them for the .bicepparam contract). Removing them
// from admin-plane keeps the module under the 256-parameter Bicep/ARM limit.

@description('Foundry portal enabled')
param foundryPortalEnabled bool

@description('Defender for Cloud AI Threat Protection enabled')
param defenderForAIEnabled bool

@description('Purview Data Map enabled')
param purviewEnabled bool

@description('Atlas on AKS enabled (IL5 only)')
param atlasOnAksEnabled bool

@description('Wire LOOM_DATABRICKS_HOSTNAMES into the console for Unity Catalog federation')
param databricksUnityCatalogEnabled bool = false

@description('Optional Databricks SQL warehouse id used to read Unity Catalog system-table lineage (system.access.table_lineage). Empty = the unified-lineage service falls back to the REST lineage-tracking preview. Requires the Loom UAMI to have USE SCHEMA + SELECT on system.access in the metastore.')
param loomDatabricksLineageWarehouseId string = ''

@description('Notebook per-cell execution backend (F16). Azure-native default is Synapse Spark Livy. Set to "databricks" to opt into the Databricks Execution Context API, or "aml-ci" to execute against an Azure ML Compute-Instance Jupyter kernel (listNotebookAccessToken → Jupyter contents + kernel WebSocket; reuses LOOM_AML_*/LOOM_FOUNDRY_* + LOOM_SUBSCRIPTION_ID, no new vars). Must NOT be "databricks" at IL5.')
@allowed(['', 'synapse', 'databricks', 'aml-ci'])
param loomNotebookBackend string = ''

@description('DQ data-profiling monitor REST surface (governance/data-quality Monitors tab). Empty or "data-quality" uses the GA /api/data-quality/v1/monitors API (keyed by table UUID — default). "legacy" forces the deprecated quality_monitors surface for sovereign regions where the GA API is not yet enabled. No new resource/role.')
@allowed(['', 'data-quality', 'legacy'])
param loomDbxDqMonitorApi string = ''

@description('Power Apps canvas web-player base for the in-Loom Play/embed + Studio tabs. Empty = code default https://apps.powerapps.com (Commercial). Sovereign clouds override: GCC/GCC-High = https://apps.gov.powerapps.us; DoD/IL5 = https://apps.appsplatform.us.')
param powerAppsPlayerBase string = ''

@description('Power Platform BAP admin control-plane base (environments lifecycle). Empty = code default https://api.bap.microsoft.com (Commercial). Sovereign: GCC = https://gov.api.bap.microsoft.com; GCC-High = https://high.api.bap.microsoft.us; DoD = https://api.bap.appsplatform.us.')
param powerPlatformBapBase string = ''

@description('Power Apps control-plane base (apps/connections/connectors admin). Empty = code default https://api.powerapps.com (Commercial). Sovereign: GCC = https://gov.api.powerapps.us; GCC-High = https://high.api.powerapps.us; DoD = https://api.apps.appsplatform.us.')
param powerPlatformPowerAppsBase string = ''

@description('Power Automate (Flow) control-plane base (flows admin/run). Empty = code default https://api.flow.microsoft.com (Commercial). Sovereign: GCC = https://gov.api.flow.microsoft.us; GCC-High = https://high.api.flow.microsoft.us; DoD = https://api.flow.appsplatform.us.')
param powerPlatformFlowBase string = ''

@description('Cloud authorization tier (e.g. "IL5"). When IL5, the notebook editor blocks the Databricks opt-in (Databricks Gov is not IL5-authorized) and falls back to Synapse Livy.')
param loomCloudTier string = ''

@description('Enable rich display() visualization for notebook cells (F-DS). When true, the BFF injects the ai-display.py helper as Livy session statement 0 so display(df) renders the Loom interactive grid + chart recommendations. Azure-native (Synapse Spark) — no Fabric dependency. When false/unset, display(df) falls back to the kernel built-in table.')
param loomRichDisplay bool = true

@description('Maximum rows sampled for the display() rich visualization grid + client-side chart aggregation (full-dataset aggregation still fires a real Spark job). Default 5000.')
@minValue(100)
@maxValue(20000)
param loomDisplaySampleRows int = 5000

// openaiLocation / openaiEmbeddingsLocation / openaiChatModel /
// openaiEmbeddingsModel (all reserved for v3.x) were removed from this module:
// they were unused pass-throughs here (explicit deployment-name pinning lives
// in ai-foundry.bicep today, fed from the parent main.bicep). Dropping them
// keeps admin-plane/main.bicep under the 256-parameter Bicep/ARM limit
// (max-params Error) so every boundary can deploy.

@description('Key Vault Premium HSM isolated (IL5)')
param keyVaultHsmIsolated bool

@description('Grant the Console UAMI "Key Vault Crypto Service Encryption User" on the admin-plane Key Vault for Customer-Managed Keys (F14). Also drives LOOM_KEY_VAULT_ID / LOOM_UAMI_RESOURCE_ID env wiring. Off by default.')
param consolePrincipalNeedsCmkBind bool = false

@description('Admin Entra group object ID')
param adminEntraGroupId string

@description('Hub VNet CIDR')
param hubVnetCidr string

@description('Compliance tags')
param complianceTags object

// #3922 / #4255 — ESTATE IDENTITY, READ BACK OUT OF THE TAG BAG.
//
// See the long-form note at the `loomEstateId` param in
// platform/fiab/bicep/main.bicep for why this exists and why the value format
// is not a free choice.
//
// The parent folds `loom-estate-id` into the `complianceTags` bag it passes
// here (`var loomTags`), so every resource reached from this module already
// carries the tag with no further threading. This line supplies the OTHER half
// — the Console's `LOOM_ESTATE_ID` — and it READS THE VALUE OUT OF THE SAME BAG
// rather than taking it as a second parameter.
//
// THAT IS THE POINT, not a saving. A parameter would let the tag and the env
// drift apart, and a drift between them does not error: it silently resolves
// ZERO owned resources, which reads exactly like the unstamped estate this
// change fixes. Reading the bag makes them the same string by construction.
// (It also costs no ARM parameter, which matters — this module sits at 240 of
// the 256 cap, per scripts/ci/check-bicep-param-cap.mjs.)
//
// The fallback covers a caller that passes a bag without the key (a hand-run
// `az deployment group create` against this module alone). It is the SAME
// `loom:<sub8>:<rg>` algorithm `lib/estate/pause-orchestrator.ts`'s
// `resolveEstateId()` applies — and here `subscription().subscriptionId` /
// `resourceGroup().name` are LITERALLY the expressions emitted below as
// `LOOM_SUBSCRIPTION_ID` / `LOOM_ADMIN_RG`, so the fallback agrees with the
// reader by construction rather than by matching comments.
var effectiveLoomEstateId = string(complianceTags[?'loom-estate-id'] ?? 'loom:${substring(subscription().subscriptionId, 0, 8)}:${resourceGroup().name}')

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('#5764: mount the loom-mcp and loom-airflow Azure Files shares with the Container Apps environment managed identity (SMB OAuth, managedEnvironments/storages 2026-03-02-preview). Default true only in AzureCloud, where that API is measured available. False deploys the previous account-key mounts unchanged. The gcc-high param file sets it true; gcc, il5 and dod set it false (#5792).')
param acaStorageIdentityMounts bool = environment().name == 'AzureCloud'

@description('Soft-delete retention days for ADLS Gen2 recovery — surfaced to the Console as LOOM_RECYCLE_RETENTION_DAYS (OneLake Recycle bin restore window). Must match the storage account deleteRetentionPolicy. 1–365. Default 30.')
@minValue(1)
@maxValue(365)
param recycleRetentionDays int = 30

@description('Deploy the Loom apps (Console, MCP, Orchestrator, Copilot, Activator, Mirroring, Direct-Lake Shim). Requires the container images to exist in ACR first — set false on initial provision, then true after images are built + pushed (PRP-16).')
param deployAppsEnabled bool = false

@description('Deploy AI Foundry Hub. Requires explicit storage-account strategy; default off so initial provision succeeds before operator picks Hub strategy.')
param aiFoundryEnabled bool = false

@description('Deploy Azure AI Content Safety (Microsoft.CognitiveServices/accounts kind=ContentSafety, S0) in the admin-plane RG and wire LOOM_CONTENT_SAFETY_ENDPOINT so every copilot persona routes prompts + completions through Prompt Shields + harm moderation. ON BY DEFAULT (opt-out, per default-on/opt-out). Available in Commercial, GCC (Commercial Azure endpoints), and GCC-High (USGovArizona / USGovVirginia). Set false at DoD (US DoD Central/East) — those regions do not offer a dedicated Content Safety account; the Console then falls back to the multi-service AIServices /contentsafety data plane (LOOM_CONTENT_SAFETY_ENDPOINT derives from the Foundry AIServices endpoint) and only honest-gates when no Foundry account is deployed either.')
param contentSafetyEnabled bool = true

@description('Deploy the dedicated AI Foundry Agent Service account (aifndry-loom-<location>) with the loom-agents project + chat/embedding model deployments. Backs LOOM_FOUNDRY_PROJECT_ENDPOINT / LOOM_AOAI_* for the Agent Service. ON BY DEFAULT (opt-out). Independent of aiFoundryEnabled. This is the CAPABILITY / BIND flag: it stays TRUE when the operator ADOPTS an existing AOAI/Foundry account, so the Console env still binds to AOAI. Creation of a NEW account is governed separately by provisionAgentFoundry.')
param agentFoundryEnabled bool = true

@description('CREATE half of adopt-or-create for the Foundry Agent Service account. Passed from main.bicep as `provisionAgentFoundry` (= agentFoundryEnabled && adoptMode(adopt, "foundry") == "create"), so an "adopt" or "skip" pick suppresses the NEW account WITHOUT collapsing "the operator brought their own AOAI" into "AOAI is off". Default true: a caller that does not pass it provisions exactly as before. See `var agentFoundryCreate` below — every read of agentFoundry!.outputs is gated on that var, never on agentFoundryEnabled, because a module output can only be read when the module actually deployed.')
param provisionAgentFoundry bool = true

@description('Inline-completion (ghost text) AOAI deployment name for notebook/SQL code cells (LOOM_AOAI_COMPLETION_DEPLOYMENT). Empty = ghost text uses the chat deployment (LOOM_AOAI_DEPLOYMENT). Set to a dedicated gpt-4o-mini slot for lower latency without consuming chat quota. Leave empty in GCC-High / IL5 regions where the model is unavailable — the Console route falls back to the chat deployment.')
param loomAoaiCompletionDeployment string = ''

// OPT-IN. Vision-capable AOAI deployment name for multimodal AI columns
// (LOOM_AOAI_VISION_DEPLOYMENT) — the G2 "Add AI column" image/document input
// path (summarize/classify/extract over an image URL). Empty = text-only AI
// columns; the /api/ai-functions/table route honest-gates multimodal requests
// with the exact env var to set. Wired into the Console env below so the setting
// is bicep-synced; the operator sets the real vision-deployment name on the
// running Console app (or leaves it empty in GCC-High / IL5 regions lacking a
// vision model). Declared as a `var` rather than a `param` because
// admin-plane/main.bicep is at Bicep's hard 256-parameter ceiling.
var loomAoaiVisionDeployment = ''

// ═══════════════════════════════════════════════════════════════════════════
// R0 (loom-next-level) — config-object (bag) params.
// This module hit the ARM 256-`param` hard cap on 2026-07-22. RULE: new
// deploy-time settings land as properties on one of the typed bags below (or
// a nested-module param) — NEVER as a new top-level `param`. Headroom is
// enforced by scripts/ci/check-bicep-param-cap.mjs (warn ≥240, fail ≥250).
// Every bag property keeps its former top-level param name, and the shim
// `var`s below preserve the former defaults verbatim — body references and
// deployed values are unchanged (what-if: NoChange).
// ═══════════════════════════════════════════════════════════════════════════

type functionAppsConfigT = {
  @description('Deploy the label-propagation timer Function (F15) — polls the Loom Cosmos lineage graph and writes sensitivity-label downstream propagation state. Defaults on; a no-op without a Cosmos account.')
  labelPropagationEnabled: bool?

  @description('NCRONTAB schedule for the label-propagation timer (6-field). Default every 15 minutes.')
  labelPropagationCron: string?

  @description('NCRONTAB schedule (6-field) for the report-subscriptions timer tick. Default every 15 minutes so per-subscription schedules fire close to their intended time.')
  reportSubscriptionsCron: string?

  @description('Deploy the secret-expiry monitor (S1) as an in-VNet scheduled Container App Job — inventories the MSAL app registration passwordCredentials + tracked Key Vault secrets, computes days-to-expiry, and fires the shared loom-default-alerts action group + a dedup GitHub issue at the 60/30/7-day thresholds (prevention for the 2026-07-19 expired-MSAL-secret sign-in outage class). Default ON. B-FN (2026-07-27): this was a Y1 Function; Y1 is structurally broken on this estate, so it now rides the ACA-job pattern.')
  secretExpiryEnabled: bool?

  @description('Schedule cron for the secret-expiry tick — STANDARD 5-FIELD, UTC (Container Apps jobs; B-FN replaced the 6-field NCRONTAB the retired Y1 Function used). Default daily 06:00 UTC.')
  secretExpiryCron: string?

  @description('Days-to-expiry OUTER warning threshold (LOOM_SECRET_EXPIRY_WARN_DAYS). Inner 30/7-day bands are fixed. Default 60.')
  secretExpiryWarnDays: int?

  @description('Deploy the copilot-evaluator (loom-next-level E2) as an in-VNet MANUAL-trigger Container App Job (no schedule of its own; copilot-quality-evals.yml is the one scheduler, #5691) — Copilot quality evals (retrieval hit-rate/MRR + capped LLM-judge grounding) over the E1 golden sets, written to Cosmos loom-copilot-evals. Default ON (~$0 idle scale-to-zero job; judge token spend is capped/day); a no-op without a Cosmos account. B-FN (2026-07-27): this was a Y1 Function; Y1 is structurally broken on this estate, so it now rides the ACA-job pattern.')
  copilotEvaluatorEnabled: bool?

  @description('DEDICATED judge deployment name (LOOM_COPILOT_EVAL_JUDGE_DEPLOYMENT) to isolate judge TPM from production Copilot quota. Empty → the job falls back strong → mini → default at runtime.')
  copilotEvalJudgeDeployment: string?

  @description('Daily LLM-judge call cap for the copilot-evaluator (round-3 F1). Over cap → retrieval-only scoring, judge scores marked deferred.')
  copilotEvalJudgeDailyCap: int?

  @description('Deploy the access-governance sweeper (C17) as three in-VNet scheduled Container App Jobs — expiry auto-revoke, review-campaign close, and Entra group reconcile. Default ON. This capability previously had NO deploy at all: the Y1 Function that was supposed to drive it was absent from platform bicep and its LOOM_SWEEPER_TOKEN was set nowhere, so expiry auto-revoke was admin-button-only and expired access stayed live. Turning this OFF restores that broken state — only do so deliberately.')
  accessSweeperEnabled: bool?

  @description('Schedule cron for the EXPIRY auto-revoke sweep — STANDARD 5-FIELD, UTC (Container Apps jobs; the retired Y1 Function used a 6-field NCRONTAB). Default every 15 minutes, matching the retired timer.')
  accessSweepCron: string?

  @description('Schedule cron for the REVIEW-CAMPAIGN close sweep (AG-7) — standard 5-field, UTC. Default hourly at :05, matching the retired timer.')
  accessReviewSweepCron: string?

  @description('Schedule cron for the Entra GROUP-SYNC reconcile (AG-9) — standard 5-field, UTC. Default hourly at :25, matching the retired timer. The pass no-ops honestly when LOOM_GRAPH_GROUP_SYNC_ENABLED is off.')
  accessGroupSyncCron: string?

  @description('Drive the Spark warm-pool heartbeat (#3226) from an in-VNet scheduled Container App Job instead of a GitHub Actions schedule. Default ON, but the job only deploys when the warm pool is ALSO enabled (root param sparkPoolEnabled) — with the pool off there is nothing to warm, so no job is created and no cost is incurred. The GitHub `schedule:` this replaces declared */5 and MEASURED a 56.9-min median gap over 200 runs (7.19% delivery), so it never once beat the 15-min idle TTL. Set false only to deliberately return to a heartbeat-less warm pool, which decays cold within 15 minutes.')
  sparkKeepWarmEnabled: bool?

  @description('Schedule cron for the Spark warm-pool heartbeat — STANDARD 5-FIELD, UTC (Container Apps jobs). Default every 5 minutes: it must stay comfortably under BOTH the warm-session idle TTL (LOOM_SPARK_POOL_IDLE_TTL, default 900s) and the Spark pool autoPause delay (default 15 min), and */5 gives 3x margin.')
  sparkKeepWarmCron: string?
}

@description('Scheduled/background Function-app settings bag (R0). Existing label-propagation + report-subscription cron settings live here; future per-Function enable/cron/settings (E2 copilot-evaluator, C3 cost-anomaly, L3 lineage-ingest, S1 secret-expiry) add properties to functionAppsConfigT — never a new top-level param.')
param functionAppsConfig functionAppsConfigT = {}

type adxConfigT = {
  @description('ADX cluster SKU. Dev(No SLA) SKUs are ~$140/mo and are COMMERCIAL-ONLY — Azure Government offers no Dev/Basic-tier ADX SKU in usgovvirginia or usgovarizona (MEASURED 2026-08-27, gov-adx-sku-probe run 33120409251). The six Standard_E*as_v5 / E80ids_v4 entries are the intersection of what both Gov regions offer. Standard tier has a 2-node minimum, so a Gov cluster costs two instances, not one (#4141, #4072).')
  adxSkuName: ('Dev(No SLA)_Standard_E2a_v4' | 'Dev(No SLA)_Standard_D11_v2' | 'Standard_E2a_v4' | 'Standard_E4a_v4' | 'Standard_E8a_v4' | 'Standard_E16a_v4' | 'Standard_E2ads_v5' | 'Standard_E4ads_v5' | 'Standard_E8as_v5+1TB_PS' | 'Standard_E8as_v5+2TB_PS' | 'Standard_E16as_v5+3TB_PS' | 'Standard_E16as_v5+4TB_PS' | 'Standard_E80ids_v4' | 'Standard_E80ids_v4+32TB_PS' | 'Standard_L8as_v3')?

  @description('Explicit ADX cluster name (4-22 chars, lowercase letters, digits and hyphens). Unset = the derived name adx-csa-loom-<6 hex of the subscription id>. Needed when a deleted cluster\'s name is still reserved (Gov run 42106150785: InvalidClusterName "already taken" about 20 hours after the delete). A landing zone attaching to this cluster must be given the same name (LOOM_ADMIN_ADX_CLUSTER / adminPlaneAdxClusterName).')
  @minLength(4)
  @maxLength(22)
  adxClusterName: string?

  @description('Region for the ADX cluster. Unset = the hub location. Gov run 42157975744: a fresh Standard_L8as_v3 cluster in usgovvirginia was refused (InsufficientResourcesForSubscription, "no available resources for the cluster"), so GCC-High places it in usgovarizona. ADX has no private endpoint in this topology, so there is no subnet region to match; endpoints come from the cluster outputs.')
  adxLocation: string?

  @description('Enable ADX optimized auto-scale. Requires a Standard-tier adxSkuName (Basic/Dev SKUs reject it).')
  adxEnableOptimizedAutoscale: bool?

  @description('ADX optimized auto-scale minimum instance count.')
  @minValue(2)
  @maxValue(1000)
  adxAutoscaleMinimum: int?

  @description('ADX optimized auto-scale maximum instance count.')
  @minValue(2)
  @maxValue(1000)
  adxAutoscaleMaximum: int?

  @description('Extra ADX leader clusters a Loom KQL database may follow, as full resource ids. Unset = only clusters in the Loom Kusto subscription + resource group (app/api/items/_lib/follower-attach.ts). Delivered to the console as LOOM_KUSTO_FOLLOWER_LEADERS (comma-separated).')
  adxFollowerLeaders: string[]?
}

@description('ADX cluster tuning bag (R0) — SKU + optimized-autoscale settings for the shared admin-plane ADX cluster (adxEnabled).')
param adxConfig adxConfigT = {}

type aasConfigT = {
  @description('AAS SKU (Standard tier). S1 (~$160/mo) is the minimum that supports the data-plane refresh REST API with a service-principal admin. S0 is the cheapest Standard SKU. S8v2 / S9v2 are the v2 high-QPU SKUs (the legacy S8 / S9 are excluded — not available in many regions).')
  aasSkuName: ('S0' | 'S1' | 'S2' | 'S4' | 'S8v2' | 'S9v2')?

  @description('Reuse an existing AAS server name instead of provisioning one (any RG). When set, the module is skipped and LOOM_AAS_SERVER_NAME points at it.')
  existingAasServerName: string?

  @description('Region of a reused existing AAS server (existingAasServerName). Empty defaults to the deployment location.')
  existingAasServerRegion: string?

  @description('OPTIONAL Azure Analysis Services XMLA endpoint backing the semantic-model Model view XMLA write path (azure-native, no Fabric). Wire from the DLZ aas.bicep xmlaEndpoint output (enableAas=true). Empty by default — the Loom-native Cosmos backend works without it.')
  loomAasXmlaEndpoint: string?

  @description('AAS / Power BI Premium service-principal object id — granted Storage Blob Data Reader on the DLZ ADLS account so the warm-cache model can read Delta Parquet. Empty skips that grant (the shim UAMI grant still applies).')
  loomAasMiPrincipalId: string?

  @description('Azure region of the AAS server (e.g. eastus2). Used by the DirectQuery source binder; falls back to the deployment location.')
  loomAasRegion: string?

  @description('Azure Analysis Services SKU when loomSemanticBackend=analysis-services. Standard tier only — S0 is the cheapest Standard SKU and is broadly available. Developer (D1) and Basic (B1/B2) tiers are excluded because they are not offered in many regions (centralus exposes only S0, S1, S2, S4, S8v2, S9v2). AAS is Commercial/GCC only — never deployed at GCC-High / IL5 (the orchestrator guards on boundary).')
  loomAasSku: ('S0' | 'S1' | 'S2' | 'S4' | 'S8v2' | 'S9v2')?

  @description('Pre-existing AAS server URL (asazure://<region>.asazure.windows.net/<name>) to wire as LOOM_AAS_SERVER_URL instead of deploying a new server. Leave empty to let analysis-services.bicep create one (requires loomSemanticBackend=analysis-services on a Commercial/GCC boundary). Power BI Premium XMLA users set LOOM_POWERBI_XMLA_ENDPOINT directly instead.')
  loomAasServerUrl: string?

  @description('Resource group hosting the AAS server (used only for the ARM server picker). Empty falls back to the Console UAMI default scope.')
  loomAasResourceGroup: string?

  @description('Service-principal client id (appId) made an AAS server admin for data-plane XMLA (RLS/OLS role authoring via LOOM_AAS_CLIENT_ID/SECRET). Empty = the Console UAMI is the sole AAS admin (composite-model path). Store the SPN secret in Key Vault and wire LOOM_AAS_CLIENT_SECRET as a secretRef.')
  aasSpnClientId: string?

  @description('Azure Analysis Services server URI for the OPT-IN tabular backend (only used when loomSemanticBackend = "analysis-services"). Accepted forms: asazure://<region>.asazure.windows.net/<server> OR an https XMLA URL. Leave empty (default) for loom-native — no AAS dependency. NOTE: Azure Analysis Services is NOT available in Azure Government (GCC-High / IL5 / DoD); leave empty there.')
  loomAasServer: string?

  @description('Azure Analysis Services model/database name (only used when loomAasServer is set). The Console UAMI must have at least Reader on the AAS server resource.')
  loomAasDatabase: string?

  @description('Azure Analysis Services tabular model (database) name to refresh after the Power Query ingest lands Delta. Empty = AAS refresh gated.')
  loomAasModel: string?
}

@description('Azure Analysis Services settings bag (R0) — SKU/reuse/XMLA/SPN settings for the AAS semantic-model backend (aasEnabled / loomSemanticBackend).')
param aasConfig aasConfigT = {}

type eventsConfigT = {
  @description('Loom Event Hubs resource group. Empty defaults to LOOM_DLZ_RG.')
  loomEventHubRg: string?

  @description('Loom Event Hubs subscription ID. Empty defaults to LOOM_SUBSCRIPTION_ID.')
  loomEventHubSub: string?

  @description('Optional storage account ARM resource ID to pre-fill the Event Hubs navigator Capture form (LOOM_EVENTHUB_CAPTURE_STORAGE_ID). Capture is configured per-hub at runtime; empty leaves the form blank. The Console UAMI needs Storage Blob Data Contributor on this account for Capture writes.')
  loomEventHubCaptureStorageId: string?

  @description('Optional blob container / ADLS filesystem name to pre-fill the Event Hubs navigator Capture form (LOOM_EVENTHUB_CAPTURE_CONTAINER). Only meaningful when loomEventHubCaptureStorageId is set.')
  loomEventHubCaptureContainer: string?

  @description('Event Hubs Schema Registry schema group name for server-side Avro compatibility enforcement of event-schema-set registrations. When set, the console delegates schema registration to EH Schema Registry (data-plane PUT) and the service enforces compatibility on PUT. Leave empty to use the in-process Avro validator (the Azure-native default; no Fabric, no extra infra). Live default: loom-schemas, created by modules/landing-zone/eventhubs.bicep.')
  loomEhSchemaGroup: string?

  @description('Business Events — Event Grid custom-topic resource group for the /business-events publishing surface. Empty defaults to LOOM_DLZ_RG.')
  loomEventGridRg: string?

  @description('Business Events — Event Grid custom-topic subscription ID. Empty defaults to LOOM_SUBSCRIPTION_ID.')
  loomEventGridSub: string?

  @description('Business Events — default Event Grid custom-topic name governed events publish to. Created by modules/landing-zone/eventgrid-business.bicep. Live default: loom-business-events.')
  loomEventGridBusinessTopic: string?

  @description('Business Events — default Event Hub entity the durable channel publishes governed events to (LOOM_EVENTHUB_BUSINESS_HUB). Empty uses loom-telemetry.')
  loomEventHubBusinessHub: string?

  @description('Enable the Event Hubs Data Explorer "View / Peek events" AMQP receive path (LOOM_EVENTHUB_RECEIVE_ENABLED). Default on (opt-out) — the @azure/event-hubs SDK is bundled in the Console image and loaded lazily only on the receive path; the Console UAMI Data Owner role covers receive. Set false to leave View events honestly dependency-gated.')
  loomEventHubReceiveEnabled: bool?

  @description('Business Events — Cosmos container holding the governed event-type registry (LOOM_BUSINESS_EVENTS_CONTAINER). Created on first write by business-events-store.ts. Live default: business-event-types.')
  loomBusinessEventsContainer: string?
}

@description('Event Hubs / Event Grid / business-events settings bag (R0) — RG/sub overrides, Capture pre-fill, schema-registry group, business-events topics.')
param eventsConfig eventsConfigT = {}

type observabilityConfigT = {
  @description('Deploy the security guard (modules/security), the job that stops Loom when one of its own identities acts like an intruder. Default true. securityGuardMode and securityGuardSecretLimit are read by the root template.')
  securityGuardEnabled: bool?

  @description('Extra mail address on the default action group, besides the subscription owners. LOOM_ALERT_EMAIL.')
  alertEmail: string?

  @description('Deploy the V1 scheduled synthetic-journey monitor (loom-synthetic-monitor Container App Job — six real journeys incl. the TRUE MSAL login probe, every 15 min, in-VNet). Default ON (opt-out) per loom_default_on_opt_out; only honored on containerApps + deployAppsEnabled (the loom-uat image carries the specs).')
  syntheticMonitorEnabled: bool?

  @description('API Gateway Plane W1-2 - enable the GatewayLlmLogs APIM diagnostic category. Set per boundary from the W0-9 measurement: true on Commercial, false on GCC-High (category absent) and on IL5 / GCC / DoD (unmeasured). Unset = false.')
  apiplaneLlmLogs: bool?

  @description('APIM Wave C - unit count for the Loom-provisioned APIM (apim.bicep capacity, 1-10). Unset = 1, the deployed state on every boundary. Raising it is a spend decision: PremiumV2 and classic Premium bill per unit. A DEcrease on a deployed instance is a service-side scale-in. Ignored for BYO-APIM (existingApimName).')
  apimCapacity: int?

  @description('Cron for the synthetic-journey runs. Default every 15 minutes.')
  syntheticMonitorCron: string?

  @description('This estate keeps its dedicated SQL pool paused when nobody uses it. The synthetic monitor then reports a paused pool as a known limit, not a failure. Default false.')
  sqlPoolPausesWhenIdle: bool?

  @description('Blob container the UAT/synthetic runners upload run artifacts to (LOOM_UAT_RESULTS_CONTAINER). Default uat-results, on the DLZ ADLS account.')
  uatResultsContainer: string?

  @description('UPN of the least-privilege synthetic automation account for the TRUE MSAL login probe (J1). Empty (default) → J1 records an honest SKIP; the minted-session journeys still monitor the app.')
  syntheticLoginUpn: string?

  @description('Key Vault secret URI holding the automation account password (e.g. <kvUri>secrets/synthetic-login-secret). Empty → J1 skips honestly.')
  syntheticLoginSecretUri: string?

  // COST0 (program run-rate budget) — these three properties are CONSUMED BY
  // THE TOP-LEVEL ORCHESTRATOR (platform/fiab/bicep/main.bicep programBudget
  // module, subscription scope), not by this RG-scoped module. Declared here
  // so the wholesale observabilityConfig pass-through stays type-clean.
  @description('COST0 — deploy the loom-next-level-program Consumption budget (tag-filtered, Actual 80/100% + Forecasted 100% via the shared action group). Default ON; set false on offer types without budgets API support (MSDN/sponsored). Consumed at the top-level orchestrator.')
  programBudgetEnabled: bool?

  @description('COST0 — monthly run-rate ceiling for the program\'s loom-next-level-tagged resources (billing currency). Default 1000. Consumed at the top-level orchestrator.')
  programBudgetAmount: int?

  @description('COST0 — optional extra notification emails (finops DL) beyond the shared action group + subscription Owners. Consumed at the top-level orchestrator.')
  programBudgetContactEmails: string[]?

  @description('COST0 / #4253 — the budget period start, YYYY-MM-01. DISCOVERED FROM THE ESTATE by scripts/ci/resolve-program-budget-start-date.mjs and passed in by the deploy lane; never computed in bicep. timePeriod.startDate is IMMUTABLE, so a value that moves (the old `utcNow(\'yyyy-MM-01\')` default) fails every apply in a later month than the budget\'s creation month. EMPTY (default) means the top-level orchestrator does NOT declare the budget at all — an incremental deploy then leaves any live budget untouched and still alerting, rather than overwriting its start with a guess. Consumed at the top-level orchestrator.')
  programBudgetStartDate: string?

  @description('O1 — wire the OPTIONAL on-call webhook bridge: the Console reads LOOM_ALERT_WEBHOOK_URL via a Key Vault secretRef so lib/azure/alert-dispatch.ts pages the webhook on P1/P2 (P3 stays email-band). PRE-REQ: store the webhook URL in the Loom Key Vault first (secret name alertWebhookSecretName, default loom-alert-webhook-url) — see docs/fiab/runbooks/on-call.md. Default false (empty-safe): alerting delivers via the shared action group\'s email + subscription-Owner receivers.')
  alertWebhookEnabled: bool?

  @description('Key Vault secret NAME holding the on-call webhook URL (only read when alertWebhookEnabled). Default loom-alert-webhook-url.')
  alertWebhookSecretName: string?

  @description('Posture pre-warm — bind the posture-refresh Function host key (Key Vault secret loomPostureFunctionKeySecretName, default loom-posture-function-key) into the Console as LOOM_POSTURE_FUNCTION_KEY via a Key Vault secretRef. Set true ONLY once that secret is KNOWN to exist in the Loom Key Vault. The post-deploy bootstrap attempts to write it (best-effort: it can skip silently, and it runs whether or not the Function code was published), so confirm the secret exists (by name, never by reading its value) before setting this: a Container App revision that references a missing Key Vault secret fails to provision, so binding it on loomPostureFunctionUrl alone would take the Console down. Deliberately independent of the URL — the URL is known as soon as the Function App exists, the key only once code is published and the key stored. Takes effect only when loomPostureFunctionUrl is also passed as a deploy param (a URL set on loom-console with az containerapp update does not satisfy it). Nothing sets this flag or that param at deploy time yet (#4781). Default false (empty-safe): the Govern owner view still computes posture live from Cosmos; only the on-open pre-warm is unavailable, and the refresh route says so.')
  postureFunctionKeyEnabled: bool?

  @description('#4779 — same shape as postureFunctionKeyEnabled, for the paginated-report-renderer Function host key (Key Vault secret loomPaginatedRenderKeySecretName, default loom-paginated-render-key), bound into the Console as LOOM_PAGINATED_RENDER_KEY / LOOM_REPORT_RENDER_KEY. Set true ONLY once that secret is KNOWN to exist (see azure-functions/paginated-report-renderer/DEPLOYMENT.md — it is written by a manual step today, not post-deploy bootstrap). Deliberately independent of loomPaginatedRenderUrl: a Container App revision whose secretRef points at a missing Key Vault secret fails to provision, so gating on the URL alone would take the Console down the moment the URL is wired. Default false (empty-safe): until set, LOOM_PAGINATED_RENDER_URL still emits so the renderer Function can be reached in modes that do not need the host key.')
  paginatedRenderKeyEnabled: bool?

  @description('C2 — FinOps forecast horizon in days (LOOM_COST_FORECAST_HORIZON_DAYS). How far forward the Cost Management Forecast API / computed projection projects. Default 30 (console clamps 1–90).')
  costForecastHorizonDays: int?

  @description('C2 — FinOps forecast method (LOOM_COST_FORECAST_METHOD): auto (default — the real Cost Management Forecast API first, computed fallback on any failure), api, linear (least-squares run-rate), seasonal (7-day weekday profile × trend; the Gov FailedDependency / IL5 CSV-ingest path).')
  costForecastMethod: ('auto' | 'api' | 'linear' | 'seasonal')?

  @description('RUM1 — client-side real-user monitoring (browser page-load timings, Web Vitals, unhandled errors → App Insights via the session-gated BFF ingest route). Default ON (opt-out) per loom_default_on_opt_out; capture is a silent no-op when the App Insights connection string is withheld (telemetryEnabled=false). Instant kill without a roll: the rum1-client-telemetry runtime flag.')
  rumEnabled: bool?

  @description('RUM1 — percent of browser sessions sampled (0–100). Default 100.')
  rumSampleRate: int?

  @description('L3 — deploy the scheduled column-lineage extractor (loom-lineage-extractor Container App Job — parses completed ADF/Synapse Copy-activity translator.mappings → the thread-edges L1 column model, every 15 min, in-VNet). Default ON (opt-out) per loom_default_on_opt_out; only honored on containerApps + deployAppsEnabled (needs the loom-lineage-extractor image). NOT a Y1 Function — the ACA-job pattern is the estate standard.')
  lineageExtractorEnabled: bool?

  @description('L3 — cron for the column-lineage extraction pass. Default every 15 minutes (overlap is idempotent — deterministic edge ids + processed-run cache).')
  lineageExtractorCron: string?
  @description('C3 — deploy the cost-anomaly monitor (loom-cost-anomaly-monitor Container App Job — daily scheduled anomaly evaluation → in-product notifications + shared-action-group email). Default ON (opt-out) per loom_default_on_opt_out; only honored on containerApps + deployAppsEnabled (the loom-uat image carries the runner). Per the estate constraint this is an ACA Job, NOT a Y1 Function.')
  costAnomalyEnabled: bool?

  @description('C3 — cron (standard 5-field) for the cost-anomaly evaluation. Default daily 06:00 UTC.')
  costAnomalyCron: string?

  @description('LIN-GC-2 — deploy the lineage garbage collector (loom-lineage-gc Container App Job — a scheduled SCAN for orphaned Purview entities, Weave/Thread edges and access artifacts whose backing item is gone). Default ON (opt-out) per loom_default_on_opt_out; only honored on containerApps + deployAppsEnabled (the loom-uat image carries the runner). It REPORTS and does not delete: purging on a schedule is separately gated behind LOOM_LINEAGE_GC_PURGE, because an unattended purge would delete metadata for an item whose absence might be a READ failure. Delete-time cleanup (LIN-GC-1) is unaffected and always on.')
  lineageGcEnabled: bool?

  @description('LIN-GC-2 — cron (standard 5-field) for the lineage GC sweep. Default daily 04:30 UTC: off the :00 mark and clear of the 06:00 cost-anomaly run so the two do not contend for the same console.')
  lineageGcCron: string?

  @description('N5 — deploy the asset-reconciler (loom-asset-reconciler Container App Job — data-aware materialization of software-defined assets: observe real Delta commit versions / Event Hubs Capture watermarks, trigger the real Synapse / Databricks / SQLMesh job for upstream-changed or overdue assets, alert via the shared action group). Default ON (opt-out) per loom_default_on_opt_out; only honored on containerApps + deployAppsEnabled (the loom-uat image carries the runner). Per the estate constraint this is an ACA Job, NOT a Y1 Function. Instant kill without a roll: the n5-asset-reconciler runtime flag.')
  assetReconcilerEnabled: bool?

  @description('N5 — cron (standard 5-field) for the reconciliation pass. Default every 15 minutes; overlap is harmless (the pass is idempotent and every dispatch is cooldown-guarded).')
  assetReconcilerCron: string?

  @description('N5 — per-pass dispatch bound (LOOM_ASSET_MAX_TRIGGERS). 0 (default) uses the code default of 25. A pass can never dispatch more materializations than this.')
  assetReconcilerMaxTriggers: int?

  // LHDS (Health Data Services) Console wiring. The health control plane is its
  // OWN deployment unit (health.bicep / deploy-health.yml), so its outputs are not
  // visible to this template; the operator supplies them here after that deploy.
  // They ride this bag because main.bicep is at the 256-param ceiling. Every one
  // defaults to empty: an estate that never turned health on sees the neutral
  // opt-in gate, not an error. No secret or id is hardcoded.
  @description('LHDS — HTTPS base URL of loom-health-cp (LOOM_HEALTH_CP_URL), e.g. the fqdn output of modules/health/control-plane.bicep. Empty = health not deployed.')
  healthCpUrl: string?

  @description('LHDS — token audience loom-health-cp accepts (LOOM_HEALTH_CP_AUDIENCE); one of the control_plane_audiences given to deploy-health.yml.')
  healthCpAudience: string?

  @description('LHDS — id of a registered, healthy stamp new health tenants are placed on (LOOM_HEALTH_DEFAULT_STAMP_ID).')
  healthDefaultStampId: string?

  @description('LHDS — id of the registered Gov health stamp (LOOM_HEALTH_GOV_STAMP_ID); empty until one exists. Switches the Gov image gate on.')
  healthGovStampId: string?

  @description('LHDS — id of the workflow run that verified the Gov image lane (Trivy + cosign) (LOOM_HEALTH_GOV_IMAGE_ATTESTATION). Empty until #4584 lands; do not set by hand.')
  healthGovImageAttestation: string?

  @description('LHDS — "verified" only once the lakehouse isolation prerequisite is deployed and checked live (LOOM_HEALTH_LAKEHOUSE_ISOLATION). Empty keeps the health lakehouse sink disabled.')
  healthLakehouseIsolation: string?
}

@description('Observability settings bag (R0) — V1 synthetic-journey monitor + RUM1 client-RUM settings live here (+ the COST0 program-budget props, consumed at the top-level orchestrator); V5 bicep-drift and O1 alert-dispatch add properties to observabilityConfigT — never a new top-level param.')
param observabilityConfig observabilityConfigT = {}

// WA (#4442): one BYO member of the APIM AI-gateway backend pool.
type aoaiApimPoolMemberT = {
  @description('Azure OpenAI / Foundry inference endpoint URL, e.g. https://aoai-ptu-eastus2.openai.azure.com')
  endpoint: string

  @description('Pool priority. 1 = PTU primary, higher = spillover. Default 2. A member whose URL equals the Loom-provisioned endpoint OVERRIDES that endpoint priority and weight.')
  @minValue(1)
  @maxValue(100)
  priority: int?

  @description('Weight within a priority group. Default 1.')
  @minValue(1)
  @maxValue(100)
  weight: int?
}

type drConfigT = {
  @description('DR0 — continuous-backup (PITR) tier for the Console Loom store (loom-console-cosmos.bicep). Continuous30Days = GA default with a drill-wide restore window; Continuous7Days is the documented-preview lower tier. Tier switch is a hot in-place ARM update (no recreate/downtime; see the module description for the Learn-cited 7↔30 window semantics).')
  cosmosBackupTier: ('Continuous7Days' | 'Continuous30Days')?

  @description('CMK1 — require customer-managed-key (CMK) at-rest encryption on the Console Loom-store Cosmos account (loom-console-cosmos.bicep). Default false = service-managed keys, unchanged. IL5 mandates true. Requires cosmosCmkKeyUri + cosmosCmkIdentityId. Also emitted as LOOM_COSMOS_REQUIRE_CMK so the svc-dr-restore-posture audit row asserts CMK-at-rest via live ARM.')
  cosmosRequireCmk: bool?

  @description('CMK1 — VERSIONLESS Key Vault key URI for the Cosmos CMK (https://<vault>.vault.azure.<suffix>/keys/<key>, no key version, no trailing slash — Cosmos rejects a versioned URI at create). Required when cosmosRequireCmk.')
  cosmosCmkKeyUri: string?

  @description('CMK1 — RESOURCE ID of the user-assigned managed identity holding "Key Vault Crypto Service Encryption User" on the key vault. Required when cosmosRequireCmk (continuous-backup accounts must use a managed identity as defaultIdentity for CMK).')
  cosmosCmkIdentityId: string?
}

@description('DR settings bag (R0) — DR0 cosmos continuous-backup tier + the CMK1 Cosmos CMK-at-rest opt-in trio land here; DR4 drill flags follow as typed properties. (The DR0 lake blob-versioning/PITR posture rides the landing-zone module — drConfig.enableBlobPitr at the top-level orchestrator — not this hub bag.)')
param drConfig drConfigT = {}

type workspaceIdentityConfigT = {
  @description('Per-workspace managed-identity mode (loom-next-level I1): off (default — every call runs as the shared Console UAMI, unchanged), shadow (workspace create additionally provisions a scoped uami-ws-<id> + lake grant, outcome recorded on the workspace doc, zero behavior change; delete cascades it), enforce (reserved — the I6 per-workspace token-minting posture flip, gated on I9). Phased shadow → enforce is the sole Phase-0 exception to default-ON, per the operator decision recorded in the PRP.')
  workspaceIdentityMode: ('off' | 'shadow' | 'enforce')?

  @description('Subscription id hosting the per-workspace UAMIs (LOOM_WS_IDENTITY_SUB). Empty → the console falls back to LOOM_SUBSCRIPTION_ID.')
  wsIdentitySub: string?

  @description('Resource group hosting the per-workspace UAMIs (LOOM_WS_IDENTITY_RG). Empty → the console falls back to LOOM_DLZ_RG. Must match the RG the top-level ws-identity-rbac module granted the Console UAMI Managed Identity Contributor on.')
  wsIdentityRg: string?

  @description('I3 shadow-audit sampling rate 0..1 (LOOM_WS_IDENTITY_SHADOW_SAMPLE). Fraction of shadow-mode workspace-scoped credential resolutions that write an identity.shadow observation row to the audit log (90d TTL). Empty → 1.0 (record every observation); lower per estate to cap RU on hot paths.')
  wsIdentityShadowSample: string?
}

@description('Per-workspace identity settings bag (R0) — I1 provision-on-create settings ride here as typed properties; I2 scoped-grant settings extend workspaceIdentityConfigT, never a new top-level param.')
param workspaceIdentityConfig workspaceIdentityConfigT = {}

// R0 shim vars — former top-level params; defaults preserved verbatim so every
// existing body reference resolves to the exact same value.
// Private estate (loomBackends.publicEndpoints = 'disabled'): nothing with a public address is deployed. The
// Consumption-plan Function apps cannot take a private endpoint, so they are left out.
var privateEstate = string(loomBackends.?publicEndpoints ?? 'enabled') == 'disabled'
var labelPropagationEnabled = !privateEstate && (functionAppsConfig.?labelPropagationEnabled ?? true)
var labelPropagationCron = functionAppsConfig.?labelPropagationCron ?? '0 */15 * * * *'
var reportSubscriptionsCron = functionAppsConfig.?reportSubscriptionsCron ?? '0 */15 * * * *'
var secretExpiryEnabled = functionAppsConfig.?secretExpiryEnabled ?? true
var secretExpiryCron = functionAppsConfig.?secretExpiryCron ?? '0 6 * * *'
var secretExpiryWarnDays = functionAppsConfig.?secretExpiryWarnDays ?? 60
// E2 copilot-evaluator (R0 bag) — default-ON per loom_default_on_opt_out.
var copilotEvaluatorEnabled = functionAppsConfig.?copilotEvaluatorEnabled ?? true
var copilotEvalJudgeDeployment = functionAppsConfig.?copilotEvalJudgeDeployment ?? ''
// C17 access-governance sweeper (R0 bag) — default-ON per
// loom_default_on_opt_out. The three crons reproduce the retired Y1 Function's
// three timers exactly, converted from 6-field NCRONTAB to the 5-field UTC cron
// Container Apps jobs use:
//   0 */15 * * * *  →  */15 * * * *   (expiry, every 15 min)
//   0 5 * * * *     →  5 * * * *      (review close, hourly at :05)
//   0 25 * * * *    →  25 * * * *     (group sync, hourly at :25)
var accessSweeperEnabled = functionAppsConfig.?accessSweeperEnabled ?? true
var accessSweepCron = functionAppsConfig.?accessSweepCron ?? '*/15 * * * *'
var accessReviewSweepCron = functionAppsConfig.?accessReviewSweepCron ?? '5 * * * *'
var accessGroupSyncCron = functionAppsConfig.?accessGroupSyncCron ?? '25 * * * *'
// #3226 — the Spark warm-pool heartbeat. Default-ON, but see sparkKeepWarmActive
// below: the job is only created when the warm pool itself is enabled.
var sparkKeepWarmEnabled = functionAppsConfig.?sparkKeepWarmEnabled ?? true
var sparkKeepWarmCron = functionAppsConfig.?sparkKeepWarmCron ?? '*/5 * * * *'
// E1 2026-08-06: 500 exhausted by ~05:50 UTC at measured merge velocity (27–31
// full 153-Q passes/day), zero-judging every gated run — see the sizing note in
// copilot-evaluator-job.bicep. Must match that the module default.
var copilotEvalJudgeDailyCap = functionAppsConfig.?copilotEvalJudgeDailyCap ?? 5000
var adxSkuName = adxConfig.?adxSkuName ?? 'Dev(No SLA)_Standard_E2a_v4'
// Same expression as adx-cluster.bicep's own default, so a boundary that sets no name keeps its derived name.
var adxClusterNameEff = adxConfig.?adxClusterName ?? 'adx-csa-loom-${take(uniqueString(subscription().id), 6)}'
// Unset = the hub location, byte-for-byte the old behaviour. The cluster, its databases and their data connections
// must all share this region (an ADX database's `location` must equal its cluster's).
var adxLocationEff = adxConfig.?adxLocation ?? location
var adxEnableOptimizedAutoscale = adxConfig.?adxEnableOptimizedAutoscale ?? false
var adxAutoscaleMinimum = adxConfig.?adxAutoscaleMinimum ?? 2
var adxAutoscaleMaximum = adxConfig.?adxAutoscaleMaximum ?? 10
// DR0 shim — Continuous30Days is the GA default (Continuous7Days is
// documented-preview); the live estates run 7-day today, and the 7→30 change is
// a hot in-place ARM PATCH (Learn: migrate-continuous-backup#change-continuous-mode-tiers).
var cosmosBackupTier = drConfig.?cosmosBackupTier ?? 'Continuous30Days'
// CMK1 shim — Cosmos CMK-at-rest opt-in trio (default OFF = service-managed keys).
var cosmosRequireCmk = drConfig.?cosmosRequireCmk ?? false
var cosmosCmkKeyUri = drConfig.?cosmosCmkKeyUri ?? ''
var cosmosCmkIdentityId = drConfig.?cosmosCmkIdentityId ?? ''
var aasSkuName = aasConfig.?aasSkuName ?? 'S1'
var existingAasServerName = aasConfig.?existingAasServerName ?? ''
var existingAasServerRegion = aasConfig.?existingAasServerRegion ?? ''
var loomAasXmlaEndpoint = aasConfig.?loomAasXmlaEndpoint ?? ''
var loomAasMiPrincipalId = aasConfig.?loomAasMiPrincipalId ?? ''
var loomAasRegion = aasConfig.?loomAasRegion ?? location
var loomAasSku = aasConfig.?loomAasSku ?? 'S0'
var loomAasServerUrl = aasConfig.?loomAasServerUrl ?? ''
var loomAasResourceGroup = aasConfig.?loomAasResourceGroup ?? ''
var aasSpnClientId = aasConfig.?aasSpnClientId ?? ''
var loomAasServer = aasConfig.?loomAasServer ?? ''
var loomAasDatabase = aasConfig.?loomAasDatabase ?? 'model'
var loomAasModel = aasConfig.?loomAasModel ?? ''
var loomEventHubRg = eventsConfig.?loomEventHubRg ?? ''
var loomEventHubSub = eventsConfig.?loomEventHubSub ?? ''
var loomEventHubCaptureStorageId = eventsConfig.?loomEventHubCaptureStorageId ?? ''
var loomEventHubCaptureContainer = eventsConfig.?loomEventHubCaptureContainer ?? 'captures'
var loomEhSchemaGroup = eventsConfig.?loomEhSchemaGroup ?? ''
var loomEventGridRg = eventsConfig.?loomEventGridRg ?? ''
var loomEventGridSub = eventsConfig.?loomEventGridSub ?? ''
var loomEventGridBusinessTopic = eventsConfig.?loomEventGridBusinessTopic ?? 'loom-business-events'
var loomEventHubBusinessHub = eventsConfig.?loomEventHubBusinessHub ?? 'loom-telemetry'
var loomEventHubReceiveEnabled = eventsConfig.?loomEventHubReceiveEnabled ?? true
var loomBusinessEventsContainer = eventsConfig.?loomBusinessEventsContainer ?? 'business-event-types'
// V1 (observabilityConfig bag) — synthetic-journey monitor shims (default-ON).
var syntheticMonitorEnabled = observabilityConfig.?syntheticMonitorEnabled ?? true
var syntheticMonitorCron = observabilityConfig.?syntheticMonitorCron ?? '*/15 * * * *'
var uatResultsContainer = observabilityConfig.?uatResultsContainer ?? 'uat-results'
var syntheticLoginUpn = observabilityConfig.?syntheticLoginUpn ?? ''
var syntheticLoginSecretUri = observabilityConfig.?syntheticLoginSecretUri ?? ''
// O1 (observabilityConfig bag) — optional on-call webhook bridge shims
// (default OFF/empty-safe; the shared action-group email/ARM-role receivers
// are the day-one channel).
var alertWebhookEnabled = observabilityConfig.?alertWebhookEnabled ?? false
var alertWebhookSecretName = observabilityConfig.?alertWebhookSecretName ?? 'loom-alert-webhook-url'
// Posture pre-warm key binding (observabilityConfig bag, default OFF). The
// Console's `loom-posture-function-key` Key Vault secretRef — and the
// LOOM_POSTURE_FUNCTION_KEY env that reads it — are emitted ONLY when this is
// true. It is deliberately NOT derived from loomPostureFunctionUrl: the URL can
// be known before the host key has been written to Key Vault, and a revision
// that references a missing Key Vault secret FAILS TO PROVISION, so gating the
// secretRef on the URL would turn "wire the URL" into "take the Console down".
// The URL is still required (a key with no Function to call is dead weight).
var postureFunctionKeyBound = !empty(loomPostureFunctionUrl) && (observabilityConfig.?postureFunctionKeyEnabled ?? false)
// #4779 — same shape as postureFunctionKeyBound, for the paginated-report-
// renderer Function host key. See that var's comment for why this is NOT
// derived from loomPaginatedRenderUrl alone.
var paginatedRenderKeyBound = !empty(loomPaginatedRenderUrl) && (observabilityConfig.?paginatedRenderKeyEnabled ?? false)
// C2 (observabilityConfig bag) — FinOps forecast knobs (fully-functional defaults).
var costForecastHorizonDays = observabilityConfig.?costForecastHorizonDays ?? 30
var costForecastMethod = observabilityConfig.?costForecastMethod ?? 'auto'
// RUM1 (observabilityConfig bag) — client real-user monitoring shims (default-ON).
var rumEnabled = observabilityConfig.?rumEnabled ?? true
var rumSampleRate = observabilityConfig.?rumSampleRate ?? 100
// L3 (observabilityConfig bag) — column-lineage extractor shims (default-ON).
var lineageExtractorEnabled = observabilityConfig.?lineageExtractorEnabled ?? true
var lineageExtractorCron = observabilityConfig.?lineageExtractorCron ?? '*/15 * * * *'
// C3 (observabilityConfig bag) — cost-anomaly monitor shims (default-ON, opt-out).
var costAnomalyEnabled = observabilityConfig.?costAnomalyEnabled ?? true
var costAnomalyCron = observabilityConfig.?costAnomalyCron ?? '0 6 * * *'
// LIN-GC-2. Default ON like its siblings, and safe to be: the scheduled path
// SCANS and reports, and deletes only when LOOM_LINEAGE_GC_PURGE is separately
// set on the console.
var lineageGcEnabled = observabilityConfig.?lineageGcEnabled ?? true
var lineageGcCron = observabilityConfig.?lineageGcCron ?? '30 4 * * *'
// N5 (observabilityConfig bag) — asset-reconciler shims (default-ON, opt-out).
var assetReconcilerEnabled = observabilityConfig.?assetReconcilerEnabled ?? true
var assetReconcilerCron = observabilityConfig.?assetReconcilerCron ?? '*/15 * * * *'
var assetReconcilerMaxTriggers = observabilityConfig.?assetReconcilerMaxTriggers ?? 0
// I1 (workspaceIdentityConfig bag) — per-workspace identity shims (default off).
var workspaceIdentityMode = workspaceIdentityConfig.?workspaceIdentityMode ?? 'off'
var wsIdentitySub = workspaceIdentityConfig.?wsIdentitySub ?? ''
var wsIdentityRg = workspaceIdentityConfig.?wsIdentityRg ?? ''
// I3 — shadow-audit sampling (empty = code default 1.0).
var wsIdentityShadowSample = workspaceIdentityConfig.?wsIdentityShadowSample ?? ''

@description('Deploy the shared Data API builder preview runtime that the DAB editor\'s live REST/GraphQL testers point at via LOOM_DAB_PREVIEW_URL.')
param dabRuntimeEnabled bool = false

@description('Deploy the report-subscriptions timer Function + delivery Logic App (scheduled Power BI report export → email). Default off — opt-in because it requires an Office 365 mailbox connection authorized post-deploy.')
param reportSubscriptionsEnabled bool = false

@description('Delivery Logic App workflow name for report subscriptions. Deployed by integration/report-subscription-logicapp.bicep into the admin-plane RG; the Console + Function target it via LOOM_SUBSCRIPTION_LOGIC_APP_NAME. Empty (or reportSubscriptionsEnabled=false) → the subscriptions UI shows an honest delivery gate.')
param loomSubscriptionLogicAppName string = 'logic-loom-report-subs-${location}'

@description('SQL server FQDN the DAB preview runtime targets (e.g. <srv>.database.windows.net). Required when dabRuntimeEnabled.')
param dabSqlServerFqdn string = ''

@description('SQL database the DAB preview runtime targets. Required when dabRuntimeEnabled.')
param dabSqlDatabase string = ''

@description('Deploy APIM. Premium V2 takes 30+ min; default off so initial provision iterates quickly.')
param apimEnabled bool = false

@description('Deploy AI Search. Capacity in certain regions is intermittent; default off so first deploy succeeds even when AI Search SKUs are over-subscribed.')
param aiSearchEnabled bool = false

@description('Region for the AI Search service. Empty = the hub location. Gov run 42106150785: Microsoft.Search `standard` was unavailable in usgovvirginia ("does not have enough resources available"), so GCC-High sets usgovarizona. The private endpoint stays in the hub subnet; a private endpoint may target a service in another region.')
param aiSearchLocation string = ''

@description('Deploy shared ADX cluster in the admin plane. Each DLZ then attaches its own database to this single cluster.')
param adxEnabled bool = false

@description('Deploy an Azure Analysis Services (AAS) Standard server — the Azure-native semantic-model backend (no Fabric/Power BI). Hosts Import-mode tabular databases for refresh-now / scheduled-refresh. Default off.')
param aasEnabled bool = false

@description('Deploy the read-only Workspace-Monitoring ADX database + Azure Monitor diagnostic-export pipeline (Fabric workspace-monitoring parity). Requires adxEnabled (new cluster). Default off.')
param workspaceMonitorEnabled bool = false

@description('Monitoring database name (underscores only so the kql-dashboard data-source slug round-trips). Must match LOOM_WORKSPACE_MONITOR_DB.')
param workspaceMonitorDbName string = 'loomdb_workspace_monitor'

@description('Event Hub namespace ARM resource id for the LAW→EventHub→ADX live monitoring feed. Empty → DB + seeded tables work; live continuous ingestion is wired once set.')
param workspaceMonitorEventHubNamespaceId string = ''

// ---------- User access patterns (Bastion is always-on; these add reach) ----------

@description('Deploy a P2S VPN Gateway in the hub VNet (AAD auth, OpenVPN). ~30 min provisioning, ~$30/mo. Lets admin laptops reach the internal Console + the private-by-default estate (private endpoints, Internal APIM, firewall services) day-one via the admin Network & DNS page.')
param vpnGatewayEnabled bool = true

@description('Deploy Application Gateway v2 + WAF v2 in front of the Console (public IP, in-VNet backend). ~15 min provisioning, ~$250/mo. Default off.')
param appGatewayEnabled bool = false

// #4431 — threaded, not defaulted. The top-level platform/fiab/bicep/main.bicep
// always passes this, so a default here would be a dead literal; the single
// live default (120) is declared there. Bounds are restated on this hop and
// again on app-gateway.bicep so no caller can reach ARM with a value ARM will
// reject at deploy time.
@description('Seconds the Application Gateway waits on the Console origin before giving up (app-gateway.bicep backendHttpSettings.requestTimeout). Was hardcoded 30. Private-backend range 1-86400. Only read when appGatewayEnabled is true; on IL5 the App Gateway is the only edge. See #4431.')
@minValue(1)
@maxValue(86400)
param appGatewayRequestTimeoutSeconds int

@description('Front Door Premium with a Private Link tunnel to the ACA env (global edge, managed cert, WAF). ~5 min provisioning, ~$330/mo. PE approval required after first deploy. Default off.')
param frontDoorEnabled bool = false

// ---------- Container image tags + Loom Console env-var wiring ----------

@description('Container image tag per app (loom-console, loom-mcp, loom-mcp-bridge, loom-orchestrator, loom-activator, loom-mirroring, loom-direct-lake-shim, loom-copilot-maf, loom-setup-orchestrator, loom-script-runner). Default v0.1; override per release.')
param appImageTags object = {
  console: 'v0.1'
  mcp: 'v0.1'
  mcpBridge: 'v0.1'
  orchestrator: 'v0.1'
  activator: 'v0.1'
  mirroring: 'v0.1'
  directLake: 'v0.1'
  maf: 'v0.1'
  setupOrchestrator: 'v0.1'
  // loom-script-runner — sandboxed R/Python script-visual executor (wave-4) for
  // the report-designer. Real ACA app (script-runner-app.bicep) that runs the
  // user's Power BI-parity R/Python visual code in a resource-limited subprocess
  // and returns a static PNG. Pinned image version.
  scriptRunner: 'v0.1'
  // loom-wrangler-host — Data Wrangler pandas host (wave-6 / rel-T83). Real ACA
  // app (integration/wrangler.bicep) that applies a closed gallery of transform
  // steps to a data sample and returns the preview + generated pandas/PySpark
  // code (Microsoft Fabric "Data Wrangler" 1:1 on Azure). Pinned image version.
  wrangler: 'v0.1'
  // loom-maps-tileserver — OSS tileserver-gl (GCC-High / sovereign Azure Maps
  // replacement, compute/loom-maps-app.bicep). Serves the MapLibre basemap +
  // vector tiles + maplibre-gl assets in-VNet. Pinned image version.
  mapsTiles: 'v1'
  // loom-transform-runner — N4 dual-engine transformation runtime
  // (integration/transform-runner-aca.bicep): dbt-core (default, ecosystem
  // continuity) AND SQLMesh (virtual data environments + plan/apply +
  // column-level diff) in one ACA app. Backs the `transformation-project` item.
  // Pinned image version; read with `?? 'v0.1'` so an operator-supplied bag
  // that predates N4 keeps deploying.
  transformRunner: 'v0.1'
  // loom-duckdb — N2b/N3 DuckDB serving tier + Arrow Flight SQL wire
  // (data-plane/duckdb-aca.bicep). Backs LOOM_DUCKDB_URL / LOOM_FLIGHTSQL_URL
  // and is the engine that runs DuckLake's `ATTACH 'ducklake:postgres:<dsn>'`.
  // Built by full-app-deploy-commercial.yml (Commercial) and
  // gov-provision-dataplane-images.yml (GCC-High / IL5). Read with
  // `?? 'v0.1'` so an operator bag that predates this key keeps deploying.
  duckdb: 'v0.1'
  // loom-migrate — M1 estate-assessment reader (data-plane/loom-migrate-aca.bicep),
  // DEFAULT-ON. Read with `?? 'v0.1'` at the use site so an operator-supplied bag
  // that predates this key (every params/*.bicepparam today) keeps deploying.
  loomMigrate: 'v0.1'
  // loom-prpt-renderer — paginated-report (RDL) renderer (#5524), DEFAULT-ON
  // (integration/prpt-renderer.bicep). Read with `?? 'v0.1'` at the use site.
  prptRenderer: 'v0.1'
  // loom-risingwave — N7a stateful streaming-SQL tier
  // (data-plane/loom-risingwave-aca.bicep), DEFAULT-ON. Same `?? 'v0.1'` read.
  risingwave: 'v0.1'
  // loom-trino — N7e Federated SQL engine (data-plane/loom-trino-aca.bicep):
  // single-node Trino OSS (Apache-2.0) as a scale-to-zero internal-ingress ACA
  // app. Backs LOOM_TRINO_URL / SQL Lab's "Federated SQL (Trino)" engine.
  // Pinned image version; read with `?? 'v0.1'` so an operator-supplied bag
  // that predates N7e keeps deploying.
  trino: 'v0.1'
  // loom-unity — the Unity Catalog OSS container. Two DIFFERENT apps run this
  // ONE image: the sovereign Loom Unity catalog (compute/loom-unity-app.bicep)
  // and the N1 Iceberg REST Catalog (data-plane/iceberg-catalog-aca.bicep,
  // deployed default-ON below), which is UC OSS serving its standard Apache
  // Iceberg REST Catalog surface. Built by build-fiab-images-acr-tasks.yml and
  // full-app-deploy-commercial.yml on Commercial and gov-build-images.yml on the
  // Gov boundaries. Same `?? 'v0.1'` read.
  unity: 'v0.1'
  // loom-directlake — HYP-5 Direct Lake columnar scan/frame service
  // (compute/loom-directlake-app.bicep), DEFAULT-ON. A SEPARATE key from
  // `directLake` above, which pins loom-direct-lake-shim: two different repos,
  // two different apps, and one key driving both is the exact defect the
  // dbtRunner split (#2775) was opened to fix. Built by
  // full-app-deploy-commercial.yml (Commercial) and
  // gov-provision-dataplane-images.yml (GCC-High / IL5). Same `?? 'v0.1'` read.
  directLakeSvc: 'v0.1'
}

@description('Deploy the browser-driven Setup Orchestrator Container App (loom-setup-orchestrator) so the Setup Wizard\'s Deploy submits the real subscription-scoped ARM deployment (templateLink to main.json). On by default — the activation gate `setupOrchestratorActive` additionally requires containerPlatform==containerApps + deployAppsEnabled, so it is a safe no-op on AKS boundaries (GCC-High / IL5), which deploy the orchestrator via the cluster GitOps path instead. The loom-setup-orchestrator image is built by the standard release matrix; if setupTemplateUri is unset the orchestrator honestly fails the Deploy with the publish remediation rather than faking success. Set false to skip the Container App + its cross-sub Contributor grants. The Setup Orchestrator UAMI (the Console UAMI) is granted Contributor per target subscription by main.bicep\'s setup-orchestrator-rbac module.')
param setupOrchestratorEnabled bool = true

@description('templateLink URI to the compiled main.json the Setup Orchestrator submits (publish via `az bicep build -f platform/fiab/bicep/main.bicep`). Empty = the orchestrator honestly fails the Deploy with the publish remediation rather than faking success.')
param setupTemplateUri string = ''

@description('Deploy the MAF (Gov AOAI-direct) orchestration-tier Container App (loom-copilot-maf). Only honored in GCC-High / IL5 with containerPlatform==containerApps + deployAppsEnabled. Requires the loom-copilot-maf image pushed to ACR first.')
param copilotMafEnabled bool = false

@description('Deploy the loom-dbt-runner Container App (dbt-core + dbt-synapse + dbt-fabric + ODBC Driver 18) that executes generated dbt projects against the Synapse dedicated SQL pool / Fabric Warehouse. Synapse/Fabric have no native dbt task, so this runtime is required ONLY for those dbt-job targets — the Databricks target runs natively as a Databricks Job dbt_task with no extra infra. Requires the loom-dbt-runner image pushed to ACR first. Container Apps only.')
param dbtRunnerEnabled bool = false

@description('Expose the unified Fabric IQ MCP tool surface (/api/iq/mcp) to EXTERNAL agents (Microsoft Agent 365, Azure AI Foundry, Copilot Studio) via Bearer-token auth. Console users always reach it via their MSAL session; this flag only gates the token path. When true the Console gets LOOM_IQ_MCP_ENABLED=true plus the shared LOOM_INTERNAL_TOKEN used as the default Bearer secret.')
param loomIqMcpEnabled bool = true

@description('Enable the headless CI Bearer-token path on the Loom deployment-pipeline routes (/api/deployment-pipelines/loom/**) so an Azure DevOps / GitHub Actions agent can drive deploys + management via the CSA Loom DevOps task/extension (Fabric "fabric-devops-pipelines" parity). Console users always reach these routes via their MSAL session; this flag only gates the token path, which fails closed when off. When true the Console gets LOOM_PIPELINE_CI_ENABLED=true plus the shared LOOM_INTERNAL_TOKEN as the default Bearer secret (set a dedicated LOOM_CI_TOKEN Key Vault secret to isolate CI from the broader internal-trust token).')
param loomPipelineCiEnabled bool = false

@description('Provision an Azure Files share + managedEnvironments/storages registration so the loom-mcp Container App can persist deployable MCP-server state across revisions. Container Apps only (Commercial / GCC); on AKS boundaries the MCP workload uses an Azure Files PersistentVolumeClaim instead. The Console "Mount persistence" admin control re-mounts the share imperatively.')
param mcpPersistenceEnabled bool = true

// ── Console runtime (probes, resources, telemetry) — deploy-readiness ─────────
// Codifies the live #1382 crash-loop fix so a FRESH deploy is healthy on first
// boot. Implemented as `var` rather than `param` because admin-plane/main.bicep
// is at the hard ARM 256-parameter cap (a real deploy blocker on origin/main);
// the probe/CPU/memory right-sizing is threaded via the app-deployments module
// DEFAULTS (probeTimeoutSeconds=5, consoleCpu=1.0, consoleMemory=2Gi — operator-
// overridable there for slow sovereign regions). Telemetry is ON by default; the
// crash itself is eliminated by hardening apps/fiab-console/lib/telemetry/
// app-insights.ts (live-metrics off + uncaughtException guard + env gate). A
// per-deploy opt-out param returns once the program-level param-object
// consolidation frees admin-plane budget.
//
// loomConsoleTelemetryEnabled (var, default true): drives the console app's
// telemetryEnabled field (withholds APPLICATIONINSIGHTS_CONNECTION_STRING when
// false) + the LOOM_CONSOLE_TELEMETRY_ENABLED env (instrumentation.ts reads it
// BEFORE importing @azure/monitor-opentelemetry — the historical SIGSEGV path).
// The Log Analytics workspace + App Insights account are ALWAYS provisioned
// (monitoring.bicep) and the Console UAMI keeps its Reader/Contributor grants,
// so /monitor KQL + the Copilot-usage panel (which read the workspace, not the
// SDK) keep working either way.
var loomConsoleTelemetryEnabled = true

// Shared internal trust token for the VNet-internal service-to-service
// callbacks (MAF → Console tool-dispatch, setup-orchestrator → Console,
// topology register-domain) and every always-deployed scheduled job.
// NEVER handed to a third party — internal-network use only.
//
// OWNERSHIP (#3056 — the LIVE ESTATE owns this value; bicep ADOPTS it).
// -------------------------------------------------------------------
// This var used to be `guid(loomGeneratedSecretSeed, …)` and its comment
// claimed the value was "deterministic … so the two match". That claim was
// FALSE across deployments and it broke the estate three times in two days.
// `loomGeneratedSecretSeed` defaults to `newGuid()` (see its @description), so
// the compiled template carries `"defaultValue": "[newGuid()]"` and ARM
// re-evaluates it on EVERY deployment. The value was therefore deterministic
// only WITHIN one deployment — the console and the jobs matched each other, and
// every holder OUTSIDE that deployment (the `LOOM_INTERNAL_TOKEN` GitHub
// Actions secret, any operator-rotated value) was silently invalidated by every
// single admin-plane deploy. Container Apps does not restart replicas on a
// secret write, so the mismatch detonated hours later when the console revision
// happened to cycle: 153/153 eval probes 401'd on 2026-08-06, and #2929's
// `reindex rejected (HTTP 401)` had the same single root.
//
// The fix is ONE writer: the value that is ALREADY LIVE on the estate.
//   - Every deploy path resolves the running console's `loom-internal-token`
//     Container Apps secret (an ARM CONTROL-plane read — no VNet, no Key Vault
//     data plane, so it works from a hosted runner) and passes it here as
//     `loomInternalTokenValue`. A redeploy then re-applies the value the estate
//     already had: it CANNOT invalidate a working estate.
//   - Only when there is nothing to adopt — a genuinely greenfield estate with
//     no console — does bicep mint one. That keeps day-one zero-touch.
// Rotation, when an operator wants it, is a write to the live console secret
// (the shared `scripts/csa-loom/resolve-internal-token.sh --rotate` path);
// the NEXT deploy adopts it instead of overwriting it. bicep is never the
// rotator. See docs/fiab/runbooks/internal-token-ownership.md.
var loomInternalToken = empty(loomInternalTokenValue)
  ? guid(loomGeneratedSecretSeed, 'loom-maf-internal-token-v1')
  : loomInternalTokenValue

// Per-service Bearer secrets for the EXTERNALLY-handed token paths (rel-T10/B3
// isolation). Each is a DISTINCT deterministic value derived from the same
// unpredictable per-deploy seed, so a leak of one does NOT open the others or
// the internal callback surface. The app routes prefer these dedicated vars
// EXCLUSIVELY when set (isValidIqToken / isValidCiToken), so once wired the
// shared LOOM_INTERNAL_TOKEN is no longer accepted on those paths.
//   - loomIqMcpToken : the Bearer operators give EXTERNAL agents (Microsoft
//                      Agent 365 / Azure AI Foundry / Copilot Studio) for
//                      /api/iq/mcp  → Console env LOOM_IQ_MCP_TOKEN.
//   - loomCiToken    : the Bearer operators give an Azure DevOps / GitHub
//                      Actions agent for /api/deployment-pipelines/loom/**
//                      → Console env LOOM_CI_TOKEN.
// The key the Console signs its loom-duckdb calls and Flight tickets with. It
// comes from the token the estate keeps, so scripts/csa-loom/
// ensure-flight-ticket-secret.mjs computes the same value on an image roll.
var loomFlightTicketSecret = guid(loomInternalToken, 'loom-flight-ticket-v1')
var loomIqMcpToken = guid(loomGeneratedSecretSeed, 'loom-iq-mcp-token-v1')
var loomCiToken = guid(loomGeneratedSecretSeed, 'loom-ci-token-v1')

// Setup Orchestrator deploys on the Container Apps boundaries (Commercial / GCC)
// when explicitly enabled + app deploy on (it needs the image in ACR). On AKS
// boundaries it is deployed via the cluster GitOps path instead.
// SOVEREIGN GATE: the loom-setup-orchestrator image is NOT published to the
// GCC-High / IL5 release ACR (MANIFEST_UNKNOWN on a fresh Gov deploy), and the
// Console env-wires LOOM_SETUP_ORCHESTRATOR_URL from this the module output, so an
// active-but-unpullable orchestrator blocks the Console container app itself.
// Gate it off for GCC-High / IL5 — the Setup Wizard's browser Deploy honest-gates
// (the operator deploys via CLI / the deploy workflow); re-enable once the image
// is pushed to the sovereign ACR.
var setupOrchestratorActive = setupOrchestratorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && boundary != 'GCC-High' && boundary != 'IL5'

// MAF tier deploys only in Gov boundaries with Container Apps + app deploy on.
var copilotMafActive = copilotMafEnabled && (boundary == 'GCC-High' || boundary == 'IL5') && containerPlatform == 'containerApps' && deployAppsEnabled

// dbt-runner Container App is only meaningful on Container Apps + when apps deploy.
var dbtRunnerActive = dbtRunnerEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// N4 — loom-transform-runner (dbt + SQLMesh) activation.
// Implemented as a `var` rather than a new top-level `param` because
// admin-plane/main.bicep sits just under the hard ARM 256-parameter cap (the
// R0 param-cap rule: NEVER add a new top-level param here). It rides the
// EXISTING `dbtRunnerEnabled` signal, which the root main.bicep already gates on
// `dbtRunnerImageReady` — i.e. "the transformation runner images are published
// to this boundary's ACR". Same activation conditions as the dbt runner
// (Container Apps + apps deploying); when inactive the Console honestly gates
// the transformation-project run surface on LOOM_TRANSFORM_RUNNER_URL and the
// authoring/plan-preview surface still renders in full.
var transformRunnerActive = dbtRunnerActive

// ── Script-visual executor (wave-4) — deploy toggle ───────────────────────────
// scriptRunnerEnabled (var, default true): deploys the loom-script-runner ACA app
// (script-runner-app.bicep) that backs the report-designer's Power BI-parity
// R/Python script visual. Container Apps only; an honest no-op on AKS boundaries
// (GCC-High / IL5), where the workload would deploy via the cluster GitOps path
// instead. Implemented as a `var` rather than a `param` for the SAME reason as
// loomConsoleTelemetryEnabled above: admin-plane/main.bicep is at the hard ARM
// 256-parameter cap (a real deploy blocker), so a new top-level toggle param
// would push the template to 257 params and fail `az bicep build` / deployment.
// A per-deploy opt-out param returns once the program-level param-object
// consolidation frees admin-plane budget.
var scriptRunnerEnabled = true

// The script-runner ACA app only deploys on the Container Apps boundaries
// (Commercial / GCC) when explicitly enabled + apps deploy (it needs the
// loom-script-runner image in ACR). On AKS boundaries it is a no-op here.
var scriptRunnerActive = scriptRunnerEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && boundary != 'GCC-High' && boundary != 'IL5'

// ── Data Wrangler pandas host (wave-6 / rel-T83) — deploy toggle ───────────────
// wranglerEnabled (var, default true): deploys the loom-wrangler-host ACA app
// (integration/wrangler.bicep) that backs the notebook editor's Data Wrangler
// panel (Microsoft Fabric "Data Wrangler" 1:1 on Azure). Real FastAPI + pandas
// service that applies a closed gallery of transform steps to a data sample and
// returns the preview grid + generated pandas/PySpark code. Container Apps only;
// an honest no-op on AKS boundaries (GCC-High / IL5), where the workload deploys
// via the cluster GitOps path instead. Implemented as a `var` rather than a
// `param` for the SAME reason as scriptRunnerEnabled / loomConsoleTelemetryEnabled
// above: admin-plane/main.bicep is at the hard ARM 256-parameter cap, so a new
// top-level toggle param would push the template to 257 params and fail. When the
// loom-wrangler-host image isn't in ACR yet the /api/notebook/wrangler BFF
// honest-gates on LOOM_WRANGLER_ENDPOINT — the panel still renders.
var wranglerEnabled = true
var wranglerActive = wranglerEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && boundary != 'GCC-High' && boundary != 'IL5'

// ── N1 Iceberg REST Catalog — DEFAULT-ON deploy toggle ────────────────────────
// Deploys data-plane/iceberg-catalog-aca.bicep: an INTERNAL-ingress Unity
// Catalog OSS container serving the standard Apache Iceberg REST Catalog surface
// so external engines (Trino, Spark, DuckDB, Snowflake, Databricks) read Loom's
// Delta tables off the customer's own ADLS Gen2 with ZERO copy — and emits
// LOOM_ICEBERG_CATALOG_URL on the Console.
//
// WHY THIS MOVED IN-ORCHESTRATOR (.claude/rules/auto-bind-by-default.md §5).
// The module has existed and been correct for a while, but NOTHING invoked it:
// it was orphan-allowlisted as an "out-of-band standalone entrypoint", and the
// only automated producer was a best-effort step in
// csa-loom-post-deploy-bootstrap.yml — a dispatch-only workflow last run
// 2026-07-19 (#2775). The terminal user-facing state was therefore literally
// "Set LOOM_ICEBERG_CATALOG_URL", which that rule forbids: the value must be
// PRODUCED BY THE DEPLOY. On the live Commercial estate the var instead held the
// placeholder https://0.0.0.0:3000/api/catalog/iceberg, so every federation
// request 503'd while readiness reported the capability Ready. Deploying it here
// is what makes "federated lake access" real rather than documented.
//
// The 256-param ceiling is not a blocker: the module takes ONE typed config bag
// (catalogConfig) and the toggle rides the EXISTING loomBackends bag, so this
// adds ZERO top-level params anywhere (main.bicep is at 251/256).
//
// COST. minReplicas 0 — the same override duckdbTier applies below. The the module
// own default is 1 ("the catalog is on the metadata hot path"), which is the
// right shape for an operator who explicitly wants an always-warm catalog and the
// WRONG shape for a default-ON service; scale-to-zero makes "on by default" also
// ~$0/mo at idle, trading a container cold start on the first catalog call after
// an idle window. Admins get a DISABLE toggle (loomBackends.icebergCatalog =
// 'disabled'), never an enablement gate (loom_default_on_opt_out).
//
// SECURITY. The module defaults authMode=entra and, when no app registration can
// be pinned yet (from-scratch ARM cannot create a Graph object), deploys SEALED —
// authorization enforced against a sentinel `.invalid` audience nothing can mint
// — never anonymous, never crash-looping. Ingress is internal-only.
var icebergCatalogEnabled = (loomBackends.?icebergCatalog ?? 'enabled') != 'disabled'
var icebergCatalogActive = icebergCatalogEnabled && containerPlatform == 'containerApps' && deployAppsEnabled
// Emitted on the Console. Empty when the catalog is not deployed, so the gate
// honest-fails instead of pointing at an endpoint that does not answer.
var icebergCatalogUrl = icebergCatalogActive ? 'https://${icebergCatalog!.outputs.fqdn}' : ''

// ── N1/LU catalog AUDIENCE — a DEDICATED app registration (#3339) ─────────────
// MEASURED 2026-08-31 (the #3339 root-cause read): this module passed
// `entraClientId: effectiveMsalClientId` to BOTH the iceberg-catalog call below
// and the loom-unity call further down — i.e. the Console's own interactive
// SIGN-IN app registration. That registration carries `appRoles: []` and
// `oauth2PermissionScopes: []`, and apps/loom-unity/bin/loom-entrypoint.sh
// derives the catalog's accepted audiences as `api://<clientId>,<clientId>`.
// Two consequences, both real defects:
//
//   1. ANY console sign-in token is also a valid catalog subject token. The
//      authentication identity and the catalog's API audience were the same
//      Entra object, so the catalog had no way to distinguish "a human who
//      signed in to the console" from "a principal authorized to call the
//      catalog". That is a trust-boundary collapse, not a naming smell.
//   2. An API with zero exposed scopes and zero app roles cannot EXPRESS who
//      may call it at all — there is no claim for the catalog to check.
//
// The fix is the shape N7e already uses for Trino (`trinoAudienceClientId`
// above): an OPTIONAL pin on the existing loomBackends bag naming a DEDICATED
// app registration, so this adds ZERO top-level ARM params (admin-plane is at
// the 256-parameter ceiling).
//
//   loomBackends.unityAudienceClientId   client id of the dedicated catalog app
//
// The object is created by `scripts/csa-loom/bootstrap-catalog-app-reg.sh`,
// which creates a NEW Entra application with its own App ID URI and its own
// appRoles. It NEVER modifies the sign-in app: #3335 and the 2026-07-19 MSAL
// outage are both recorded consequences of writing to that object.
//
// UNPINNED IT FALLS BACK to effectiveMsalClientId, which is byte-for-byte
// today's behaviour — this change cannot make an existing estate worse, and it
// is what keeps the catalog reachable on an estate that has not yet run the
// bootstrap.
//
// ONE id for BOTH apps, deliberately: iceberg-catalog and loom-unity run the
// SAME image and serve two surfaces of one catalog, so a principal authorized
// for one is authorized for the other. Two audiences would be two different
// answers to a single question.
var unityAudienceOverride = string(loomBackends.?unityAudienceClientId ?? '')
var unityAudienceClientId = !empty(unityAudienceOverride) ? unityAudienceOverride : effectiveMsalClientId
// What the CONSOLE mints against on the upstream Iceberg hop
// (lib/azure/iceberg-catalog-client.ts `resolveIcebergAuth`). `api://<clientId>`
// is the audience the module pins on the catalog; `/.default` is the
// client-credentials scope form.
//
// EMPTY when the catalog is not deployed, or when nothing is pinnable at all —
// and empty is the CORRECT value there, not a gap: the client's own documented
// fallback is `api://<LOOM_MSAL_CLIENT_ID>/.default`, so emitting a fabricated
// value would assert an audience this deploy never established
// (deploy-integrity.md R7). With a pin present the client stops guessing.
var icebergConsoleAudience = icebergCatalogActive && !empty(unityAudienceClientId) ? 'api://${unityAudienceClientId}/.default' : ''

// ── N7e Federated SQL engine (Trino) — DEFAULT-ON deploy toggle ───────────────
// Deploys data-plane/loom-trino-aca.bicep: single-node Trino OSS (Apache-2.0)
// as a scale-to-zero, INTERNAL-ingress Container App backing LOOM_TRINO_URL and
// SQL Lab's "Federated SQL (Trino)" engine.
//
// DEFAULT-ON (opt-OUT) per .claude/rules — every Loom feature ships enabled.
// Trino used to be the ONE opt-in carve-out on the grounds that it needed a
// private AKS cluster; that premise no longer holds. Trino's supported
// single-process mode (coordinator + include-coordinator) runs the whole engine
// in one container, so it deploys here with `minReplicas: 0` and costs NOTHING
// at idle. The multi-node private-AKS module (data-plane/loom-trino-aks.bicep)
// remains as the OPT-IN SCALE-OUT path for large federations.
//
// The toggle rides the EXISTING loomBackends bag (`trino: 'enabled' | 'disabled'`)
// rather than a new top-level param, because admin-plane/main.bicep is at the
// hard ARM 256-parameter cap — the same trick as loomWarehouseBackend /
// loomPipelineBackend. Gated on containerApps + deployAppsEnabled exactly like
// wranglerActive / scriptRunnerActive, so it deploys on BOTH clouds (Commercial
// and the Gov boundaries, whose params set containerPlatform='containerApps').
// When inactive, LOOM_TRINO_URL is emitted empty and the engine picker
// honest-gates while DuckDB / Synapse Serverless keep SQL Lab fully functional.
var trinoEngineEnabled = (loomBackends.?trino ?? 'enabled') != 'disabled'
var trinoEngineActive = trinoEngineEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// Federation catalogs, in-template. apps/loom-trino/docker-entrypoint.sh renders
// one Trino catalog per LOOM_TRINO_CATALOG_<NAME> env var, so an operator adds a
// Postgres / MySQL / SQL Server / Kafka source declaratively through the SAME
// loomBackends bag instead of an out-of-band `az containerapp update
// --set-env-vars` that the next deploy would silently revert.
//   loomBackends.trinoCatalogs       — {NAME: '<connector props>'} → plain env
//   loomBackends.trinoCatalogSecrets — {NAME: '<kv secret uri>'}   → ACA secretRef
// Passwords therefore never land in the template or the ARM deployment history.
var trinoExtraEnv = loomBackends.?trinoCatalogs ?? {}
var trinoKeyVaultEnv = loomBackends.?trinoCatalogSecrets ?? {}

// ── N7e engine AUTHORIZATION (#2678) ─────────────────────────────────────────
// "Default-ON" is only acceptable when the thing that is on is SAFE. Round 1
// shipped Trino with no `http-server.authentication.type`, so internal ingress
// was the ONLY control and anything already on the CAE network could query the
// lake as any user, bypassing the BFF session check and the audit row.
//
// Engine-level Entra bearer authorization is now ON by default, with the
// accepted audience pinned to the Console's own app registration
// (effectiveMsalClientId — an explicit loomMsalClientId, else the app reg the
// in-bicep deploymentScript provisions). ARM cannot create a Graph object, so on
// a from-scratch install there is nothing to pin yet: the module then deploys
// the engine SEALED (sentinel audience nothing can mint, minReplicas 0, zero
// cost) instead of anonymous. The sign-in bootstrap that every estate must run
// anyway (csa-loom-post-deploy-bootstrap.yml) is what un-seals it.
//
// Both toggles ride the EXISTING loomBackends bag — no new top-level params:
//   loomBackends.trinoAuthMode          'entra' (default) | 'disabled'
//   loomBackends.trinoAudienceClientId  pin a DEDICATED app reg instead of the
//                                       Console's own client id
var trinoAuthMode = string(loomBackends.?trinoAuthMode ?? 'entra')
var trinoAudienceOverride = string(loomBackends.?trinoAudienceClientId ?? '')
var trinoAudienceClientId = !empty(trinoAudienceOverride) ? trinoAudienceOverride : effectiveMsalClientId
// What the CONSOLE is told, so the honest gate never has to guess the posture:
// 'entra' = enforced + reachable, 'sealed' = enforced + nobody can mint a token,
// 'disabled' = the explicit anonymous opt-out.
var trinoAuthPosture = trinoAuthMode == 'disabled' ? 'disabled' : (empty(trinoAudienceClientId) ? 'sealed' : 'entra')
// ── Always-warm opt-in (#3110) ───────────────────────────────────────────────
// Federated SQL is scale-to-zero BY DEFAULT and that stays the default: the
// engine costs nothing while nobody is querying, which is the reason the module
// exists. The cost of that is a cold start on the first query after an idle
// window, and an operator who would rather pay for a warm engine than pay that
// latency can now say so WITHOUT editing a module:
//
//   loomBackends.trinoMinReplicas = 1
//
// Rides the existing bag — no new top-level param, so this costs nothing against
// the 256-parameter deployment ceiling.
//
// A SEALED engine is pinned back to 0 no matter what was asked for. Sealed means
// enforced-with-no-mintable-audience: it is UP and serves NOBODY, so an
// always-warm replica would bill continuously for an engine that cannot answer a
// single query. Paying for that silently would be exactly the kind of cost the
// scale-to-zero default is there to avoid.
var trinoRequestedMinReplicas = int(loomBackends.?trinoMinReplicas ?? 0)
var trinoMinReplicas = trinoAuthPosture == 'sealed' ? 0 : trinoRequestedMinReplicas
// The resource the Console's UAMI asks Entra for. `api://<clientId>` is the
// audience the module pins on the engine; `/.default` is the client-credentials
// scope form. Empty whenever the engine is not enforcing a pinnable audience.
var trinoConsoleAudience = trinoAuthPosture == 'entra' ? 'api://${trinoAudienceClientId}/.default' : ''

// ── N7e catalog AUTHORIZATION (#2678) ────────────────────────────────────────
// The JWT authenticator above authenticates a caller; it does NOT decide WHICH
// catalogs that caller may query (an earlier round shipped no system access
// control, so every authenticated caller could query every catalog).
// loomBackends.trinoCatalogPolicy is the deployment's per-catalog grant table,
// forwarded to the Console as LOOM_TRINO_CATALOG_POLICY and enforced by the BFF
// (lib/azure/trino-authz.ts): built-in catalogs (system/jmx/memory + the Loom
// lake) are for tenant admins; each EXTERNAL federation catalog is
// DENY-BY-DEFAULT and reachable only through an explicit grant here — "signed-in"
// (any authenticated user) or a {groups|oids|upns} principal set. The engine's
// own file-based access control (apps/loom-trino/docker-entrypoint.sh) is the
// deny-by-default floor for a direct in-VNet caller that bypasses the BFF. Shape:
//   { "sales": "signed-in", "hr": { "groups": ["<entra-group-oid>"] } }
// An OBJECT in the params bag is serialized to the JSON string the BFF parses; a
// pre-serialized string is passed through unchanged. Empty => only the built-in
// catalogs are reachable (fully functional on a fresh install: no external
// catalog exists yet, so this is never a day-one gate).
var trinoCatalogPolicy = string(loomBackends.?trinoCatalogPolicy ?? '')

// ── LU-7 engine-compiled ABAC — the governance PULL wiring ───────────────────
// #2678 gave the engine a catalog floor and gave the BFF a per-caller catalog
// grant table. Neither knows anything about Loom's GOVERNANCE: a federated query
// got whatever row/column policy the source system happened to enforce.
//
// LU-7 compiles the SAME policy-as-code set that already drives Synapse / Unity
// Catalog / ADX into a Trino file-based access-control document (table grants,
// explicit denies, ROW FILTERS, COLUMN MASKS, plus the impersonation rule that
// lets the BFF present the signed-in principal) and the engine PULLS it from the
// Console on a refresh loop. That is why this is a URL the DEPLOY produces and
// not a value anyone types (.claude/rules/auto-bind-by-default.md §5): a policy
// edit in the Console reaches the engine within one refresh period with no
// redeploy, no image rebuild, and no operator step.
//
// The engine reaches the Console over the Container Apps Environment's internal
// name resolution (`http://loom-console`) — the same hop the setup-orchestrator
// and MAF callbacks already use — so the document never leaves the VNet.
//
// The pull is authenticated with a DEDICATED deterministic secret rather than
// the shared LOOM_INTERNAL_TOKEN, for the same reason rel-T10/B3 split the IQ
// MCP and CI tokens out: a leak of one internal path must not open the others.
// Delivered to BOTH apps as an ACA secretRef, so it is a literal nowhere.
var loomTrinoPolicyToken = guid(loomGeneratedSecretSeed, 'loom-trino-policy-token-v1')
var trinoPolicyRulesUrl = trinoEngineActive ? 'http://loom-console/api/governance/policy-code/engine-rules' : ''

// ── M1 loom-migrate estate-assessment reader — DEFAULT-ON deploy toggle ───────
// Backs LOOM_MIGRATE_URL (/admin/migrate + the audited /api/migrate/assess).
// Until 2026-07-28 data-plane/loom-migrate-aca.bicep was an out-of-band
// standalone entrypoint, so every fresh push-button deploy shipped with the
// `svc-loom-migrate` gate ON — a direct violation of loom_default_on_opt_out.md
// ("every feature ships ENABLED; admins get disable toggles, not enablement
// wizards"). It is now deployed BY THIS ORCHESTRATOR and env-wired below, in
// EVERY Container Apps boundary — Commercial AND Gov (GCC / GCC-High / IL5 all
// run containerPlatform=='containerApps'; see params/gcc-high.bicepparam). The
// reader is a stock python:3.11-slim FastAPI app with no sovereign-unavailable
// dependency, so there is no reason to boundary-gate it.
// Implemented as a `var` + a loomBackends bag key rather than a new top-level
// param for the SAME reason as wranglerEnabled/scriptRunnerEnabled: main.bicep
// is at/near the hard ARM 256-parameter cap.
// ADMIN OPT-OUT: loomBackends.loomMigrate = 'disabled'.
var loomMigrateEnabled = (loomBackends.?loomMigrate ?? 'enabled') != 'disabled'
var loomMigrateActive = loomMigrateEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ── #5524 loom-prpt-renderer — paginated-report (RDL) renderer, DEFAULT-ON ────
// Backs LOOM_PAGINATED_RENDER_URL + LOOM_REPORT_RENDERER (paginated-report
// export, the report designer's high-fidelity export, and the
// report-subscriptions job's render step). The only renderer in the estate was
// the hand-made `loom-prpt-r3` Container App (no bicep, no workflow), and both
// env vars were EMPTY on the Console, so paginated-report export was unwired —
// an auto-bind-by-default defect. integration/prpt-renderer.bicep was a
// standalone entrypoint nothing invoked; it is now deployed BY THIS ORCHESTRATOR
// in EVERY Container Apps boundary (stock python:3.12-slim + Flask/ReportLab/
// openpyxl/python-docx: no sovereign-unavailable dependency, so no boundary
// gate). Same `var` + loomBackends shape as loomMigrate (admin-plane/main.bicep
// is at the ARM 256-parameter cap). ADMIN OPT-OUT: loomBackends.prptRenderer =
// 'disabled'. An explicit loomPaginatedRenderUrl (an externally hosted Function
// renderer) always wins over the in-estate app.
var prptRendererEnabled = (loomBackends.?prptRenderer ?? 'enabled') != 'disabled'
var prptRendererActive = prptRendererEnabled && containerPlatform == 'containerApps' && deployAppsEnabled
var prptRendererName = 'loom-prpt-renderer'
// The URL every consumer reads. ACA's documented internal-ingress FQDN is
// `<app>.internal.<env-default-domain>` — derived here (same string
// loom-migrate's LOOM_MIGRATE_URL uses) rather than read from the module's
// `fqdn` output, so the Console app does not take a dependency on the renderer
// module (the appDeployments-dependsOn cycle documented at LOOM_MIGRATE_URL).
var paginatedRenderUrlEffective = !empty(loomPaginatedRenderUrl)
  ? loomPaginatedRenderUrl
  : (prptRendererActive ? 'https://${prptRendererName}.internal.${containerPlatformModule.outputs.caeDefaultDomain}' : '')

// ── N7a loom-risingwave streaming-SQL tier — DEFAULT-ON deploy toggle ─────────
// Backs LOOM_RISINGWAVE_URL (the streaming-sql item + /api/streaming-sql/*).
// Same story as loom-migrate: it was an out-of-band standalone entrypoint, so a
// fresh deploy shipped the `svc-loom-risingwave` gate ON. Now default-ON in
// EVERY Container Apps boundary, Commercial and Gov — RisingWave is a
// self-contained Apache-2.0 Rust binary with no external control plane, so it is
// as deployable in an IL5 enclave as in Commercial.
// COST: this tier CANNOT scale to zero (single-node RisingWave keeps MV + meta
// state in process). It runs minReplicas 1 at the smallest ACA-legal footprint
// (2.0 vCPU / 4.0Gi). BUDGET THE ACTIVE RATE — about $150/mo/cloud. ACA bills
// idle rates only while a replica stays under 0.01 vCPU AND under 1 KB/s
// (learn.microsoft.com/azure/container-apps/billing), and an engine running meta
// heartbeats, barriers and compaction does not. That is the disclosed price of
// honouring default-ON here.
// ADMIN OPT-OUT: loomBackends.risingwave = 'disabled'.
var risingwaveEnabled = (loomBackends.?risingwave ?? 'enabled') != 'disabled'
var risingwaveActive = risingwaveEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ── #2642 loom-redis-oss — the SOVEREIGN shared Redis substrate ───────────────
// Backs LOOM_RESULT_CACHE_REDIS (the PSR-5/6 shared query result cache).
//
// WHY IT IS SOVEREIGN-ONLY BY DEFAULT, and why that is not a parity failure.
// Loom's forward Redis path in the PUBLIC cloud is Azure Managed Redis
// (Microsoft.Cache/redisEnterprise, modules/shared/managed-redis.bicep) — a
// first-party managed service, and the right answer where it exists. It does NOT
// exist in Azure Government: Learn's AMR planning FAQ says *"Azure Managed Redis
// is only available in the global Azure cloud"*, and Microsoft Q&A
// (learn.microsoft.com/answers/a/12551338) states there is no announced ETA for
// any sovereign cloud. The sovereign alternative Azure DOES offer is the classic
// Azure Cache for Redis, which Microsoft turns off on 2028-10-01. Waiting for an
// AMR-in-Gov date that does not exist would leave GCC / GCC-High / IL5 with a
// dated dead end, so cloud-parity.md §3 applies — "where a cloud genuinely lacks
// a dependency, Loom supplies the Azure-native/OSS equivalent" — and the
// equivalent is a Valkey (BSD-3-Clause) Container App on the estate's own CAE,
// pulled from the estate's own ACR mirror, which runs in a disconnected IL5
// enclave. Same CAPABILITY in every boundary; different implementation where the
// platform forces one.
//
// COMMERCIAL DELIBERATELY DOES NOT GET THIS. Its path is the AMR cutover of the
// live `redis-loom-hband-*` cache, which is a SCHEDULED OPERATOR ACTION with its
// own change window — see docs/fiab/runbooks/redis-amr-cutover.md. Standing up a
// second, OSS cache next to it here would be the "just deploy new alongside it"
// shape deploy-integrity.md R5 forbids.
//
// AUTO-BIND (auto-bind-by-default.md §5): when active, the deploy PROVISIONS the
// cache, mints its credential into Key Vault, and SETS LOOM_RESULT_CACHE_REDIS /
// _PASSWORD / _TLS on the Console. There is no "set LOOM_X yourself" step.
//
// COST: ACA Consumption, 0.5 vCPU / 1.0Gi, minReplicas 1 (a cache that scales to
// zero loses every key each idle window, which is worse than no cache — it looks
// warm and never is). Budget the ACTIVE rate, roughly $35-40/mo/boundary.
// ADMIN OPT-OUT: loomBackends.redisOss = 'disabled' → the app is skipped,
// LOOM_RESULT_CACHE_REDIS is emitted empty, and the result cache runs on its
// in-process per-replica LRU with zero loss of function (it is a latency
// optimisation, never a correctness or availability dependency).
var redisOssEnabled = (loomBackends.?redisOss ?? 'enabled') != 'disabled'
var redisOssActive = redisOssEnabled && boundary != 'Commercial' && containerPlatform == 'containerApps' && deployAppsEnabled

// ── HYP-5 loom-directlake columnar scan/frame tier — DEFAULT-ON deploy toggle ─
// Backs LOOM_DIRECTLAKE_URL (/api/directlake/{scan,frame} + the semantic layer's
// columnar-cache-query.ts import-class path).
//
// THE DEFECT THIS CLOSES (#3291). This was the THIRD instance of the identical
// shape already fixed for `loomMigrate` and `risingwave` above, and it was the
// worst of the three: compute/loom-directlake-app.bicep was an out-of-band
// standalone entrypoint that NO orchestrator invoked, `LOOM_DIRECTLAKE_URL` was
// emitted here as a hard-coded empty string, and NO CI lane built the
// loom-directlake image — so the honest 503 the BFF returned named a bicep
// module the platform never deployed and an image nobody ever produced. Under
// auto-bind-by-default.md §5 ("infra prerequisites are DEPLOYED, not
// requested") an unreachable remediation is not an honest gate, it is the
// defect. The service had also never been COMPILED anywhere in the repository —
// .github/workflows/loom-directlake-ci.yml is the lane that now proves it does.
//
// THE STATED REASON FOR OUT-OF-BAND DEPLOYMENT WAS FALSE. Both the module header
// and scripts/ci/check-env-sync.mjs justified it as "admin-plane/main.bicep at
// the 256-param ceiling". Measured at the time of this change: 238 params, 18 of
// headroom — and invoking a module needs no new parent param at all when the
// values come from existing ones, which is why this block adds ZERO params. The
// ARM 256 cap is per-deployment; a child module's params do not count against
// its parent's. Same misconception previously corrected for loomMigrate,
// risingwave and loom-unity.
//
// COST: like risingwave, this tier CANNOT scale to zero — retaining framed
// columns warm between scans is the ENTIRE point of a Direct-Lake-equivalent
// (PRP §6.3). The module's own defaults are minReplicas 1 / 2.0 vCPU / 4Gi; the
// call site below pins the smallest ACA-Consumption-legal always-on footprint
// and caps maxReplicas at 2 to bound the aggregate warm-cache memory bill.
// BUDGET THE ACTIVE RATE (~$150/mo/cloud, same arithmetic as risingwave).
//
// WHY DEFAULT-ON AND NOT OPT-IN (cloud-parity.md): Direct Lake's outcome is
// exactly what a sovereign customer cannot buy — Fabric/Power BI Premium has no
// Gov data plane, and this repo's own comments record AAS as "Gov-scarce + on a
// retirement track". Shipping the OSS equivalent opt-in would give the boundary
// with the greatest need the least product. Same argument as Loom Unity.
// ADMIN OPT-OUT: loomBackends.directLake = 'disabled'.
var directLakeSvcEnabled = (loomBackends.?directLake ?? 'enabled') != 'disabled'
var directLakeSvcActive = directLakeSvcEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ── Weave (Semantic Ontology) Postgres + Apache AGE — TOPOLOGY-INDEPENDENT ────
// Backs LOOM_WEAVE_PG_FQDN (weave-ontology-store.ts object/link/action write-back)
// AND LOOM_PGVECTOR_HOST (pgvector-client.ts / feature-store-client.ts).
//
// THE DEFECT THIS CLOSES (#3371, and the pgvector half of #3372). The ONLY module
// that deployed a Weave PG server was landing-zone/postgres-weave.bicep, invoked
// from landing-zone/main.bicep. main.bicep gates the landing zone on
//     var deployLandingZones = effectiveTopology != 'tenant'
//     var useSingleDlz       = deployLandingZones && effectiveTopology == 'single-sub'
// and derived the FQDN as `(useSingleDlz && weaveOntologyEnabled) ? … : ''`.
//
// MEASURED: every shipped param file — commercial.bicepparam, commercial-full,
// gcc, gcc-high, il5 and tenant-dmlz — sets `topology = 'tenant'`. So
// useSingleDlz is FALSE on all of them, no landing zone deploys, NO Weave PG
// server exists, and the FQDN ternary takes the empty branch while
// weaveOntologyEnabled still defaults true. The capability was ON with a blank
// host on EVERY boundary we ship, Commercial included — not only in Gov as
// #3371 framed it. cloud-parity.md calls that INCOMPLETE, and
// auto-bind-by-default.md §5 calls "the operator sets LOOM_WEAVE_PG_FQDN" the
// violation.
//
// THE FIX IS THE ONE THIS FILE ALREADY USES TWICE. `consoleCosmos`
// (deployConsoleCosmos && !useSingleDlz) and `uatResultsStore` are both
// admin-plane-scoped precisely so they exist in tenant / single-sub / multi-sub
// alike; the uatResultsStore comment names this exact bug class — "the
// topology-dependence that made LOOM_UAT_RESULTS_ACCOUNT blank on every shipped
// bicepparam is gone". This is that, for Weave.
//
// WHY `empty(loomWeavePgFqdn)` IS THE RIGHT CONDITION: a non-empty value means
// the orchestrator already has a DLZ-hosted server for us to bind, so deploying
// a second one would be the "silently duplicate" failure deploy-integrity.md R5
// forbids. Empty means nobody supplied one — so the platform deploys it rather
// than asking. No new param: the opt-out rides the existing loomBackends bag
// (main.bicep sets `weaveOntology` from its weaveOntologyEnabled param), which
// is the R0-sanctioned lever now that this file sits at 238/256.
//
// COST: one Standard_B1ms Burstable flexible server with 32 GB storage — the
// cheapest functional size, and the same SKU the DLZ path already deploys. It
// serves BOTH the AGE graph and pgvector (postgres-weave.bicep now allowlists
// AGE,VECTOR), so this is one server for two capabilities rather than two.
// ADMIN OPT-OUT: observabilityConfig.backendOverrides = { weaveOntology: 'disabled' }
// (or the weaveOntologyEnabled=false root param, which maps to the same key).
//
// ── THE POSTGRES QUOTA GATE, WHICH THIS DERIVATION USED TO BYPASS (3449d) ─────
// `postgresQuotaAvailable` is designated THE cloud-parity gate for
// Microsoft.DBforPostgreSQL/flexibleServers by the comment block below (~L1180),
// and BOTH Gov param files pin it false:
//     params/gcc-high.bicepparam  param postgresQuotaAvailable = bool(readEnvironmentVariable('LOOM_POSTGRES_QUOTA_AVAILABLE', 'false'))
//     params/il5.bicepparam       (same line)  — cited by NAME, not line number,
//                                 because both files were re-edited in this story
//                                 and a stale line citation is a claim that has
//                                 quietly stopped being true.
// Every other Postgres consumer in this file routes through it —
// `airflowPostgresAllowed` (the Airflow metadata DB) and `postgresStoresAllowed`
// (DuckLake + Loom Unity). This one did not: it was
// `weaveOntologyBackendEnabled && !weavePgSuppliedByDlz`, full stop. So the
// server was attempted on a path that never consults the gate its own param
// file pins false, and the deploy died on it.
//
// MEASURED (live GCC-High leaf, resource psql-loom-weave-default-dcmt6cqoezlgs;
// receipt: GitHub Actions run 32019775757, `deploy-fiab-gcch`, 2026-08-17,
// conclusion=failure — per the Gov access rule a Gov observation comes from an
// Actions run, never local `az`):
//     ParameterOutOfRange -> The value of the 'Version' should be in: []
// The permitted-version set came back EMPTY. That is stated here only as far as
// it is established (deploy-integrity.md R7): an EMPTY set is satisfied by NO
// value, so no `postgresVersion` — 16, 15, 14 — can clear it, and "bump the
// version" is provably the wrong fix.
//
// WHY the set is empty is NOT established and is NOT claimed here. The ARM
// message does not say, and that run's own failure classifier logged the leaf as
// `ParameterOutOfRange -> unknown` ("No cause is asserted ... Unknown fails
// closed"). In particular it must NOT be read as "Postgres cannot be
// provisioned in Gov": params/gcc-high.bicepparam and params/il5.bicepparam both
// state, with Microsoft Learn citations, that PostgreSQL Flexible Server IS an
// Azure Government service, and pin the flag false as a deliberate posture hold
// pending an ACR mirror of `apache/airflow` and a private endpoint for that
// host. Read those files before concluding anything about the boundary. Either
// way, THIS deployment must not attempt the server while the flag is false —
// which is exactly the condition postgresQuotaAvailable encodes.
//
// The override rides the loomBackends bag under its own key (`weavePostgres`),
// the same lever airflowPostgres/postgresStores use, so a Gov boundary with
// CONFIRMED flexibleServers quota can turn just this one back on:
//     observabilityConfig.backendOverrides = { weavePostgres: 'enabled' }
// Default = postgresQuotaAvailable ⇒ a NO-OP on every Commercial estate (the
// param defaults true and no shipped Commercial bicepparam sets it false).
//
// WHAT THIS DOES **NOT** DO — stated plainly, because cloud-parity.md would
// otherwise be half-satisfied. Honouring the gate turns a HARD DEPLOY FAILURE
// into a REGISTERED HONEST GATE: LOOM_WEAVE_PG_FQDN is emitted empty, and the
// Console already gates on exactly that (gates/registry/builders.ts
// 'svc-weave-ontology' / legacy code weave_ontology_not_configured;
// apps/app-resources.ts throws a named error rather than dialling a host that
// does not exist). That makes the rest of the Gov deploy succeed. It does NOT
// give Gov the Weave ontology graph store — under cloud-parity.md the capability
// is INCOMPLETE in Gov until an Azure-native/OSS equivalent backs it there, and
// that substitute is deliberately NOT in this change.
var weaveOntologyBackendEnabled = (loomBackends.?weaveOntology ?? 'enabled') != 'disabled'
var weavePgSuppliedByDlz = !empty(loomWeavePgFqdn)
var weavePgOverride = toLower(string(loomBackends.?weavePostgres ?? ''))
var weavePgAllowed = weavePgOverride == 'enabled' ? true : (weavePgOverride == 'disabled' ? false : postgresQuotaAvailable)
var weavePgLocalActive = weaveOntologyBackendEnabled && !weavePgSuppliedByDlz && weavePgAllowed

// ── OSS MapLibre tile server (GCC-High / sovereign Azure Maps replacement) ─────
// mapsTileServerEnabled (var, default: Gov boundaries only — same 256-param-cap
// rationale as wranglerEnabled/scriptRunnerEnabled above): deploys the
// loom-maps-tiles ACA app (compute/loom-maps-app.bicep, tileserver-gl) that serves
// the MapLibre basemap + tiles in-VNet where Azure Maps has no Government data
// plane. Commercial/GCC keep the Azure Maps path (azureMapsEnabled). The tile
// server is internal-ingress; the browser reaches it ONLY through the Console
// proxy /api/maps/tiles/*. When active, LOOM_MAPS_BACKEND=maplibre +
// LOOM_MAPS_TILE_URL are emitted on the Console app below. Needs the
// loom-maps-tileserver image in ACR (built by the app-deploy workflow); until then
// the map surfaces honest-gate on LOOM_MAPS_TILE_URL — the aggregate rows render.
var mapsTileServerEnabled = (boundary == 'GCC-High' || boundary == 'IL5')
var mapsTileServerActive = mapsTileServerEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ── Day-one OSS Apache Airflow host (rel-T86) — deploy toggle ──────────────────
// airflowHostEnabled (var, default true — same 256-param-cap rationale as
// scriptRunnerEnabled above): deploys the loom-airflow ACA host + its Postgres
// metadata DB + DAG/logs file shares (admin-plane/airflow.bicep) so the
// airflow-job item works out-of-box with NO Fabric capacity / ADF WOM env. When
// off (or on an AKS boundary, or before apps deploy) the airflow-job editor
// still renders + honest-gates on LOOM_AIRFLOW_ENDPOINT. A per-item BYO webserver
// URL remains an opt-in override regardless.
var airflowHostEnabled = true
// CLOUD PARITY (.claude/rules/cloud-parity.md) — `postgresQuotaAvailable` used to
// gate THREE unrelated Postgres consumers with one switch: this Airflow host, the
// DuckLake catalog store, and LU-1's Loom Unity catalog store. Both Gov
// bicepparams pin it false (params/gcc-high.bicepparam, params/il5.bicepparam),
// and the REASON they pin it false is entirely about THIS host — its metadata
// Postgres is invoked with `privateEndpointsEnabled: false`, i.e.
// publicNetworkAccess=Enabled plus an AllowAllAzureServicesAndResourcesWithinAzureIps
// firewall rule, which is a documented Commercial carve-out and an unreviewed
// posture in a sovereign boundary.
//
// The collateral damage was the whole point of the Gov product: Databricks Unity
// Catalog does not exist in Azure Government, so Loom Unity IS the Gov catalog —
// and it was being denied its durable, backed-up, Entra-only Postgres store
// because a DIFFERENT service's network posture had not been reviewed. Commercial
// got `persistenceBackend: 'postgres'`; Gov got `'h2-ephemeral'`, an EmptyDir that
// loses every catalog object on container restart and is forced to maxReplicas 1.
// Same feature name, materially lesser product, in the boundary that needs it most.
//
// So the switch is split. `airflowPostgres` gates THIS host; `postgresStores`
// gates the two catalog stores (kept together on purpose — see the zone-collision
// contract on loomUnityPostgres below, which requires
// loomUnityPostgresActive ⊆ ducklakeCatalogActive). Both default to
// `postgresQuotaAvailable`, so this change is a NO-OP on every existing estate;
// it only makes the Gov catalog's durable store reachable without dragging the
// Airflow host along. Rides the existing loomBackends bag because both main.bicep
// (251/256) and this module are at the hard ARM 256-parameter cap.
var airflowPostgresOverride = toLower(string(loomBackends.?airflowPostgres ?? ''))
var airflowPostgresAllowed = airflowPostgresOverride == 'enabled' ? true : (airflowPostgresOverride == 'disabled' ? false : postgresQuotaAvailable)
var airflowHostActive = airflowHostEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && airflowPostgresAllowed

// Airflow admin (+ Postgres + REST Basic-auth) password. UNPREDICTABLE and STABLE.
//
// STABLE: it is derived from loomInternalToken, the estate-owned value every
// deploy path adopts from the live console (#3056), and NOT from
// loomGeneratedSecretSeed. That seed defaults to newGuid() and ARM re-evaluates it
// on EVERY deployment, so the old derivation reset the Postgres admin password on
// each full deploy. A loom-airflow revision that was not replaced kept the previous
// value in its ACA secret and retried it against the server. Greenfield (nothing to
// adopt) still mints from the seed once; the next deploy adopts that value, so the
// password does not move again.
//
// ROTATION: rotate the internal token per docs/fiab/runbooks/internal-token-ownership.md;
// the next deploy re-derives this password, resets the server, and (via the
// credential fingerprint env in airflow.bicep) moves loom-airflow to a new revision
// in the same apply. Do NOT reintroduce a per-deploy input here:
// scripts/ci/check-airflow-pg-private.mjs fails on it.
//
// UNPREDICTABLE: loomInternalToken is secret, so this is NEVER guid(rg.id,
// <public-const>), which would be offline-derivable. Character set [A-Za-z0-9!]
// keeps it URL-safe in the SQLAlchemy DSN. The SAME value is passed to the airflow
// module (@secure()) AND injected to the Console as the ACA secret
// `loom-airflow-admin-password`.
var airflowAdminPassword = 'Af7${uniqueString(loomInternalToken, 'loom-airflow-admin-v1')}!Qz'
var airflowWebserverSecretKey = uniqueString(loomInternalToken, 'loom-airflow-wsk-v1')

// ── Private Postgres for Airflow + Weave ──────────────────────────────────────
// Both servers sit behind a private endpoint in the hub snet-private-endpoints with
// publicNetworkAccess Disabled. They resolve through ONE privatelink.postgres zone
// on the hub VNet (ZONE-COLLISION CONTRACT, see ducklakeCatalog below): the zone
// the DuckLake catalog store owns when it deploys; otherwise the same-named zone
// declared by postgres-private-zone.bicep (byte-compatible with the DuckLake
// module's zone + link names). Weave also deploys when apps are off (phase 1 of
// the two-phase path), when DuckLake is not, so the fallback is required.
var postgresZoneFallbackActive = (airflowHostActive || weavePgLocalActive) && !ducklakeCatalogActive

module postgresPrivateZoneFallback 'postgres-private-zone.bicep' = if (postgresZoneFallbackActive) {
  name: 'postgres-private-zone'
  params: {
    hubVnetId: network.outputs.hubVnetId
    complianceTags: complianceTags
  }
}

var postgresPrivateDnsZoneId = ducklakeCatalogActive ? ducklakeCatalog!.outputs.privateDnsZoneId : (postgresZoneFallbackActive ? postgresPrivateZoneFallback!.outputs.privateDnsZoneId : '')

// ── N8 lab 1 — DuckLake catalog metadata store (default-ON) ───────────────────
// ducklakeCatalogEnabled (var, default true — same 256-param-cap rationale as
// airflowHostEnabled / scriptRunnerEnabled above): deploys the DuckLake catalog
// Postgres Flexible Server (data-plane/ducklake-catalog-postgres.bicep) and
// binds LOOM_DUCKLAKE_CATALOG_URL on the Console via a Key Vault secretRef.
//
// Until 2026-07 `svc-ducklake-catalog` was documented as "operator-provided …
// not bicep-emitted" — a day-one gate the operator had to close by hand, which
// is precisely the opt-IN posture loom_default_on_opt_out forbids. It is now
// deployed by default so a FRESH push-button deploy lights the gate.
//
// Gated on postgresQuotaAvailable for the SAME reason as the Airflow metadata
// DB: that flag says whether THIS deployment should attempt
// Microsoft.DBforPostgreSQL/flexibleServers. It must NOT be read as "the
// subscription is quota-restricted" — both shipped Gov param files state, with
// Microsoft Learn citations, that PostgreSQL Flexible Server IS an Azure
// Government service and pin the flag false as a deliberate posture hold; read
// the reason next to the assignment in params/gcc-high.bicepparam. Either way
// it is an Azure-side gate, NOT a Fabric one — when it trips the DuckLake editor
// renders in full and honest-gates with a Fix-it, and every other surface is
// unaffected. Cost: one Standard_B1ms burstable server ≈ $16/mo/cloud (see the
// module).
//
// ROUND-3 FIX — the activation gate now matches `airflowHostActive` exactly
// (`containerApps && deployAppsEnabled && postgresQuotaAvailable`). Round 2
// gated only on postgresQuotaAvailable, which billed the B1ms in two states
// where NOTHING can consume it:
//   * the documented two-phase from-scratch PHASE 1 (`deployAppsEnabled=false`,
//     no-vaporware.md) — the store came up, wrote its DSN to Key Vault, and
//     billed while no Console and no DuckDB tier existed;
//   * an AKS boundary — `duckdbTierActive` requires containerApps, so the engine
//     that runs the `ATTACH` is never deployed and the catalog has no reader.
// Postgres Flexible Server has no scale-to-zero tier, so an unconsumed server is
// a permanent charge, not an idle one. Default-ON must be free-at-idle; this is
// how it becomes free BEFORE the app tier exists too.
var ducklakeCatalogEnabled = true
// See the airflowPostgres block above. `postgresStores` gates the DuckLake
// catalog store AND (below) LU-1's Loom Unity store as ONE unit — the
// zone-collision contract on loomUnityPostgres requires
// loomUnityPostgresActive ⊆ ducklakeCatalogActive, so they must flip together.
// Default = postgresQuotaAvailable ⇒ no behaviour change on any existing estate.
// A Gov boundary with confirmed Microsoft.DBforPostgreSQL/flexibleServers quota
// sets `observabilityConfig.backendOverrides = { postgresStores: 'enabled' }`
// and gets the SAME durable catalog Commercial has, with the Airflow host still
// off (its own key still resolves to postgresQuotaAvailable=false).
var postgresStoresOverride = toLower(string(loomBackends.?postgresStores ?? ''))
var postgresStoresAllowed = postgresStoresOverride == 'enabled' ? true : (postgresStoresOverride == 'disabled' ? false : postgresQuotaAvailable)
var ducklakeCatalogActive = ducklakeCatalogEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && postgresStoresAllowed

// DuckLake Postgres administrator password. UNPREDICTABLE — derived from
// loomGeneratedSecretSeed (newGuid()), NEVER guid(rg.id, <public-const>).
// Character set [A-Za-z0-9!] keeps it URL-safe inside the libpq DSN. It is
// passed @secure() to the module, which assembles the DSN and writes it to Key
// Vault; the Console binds it as a secretRef and NEVER as a plain env value.
var ducklakePgPassword = 'Dl7${uniqueString(loomGeneratedSecretSeed, 'loom-ducklake-pg-v1')}!Qz'
var ducklakeCatalogUrlSecretName = 'loom-ducklake-catalog-url'

// ── N8 lab 3 — S3-compatible ADLS gateway: DEFAULT-ON again (#2682 / D16) ─────
// HISTORY, kept because it is the reason this is not a plain feature flag. The
// gateway was designed default-ON, then PULLED to opt-in in PR #2640 round 4 for
// two reasons, both now closed:
//   1. SUPPLY CHAIN. The image resolved to an anonymous
//      `docker.io/andrewgaul/s3proxy:3.3.0` pull on every shipped lane, because
//      the ACR coordinate arrived only via `hubCoordinates` and no producer of
//      dlz-attach parameters passed one. CLOSED: the upstream coordinate now
//      lives in platform/fiab/images/upstream-images.json, is imported BY DIGEST
//      into each cloud's ACR by scripts/ci/mirror-upstream-images.sh, and
//      data-plane/s3-gateway-aca.bicep REQUIRES `acrLoginServer` — it has no
//      public-pull branch left to fall into. Both this admin-plane call and the
//      dlz-attach call in platform/fiab/bicep/main.bicep supply it.
//   2. THE DOCUMENTED KEY VAULT SECRETS DID NOT EXIST on the lane that could
//      deploy (`keyVaultId: ''`), while the tutorial, the editor's connect
//      snippet and the Admin env-check all told operators to read
//      loom-s3-gateway-access-key / -secret-key. CLOSED: both call sites now
//      pass a real Key Vault.
//
// The opt-in posture that survived in the meantime was a standing violation of
// the default-ON die-hard rule (`loom_default_on_opt_out` / auto-bind-by-default
// §5: infra prerequisites are DEPLOYED, not requested) — and the env-check spec
// had drifted into contradicting its own VALUE_HINT, which described a
// bicep-wired URL while the spec carried `optIn: true`. Restored here.
//
// `!empty(loomStorageAccount)` is a REAL condition, not a stub: a proxy with no
// account to front would be a wired URL that 404s every bucket (no-vaporware).
// On tenant topology this module leaves loomStorageAccount EMPTY because no DLZ
// exists yet — so on that path the gateway is deployed by the **dlz-attach pass**
// instead (platform/fiab/bicep/main.bicep `dlzAttachS3Gateway`, which also
// patches LOOM_S3_GATEWAY_URL onto the already-running Console). Container Apps
// only (an AKS boundary deploys this workload via the cluster GitOps path) and
// only once the apps tier is on.
var s3GatewayEnabled = (loomBackends.?s3Gateway ?? 'enabled') != 'disabled'
// BINDING vs GRANTING — the two were conflated here, and the conflation is what
// left this capability with NO deploy path at all on the live estate (#3337).
//
// The old condition was `… && loomStorageGrantable`, i.e. "deploy the gateway
// only when the lake is in THIS subscription". `loomStorageGrantable` answers a
// question about RBAC, and it was being used to answer a question about
// DEPLOYABILITY. Those are different:
//
//   * BINDING the gateway to the lake is cross-subscription SAFE. Look at what
//     `s3-gateway-aca.bicep` actually dereferences: a Key Vault (passed by id,
//     in this RG) and nothing else. `lakeStorageAccountName` reaches it as a
//     PLAIN STRING that becomes a container env var. A string can never fail a
//     deployment — this module has none of the unscoped `existing` shape that
//     failed two Commercial deploys on 2026-08-13 (#3333, #3329, #3365).
//   * GRANTING is genuinely impossible in-deployment when the lake is in another
//     subscription, which is why `s3GatewayLakeRbac` below keeps
//     `loomStorageGrantable` — that condition is now load-bearing rather than
//     redundant, and the cross-sub case is owned by
//     `main.bicep`'s `dlzLakeGrantPass` (data-plane/dlz-lake-grant-pass.bicep,
//     #3336), which runs at `resourceGroup(<lakeSub>, <lakeRg>)`.
//
// MEASURED CONSEQUENCE of the conflation, live Commercial 2026-08-13: the lake
// is bound (`loomStorageAccount = saloomdefault…`) but lives in the DLZ
// SUBSCRIPTION, so `loomStorageAccountSameSub` is false, so `loomStorageGrantable`
// is false, so this path closed — while `main.bicep`'s `dlzAttachS3Gateway`
// closed too because it requires `topology == 'dlz-attach'` and this estate is
// `tenant`. BOTH paths shut: no `loom-s3-gateway` container app existed while 28
// other Loom apps ran.
//
// WHAT REPLACES IT. `!empty(loomStorageAccount)` is the deploy condition (a proxy
// with no account to front would be a wired URL that 404s every bucket —
// no-vaporware), AND `loomStorageWillBeGranted` — the grant must have an OWNER,
// here or in the cross-sub pass. This is NOT a softening: shipping the gateway
// bound-but-ungranted would be a wired URL that 403s every bucket, which is worse
// than the honest block, so the gateway still does not deploy when nobody can
// grant. It then honest-gates with a Fix-it naming the exact role and scope
// (svc-s3-gateway in the gate registry).
//
// On tenant topology with NO lake at all, `loomStorageAccount` is empty and the
// gateway is still deployed by the dlz-attach pass when a DLZ later attaches.
var s3GatewayActive = s3GatewayEnabled && containerPlatform == 'containerApps' && deployAppsEnabled && !empty(loomStorageAccount) && loomStorageWillBeGranted

// ── N2b/N3 — loom-duckdb serving tier (default-ON) ────────────────────────────
// The engine that runs DuckLake's `ATTACH 'ducklake:postgres:<dsn>'` and every
// other DuckDB-backed surface. Nothing invoked data-plane/duckdb-aca.bicep
// before this change, so LOOM_DUCKDB_URL was emitted by NO bicep and the
// DuckLake catalog gate above was cosmetic — the Postgres store deployed and
// billed while the editor still honest-gated on `duckdb_tier_required`.
// Scale-to-zero + 1 vCPU / 2 GiB overrides are applied at the module call so
// default-ON is ~$0 at idle (see the block there).
var duckdbTierEnabled = true
var duckdbTierActive = duckdbTierEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ── LU (#2681) — Loom Unity, the Unity-Catalog-compatible OSS metastore ───────
// DEFAULT-ON in EVERY boundary. Previously `compute/loom-unity-app.bicep` was a
// standalone out-of-band entrypoint invoked ONLY by `gov-uc-purview-wire.yml`,
// so a from-scratch deploy stood up NO catalog on Commercial at all and, on Gov,
// the catalog existed only because a human had dispatched that workflow once.
// `LOOM_UNITY_URL` was therefore emitted by NO bicep — which is precisely the
// shape `.claude/rules/auto-bind-by-default.md` §5 forbids ("the value must be
// produced by the deploy"), and it is what let the `svc-loom-unity-authz` gate
// read PASS forever: `appliesWhenPresent` scopes that check to estates where
// LOOM_UNITY_URL is set, so an ABSENT catalog reported ready. Deploying it here
// is what makes that gate MEAN something.
//
// AUTHORIZATION IS NOT OPTIONAL ON THIS PATH. The the module own default is
// `authMode: 'entra'`, and when no audience can be pinned it deploys SEALED
// (minReplicas 0, an unroutable audience) rather than silently downgrading to an
// anonymous catalog — that downgrade WAS #2643. #2974 then closed the other half
// (the Console principal is auto-bound as an ENABLED Unity user over SCIM at
// container boot, because an Entra app-only token carries no `email` claim and
// upstream `AuthService` resolves the caller as `sub` = the object id). Both
// halves are wired below; neither is skippable from here.
var loomUnityEnabled = (loomBackends.?unity ?? 'enabled') != 'disabled'
var loomUnityActive = loomUnityEnabled && containerPlatform == 'containerApps' && deployAppsEnabled
// PERSISTENCE. The durable store is an Entra-only, private-endpoint-only
// Postgres Flexible Server (data-plane/loom-unity-postgres.bicep). Where the
// sovereign Postgres store gate trips (`postgresStores` — gcc-high/il5
// .bicepparam default `postgresQuotaAvailable=false`, which that key inherits)
// we deploy the catalog ANYWAY on an EmptyDir H2
// store — `dbEphemeral: true`, byte-identical to what gov-uc-purview-wire.yml
// has been deploying on Gov since 2026-07-15. That is a FUNCTIONAL catalog whose
// metadata does not survive a restart; it is NOT the H2-on-Azure-Files variant,
// which CrashLoopBackOffs on Gov because the CIFS mount blocks container start.
// Skipping the catalog entirely on the one cloud that has no Databricks Unity
// Catalog endpoint would have been the worse trade.
var loomUnityPostgresActive = loomUnityActive && postgresStoresAllowed
// loom-risingwave Postgres-wire root password. Same construction and the same
// reasoning as airflowAdminPassword above: UNPREDICTABLE, derived from
// loomGeneratedSecretSeed (newGuid()), NEVER guid(rg.id, <public-const>).
// WHY IT IS MANDATORY: RisingWave ships `root` with NO password, and a
// Container Apps environment gives every app a pod IP in the SAME
// infrastructure subnet — so loom-script-runner and loom-udf-runtime (which
// execute user-supplied code) sat one TCP connect away from a root shell on the
// streaming database when this app was briefly live on 2026-07-29. No ACA
// ipSecurityRestrictions rule can separate CAE siblings, and neither can a
// dedicated environment; only a credential they do not hold can. It is written
// to Key Vault (below) and bound on BOTH the engine and the Console as a
// KEY-VAULT-BACKED Container Apps secretRef — never a plain env literal.
// The value below is used ONLY when the secret does not exist yet
// (keyvault.bicep, @onlyIfNotExists).
var risingwaveRootPasswordSecretName = 'loom-risingwave-root-password'
var risingwaveRootPassword = 'Rw7${uniqueString(loomGeneratedSecretSeed, 'loom-risingwave-root-v1')}!Qz'
var risingwaveRootPasswordSecretUri = '${keyvault.outputs.keyVaultUri}secrets/${risingwaveRootPasswordSecretName}'

// loom-redis-oss `requirepass` credential (#2642). Same construction and the
// same reasoning as risingwaveRootPassword above: UNPREDICTABLE, derived from
// loomGeneratedSecretSeed (newGuid()), NEVER guid(rg.id, <public-const>) — a
// public-constant salt is derivable by anyone holding Reader on the RG.
// WHY IT IS MANDATORY: Valkey, like Redis, ships with NO authentication, and a
// Container Apps environment gives every app a pod IP in the SAME infrastructure
// subnet — so loom-script-runner and loom-udf-runtime, whose purpose is running
// user-supplied code, would sit one TCP connect away from the shared cache. That
// is the identical exposure that shipped on loom-risingwave (2026-07-29) and
// loom-unity (#2643). No ACA ipSecurityRestrictions rule can separate CAE
// siblings; only a credential they do not hold can. It is written to Key Vault
// (below) and bound on BOTH the cache and the Console as a KEY-VAULT-BACKED
// Container Apps secretRef — never a plain env literal, and never an output.
var redisOssPasswordSecretName = 'loom-redis-oss-password'
var redisOssPassword = 'Rd7${uniqueString(loomGeneratedSecretSeed, 'loom-redis-oss-v1')}!Qz'
var redisOssPasswordSecretUri = '${keyvault.outputs.keyVaultUri}secrets/${redisOssPasswordSecretName}'

@description('Whether THIS deployment should attempt Microsoft.DBforPostgreSQL/flexibleServers. Forwarded from main.bicep (same name, same meaning). When false, every Postgres-backed component in this module is SKIPPED so the core app-tier still deploys — the airflow-job editor honest-gates on LOOM_AIRFLOW_ENDPOINT, the Weave ontology editor on LOOM_WEAVE_PG_FQDN, and Loom Unity falls back to its EmptyDir H2 store. WHY a given boundary sets it false is recorded in that boundary\'s .bicepparam next to the assignment — read it there rather than assuming a quota restriction; both shipped Gov param files state, with Microsoft Learn citations, that PostgreSQL Flexible Server IS available in Azure Government and pin it false as a deliberate posture hold. If a subscription genuinely IS quota-restricted, https://aka.ms/postgres-request-quota-increase is the request path. NOT a Fabric dependency.')
param postgresQuotaAvailable bool = true

@description('Static private IP the DNS Private Resolver INBOUND endpoint holds (network.bicep); empty means dynamic allocation. IMMUTABLE on the live resource — both the allocation method and the address — so a literal that matches one estate fails every other one. It has already broken Commercial as Static (#2775) and GCC-High as Dynamic (#3754). The deploy lane DISCOVERS the live value with scripts/ci/resolve-dns-inbound-allocation.mjs and passes it here; greenfield leaves it empty and gets a dynamically-allocated endpoint, and an unreadable control plane refuses rather than guessing (deploy-integrity.md R5.3/R7). Do NOT pin this per boundary in a .bicepparam.')
param dnsResolverInboundStaticIp string = ''

@description('Loom version label shown in the UI (/admin/updates) + /api/version. Wired to LOOM_VERSION / NEXT_PUBLIC_LOOM_VERSION. NOTE (#1468): /api/version now reads the authoritative version from the image\'s package.json (release-please-synced), so this env is a fallback override only. Default tracks the release-please manifest (.release-please-manifest.json); the top-level main.bicep passes its own loomVersion. Kept in sync so a clean default deploy never shows a stale label.')
param loomVersion string = '0.45.0'

@description('Loom Synapse workspace name (for env-var wiring on loom-console). Default uses the single-sub DLZ convention.')
param loomSynapseWorkspace string = 'syn-loom-default-${location}'

@description('Loom Synapse Dedicated SQL pool name.')
param loomSynapseDedicatedPool string = 'loompool'

@description('Direct Lake warm-cache TTL in seconds. Semantic-model "Direct Lake query" requests within this window are served from the Power BI in-memory VertiPaq cache; older queries fall back transparently to Synapse Serverless OPENROWSET over the Gold Delta files. 0 = always Serverless. Default 3600 (1 hour).')
param loomDlCacheTtlSeconds int = 3600
@description('Entra group object ID whose members may run the Ops Admin Copilot ARM/config actions (scale capacity, toggle the Synapse outbound-access policy, create workspaces). Empty = any signed-in admin (matches the rest of the admin pane). Recommended: a dedicated "Loom Ops Admins" group. Membership is checked via Microsoft Graph transitiveMembers using the Console UAMI Group.Read.All AppRole (already granted by identity-graph-rbac).')
param loomOpsAdminEntraGroup string = ''

@description('Power Platform environment GUID that the data-agent "Publish to Microsoft 365 Copilot" action targets (Copilot Studio agent + Teams/M365 Copilot channel via Dataverse). Empty = the editor surfaces an honest infra-gate and lists any environments the Dataverse app-user can see. Requires the LOOM_DATAVERSE_* app-user creds and Copilot Studio enabled in the environment. See docs/fiab/dataverse-app-user.md.')
param loomCopilotStudioEnvironmentId string = ''

@description('Enable the OneLake Security tab (F7) ADLS-ACL backend on the Console app (sets LOOM_ONELAKE_SECURITY_ACL=true). Requires the Console UAMI to hold Storage Blob Data Owner on the DLZ storage account — deploy synapse.bicep with loomOnelakeSecurityEnabled=true. Off by default.')
param loomOnelakeSecurityEnabled bool = false

@description('Enable the OPT-IN Fabric OneLake dataAccessRoles sync path on the Console app (sets LOOM_FABRIC_SECURITY_ENABLED=true). The Azure-native ADLS ACL path is the default and needs no Fabric workspace. Ignored at the GCC-High / IL5 boundary (Fabric is not authorized there). Off by default.')
param loomFabricSecurityEnabled bool = false

@description('Synapse dev-endpoint DNS suffix for sovereign clouds. Commercial = azuresynapse.net (default); GCC-High / DoD = azuresynapse.us. Empty resolves to azuresynapse.net in code.')
param loomSynapseDevSuffix string = ''

@description('Default Synapse Spark pool used for lakehouse schema DDL (CREATE/ALTER/DROP SCHEMA via Livy). Matches the synapse.bicep sparkPool default.')
param loomDefaultSparkPool string = 'loompool'

@description('Loom Synapse Spark (Big Data) pool name — backs the Lakehouse column-summary stats job + notebook/spark editors. Defaults to the loompool Spark pool the landing-zone Synapse module deploys.')
param loomSynapseSparkPool string = 'loompool'

@description('Max lakehouse Delta tables the Notebook Copilot persona reads into its schema-grounding context (delta-schema.ts buildDatastoreSchema cap). Keeps the AOAI prompt small; defaults to 30.')
param loomNotebookPersonaContextMaxTables int = 30

@description('AML workspace name for Serverless Spark %%pyspark cell execution (Commercial / GCC only). Empty disables AML Spark; the editor falls back to the Synapse Spark Livy path. Gov boundaries force this empty (AML Serverless Spark is not offered in Azure Government).')
param loomAmlSparkWorkspace string = ''

@description('Synapse Spark pool used for notebook %%pyspark cell execution (Livy). Defaults to loomSynapseSparkPool so notebook cells run on the same pool unless a dedicated interactive pool is wanted.')
param loomNotebookSparkPool string = loomSynapseSparkPool

@description('Synapse SQL TDS host suffix override. Empty (default) = derived from AZURE_CLOUD in synapse-sql-client.ts (Commercial/GCC sql.azuresynapse.net; GCC-High/IL5 sql.azuresynapse.usgovcloudapi.net). Set explicitly only to force a specific sovereign endpoint.')
param loomSynapseHostSuffix string = ''

@description('Synapse SQL endpoint suffix for the live Tables catalog row-count path. Commercial = azuresynapse.net (default); Azure Government (GCC / GCC-High / IL5) = azuresynapse.us. Leave empty for Commercial.')
param loomSynapseSqlSuffix string = ''

@description('Resource group of the AML workspace for MLflow experiment tracking (ml-experiment "Runs & metrics" tab, mlflow-client.ts). Empty → falls back to LOOM_FOUNDRY_RG. Set explicitly when pointing at a dedicated AML workspace; requires the Console UAMI AzureML Data Scientist on that workspace.')
param loomAmlRg string = ''

@description('Entra principal name the console identity is registered under in PostgreSQL (pgaadauth_create_principal). Defaults to the Console UAMI name (loom-console) — the name the post-deploy bootstrap registers as a PG principal for Weave + the relational-store editors. Override only if the UAMI is named differently.')
param loomPostgresAadUser string = 'loom-console'

@description('Lakebase PostgreSQL Flexible Server FQDN wired into the Console as LOOM_POSTGRES_HOST when postgres is deployed (postgresEnabled). Empty when postgres is not deployed — the gate then reads opt-in, not blocked (#2755). The orchestrator reconstructs the deterministic name of modules/deploy-planner/postgres.bicep (psql-loom-<uniqueString(dlzRg)>) + the sovereign host suffix, mirroring loomWeavePgFqdn.')
param loomPostgresHost string = ''

@description('Loom Azure Data Factory name (for env-var wiring on loom-console — backs the ADF Pipeline/Dataset/Trigger editors).')
param loomAdfName string = 'adf-loom-default-${location}'

// NOTE: loomAasServer (AAS connection string used by both the semantic-model
// Power Query ingest refresh path AND the DAX tile / analysis-services
// backend path) is declared further below alongside loomSemanticBackend.

@description('Scaled self-hosted IR VMSS name (backs the SHIR metrics tile + scale controls). Defaults to the single-sub DLZ name; empty disables the SHIR surface (honest gate).')
param loomShirVmssName string = 'vmss-loom-shir-default'

// Data-engineering backend opt-out MIRRORS (default all ON). Carried on the
// existing `byoExisting` object param (keeps admin-plane under Bicep's 256-param
// ceiling — no new param) under the de* keys. When an operator disables a DLZ
// backend the console env var is blanked here too, so the editor shows its honest
// Fluent gate instead of 502-ing against a workspace/factory/VMSS that was never
// provisioned. main.bicep sets these from the same loom<Svc>Enabled booleans.
var deSynapseEnabled = byoExisting.?deSynapse ?? true
var deDatabricksEnabled = byoExisting.?deDatabricks ?? true
var deAdfEnabled = byoExisting.?deAdf ?? true
var deShirEnabled = byoExisting.?deShir ?? true
// Service Bus namespace name (service-bus-namespace navigator). Carried on the
// byoExisting object — NOT a new scalar param — to stay under admin-plane's
// 256-param ceiling. main.bicep prefers the ADOPT plan's discovered namespace
// (#3317) and falls back to the deterministic single-sub name
// (sbns-loom-default-<region>), else '' so the editor honest-gates. SUB/RG come
// from the adopt plan when it supplied them, else the deployment sub /
// LOOM_DLZ_RG (see effServiceBusRg/Sub below).
var loomServiceBusNamespace = byoExisting.?serviceBusNamespace ?? ''
var loomServiceBusRgIn = byoExisting.?serviceBusRg ?? ''
var loomServiceBusSubIn = byoExisting.?serviceBusSub ?? ''

// Always-on default AML Compute Instance (LOOM_AML_DEFAULT_COMPUTE) + its idle
// TTL (LOOM_AML_COMPUTE_IDLE_TTL). Carried on byoExisting — NOT new scalar
// params — to stay under admin-plane's 256-param ceiling. main.bicep sets the
// name to ml-workspace.bicep's deterministic defaultCiName (ci-loom-<hash>) when
// the AML workspace is provisioned, else '' so the notebook editor auto-select
// is a no-op and the AML compute gate honest-gates as before.
var loomAmlDefaultCompute = byoExisting.?amlDefaultCompute ?? ''
var loomAmlComputeIdleTtl = byoExisting.?amlComputeIdleTtl ?? 'PT30M'

// Azure Batch account (SVC-5) — the Batch pool/jobs/tasks navigator +
// BatchExecute pipeline activity. Carried on byoExisting — NOT new scalar
// params — to stay under admin-plane's 256-param ceiling. main.bicep prefers
// the ADOPT plan's discovered account (#3317) and falls back to the opt-in
// deploy-planner resource (batch.bicep) on a single-sub estate. Empty '' → the
// batch-pool editor honest-gates (naming LOOM_BATCH_ACCOUNT). RG comes from the
// adopt plan when it supplied one, else LOOM_DLZ_RG; SUB still falls back
// client-side to LOOM_SUBSCRIPTION_ID (there is no LOOM_BATCH_SUB in this env
// array — see the note on batchRg in main.bicep). Azure-native — no Microsoft
// Fabric dependency.
var loomBatchAccount = byoExisting.?batchAccount ?? ''
var loomBatchRg      = !empty(byoExisting.?batchRg ?? '') ? byoExisting.batchRg : loomDlzRg

@description('Deploy the SHARED admin-zone Purview self-hosted IR VMSS (scale-to-zero). A Purview SHIR cannot be the DLZ ADF SHIR (Microsoft constraint — separate machine), so this is its own VMSS. Honest-gated: only deploys when purviewEnabled AND purviewIrAuthKey AND purviewShirAdminPassword are all set.')
param purviewShirEnabled bool = true

@description('Purview self-hosted IR node auth key (authKey1) from the Purview scanning data plane (Data Map → Source management → Integration runtimes, or the scanning REST API). Empty = honest gate (the Purview SHIR VMSS is not deployed; the auto-scale-up still no-ops cleanly). Store in Key Vault and pass at deploy.')
@secure()
param purviewIrAuthKey string = ''

@description('Local admin password for the Purview SHIR VMSS nodes (from Key Vault). Empty = honest gate (the Purview SHIR VMSS is not deployed).')
@secure()
param purviewShirAdminPassword string = ''

@description('Target node count the Purview scan-trigger automation scales the Purview SHIR VMSS TO (created at 0). 1-8.')
@minValue(1)
@maxValue(8)
param purviewShirMaxNodes int = 4

@description('BROWNFIELD OVERRIDE, not a prerequisite (#4243). Name of an EXISTING Purview SHIR VMSS deployed outside this template. When this template deploys the SHIR itself, LOOM_PURVIEW_SHIR_VMSS_NAME is bound from the purview-shir module OUTPUT and this param is ignored — the old default ("vmss-loom-pvw-shir-default") could name a VMSS the deploy never created, which handed the estate-pause manifest a guaranteed-404 resource.')
param loomPurviewShirVmssName string = ''

@description('Loom Azure Data Factory resource group. Empty defaults to LOOM_DLZ_RG.')
param loomAdfRg string = ''

@description('Opt-in ADF CDC mirroring — name of the pre-existing ADF linked service for the relational SOURCE (Azure SQL / SQL Server / PostgreSQL). Empty = mirrored databases use the built-in CSV snapshot engine (still Azure-native, no Fabric).')
param loomMirrorSourceLinkedService string = ''

@description('BROWNFIELD OVERRIDE, not a prerequisite. Name of an EXISTING ADF AzureBlobFS linked service to sink mirrors through. Empty (the default, and what every shipped estate has) makes Loom auto-create `loom_mirror_sink_adls` from LOOM_BRONZE_URL with factory managed-identity auth — see apps/fiab-console/lib/azure/mirror-adf-shared.ts. Set it only to keep a hand-tuned linked service (managed private endpoint / different account) that Loom must not clobber.')
param loomMirrorAdlsLinkedService string = ''

@description('BROWNFIELD OVERRIDE, not a prerequisite. Name of an EXISTING ADF Snowflake linked service (credential in Key Vault). Empty (the default) makes Loom build the SnowflakeV2 linked service from the mirror\'s Loom Connection — see apps/fiab-console/lib/azure/snowflake-adf.ts. Snowflake mirrors via an ADF Copy pipeline → ADLS Bronze Parquet, NO Fabric.')
param loomMirrorSnowflakeLinkedService string = ''

@description('Refresh cadence for the ADF Copy backend schedule trigger (Snowflake): 15min | 1h | 4h | daily | on-demand. Default 1h.')
@allowed([
  '15min'
  '1h'
  '4h'
  'daily'
  'on-demand'
])
param loomMirrorCopyCadence string = '1h'

@description('Name of the dedicated Blob SCRATCH account a Snowflake mirror unloads through on its way to Bronze, deployed by modules/landing-zone/mirror-staging.bicep. Snowflake COPY INTO can only write to a Blob endpoint and only with a SAS, so a mirror cannot move a single row without this; the Console mints a short-lived container-scoped user-delegation SAS against it and binds the ADF staging linked service itself (auto-bind-by-default.md §5 — the operator sets nothing). Empty only on a topology with no single DLZ, where no factory is deployed either.')
param loomMirrorStagingAccount string = ''

@description('Semantic-model tabular backend. Default "loom-native" reads model metadata from Cosmos + evaluates DAX over Synapse SQL — NO Power BI / Fabric. Set to "analysis-services" / "aas" (with loomAasServer) to opt into an Azure Analysis Services XMLA backend (Commercial / GCC only — AAS is not in Azure Government). "fabric" / "powerbi" remain opt-in alternatives that require a bound Power BI / Fabric workspace.')
@allowed([
  'loom-native'
  'analysis-services'
  'aas'
  'fabric'
  'powerbi'
])
param loomSemanticBackend string = 'loom-native'

@description('Approval Logic App workflow name (backs the Approval activity in the pipeline editor). Defaults to the deterministic DLZ convention deployed by modules/integration/approval-logicapp.bicep; empty -> the approval-logicapp route returns an honest 503 with deployment instructions.')
param loomApprovalLogicAppName string = 'logic-loom-approval-${location}'

@description('Approval Logic App resource group. Empty defaults to LOOM_DLZ_RG (where the DLZ approval Logic App is deployed).')
param loomApprovalLogicAppRg string = ''

@description('Optional shared secret guarding the Plan approval callback endpoint (/api/items/plan/<id>/approval-callback). When set, the approval Logic App callback URL must carry ?key=<secret>; the plan-approval route appends it automatically. Empty = open callback (acceptable for unclassified approval coordination; harden for CUI/IL5).')
@secure()
param loomApprovalCallbackSecret string = ''

@description('audit-T64: Azure SQL logical server (name or FQDN) that holds the Plan (preview) writeback table dbo.loom_plan_cells. Empty -> planning cells persist to Cosmos (always works) and the Plan editor shows an honest "set LOOM_PLAN_BACKING_SQL_*" gate. No Microsoft Fabric dependency (replaces Fabric\'s auto-provisioned Fabric SQL database).')
param loomPlanBackingSqlServer string = ''

@description('audit-T64: Azure SQL database name for the Plan (preview) writeback store. Pairs with loomPlanBackingSqlServer. Grant the Console UAMI db_ddladmin + db_datawriter on this database (plan-backing-sql.bicep). Empty -> Cosmos-only.')
param loomPlanBackingSqlDatabase string = ''

@description('F4: Key Vault URI for schedule-time pipeline parameter overrides. Empty defaults to the admin-plane vault (Console UAMI already has Secrets Officer there). Set to a separate vault URI to source parameters from elsewhere (grant the Console identity "Key Vault Secrets User" on it).')
param loomParamKeyVaultUri string = ''

@description('Key Vault URI for external-source SHORTCUT credentials (S3/GCS/SAS/Synapse-Link). Empty defaults to the admin-plane vault (Console UAMI already has Secrets Officer there). Set to a separate vault to isolate shortcut credentials — keep it the SAME vault the shortcut engine binding reads, or unset to default.')
param loomShortcutKeyVaultUri string = ''

@description('Key Vault URI holding the CA + client certificates (PEM) for eventstream MQTT/Kafka mutual-TLS (mTLS) connections. Empty defaults to the admin-plane vault. The Console UAMI is granted "Key Vault Certificate User" (read) on the admin-plane vault below; if you point this at a separate vault, grant that role there too.')
param loomEventstreamCertKeyVaultUri string = ''

@description('Git integration — Azure DevOps host override for on-premises Azure DevOps Server (GCC-High / IL5 / DoD, where ADO Services is unavailable). Empty uses dev.azure.com (commercial/GCC). Example on-prem: https://tfs.agency.gov')
param loomAdoHost string = ''

@description('Git integration — GitHub Enterprise Server REST API base override. Empty uses api.github.com (commercial/GCC/GCC-High). Example GHES: https://github.agency.gov/api/v3')
param loomGitHubHost string = ''

@description('Git integration — Key Vault secret-name prefix for per-workspace PATs. Default loom-git-pat. Change only if sharing the vault with another system that uses the same prefix.')
param loomGitPatKvPrefix string = 'loom-git-pat'

@description('F4: Azure App Configuration endpoint for schedule-time pipeline parameter overrides. Empty disables the App Config source. Set to an App Configuration endpoint and grant the Console identity "App Configuration Data Reader" to enable.')
param loomParamAppConfigEndpoint string = ''

// Public base URL of the Console (e.g. https://csa-loom.contoso.ai). Used as the
// callback target baked into the "Refresh materialized lake view" ADF pipeline so
// a scheduled ADF run can reach the MLV refresh endpoint behind Front Door. Empty
// = the refresh route derives the origin from the request (works for editor-driven
// refreshes). Declared as a `var` (not a `param`) to keep admin-plane/main.bicep
// under the hard ARM 256-parameter cap — it was default-only (never set in any
// *.bicepparam). A boundary needing ADF-scheduled MLV refreshes against a fixed
// vanity/Front Door URL can set this value here.
var loomConsoleBaseUrl = ''

@description('Loom HDInsight cluster linked-service name (backs the four ADF HDInsight pipeline activities — Hive/Spark/MapReduce/Streaming). Empty leaves the editor honest-gated until an Azure HDInsight linked service is registered in the factory.')
param loomHdinsightLinkedService string = ''

@description('Loom DLZ resource group (for ARM REST pause/resume from the Console BFF).')
param loomDlzRg string = 'rg-csa-loom-dlz-single-${location}'

@description('Resource group of the Azure SQL logical server(s) the per-database Share dialog manages. Empty defaults to LOOM_DLZ_RG. The Console UAMI receives constrained RBAC-Admin here (Reader/Contributor/SQL DB Contributor only) so it can assign roles at the database scope.')
param loomSqlServerRg string = ''

@description('Git provider for Azure SQL schema source control (Source control tab): "azdo", "github", or empty (honest gate). Repo + PAT are supplied via the LOOM_SQL_GIT_* settings below.')
@allowed([ '', 'azdo', 'github' ])
param loomSqlGitProvider string = ''

@description('Azure DevOps organization name (when loomSqlGitProvider=azdo).')
param loomSqlGitAdoOrg string = ''

@description('Azure DevOps project that holds the schema (DACPAC) repo (when loomSqlGitProvider=azdo).')
param loomSqlGitAdoProject string = ''

@description('Azure DevOps Git repository name for the schema project (when loomSqlGitProvider=azdo).')
param loomSqlGitAdoRepo string = ''

@description('Key Vault secret name holding the Azure DevOps PAT (when loomSqlGitProvider=azdo).')
param loomSqlGitAdoPatSecretName string = ''

@description('GitHub repository (org/repo) for the schema project (when loomSqlGitProvider=github).')
param loomSqlGitGithubRepo string = ''

@description('GitHub default branch for the schema project (when loomSqlGitProvider=github).')
param loomSqlGitGithubBranch string = 'main'

@description('Key Vault secret name holding the GitHub PAT (when loomSqlGitProvider=github).')
param loomSqlGitGithubPatSecretName string = ''

@description('Resource group containing the Azure SQL logical servers Loom manages. The Console UAMI is granted SQL DB Contributor here so the Compute & Storage scale tab can PATCH database SKUs (Microsoft.Sql/servers/databases/write). Empty = skip the grant; the tab then surfaces an honest MessageBar naming the role.')
param loomAzureSqlServerRg string = ''

@description('Opt-in (F5): also mirror workspace role assignments to a Microsoft Fabric workspace via /v1/workspaces/{id}/roleAssignments. Default false: Azure-native only (Cosmos + Azure RBAC). Forced off at IL5 (Fabric is not IL5-authorized).')
param loomWorkspaceRolesFabricEnabled bool = false

@description('Loom Stream Analytics resource group (backs the stream-analytics-job editor). Empty defaults to LOOM_DLZ_RG.')
param loomAsaRg string = ''

@description('Loom Stream Analytics subscription ID. Empty defaults to LOOM_SUBSCRIPTION_ID.')
param loomAsaSub string = ''

@description('Optional blob container SAS URL (write+read) where ASA writes Test Query sample output for the Eventstream transform builder. Empty surfaces an honest infra-gate on the "Run test" action; the compile/validate path needs no storage.')
@secure()
param loomAsaTestWriteUri string = ''

@description('Default ASA job name the Eventstream editor pre-fills for "Push destinations to ASA". Matches the starter job from modules/landing-zone/stream-analytics.bicep (asa-loom-<domain>-<region>). Editable in the UI.')
param loomAsaJobName string = 'asa-loom-default-${location}'

@description('Azure region for Stream Analytics jobs created on demand from the Eventstream canvas (POST /api/items/eventstream/{id}/provision). Defaults to the deployment region; falls back to LOOM_LOCATION then eastus in the client.')
param loomAsaLocation string = location

@description('audit-T29 — release-environment (Palantir Apollo / Shuttle parity): the Azure Deployment Environments DevCenter project (resourceId or name) used for catalog-driven environment provisioning. Empty surfaces an honest infra-gate in the release-environment editor (ARM deployment history + promotions still work). Deploy modules/admin-plane/devcenter.bicep to provision one. No Microsoft Fabric required.')
param loomDevCenterProject string = ''

@description('Loom Event Hubs namespace name (backs the Event Hubs namespace navigator in the Eventstream editor). Defaults to the single-sub DLZ convention evhns-loom-default-<region> emitted by modules/landing-zone/eventhubs.bicep; override for multi-domain deployments. Empty surfaces the navigator config gate.')
param loomEventHubNamespace string = 'evhns-loom-default-${location}'

@description('Number of spill Event Hubs namespaces `<namespace>-spill<N>` deployed by modules/landing-zone/eventhubs.bicep (#5614 item 5; the root main.bicep passes the SAME eventHubSpillNamespaceCount to both). Emitted as LOOM_EVENTHUB_SPILL_NAMESPACES so the Console can place a workspace\'s next shared eventstream hub when the main namespace has no room. For a BYO/adopted namespace the env is non-empty ONLY when the root decided it is Loom-owned (byoExisting.eventHubSpillBeside: resource group rg-csa-loom-*, or adopt eventhubs.extra.spill=true; #5614 5c); then modules/admin-plane/eventhubs-spill-adopted.bicep deploys them beside it. A customer-owned adopted namespace gets none.')
@minValue(0)
@maxValue(8)
param loomEventHubSpillNamespaceCount int = 0

@description('RTI hub catalog — extra subscription IDs (comma-separated) to include in cross-subscription stream discovery via Azure Resource Graph, beyond the deployment subscription. The Console UAMI needs Reader at each subscription scope. REPORTING ONLY: per GHSA-v8r7-c2p5-mjf2 this deliberately does NOT authorize Azure SQL / PostgreSQL actions — that boundary is LOOM_SQL_AUTHORIZED_SUBSCRIPTIONS, which defaults to the admin + DLZ subscriptions this deploy already emits.')
param loomExtraSubscriptions string = ''

@description('Optional ARM resource ID of a default IoT Hub for ADX data connections (KQL Database → Add data connection wizard). When set, the IoT Hub picker pre-selects this hub; when empty, the wizard discovers all IoT Hubs visible to the Loom identity via Resource Graph. The ADX cluster system-assigned managed identity must hold "IoT Hub Contributor" (role ID 4763167e-fb37-48bb-8710-0fcd9d82e439, grants Microsoft.Devices/IotHubs/IotHubKeys/read) at the target IoT Hub scope for device-to-cloud ingestion to succeed — because the hub is user-selected at runtime, that grant is a one-time operator action surfaced as an honest-gate MessageBar in the editor.')
param loomIotHubResourceId string = ''

@description('Loom Alert Rules resource group — where the day-one Azure Monitor alert rules + action group are created and where the Azure-native Activator writes scheduled-query alerts. Empty defaults to the admin resource group (resourceGroup().name) so LOOM_ALERT_RG is always wired day-one (no manual config). Override only to target a separate alerts RG.')
param loomAlertRg string = ''

@description('ARM management endpoint. Empty defaults to https://management.azure.com (Commercial). Set to https://management.usgovcloudapi.net for GCC-High / IL5.')
param loomArmEndpoint string = ''

@description('ARM token scope. Empty defaults to <ARM endpoint>/.default. Override only for sovereign clouds where the audience differs.')
param loomArmScope string = ''

@description('Loom Storage account name (for ADLS Gen2 lake URLs). When empty, env vars omitted and the Lakehouse editor surfaces a config message.')
param loomStorageAccount string = ''

@description('True when loomStorageAccount lives in THIS subscription, so RBAC grants against it can be created by this deployment. False for a multi-sub / dlz-attach estate whose lake is in another subscription: the console still BINDS to the account (LOOM_ADLS_ACCOUNT and every derived URL are plain strings) but the grant modules skip, because a subscription-scoped deployment cannot create a role assignment in another subscription. Splitting these two concerns is what lets a multi-sub estate be wired at all — before this flag, loomStorageAccount had to stay EMPTY on that topology purely to keep the grants from firing, which left LOOM_ADLS_ACCOUNT blank and hard-blocked svc-adls, medallion Silver/Gold, sample-data, RTI-export, CSV-imports and the S3 gateway. The old workaround was patch-navigator-env.sh AFTER the deploy, which the next deploy then reverted (auto-bind-by-default.md §5).')
param loomStorageAccountSameSub bool = true

@description('Resource group that holds the lake storage account (loomStorageAccount). Empty = loomDlzRg, which is right whenever this template deployed the lake. Set it when the lake is ADOPTED from a different resource group in this subscription: loomDlzRg is the ADMIN resource group whenever useSingleDlz is false, so every storage-grant module scoped to it looked for the account in the wrong RG (Gov run 42082972878: ResourceNotFound / ParentResourceNotFound on the adopted lake under loom-s3-gateway-lake-rbac and org-visuals-rbac).')
param loomStorageAccountRg string = ''

// Grants may only be attempted when the account is BOTH configured and local.
// Every consumer below uses this instead of `!empty(loomStorageAccount)`.
var loomStorageGrantable = !empty(loomStorageAccount) && loomStorageAccountSameSub
var loomStorageRg = empty(loomStorageAccountRg) ? loomDlzRg : loomStorageAccountRg

@description('True when a DIFFERENT pass in the same deployment owns the lake grants this module cannot make — platform/fiab/bicep/main.bicep\'s `dlzLakeGrantPass` (modules/data-plane/dlz-lake-grant-pass.bicep, #3336), invoked at `resourceGroup(<lakeSub>, <lakeRg>)` with coordinates read from the adopt plan. Set by the orchestrator ONLY after the deploy lane has MEASURED that the deploying identity holds Microsoft.Authorization/roleAssignments/write at the lake (scripts/csa-loom/probe-lake-grant-rights.mjs). It does NOT arm any grant in THIS module — every module here still keys on loomStorageGrantable, so nothing new can fail in this subscription. It exists so a capability whose grant has an owner ELSEWHERE is not also blocked from DEPLOYING here, which is the defect that left svc-s3-gateway with no deploy path on any tenant estate whose lake is cross-sub (#3337).')
param loomStorageGrantedElsewhere bool = false

// "The lake grant has an owner" — in THIS deployment scope, or in the cross-sub
// pass. Consumers that must not ship bound-but-ungranted (per no-vaporware.md a
// wired URL that 403s every bucket is worse than an honest block) gate their
// DEPLOY on this; consumers that CREATE a role assignment in this subscription
// still gate on `loomStorageGrantable`, which is the only honest answer to
// "can I write RBAC here".
var loomStorageWillBeGranted = !empty(loomStorageAccount) && (loomStorageGrantable || loomStorageGrantedElsewhere)

@description('ADLS Gen2 storage account name for ADX continuous-export (Delta / OneLake-style availability). Backs LOOM_RTI_EXPORT_ADLS and grants the ADX cluster MI Storage Blob Data Contributor. Defaults to loomStorageAccount when empty.')
param loomRtiExportAdls string = ''

@description('Resource group of the ADX continuous-export ADLS account. Empty defaults to this deployment RG.')
param loomRtiExportAdlsRg string = ''

@description('Loom Cosmos account name. When empty, Cosmos env vars omitted.')
param loomCosmosAccount string = ''

@description('Loom Cosmos DB account resource group for the control-plane navigator (databases/containers/sprocs). Empty defaults to LOOM_DLZ_RG, where the single-sub DLZ Cosmos account lives.')
param loomCosmosAccountRg string = ''

@description('Deploy the Console\'s own `loom` Cosmos account IN THE HUB. Required in tenant/dlz-attach topologies where no local DLZ exists to host it (the DLZ landing-zone cosmos.bicep is skipped) — without it the Console points at a non-existent account and all item/config CRUD fails. main.bicep sets this true when NOT useSingleDlz and no BYO Cosmos is supplied. The account name is loomCosmosAccount (same value the Console env binds to), so no env change is needed.')
param deployConsoleCosmos bool = false

@description('Base URL of the posture-refresh Azure Function (deployed from azure-functions/posture-refresh/deploy/main.bicep). Backs the Govern tab data-owner view on-open refresh. Empty surfaces an honest MessageBar gate; the owner view still computes posture live from Cosmos.')
param loomPostureFunctionUrl string = ''

@description('Key Vault secret name holding the posture-refresh Function host key. The Console reads this via secretRef as LOOM_POSTURE_FUNCTION_KEY. Only emitted when loomPostureFunctionUrl is set AND observabilityConfig.postureFunctionKeyEnabled is true (the secret is known to exist).')
param loomPostureFunctionKeySecretName string = 'loom-posture-function-key'

@description('Base URL of the paginated-report-renderer Azure Function (deployed from azure-functions/paginated-report-renderer/deploy/main.bicep). Backs PDF/Excel/Word export for the paginated-report editor. Empty surfaces an honest export gate in the designer; authoring still works fully (no Microsoft Fabric / Power BI dependency).')
param loomPaginatedRenderUrl string = ''

@description('Key Vault secret name holding the paginated-report-renderer Function host key. The Console reads this via secretRef as LOOM_PAGINATED_RENDER_KEY / LOOM_REPORT_RENDER_KEY. Only emitted when paginatedRenderKeyBound (see that var, #4779) — not merely when loomPaginatedRenderUrl is set.')
param loomPaginatedRenderKeySecretName string = 'loom-paginated-render-key'

@description('Loom Databricks workspace hostname (e.g. adb-1234567890123456.7.azuredatabricks.net) backing the Databricks navigator (jobs/clusters/notebooks/SQL warehouses + Unity Catalog). The real hostname embeds a non-deterministic workspace id, so it is NOT hard-coded — it is patched onto the Console post-deploy from the DLZ databricks workspaceUrl output (scripts/csa-loom/patch-navigator-env.sh). Empty surfaces the navigator config gate.')
param loomDatabricksHostname string = ''

@description('OPTIONAL Databricks ACCOUNT GUID (accounts.azuredatabricks.net). Enables the Catalog → Metastores one-click "attach workspace to a UC metastore" action (account-plane PUT /accounts/{id}/workspaces/{wsId}/metastore) + the account metastore picker. The Loom UAMI must be a Databricks account admin (or metastore admin) for assignment to succeed — see scripts/csa-loom/enable-unity-catalog.sh. Empty leaves the attach action gated honestly; registration + catalog listing still work without it.')
param loomDatabricksAccountId string = ''

@description('OPTIONAL Databricks account control-plane host override for sovereign clouds. Defaults to accounts.azuredatabricks.net (Commercial) when empty.')
param loomDatabricksAccountHost string = ''

@description('Semantic-model write backend selector. Set to \'fabric\' to OPT INTO the Fabric REST write path (per no-fabric-dependency.md, strictly opt-in). Any other value keeps the azure-native default (Cosmos + optional AAS XMLA).')
param loomSemanticModelBackend string = ''

@description('Optional Databricks SQL Warehouse id used for lakehouse ALTER TABLE … CLUSTER BY (liquid clustering). When blank, the lakehouse settings route auto-selects the first RUNNING warehouse in the workspace. Empty by default so existing deployments are unaffected.')
param loomDatabricksSqlWarehouseId string = ''

@description('Id of the SHARED Databricks all-purpose cluster Loom items run on until a user deploys a dedicated one (#5614) -> LOOM_DATABRICKS_CLUSTER_ID. Produced by the deploy: discover-dlz-adopt-plan.sh adopts it from the workspace (clusters loom-notebook-default / loom-cluster-s), and provision-databricks-compute.sh creates loom-cluster-s post-deploy. Empty = none exists yet; the Console then discovers/creates the cluster by name. Shared clusters auto-terminate after 30 min idle (policy range 10-120).')
param loomDatabricksClusterId string = ''

@description('Enable the Direct-Lake-shim (Azure-native parity for Fabric Direct Lake). When true, the shim app gets its Cosmos/Service Bus/Event Grid env, the Console exposes the Direct Lake (shim) tab as active, and aas.bicep deploys the Service Bus queue + Event Grid system topic. Requires a Power BI Premium / PPU workspace + XMLA endpoint. Opt-in (default false) per no-fabric-dependency.md.')
param loomDirectLakeShimEnabled bool = false

@description('Service Bus namespace name hosting the Direct-Lake-shim queue. Empty defaults to sb-loom-dlshim-<location>.')
param loomDirectLakeShimSbNamespace string = ''

@description('Service Bus queue name for Delta _delta_log BlobCreated events (Direct-Lake-shim).')
param loomDirectLakeShimQueue string = 'loom-dl-shim-events'

// ---------------------------------------------------------------------------
// Standalone Azure Machine Learning workspace — backs aml-client.ts
// (resolveAmlTarget). These coordinate the AML control-plane navigator
// (computes / datastores / jobs / models / schedules / environments). When
// loomAmlWorkspace is empty the client falls back to the AI Foundry hub env
// (LOOM_FOUNDRY_*) and the shared landing-zone subscription, so existing
// deployments need no new config. Cloud routing (Commercial vs
// management.usgovcloudapi.net) is handled by cloud-endpoints.ts at runtime.
// ---------------------------------------------------------------------------
@description('AML workspace name for the standalone AML client (LOOM_AML_WORKSPACE). Empty falls back to the AI Foundry hub name.')
param loomAmlWorkspace string = ''

@description('Resource group of the AML workspace (LOOM_AML_RESOURCE_GROUP). Empty falls back to LOOM_FOUNDRY_RG, then rg-csa-loom-admin-<region>.')
param loomAmlResourceGroup string = ''

@description('Subscription id of the AML workspace (LOOM_AML_SUBSCRIPTION). Empty falls back to the deployment subscription (LOOM_SUBSCRIPTION_ID).')
param loomAmlSubscription string = ''

@description('Primary region of the AML workspace (LOOM_AML_REGION). Empty falls back to LOOM_FOUNDRY_REGION, then eastus2.')
param loomAmlRegion string = ''

// ---------------------------------------------------------------------------
// SQL editor Copilot — Azure OpenAI endpoint (LOOM_AZURE_OPENAI_ENDPOINT).
// Backs the unified SQL editor's Fix / Explain / NL→T-SQL quick-actions and the
// Monaco inline ghost-text completion. The route resolves the data-plane host
// per cloud via getOpenAiSuffix() (openai.azure.com vs openai.azure.us), so this
// may be a bare account name OR a full inference URL. Empty derives from the
// Foundry Agent Service account (when agentFoundryEnabled=true); empty + Foundry
// off → the SQL Copilot pane shows an honest gate MessageBar naming this var and
// the Cognitive Services OpenAI User role, while the rest of the editor works.
// ---------------------------------------------------------------------------
@description('Azure OpenAI account endpoint or name for the SQL editor Copilot (LOOM_AZURE_OPENAI_ENDPOINT). Empty derives from the Foundry Agent Service account when agentFoundryEnabled=true.')
param loomAzureOpenAiEndpoint string = ''

@description('Azure OpenAI Chat Completions API version (LOOM_AOAI_API_VERSION) used by the Copilot / data-agent orchestrators. Default 2024-10-21; advance to 2025-01-01-preview or later for o-series reasoning models. Cloud-invariant — the data-plane HOST is derived per-boundary from environment() (openai.azure.us vs openai.azure.com).')
param loomAoaiApiVersion string = '2024-10-21'

@description('Azure OpenAI Evals (preview) API version (LOOM_AOAI_EVALS_API_VERSION) used by the AI Foundry Evaluations surface. Default "preview". Cloud-invariant — the data-plane HOST is derived per-boundary from environment().')
param loomAoaiEvalsApiVersion string = 'preview'

@description('Azure OpenAI fine-tuning + files (v1) API version (LOOM_AOAI_FT_API_VERSION) used by the AI Foundry Fine-tuning surface + dataset uploads. Default 2024-10-21. Cloud-invariant — only the data-plane host differs per boundary.')
param loomAoaiFtApiVersion string = '2024-10-21'

// =====================================================================
// Bring-your-own existing services (reuse instead of provision-new).
//
// When an existing<Service> name is set, the matching admin-plane module is
// NOT deployed and the Console wires its env to the existing resource (in any
// RG/sub). Empty → provision new per the *Enabled flag. Reuse-first deploys
// set these via readEnvironmentVariable('EXISTING_*', '') in the .bicepparam.
// Role grants for reused resources are applied post-deploy (reuse-first,
// cross-sub) by scripts/csa-loom/grant-navigator-rbac.sh; the live env-var
// values (esp. cross-region ADX URI) are reconciled by patch-navigator-env.sh.
// See docs/fiab/bring-your-own-services.md.
// =====================================================================
@description('Reuse an existing Azure AI Search service (name) instead of provisioning one. Empty → provision new when aiSearchEnabled.')
param existingAiSearchService string = ''
@description('Resource group of the existing AI Search service. Empty defaults to this admin RG.')
param existingAiSearchRg string = ''
@description('Reuse an existing API Management service (name) instead of provisioning one. Empty → provision new when apimEnabled.')
param existingApimName string = ''
@description('Resource group of the existing APIM service. Empty defaults to this admin RG.')
param existingApimRg string = ''
@description('BYO extra pool members for the APIM AI-gateway backend pool (WA, #4442): array of { endpoint, priority? 1-100 (default 2; 1 = PTU primary), weight? 1-100 (default 1) }. Appended after the Loom-provisioned endpoint (priority 1), deduped by normalised URL; an entry equal to the Loom endpoint overrides its priority/weight. Default [] = Loom endpoint only. No effect unless loomBackends.aoaiGateway is apim on a Loom-provisioned APIM.')
param aoaiApimExtraEndpoints aoaiApimPoolMemberT[] = []
@description('Reuse an existing ADX/Kusto cluster (name) instead of provisioning one. Empty → provision new when adxEnabled.')
param existingAdxClusterName string = ''
@description('Resource group of the existing ADX cluster. Empty defaults to this admin RG.')
param existingAdxClusterRg string = ''
@description('Reuse an existing AI Foundry / AOAI (AIServices) account (name) instead of provisioning the Foundry hub. Empty → provision new when aiFoundryEnabled.')
param existingFoundryAccountName string = ''
@description('Resource group of the existing Foundry/AOAI account. Empty defaults to this admin RG.')
param existingFoundryRg string = ''

// ---- Bring-your-own existing services — cross-sub (…Sub) dimension for the
// four admin-plane reuse pairs PLUS the remaining reusable services (Purview,
// Synapse, Cosmos, Event Hubs, Databricks) per
// docs/fiab/design/full-deployment-and-byo.md §4.2. Consolidated into ONE object
// param (the module is near Bicep's 256-param limit). Each field is a pure
// string pass-through used to build the LOOM_<SVC>_SUB Console env var (clients
// fall back to LOOM_SUBSCRIPTION_ID when empty) and/or override the navigator
// binding (reuse > provisioned). NOT used as Bicep `existing` cross-sub
// references — post-deploy RBAC is granted by grant-navigator-rbac.sh against
// whatever sub resolves here. Emitted by scripts/csa-loom/byo-wizard.sh. Keys:
//   aiSearchSub, apimSub, adxClusterSub, foundrySub,
//   purviewAccount,            (purviewRg/purviewSub are ignored — account-host data-plane)
//   synapseWorkspace, synapseRg, synapseSub,
//   cosmosAccount, cosmosRg, cosmosSub,
//   adfFactory, adfRg, adfSub,
//   eventHubNamespace, eventHubRg, eventHubSub,
//   databricksWorkspace, databricksRg, databricksSub, databricksHostname,
//   dlzRg, dlzSubscriptionId   (#4243 — the ATTACHED DLZ's coordinates, so a
//     re-render keeps LOOM_DLZ_RG / LOOM_DLZ_SUBSCRIPTION_ID pointed at the
//     real DLZ instead of resetting them to the admin-RG default)
@description('Bring-your-own existing-service overrides (cross-sub …Sub + Purview/Synapse/Cosmos/EventHubs/Databricks). See the key list in admin-plane/main.bicep; emitted by byo-wizard.sh.')
param byoExisting object = {}

@description('Azure ML workspace name backing the notebook AML path (deploy-planner mlWorkspace module). Empty → the AML notebook toggle honest-gates (LOOM_AML_WORKSPACE unset).')
param amlWorkspaceName string = ''
@description('Resource group of the Azure ML workspace. Empty defaults to this admin RG.')
param amlWorkspaceRg string = ''

// Effective "reuse-or-new" identities used for Console env wiring below.
var byoAiSearchRg = !empty(existingAiSearchRg) ? existingAiSearchRg : resourceGroup().name
var byoApimRg     = !empty(existingApimRg) ? existingApimRg : resourceGroup().name
var byoAdxRg      = !empty(existingAdxClusterRg) ? existingAdxClusterRg : resourceGroup().name
var byoFoundryRg  = !empty(existingFoundryRg) ? existingFoundryRg : resourceGroup().name
// Cross-sub (…Sub) resolution — empty falls back to the deployment subscription.
var byoAiSearchSub = !empty(byoExisting.?aiSearchSub ?? '') ? byoExisting.aiSearchSub : subscription().subscriptionId
var byoApimSub     = !empty(byoExisting.?apimSub ?? '') ? byoExisting.apimSub : subscription().subscriptionId
var byoAdxSub      = !empty(byoExisting.?adxClusterSub ?? '') ? byoExisting.adxClusterSub : subscription().subscriptionId
var byoFoundrySub  = !empty(byoExisting.?foundrySub ?? '') ? byoExisting.foundrySub : subscription().subscriptionId
// Gap A — when the operator REUSES an existing AOAI / AIServices account
// (existingFoundryAccountName, from scan EXISTING_AOAI), derive the inference
// endpoint + the chat/embed deployment names so the Console env wires the full
// AOAI surface (not just LOOM_AOAI_ACCOUNT). The deployment names come from the
// scan via the byoExisting object (foundryChatDeployment / foundryEmbedDeployment
// keys, emitted by discover-services.sh / byo-wizard.sh) — no new top-level
// param (admin-plane is at the 256-param ceiling). Endpoint suffix is sovereign-
// correct (openai.azure.us in Gov, else openai.azure.com), matching the module
// output expression so the existing path is wired identically to the new path.
var byoFoundryEndpoint = !empty(existingFoundryAccountName) ? 'https://${existingFoundryAccountName}.${environment().suffixes.storage != 'core.windows.net' ? 'openai.azure.us' : 'openai.azure.com'}/' : ''

// Model-strategy M4 — OPT-IN APIM AI-gateway controls, folded into loomBackends
// to stay under the ARM 256-param ceiling. Both default OFF (direct-with-MI).
var aoaiApimGatewayEnabled = (loomBackends.?aoaiGateway ?? '') == 'apim'
var aoaiViaApim = toLower(loomBackends.?aoaiViaApim ?? '') == 'true'

// ---------- agentFoundry: CREATE decision vs BIND decision ----------
// These are two different questions and conflating them is a live defect class.
//   agentFoundryEnabled  = "is AOAI part of this deployment?" — the BIND mirror.
//                          TRUE on an adopt pick, because the Console still has
//                          to bind LOOM_AOAI_* to the operator's account.
//   agentFoundryCreate   = "does THIS deployment stand up a NEW account?" — the
//                          only thing that may gate `module agentFoundry` and
//                          the only thing that may gate a read of its outputs.
// Passing the CREATE decision down as agentFoundryEnabled (what the caller used
// to do) makes "adopted" indistinguishable from "disabled", which is how an
// adopt pick silently emptied LOOM_AOAI_MINI_DEPLOYMENT / _STRONG_DEPLOYMENT.
// This mirrors the shape aiFoundry / aiSearch / adxCluster already use
// (`<enabled> && empty(existing…)`), generalised to the adopt bag's 'skip' mode.
var agentFoundryCreate = agentFoundryEnabled && provisionAgentFoundry

// The resolved AOAI/Foundry inference endpoint (same expression the
// LOOM_AOAI_ENDPOINT env uses), reused to build the APIM AI-gateway backend pool.
// The pool is populated ONLY when the AI-gateway is opted in on a Loom-provisioned
// APIM and a real endpoint exists — an empty pool is never authored (no-vaporware).
var loomAoaiEndpointValue = agentFoundryCreate ? agentFoundry!.outputs.aoaiEndpoint : (!empty(existingFoundryAccountName) ? byoFoundryEndpoint : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.aoaiInferenceEndpoint : ''))
// WA (#4442): the pool takes N members - the Loom-provisioned/adopted endpoint
// (priority 1, the PTU primary where present) FIRST, then the operator's BYO
// aoaiApimExtraEndpoints ({endpoint, priority?, weight?}; priority defaults 2).
// URLs are normalised (lower-case, no trailing slash) and DEDUPED by that value,
// first occurrence wins, so no two backends share a URL and the result is
// deterministic. A BYO entry whose URL equals the Loom endpoint OVERRIDES the Loom
// member's priority/weight (so a BYO PTU can be the sole priority-1 member and the
// Loom pay-go endpoint can be demoted to spillover). The pool is authored ONLY when
// the gateway is opted in on a Loom-provisioned APIM AND at least one member
// survives (apim.bicep also guards on empty) - never an empty pool (no-vaporware).
var aoaiApimLoomUrl = toLower(endsWith(loomAoaiEndpointValue, '/') ? take(loomAoaiEndpointValue, max(length(loomAoaiEndpointValue) - 1, 0)) : loomAoaiEndpointValue)
var aoaiApimExtraNorm = filter(map(aoaiApimExtraEndpoints, m => {
  endpoint: toLower(endsWith(m.endpoint, '/') ? take(m.endpoint, max(length(m.endpoint) - 1, 0)) : m.endpoint)
  priority: m.?priority
  weight: m.?weight
}), m => !empty(m.endpoint))
var aoaiApimLoomOverride = filter(aoaiApimExtraNorm, m => m.endpoint == aoaiApimLoomUrl)
var aoaiApimLoomMembers = !empty(aoaiApimLoomUrl) ? [ {
  endpoint: aoaiApimLoomUrl
  priority: aoaiApimLoomOverride[?0].?priority ?? 1
  weight: aoaiApimLoomOverride[?0].?weight ?? 1
} ] : []
var aoaiApimExtraMembers = map(filter(aoaiApimExtraNorm, (m, i) => m.endpoint != aoaiApimLoomUrl && indexOf(map(aoaiApimExtraNorm, c => c.endpoint), m.endpoint) == i), m => {
  endpoint: m.endpoint
  priority: m.?priority ?? 2
  weight: m.?weight ?? 1
})
var aoaiApimPoolMembers = concat(aoaiApimLoomMembers, aoaiApimExtraMembers)
var aoaiApimBackendEndpoints = (apimEnabled && empty(existingApimName) && aoaiApimGatewayEnabled) ? aoaiApimPoolMembers : []
// The Foundry PROJECT NAME (#4185). One expression, consumed by both
// LOOM_FOUNDRY_PROJECT and LOOM_FOUNDRY_PROJECT_NAME below, so the two names
// cannot drift apart — which is the defect this fixes.
//
// WHAT WAS WRONG. `evaluation.ts:98` and `prompt-flow.ts:92` both read
// `process.env.LOOM_FOUNDRY_PROJECT`, and NO bicep module emitted it. What the
// deploy DID emit was LOOM_FOUNDRY_PROJECT_NAME — the correct value under a
// name nothing reads (measured: zero source readers outside the generated ARM).
// Producer and consumers had never agreed, so on a default deploy the
// prompt-flow provisioner returned `status:'remediation'` with "Set
// LOOM_FOUNDRY_PROJECT ...", which auto-bind-by-default.md §5 names as a
// violation outright. Its `createProject()` self-heal, added by #3510, sits
// BELOW that gate and was therefore unreachable on the very estate it was
// written for.
//
// The fallback chain matches LOOM_FOUNDRY_PROJECT_ENDPOINT and _PROJECT_ID
// exactly. The old _NAME line stopped at `: ''`, so on a shared-hub deploy —
// agentFoundryCreate false, aiFoundry present — the endpoint and id were set
// while the name was empty. That asymmetry is fixed here rather than copied.
var loomFoundryProjectNameValue = agentFoundryCreate ? agentFoundry!.outputs.projectNameOut : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.projectName : '')
var byoFoundryChatDeployment = string(byoExisting.?foundryChatDeployment ?? '')
var byoFoundryEmbedDeployment = string(byoExisting.?foundryEmbedDeployment ?? '')
// Model-tier deployments on an ADOPTED AOAI account. The wizard/plan resolves
// them from the account's real deployment list; when the account carries no
// distinct mini / reasoning slot these fall back to its chat deployment rather
// than to '' — an empty tier var is a day-one gate the platform could have
// filled (auto-bind-by-default), and mini==strong==chat reproduces exactly the
// documented "router rides the single resolved default" behaviour while leaving
// the binding inspectable instead of blank.
var byoFoundryMiniDeployment = string(byoExisting.?foundryMiniDeployment ?? '')
var byoFoundryStrongDeployment = string(byoExisting.?foundryStrongDeployment ?? '')
var effByoMiniDeployment = !empty(byoFoundryMiniDeployment) ? byoFoundryMiniDeployment : byoFoundryChatDeployment
var effByoStrongDeployment = !empty(byoFoundryStrongDeployment) ? byoFoundryStrongDeployment : byoFoundryChatDeployment
// Slate-app / Workshop-app Publish → Azure Static Web Apps target RG. The
// publish BFF routes (app/api/items/{slate-app,workshop-app}/[id]/publish)
// PUT Microsoft.Web/staticSites + POST listSecrets here. Threaded via
// byoExisting.swaResourceGroup (root param loomSwaResourceGroup) — NOT a new
// scalar param, admin-plane/main.bicep is at the 256-param ceiling. Empty
// defaults to THIS admin RG; the Console UAMI is granted Website Contributor
// at that RG scope by swa-publish-rbac.bicep below.
var loomSwaResourceGroup = string(byoExisting.?swaResourceGroup ?? '')
var effectiveSwaRg = !empty(loomSwaResourceGroup) ? loomSwaResourceGroup : resourceGroup().name
// user-data-function invoke base URL (LOOM_UDF_FUNCTION_BASE — an Azure
// Functions host, e.g. https://my-udf.azurewebsites.net). Threaded via
// byoExisting.udfFunctionBase (root param loomUdfFunctionBase), same
// 256-param-ceiling treatment. Empty → the invoke route serves its honest
// 503 gate naming this var.
var loomUdfFunctionBase = string(byoExisting.?udfFunctionBase ?? '')
// Enable-gates for the integration modules wired below. Folded on the
// byoExisting object (root params udfRuntimeEnabled / sparkPoolEnabled) to stay
// under the 256-param ceiling.
// Both runtimes are Container Apps: on an AKS boundary there is no managed
// environment (caeId is ''), so neither may deploy there.
var udfRuntimeEnabled = containerPlatform == 'containerApps' && bool(byoExisting.?udfRuntimeEnabled ?? true)
var dabRuntimeActive = containerPlatform == 'containerApps' && dabRuntimeEnabled && !empty(dabSqlServerFqdn)
var sparkPoolEnabled = bool(byoExisting.?sparkPoolEnabled ?? false)
// D4 brownfield reconcile (run 31100384405; deploy-integrity R5). Estate-owned
// SINGLETONS that Azure allows exactly one of — the Vpn-type gateway on the hub
// VNet, and the azure-api.net zone link for the hub VNet — must be ADOPTED by
// their EXISTING names or every reconcile deploy 409s
// (MultipleGatewaysOfTypeVpnUseSameVnet / zone-link Conflict). Names are
// discovered by the deploy workflow preflight
// (scripts/csa-loom/preflight-brownfield-adopt.mjs) and threaded via
// byoExisting (root params existingVpnGatewayName / apimGatewayDnsLinkName) —
// NOT new scalar params; admin-plane sits at the ARM 256-param ceiling. Empty
// keeps the create-new defaults, byte-identical for greenfield.
var existingVpnGatewayName = string(byoExisting.?vpnGatewayName ?? '')
var apimDnsZoneLinkName = string(byoExisting.?apimDnsLinkName ?? '')
// user-data-function invoke base: a BYO Functions host (loomUdfFunctionBase)
// wins; otherwise default to the Loom-managed udf-runtime Container App host
// (mirrors how LOOM_DAB_PREVIEW_URL defaults to the dab-runtime output). Empty
// only when neither is present → the invoke route keeps its honest 503 gate.
var effectiveUdfFunctionBase = !empty(loomUdfFunctionBase) ? loomUdfFunctionBase : (udfRuntimeEnabled ? udfRuntime!.outputs.hostUrl : '')
// Purview — existingPurviewAccount overrides loomPurviewAccount (reuse > param).
// The Purview catalog data-plane is reached by account host (`{account}.purview.azure.com`)
// + a UAMI data-plane role assigned in the Purview portal — it is subscription-
// agnostic, so a reused cross-sub Purview needs no LOOM_PURVIEW_SUB/RG env wire
// (the account name alone resolves it). Those vars were dropped to avoid a dead wire.
var existingPurviewAccount = byoExisting.?purviewAccount ?? ''
var effPurviewAccount = !empty(existingPurviewAccount) ? existingPurviewAccount : loomPurviewAccount
// Cross-region Purview location (#229). Threaded via byoExisting (not a new
// scalar param — admin-plane/main.bicep is at the 256-param linter cap). Empty =
// hub location. catalog.bicep provisions the account + name in this region.
var effPurviewLocation = byoExisting.?purviewLocation ?? ''
// Synapse navigator — reuse > provisioned DLZ workspace.
var existingSynapseWorkspace = byoExisting.?synapseWorkspace ?? ''
var effSynapseWorkspace = !empty(existingSynapseWorkspace) ? existingSynapseWorkspace : (deSynapseEnabled ? loomSynapseWorkspace : '')
var byoSynapseRg        = !empty(byoExisting.?synapseRg ?? '') ? byoExisting.synapseRg : loomDlzRg
var byoSynapseSub       = !empty(byoExisting.?synapseSub ?? '') ? byoExisting.synapseSub : subscription().subscriptionId
// Cosmos control-plane navigator — reuse > provisioned DLZ account.
var existingCosmosAccount = byoExisting.?cosmosAccount ?? ''
var effCosmosAccount = !empty(existingCosmosAccount) ? existingCosmosAccount : loomCosmosAccount
var effCosmosRg      = !empty(byoExisting.?cosmosRg ?? '') ? byoExisting.cosmosRg : (!empty(loomCosmosAccountRg) ? loomCosmosAccountRg : loomDlzRg)
var byoCosmosSub     = !empty(byoExisting.?cosmosSub ?? '') ? byoExisting.cosmosSub : subscription().subscriptionId
// Data Factory navigator — reuse > provisioned DLZ factory. Name/RG/Sub flow
// into LOOM_ADF_NAME/RG/SUB, which adf-client reads (sub/rg fall back to the
// deployment sub + DLZ RG when empty).
var existingAdfFactory = byoExisting.?adfFactory ?? ''
var effAdfName = !empty(existingAdfFactory) ? existingAdfFactory : (deAdfEnabled ? loomAdfName : '')
var effAdfRg   = !empty(byoExisting.?adfRg ?? '') ? byoExisting.adfRg : (!empty(loomAdfRg) ? loomAdfRg : loomDlzRg)
var byoAdfSub  = !empty(byoExisting.?adfSub ?? '') ? byoExisting.adfSub : subscription().subscriptionId
// Event Hubs navigator — reuse > provisioned DLZ namespace.
var existingEventHubNamespace = byoExisting.?eventHubNamespace ?? ''
var effEventHubNamespace = !empty(existingEventHubNamespace) ? existingEventHubNamespace : loomEventHubNamespace
// Spill namespaces (names derived exactly as landing-zone/eventhubs.bicep names
// them: spillBase keeps the 50-char namespace limit; keep the expressions identical).
var effEventHubSpillBase = length(effEventHubNamespace) + 7 <= 50 ? effEventHubNamespace : '${take(effEventHubNamespace, 35)}${take(uniqueString(effEventHubNamespace), 6)}'
// #5614 item 5c: an ADOPTED namespace also gets spill namespaces when the root decided it
// is Loom-owned (byoExisting.eventHubSpillBeside = main.bicep `eventHubSpillBesideAdopted`:
// resource group `rg-csa-loom-*`, or adopt eventhubs.extra.spill = 'true'). A customer-
// owned adopted namespace keeps the empty env (deploy-integrity.md R5: never create
// resources beside a customer's namespace unasked).
var eventHubSpillBesideAdopted = !empty(existingEventHubNamespace) && (byoExisting.?eventHubSpillBeside ?? false) && loomEventHubSpillNamespaceCount >= 1
var effEventHubSpillNamespaces = (empty(effEventHubNamespace) || (!empty(existingEventHubNamespace) && !eventHubSpillBesideAdopted) || loomEventHubSpillNamespaceCount < 1)
  ? ''
  : join(map(range(1, loomEventHubSpillNamespaceCount), i => '${effEventHubSpillBase}-spill${i}'), ',')
var effEventHubRg        = !empty(byoExisting.?eventHubRg ?? '') ? byoExisting.eventHubRg : (!empty(loomEventHubRg) ? loomEventHubRg : loomDlzRg)
var byoEventHubSub       = !empty(byoExisting.?eventHubSub ?? '') ? byoExisting.eventHubSub : (!empty(loomEventHubSub) ? loomEventHubSub : subscription().subscriptionId)
// Spill namespaces beside the ADOPTED Loom-owned namespace (#5614 item 5c). Deployed at the
// adopted namespace's own resource group (possibly another subscription - the same
// `scope: resourceGroup(sub, rg)` mechanism as the cross-sub lake grants in main.bicep).
module eventHubsSpillAdopted 'eventhubs-spill-adopted.bicep' = if (eventHubSpillBesideAdopted) {
  name: 'eventhubs-spill-adopted'
  scope: resourceGroup(byoEventHubSub, effEventHubRg)
  params: {
    mainNamespaceName: existingEventHubNamespace
    // Beside the adopted namespace: its region (adopt eventhubs.extra.location), else the hub's.
    location: empty(byoExisting.?eventHubLocation ?? '') ? location : byoExisting.eventHubLocation
    spillNamespaceCount: loomEventHubSpillNamespaceCount
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    adxClusterPrincipalId: (adxEnabled && empty(existingAdxClusterName)) ? adxCluster!.outputs.clusterPrincipalId : ''
    // The ADOPTED factory (adopt.adf) gets Data Sender, resolved cross-sub in the module.
    adfFactoryName: existingAdfFactory
    adfFactoryRg: effAdfRg
    adfFactorySub: byoAdfSub
    workspaceId: monitoring.outputs.lawId
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// Private endpoint + servicebus private-DNS zone group for each adopted-side spill
// namespace, in the admin-plane RG next to the PE subnet the Console reaches the hub
// through (the hub private DNS zones are linked to this VNet). Without the zone
// group the spill FQDN would resolve to nothing the Console can reach.
resource eventHubsSpillAdoptedPe 'Microsoft.Network/privateEndpoints@2024-05-01' = [for i in range(0, eventHubSpillBesideAdopted ? loomEventHubSpillNamespaceCount : 0): {
  name: 'pe-${effEventHubSpillBase}-spill${i + 1}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: network.outputs.privateEndpointsSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'evhns-link'
        properties: {
          privateLinkServiceId: eventHubsSpillAdopted!.outputs.spillNamespaceIds[i]
          groupIds: ['namespace']
        }
      }
    ]
  }
}]

resource eventHubsSpillAdoptedPeDns 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for i in range(0, eventHubSpillBesideAdopted ? loomEventHubSpillNamespaceCount : 0): {
  parent: eventHubsSpillAdoptedPe[i]
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'sb-zone', properties: { privateDnsZoneId: network.outputs.privateDnsZoneIds.servicebus } }
    ]
  }
}]

// Business-events Event Grid topic location — created in the DLZ RG /
// deployment sub by modules/landing-zone/eventgrid-business.bicep. The
// console's business-events client must target THAT RG/sub to find the topic,
// so default the empty params to the DLZ RG / deployment sub (mirroring the
// Event Hub navigator fallbacks above) instead of leaving them blank. Without
// this, LOOM_EVENTGRID_RG/SUB ship empty on a clean deploy and the topic
// lookup fails even though the topic exists.
var effEventGridRg       = !empty(loomEventGridRg) ? loomEventGridRg : loomDlzRg
var effEventGridSub      = !empty(loomEventGridSub) ? loomEventGridSub : subscription().subscriptionId
// Service Bus navigator — RG/sub default to the DLZ RG / deployment sub (mirrors
// the Event Hub navigator fallbacks). The servicebus-client reads
// LOOM_SERVICEBUS_SUB||LOOM_SUBSCRIPTION_ID and LOOM_SERVICEBUS_RG||LOOM_DLZ_RG;
// these explicit values keep the navigator correct without relying on fallbacks.
//
// #3317: when the namespace came from the ADOPT plan, its coordinates travel
// with the name (main.bicep sets serviceBusRg/serviceBusSub from
// adoptRg/adoptSub). Defaulting to loomDlzRg unconditionally, as this did,
// would have named the adopted namespace while pointing the navigator at a
// resource group it is not in — a binding that resolves to a 404 is worse than
// an honest gate. Empty on the create/convention path, so the previous
// behaviour is unchanged there.
var effServiceBusRg      = !empty(loomServiceBusRgIn) ? loomServiceBusRgIn : loomDlzRg
var effServiceBusSub     = !empty(loomServiceBusSubIn) ? loomServiceBusSubIn : subscription().subscriptionId
// Databricks navigator — reuse hostname > provisioned/patched hostname.
var existingDatabricksHostname = byoExisting.?databricksHostname ?? ''
var effDatabricksHostname = !empty(existingDatabricksHostname) ? existingDatabricksHostname : (deDatabricksEnabled ? loomDatabricksHostname : '')
// Sovereign-cloud ADX (Kusto) hostname suffix — Commercial/GCC vs GCC-High/IL5.
// Used only for the BYO (existingAdxClusterName) path; the provisioned cluster
// uses adxCluster.outputs.clusterUri (ARM-generated, already cloud-correct).
var kustoSuffix = boundary == 'GCC-High' || boundary == 'IL5' ? 'kusto.usgovcloudapi.net' : 'kusto.windows.net'

// Direct-Lake-shim derived values (Service Bus + Cosmos endpoint). The shim
// queue lives in the DLZ RG alongside the ADLS Delta source. These are vars
// (not module outputs) so the shim/Console app env can reference them even
// when the aasShim module is skipped (loomDirectLakeShimEnabled=false).
var dlShimSbNamespaceName = !empty(loomDirectLakeShimSbNamespace) ? loomDirectLakeShimSbNamespace : 'sb-loom-dlshim-${location}'
var dlShimSbSuffix = environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'servicebus.usgovcloudapi.net' : 'servicebus.windows.net'
var dlShimSbFqdn = '${dlShimSbNamespaceName}.${dlShimSbSuffix}'
var dlShimQueueId = '${subscription().id}/resourceGroups/${loomDlzRg}/providers/Microsoft.ServiceBus/namespaces/${dlShimSbNamespaceName}/queues/${loomDirectLakeShimQueue}'
var loomCosmosEndpointVal = !empty(loomCosmosAccount) ? 'https://${loomCosmosAccount}.documents.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'azure.us' : 'azure.com'}:443/' : ''

// CSA Loom family sweep (Power Platform / ML / Geo / Graph): the DLZ
// orchestrator emits Cosmos Gremlin + NoSQL Vector endpoints when
// `cosmosGraphVectorEnabled = true`. Pass them through here so the
// Console BFF picks them up at runtime.
@description('Cosmos Gremlin endpoint (e.g. wss://<acct>.gremlin.cosmos.azure.com:443/). When empty, the cosmos-gremlin-graph editor surfaces its honest-gate MessageBar.')
param loomCosmosGremlinEndpoint string = ''
@description('Cosmos Gremlin database (default: loom-graph)')
param loomCosmosGremlinDatabase string = ''
@description('Cosmos Gremlin graph (default: default)')
param loomCosmosGremlinGraph string = ''
@description('Cosmos NoSQL vector endpoint for the vector-store editor. When empty, the editor only persists the spec without dispatch.')
param loomCosmosVectorEndpoint string = ''
@description('Cosmos NoSQL vector database (default: loom-vectors)')
param loomCosmosVectorDatabase string = ''
@description('Cosmos NoSQL vector container (default: docs-vec)')
param loomCosmosVectorContainer string = ''
// Weave (Semantic Ontology) graph store — the DLZ postgres-weave module emits a
// PG flexible-server FQDN (Apache AGE enabled) when weaveOntologyEnabled=true.
// Pass them through so the Console BFF (lib/azure/weave-ontology-store.ts) binds
// to the deployed server for object/link/action instance write-back.
@description('Weave ontology PostgreSQL + Apache AGE server FQDN (e.g. psql-loom-weave-default-xyz.postgres.database.azure.com). When empty, the Ontology editor Objects / Write-back actions surfaces show the honest-gate MessageBar naming LOOM_WEAVE_PG_FQDN + postgres-weave.bicep.')
param loomWeavePgFqdn string = ''
@description('Weave ontology PostgreSQL database holding the AGE graph (default: loom-weave).')
param loomWeavePgDatabase string = ''
@description('Weave AGE graph name created by the post-deploy bootstrap (default: loom_ontology).')
param loomWeaveGraph string = ''
@description('Azure Maps account name (e.g. maps-csa-loom-xyz). When empty, the geo-map / map editors fall back to OSM and surface the honest-gate MessageBar.')
param loomAzureMapsAccount string = ''
@description('Azure Maps primary key secret name in Key Vault (default: loom-azure-maps-primary-key). The Console reads this via secretRef.')
param loomAzureMapsKeySecretName string = 'loom-azure-maps-primary-key'

@description('Purview account name (short, NOT full URL) — e.g. "purview-csa-loom-eastus2". When empty, /admin/security Purview tab + /api/items/data-product/*/register-purview return HTTP 503 with a structured remediation hint.')
param loomPurviewAccount string = ''

@description('Enable Microsoft Information Protection (sensitivity labels / label policies + /admin/batch-labeling real MIP labels) calls via Microsoft Graph. DEFAULTS ON (opt-out): the post-deploy bootstrap grants the Console UAMI InformationProtectionPolicy.Read.All by default, so the surface uses real labels day-one once a Tenant Administrator issues admin consent (until then the tab renders the honest 503 NotConfigured MessageBar, never an empty stub). When false, /admin/security Information Protection + batch-labeling MIP labels are suppressed.')
param loomMipEnabled bool = true

@description('Enable sensitivity-label + label-policy CRUD (create/edit/delete) via the SCC PowerShell sidecar. Deploys azure-functions/scc-labels and wires LOOM_MIP_ADMIN_ENABLED / LOOM_SCC_LABELS_ENDPOINT / LOOM_SCC_LABELS_KEY into the Console. The sidecar needs the SCC app (Exchange.ManageAsApp + Compliance Administrator) + auth cert provisioned in post-deploy bootstrap. When false (default), label/policy READS still work but CRUD returns the honest 503 mip_admin_not_configured gate.')
param loomMipAdminEnabled bool = false

@description('Entra app (client) id for the SCC labels sidecar (Connect-IPPSSession -AppId). Set by bootstrap once the app + cert exist.')
param sccAppId string = ''

@description('Auth certificate thumbprint for the SCC labels sidecar (loaded via WEBSITE_LOAD_CERTIFICATES).')
param sccCertThumbprint string = ''

@description('Tenant onmicrosoft.com domain passed to Connect-IPPSSession -Organization (e.g. contoso.onmicrosoft.com).')
param sccOrganization string = ''

@description('Optional SCC PowerShell ConnectionUri override for sovereign clouds (Gov/GCC-High/DoD). Empty uses the Commercial default.')
param sccConnectionUri string = ''

@description('Enable Purview DLP (policies / rules / alerts / simulate) calls via Microsoft Graph. Defaults ON: the post-deploy bootstrap grants Console UAMI Policy.Read.All + SecurityAlert.Read.All by default, so LOOM_DLP_ENABLED is injected out of the box and the /admin/security DLP tab is wired (no "not wired in this deployment"). Alerts/violations work in every cloud once admin consent is issued; the preview-gated policy segment + simulate surface honest MessageBars where unavailable; the Restrict-access tab uses Azure-native ADLS/Synapse/ADX revokes with no Graph dependency.')
param loomDlpEnabled bool = true

@description('Enable DLP policy CRUD (create/edit/delete DLP compliance policies + rules) via the SCC PowerShell sidecar — Microsoft Graph has NO DLP write API, so authoring runs through Get/New/Set/Remove-DlpCompliancePolicy. Reuses the same scc-labels Function app + app identity (Exchange.ManageAsApp + Compliance Administrator) as label CRUD; setting this true also deploys that sidecar if loomMipAdminEnabled is false. Defaults off — DLP READS, alerts, violations + Azure-native Restrict-access keep working; only CRUD is gated until the SCC app + auth cert are provisioned in post-deploy bootstrap.')
param loomDlpAdminEnabled bool = false

// ---------------------------------------------------------------------------
// Govern → Admin view (F2) "View more" embedded report backend.
//   - Power BI Embedded (A1)  : Commercial / GCC "View more" backend.
//   - Azure Managed Grafana   : GCC-High / IL5 "View more" backend.
// Both default OFF so existing deployments are unchanged; the BFF
// /api/governance/govern/embed honestly gates when neither is wired.
// ---------------------------------------------------------------------------
@description('Deploy a Power BI Embedded (A1) capacity for the Govern Admin "View more" report (Commercial / GCC). Set LOOM_REPORT_KIND=powerbi + the report env vars after publishing a report.')
param pbiEmbeddedEnabled bool = false

@description('Deploy Azure Managed Grafana for the Govern Admin "View more" dashboard (GCC-High / IL5). Set LOOM_REPORT_KIND=grafana + the dashboard env vars after creating a dashboard.')
param managedGrafanaEnabled bool = false

@description('LOOM_REPORT_KIND for the Govern Admin "View more" report. "powerbi" (Commercial/GCC), "grafana" (GCC-High/IL5), or empty to leave the surface honestly gated.')
@allowed([ '', 'powerbi', 'grafana' ])
param loomReportKind string = ''

@description('Power BI workspace id holding the governance report (when loomReportKind=powerbi).')
param loomGovernPbiWorkspaceId string = ''

@description('Power BI report id to embed in the Govern Admin "View more" (when loomReportKind=powerbi).')
param loomGovernPbiReportId string = ''

@description('Managed Grafana dashboard UID to embed (when loomReportKind=grafana). Endpoint is auto-wired from the deployed Grafana when managedGrafanaEnabled.')
param loomGrafanaDashboardUid string = ''

@description('F21 Usage page (/admin/usage) "Open analytics" embedded report kind. "powerbi" (Commercial/GCC) or "grafana" (GCC-High/IL5). Empty = the native Fluent charts + Log Analytics telemetry only (no embed). Power BI is Fabric-family and strictly opt-in (no-fabric-dependency.md).')
@allowed([
  ''
  'powerbi'
  'grafana'
])
param loomUsageReportKind string = ''

@description('Power BI workspace id holding the usage report (when loomUsageReportKind=powerbi).')
param loomUsagePbiWorkspaceId string = ''

@description('Power BI report id to embed in the Usage "Open analytics" panel (when loomUsageReportKind=powerbi).')
param loomUsagePbiReportId string = ''

@description('Managed Grafana dashboard UID for the Usage "Open analytics" panel (when loomUsageReportKind=grafana). Endpoint is shared with loomGrafanaDashboardUid via the deployed Grafana when managedGrafanaEnabled.')
param loomGrafanaUsageDashboardUid string = ''

@description('ADLS Gen2 / Blob container URL for custom domain images (optional). When set, the /admin/domains Image tab shows a gallery of image blobs in this container alongside the always-available preset color swatches + icon tiles. Format: https://<account>.dfs.core.windows.net/<container>[/<prefix>]. Grant the Console UAMI Storage Blob Data Reader on the container. When empty, only preset swatches and icons are offered (honest gate — no Fabric/OneLake dependency).')
param loomDomainImageStorage string = ''

@description('OPT-IN ONLY: additively mirror item-level permission grants (F6 Share / Manage permissions) to the Fabric item /share endpoint, on TOP of the always-on Azure-native backing (Cosmos item-permissions + ADLS POSIX ACL + Storage data-plane RBAC). Requires the Console UAMI to be a member of each Fabric workspace + the "Service principals can use Fabric APIs" tenant setting. Ignored in GCC-High / IL5 (no Fabric API). When false (default), F6 is 100% Azure-native — no Fabric workspace required (per no-fabric-dependency.md).')
param loomFabricPermissionsEnabled bool = false

@description('Enable the Power BI Admin InformationProtection.setLabels API used by /admin/batch-labeling to propagate a MIP sensitivity label to linked Power BI artifacts. Requires (1) loomMipEnabled=true for the label GUIDs, and (2) the Console UAMI to be a Fabric Administrator (a one-time M365/Entra admin action — NOT an Azure ARM role, so it cannot be granted from bicep). When false, batch labeling still writes Cosmos + Purview; the Power BI checkbox is hidden.')
param loomPowerBiAdminLabels bool = false

@description('Enable the reusable Identity Picker (Entra user/group/service-principal search + transitive nested-group resolution) via Microsoft Graph. Requires the Console UAMI to have User.Read.All + Group.Read.All + Application.Read.All admin-consented (scripts/csa-loom/grant-identity-graph-approles.sh). When false, /api/governance/identities/search returns 503 with the exact remediation and the picker renders an honest-gate MessageBar. Enabling this ALSO unlocks per-toggle security-group scoping ("Apply to": Entire org / Specific groups / Except groups) on /admin/tenant-settings (F2) — the same Group.Read.All grant covers the group search + bulk getByIds display-name resolution; no extra param/env/role is needed. When false, F2 numeric params still save; the scope picker shows the same honest gate.')
param loomIdentityPickerEnabled bool = false

@description('Enable workspace ↔ Microsoft 365 group linking (workspace settings → "Teams and SharePoint" tab). When true, sets LOOM_WORKSPACE_M365_LINK=true on the Console and documents the additional Group.ReadWrite.All Graph AppRole the Console UAMI needs to CREATE a group for a workspace. Linking an EXISTING group needs only Group.Read.All (already covered by the identity picker grant). Default false so existing deployments do not get a surprise consent prompt.')
param loomWorkspaceM365LinkEnabled bool = true

@description('Enable per-domain Entra security-group provisioning for the D2 domain-admin / domain-contributor RBAC tiers. When true, sets LOOM_DOMAIN_GROUP_PROVISIONING=true on the Console and ORs the Group.ReadWrite.All Graph AppRole into the identity-graph-rbac documented set (the same AppRole workspace M365 linking uses). The Console then auto-creates loom-domain-<id>-admins + loom-domain-<id>-contributors security groups at domain-create time and binds them on /admin/permissions (Domain access). Default false — domains still work via the legacy admins[]/contributors model; when false POST /api/admin/domains?provisionGroups returns 503 with the exact remediation.')
param loomDomainGroupProvisioningEnabled bool = false

@description('Enable OneLake-shortcut sources to SharePoint document libraries and OneDrive folders via Microsoft Graph (lakehouse editor → New shortcut → SharePoint / OneDrive). When true, sets LOOM_SHAREPOINT_SHORTCUTS_ENABLED=true on the Console and documents the Graph Sites.Read.All + Files.Read.All AppRoles the Console UAMI needs (scripts/csa-loom/grant-shortcut-graph-approles.sh + admin consent). Azure-native parity with Fabric OneLake OneDrive/SharePoint shortcuts; NO Fabric dependency. When false, the SharePoint source renders but the browse/create return 503 with the exact remediation (no mock data).')
param loomSharepointShortcutsEnabled bool = true

@description('Resource-group name prefix for dedicated per-workspace backing resource groups created from the workspace create wizard (Advanced → "Provision a dedicated resource group"). The wizard appends a short workspace id. The Console UAMI needs Contributor at subscription scope to create them.')
param loomWorkspaceRgPrefix string = 'rg-loom-ws-'

@description('Azure AD tenant ID for MSAL on the Console.')
param loomMsalTenantId string = subscription().tenantId

@description('Azure AD app (client) ID of the Entra app registration backing MSAL. When empty, MSAL env vars omitted (Console runs unauth).')
param loomMsalClientId string = ''

@description('Azure AD app client secret stored in Key Vault as secret "loom-msal-client-secret". When empty, MSAL env vars omitted.')
@secure()
param loomMsalClientSecret string = ''

@description('Session cookie secret (HKDF input). PREFER the KV-backed path: with the MSAL app-reg provisioned (default push-button + bootstrap), SESSION_SECRET is a random secret persisted in Key Vault (stable AND unpredictable). Only when that path is unavailable (app-reg opted out / bootstrap not yet run) does the fallback below apply. Pass an explicit value (LOOM_SESSION_SECRET) for a tenant-managed stable secret.')
@secure()
param loomSessionSecret string = ''

@description('Random per-deployment seed used to derive service-auth secrets (internal token, builtin-MCP key) and the SESSION_SECRET FALLBACK when neither a Key-Vault-backed secret nor an explicit LOOM_SESSION_SECRET is available. Defaults to newGuid() so these are UNPREDICTABLE (never guid(resourceGroup().id, <public-const>), which is offline-derivable from the sub id + RG name — a session/impersonation forgery vector). NOT assignable from a .bicepparam (keeps newGuid() valid; BCP065). Trade-off: on the fallback path secrets rotate per redeploy (users re-auth after a console update) — set LOOM_SESSION_SECRET or run the bootstrap (KV-backed path) for stability. rel-T10/T10b.')
@secure()
param loomGeneratedSecretSeed string = newGuid()

@description('#3056 — the LIVE value of the estate\'s shared internal trust token (the `loom-internal-token` Container Apps secret on loom-console). The ESTATE owns this value; bicep only ADOPTS it. Every deploy path resolves it with scripts/csa-loom/resolve-internal-token.sh (an ARM control-plane read that needs no VNet and no Key Vault data plane) and passes it here, so a redeploy re-applies what the estate already had and CANNOT invalidate a working estate. Empty (the greenfield case — no console to read) => bicep mints one from loomGeneratedSecretSeed, which keeps day-one zero-touch. NEVER pass a fresh value here to "rotate": rotate by writing the live console secret, then redeploy (the deploy adopts it). Leaving this empty on an estate that ALREADY has a console re-mints the token and strands every other holder — that is exactly the 2026-08-06/07/08 outage. See docs/fiab/runbooks/internal-token-ownership.md.')
@secure()
param loomInternalTokenValue string = ''

@description('Entra app-registration (MSAL) provisioning config — passed as ONE object to stay under the 256-param ARM limit (this module is already near it). Fields: enabled (bool, default true — provision the app reg + client secret + stable SESSION_SECRET in Key Vault by default, opt-out; OFF runs the Console unauth / BYO via loomMsalClientId); scriptIdentityId (UAMI with Graph app-admin + KV Secrets Officer for the in-bicep deploymentScript — empty → the post-deploy bootstrap workflow provisions the app reg, the default push-button path); scriptIdentityClientId; scriptSubnetId (VNet-inject the script to reach the PE-locked KV); consoleHosts (comma-separated redirect-URI hosts, no scheme — localhost is always added; the bootstrap adds the runtime FQDN).')
param loomMsalAppReg object = {
  enabled: true
  scriptIdentityId: ''
  scriptIdentityClientId: ''
  scriptSubnetId: ''
  consoleHosts: ''
}

// =====================================================================
// Phase 2 — RBAC tenant-admin bootstrap + install-time provisioning targets
// =====================================================================

@description('Entra group oid(s) — comma-separated — whose members bypass the Loom Feature Permissions gate. Bootstrap admins need this set OR loomTenantAdminOid to manage /admin/permissions before any grants exist.')
param loomTenantAdminGroupId string = ''

@description('Entra user oid that bypasses the Loom Feature Permissions gate. Used in single-user bootstrap scenarios. Members of loomTenantAdminGroupId are recommended for production.')
param loomTenantAdminOid string = ''

// Bootstrap admin fallback: when no explicit OID and no real admin group is
// supplied, fall back to the deploying principal (deployer().objectId) so a
// HAND-RUN push-button deploy always has a working admin who can grant others
// access from the empty state (PRP deploy-readiness gap #4).
//
// #3109 — THE FALLBACK IS NOW RESTRICTED TO A HUMAN DEPLOYER. Every CI deploy
// runs as a service principal (Azure/login with secrets.AZURE_CLIENT_ID), so on
// those runs deployer().objectId is the DEPLOY SP's object id — and binding it
// as LOOM_TENANT_ADMIN_OID hands the console's tenant-admin bypass to a
// non-interactive workload identity that can never sign in, while every human
// still gets 403. That is how the deploy SP became the estate's bootstrap
// admin. The console compares session.claims.oid === LOOM_TENANT_ADMIN_OID
// (apps/fiab-console/lib/auth/feature-gate.ts isTenantAdmin), so an SP oid
// there matches NOBODY: it is not a lesser binding, it is a dead one that
// reads as configured.
//
// The discriminator is deployer().userPrincipalName. Per Microsoft Learn
// (bicep-functions-deployment#deployer) ARM returns the UPN "if available. For
// service principals or managed identities, this property may be empty." So a
// non-empty UPN establishes an interactive user; an EMPTY one does NOT
// establish "service principal" — it establishes "ARM did not disclose a user
// principal name", which is exactly the case where auto-binding an unverified
// oid as tenant admin must not happen. Fail closed: bind nothing, and let the
// deploy lane's own refusal (deploy-fiab-commercial.yml -> scripts/ci/
// bootstrap-admin-principal.mjs) demand a real binding before the apply.
//
// Cloud-neutral: this expression is evaluated by ARM in every boundary
// (Commercial, GCC, GCC-High, IL5) and needs no Graph call, so the SP-as-admin
// path is closed identically in all of them.
var hasRealAdminGroup = !empty(loomTenantAdminGroupId) && !startsWith(loomTenantAdminGroupId, '<')
// Safe-dereferenced (`.?` -> ARM tryGet): if a boundary's ARM omits the
// property altogether rather than returning it empty, a direct
// deployer().userPrincipalName would HARD-FAIL every deployment in that cloud.
// Absent and empty both mean "no user principal name was disclosed" here.
var deployerIsInteractiveUser = !empty(deployer().?userPrincipalName ?? '')
var effectiveTenantAdminOid = !empty(loomTenantAdminOid)
  ? loomTenantAdminOid
  : ((hasRealAdminGroup || !deployerIsInteractiveUser) ? '' : deployer().objectId)

@description('Default Fabric/Power BI workspace id the Phase-2 install engine uses when a Loom workspace has no bound Fabric group yet. Optional — the wizard prompts when missing.')
param loomDefaultFabricWorkspace string = ''

@description('OPT-IN ONLY: route the cross-item Copilot through a real Fabric/Power BI Copilot capacity workspace. The empty default keeps the Copilot 100% Azure-native (Azure OpenAI) with NO Fabric/Power BI call — no Fabric workspace required (per no-fabric-dependency.md). Set to "fabric" AND provide loomDefaultFabricWorkspace to opt in: the orchestrator then validates the bound workspace via api.fabric.microsoft.com before each session (LLM inference still runs on Azure OpenAI; Fabric Copilot exposes no public invocation API). Ignored in GCC-High / IL5 — Fabric Copilot is not supported in sovereign clouds.')
@allowed(['', 'fabric'])
param loomCopilotBackend string = ''

// Phase-2 warehouse provisioner backend folded into loomBackends.warehouse
// (kept as a var to stay under the ARM 256-param ceiling — data-eng sweep).
// Synapse Dedicated SQL pool is the only warehouse backend (no Fabric — the
// Fabric Warehouse backend is not built; per no-fabric-dependency.md).
var loomWarehouseBackend = loomBackends.?warehouse ?? 'synapse-dedicated'

// =====================================================================
// Azure-native backend selectors (no-fabric-dependency)
// =====================================================================

@description('Azure Data Lake Storage Gen2 bronze container name. Default: bronze.')
param loomBronzeContainer string = 'bronze'

// Pipeline orchestrator backend selector folded into loomBackends.pipeline
// (kept as a var to stay under the ARM 256-param ceiling — data-eng sweep).
var loomPipelineBackend = loomBackends.?pipeline ?? 'synapse'

// BI backend (semantic-model / report / dashboard / scorecard editors + refresh
// routes). ONE expression owns the value, emitted exactly once below:
//   AAS present  -> 'aas'  (Azure-native tabular default)
//   else         -> loomBackends.bi (default '' = Loom-native renderer over
//                    the bound model with DAX; NEVER 'powerbi' by default).
// 'powerbi' is the opt-in Fabric-family path (set loomBackends.bi='powerbi').
// Fixes the prior duplicate/conflicting LOOM_BI_BACKEND env pair that defaulted
// to 'powerbi' when no AAS — a no-fabric-dependency.md violation (B12/rel-T04).
var effectiveBiBackend = (!empty(existingAasServerName) || aasEnabled) ? 'aas' : (loomBackends.?bi ?? '')

// ── Deterministic AAS env values (rel-T31/B7) ────────────────────────────────
// The Console env used to emit LOOM_AAS_SERVER / _MODEL / _DATABASE / _REGION /
// _RG (and LOOM_ARM_ENDPOINT, LOOM_RTI_EXPORT_ADLS) from SEVERAL sites with
// conflicting values — Azure keeps the LAST env entry, so the winning value
// depended on array order (non-deterministic on redeploy). These effective-*
// vars collapse each to ONE value emitted EXACTLY ONCE below.
// aasServer (aas-server.bicep) is the single owner of the shared AAS server.
var aasDeployed = aasEnabled && empty(existingAasServerName)
// Prefer a BYO connection string (loomAasServer); else the Loom-deployed server's
// region-qualified full name; else '' → the SemanticModel editor honest-gates.
var effectiveAasServer = !empty(loomAasServer) ? loomAasServer : (aasDeployed ? aasServer!.outputs.serverFullName : '')
// Composite model DB is 'LoomComposite' on the Loom-deployed server; a BYO
// server uses the operator-supplied loomAasDatabase.
var effectiveAasDatabase = empty(effectiveAasServer) ? '' : (aasDeployed ? 'LoomComposite' : loomAasDatabase)
var effectiveAasModel = empty(effectiveAasServer) ? '' : loomAasModel
// LOOM_AAS_ENDPOINT is the Loom-deployed composite server's full name (the
// former `aas.outputs.serverFullName`); empty for BYO / disabled.
var effectiveAasEndpoint = aasDeployed ? aasServer!.outputs.serverFullName : ''
// LOOM_AAS_REGION: reused-server region wins; else the deployed server's region;
// else the BYO connection-string region (loomAasRegion) when a BYO server is set.
var effectiveAasRegion = !empty(existingAasServerName)
  ? (!empty(existingAasServerRegion) ? existingAasServerRegion : location)
  : (aasDeployed ? aasServer!.outputs.serverRegion : (empty(loomAasServer) ? '' : loomAasRegion))
// LOOM_AAS_RG: explicit AAS resource group wins; else the DLZ RG fallback.
var effectiveAasRg = !empty(loomAasResourceGroup) ? loomAasResourceGroup : loomDlzRg
// LOOM_ARM_ENDPOINT: explicit override wins; else derived from the sovereign cloud.
var effectiveArmEndpoint = !empty(loomArmEndpoint) ? loomArmEndpoint : ((boundary == 'GCC-High' || boundary == 'IL5') ? 'https://management.usgovcloudapi.net' : 'https://management.azure.com')
// LOOM_RTI_EXPORT_ADLS: explicit export account wins; else the lake account.
var effectiveRtiExportAdls = !empty(loomRtiExportAdls) ? loomRtiExportAdls : loomStorageAccount





@description('Data mirroring backend selector. Default: adf-cdc (Azure Data Factory Change Data Capture). Alternatives: synapse-link, fabric.')
@allowed(['adf-cdc', 'synapse-link', 'fabric'])
param loomMirrorBackend string = 'adf-cdc'

@description('Azure-native backend selectors for Fabric-flavored items, bundled into one object to stay under the ARM 256-parameter template limit. Each key defaults to the Azure-native path; set a value to "fabric"/"powerbi" to opt into the Fabric/Power BI alternative for that item (per no-fabric-dependency rule). The orgVisuals key is an opt-out toggle (default "enabled") for the Embed codes (F22) + Organizational visuals (F23) container grant + LOOM_ORG_VISUALS_URL env — set "disabled" to honest-gate those panes while keeping the medallion lake wired. The powerBiMcpClientId / powerBiMcpEndpoint keys configure the OPT-IN Power BI remote MCP server (Copilot agentic, preview): set powerBiMcpClientId to an Entra app (client) id to enable the per-user On-Behalf-Of Power BI MCP path (LOOM_POWERBI_MCP_CLIENT_ID / LOOM_POWERBI_MCP_ENDPOINT); empty (default) keeps the Azure-native semantic-model/report authoring path and the honest Copilot gate. The mcp key bundles the Microsoft MCP-server config (github.com/microsoft/mcp): Microsoft Learn is the sole default-on entry (no-auth, no Fabric dependency); ARM/Foundry/Graph/M365/Teams/OneDrive/Sentinel/Admin-Center are Entra On-Behalf-Of opt-ins (reusing the existing MSAL confidential client) and GitHub is a Key-Vault-PAT opt-in — each OFF until its toggle + confirmed endpoint are set, so no unconfirmed/Fabric host is ever on a default path.')
param loomBackends object = {
  event: 'eventhubs'
  activator: 'azure-monitor'
  activatorTable: 'AppEvents_CL'
  dashboard: 'adx'
  lakehouse: 'adls'
  catalog: 'azure'
  bi: ''
  domains: 'cosmos'
  dataproducts: ''
  orgVisuals: 'enabled'
  // LU (#2681) — Loom Unity, the Unity-Catalog-compatible OSS metastore. Rides
  // this bag rather than a new top-level param for the same 256-param-ceiling
  // reason as `loomMigrate` / `risingwave`, and is an opt-OUT per
  // loom_default_on_opt_out.md: unset ⇒ enabled. Set 'disabled' ONLY when the
  // estate deliberately runs no sovereign catalog (Commercial estates with a
  // bound Databricks workspace still auto-select Databricks UC at runtime —
  // resolveUcBackend() only picks 'oss' when NO workspace is bound — so leaving
  // this on costs a scale-capable ACA app, not a behaviour change).
  unity: 'enabled'
  // Folded out of standalone params (data-eng deploy-readiness sweep) to stay
  // under the ARM 256-parameter ceiling; consumed via same-named vars above so
  // every downstream LOOM_WAREHOUSE_BACKEND / LOOM_PIPELINE_BACKEND env is unchanged.
  warehouse: 'synapse-dedicated'
  // N7e Federated SQL (Trino) — DEFAULT-ON, opt-OUT. Folded onto this bag (not
  // a standalone param) to stay under the ARM 256-parameter ceiling, the same
  // trick as `warehouse` / `pipeline` / `powerBiMcpClientId`. 'enabled' (the
  // default) deploys data-plane/loom-trino-aca.bicep — a scale-to-zero,
  // internal-ingress single-node Trino whose idle cost is nothing — and emits
  // LOOM_TRINO_URL. Set 'disabled' to skip the app; SQL Lab then keeps serving
  // on DuckDB / Synapse Serverless and the Trino engine option honest-gates.
  trino: 'enabled'
  // N1 Iceberg REST Catalog — DEFAULT-ON, opt-OUT. Same bag, same reason.
  // 'enabled' (the default) deploys data-plane/iceberg-catalog-aca.bicep (an
  // internal-ingress Unity Catalog OSS container serving the standard Apache
  // Iceberg REST Catalog surface) and emits LOOM_ICEBERG_CATALOG_URL, which is
  // what turns the Trino engine above from "running" into actual FEDERATED LAKE
  // ACCESS — without it SHOW CATALOGS returns jmx + memory and nothing else.
  // Set 'disabled' to skip the app; the lakehouse Interop tab still writes
  // Delta<->Iceberg dual metadata into the lake and every surface honest-gates.
  icebergCatalog: 'enabled'
  // HYP-5 Loom Direct Lake columnar scan/frame service — DEFAULT-ON, opt-OUT.
  // Same bag, same 256-param-ceiling reason as trino / icebergCatalog / unity.
  // 'enabled' (the default) deploys compute/loom-directlake-app.bicep and emits
  // LOOM_DIRECTLAKE_URL, which is what turns /api/directlake/{scan,frame} from a
  // permanent honest-503 into a real Arrow IPC scan over the customer's own
  // ADLS Gen2 Delta tables. Set 'disabled' to skip the app; the semantic-model /
  // report layer then falls back silently to the AAS fast-path or the
  // Synapse-Serverless cold path, exactly as it does today. NOT scale-to-zero —
  // see the cost disclosure on directLakeSvcActive.
  directLake: 'enabled'
  // #2642 loom-redis-oss — the SOVEREIGN shared Redis substrate. DEFAULT-ON,
  // opt-OUT, and SOVEREIGN-ONLY: `redisOssActive` additionally requires
  // `boundary != 'Commercial'`, because Commercial's forward path is Azure
  // Managed Redis via a scheduled cutover of the live cache
  // (docs/fiab/runbooks/redis-amr-cutover.md), not a second cache stood up
  // beside it. On GCC-High / IL5 'enabled' (the default) deploys
  // shared/redis-oss-aca.bicep — a Valkey (BSD-3-Clause) Container App pulled
  // from the estate's own ACR mirror — and binds LOOM_RESULT_CACHE_REDIS /
  // _PASSWORD / _TLS on the Console, which is what turns the PSR-5/6 result
  // cache from per-replica into cross-replica. NOT GCC, despite it being
  // sovereign: `redisOssActive` ALSO requires `containerPlatform ==
  // 'containerApps'` AND `deployAppsEnabled`, and params/gcc.bicepparam
  // deliberately leaves deployAppsEnabled unset because GCC has no image
  // producer lane yet (#3078) — a GCC deploy stands up zero Container Apps, so
  // nothing is deployed and nothing is bound there. GCC gains this with its
  // apps lane, not by flipping this default. Azure Managed Redis is Azure
  // Public cloud only with no announced Government date, and the classic Azure
  // Cache for Redis is turned off 2028-10-01, so this is those boundaries' only
  // non-dated answer. Set 'disabled' to skip the app; the result cache then runs
  // on its in-process per-replica LRU with zero loss of function.
  redisOss: 'enabled'
  pipeline: 'synapse'
  // Model-strategy M4 — OPT-IN APIM AI-gateway for AOAI/Foundry traffic. Folded
  // here (NOT standalone params) to stay under the ARM 256-param ceiling, the
  // same trick as powerBiMcpClientId / warehouse / pipeline. Both default OFF —
  // the console uses the direct-with-managed-identity AOAI path (byte-identical
  // to pre-M4). Set aoaiGateway:'apim' to AUTHOR the GenAI gateway (backend pool +
  // llm-token-limit + circuit-breaker + optional semantic cache) on the
  // Loom-provisioned APIM; set aoaiViaApim:'true' to ROUTE the console through it
  // (emits LOOM_AOAI_VIA_APIM=true). Separable so the gateway can be deployed +
  // smoke-tested before flipping live traffic. In Gov, if the LLM policies are
  // absent, the console falls back to direct-with-MI automatically. Default OFF
  // pending operator confirmation of the APIM-vs-direct direction.
  aoaiGateway: ''
  aoaiViaApim: ''
  // Power BI remote MCP server (Copilot agentic / preview) — STRICTLY OPT-IN
  // (no-fabric-dependency). Folded here (not a standalone param) to stay under
  // the ARM 256-param ceiling. Empty client id = opt-out (Azure-native authoring
  // stays default + honest Copilot gate). Set powerBiMcpClientId to opt in; the
  // endpoint defaults to the Commercial host (override for sovereign clouds).
  powerBiMcpClientId: ''
  powerBiMcpEndpoint: 'https://api.fabric.microsoft.com/v1/mcp/powerbi'
  // Microsoft MCP servers (github.com/microsoft/mcp) + agent skills
  // (github.com/microsoft/skills) — folded here (not standalone params) to stay
  // under the ARM 256-param ceiling, the SAME trick as powerBiMcpClientId /
  // loomWarehouseBackend / loomPipelineBackend. STRICTLY OPT-IN per
  // no-fabric-dependency.md EXCEPT Microsoft Learn (no-auth, streamable-http),
  // the ONLY default-on entry (no Fabric/Power BI/Entra dependency, confirmed GA
  // host). Every other remote is OFF until its *Enabled toggle is set AND its
  // endpoint is confirmed + set — an empty endpoint keeps an unconfirmed/preview
  // host OFF a default code path (the "endpoint-env gate" the design requires).
  // The Entra On-Behalf-Of (OBO) remotes reuse the EXISTING LOOM_MSAL_CLIENT_ID
  // + loom-msal-client-secret confidential client (no new secret/param); GitHub
  // uses a GitHub PAT stored in Key Vault (githubPatKvSecret → secretRef), NOT
  // Entra. Microsoft Fabric / Fabric RTI stay explicit Fabric-family opt-ins
  // surfaced via lib/mcp/catalog.ts (govSafe:false) — never wired on this path.
  mcp: {
    // Microsoft Learn — the ONLY default-on MS MCP server. No auth, streamable
    // HTTP, no Fabric/Power BI dependency. Endpoint confirmed via Learn docs
    // (learn.microsoft.com/training/support/mcp). Set learnEnabled '' to opt out.
    learnEnabled: 'true'
    learnEndpoint: 'https://learn.microsoft.com/api/mcp'
    // Entra OBO opt-in remotes. <x>Enabled empty = off (honest gate); <x>Endpoint
    // empty = unconfirmed-host gate (kept off any default path until the operator
    // confirms the GA endpoint + OBO scope and sets both). <x>Scope is the OBO
    // resource/.default the Console exchanges the signed-in user's MSAL token for.
    armEnabled: ''
    armEndpoint: ''
    armScope: ''
    foundryEnabled: ''
    foundryEndpoint: ''
    foundryScope: ''
    graphEnabled: ''
    graphEndpoint: ''
    graphScope: ''
    m365Enabled: ''
    m365Endpoint: ''
    m365Scope: ''
    teamsEnabled: ''
    teamsEndpoint: ''
    teamsScope: ''
    onedriveEnabled: ''
    onedriveEndpoint: ''
    onedriveScope: ''
    sentinelEnabled: ''
    sentinelEndpoint: ''
    sentinelScope: ''
    adminCenterEnabled: ''
    adminCenterEndpoint: ''
    adminCenterScope: ''
    // GitHub remote MCP (api.githubcopilot.com/mcp) — GitHub OAuth PAT, NOT
    // Entra. Store the PAT in Key Vault and set githubPatKvSecret to its KV
    // secret name; empty = honest KV-secret gate (no env, no secret emitted).
    // githubEndpoint overrides the default GitHub MCP host.
    githubEnabled: ''
    githubEndpoint: ''
    githubPatKvSecret: ''
  }
}



// NOTE: loomSemanticBackend is declared once earlier in this file (the
// allow-list there is the union of all opt-in backends). loomAasServer /
// loomAasModel / loomAasDatabase are also declared once earlier (semantic-model
// Power Query ingest refresh + DAX tile path share the same env vars). Re-
// declaring any of them here would produce BCP028.

// NOTE: loomAasServer / loomAasModel are declared once earlier in this file
// (semantic-model Power Query ingest refresh path). They are REUSED below by
// the DAX tile / semantic execution path so a single set of env vars feeds
// both flows. Re-declaring them here would produce BCP028.

@description('HTTPS XMLA endpoint for semantic-model authoring that requires the XMLA write surface (e.g. Automatic aggregations, RLS/OLS role authoring). Azure-native default: an Azure Analysis Services server (https://<server>.asazure.windows.net/xmla, or .asazure.usgovcloudapi.net in Gov). A Power BI Premium / Fabric capacity XMLA endpoint (https://api.powerbi.com/xmla, https://api.powerbigov.us/xmla) is an opt-in alternative selected purely by URL. Empty = the Aggregations + Security surfaces render but show an honest MessageBar gate (no Fabric dependency).')
param loomPowerbiXmlaEndpoint string = ''

// ---------------------------------------------------------------------------
// Power BI remote MCP server (Copilot agentic / preview) — STRICTLY OPT-IN.
//
// The Power BI MCP server is an already-hosted REMOTE Streamable-HTTP endpoint
// (https://api.fabric.microsoft.com/v1/mcp/powerbi) that exposes schema-aware
// QUERY of semantic models + Copilot-powered DAX generation (read-only, run
// under the signed-in user's RBAC). It does NOT fit the MCP_DEPLOY_CATALOG
// (pull-an-OCI-image → Container App) shape; it is surfaced as a new
// "remote built-in" MCP catalog source (lib/mcp/catalog.ts REMOTE_BUILTIN_MCP)
// and consumed by the existing copilot/MCP infra (buildMcpShim → mcp-client).
//
// AUTH = Microsoft Entra ID OAuth On-Behalf-Of the signed-in user (authMethod
// 'entra-obo'). There is NO service secret for this endpoint: at login the
// Console mints a delegated Power BI token (acquireTokenSilent) on resource
// https://analysis.windows.net/powerbi/api with delegated scopes
// Dataset.Read.All, MLModel.Execute.All, Workspace.Read.All, caches it
// per-user (lib/azure/pbi-user-token-store.ts), and mcp-client sends it as the
// Bearer header. This REUSES the EXISTING confidential client
// (LOOM_MSAL_CLIENT_ID + the loom-msal-client-secret KV secretRef wired below),
// so NO new secret literal/param is introduced here.
//
// no-fabric-dependency: this is OPT-IN ONLY and never on a default code path —
// Loom's Azure-native semantic-model + report authoring (Cosmos / AAS / the
// dax-tools/report-tools/tabular-read-tool) stays the day-one DEFAULT. When
// loomPowerBiMcpClientId is empty the env vars below are NOT emitted, so the
// Copilot surface renders an honest MessageBar gate naming the exact env var
// (LOOM_POWERBI_MCP_CLIENT_ID), the Entra app reg (3 delegated Power BI Service
// permissions Dataset.Read.All / MLModel.Execute.All / Workspace.Read.All +
// admin consent), and the Power BI tenant setting a PBI admin must enable
// ("Users can use the Power BI Model Context Protocol server endpoint (preview)").
//
// Folded into the loomBackends object (consumed via the same-named vars below)
// to stay under the ARM 256-parameter template limit — the identical pattern
// already used for loomWarehouseBackend / loomPipelineBackend in this file.
// Adding standalone params here would push the template to 258 params and fail
// the bicep max-params hard limit (ARM allows at most 256). The opt-in contract
// is unchanged: the operator opts IN by setting loomBackends.powerBiMcpClientId
// (the Entra app/client id) and, optionally, loomBackends.powerBiMcpEndpoint
// for a sovereign-cloud host; the day-one default is empty ⇒ the LOOM_POWERBI_MCP_*
// env vars are NOT emitted ⇒ the Copilot surface shows the honest MessageBar gate.
//   loomPowerBiMcpClientId — Entra app (client) id used for the per-user
//     On-Behalf-Of token that authenticates the Power BI remote MCP server
//     (Copilot agentic, preview). When set, the Console mints a delegated
//     Power BI token (acquireTokenSilent on https://analysis.windows.net/powerbi/api,
//     scopes Dataset.Read.All + MLModel.Execute.All + Workspace.Read.All) per
//     signed-in user and calls the MCP endpoint. REQUIRES: this Entra app holds
//     the 3 delegated Power BI Service permissions + tenant admin consent, AND a
//     Power BI admin has enabled the tenant setting "Users can use the Power BI
//     Model Context Protocol server endpoint (preview)". No new secret — OBO
//     reuses the existing LOOM_MSAL_CLIENT_SECRET confidential client.
//   loomPowerBiMcpEndpoint — HTTPS Streamable-HTTP endpoint of the Power BI
//     remote MCP server. Defaults to the Commercial host; override only for a
//     sovereign-cloud Power BI MCP host.
var loomPowerBiMcpClientId = loomBackends.?powerBiMcpClientId ?? ''
var loomPowerBiMcpEndpoint = loomBackends.?powerBiMcpEndpoint ?? 'https://api.fabric.microsoft.com/v1/mcp/powerbi'

// ---------------------------------------------------------------------------
// Microsoft MCP servers + agent skills — EXTENDS the Power BI remote-MCP
// plumbing above; NO parallel system.
//
// These are curated Microsoft-hosted MCP servers (github.com/microsoft/mcp)
// surfaced as "remote built-in" catalog rows (lib/mcp/catalog.ts
// REMOTE_BUILTIN_MCP_CATALOG) and consumed by the SAME copilot/MCP infra the
// Power BI server uses (buildMcpShim → mcp-client → listMcpTools/callMcpTool).
// The ~30 agent skills (github.com/microsoft/skills, lib/copilot/ms-skills.ts)
// follow the powerbi-skills.ts descriptor shape and bind to Azure-native Loom
// tools by default, lighting up the matching MS MCP tool prefix when connected.
//
// no-fabric-dependency.md contract (identical intent to the Power BI MCP block
// above): Microsoft Learn is the SOLE default-on entry — a no-auth,
// Streamable-HTTP endpoint (https://learn.microsoft.com/api/mcp, confirmed via
// Learn docs) with ZERO Fabric/Power BI/Entra dependency, so it satisfies the
// "100% functional without a real Fabric capacity" rule and is injected as a
// synthetic enabled row day-one (LOOM_MS_LEARN_MCP_ENABLED defaults 'true').
// EVERY other server is STRICTLY OPT-IN and never on a default code path:
//   * ARM (mcp.management.azure.com), Foundry (mcp.ai.azure.com),
//     Graph/M365/Teams/OneDrive-SharePoint/Sentinel/Admin-Center — Entra
//     On-Behalf-Of (authMethod 'entra-obo'). They REUSE the existing
//     LOOM_MSAL_CLIENT_ID + the loom-msal-client-secret KV secretRef wired for
//     Power BI/Dataverse below to exchange the signed-in user's token for the
//     server's oboResource — NO new secret literal, NO new param.
//   * GitHub (api.githubcopilot.com/mcp) — GitHub OAuth, NOT Entra. The PAT is
//     read from Key Vault via a secretRef (LOOM_GITHUB_MCP_PAT_SECRET), never a
//     literal; absent KV secret name ⇒ honest gate.
// Per the design caveat, each opt-in server is gated on BOTH its *Enabled toggle
// AND a confirmed endpoint: an empty endpoint var means an unconfirmed/preview
// GA host is NEVER reached on a default path (the Console renders the honest
// MessageBar gate naming the exact env var / OBO scope / KV secret instead).
// Microsoft Fabric + Fabric RTI are explicit Fabric-family opt-ins surfaced via
// MCP_CATALOG (govSafe:false, externalHosts:['api.fabric.microsoft.com']) — they
// are NEVER wired on this path, so no api.fabric/api.powerbi host appears here.
//
// Folded into loomBackends.mcp (consumed via the same-named vars below) to stay
// under the ARM 256-parameter template limit — the identical trick used for
// loomWarehouseBackend / loomPipelineBackend / loomPowerBiMcpClientId above.
var loomMcpBackends = loomBackends.?mcp ?? {}
// Microsoft Learn — the only default-on server (no auth, no Fabric dep).
var loomMsLearnMcpEnabled = loomMcpBackends.?learnEnabled ?? 'true'
var loomMsLearnMcpEndpoint = loomMcpBackends.?learnEndpoint ?? 'https://learn.microsoft.com/api/mcp'
// Entra-OBO opt-ins — toggle '' = off (gate); endpoint '' = unconfirmed-host gate.
var loomAzureArmMcpEnabled = loomMcpBackends.?armEnabled ?? ''
var loomAzureArmMcpEndpoint = loomMcpBackends.?armEndpoint ?? ''
var loomAzureArmMcpScope = loomMcpBackends.?armScope ?? ''
var loomFoundryMcpEnabled = loomMcpBackends.?foundryEnabled ?? ''
var loomFoundryMcpEndpoint = loomMcpBackends.?foundryEndpoint ?? ''
var loomFoundryMcpScope = loomMcpBackends.?foundryScope ?? ''
var loomGraphMcpEnabled = loomMcpBackends.?graphEnabled ?? ''
var loomGraphMcpEndpoint = loomMcpBackends.?graphEndpoint ?? ''
var loomGraphMcpScope = loomMcpBackends.?graphScope ?? ''
var loomM365McpEnabled = loomMcpBackends.?m365Enabled ?? ''
var loomM365McpEndpoint = loomMcpBackends.?m365Endpoint ?? ''
var loomM365McpScope = loomMcpBackends.?m365Scope ?? ''
var loomTeamsMcpEnabled = loomMcpBackends.?teamsEnabled ?? ''
var loomTeamsMcpEndpoint = loomMcpBackends.?teamsEndpoint ?? ''
var loomTeamsMcpScope = loomMcpBackends.?teamsScope ?? ''
var loomOnedriveMcpEnabled = loomMcpBackends.?onedriveEnabled ?? ''
var loomOnedriveMcpEndpoint = loomMcpBackends.?onedriveEndpoint ?? ''
var loomOnedriveMcpScope = loomMcpBackends.?onedriveScope ?? ''
var loomSentinelMcpEnabled = loomMcpBackends.?sentinelEnabled ?? ''
var loomSentinelMcpEndpoint = loomMcpBackends.?sentinelEndpoint ?? ''
var loomSentinelMcpScope = loomMcpBackends.?sentinelScope ?? ''
var loomAdminCenterMcpEnabled = loomMcpBackends.?adminCenterEnabled ?? ''
var loomAdminCenterMcpEndpoint = loomMcpBackends.?adminCenterEndpoint ?? ''
var loomAdminCenterMcpScope = loomMcpBackends.?adminCenterScope ?? ''
// GitHub — GitHub OAuth PAT in Key Vault (NOT Entra); '' secret name = gate.
var loomGithubMcpEnabled = loomMcpBackends.?githubEnabled ?? ''
var loomGithubMcpEndpoint = loomMcpBackends.?githubEndpoint ?? ''
var loomGithubMcpPatKvSecret = loomMcpBackends.?githubPatKvSecret ?? ''

// NOTE: loomAasDatabase (TMSL Catalog) is declared once earlier in this file
// (defaulted to 'model'). The column-editor path reuses the same param.

// (The former `aasSku` param — the composite `aas` the module SKU — was retired
// with that module: the single AAS server is now sized solely by aasSkuName
// via aas-server.bicep, giving a deterministic single SKU on redeploy. rel-T31/B7.)




@description('Purview Unified Catalog account name (or per-tenant -api host) backing the F22 data-product adapter. When set alongside loomBackends.dataproducts="unified-catalog" on the Commercial boundary, the Console routes data-product CRUD through the Unified Catalog REST API (https://api.purview-service.microsoft.com) instead of Cosmos. Leave empty on GCC / GCC-High / IL5 — the factory ignores it and uses Cosmos regardless. Independent of loomPurviewAccount (the classic Data Map account).')
param loomPurviewUnifiedAccount string = ''


// ---------------------------------------------------------------------
// Copy Job watermark control table (F14 — Fabric Copy job parity)
// ---------------------------------------------------------------------

@description('FQDN of the Azure SQL server holding the copy-job watermark control table (dbo.copy_watermark), e.g. sql-loom-ctrl.database.windows.net. Empty = incremental copy surfaces an honest-gate MessageBar; full copy still works.')
param loomCopyJobControlSqlServer string = ''

@description('Database name for the copy-job watermark control table.')
param loomCopyJobControlSqlDb string = 'loom-control'

@description('Deploy the copy-job control table + stored procedure (and grant the ADF factory + console UAMI) via a deployment script. Requires loomCopyJobControlSqlServer set and the console UAMI configured as an Entra admin on that SQL server.')
param copyJobControlEnabled bool = false



@description('Explicit Azure ML MLflow tracking URI for the ML Experiment editor. REQUIRED in IL5 / GCC-High (the commercial *.api.azureml.ms host is wrong there and no public alternate hostname is documented). Get it via `az ml workspace show --query mlflow_tracking_uri -o tsv`. Empty in Commercial / GCC, where the editor auto-constructs the URI from LOOM_AML_WORKSPACE/LOOM_FOUNDRY_NAME + region + subscription.')
param loomMlflowTrackingUri string = ''

// =====================================================================
// 1. Monitoring (LAW + AppInsights + Sentinel + AI rules) — FIRST
// because every other module wires diagnostic settings to it.
// =====================================================================

module monitoring 'monitoring.bicep' = {
  name: 'monitoring'
  params: {
    location: location
    defenderForAIEnabled: defenderForAIEnabled
    complianceTags: complianceTags
    skipRoleGrants: skipRoleGrants
    publicIngestionEnabled: monitorPublicIngestionEnabled
    // /monitor Logs (KQL) tab — Console UAMI gets Log Analytics Reader on the LAW.
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
  }
}

// Day-one DEFAULT Azure Monitor alert rules + action group (opt-out). Lands in
// THIS admin RG, which is the LOOM_ALERT_RG default (LOOM_ALERT_RG =
// resourceGroup().name when loomAlertRg is empty — see the apps[] env below), so
// the /monitor Alerts surface (lib/azure/monitor-client.listScheduledQueryRules,
// scoped to LOOM_ALERT_RG) finds these rules out of the box. Azure-native
// Activator parity — no Microsoft Fabric required (no-fabric-dependency.md).
// (If an operator overrides loomAlertRg to a SEPARATE RG, the default set still
// installs here in the admin RG; they manage alerts in their chosen RG and the
// always-on Monitoring Contributor grant + the Activator wizard cover that path.)
module defaultAlerts 'monitoring-default-alerts.bicep' = {
  name: 'monitoring-default-alerts'
  params: {
    location: location
    complianceTags: complianceTags
    lawId: monitoring.outputs.lawId
    consoleAppName: 'loom-console'
    alertEmail: observabilityConfig.?alertEmail ?? ''
    // The default rules notify subscription
    // Owners (the admin group) via the ARM-role receiver; an operator adds an
    // email/SMS/webhook receiver to the loom-default-alerts action group from
    // the /monitor Alerts editor. Opt-out via the the module skipDefaultAlerts.
    notifyOwners: true
    // O1: the the module @secure alertWebhookUrl (persisted on-call webhook
    // receiver) is intentionally NOT passed here — a KV getSecret() cannot be
    // empty-safe when the operator has not created the secret yet. The runtime
    // path (LOOM_ALERT_WEBHOOK_URL secretRef via observabilityConfig.
    // alertWebhookEnabled) pages P1/P2 without it; to persist the receiver on
    // the group for the default LogAlert rules too, add it once via the
    // /monitor Alerts editor or a .bicepparam getSecret — docs/fiab/runbooks/
    // on-call.md §5.
  }
}

// Alerts for signs of an attack, to the same people.
module securityAlerts 'monitoring-security-alerts.bicep' = {
  name: 'monitoring-security-alerts'
  params: {
    // Same condition as the guard itself in the root template.
    guardDeployed: deployAppsEnabled && containerPlatform == 'containerApps' && bool(observabilityConfig.?securityGuardEnabled ?? true)
    location: location
    complianceTags: complianceTags
    lawId: monitoring.outputs.lawId
    actionGroupId: defaultAlerts.outputs.actionGroupId
  }
}

// SIEM audit stream (Wave-1 BR-SIEM) — DCE + DCR + LoomAudit_CL custom table on
// the monitoring LAW, plus Monitoring Metrics Publisher on the DCR for the
// Console UAMI. Every admin-plane mutation (role/permission change, workspace +
// domain delete, tenant-settings / env-config write, MCP deploy/teardown,
// platform update-apply) is POSTed here via the Logs Ingestion API so a SIEM
// (Sentinel) can alert continuously — docs/fiab/operations/siem-audit-stream.md.
// Default-ON like the sibling monitoring modules; no new admin-plane param (at
// the 256 ceiling) — names derive from location, RBAC reuses skipRoleGrants.
// Outputs wire LOOM_AUDIT_DCR_ENDPOINT / LOOM_AUDIT_DCR_ID into the Console env
// below; the app-side emitter silently no-ops until they are set.
module auditStream 'audit-stream.bicep' = {
  name: 'audit-stream'
  params: {
    location: location
    complianceTags: complianceTags
    lawName: monitoring.outputs.lawName
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// =====================================================================
// 2. Network foundation
// =====================================================================

module network 'network.bicep' = {
  name: 'network'
  params: {
    location: location
    hubVnetCidr: hubVnetCidr
    boundary: boundary
    containerPlatform: containerPlatform
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    publicEdgeEnabled: !privateEstate
    // F15 — grant the Console UAMI Network Contributor on this RG so the
    // Advanced-networking pane can write NSG rules + create private endpoints.
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    firewallEnabled: firewallEnabled
    // Reconcile passes (skipRoleGrants=true) are exactly the redeploys where a
    // firewall-policy re-PUT trips FirewallPolicyUpdateFailed ("faulted referenced
    // firewalls"). Reuse that signal so the network module references the EXISTING
    // policy instead of re-PUTing it — no extra top-level param needed.
    firewallPolicyReconcile: skipRoleGrants
    // #3754 — IMMUTABLE, so it is DISCOVERED by the lane and passed through here
    // rather than decided by a literal that can only ever be right on one estate.
    // See the block on the resource in network.bicep for the two deploys this
    // literal has already broken, one per direction.
    dnsResolverInboundStaticIp: dnsResolverInboundStaticIp
  }
}

// =====================================================================
// Azure Analysis Services — optional semantic-model XMLA backend.
// Deployed only when the operator opts into the AAS backend AND has not
// supplied a pre-existing server URL. Guarded on the boundary because AAS
// is Commercial / GCC only (not available in GCC-High / IL5). In Gov the
// Console falls back to LOOM_POWERBI_XMLA_ENDPOINT or an honest gate.
// =====================================================================
var deployAas = loomSemanticBackend == 'analysis-services' && empty(loomAasServerUrl) && !contains(['GCC-High', 'IL5'], boundary)

module analysisServices 'analysis-services.bicep' = if (deployAas) {
  name: 'analysis-services'
  params: {
    location: location
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    aasAdminUpn: ''
    skuName: loomAasSku
    skipRoleGrants: skipRoleGrants
    tags: complianceTags
  }
}

// =====================================================================
// 3. Managed identities
// =====================================================================

module identity 'identity.bicep' = {
  name: 'identity'
  params: {
    location: location
    complianceTags: complianceTags
  }
}

// =====================================================================
// 4. Key Vault Premium (+ HSM if IL5)
// =====================================================================

module keyvault 'keyvault.bicep' = {
  name: 'keyvault'
  params: {
    location: location
    hsmIsolated: keyVaultHsmIsolated
    nameSalt: string(loomBackends.?keyVaultNameSalt ?? '')
    // Sovereign diagnostic-category support: Gov drops the unsupported 'audit'
    // categoryGroup on the KV diagnosticSettings ('allLogs' superset only).
    boundary: boundary
    adminEntraGroupId: adminEntraGroupId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Key Vault Secrets User (read-only) for the identity that Container Apps uses to
    // resolve secretRefs. No container that runs third-party or user code can use it.
    secretReaderPrincipalId: identity.outputs.uamiSecretReaderPrincipalId
    consolePrincipalNeedsCmkRole: consolePrincipalNeedsCmkBind
    skipRoleGrants: skipRoleGrants
    // B9 — keep purge protection ON for all government boundaries (Gov/prod
    // compliance posture); OFF for Commercial so a teardown can `az keyvault
    // purge` and a redeploy reclaims the same vault name in the same RG. Derived
    // from the existing boundary param (no new param — main.bicep is at the 256
    // ceiling).
    enablePurgeProtection: boundary != 'Commercial'
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneVaultId: network.outputs.privateDnsZoneIds.keyvault
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    // Built-in MCP shared API key — mirrored into KV so the Console (private-
    // endpoint reachable) can load it for one-click registration. Default-on.
    builtinMcpApiKeySecretName: loomBuiltinMcpActive ? loomBuiltinMcpApiKeySecretName : ''
    builtinMcpApiKey: loomBuiltinMcpActive ? loomBuiltinMcpApiKey : ''
    // loom-risingwave's MANDATORY root credential. Written only when the
    // streaming tier is actually deployed, so an opted-out estate gains no
    // secret and no role assignment. The engine's UAMI is the ONLY workload
    // identity granted read on it — the code-execution apps that share its
    // Container Apps environment hold nothing.
    risingwavePrincipalId: risingwaveActive ? risingwaveUami!.properties.principalId : ''
    risingwaveRootPasswordSecretName: risingwaveActive ? risingwaveRootPasswordSecretName : ''
    risingwaveRootPassword: risingwaveActive ? risingwaveRootPassword : ''
    // loom-redis-oss's MANDATORY `requirepass` credential (#2642), on exactly the
    // same terms: written only when the sovereign OSS cache is actually deployed,
    // and its UAMI is the only workload identity granted read on it.
    redisOssPrincipalId: redisOssActive ? redisOssUami!.properties.principalId : ''
    redisOssPasswordSecretName: redisOssActive ? redisOssPasswordSecretName : ''
    redisOssPassword: redisOssActive ? redisOssPassword : ''
  }
}

// =====================================================================
// 4b. Entra app registration (MSAL) — provisioned by default (opt-out).
// Day-one deploy-readiness (GH #1383): a fresh deploy gets a REAL app
// registration + client secret + stable SESSION_SECRET in Key Vault, with the
// redirect URIs reconciled to the console host — so interactive login works on
// first sign-in instead of returning a 500 (no credential) or AADSTS redirect
// mismatch. The app registration is a Graph object, so it runs as a
// deploymentScript when a Graph-app-admin script identity is supplied; the
// default push-button path provisions it via the post-deploy bootstrap workflow
// (scripts/csa-loom/bootstrap-msal-app-reg.sh — the SAME logic). The effective
// client id below feeds the Console env + secretRefs.
// =====================================================================
module entraAppReg 'entra-app-registration.bicep' = if (loomMsalAppRegEnabled && !empty(loomMsalAppRegScriptIdentityId)) {
  name: 'entra-app-registration'
  params: {
    location: location
    appDisplayName: 'CSA Loom Console (${resourceGroup().name})'
    // Pass the param hosts UNIONed with the live Front Door endpoint host so the
    // app registration registers https://<front-door>/auth/callback up front.
    // INCIDENT 2026-06-17: real users reach the console through Azure Front Door,
    // so the browser sends the FD host as redirect_uri. Registering only the ACA
    // ingress host caused AADSTS50011 redirect-URI mismatch → login dead. The
    // script merges (never overwrites) redirect URIs, so passing the FD host here
    // is additive and safe. (fdOn ⇒ frontDoor module deployed ⇒ host available.)
    consoleHosts: effectiveMsalConsoleHosts
    existingClientId: loomMsalClientId
    scriptIdentityId: loomMsalAppRegScriptIdentityId
    scriptSubnetId: loomMsalAppRegScriptSubnetId
    keyVaultName: keyvault.outputs.keyVaultName
    complianceTags: complianceTags
  }
}

// Entra app-registration config (read from the single object param — see
// loomMsalAppReg). Defaults keep the FLAG ON and the in-bicep script OFF (empty
// identity → the post-deploy bootstrap is the provisioner).
var loomMsalAppRegEnabled = bool(loomMsalAppReg.?enabled ?? true)
var loomMsalAppRegScriptIdentityId = string(loomMsalAppReg.?scriptIdentityId ?? '')
var loomMsalAppRegScriptSubnetId = string(loomMsalAppReg.?scriptSubnetId ?? '')
var loomMsalAppRegConsoleHosts = string(loomMsalAppReg.?consoleHosts ?? '')
// Union the configured console hosts with the live Front Door endpoint host so
// the in-bicep app-registration script registers the Front Door /auth/callback
// (the real user-facing host) — not just the ACA ingress FQDN. See INCIDENT
// 2026-06-17 note on the entraAppReg module call above.
var effectiveMsalConsoleHosts = fdOn ? (empty(loomMsalAppRegConsoleHosts) ? frontDoor.outputs.frontDoorEndpointHostName : '${loomMsalAppRegConsoleHosts},${frontDoor.outputs.frontDoorEndpointHostName}') : loomMsalAppRegConsoleHosts

// Effective MSAL client id: an explicit loomMsalClientId (BYO existing app)
// wins; otherwise the app-registration the entra-app-registration script
// provisioned. Empty here (default push-button) means the post-deploy bootstrap
// sets LOOM_MSAL_CLIENT_ID on the Console after the app registration is created.
var msalAppRegProvisioned = loomMsalAppRegEnabled && !empty(loomMsalAppRegScriptIdentityId)
var effectiveMsalClientId = !empty(loomMsalClientId) ? loomMsalClientId : (msalAppRegProvisioned ? entraAppReg!.outputs.appId : '')
// The client secret + SESSION_SECRET are KV-backed (read via keyVaultUrl
// secretRef) when the script provisioned them into Key Vault; otherwise inline
// (explicit param value / stable per-RG GUID) so day-one bicep-only deploys
// still mint sessions.
//
// INCIDENT (recurring, GH #1470): the loom-msal-client-secret Container App
// secret was baked as a LITERAL (keyVaultUrl null) on every estate where the
// MSAL secret was NOT provisioned by the in-bicep script
// (msalAppRegProvisioned=false → the post-deploy bootstrap writes it to KV
// instead). The bootstrap step ROTATES the Entra client secret + writes the new
// value to KV on every run, but a literal Container App secret keeps emitting
// the OLD value → AADSTS7000215 invalid_client → interactive login loops after
// each bootstrap run. The durable fix: make the secret a Key Vault REFERENCE
// (unversioned secret URI → Container Apps resolves the LATEST version on each
// new revision) whenever the deployment is wiring an MSAL client id AND the
// caller did not pin an explicit literal secret. Both provisioning paths (the
// in-bicep entra-app-registration script AND the post-deploy bootstrap) write
// the secret to KV under the same name (loom-msal-client-secret), so the KV
// reference is valid in either case; a rotation then propagates on the next
// revision roll. Only a BYO explicit literal secret (loomMsalClientSecret set)
// stays inline. The condition below KV-backs whenever no explicit literal was
// pinned AND the app-reg flow is the source of the secret (in-bicep script
// provisioned it, OR the flag is on so the bootstrap writes/rotates it in KV);
// when neither holds the prior inline behaviour is preserved.
//
// SAME BUG CLASS for SESSION_SECRET (GH #1534): the sessionSecretKvBacked
// condition below originally read `msalAppRegProvisioned && empty(...)`, which
// omits the `|| loomMsalAppRegEnabled` half of the MSAL predicate. On the
// DEFAULT push-button estate there is no in-bicep deploymentScript identity
// (msalAppRegProvisioned=false), so the condition was ALWAYS false and the
// secret fell back to the predictable literal guid(seed,'loom-session-secret-v1').
// But bootstrap-msal-app-reg.sh writes a REAL random session-secret to KV and
// points the Container App at a keyvaultref (session-secret) — so any later
// bicep redeploy silently reverted the app to the stale predictable literal,
// re-keying every live session. The fix mirrors msalSecretKvBacked exactly: the
// bootstrap writes `session-secret` to the same KV, so the unversioned KV
// reference is valid whenever the app-reg flow owns the secret.
var msalSecretKvBacked = empty(loomMsalClientSecret) && (msalAppRegProvisioned || loomMsalAppRegEnabled)
var sessionSecretKvBacked = (msalAppRegProvisioned || loomMsalAppRegEnabled) && empty(loomSessionSecret)

// Console's own `loom` Cosmos — HUB-scoped. Only deployed in tenant/dlz-attach
// topologies (deployConsoleCosmos), where no local DLZ exists to host the
// database the Console BFF reads/writes. Without this the Console renders but
// every item/config CRUD fails against a non-existent account (found on the
// centralus tenant clean-rebuild). Named loomCosmosAccount so the Console env
// (LOOM_COSMOS_ACCOUNT/ENDPOINT) binds to it with no change. Same posture as the
// DLZ cosmos.bicep: PE + disableLocalAuth + UAMI control/data-plane grants.
module consoleCosmos 'loom-console-cosmos.bicep' = if (deployConsoleCosmos && !empty(loomCosmosAccount)) {
  name: 'loom-console-cosmos'
  // HUB PE-writer serialization (see keyvault → consoleCosmos → registry →
  // aiSearch → aiFoundry → agentFoundry → catalog chain). Every one of these
  // modules PUTs a private endpoint into the SHARED hub snet-private-endpoints;
  // a PE create mutates the subnet (→ hub VNet 'Updating'), so running them in
  // parallel makes a sibling bail with "Virtual network in NRP is not in the
  // succeeded provisioning state" (the repeated Gov usgovvirginia symptom).
  // Cumulative dependsOn on all prior writers gives a total order that survives
  // any of them being conditionally off (a dependsOn on a not-deployed module is
  // a no-op, so no gap re-opens the race). Ordering-only — same resources.
  dependsOn: [ keyvault ]
  params: {
    location: location
    accountName: loomCosmosAccount
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneCosmosId: network.outputs.privateDnsZoneIds.cosmos
    workspaceId: monitoring.outputs.lawId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
    cosmosBackupTier: cosmosBackupTier
    // CMK1 — Cosmos CMK-at-rest opt-in (drConfig bag; default OFF).
    requireCmk: cosmosRequireCmk
    cmkKeyUri: cosmosCmkKeyUri
    cmkIdentityId: cosmosCmkIdentityId
    // GOV BRAIN-SCAN DATA-PLANE GRANT (Refs #3430, Refs #4014, Refs #4051).
    // The Gov `loom-brain-scan` job runs on `ubuntu-latest`, which has no
    // managed identity, so it authenticates as THIS deploy principal — and with
    // disableLocalAuth=true on that account, AAD-RBAC is its only data-plane
    // path. The module grants it metadata-read at the account and Data
    // Contributor on the Brain CONTAINERS only; see its header for why not
    // account or database scope.
    //
    // Reuses `deployerIsInteractiveUser` (declared with the tenant-admin
    // fallback above, which is the same discriminator read the OTHER way).
    // There, an SP oid must NOT be bound as tenant admin because it matches no
    // signed-in user. HERE the SP is precisely the principal that needs the
    // grant, and a human deployer is precisely the one that must NOT silently
    // acquire a standing data-plane role. So the polarity is inverted on
    // purpose: pass the oid only when ARM disclosed no userPrincipalName.
    //
    // Empty on Commercial too — the module additionally gates on
    // environment() being AzureUSGovernment, so Commercial (whose scan runs on
    // the in-VNet ACA runner as the console UAMI) gains no second writer.
    deployerServicePrincipalId: deployerIsInteractiveUser ? '' : deployer().objectId
  }
}

// =====================================================================
// 5. Container registry
// =====================================================================

module registry 'registry.bicep' = {
  name: 'registry'
  // HUB PE-writer serialization chain (see consoleCosmos header).
  dependsOn: [ keyvault, consoleCosmos ]
  params: {
    location: location
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneAcrId: network.outputs.privateDnsZoneIds.acr
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

// =====================================================================
// 6. Container platform (Container Apps Env OR AKS)
// =====================================================================

module containerPlatformModule 'container-platform.bicep' = {
  name: 'container-platform'
  params: {
    location: location
    containerPlatform: containerPlatform
    containerSubnetId: network.outputs.containerPlatformSubnetId
    lawId: monitoring.outputs.lawId
    lawCustomerId: monitoring.outputs.lawCustomerId
    lawSharedKey: monitoring.outputs.lawSharedKey
    complianceTags: complianceTags
    // Scale & manage drawer → AKS node-pool scaling needs the Console UAMI to
    // hold "Azure Kubernetes Service Cluster Admin" on the cluster (AKS path).
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    // In-VNet DNS for the internal CAE (hosted Loom apps) — the zone is
    // created by network.bicep; the records must point at the CAE static IP.
    acaPrivatelinkZoneName: 'privatelink.${location}.azurecontainerapps.${(boundary == 'GCC-High' || boundary == 'IL5') ? 'us' : 'io'}'
    acaStorageIdentityMounts: acaStorageIdentityMounts
    defaultDomainVnetId: (boundary == 'GCC-High' || boundary == 'IL5') ? network.outputs.hubVnetId : ''
  }
}

// ---------------------------------------------------------------------------
// Built-in MCP tool server (azure-functions/mcp-server) — DEFAULT-ON
// ---------------------------------------------------------------------------
// The in-repo Python Azure Function exposing vetted, read-only Loom operations
// (catalog search + ARM inventory + ADF data-movement) as MCP tools. Provisioned
// by default so every Loom deployment ships a registrable built-in MCP endpoint.
// no-fabric-dependency: the tools call AI Search + ARM + ADF — all Azure-native.
//
// Default-on, expressed as a `var` (NOT a param) because admin-plane/main.bicep
// is at the hard ARM 256-parameter cap (see loomConsoleTelemetryEnabled above).
// Gated on deployAppsEnabled — the Python code is published separately (zip /
// `func azure functionapp publish`), the same precondition as the loom-* images.
var loomBuiltinMcpEnabled = !privateEstate
var loomBuiltinMcpActive = loomBuiltinMcpEnabled && deployAppsEnabled
// KV secret name the Console loads the shared key from (via the MCP UAMI, which
// already holds Key Vault Secrets User). MUST be 'loom-mcp-api-key' — the
// built-in registration in mcp-servers-panel.tsx hardcodes that authValue.
// Deterministic key value — stable across redeploys (no churn), matching the
// loomInternalToken pattern.
var loomBuiltinMcpApiKeySecretName = 'loom-mcp-api-key'
var loomBuiltinMcpApiKey = guid(loomGeneratedSecretSeed, 'loom-builtin-mcp-api-key-v1')
// AI Search service name for the catalog tool (BYO or freshly provisioned).
var effBuiltinMcpAiSearch = !empty(existingAiSearchService) ? existingAiSearchService : (aiSearchEnabled ? aiSearch!.outputs.searchName : '')

module builtinMcp 'builtin-mcp.bicep' = if (loomBuiltinMcpActive) {
  name: 'builtin-mcp'
  params: {
    location: location
    apiKey: loomBuiltinMcpApiKey
    loomSubscriptionId: subscription().subscriptionId
    loomResourceGroups: [ resourceGroup().name ]
    aiSearchService: effBuiltinMcpAiSearch
    adfName: effAdfName
    dlzResourceGroup: loomDlzRg
    armEndpoint: environment().resourceManager
    complianceTags: complianceTags
  }
}

// Function /api/mcp endpoint wired onto the Console as LOOM_BUILTIN_MCP_URL.
var builtinMcpUrl = loomBuiltinMcpActive ? builtinMcp!.outputs.mcpEndpoint : ''


// ---------------------------------------------------------------------------
// MCP persistence — Azure Files share + managedEnvironments/storages mount
// ---------------------------------------------------------------------------
//
// #5764: the mount authenticates with the CONTAINER APPS ENVIRONMENT's
// system-assigned identity (managed-identity SMB mounts, preview; Learn "Use
// storage mounts in Azure Container Apps", ARM tab). The key-based mount this
// replaces never worked on the estate: the tenant's MCAPS policy
// StorageAccount_DisableLocalAuth_Modify forces allowSharedKeyAccess=false, and
// loom-mcp logged 77,389 "mount error(13): Permission denied" in 90 days. Three
// pieces, all below: SMB OAuth on the account, Storage File Data SMB MI Admin
// for the env identity on the account, and a storages definition that names
// `identity: 'system'` with NO accountKey.
// Container Apps only — on AKS boundaries the MCP workload uses an Azure Files
// PVC (gitopsManifest path). Azure-native; no Microsoft Fabric dependency.
// Not gated on deployAppsEnabled: the account and environment storage each have two variants that share one resource id, and
// ARM rejects the template ("is not defined in the template") when both are off, which is the apps-off first phase.
var mcpFilesActive = mcpPersistenceEnabled && containerPlatform == 'containerApps'
var mcpStorageAccountName = take('samcp${uniqueString(resourceGroup().id)}', 24)
var mcpShareName = 'mcp-data'
var mcpStorageRegistrationName = 'mcp-data'
var mcpMountPath = '/data'
// Managed-environment name — MUST match the deterministic name in
// container-platform.bicep (cae-csa-loom-${location}). Resolvable at the start
// of deployment (the storages child name cannot reference a module output).
var mcpCaeName = 'cae-csa-loom-${location}'

// Storage File Data SMB MI Admin (built-in; Learn "Azure built-in roles for
// Storage"). The role Container Apps requires on the account for an SMB
// managed-identity mount.
var storageFileDataSmbMiAdminRoleId = 'a235d3ee-5935-4cfb-8cc5-a3303ad5995e'

// #5764 BOUNDARY GATE. Identity mounts need managedEnvironments/storages
// 2026-03-02-preview and SMB OAuth, measured available in Commercial and
// usgovvirginia (GCC-High) ARM.
// Where acaStorageIdentityMounts is false the KEY-AUTH twins below deploy
// instead, byte-for-byte origin/main's resources and API versions, so those
// boundaries are unchanged. Gov follow-up: #5792.
resource mcpStorageKeyAuth 'Microsoft.Storage/storageAccounts@2024-01-01' = if (mcpFilesActive && !acaStorageIdentityMounts) {
  name: mcpStorageAccountName
  location: location
  tags: complianceTags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    // REQUIRED by Container Apps Azure Files mounts (identity mounts unsupported).
    allowSharedKeyAccess: true
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    largeFileSharesState: 'Enabled'
    // #2958 — the `file` PRIVATE ENDPOINT below is now the durable path in.
    //
    // Loom's bicep deliberately does NOT set publicNetworkAccess here. The
    // platform Azure Policy assignment `StorageAccount_PublicNetwork_Modify`
    // (effect: modify) does — the same behaviour copilot-evaluator-job.bicep:
    // 19-21 already documents. Verified live 2026-08-04: this account reports
    // NonCompliant against exactly that assignment while both sibling accounts
    // in the RG are already Disabled, i.e. the seal is PENDING and lands on the
    // next ARM write. Until #2958 the account had no private endpoint, so that
    // write would have left the loom-mcp SMB mount with no network path in.
    //
    // We keep declaring defaultAction 'Allow' + AzureServices bypass rather
    // than pre-emptively sealing it ourselves: that is the strictly safer
    // ordering. If policy seals the account, the PE carries the mount; if it
    // does not, nothing changes and the PE is belt-and-braces. Writing
    // publicNetworkAccess:'Disabled' from here would make Loom the actor for a
    // cut-over we cannot rehearse without a deploy.
    // The mount goes over the private endpoint below, so a private estate closes the public one.
    publicNetworkAccess: privateEstate ? 'Disabled' : 'Enabled'
    networkAcls: {
      defaultAction: privateEstate ? 'Deny' : 'Allow'
      bypass: 'AzureServices'
    }
  }
}

resource mcpStorage 'Microsoft.Storage/storageAccounts@2025-01-01' = if (mcpFilesActive && acaStorageIdentityMounts) {
  name: mcpStorageAccountName
  location: location
  tags: complianceTags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    // #5764: false, matching what the MCAPS DisableLocalAuth policy enforces
    // anyway. Nothing reads this account's key: the mount uses the env identity.
    allowSharedKeyAccess: false
    // Managed Identity for SMB (`SMBOAuth`): the storage-side switch the
    // identity mount needs (Learn "Access SMB Azure file shares by using managed
    // identities"; ARM property per Microsoft.Storage storageAccounts 2025-01-01).
    // directoryServiceOptions is a required sibling; 'None' leaves end-user
    // AD / Entra Kerberos share auth off.
    azureFilesIdentityBasedAuthentication: {
      directoryServiceOptions: 'None'
      smbOAuthSettings: {
        isSmbOAuthEnabled: true
      }
    }
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    largeFileSharesState: 'Enabled'
    // #2958 — the `file` PRIVATE ENDPOINT below is now the durable path in.
    //
    // Loom's bicep deliberately does NOT set publicNetworkAccess here. The
    // platform Azure Policy assignment `StorageAccount_PublicNetwork_Modify`
    // (effect: modify) does — the same behaviour copilot-evaluator-job.bicep:
    // 19-21 already documents. Verified live 2026-08-04: this account reports
    // NonCompliant against exactly that assignment while both sibling accounts
    // in the RG are already Disabled, i.e. the seal is PENDING and lands on the
    // next ARM write. Until #2958 the account had no private endpoint, so that
    // write would have left the loom-mcp SMB mount with no network path in.
    //
    // We keep declaring defaultAction 'Allow' + AzureServices bypass rather
    // than pre-emptively sealing it ourselves: that is the strictly safer
    // ordering. If policy seals the account, the PE carries the mount; if it
    // does not, nothing changes and the PE is belt-and-braces. Writing
    // publicNetworkAccess:'Disabled' from here would make Loom the actor for a
    // cut-over we cannot rehearse without a deploy.
    // The mount goes over the private endpoint below, so a private estate closes the public one.
    publicNetworkAccess: privateEstate ? 'Disabled' : 'Enabled'
    networkAcls: {
      defaultAction: privateEstate ? 'Deny' : 'Allow'
      bypass: 'AzureServices'
    }
  }
}

// One file service and one share for whichever account variant above is active. Declared once: two nested copies share
// one resource id, and with both conditions false (the first, apps-off phase of a new deployment) ARM rejects the
// template with "fileServices/default is not defined in the template".
resource mcpFileServices 'Microsoft.Storage/storageAccounts/fileServices@2024-01-01' = if (mcpFilesActive) {
  name: '${mcpStorageAccountName}/default'
  dependsOn: [ mcpStorage, mcpStorageKeyAuth ]
}

resource mcpShare 'Microsoft.Storage/storageAccounts/fileServices/shares@2024-01-01' = if (mcpFilesActive) {
  parent: mcpFileServices
  name: mcpShareName
  properties: { shareQuota: 100 }
}

// #2958 — `file` private endpoint for the MCP persistence account.
//
// Same shape as every other private endpoint in this repo (see
// admin-plane/uat-results-storage.bicep's peBlob/peBlobDnsGroup, which this is
// modelled on): a privateEndpoints resource naming the storage account as the
// privateLinkServiceId with the sub-resource in groupIds, plus a
// privateDnsZoneGroups child that registers the A record on the shared,
// hub-VNet-linked zone from network.bicep. NOTHING new is invented here.
//
// The zone (privatelink.file.<storage suffix>, network.bicep dnsZones index 26)
// is derived from environment().suffixes.storage, so it is correct in
// Commercial and in Gov without a boundary conditional — identical to the
// blob/dfs zones at indices 2/3.
//
// The DNS zone group is what POPULATES the zone. It is not optional decoration:
// without it the zone stays empty and the PE's private IP is unreachable by
// name. Both resources are gated on the same conditions so the pair is created
// together or not at all — a PE with no zone group is the failure mode
// csa_loom_gov_purview_dns_empty_zone records.
//
// No new top-level param: the subnet and zone id come from the `network` module
// outputs already in scope (admin-plane/main.bicep is at the R0 param budget —
// scripts/ci/check-bicep-param-cap.mjs).
resource mcpStoragePe 'Microsoft.Network/privateEndpoints@2024-05-01' = if (mcpFilesActive) {
  name: 'pe-${mcpStorageAccountName}-file'
  // Either twin of the account (same name), whichever this boundary deploys.
  dependsOn: [ mcpStorage, mcpStorageKeyAuth ]
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: network.outputs.privateEndpointsSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'file-link'
        properties: {
          privateLinkServiceId: resourceId('Microsoft.Storage/storageAccounts', mcpStorageAccountName)
          groupIds: ['file']
        }
      }
    ]
  }
}

resource mcpStoragePeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (mcpFilesActive) {
  parent: mcpStoragePe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'file-zone', properties: { privateDnsZoneId: network.outputs.privateDnsZoneIds.file } }
    ]
  }
}

// #5764: the env identity's data-plane role on the account. Name derives from
// start-of-deployment values only (account name + env name + role), so it is
// stable across redeploys; principalId is a runtime module output.
resource mcpStorageCaeSmbMiAdmin 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (mcpFilesActive && acaStorageIdentityMounts && !skipRoleGrants) {
  name: guid(resourceGroup().id, mcpStorageAccountName, mcpCaeName, storageFileDataSmbMiAdminRoleId)
  scope: mcpStorage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageFileDataSmbMiAdminRoleId)
    principalId: containerPlatformModule.outputs.caePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Register the share on the managed environment. The console's
// container-apps-arm-client re-PUTs this exact resource on the "Mount
// persistence" admin action (same identity mount, same API version).
//
// #2958 — ordered AFTER the private endpoint + its DNS zone group. The
// registration itself is a control-plane PUT, but the revision that mounts the
// share resolves <account>.file.<suffix> from the VNet; creating the PE first
// means the name already resolves privately the first time anything mounts,
// instead of racing the policy seal.
//
// #5764: API 2026-03-02-preview is the first that accepts azureFile.identity.
// Only this CHILD moves to it: the environment resource stays on
// 2025-02-02-preview (container-platform.bicep), which already accepts the
// identity block, so no other app in the environment changes API version.
// Ordered after the role assignment too; Learn notes a dependsOn does not wait
// out RBAC propagation, so the first revision after a fresh grant can still
// retry its mount for a few minutes.
resource mcpEnvStorage 'Microsoft.App/managedEnvironments/storages@2026-03-02-preview' = if (mcpFilesActive && acaStorageIdentityMounts) {
  name: '${mcpCaeName}/${mcpStorageRegistrationName}'
  dependsOn: [ containerPlatformModule, mcpStoragePeDnsGroup, mcpStorageCaeSmbMiAdmin, mcpShare ]
  properties: {
    azureFile: {
      accountName: mcpStorageAccountName
      identity: 'system'
      shareName: mcpShareName
      accessMode: 'ReadWrite'
    }
  }
}

resource mcpEnvStorageKeyAuth 'Microsoft.App/managedEnvironments/storages@2024-03-01' = if (mcpFilesActive && !acaStorageIdentityMounts) {
  name: '${mcpCaeName}/${mcpStorageRegistrationName}'
  dependsOn: [ containerPlatformModule, mcpStoragePeDnsGroup, mcpShare ]
  properties: {
    azureFile: {
      accountName: mcpStorageAccountName
      accountKey: (mcpFilesActive && !acaStorageIdentityMounts) ? mcpStorageKeyAuth!.listKeys().keys[0].value : ''
      shareName: mcpShareName
      accessMode: 'ReadWrite'
    }
  }
}

// =====================================================================
// 7. AI Search
// =====================================================================

// Dedicated storage account for AI Search indexer/skillset debug-session state
// (container ms-az-cognitive-search-debugsession). Provisioned in the admin RG
// alongside the search service so the same-region system-MSI → storage
// connection is valid (per Learn, only a system-assigned MSI works for a
// same-region search→storage debug connection, via the trusted-service
// exception). Keyless: the search MSI is granted Storage Blob Data Contributor
// by ai-search.bicep, and the Console passes a `ResourceId=` connection string
// (no account key) — consistent with the search service's disableLocalAuth
// posture. Only deployed when a new AI Search service is provisioned.
var aiSearchDebugStorageName = take('sasrchdbg${uniqueString(resourceGroup().id)}', 24)

resource aiSearchDebugStorage 'Microsoft.Storage/storageAccounts@2024-01-01' = if (aiSearchEnabled && empty(existingAiSearchService)) {
  name: aiSearchDebugStorageName
  location: location
  tags: complianceTags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    // Keyless: the search MSI authenticates via Storage Blob Data Contributor;
    // no shared-key path is used for the debug-session connection.
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    // Trusted-service exception lets the AI Search system MSI reach the account
    // while keeping it closed to the public internet (same-region debug path).
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'AzureServices'
      ipRules: []
      virtualNetworkRules: []
    }
  }
}

module aiSearch 'ai-search.bicep' = if (aiSearchEnabled && empty(existingAiSearchService)) {
  name: 'ai-search'
  // HUB PE-writer serialization chain (see consoleCosmos header).
  dependsOn: [ keyvault, consoleCosmos, registry ]
  params: {
    location: empty(aiSearchLocation) ? location : aiSearchLocation
    // The endpoint lives in the hub VNet, so it stays in the hub region; so does the (VNet-injected) script host.
    privateEndpointLocation: location
    scriptLocation: location
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneSearchId: network.outputs.privateDnsZoneIds.search
    workspaceId: monitoring.outputs.lawId
    adminEntraGroupId: adminEntraGroupId
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
    // The governance-catalog index self-heals from the BFF (PE-locked service);
    // pass the Console UAMI so an operator can flip deployGovernanceIndex=true
    // when running on a VNet-injected script host.
    deployGovernanceIndex: false
    scriptIdentityId: identity.outputs.uamiConsoleId
    scriptIdentityClientId: identity.outputs.uamiConsoleClientId
    // Search Index Data Contributor → Console UAMI so the BFF can run the
    // vector-store data-plane ops (index PUT / docs index / docs search).
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Grant the search system-MSI Storage Blob Data Contributor on the
    // debug-session storage account so indexer/skillset debug sessions can
    // persist their enrichment trace without an account key (keyless,
    // posture-correct). The Console passes the matching `ResourceId=`
    // connection string via LOOM_AI_SEARCH_DEBUG_STORAGE_CONN below.
    debugSessionStorageId: (aiSearchEnabled && empty(existingAiSearchService)) ? aiSearchDebugStorage.id : ''
  }
}

// =====================================================================
// 8. AI Foundry Hub (or Azure ML classic in boundaries without Foundry)
// =====================================================================

// Storage account for the AI Foundry Hub workspace (required dependency).
// Plain LRS Standard_v2, geo-redundancy off (matches DLZ policy), public
// network disabled, only the Foundry MI gets access via system role assignment.
resource foundryHubStorage 'Microsoft.Storage/storageAccounts@2024-01-01' = if (aiFoundryEnabled && empty(existingFoundryAccountName)) {
  name: take('safoundryhub${uniqueString(resourceGroup().id)}', 24)
  location: location
  tags: complianceTags
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    minimumTlsVersion: 'TLS1_2'
    publicNetworkAccess: 'Disabled'
    supportsHttpsTrafficOnly: true
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'AzureServices'
    }
  }
}

module aiFoundry 'ai-foundry.bicep' = if (aiFoundryEnabled && empty(existingFoundryAccountName)) {
  name: 'ai-foundry'
  // HUB PE-writer serialization chain (see consoleCosmos header). aiFoundry
  // already references keyvault/registry/aiSearch outputs; the explicit list
  // keeps the total order intact when any prior writer is conditionally off.
  dependsOn: [ keyvault, consoleCosmos, registry, aiSearch ]
  params: {
    location: location
    nameSalt: string(loomBackends.?keyVaultNameSalt ?? '')
    boundary: boundary
    foundryPortalEnabled: foundryPortalEnabled
    hubStorageAccountId: foundryHubStorage!.id
    hubKeyVaultId: keyvault.outputs.keyVaultId
    hubContainerRegistryId: registry.outputs.acrId
    hubAppInsightsId: monitoring.outputs.appInsightsId
    workspaceId: monitoring.outputs.lawId
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneAmlId: network.outputs.privateDnsZoneIds.azureml
    privateDnsZoneAmlApiId: network.outputs.privateDnsZoneIds.azuremlapi
    privateDnsZoneNotebooksId: network.outputs.privateDnsZoneIds.notebooks
    adminEntraGroupId: adminEntraGroupId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Grant the AI Search system MSI Cognitive Services OpenAI User on the AOAI
    // account so an integrated-vectorization vectorizer / AzureOpenAIEmbedding
    // skill can embed server-side as the search identity (AIF-2). Empty when AI
    // Search is disabled / BYO.
    searchServicePrincipalId: (aiSearchEnabled && empty(existingAiSearchService)) ? aiSearch!.outputs.searchPrincipalId : ''
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// =====================================================================
// =====================================================================
// 8a. Azure AI Content Safety — copilot moderation pipeline backend
// Standalone Content Safety account (Prompt Shields + harm analyze) that
// every copilot persona routes input + output through. The Console UAMI is
// granted Cognitive Services User so the BFF calls the data plane token-only.
// LOOM_CONTENT_SAFETY_ENDPOINT (wired below) gates the pipeline; when this
// module is off the Console honest-gates with a warning MessageBar.
// =====================================================================

module contentSafety '../deploy-planner/cognitive-account.bicep' = if (contentSafetyEnabled) {
  name: 'content-safety'
  params: {
    location: location
    kind: 'ContentSafety'
    nameFragment: 'contentsafety'
    skuName: 'S0'
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Custom-blocklist management (create/delete lists + add/remove items) is a
    // data-plane WRITE op that needs Cognitive Services Contributor; the default
    // User grant is read/analyze-only. (Issue #1410 — real blocklist CRUD.)
    grantContributor: true
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
    // #4432 — bind the account into the hub VNet in EVERY boundary, Commercial
    // included. `publicNetworkAccess: Enabled` is not the same as "reachable
    // from the Console": the account's public CNAME chain traverses
    // *.azure-api.net, and Loom links a private `azure-api.net` zone to this
    // VNet for the APIM private endpoint, which makes that zone authoritative
    // and answers NXDOMAIN for every name not in it. Measured on the live
    // Commercial estate: the Content Safety host did not resolve from inside
    // loom-console at all, so every Copilot turn failed to screen its prompt.
    // A private endpoint + a privatelink.cognitiveservices A record resolves
    // the name inside the VNet and bypasses the shadowed namespace entirely.
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneCognitiveServicesId: network.outputs.privateDnsZoneIds.cognitiveservices
    // The endpoint above is the only way in on a private estate.
    privateEndpointsEnabled: privateEstate
  }
}

// =====================================================================
// 8a-bis. Azure Analysis Services composite-model host
// A COMPOSITE tabular model (Import / DirectQuery / Dual per-table storage
// modes) is hosted on the SAME single AAS server the `aasServer` module
// (aas-server.bicep) owns — the former standalone composite `aas` module was
// consolidated into that single owner for a deterministic redeploy (both
// declared the identical `aasloom${uniqueString}` server with DIFFERENT SKUs
// → non-deterministic last-writer-wins on redeploy, rel-T31/B7). The optional
// dedicated RLS/OLS SPN admin (aasSpnClientId) is now passed to aasServer.
// The composite-model apply path (TMSL over XMLA) uses the Console UAMI's
// server-admin membership, which aasServer grants. See aas-server.bicep.
// =====================================================================


// Dedicated AIServices account + loom-agents project + chat/embedding
// model deployments. Backs LOOM_FOUNDRY_PROJECT_ENDPOINT + LOOM_AOAI_* for
// the Agent Service. Mirrors the live Commercial deployment one-for-one.
// =====================================================================

module agentFoundry '../ai/foundry-project.bicep' = if (agentFoundryCreate) {
  name: 'agent-foundry'
  // HUB PE-writer serialization chain (see consoleCosmos header). On non-
  // Commercial boundaries this module PUTs a PE into the hub PE subnet (the Gov
  // path where the race bites); on Commercial it passes no subnet, so the
  // dependsOn is a harmless ordering hint.
  dependsOn: [ keyvault, consoleCosmos, registry, aiSearch, aiFoundry ]
  params: {
    location: location
    // Sovereign / private-only boundaries keep the account off the public net.
    publicNetworkAccess: boundary == 'Commercial'
    // Entra tokens only: account keys do not work, so a stolen key is useless.
    disableLocalAuth: boundary != 'Commercial'
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // MAF tier (GCC-High / IL5) UAMI gets Cognitive Services OpenAI User here so
    // the loom-copilot-maf Container App can call Gov AOAI direct. Empty in
    // non-Gov boundaries → grant skipped.
    mafPrincipalId: (copilotMafEnabled && (boundary == 'GCC-High' || boundary == 'IL5')) ? identity.outputs.uamiMafPrincipalId : ''
    // AIF-2 — grant the AI Search service's system-MI Cognitive Services OpenAI
    // User on this AOAI account so its server-side integrated vectorizer can
    // embed with this account's text-embedding deployment (keyless). Only when
    // Loom provisions the Search service (BYO Search grants this manually).
    searchPrincipalId: (aiSearchEnabled && empty(existingAiSearchService)) ? aiSearch!.outputs.searchPrincipalId : ''
    skipRoleGrants: skipRoleGrants
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    // Private endpoint (Gap C) — only when the account is private-only
    // (non-Commercial). Bind the hub PE subnet + the privatelink.openai /
    // privatelink.cognitiveservices zones so AAD + key auth resolve inside the
    // VNet. Commercial keeps public access on and passes no subnet (day-one
    // works without VNet plumbing).
    privateEndpointSubnetId: boundary == 'Commercial' ? '' : network.outputs.privateEndpointsSubnetId
    privateDnsZoneOpenAiId: boundary == 'Commercial' ? '' : network.outputs.privateDnsZoneIds.openai
    privateDnsZoneCognitiveServicesId: boundary == 'Commercial' ? '' : network.outputs.privateDnsZoneIds.cognitiveservices
    // Optional dedicated ghost-text deployment. Empty => no extra deployment;
    // the Console route falls back to the chat deployment for inline completion.
    completionDeploymentName: loomAoaiCompletionDeployment
    // Model + SKU are boundary-aware. Sovereign Gov (GCC-High / IL5) runs on the
    // Azure Government cloud, which offers NO GlobalStandard deployments — regional
    // 'Standard' only ("Global standard deployments won't be available in
    // government clouds", Microsoft Learn: "Azure OpenAI and features in Azure
    // Government"). Gov also cannot deploy the Commercial defaults: gpt-4o
    // 2024-11-20 is in a DEPRECATING state and rejected for new deployments, and
    // gpt-4o-mini is not offered in usgovvirginia. In usgovvirginia + usgovarizona
    // 'Standard' the current Gov-available slots are gpt-4.1 2025-04-14 (chat),
    // gpt-4.1-mini 2025-04-14 (fast completion + mini tier) and, for embed,
    // text-embedding-ada-002 v2 (universally Gov-available). So Gov flips
    // chat/completion/embed model name + version + SKU; the mini/strong tier
    // model names (gpt-4.1-mini / gpt-4.1) are Gov-GA so only their SKU flips.
    // Commercial / GCC keep gpt-4o 2024-11-20 / gpt-4o-mini / GlobalStandard for
    // chat/completion and deploy text-embedding-3-large for embed. Cited in
    // docs/fiab/gov-parity-audit.md round-6 live-deltas.
    chatModelName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'gpt-4.1' : 'gpt-4o'
    chatModelVersion: (boundary == 'GCC-High' || boundary == 'IL5') ? '2025-04-14' : '2024-11-20'
    chatModelSkuName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'Standard' : 'GlobalStandard'
    // Embed model (model-strategy M1): Commercial / GCC deploy text-embedding-3-large
    // v1 (3072-dim — the foundry-project default, matching the aoai-chat-client
    // aoaiEmbed() default so the deployed model matches the code default). Azure
    // Government (GCC-High / IL5) keeps text-embedding-ada-002 v2, which is
    // universally available across BOTH Gov regions (text-embedding-3-large is
    // only in usgovarizona Standard, NOT usgovvirginia — Microsoft Learn
    // "Azure OpenAI and features in Azure Government"), so the Gov override avoids
    // a region-dependent 404. SKU flips GlobalStandard -> Standard in Gov.
    embedModelName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'text-embedding-ada-002' : 'text-embedding-3-large'
    embedModelVersion: (boundary == 'GCC-High' || boundary == 'IL5') ? '2' : '1'
    embedModelSkuName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'Standard' : 'GlobalStandard'
    // Model-strategy mini/strong tiers (M2): the default model names the
    // foundry-project module pins (gpt-4.1-mini / gpt-4.1) are GA in Commercial
    // AND Azure Government Standard (usgovarizona + usgovvirginia), so only the
    // SKU flips GlobalStandard -> Standard in Gov. Operators raise the model
    // name/version via foundry-project params where gpt-5.x is regionally available.
    miniModelSkuName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'Standard' : 'GlobalStandard'
    strongModelSkuName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'Standard' : 'GlobalStandard'
    // Completion slot only deploys when completionDeploymentName is non-empty
    // (empty in GCC-High / IL5 by default → no-op there); values kept Gov-correct
    // in case a boundary opts into a dedicated ghost-text slot.
    completionModelName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'gpt-4.1-mini' : 'gpt-4o-mini'
    completionModelVersion: (boundary == 'GCC-High' || boundary == 'IL5') ? '2025-04-14' : '2024-07-18'
    completionModelSkuName: (boundary == 'GCC-High' || boundary == 'IL5') ? 'Standard' : 'GlobalStandard'
  }
}

// AI-enrichment cognitive endpoint (SVC-1 / SVC-8) — DEFAULT-ON, zero new infra.
// The AI-enrich pipeline activities (Document Intelligence / Vision / Language /
// Translator / Content Safety) call the cognitive data planes (/documentintelligence,
// /computervision, /language, /translator, /contentsafety) on the MULTI-SERVICE
// Azure AI Services account via its single cognitiveservices.azure.com custom-domain
// endpoint. The default agentFoundry account (kind=AIServices, agentFoundryEnabled=true)
// already grants the Console UAMI "Cognitive Services User", so these activities run
// day-one with NO dedicated single-kind accounts (avoids the 256-param ceiling +
// extra cost). Falls back to the aiFoundry AIServices account, else empty (BYO
// Foundry → honest infra gate). Mirrors the LOOM_FOUNDRY_ENDPOINT derivation.
var loomAiEnrichEndpoint = agentFoundryCreate
  ? agentFoundry!.outputs.aiServicesEndpoint
  : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.aiServicesEndpoint : '')

// Shared Data API builder preview runtime (off by default — needs a SQL target).
module dabRuntime 'dab-runtime.bicep' = if (dabRuntimeActive) {
  name: 'dab-runtime'
  params: {
    location: location
    managedEnvironmentId: containerPlatformModule.outputs.caeId
    uamiResourceId: identity.outputs.uamiConsoleId
    uamiClientId: identity.outputs.uamiConsoleClientId
    sqlServerFqdn: dabSqlServerFqdn
    sqlDatabase: dabSqlDatabase
    complianceTags: complianceTags
  }
}

// User Data Functions execution host (loom-udf-runtime) — mirrors dab-runtime:
// a stock MCR image (no ACR/custom-image dependency), its own identity with no
// roles (it runs user code), internal-proxied ingress. Defaults LOOM_UDF_FUNCTION_BASE
// so the user-data-function invoke path works day-one (no BYO Functions host).
module udfRuntime 'udf-runtime.bicep' = if (udfRuntimeEnabled) {
  name: 'udf-runtime'
  params: {
    location: location
    managedEnvironmentId: containerPlatformModule.outputs.caeId
    uamiResourceId: identity.outputs.uamiFunctionsId
    udfRuntimeEnabled: true
    // #2720 — THE second half of this host's security boundary. udf-runtime
    // execs caller-supplied Python (py/code-injection #729) and deliberately
    // holds no credential, because a shared key in its environment could be read
    // back out by the very code it runs. Internal ingress alone leaves it
    // reachable from anything on the CAE VNet; this pins it to the Console's own
    // subnet. The param existed and was passed by NOBODY until now — the
    // orchestrator had only `containerSubnetId` (a resource id), never a prefix.
    consoleAllowedCidrs: empty(containerPlatformModule.outputs.infrastructureSubnetPrefix)
      ? []
      : [ containerPlatformModule.outputs.infrastructureSubnetPrefix ]
    complianceTags: complianceTags
  }
}

// Report query acceleration ("Direct Lake"-speed) runs on the Databricks SQL
// warehouse (Photon) reading the lakehouse Delta in-place — no dedicated
// accelerator resource is deployed. The console reaches it via the existing
// Databricks bindings (LOOM_DATABRICKS_HOSTNAME + LOOM_DATABRICKS_SQL_WAREHOUSE_ID
// emitted below); absent a warehouse, the report query route falls back to
// Synapse Serverless. Azure-native, no Fabric dependency.

// Warm Spark session pool (config-only — no Azure resource is deployed). The
// pool lives in the console process (lib/azure/spark-session-pool.ts) and warms
// REAL Azure-native Synapse Livy sessions; this module validates the knobs and
// emits the LOOM_SPARK_POOL_* env values wired into the console app below.
module sparkSessionPool 'spark-session-pool.bicep' = {
  name: 'spark-session-pool'
  params: {
    location: location
    sparkPoolEnabled: sparkPoolEnabled
    complianceTags: complianceTags
  }
}

// Per-user notebook Compute Instance policy (config-only — no Azure resource
// is deployed; each per-user CI is created on demand by the Console UAMI via
// /api/aml/compute-instances/mine). Validates the tenant policy knobs and
// emits the LOOM_AML_PERUSER_ENABLED / LOOM_AML_CI_* env values wired into
// the console app below.
module notebookComputePool 'notebook-compute-pool.bicep' = {
  name: 'notebook-compute-pool'
}

// =====================================================================
// 8b. Copy Job watermark control table (F14) — dbo.copy_watermark +
// dbo.usp_write_watermark in the control SQL DB, plus grants for the ADF
// factory MI + console UAMI. Opt-in; the console also self-heals the DDL.
// =====================================================================

module copyJobControl 'copy-job-control.bicep' = if (copyJobControlEnabled && !empty(loomCopyJobControlSqlServer)) {
  name: 'copy-job-control'
  params: {
    sqlServerFqdn: loomCopyJobControlSqlServer
    sqlDatabase: loomCopyJobControlSqlDb
    scriptIdentityId: identity.outputs.uamiConsoleId
    scriptIdentityClientId: identity.outputs.uamiConsoleClientId
    consoleUamiName: identity.outputs.uamiConsoleName
    adfFactoryName: loomAdfName
    azureCloud: boundary == 'GCC-High' || boundary == 'IL5' ? 'AzureUSGovernment' : 'AzureCloud'
    location: location
    complianceTags: complianceTags
  }
}


// =====================================================================
// 9. APIM (Premium V2 or classic Premium per boundary)
// =====================================================================

module apim 'apim.bicep' = if (apimEnabled && empty(existingApimName)) {
  name: 'apim'
  params: {
    location: location
    nameSalt: string(loomBackends.?keyVaultNameSalt ?? '')
    boundary: boundary
    sku: apimSku
    capacity: observabilityConfig.?apimCapacity ?? 1
    publisherEmail: 'csa-loom-ops@example.com'   // override in .bicepparam
    apimSubnetId: network.outputs.apimSubnetId
    appInsightsId: monitoring.outputs.appInsightsId
    appInsightsInstrumentationKey: monitoring.outputs.appInsightsInstrumentationKey
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    // Console UAMI → "API Management Service Contributor" at the APIM scope so
    // the Admin → API Management panes work by default (no manual RBAC grant).
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    seedSampleApi: seedSampleApi
    // API Gateway Plane W1-2 - GatewayLlmLogs per boundary (observabilityConfig bag; measured in W0-9).
    apiplaneLlmLogs: observabilityConfig.?apiplaneLlmLogs ?? false
    // Model-strategy M4 — OPT-IN AI-gateway (default OFF). Authored only when
    // opted in AND a real AOAI endpoint exists; else the console uses direct-with-MI.
    aoaiApimGatewayEnabled: aoaiApimGatewayEnabled
    aoaiBackendEndpoints: aoaiApimBackendEndpoints
    // D4a — adopt the EXISTING azure-api.net zone link name (discovered by the
    // workflow preflight; empty = link-<vnetName>, the prior greenfield name).
    dnsZoneLinkName: apimDnsZoneLinkName
  }
}

// WB1 (#4442) - the gateway policy calls AOAI as the APIM system-assigned identity,
// so that identity needs Cognitive Services OpenAI User on the Loom account the pool
// targets, or every routed call is a 401/403 the console does not fall back from.
// Same account precedence as `output aiServicesAccountName` (agentFoundry > Foundry
// hub > existing account in THIS RG); a cross-RG/BYO account yields '' and stays an
// operator gate, as do BYO pool members (#5536). Gated like the pool itself, so an
// ADOPTED APIM (existingApimName) is never touched.
var aoaiApimGrantAccountName = (aoaiApimGatewayEnabled && apimEnabled && empty(existingApimName) && !empty(aoaiApimBackendEndpoints))
  ? (agentFoundryCreate
      ? agentFoundry!.outputs.accountNameOut
      : ((aiFoundryEnabled && empty(existingFoundryAccountName))
          ? aiFoundry!.outputs.aiServicesAccountName
          : ((!empty(existingFoundryAccountName) && (empty(existingFoundryRg) || existingFoundryRg == resourceGroup().name)) ? existingFoundryAccountName : '')))
  : ''

module aoaiApimRbac 'aoai-apim-rbac.bicep' = if (aoaiApimGatewayEnabled && apimEnabled && empty(existingApimName)) {
  name: 'aoai-apim-rbac'
  params: {
    aiServicesAccountName: aoaiApimGrantAccountName
    apimPrincipalId: apim!.outputs.apimManagedIdentityPrincipalId
    skipRoleGrants: skipRoleGrants
  }
}
// =====================================================================
// 9b. Shared ADX cluster (admin-plane scope). DLZ databases attach here.
// =====================================================================

// ADX SKU boundary guard. The Commercial default (Dev(No SLA)_Standard_E2a_v4)
// is backed by the E2a_v4 VM, which is NOT offered in usgovvirginia — a LIVE
// `az deployment sub create` there (2026-07-10) failed the cluster with
// `Standard_E2a_v4 is not supported in usgovvirginia`.
//
// THIS GUARD USED TO SUBSTITUTE Dev(No SLA)_Standard_D11_v2, described here as
// the "LIVE-verified Gov Dev SKU" and a tier-preserving 1:1 swap. That is no
// longer true, and the guard was therefore steering Gov INTO the failure it
// exists to prevent. MEASURED 2026-08-27 (gov-adx-sku-probe, Actions run
// 33120409251, in-boundary): usgovvirginia offers 9 ADX SKUs and usgovarizona
// 14, ALL Standard tier, none restricted — Azure Government offers NO
// Dev(No SLA)/Basic-tier ADX SKU AT ALL. The live cluster adx-csa-loom-fmezxj
// sat Stopped at D11_v2, could not be started for want of capacity in a SKU the
// region no longer lists, and took deploy-fiab-gcch red for 17 consecutive
// scheduled runs from 2026-08-11 (#4072).
//
// So the substitution target is now Standard_E8as_v5+1TB_PS, chosen by the
// operator from the measured list. It is one of the SIX SKUs offered in BOTH
// usgovvirginia and usgovarizona, so a usgovarizona fallback needs no second
// decision.
//
// THIS IS NOT A TIER-PRESERVING SWAP, and nothing can make it one — there is no
// Dev tier in Gov to preserve. Consequences, all deliberate:
//   * tier becomes Standard and capacity 2 (adx-cluster.bicep derives both from
//     skuName). Standard is a documented 2-node minimum, so the Gov cluster
//     costs two instances where the Dev node cost one.
//   * adxEnableOptimizedAutoscale becomes LEGAL on Gov (ARM rejects it on Basic
//     tier). It still defaults to FALSE. Turning it on adopts the min=2/max=10
//     defaults, so review those first or the bill moves again.
//
// The condition is `startsWith(adxSkuName, 'Dev(No SLA)_')`, not equality with
// the Commercial default. Equality left a hole: setting adxSkuName explicitly to
// the OTHER Dev SKU on a Gov boundary passed straight through to a SKU the
// region does not offer. Since no Dev SKU exists in Gov, every one of them must
// be substituted, not just the default.
//
// An operator who sets a non-Dev adxSkuName explicitly still passes through
// unchanged. Commercial / GCC never enter this branch, so their SKU is
// byte-identical.
//
// NOTE FOR ANYONE EDITING THE NEXT TWO LINES: gov-adx-sku-probe.yml extracts the
// substituted SKU with `grep -A 1 '^var effectiveAdxSkuName'` and a sed keyed to
// a line of exactly `  ? '<value>'`. Keep that shape or the probe fails closed
// (which is the correct failure, but it stops measuring).
var effectiveAdxSkuName = (boundary == 'GCC-High' || boundary == 'IL5') && startsWith(adxSkuName, 'Dev(No SLA)_')
  ? 'Standard_E8as_v5+1TB_PS'
  : adxSkuName

module adxCluster 'adx-cluster.bicep' = if (adxEnabled && empty(existingAdxClusterName)) {
  name: 'adx-cluster'
  params: {
    location: adxLocationEff
    clusterName: adxClusterNameEff
    skuName: effectiveAdxSkuName
    enableOptimizedAutoscale: adxEnableOptimizedAutoscale
    autoscaleMinimum: adxAutoscaleMinimum
    autoscaleMaximum: adxAutoscaleMaximum
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    skipRoleGrants: skipRoleGrants
    // No private-endpoint wiring for ADX in this topology — pass false so the
    // cluster stays reachable over Entra-only public access (compliance carve-out,
    // see docs/best-practices/security-compliance.md). Set true after adding a PE to
    // harden to publicNetworkAccess=Disabled.
    privateEndpointsEnabled: false
    // Console UAMI → Monitoring Contributor on the cluster (alert rules + diagnostics).
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Activator UAMI → AllDatabasesViewer (the "alert identity" for continuous
    // Eventhouse/ADX Activator rule evaluation via LOOM_ADX_ALERT_SCOPE — see
    // lib/azure/activator-monitor.ts; cluster-level parallel of the per-database
    // 'activator-viewer' grant in landing-zone/adx-db-inner.bicep).
    activatorPrincipalId: identity.outputs.uamiActivatorPrincipalId
    // Continuous-export: grant cluster MI Storage Blob Data Contributor on the DLZ ADLS account.
    // Empty when loomStorageAccount is unset OR the account is in another
    // subscription (a sub-scoped deployment cannot grant there) → grant is
    // skipped → wizard shows the honest gate. The console still binds the name.
    adlsAccountName: loomStorageGrantable ? loomStorageAccount : ''
    adlsAccountRg: loomStorageRg
    // EH data connections: grant cluster MI Azure Event Hubs Data Receiver on the DLZ EH namespace.
    // The namespace name follows the single-sub DLZ convention set in loomEventHubNamespace.
    ehNamespaceName: loomEventHubNamespace
    ehNamespaceRg: !empty(loomEventHubRg) ? loomEventHubRg : loomDlzRg
  }
}

// =====================================================================
// Azure Analysis Services (AAS) — Azure-native semantic-model backend.
// Hosts Import-mode tabular databases for the SemanticModelEditor's Storage
// Mode + Refresh surfaces (no Fabric / Power BI dependency). Skipped when
// reusing an existing server (existingAasServerName) or aasEnabled is false.
// =====================================================================
module aasServer 'aas-server.bicep' = if (aasEnabled && empty(existingAasServerName)) {
  name: 'aas-server'
  params: {
    location: location
    skuName: aasSkuName
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    skipRoleGrants: skipRoleGrants
    // Console UAMI: client id → AAS server-admin (app:{clientId}@{tenantId});
    // principal id → Reader (ARM list/get databases + schedule tag).
    consolePrincipalClientId: identity.outputs.uamiConsoleClientId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    tenantId: tenant().tenantId
    // Optional dedicated RLS/OLS SPN admin (LOOM_AAS_CLIENT_ID authoring over
    // XMLA). Preserves the former composite `aas` the module SPN-admin option now
    // that this module is the single owner of the shared AAS server (rel-T31/B7).
    spnAdminClientId: aasSpnClientId
  }
}

// Continuous-export (Delta → ADLS Gen2) RBAC: grant the new ADX cluster's
// system-assigned MI Storage Blob Data Contributor on the export account so
// OneLake-style availability works Azure-native (no Fabric workspace). Deployed
// at the storage account's RG (DLZ lake account is commonly in a different RG).
module adxExportRbac 'adx-export-rbac.bicep' = if (adxEnabled && empty(existingAdxClusterName) && !skipRoleGrants && (!empty(loomRtiExportAdls) || loomStorageGrantable)) {
  name: 'adx-export-rbac'
  scope: resourceGroup(!empty(loomRtiExportAdlsRg) ? loomRtiExportAdlsRg : (empty(loomRtiExportAdls) ? loomStorageRg : resourceGroup().name))
  params: {
    exportAdlsAccountName: !empty(loomRtiExportAdls) ? loomRtiExportAdls : loomStorageAccount
    clusterPrincipalId: adxCluster!.outputs.clusterPrincipalId
  }
}

// F21 — Protected-label → RBAC enforcement needs no grant of its own: the constrained
// "Role Based Access Control Administrator" on the lake (landing-zone/storage-rbac-admin.bicep)
// covers the Storage Blob Data roles that enforceLabelRbac()
// assigns. An unconstrained one here let the Console give anyone Owner on the lake.

// Governance autopilot W3 (DESIGN s5.6) — Purview account MSI scan grants as
// infrastructure. Storage Blob Data Reader for the Purview MSI on the lake
// account (account scope, read-only, condition-free: survives the per-workspace
// spark-identity ABAC narrowing) plus Reader for the Console UAMI so the
// source-readiness check can name the missing role. Only when THIS template
// deploys Purview (purviewEnabled): a reused tenant Purview (GCC-High) has no
// principal here, and the post-deploy bootstrap step resolves that account and
// grants by CLI. Same `loomStorageGrantable` gate as the other lake grants, so a
// cross-subscription lake is skipped here and covered by the bootstrap step. ADX grants
// come from the bootstrap step only (a second module invocation cost ~7 KB of main.json).
module purviewScanGrantsLake 'purview-scan-grants.bicep' = if (purviewEnabled && !skipRoleGrants && loomStorageGrantable) {
  name: 'purview-scan-grants-lake'
  scope: resourceGroup(loomStorageRg)
  params: {
    purviewPrincipalId: catalog.outputs.purviewPrincipalId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    storageAccountName: loomStorageAccount
    skipRoleGrants: skipRoleGrants
  }
}

// F16 Azure Connections — grant the Console UAMI Storage Blob Data Contributor
// on the DLZ ADLS account + Log Analytics Contributor on the LAW so a
// workspace's "Azure connections" bindings are fully functional (dataflow
// staging + query-log export). Skipped (honest gate in the pane) when
// loomStorageAccount is unset; the LAW grant always applies (admin-RG LAW).
// `loomStorageGrantable`, not just `!skipRoleGrants` — SAME reason as
// purviewScanGrantsLake / orgVisualsRbac immediately below. This module is scoped to
// `loomDlzRg`, which on a MULTI-SUB estate is the ADMIN resource group, and the
// lake is not there. Measured on run 31563628416 (2026-08-12): the Commercial
// apply failed ResourceNotFound on
//   Microsoft.Storage/storageAccounts/saloomdefaulttr4nm4dcgsq under
//   rg-csa-loom-admin-centralus
// while that lake was fully deployed in the DLZ subscription. #3202 split bind
// from grant on 4 of 7 consumers; this is one of the ones it missed.
module azureConnectionsRbac 'azure-connections-rbac.bicep' = if (!skipRoleGrants && loomStorageGrantable) {
  name: 'console-azure-connections-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    storageAccountName: loomStorageAccount
    // The LAW lives in the admin RG, not the DLZ RG — granted by the
    // admin-RG-scoped module below so the scope matches the resource.
    logAnalyticsWorkspaceName: ''
    skipRoleGrants: skipRoleGrants
  }
}

// Companion grant for the admin-RG Log Analytics workspace (the default
// query-log-export target). Scoped to the admin RG where the LAW is deployed.
module azureConnectionsLawRbac 'azure-connections-rbac.bicep' = if (!skipRoleGrants) {
  name: 'console-azure-connections-law-rbac'
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    storageAccountName: ''
    logAnalyticsWorkspaceName: monitoring.outputs.lawName
    skipRoleGrants: skipRoleGrants
  }
}

// F22 + F23 — Console UAMI data-plane grants on the org-visuals Blob container:
// Storage Blob Data Contributor (container scope: upload/read/delete bundles +
// embed manifests) + Storage Blob Delegator (account scope: getUserDelegationKey
// for the embed-code SAS). Scoped to the DLZ RG (the lake account usually lives
// outside the admin RG). Skipped (honest gate in the panes) when loomStorageAccount
// is unset. No Fabric/Power BI dependency.
// `loomStorageGrantable`, not `!empty(loomStorageAccount)`: this module takes an
// `existing` reference to storageAccounts/blobServices/containers scoped to
// `loomDlzRg`, which on a multi-sub estate is the ADMIN resource group — the lake
// is not there. MEASURED on run 31435481880: ParentResourceNotFound, "Failed to
// perform 'write' on resource(s) of type 'storageAccounts/blobServices', because
// the parent resource '…/saloomdefaulttr4nm4dcgsq' could not be found".
module orgVisualsRbac '../landing-zone/org-visuals-rbac.bicep' = if (!skipRoleGrants && loomStorageGrantable && (loomBackends.?orgVisuals ?? 'enabled') != 'disabled') {
  name: 'org-visuals-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// Workspace-monitoring ADX database + Azure Monitor diagnostic-export pipeline.
// Read-only telemetry store (Fabric workspace-monitoring parity, no Fabric).
// Console UAMI gets Admin (provisioner seeds tables); admin group gets Viewer.
module workspaceMonitor 'workspace-monitor.bicep' = if (workspaceMonitorEnabled && adxEnabled && empty(existingAdxClusterName)) {
  name: 'workspace-monitor'
  params: {
    // Its only uses of `location` are the ADX database and data connection, which must follow the cluster's region.
    location: adxLocationEff
    adxClusterName: adxCluster!.outputs.clusterName
    monitorDbName: workspaceMonitorDbName
    lawName: monitoring.outputs.lawName
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    adminEntraGroupId: adminEntraGroupId
    eventHubNamespaceId: workspaceMonitorEventHubNamespaceId
    skipRoleGrants: skipRoleGrants
  }
}

// =====================================================================
// 10. Catalog dispatcher (Purview / UC managed / Atlas-on-AKS)
// =====================================================================

module catalog 'catalog.bicep' = {
  name: 'catalog'
  // HUB PE-writer serialization chain (see consoleCosmos header). catalog PUTs
  // the Purview PEs (account, portal, platform) into the hub PE subnet and is the
  // tail of the chain, so it only starts once every other hub PE writer settles.
  dependsOn: [ keyvault, consoleCosmos, registry, aiSearch, aiFoundry, agentFoundry ]
  params: {
    location: location
    boundary: boundary
    catalogPrimary: catalogPrimary
    purviewEnabled: purviewEnabled
    purviewLocation: effPurviewLocation
    atlasOnAksEnabled: atlasOnAksEnabled
    adminEntraGroupId: adminEntraGroupId
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    // #229 — Purview private-endpoint DNS zones so the PE-locked account is
    // reachable from the hub VNet by default (account + portal hosts).
    privateDnsZonePurviewId: network.outputs.privateDnsZoneIds.purview
    privateDnsZonePurviewStudioId: network.outputs.privateDnsZoneIds.purviewStudio
    // #5766: the platform PE (new Purview portal) creates and links its own zone.
    hubVnetId: network.outputs.hubVnetId
    aksClusterId: containerPlatform == 'aks' ? containerPlatformModule.outputs.aksId : ''
    complianceTags: complianceTags
  }
}

// =====================================================================
// 10a. Shared admin-zone Purview Self-Hosted IR (SHIR) VMSS — scale-to-zero.
//
// A Purview SHIR MUST be a separate machine from the DLZ ADF SHIR (Microsoft
// constraint — see purview-shir.bicep header). This pre-deploys ONE shared
// Purview SHIR VMSS in the admin hub that scans many Purview data sources; the
// Console scales it 0→N before a SHIR-using scan and the idle-stop workflow
// scales it back to 0. Honest-gated: only deploys when Purview is enabled AND
// the operator supplied a Purview IR auth key + a node admin password (both
// @secure, empty by default). At IL5 (Atlas-on-AKS primary, no Purview) this
// stays off — purviewEnabled is false there.
// =====================================================================

// #4243 — the ONE deploy condition, named, so the env bindings below cannot
// drift from the module `if` (the old shape repeated the four-clause condition
// and pointed the Console at a param default the module might never deploy).
var purviewShirDeployed = purviewShirEnabled && purviewEnabled && !empty(purviewIrAuthKey) && !empty(purviewShirAdminPassword)

module purviewShir 'purview-shir.bicep' = if (purviewShirDeployed) {
  name: 'purview-shir'
  params: {
    location: location
    domainName: 'default'
    subnetId: '${network.outputs.hubVnetId}/subnets/snet-reserved'
    adminPassword: purviewShirAdminPassword
    purviewIrAuthKey: purviewIrAuthKey
    maxNodes: purviewShirMaxNodes
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

// =====================================================================
// 10b. Azure Maps account (geoanalytics backing)
//
// Backs the geo-map / geo-pipeline / map editors. Only deploys in
// Commercial / GCC — Azure Maps is not yet GA in GCC-High / IL5.
// When skipped, the editors render the documented honest-gate
// MessageBars (per no-vaporware.md).
// =====================================================================

@description('Provision an Azure Maps account to back the geo-map / geo-pipeline / map editors. Only honored in Commercial / GCC; skipped in GCC-High / IL5.')
param azureMapsEnabled bool = true
@description('Deploy the hub Azure Firewall (egress filtering). Default true; passthrough to network module.')
param firewallEnabled bool = true

module azureMaps 'azure-maps.bicep' = if (azureMapsEnabled && (boundary == 'Commercial' || boundary == 'GCC')) {
  name: 'azure-maps'
  params: {
    location: location
    boundary: boundary
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    keyVaultId: keyvault.outputs.keyVaultId
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// Effective Maps account name fed to every Console env binding below.
// When the module deploys (Commercial/GCC + enabled) we use its
// non-deterministic generated name; otherwise we fall back to the BYO /
// live-override input (`loomAzureMapsAccount`). A conditional-module output
// resolves to '' when its condition is false, so this expression is always
// safe. This closes the gap where the account deployed but
// `LOOM_AZURE_MAPS_ACCOUNT` + the `NEXT_PUBLIC_LOOM_AZURE_MAPS_KEY` secretRef
// were never bound (the param defaulted to '' and was never fed the output).
var effectiveMapsAccount = (azureMapsEnabled && (boundary == 'Commercial' || boundary == 'GCC'))
  ? azureMaps!.outputs.mapsAccountName
  : loomAzureMapsAccount

// =====================================================================
// 10c. Slate-app / Workshop-app Publish → Azure Static Web Apps RBAC.
//
// The publish BFF routes (app/api/items/{slate-app,workshop-app}/[id]/
// publish) PUT Microsoft.Web/staticSites (idempotent create) and POST
// listSecrets (deployment token) in LOOM_SWA_RESOURCE_GROUP, so the
// Console UAMI needs "Website Contributor" at that RG scope. Cross-RG
// role assignments cannot be authored inline (BCP139) → RG-scoped module
// (defaults to THIS admin RG via effectiveSwaRg).
// =====================================================================

module swaPublishRbac 'swa-publish-rbac.bicep' = if (!skipRoleGrants) {
  name: 'swa-publish-rbac'
  scope: resourceGroup(effectiveSwaRg)
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Selects Website Contributor (Commercial / GCC) vs Contributor (GCC-High /
    // IL5); see the `boundary` @description in swa-publish-rbac.bicep.
    boundary: boundary
    skipRoleGrants: skipRoleGrants
  }
}

// =====================================================================
// 10b-2. Power BI VM-based on-premises data gateway (Weave→Power BI D2).
//
// DEFAULT-ON. Stands up a small Windows VM inside the hub VNet (in the
// private-endpoint subnet) running the standard on-premises data gateway, so
// Power BI reaches Loom's PE-locked data sources (Synapse/SQL/ADLS/ADX) over the
// private plane with NO public route — using Pro licenses (no Premium/Fabric
// capacity). The register-to-tenant step needs a Power BI admin sign-in and is
// surfaced as an honest gate in the Network pane. When a Fabric/Premium capacity
// is later bound (LOOM_PBI_CAPACITY_ID) the Console prefers the managed VNet data
// gateway (auto-upgrade). Works in Commercial AND Gov. Deploys in the infra phase
// (no app dependency); only needs the KV + hub network.
// =====================================================================

@description('Deploy the Power BI VM-based on-premises data gateway (Weave→Power BI D2, default gateway). Default true — a clean deploy stands it up so Power BI can reach Loom PE data sources with no public route. Set false to skip (e.g. no Power BI in scope).')
param pbiDataGatewayEnabled bool = true

// loomBackends.powerBiGateway = 'disabled' leaves the VM out (Power BI is optional).
var pbiGatewayActive = pbiDataGatewayEnabled && string(loomBackends.?powerBiGateway ?? 'enabled') != 'disabled'
module pbiVmDataGateway 'pbi-vm-data-gateway.bicep' = if (pbiGatewayActive) {
  name: 'pbi-vm-data-gateway'
  dependsOn: [ keyvault ]
  params: {
    location: location
    boundary: boundary
    // Placed in the hub private-endpoint subnet so the gateway resolves + reaches
    // every privatelink.* Loom data source over the private plane.
    subnetId: network.outputs.privateEndpointsSubnetId
    keyVaultName: keyvault.outputs.keyVaultName
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

// =====================================================================
// 11. AI defense (Defender for AI workaround in Gov)
// =====================================================================

module aiDefense 'ai-defense.bicep' = {
  name: 'ai-defense'
  params: {
    location: location
    defenderForAIEnabled: defenderForAIEnabled
    lawId: monitoring.outputs.lawId
    lawName: monitoring.outputs.lawName
    // Key Vault reference syntax (operator stores `ops-teams-webhook`
    // secret in the Loom Key Vault). Vault name passed in directly to
    // avoid Bicep string-escape issues with the split expression.
    notificationWebhookKvRef: '@Microsoft.KeyVault(VaultName=${keyvault.outputs.keyVaultName};SecretName=ops-teams-webhook)'
    complianceTags: complianceTags
  }
}

// =====================================================================
// 12. App deployments (Console, MCP, Orchestrator, Copilot, Activator,
//                     Mirroring, Direct-Lake Shim, Presidio if Gov)
// =====================================================================

// MCP catalog Azure Files share + Container Apps env storage are provisioned by
// the inline `mcpStorage` storage account + `mcpEnvStorage` managedEnvironments/
// storages resources above (gated on mcpFilesActive). That inline path is the
// single source of truth — it carries the persistence toggle
// (mcpPersistenceEnabled), network ACLs, largeFileSharesState, and is the
// predecessor `appDeployments` already depends on (dependsOn: [mcpEnvStorage]).
// The Container Apps path mounts that share at /data; the AKS boundaries deploy
// MCP workloads via the GitOps manifest path. (A prior refactor briefly added a
// parallel `module mcpStorage 'mcp-storage.bicep'` here, which collided with the
// inline `resource mcpStorage` identifier and its non-existent `.outputs` —
// removed so main.bicep builds clean and every boundary can deploy.)

module appDeployments 'app-deployments.bicep' = if (containerPlatform == 'containerApps' && deployAppsEnabled) {
  name: 'app-deployments'
  // The loom-mcp app references the mcp-data managedEnvironments/storages
  // registration by name — make the storages resource a hard predecessor so
  // the mount exists before the container app is created.
  // The apps cannot pull their images before govAppAcrPull.
  dependsOn: mcpFilesActive ? [ mcpEnvStorage, mcpEnvStorageKeyAuth, mcpShare, govAppAcrPull ] : [ govAppAcrPull ]
  params: {
    location: location
    containerPlatform: containerPlatform
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    boundary: boundary
    keyVaultUri: keyvault.outputs.keyVaultUri
    complianceTags: complianceTags
    apps: [
      {
        name: 'loom-console'
        image: 'loom-console:${appImageTags.console}'
        uamiId: identity.outputs.uamiConsoleId
        // Submits Spark code, which users write (lib/azure/spark-identity.ts).
        extraIdentityId: identity.outputs.uamiSparkId
        uamiClientId: identity.outputs.uamiConsoleClientId
        ingressPort: 3000
        external: true
        healthPath: '/api/health'
        tier: 'console'
        // BR-BLUEGREEN WAS REVERSED HERE (2026-09-20). The Console ran in
        // MULTIPLE-revision mode from #2064 so console-bluegreen-roll.yml could
        // land a new image at 0% traffic, health-gate it, then shift 0->100 with
        // the prior revision as an instant rollback. That lane HAS NEVER
        // SUCCEEDED: 4 runs, 4 failures, every one at its FIRST step with
        // ContainerAppInvalidIngressStickySessionRevisionMode, and none since
        // 2026-07-31. deploy-fiab-commercial.yml says so in as many words —
        // "The day that lane works" — which is a conditional, not a statement
        // that it does.
        //
        // WHAT IT COST TO KEEP THE OPTION OPEN. `az containerapp update --image`
        // in Multiple mode CREATES a revision and deactivates nothing, and the
        // roll's rollback re-updates the image rather than reactivating, so a
        // FAILED roll added two. Nothing anywhere retired them. Measured
        // 2026-09-20: 251 active revisions holding 484 replicas at minReplicas=2
        // apiece, ALL Unhealthy. New revisions provisioned cleanly —
        // provisioningState=Provisioned, provisioningError=null — and then got
        // ZERO replicas against a floor of 2. PLACEMENT was failing, not
        // provisioning, and ACA reports no error for that, so the estate simply
        // sat 11 commits behind for two days while each roll attempt added more.
        // Confirmed causal by intervention: starved revisions took replicas the
        // moment older ones were deactivated.
        //
        // Single mode retires the predecessor on every roll, so the leak cannot
        // reopen. It costs nothing that worked: rollback re-updates the image
        // and never reactivates a revision, so it does not need Multiple.
        //
        // AFFINITY IS STILL FORBIDDEN, and now on purpose rather than by
        // accident. ACA *requires* affinity:'none' in Multiple mode, so that
        // requirement — not intent — was what kept sticky sessions out. Single
        // mode lifts the requirement, so app-deployments.bicep now asserts
        // affinity:'none' for every ingress app instead of only multiRevision
        // ones. Do NOT "fix" SQL query-cancel with sticky sessions (#3400); the
        // fix is a cross-replica cancel signal.
        minReplicas: 2
        maxReplicas: 6
        // Console-runtime telemetry opt-out (loomConsoleTelemetryEnabled, default
        // true). When false the App Insights connection string is withheld from
        // this app AND LOOM_CONSOLE_TELEMETRY_ENABLED below is '' — the OTel SDK
        // (the historical SIGSEGV path) never loads. The workspace/account still
        // exist for the read-only /monitor + Copilot-usage panes.
        telemetryEnabled: loomConsoleTelemetryEnabled
        env: concat(
          [
            { name: 'LOOM_VERSION', value: loomVersion }
            // Infra (bicep) version — stamped ONLY by this bicep deploy and, unlike
            // LOOM_VERSION, never changed by the in-product image roller (which
            // PATCHes just the container image and re-sends existing env). So it
            // records the version this deployment's infrastructure was last
            // `az deployment`-ed at. The self-update compat manifest
            // (lib/updates/compat-manifest.ts) reads it to block an image-only
            // roll when a newer release needs env/roles this infra predates.
            { name: 'LOOM_INFRA_VERSION', value: loomVersion }
            // EH Phase-1 multi-domain ACL PDP enforcement mode: off (default, gate
            // is a no-op) | shadow (run+log to _auditLog, never block) | enforce
            // (403 on deny). Flip to shadow, review /api/admin/pdp/shadow-report,
            // then enforce per-domain. _aclGrants/_protectionPolicies are created
            // on-demand by the PDP context-loader/reconciler (createIfNotExists).
            { name: 'LOOM_PDP_ENFORCE', value: 'off' }
            // I1 per-workspace managed identity: off (default, shared Console
            // UAMI — unchanged) | shadow (provision scoped uami-ws-<id> on
            // workspace create, record outcome, zero behavior change) | enforce
            // (reserved for I6). Sub/RG fall back in-console to
            // LOOM_SUBSCRIPTION_ID / LOOM_DLZ_RG when unset. The Console UAMI's
            // Managed Identity Contributor grant on that RG is ws-identity-rbac.bicep.
            { name: 'LOOM_WORKSPACE_IDENTITY_MODE', value: workspaceIdentityMode }
            { name: 'LOOM_WS_IDENTITY_SUB', value: wsIdentitySub }
            { name: 'LOOM_WS_IDENTITY_RG', value: wsIdentityRg }
            // I3 — shadow divergence-audit sampling (0..1; empty = 1.0). The
            // identity.shadow rows carry a 90d TTL in the audit-log container.
            { name: 'LOOM_WS_IDENTITY_SHADOW_SAMPLE', value: wsIdentityShadowSample }
            // WS-10.1 LCU-Autopilot (BTB-2) — bootstrap approval mode for the
            // self-driving FinOps loop (/admin/autopilot). 'propose' = compute +
            // surface recommendations only (day-one default, opt-out); an admin
            // flips to 'auto' from the page to let the loop actuate live (auto-pause
            // idle compute + roll capacity env-config). The persisted per-tenant mode
            // in the Cosmos `autopilot` container overrides this once set.
            { name: 'LOOM_AUTOPILOT_MODE', value: 'propose' }
            // ESTATE POWER — the arming switch for /admin/scaling's pause/resume
            // control (#4221). Operator-reported live 2026-08-30: the button was
            // dead in BOTH the Commercial and the Gov console, and it could not
            // have been otherwise — the console read this variable in four places
            // and NOTHING in bicep or any workflow set it, so `armed` was false on
            // every boundary. The panel's remediation told the operator to go set
            // an env var by hand, which is precisely the shape
            // auto-bind-by-default.md §5 forbids ("the value must be produced by
            // the deploy").
            //
            // ARMED, not gated. §5 does allow a cost-material opt-in to stay
            // opt-in, and pausing an estate is cost-material — so this was put to
            // the operator rather than assumed, and the decision (2026-08-30) is
            // to arm it in EVERY boundary. cloud-parity.md: this is a literal on
            // the shared console env list, so Commercial and all three sovereign
            // boundaries take the same branch; there is no per-cloud condition to
            // diverge.
            //
            // WHAT STOPS IT FIRING BY ACCIDENT is not this flag — it is the
            // confirm-token gate in app/api/admin/estate/pause/route.ts, which
            // #3989 closed and which is now live: a pause carrying no
            // `confirmToken`, or one that no longer matches the previewed set, is
            // refused 409. Arming the button therefore exposes a control that
            // still cannot act on an estate the caller has not previewed.
            { name: 'LOOM_ESTATE_PAUSE_ENABLED', value: 'true' }
            // C2 FinOps forecast (observabilityConfig bag) — horizon + method for
            // the real Cost Management Forecast API / computed-projection fallback
            // (lib/azure/cost-forecast.ts). Defaults are fully functional: 30-day
            // horizon, 'auto' = Forecast API first, linear/seasonal fallback.
            { name: 'LOOM_COST_FORECAST_HORIZON_DAYS', value: string(costForecastHorizonDays) }
            { name: 'LOOM_COST_FORECAST_METHOD', value: costForecastMethod }
            // LIN-GC-2 — the scheduled lineage sweep's PURGE opt-in, delivered
            // explicitly as 'false' rather than left undeclared.
            //
            // check-env-sync caught this: the console route READS the variable, so
            // a deploy that never emits it means an operator has no supported way
            // to set it — /admin/env-config can only edit what the template
            // declares, and a declarative ACA template drops anything it does not.
            // "Read but never delivered" is a knob that exists in code and not in
            // the product.
            //
            // 'false' is the value, not '' — the route reads affirmatively
            // (`true`/`1`/`yes`), so an empty string and 'false' behave
            // identically, and the explicit word states the intent to a human
            // reading the app's env instead of leaving them to infer it. Flipping
            // this arms an UNATTENDED purge of lineage metadata; that is why it is
            // opt-in (auto-bind-by-default.md §5's narrow destructive exception)
            // rather than default-ON like the job that calls it.
            { name: 'LOOM_LINEAGE_GC_PURGE', value: 'false' }
            { name: 'NEXT_PUBLIC_LOOM_VERSION', value: loomVersion }
            { name: 'LOOM_SUBSCRIPTION_ID', value: subscription().subscriptionId }
            { name: 'LOOM_ADMIN_RG', value: resourceGroup().name }
            // #3922 / #4255 — ESTATE OWNERSHIP, the reader half.
            //
            // The value is `effectiveLoomEstateId`, which is READ OUT OF the
            // `complianceTags` bag this module was handed — i.e. literally the
            // string stamped as `loom-estate-id` on every resource the deploy
            // creates. Not a parallel derivation of it; the same one.
            //
            // Placed DIRECTLY BELOW these two on purpose: they are its
            // FALLBACK. When the bag carries no estate key,
            // `effectiveLoomEstateId` synthesizes `loom:<sub8>:<rg>` from
            // exactly these two expressions — the same algorithm
            // `resolveEstateId()` applies to these two env vars — so any future
            // edit to them is visibly an edit to this.
            //
            // Three readers match this string against the `loom-estate-id`
            // RESOURCE TAG by exact equality — lib/estate/pause-inventory.ts
            // (which resources may be paused), lib/brain/graph/extractors/
            // resource-graph.ts (which resources get an `owns` edge, and so
            // which Brain recommendations are approvable at all), and
            // lib/brain-actions/state-store.ts (the Cosmos partition findings
            // are written to — `'unscoped'` when this is absent, which is a
            // partition nothing else reads).
            //
            // Emitting this WITHOUT the tag would narrow ownership to a key
            // nothing carries; that is why scripts/ci/check-env-sync.mjs
            // allowlisted it until now, and why this line and the tag stamping
            // in main.bicep land in the same change.
            { name: 'LOOM_ESTATE_ID', value: effectiveLoomEstateId }
            // Setup Orchestrator URL — the Setup Wizard's Deploy POSTs the captured
            // config here to run the real multi-sub az deployment sub create. Empty
            // until the orchestrator Container App is deployed (setupOrchestratorActive);
            // then the deploy BFF falls back to GitHub dispatch / copy-paste az.
            { name: 'LOOM_SETUP_ORCHESTRATOR_URL', value: setupOrchestratorActive ? setupOrchestrator!.outputs.url : '' }
            // DAY-ONE in-product DLZ deploy/attach: the deploy BFF submits a real
            // subscription-scoped `Microsoft.Resources/deployments` PUT under the
            // SIGNED-IN USER's delegated ARM token so an operator can deploy/attach
            // into ANY subscription they hold Contributor on. ARM REST needs a
            // COMPILED template (there is no bicep compiler in the console image),
            // so the CI app-deploy workflow publishes platform/fiab/bicep/main.json
            // to a reachable URI and sets this env (blob SAS → LOOM_DLZ_TEMPLATE_QUERY_STRING).
            // Empty here = the deploy falls back to the honest copy-paste `az` gate,
            // which names this env var. (256-param cap: seeded as a literal, set by
            // CI/operator via `az containerapp update --set-env-vars`.)
            { name: 'LOOM_DLZ_TEMPLATE_URI', value: '' }
            { name: 'LOOM_DLZ_TEMPLATE_QUERY_STRING', value: '' }
            // MCP catalog deploy (admin → Copilot & Agents → External MCP Tools →
            // Browse library). The deploy/status/teardown BFF routes
            // (app/api/admin/mcp-servers/deploy + .../deployed/{status,teardown})
            // PUT/GET/DELETE Microsoft.App/containerApps via ARM, binding each
            // server to the MCP UAMI, writing per-field secrets to Key Vault, and
            // (optionally) mounting the Loom MCP Azure Files share. The canonical
            // env vars for the configSchema/per-field-KV path are LOOM_ACA_ENV_ID /
            // LOOM_ACA_ENV_DOMAIN / LOOM_MCP_CATALOG_UAMI_ID (set below). These are
            // wired only on the Container Apps boundary; on AKS the deploy route
            // honest-gates (LOOM_CONTAINER_PLATFORM=aks).
            { name: 'LOOM_CONTAINER_PLATFORM', value: containerPlatform }
            { name: 'LOOM_ACR_LOGIN_SERVER', value: registry.outputs.acrLoginServer }
            { name: 'LOOM_MCP_UAMI_ID', value: identity.outputs.uamiMcpId }
            { name: 'LOOM_MCP_UAMI_CLIENT_ID', value: identity.outputs.uamiMcpClientId }
            // Azure Files env-storage name (LOOM_MCP_STORAGE_NAME) and share name
            // (LOOM_MCP_FILES_SHARE) for catalog MCP servers that mount /data are
            // wired from the inline mcpFilesActive infra further down this same
            // env[] block (single source of truth) — not duplicated here.
            // Optional ACR mirror prefix for catalog MCP images in air-gapped
            // boundaries (empty → upstream Docker MCP catalog / mcr.microsoft.com).
            { name: 'LOOM_MCP_CATALOG_REGISTRY', value: loomMcpCatalogRegistry }
            // F15 Advanced networking — the workspace networking pane writes NSG
            // security rules (IP firewall + trusted instances) + private
            // endpoints (inbound protection + outbound rules) over ARM on the hub
            // VNet's RG. LOOM_NETWORKING_RG aliases LOOM_ADMIN_RG (the hub VNet
            // lives in the admin RG). The UAMI is granted Network Contributor on
            // this RG by network.bicep. Azure-native — no Microsoft Fabric.
            { name: 'LOOM_NETWORKING_RG', value: resourceGroup().name }
            { name: 'LOOM_HUB_VNET_NAME', value: network.outputs.hubVnetName }
            { name: 'LOOM_PE_SUBNET_ID', value: network.outputs.privateEndpointsSubnetId }
            { name: 'LOOM_NSG_NAME', value: network.outputs.nsgPrivateEndpointsName }
            // Deployment region — used as the `location` for on-demand ARM PUTs
            // that require it (e.g. the Gov warehouse-create path that provisions
            // a Synapse Dedicated SQL pool via createDedicatedSqlPool). Read by
            // synapse-dev-client / the warehouse create BFF route.
            { name: 'LOOM_LOCATION', value: location }
            { name: 'LOOM_AI_SEARCH_RG', value: byoAiSearchRg }
            { name: 'LOOM_ACA_RG', value: resourceGroup().name }
            // Managed-environment name + MCP Azure Files persistence wiring. The
            // console's container-apps-arm-client re-mounts the share via the
            // "Mount persistence" admin action (listKeys → upsertEnvStorage →
            // deployMcpContainerApp). Empty when mcpPersistenceEnabled is false
            // → the route shows an honest config gate (no Fabric dependency).
            { name: 'LOOM_ACA_ENVIRONMENT', value: containerPlatform == 'containerApps' ? containerPlatformModule.outputs.caeName : '' }
            { name: 'LOOM_MCP_FILES_ACCOUNT', value: mcpFilesActive ? mcpStorageAccountName : '' }
            { name: 'LOOM_MCP_FILES_SHARE', value: mcpFilesActive ? mcpShareName : '' }
            { name: 'LOOM_MCP_FILES_RG', value: resourceGroup().name }
            { name: 'LOOM_MCP_STORAGE_NAME', value: mcpStorageRegistrationName }
            { name: 'LOOM_MCP_DATA_DIR', value: mcpMountPath }
            // #4243 — LOOM_DLZ_RG must name the ACTUAL DLZ resource group. On a
            // single-sub estate `loomDlzRg` already does. On a MULTI-SUB estate
            // the param is passed the ADMIN RG (see the azureConnectionsRbac
            // comment above — measured on run 31563628416), the true DLZ RG is
            // another deployment's fact, and only the dlz-attach path knows it
            // (hub-console-dlz-env.bicep re-points this var out-of-band, which
            // every re-render then DROPPED). The byoExisting carrier makes the
            // corrected coordinates a first-class input this template preserves
            // across re-renders; it cannot be self-derived here.
            { name: 'LOOM_DLZ_RG', value: !empty(byoExisting.?dlzRg ?? '') ? byoExisting.dlzRg : loomDlzRg }
            // The DLZ subscription — canonical name emitted by dlz-attach
            // (hub-console-dlz-env.bicep). Declared here so a re-render no
            // longer drops the value once it is carried on byoExisting; empty
            // on a single-sub estate, where readers fall back to
            // LOOM_SUBSCRIPTION_ID (lib/azure/loom-subscriptions.ts).
            { name: 'LOOM_DLZ_SUBSCRIPTION_ID', value: byoExisting.?dlzSubscriptionId ?? '' }
            // AAS resource group for the datamart-migration server (aas.bicep
            // deploys it into the DLZ RG). The migrate route falls back to
            // LOOM_DLZ_RG / LOOM_ADMIN_RG when unset.
            { name: 'LOOM_AAS_RG', value: effectiveAasRg }
            // Default ADLS Gen2 account for the Azure-native lakehouse + shortcut
            // example targets ({{ADLS_ACCOUNT}} token). Without this the lakehouse
            // shortcut examples resolve to a non-existent host (ENOTFOUND).
            { name: 'LOOM_ADLS_ACCOUNT', value: loomStorageAccount }
            // ADLS Gen2 account for ADX continuous-export (Delta / OneLake-style
            // availability). When unset, the eventhouse Export dialog shows an
            // honest gate. Defaults to the lake account (same MI grant).
            { name: 'LOOM_RTI_EXPORT_ADLS', value: effectiveRtiExportAdls }
            // /monitor observability surface — Log Analytics workspace GUID
            // (customerId) for the Logs (KQL) tab. The UAMI needs
            // "Log Analytics Reader" on this workspace + "Monitoring Reader"
            // on the sub for metrics/activity/health/alerts.
            { name: 'LOOM_LOG_ANALYTICS_WORKSPACE_ID', value: monitoring.outputs.lawCustomerId }
            // Synapse Spark → Loom Log Analytics emission. Every Loom Spark session
            // ships SparkListenerEvent/SparkMetrics to this workspace (the SAME LAW
            // as above) via spark.synapse.logAnalytics.* confs — surfaced under
            // Monitor → Spark. Workspace id = customerId; key = secretRef (below).
            { name: 'LOOM_SPARK_LA_WORKSPACE_ID', value: monitoring.outputs.lawCustomerId }
            { name: 'LOOM_SPARK_LA_KEY', secretRef: 'spark-la-key' }
            // Console-runtime OTel gate (deploy-readiness). instrumentation.ts
            // reads this BEFORE importing @azure/monitor-opentelemetry — when
            // empty the SDK is never loaded (no SIGSEGV), when 'true' it inits
            // with live-metrics disabled. Mirrors loomConsoleTelemetryEnabled;
            // also withholds APPLICATIONINSIGHTS_CONNECTION_STRING when false.
            { name: 'LOOM_CONSOLE_TELEMETRY_ENABLED', value: loomConsoleTelemetryEnabled ? 'true' : '' }
            // RUM1 — client-side real-user monitoring (observabilityConfig bag,
            // default-ON). Browser beacons (page-load timings / Web Vitals /
            // unhandled errors, PII-scrubbed) POST to the session-gated
            // /api/telemetry/rum route, which forwards to App Insights via the
            // SAME connection string as server telemetry — so disabling
            // telemetryEnabled (which withholds the connection string) also
            // silently no-ops RUM. Kill without a roll: rum1-client-telemetry
            // runtime flag on /admin/runtime-flags.
            { name: 'LOOM_RUM_ENABLED', value: rumEnabled ? 'true' : 'false' }
            { name: 'LOOM_RUM_SAMPLE_RATE', value: string(rumSampleRate) }
            { name: 'LOOM_LOG_ANALYTICS_RESOURCE_ID', value: monitoring.outputs.lawId }
            // SIEM audit stream (BR-SIEM) — the DCE ingestion endpoint + DCR
            // immutable id the Console POSTs admin-mutation events to (Logs
            // Ingestion API → LoomAudit_CL). Both are required for the emitter to
            // leave its silent no-op; unset = honest gate (Cosmos audit trail is
            // unaffected). The UAMI holds Monitoring Metrics Publisher on the DCR.
            { name: 'LOOM_AUDIT_DCR_ENDPOINT', value: auditStream.outputs.dceLogsIngestionEndpoint }
            { name: 'LOOM_AUDIT_DCR_ID', value: auditStream.outputs.dcrImmutableId }
            // audit-T29 — release-environment (Apollo/Shuttle parity). Optional
            // Azure Deployment Environments project; empty = honest infra-gate in
            // the editor (ARM history + promotions still function). No Fabric.
            { name: 'LOOM_DEVCENTER_PROJECT', value: loomDevCenterProject }
            // ADF Output-pane Log Analytics fallback — runs older than ADF's
            // 45-day native monitoring window are queried from the typed
            // ADFPipelineRun / ADFActivityRun tables in this workspace. Separate
            // env var (same workspace GUID) so operators can repoint the ADF
            // history fallback at a dedicated operational workspace without
            // touching the /monitor Logs (KQL) tab.
            { name: 'LOOM_ADF_LOG_ANALYTICS_WORKSPACE', value: monitoring.outputs.lawCustomerId }
            // Cloud-aware Log Analytics QUERY endpoint. Commercial/GCC use the
            // public host; GCC-High / IL5 (Azure Government) use api.loganalytics.us.
            // Read by adf-client.ts (ADF fallback) + monitor-client.ts (Logs tab).
            { name: 'LOOM_LOG_ANALYTICS_ENDPOINT', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://api.loganalytics.us' : 'https://api.loganalytics.azure.com' }
            // Cloud-aware ARM management endpoint. Commercial/GCC use the public
            // host; GCC-High / IL5 (Azure Government) use management.usgovcloudapi.net.
            // Read by monitor-client.ts (inventory/health/metrics/activity/alerts +
            // Activator run-history Microsoft.AlertsManagement/alerts) and the
            // eventhubs / eventhouse / adf / azure-sql clients. Emitted EXACTLY
            // ONCE from effectiveArmEndpoint (was previously set from four sites
            // with conflicting values — a redeploy-order race, rel-T31/B7).
            // An explicit loomArmEndpoint override wins; else derived from cloud.
            { name: 'LOOM_ARM_ENDPOINT', value: effectiveArmEndpoint }
            { name: 'LOOM_SYNAPSE_WORKSPACE', value: effSynapseWorkspace }
            { name: 'LOOM_SYNAPSE_RG', value: byoSynapseRg }
            { name: 'LOOM_SYNAPSE_SUB', value: byoSynapseSub }
            { name: 'LOOM_SYNAPSE_DEDICATED_POOL', value: loomSynapseDedicatedPool }
            // Direct Lake warm-cache TTL (seconds). Semantic-model queries within
            // this window are served from the Power BI in-memory VertiPaq cache;
            // older queries fall back transparently to Synapse Serverless
            // OPENROWSET over the Gold Delta files. 0 = always Serverless.
            { name: 'LOOM_DL_CACHE_TTL_SECONDS', value: string(loomDlCacheTtlSeconds) }
            // Ops Admin Copilot RBAC gate (Admin → Capacity & compute → Ops Copilot).
            // Members of this Entra group may execute NL-driven scale / OAP-toggle /
            // workspace-create actions. Empty = any signed-in admin.
            { name: 'LOOM_OPS_ADMIN_ENTRA_GROUP', value: loomOpsAdminEntraGroup }
            // Lakehouse schemas (F9) — Spark pool for CREATE/ALTER/DROP SCHEMA
            // DDL via Livy, and the sovereign-cloud dev-endpoint DNS suffix.
            { name: 'LOOM_DEFAULT_SPARK_POOL', value: loomDefaultSparkPool }
            { name: 'LOOM_SYNAPSE_DEV_SUFFIX', value: loomSynapseDevSuffix }
            { name: 'LOOM_SYNAPSE_HOST_SUFFIX', value: loomSynapseHostSuffix }
            { name: 'LOOM_SPARK_POOL', value: loomSynapseSparkPool }
            // Notebook Copilot persona (copilot-personas.ts) schema-grounding cap —
            // max lakehouse Delta tables read into buildDatastoreSchema() context.
            { name: 'LOOM_NOTEBOOK_PERSONA_CONTEXT_MAX_TABLES', value: string(loomNotebookPersonaContextMaxTables) }
            // %%pyspark cell routing (execute-spark). Commercial / GCC: AML
            // Serverless Spark when loomAmlSparkWorkspace is set. Gov (GCC-High /
            // IL5): forced empty so the route always uses Synapse Livy — AML
            // Serverless Spark is not available in Azure Government.
            { name: 'LOOM_AML_SPARK', value: boundary == 'GCC-High' || boundary == 'IL5' ? '' : loomAmlSparkWorkspace }
            // Synapse Spark pool dedicated to notebook %%pyspark cells (Livy).
            { name: 'LOOM_SYNAPSE_SPARK_POOL', value: loomNotebookSparkPool }
            // Rich display() — interactive grid + chart recommendations for
            // display(df). Injects ai-display.py as Livy session statement 0.
            { name: 'LOOM_RICH_DISPLAY', value: loomRichDisplay ? '1' : '0' }
            { name: 'LOOM_DISPLAY_SAMPLE_ROWS', value: string(loomDisplaySampleRows) }
            // TDS AAD token audience cloud portability (read by synapse-sql-client sqlScope()).
            // Commercial / GCC use database.windows.net; GCC-High / IL5 use the US-Gov audience.
            { name: 'LOOM_SYNAPSE_SQL_TOKEN_SCOPE', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'database.usgovcloudapi.net' : 'database.windows.net' }
            // Synapse SQL endpoint suffix — Commercial defaults to azuresynapse.net
            // in synapse-sql-client.ts; gov clouds set azuresynapse.us here.
            { name: 'LOOM_SYNAPSE_SQL_SUFFIX', value: loomSynapseSqlSuffix }
            { name: 'LOOM_POSTGRES_AAD_USER', value: loomPostgresAadUser }
            // Lakebase Postgres FQDN — set when postgres is deployed (empty →
            // the svc-postgres gate reads opt-in, and the vector store falls back
            // to Azure AI Search). #2755: this was previously never wired, so
            // even a deployed Lakebase server left LOOM_POSTGRES_HOST unset.
            { name: 'LOOM_POSTGRES_HOST', value: loomPostgresHost }
            // PostgreSQL Entra-auth cloud portability (read by postgres-flex-client.ts).
            // Commercial / GCC use the Microsoft-documented OSS RDBMS scope
            // (ossrdbms-aad.database.windows.net — the .azure.com variant is not a
            // registered first-party app in some tenants → AADSTS500011 at token time,
            // breaking Postgres AAD connections incl. mirroring + Weave; verified live).
            // GCC-High / IL5 (Azure US Government) use the US-Gov scope + .usgovcloudapi.net.
            { name: 'LOOM_POSTGRES_AAD_SCOPE', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://ossrdbms-aad.database.usgovcloudapi.net/.default' : 'https://ossrdbms-aad.database.windows.net/.default' }
            { name: 'LOOM_POSTGRES_HOST_SUFFIX', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'postgres.database.usgovcloudapi.net' : 'postgres.database.azure.com' }
            // Weave (Semantic Ontology) graph store — object/link/action instance
            // write-back over Apache AGE (lib/azure/weave-ontology-store.ts).
            //
            // #3371 — PRODUCED BY THE DEPLOY ON EVERY TOPOLOGY. These were
            // `loomWeavePgFqdn` etc. verbatim, and the orchestrator only ever
            // computed a non-empty value on `topology='single-sub'` — which NO
            // shipped .bicepparam uses. Now: bind the DLZ-supplied server when the
            // orchestrator gave us one, otherwise the admin-plane server this
            // module deploys (weavePgLocalActive). Empty only when an admin sets
            // loomBackends.weaveOntology='disabled' — the documented opt-out,
            // which still honest-gates the Ontology editor cleanly.
            { name: 'LOOM_WEAVE_PG_FQDN', value: weavePgLocalActive ? weavePg!.outputs.weavePgFqdn : loomWeavePgFqdn }
            // The DB + graph names are module literals ('loom-weave' /
            // 'loom_ontology'), NOT optional: weave-ontology-store.ts has no
            // default for either, so a bound FQDN with a blank database is a
            // connection to nowhere. The database name comes from the module
            // output; the graph name is the literal the post-deploy bootstrap
            // creates with SELECT create_graph(), mirroring main.bicep.
            { name: 'LOOM_WEAVE_PG_DATABASE', value: weavePgLocalActive ? weavePg!.outputs.weavePgDatabase : loomWeavePgDatabase }
            { name: 'LOOM_WEAVE_GRAPH', value: weavePgLocalActive ? 'loom_ontology' : loomWeaveGraph }
            // #3372 — pgvector host. pgvector-client.ts:74 and
            // feature-store-client.ts:130 BOTH resolve their host as
            // `LOOM_PGVECTOR_HOST || LOOM_POSTGRES_HOST || ''`, so the honest
            // statement of the old defect is not "LOOM_PGVECTOR_HOST was unset" —
            // the code has a designed fallback — it is that BOTH sides of that
            // fallback were empty on every shipped param file. LOOM_POSTGRES_HOST
            // (above) carries the same `useSingleDlz` cliff, and the Lakebase
            // module that would have set it is explicitly standalone/opt-in.
            //
            // The Weave server above IS a PG flexible server in the estate and
            // now allowlists VECTOR alongside AGE, so it satisfies pgvector with
            // no second metered resource. When a DLZ supplied the Weave server we
            // point at that one; when Lakebase IS deployed, loomPostgresHost is
            // set and the client's own fallback still prefers this explicit value
            // — which is correct, because this is the server with VECTOR
            // allowlisted.
            { name: 'LOOM_PGVECTOR_HOST', value: weavePgLocalActive ? weavePg!.outputs.weavePgFqdn : loomWeavePgFqdn }
            { name: 'LOOM_KEY_VAULT_URI', value: keyvault.outputs.keyVaultUri }
            // F14 Customer-Managed Keys — the ARM resource id of the admin-plane
            // Key Vault (scopes the KV Crypto role check) and the Console UAMI
            // resource id used as the storage account's CMK encryption identity.
            { name: 'LOOM_KEY_VAULT_ID', value: keyvault.outputs.keyVaultId }
            { name: 'LOOM_UAMI_RESOURCE_ID', value: identity.outputs.uamiConsoleId }
            // MCP browse-catalog + deploy wizard (External MCP Tools). The deploy
            // route provisions a catalog MCP server as an INTERNAL Container App in
            // this CAE, wires per-field Key Vault secrets, and registers it for
            // Copilot. caeId/caeDefaultDomain are '' on the AKS sovereign boundary
            // (GCC-High / IL5) — the route then surfaces an honest gate. The MCP
            // identity (uami-loom-secret-reader) resolves the deployed app's KV secrets
            // (granted "Key Vault Secrets User" by keyvault.bicep secretReaderPrincipalId);
            // the Console UAMI gets "Managed Identity Operator" (mcp-catalog-rbac)
            // so it can assign that identity to the new app.
            { name: 'LOOM_ACA_ENV_ID', value: containerPlatformModule.outputs.caeId }
            { name: 'LOOM_ACA_ENV_DOMAIN', value: containerPlatformModule.outputs.caeDefaultDomain }
            { name: 'LOOM_MCP_CATALOG_UAMI_ID', value: identity.outputs.uamiSecretReaderId }
            // Resolves the key vault secrets of hosted apps; their code cannot use it.
            { name: 'LOOM_SECRET_READER_UAMI_ID', value: identity.outputs.uamiSecretReaderId }
            // The identity of the dbt and transform runners, added to the SQL pool on first use.
            { name: 'LOOM_RUNNER_UAMI_NAME', value: identity.outputs.uamiRunnerName }
            { name: 'LOOM_SPARK_UAMI_CLIENT_ID', value: identity.outputs.uamiSparkClientId }
            // Loom App Runtime (DBX-1) — Databricks-Apps-class hosted apps. The
            // build/deploy BFF (app/api/items/loom-app-runtime/[id]/*) runs an
            // ACR quick-build (Console UAMI Contributor covers scheduleRun +
            // push) then PUTs an autoscale-to-zero, Entra-gated Container App
            // into the SAME managed environment. LOOM_APPS_UAMI_ID is the app
            // identity (uami-loom-apps) — it holds AcrPull on the Loom ACR (grant
            // below) so the app pulls its private image, and no key vault role. Wired only on the
            // Container Apps boundary; on AKS the runtime honest-gates. Empty CAE
            // → the editor's honest infra MessageBar. LOOM_APPS_RUNTIME_ENABLED
            // is the deployment-wide kill switch (default 'true', opt-out; the
            // tenant-settings toggle apps.runtimeEnabled is the no-redeploy flip).
            { name: 'LOOM_APPS_CAE_ID', value: (containerPlatform == 'containerApps' && deployAppsEnabled) ? containerPlatformModule.outputs.caeId : '' }
            { name: 'LOOM_APPS_ACR_LOGIN_SERVER', value: (containerPlatform == 'containerApps' && deployAppsEnabled) ? registry.outputs.acrLoginServer : '' }
            { name: 'LOOM_APPS_UAMI_ID', value: identity.outputs.uamiAppsId }
            { name: 'LOOM_APPS_RUNTIME_ENABLED', value: 'true' }
            // Built-in MCP tool server (azure-functions/mcp-server) /api/mcp
            // endpoint. The admin → External MCP Tools "Built-in server" card +
            // GET /api/admin/mcp-servers/builtin read this for one-click
            // registration. builtinMcpUrl is the deployed Function endpoint when
            // loomBuiltinMcpActive (default-on once the Function code is
            // published) and '' otherwise → the card honest-gates naming this
            // var + the builtin-mcp.bicep module. (PR #1413 computed/output this
            // value but never bound it to the console env — fixed here so a clean
            // deploy self-registers the built-in server.)
            { name: 'LOOM_BUILTIN_MCP_URL', value: builtinMcpUrl }
            // F4: schedule-time pipeline parameter overrides. KV defaults to the
            // admin-plane vault (Console UAMI already has Secrets Officer there);
            // point at a separate vault by overriding loomParamKeyVaultUri and
            // granting the Console identity "Key Vault Secrets User" on it.
            { name: 'LOOM_PARAM_KEYVAULT', value: !empty(loomParamKeyVaultUri) ? loomParamKeyVaultUri : keyvault.outputs.keyVaultUri }
            // External-source shortcut credentials (S3/GCS/SAS/Synapse-Link). KV
            // defaults to the admin-plane vault (Console UAMI has Secrets Officer);
            // override loomShortcutKeyVaultUri to isolate them in a dedicated vault
            // (keep it the same vault the shortcut engine binding reads).
            { name: 'LOOM_SHORTCUT_KEYVAULT', value: !empty(loomShortcutKeyVaultUri) ? loomShortcutKeyVaultUri : keyvault.outputs.keyVaultUri }
            // Eventstream MQTT/Kafka mTLS certs (CA + client cert PEM objects).
            // Defaults to the admin-plane vault; the Console UAMI is granted
            // "Key Vault Certificate User" on it (see keyvault.bicep). Override to
            // isolate streaming certs in a dedicated vault (grant the role there).
            { name: 'LOOM_EVENTSTREAM_CERT_VAULT', value: !empty(loomEventstreamCertKeyVaultUri) ? loomEventstreamCertKeyVaultUri : keyvault.outputs.keyVaultUri }
            // Git integration (commit / pull / sync). PATs are stored in the
            // admin-plane vault above (Console UAMI has Secrets Officer) under
            // `<LOOM_GIT_PAT_KV_PREFIX>-<workspaceId>`. ADO/GitHub host overrides
            // are only needed for on-prem ADO Server / GitHub Enterprise Server
            // (GCC-High/IL5/DoD); commercial+GCC leave them empty.
            { name: 'LOOM_ADO_HOST', value: loomAdoHost }
            { name: 'LOOM_GITHUB_HOST', value: loomGitHubHost }
            { name: 'LOOM_GIT_PAT_KV_PREFIX', value: loomGitPatKvPrefix }
            // App Configuration source for parameter overrides. Empty disables
            // the App Config path; set to an App Configuration endpoint and grant
            // the Console identity "App Configuration Data Reader" to enable.
            { name: 'LOOM_PARAM_APPCONFIG', value: loomParamAppConfigEndpoint }
            { name: 'LOOM_ADF_NAME', value: effAdfName }
            // The alias, delivered ON THE CONSOLE APP rather than only by the
            // DLZ env script (#3513). adf-client's adfName() reads
            // LOOM_ADF_NAME first and LOOM_ADF_FACTORY second, so once the
            // console READS the alias the deploy has to SET it here —
            // hub-console-dlz-env.bicep:228 writes both spellings, but that is a
            // different delivery path and check-env-sync measures what lands in
            // loom-console's own apps[] env. Same value by construction: an
            // alias that could resolve to a different factory than its canonical
            // is worse than no alias.
            { name: 'LOOM_ADF_FACTORY', value: effAdfName }
            { name: 'LOOM_ADF_RG', value: effAdfRg }
            { name: 'LOOM_ADF_SUB', value: byoAdfSub }
            // Public Console base URL baked into the materialized-lake-view
            // "Refresh materialized lake view" ADF pipeline's callback activity.
            // Empty = the refresh route derives the origin from the request.
            { name: 'LOOM_CONSOLE_BASE_URL', value: loomConsoleBaseUrl }
            // Opt-in Azure Analysis Services semantic layer — backs the
            // semantic-model "Get data" (Power Query M) ingest refresh phase.
            // Empty values honestly gate the AAS phase (Delta still lands; query
            // via Synapse Serverless). Unavailable in Government clouds.
            // LOOM_AAS_* are emitted EXACTLY ONCE (here) from effective-* vars —
            // aasServer (aas-server.bicep) is the single AAS server owner and the
            // former duplicate/conflicting emissions collapsed here (rel-T31/B7).
            { name: 'LOOM_AAS_SERVER', value: effectiveAasServer }
            { name: 'LOOM_AAS_ENDPOINT', value: effectiveAasEndpoint }
            { name: 'LOOM_AAS_MODEL', value: effectiveAasModel }
            { name: 'LOOM_AAS_DATABASE', value: effectiveAasDatabase }
            // Mirroring linked-service bindings. Only ONE of these is a genuine
            // prerequisite, and only for the ADF CDC engine:
            //   LOOM_MIRROR_SOURCE_LINKED_SERVICE — an arbitrary relational
            //     connector (SQL Server via a SHIR, Oracle via the on-prem
            //     gateway, BigQuery with a service-account key). Its credentials
            //     and network path are the operator's, so Loom cannot build it.
            //     Unset = the built-in snapshot engine runs (still Azure-native).
            //   LOOM_MIRROR_ADLS_LINKED_SERVICE — an OVERRIDE. Unset (every
            //     shipped estate) = Loom auto-creates `loom_mirror_sink_adls`
            //     from LOOM_BRONZE_URL with factory-MI auth.
            //   LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE — an OVERRIDE. Unset = Loom
            //     builds the SnowflakeV2 linked service from the mirror's Loom
            //     Connection (snowflake-adf.ensureSnowflakeBinding).
            // Both overrides exist for brownfield estates with hand-tuned linked
            // services Loom must not clobber; neither is required to mirror.
            { name: 'LOOM_MIRROR_SOURCE_LINKED_SERVICE', value: loomMirrorSourceLinkedService }
            { name: 'LOOM_MIRROR_ADLS_LINKED_SERVICE', value: loomMirrorAdlsLinkedService }
            { name: 'LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE', value: loomMirrorSnowflakeLinkedService }
            { name: 'LOOM_MIRROR_COPY_CADENCE', value: loomMirrorCopyCadence }
            // Snowflake mirror staging (#4083). Snowflake's COPY INTO unload can
            // only write to an Azure *Blob* endpoint, so a Snowflake mirror is
            // physically incapable of moving a row into the Gen2 lake without an
            // interim Blob hop — ADF rejects the payload up front otherwise.
            //
            // The ACCOUNT is deployed by modules/landing-zone/mirror-staging.bicep
            // and named here by the same deterministic expression (the DLZ
            // deploys after this module, so its outputs are not readable here).
            // The LINKED SERVICE is bound by the Console at mirror-Start, not by
            // bicep: it must carry a SAS, and every SAS bicep can mint requires
            // allowSharedKeyAccess=true, which this estate's Azure Policy denies.
            // The Console mints an Entra user-delegation SAS instead — no account
            // key exists to leak. Its NAME is fixed by convention so the console
            // and the factory agree without the operator wiring anything
            // (auto-bind-by-default.md §5).
            { name: 'LOOM_MIRROR_STAGING_ACCOUNT', value: loomMirrorStagingAccount }
            { name: 'LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE', value: empty(loomMirrorStagingAccount) ? '' : 'loom_mirror_staging_blob' }
            // Semantic-model tabular backend (Semantic Link read — the tabular_*
            // Copilot tools). Default "loom-native" = Cosmos model metadata +
            // Synapse SQL DAX eval, NO Power BI / Fabric. "analysis-services"
            // opts into an Azure Analysis Services XMLA backend (loomAasServer
            // required; Commercial/GCC only — AAS is not in Azure Government).
            { name: 'LOOM_SEMANTIC_BACKEND', value: loomSemanticBackend }
            // Approval activity (F25) - Consumption Logic App + O365 approval
            // email backing the pipeline editor's Approval activity. Empty name
            // -> the approval-logicapp route returns an honest 503 naming the
            // bicep module + env var (no Fabric / Power Automate dependency).
            { name: 'LOOM_APPROVAL_LOGIC_APP_NAME', value: loomApprovalLogicAppName }
            { name: 'LOOM_APPROVAL_LOGIC_APP_RG', value: !empty(loomApprovalLogicAppRg) ? loomApprovalLogicAppRg : loomDlzRg }
            // audit-T13: optional shared secret guarding the Plan approval
            // callback (/api/items/plan/<id>/approval-callback). Empty = open.
            { name: 'LOOM_APPROVAL_CALLBACK_SECRET', value: loomApprovalCallbackSecret }
            // audit-T64: Plan (preview) EPM/CPM writeback store. Azure SQL DB
            // receiving planning-sheet cell writeback (dbo.loom_plan_cells).
            // Empty -> planning cells persist to Cosmos (always works) and the
            // Plan editor surfaces an honest "set LOOM_PLAN_BACKING_SQL_*" gate.
            // Azure-native parity of Fabric's auto-provisioned Fabric SQL DB —
            // no Microsoft Fabric dependency.
            { name: 'LOOM_PLAN_BACKING_SQL_SERVER', value: loomPlanBackingSqlServer }
            { name: 'LOOM_PLAN_BACKING_SQL_DATABASE', value: loomPlanBackingSqlDatabase }
            // Report subscriptions (scheduled report export + email). Non-empty
            // only when the delivery runtime is actually deployed — the
            // subscriptions BFF surfaces an honest delivery gate to the editor
            // until BOTH the runtime and the delivery Logic App are live.
            // B-FN C3 (2026-08-06): the value is the Container App JOB NAME
            // (loom-report-subscriptions), not a Function site name. The env var
            // KEEPS its historical name because the BFF route, the
            // svc-report-subscriptions env-check, and post-deploy bootstrap all
            // read it; it is a presence flag, and nothing dereferences it as a
            // hostname. No Fabric / Power Automate dependency.
            { name: 'LOOM_REPORT_SUBSCRIPTIONS_FUNCTION', value: reportSubscriptionsActive ? reportSubscriptions.outputs.jobName : '' }
            { name: 'LOOM_SUBSCRIPTION_LOGIC_APP_NAME', value: reportSubscriptionsEnabled ? loomSubscriptionLogicAppName : '' }
            // Copy Job (F14) — watermark control table address. When the server
            // is unset, incremental copy surfaces an honest-gate MessageBar and
            // full copy still works; see data/copy-job-control.bicep.
            { name: 'LOOM_COPYJOB_CONTROL_SQL_SERVER', value: loomCopyJobControlSqlServer }
            { name: 'LOOM_COPYJOB_CONTROL_SQL_DB', value: loomCopyJobControlSqlDb }
            // HDInsight pipeline activities (Hive/Spark/MapReduce/Streaming) —
            // names the AzureHDInsight linked service in the factory. Exposed
            // both server-side and as NEXT_PUBLIC_* so activity-catalog.ts can
            // pre-fill the cluster reference for new activities. Empty leaves
            // the four activities honest-gated (MessageBar names this var).
            { name: 'LOOM_HDINSIGHT_LINKED_SERVICE', value: loomHdinsightLinkedService }
            { name: 'NEXT_PUBLIC_LOOM_HDINSIGHT_LINKED_SERVICE', value: loomHdinsightLinkedService }
            { name: 'LOOM_SHIR_VMSS_NAME', value: deShirEnabled ? loomShirVmssName : '' }
            // Shared admin-zone Purview SHIR VMSS — the BFF scales this 0→N
            // before a Purview scan that uses the self-hosted IR, and the
            // idle-stop workflow scales it back to 0. It lives in the admin RG
            // (LOOM_ADMIN_RG), NOT the DLZ — a Purview SHIR can't share a
            // machine with the ADF SHIR. Empty disables the surface (honest gate).
            // #4243 — the NAME now comes from the module's own OUTPUT, never the
            // `loomPurviewShirVmssName` param: the param could (and on the live
            // estate did) name a VMSS the deploy never created, handing the
            // estate-pause manifest a guaranteed-404 resource. The output exists
            // only when the module deployed, so name and resource cannot drift.
            { name: 'LOOM_PURVIEW_SHIR_VMSS_NAME', value: purviewShirDeployed ? purviewShir!.outputs.vmssName : loomPurviewShirVmssName }
            // #4243 — its coordinates, produced BY the deploy (auto-bind §5):
            // purview-shir.bicep deploys into this template's own RG in this
            // template's own subscription. Empty when the module did not deploy,
            // so the estate-pause manifest falls through to the DLZ ADF SHIR's
            // coordinates (LOOM_DLZ_RG / LOOM_DLZ_SUBSCRIPTION_ID) instead of
            // composing the Purview name with the DLZ home — the exact
            // mismatched-coordinates 404 measured in #4243.
            { name: 'LOOM_PURVIEW_SHIR_RG', value: purviewShirDeployed ? resourceGroup().name : '' }
            { name: 'LOOM_SHIR_SUB', value: purviewShirDeployed ? subscription().subscriptionId : '' }
            // Capacity & compute → Scale & manage drawer → AKS node-pool scaling.
            // Only populated on the AKS container platform (GCC-High / IL5); on
            // Commercial / GCC these are empty and the drawer's AKS section
            // honest-gates (503). LOOM_AKS_RG defaults to this admin RG (where the
            // AKS cluster lives) — aks-arm-client.ts reads both + LOOM_SUBSCRIPTION_ID.
            { name: 'LOOM_AKS_CLUSTER_NAME', value: containerPlatform == 'aks' ? containerPlatformModule.outputs.aksName : '' }
            { name: 'LOOM_AKS_RG', value: containerPlatform == 'aks' ? resourceGroup().name : '' }
            // Runtime configuration (/admin/env-config) Save on the AKS path uses
            // aks-arm-client.ts:updateAksDeploymentEnv (Run Command → kubectl set
            // env on the loom-console Deployment). Namespace the Console workload
            // lives in (app-deployments.bicep manifest omits one → 'default').
            { name: 'LOOM_AKS_NAMESPACE', value: containerPlatform == 'aks' ? 'default' : '' }
            // Azure-native Activator (lib/azure/activator-monitor.ts) creates
            // Microsoft.Insights/scheduledQueryRules + action groups here. Defaults
            // to THIS admin RG — the same RG where monitoring.bicep grants the
            // Console UAMI "Monitoring Contributor" (749f88ad…). Override to land
            // alerts elsewhere AND grant the role on that RG.
            { name: 'LOOM_ALERT_RG', value: !empty(loomAlertRg) ? loomAlertRg : resourceGroup().name }
            // Region stamped into the scheduledQueryRule + actionGroup ARM bodies.
            // Defaults to the deployment location so Gov (usgov*) deployments do
            // NOT fall back to the Commercial 'eastus' default in monitor-client.ts.
            { name: 'LOOM_ALERT_LOCATION', value: location }
            // The ONE shared derived alert var (loom-next-level rev-2 alert
            // standard): the ARM id of monitoring-default-alerts.bicep's
            // defaultActionGroup (loom-default-alerts). Consumed by S1
            // secret-expiry + V1 synthetic journeys and later by DR4/C3/A11/O1
            // — one action group, no per-item groups, no parallel Logic Apps.
            // Empty when the default alert set is skipped
            // (svc-alert-action-group shows the honest gate).
            { name: 'LOOM_ALERT_ACTION_GROUP_ID', value: defaultAlerts.outputs.actionGroupId }
            // Secret-expiry outer warning threshold (60/30/7 bands; S1).
            { name: 'LOOM_SECRET_EXPIRY_WARN_DAYS', value: string(secretExpiryWarnDays) }
            // V1 synthetic-journey monitor (observabilityConfig bag). The Journeys
            // tab + /api/admin/synthetic-runs read run artifacts from this Blob
            // location (uat-runs/synthetic/<runId>/); the loom-uat + synthetic
            // ACA jobs upload to the same account/container.
            //
            // ROUND-2 FIX (#2641): this used to read `loomStorageAccount` — the
            // DLZ lake — which is EMPTY on every shipped parameter file (all pin
            // topology='tenant', and main.bicep only derives a DLZ account name
            // for topology='single-sub'). The gate was therefore RED on every
            // from-scratch install in both clouds, and the `uat-results`
            // container did not exist either (landing-zone/storage.bicep is not
            // deployed in tenant topology). Both env vars now come from
            // uat-results-storage.bicep, which deploys with the ADMIN PLANE in
            // every topology and CREATES the container it names.
            { name: 'LOOM_SYNTHETIC_MONITOR_ENABLED', value: string(syntheticMonitorEnabled) }
            { name: 'LOOM_UAT_RESULTS_ACCOUNT', value: uatResultsStoreActive ? uatResultsStore!.outputs.accountName : '' }
            { name: 'LOOM_UAT_RESULTS_CONTAINER', value: uatResultsStoreActive ? uatResultsStore!.outputs.resultsContainerName : '' }
            // ARM scope override for sovereign clouds (GCC-High / IL5). The ARM
            // endpoint itself is emitted once above (effectiveArmEndpoint).
            { name: 'LOOM_ARM_SCOPE', value: loomArmScope }
            // Stream Analytics — defaults to LOOM_DLZ_RG / LOOM_SUBSCRIPTION_ID
            // when blank (see lib/azure/stream-analytics-client.ts). Override
            // when ASA lives in a different RG / sub than the DLZ.
            { name: 'LOOM_ASA_RG', value: loomAsaRg }
            { name: 'LOOM_ASA_SUB', value: loomAsaSub }
            { name: 'LOOM_ASA_TEST_WRITE_URI', value: loomAsaTestWriteUri }
            { name: 'NEXT_PUBLIC_LOOM_ASA_JOB_NAME', value: loomAsaJobName }
            // Region for ASA jobs the Eventstream canvas provisions on demand.
            { name: 'LOOM_ASA_LOCATION', value: loomAsaLocation }
            // Event Hubs namespace navigator (Eventstream editor left pane) —
            // defaults RG/sub to LOOM_DLZ_RG / LOOM_SUBSCRIPTION_ID when unset.
            { name: 'LOOM_EVENTHUB_NAMESPACE', value: effEventHubNamespace }
            { name: 'LOOM_EVENTHUB_SPILL_NAMESPACES', value: effEventHubSpillNamespaces }
            { name: 'LOOM_EH_SCHEMA_GROUP', value: loomEhSchemaGroup }
            { name: 'LOOM_EVENTHUB_RG', value: effEventHubRg }
            { name: 'LOOM_EVENTHUB_SUB', value: byoEventHubSub }
            // Service Bus namespace navigator (service-bus-namespace item: queues
            // + topics). Empty namespace → the editor honest-gates. RG/SUB default
            // to the DLZ RG / deployment sub (the servicebus-client also falls back
            // to LOOM_DLZ_RG / LOOM_SUBSCRIPTION_ID). Provisioned by
            // modules/landing-zone/servicebus.bicep.
            { name: 'LOOM_SERVICEBUS_NAMESPACE', value: loomServiceBusNamespace }
            { name: 'LOOM_SERVICEBUS_RG', value: effServiceBusRg }
            { name: 'LOOM_SERVICEBUS_SUB', value: effServiceBusSub }
            // Event Hubs Data Explorer "View / Peek events" (AMQP receive). The
            // @azure/event-hubs SDK is bundled in the Console image (package.json)
            // and loaded lazily only on the receive path; default-on (opt-out) so
            // portal-parity View works day-one. The Console UAMI's "Azure Event
            // Hubs Data Owner" (already granted on the namespace) covers receive.
            { name: 'LOOM_EVENTHUB_RECEIVE_ENABLED', value: loomEventHubReceiveEnabled ? '1' : '0' }
            // Business Events publishing surface (/business-events) — Event Grid
            // custom-topic channel + durable Event Hub channel + governed
            // event-type registry (Cosmos). The Event Grid sub/RG default to the
            // deployment sub / DLZ RG when empty (eventgridTopicsConfigGate).
            { name: 'LOOM_EVENTGRID_RG', value: effEventGridRg }
            { name: 'LOOM_EVENTGRID_SUB', value: effEventGridSub }
            { name: 'LOOM_EVENTGRID_BUSINESS_TOPIC', value: loomEventGridBusinessTopic }
            { name: 'LOOM_EVENTHUB_BUSINESS_HUB', value: loomEventHubBusinessHub }
            { name: 'LOOM_BUSINESS_EVENTS_CONTAINER', value: loomBusinessEventsContainer }
            // Capture form pre-fill (Event Hubs navigator "Configure capture"
            // panel). Optional — empty leaves the form blank. Capture is
            // configured per-hub at runtime; these only seed the destination.
            // The Console UAMI needs Storage Blob Data Contributor on the
            // target storage account for Capture writes (documented in
            // modules/landing-zone/eventhubs.bicep).
            { name: 'LOOM_EVENTHUB_CAPTURE_STORAGE_ID', value: loomEventHubCaptureStorageId }
            { name: 'LOOM_EVENTHUB_CAPTURE_CONTAINER', value: loomEventHubCaptureContainer }
            // RTI hub catalog (/rti-hub -> GET /api/rti-hub) - additional
            // subscription ids (comma-separated) to include in the Azure
            // Resource Graph stream discovery alongside LOOM_SUBSCRIPTION_ID.
            // Empty = discover the deployment subscription only. The Console
            // UAMI needs Reader at each subscription's scope (granted at sub
            // scope in platform/fiab/bicep/main.bicep).
            { name: 'LOOM_EXTRA_SUBSCRIPTIONS', value: loomExtraSubscriptions }
            { name: 'LOOM_IOT_HUB_RESOURCE_ID', value: loomIotHubResourceId }
            // Full ARM resource id of the Event Hubs namespace — consumed by the
            // eventhouse ingest route (ADX → Event Hub data connection, Get-Data
            // wizard) AND the workspace-monitoring provisioner (LAW→EH→ADX live
            // feed). An explicit workspaceMonitorEventHubNamespaceId override wins;
            // otherwise derived from the navigator namespace/RG/sub (DLZ fallback).
            { name: 'LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID', value: !empty(workspaceMonitorEventHubNamespaceId) ? workspaceMonitorEventHubNamespaceId : (empty(effEventHubNamespace) ? '' : '/subscriptions/${byoEventHubSub}/resourceGroups/${effEventHubRg}/providers/Microsoft.EventHub/namespaces/${effEventHubNamespace}') }
            // (LOOM_ARM_ENDPOINT for eventhubs-client / eventhouse ingest+preview /
            // adf / azure-sql is emitted once above from effectiveArmEndpoint.)
            // ----------------------------------------------------------------
            // Service-navigator control-plane wiring (parity program #209).
            // Each editor's left-pane navigator (ADF Studio-style) reads these
            // to target the real Azure resource. When the backing resource is
            // not deployed (its *Enabled flag is false) the value is '' and the
            // navigator renders its honest config-gate MessageBar — never a fake.
            // ----------------------------------------------------------------
            // Databricks navigator (jobs/clusters/notebooks/SQL warehouses). The
            // singular hostname is what databricks-client.ts reads; the real
            // value embeds a non-deterministic workspace id so it is patched
            // post-deploy from the DLZ workspaceUrl (see loomDatabricksHostname).
            { name: 'LOOM_DATABRICKS_HOSTNAME', value: effDatabricksHostname }
            // The same hostname also backs the workspace Spark / compute
            // configuration surface (Settings → Spark compute; F13) — instance
            // pools, runtime, environment libraries, and job defaults. No extra
            // env var is required; the only one-time admin action is granting the
            // Console UAMI the Databricks "Allow pool creation" entitlement
            // (see docs/fiab/v3-tenant-bootstrap.md#spark-compute-pool-entitlement).
            // Optional warehouse pin for lakehouse liquid-clustering DDL
            // (ALTER TABLE … CLUSTER BY). Blank → route auto-selects the first
            // RUNNING SQL Warehouse.
            { name: 'LOOM_DATABRICKS_SQL_WAREHOUSE_ID', value: loomDatabricksSqlWarehouseId }
            // Shared all-purpose cluster (#5621). Bicep-owned so a full redeploy keeps it
            // instead of dropping an out-of-band `az containerapp update` value. Blank
            // -> the Console discovers/creates 'loom-notebook-default' by name.
            // Autotermination of the shared clusters: 30 min idle (policy range 10-120).
            { name: 'LOOM_DATABRICKS_CLUSTER_ID', value: loomDatabricksClusterId }
            // dbt visual builder (audit-t144) Synapse/Fabric execution runtime.
            // The dbt-job item's Databricks target runs natively as a Databricks
            // Job dbt_task (no extra infra). The Synapse / opt-in Fabric targets
            // have no native dbt task, so they POST to the loom-dbt-runner
            // Container App. Empty → the editor surfaces an honest gate naming
            // this var; the Databricks target still works.
            { name: 'LOOM_DBT_RUNNER_URL', value: dbtRunnerActive ? dbtRunner!.outputs.dbtRunnerInternalEndpoint : '' }
            // N4 — the dual-engine (dbt + SQLMesh) transformation runtime behind
            // the `transformation-project` item: plan / apply / run / diff /
            // environments. Empty → the item still authors, generates project
            // files, and renders the model DAG; only the plan/apply/run calls
            // honest-gate on this var (gate svc-transform-runner, with a Fix-it).
            { name: 'LOOM_TRANSFORM_RUNNER_URL', value: transformRunnerActive ? transformRunner!.outputs.transformRunnerInternalEndpoint : '' }
            // N1 — the Apache Iceberg REST Catalog that makes external-engine
            // federation real. DEFAULT-ON: iceberg-catalog-aca.bicep is deployed
            // in this same pass, so the value is produced BY THE DEPLOY rather
            // than left as a "set LOOM_ICEBERG_CATALOG_URL" instruction
            // (auto-bind-by-default.md §5). Empty only on an explicit
            // loomBackends.icebergCatalog='disabled' opt-out or a
            // non-Container-Apps boundary, in which case the lakehouse Interop
            // tab still writes Delta<->Iceberg dual metadata into the lake and
            // every catalog surface honest-gates with a Fix-it.
            { name: 'LOOM_ICEBERG_CATALOG_URL', value: icebergCatalogUrl }
            // LHDS W1-7 — Console wiring for the health-tenant item and its four
            // gates (health-control-plane / -stamp-capacity / -gov-image-gate /
            // -lakehouse-isolation). Sourced from observabilityConfig.health*;
            // empty = health not deployed (neutral opt-in, not an error).
            { name: 'LOOM_HEALTH_CP_URL', value: observabilityConfig.?healthCpUrl ?? '' }
            { name: 'LOOM_HEALTH_CP_AUDIENCE', value: observabilityConfig.?healthCpAudience ?? '' }
            { name: 'LOOM_HEALTH_DEFAULT_STAMP_ID', value: observabilityConfig.?healthDefaultStampId ?? '' }
            { name: 'LOOM_HEALTH_GOV_STAMP_ID', value: observabilityConfig.?healthGovStampId ?? '' }
            { name: 'LOOM_HEALTH_GOV_IMAGE_ATTESTATION', value: observabilityConfig.?healthGovImageAttestation ?? '' }
            { name: 'LOOM_HEALTH_LAKEHOUSE_ISOLATION', value: observabilityConfig.?healthLakehouseIsolation ?? '' }
            // #3339 fix 1 — the Entra audience the BFF mints its SUBJECT token
            // against before the RFC 8693 exchange at the catalog
            // (lib/azure/iceberg-catalog-client.ts `resolveIcebergAuth`).
            //
            // NOTHING set this var, on any estate, ever: check-env-sync.mjs
            // allowlisted it as a "runtime-only knob" and no bicep emitted it,
            // so the client always took its documented fallback,
            // `api://<LOOM_MSAL_CLIENT_ID>/.default` — the interactive SIGN-IN
            // app. Emitting it here is what lets an estate move the catalog to a
            // DEDICATED registration with real appRoles without the client
            // silently guessing its way back to the sign-in app.
            //
            // Empty until a catalog is deployed AND an audience is pinnable, in
            // which case the client's fallback applies exactly as it does today
            // (an empty string is falsy in `resolveIcebergAuth`). Empty is not a
            // gate: the value the deploy could not establish is not asserted.
            { name: 'LOOM_ICEBERG_CATALOG_AUDIENCE', value: icebergConsoleAudience }
            // N8 lab 3 — the S3-compatible face over the governed lake. DEFAULT-ON
            // (#2682 / D16): the s3proxy Container App is deployed in this same
            // pass from the ACR-mirrored image, so the value is produced BY THE
            // DEPLOY rather than left as a "set LOOM_S3_GATEWAY_URL" instruction
            // (auto-bind-by-default.md §5). Empty on this lane only when no lake
            // is bound at admin-plane time (tenant topology) — the dlz-attach
            // pass then deploys the gateway and patches this same var onto the
            // running Console via hub-console-dlz-env.
            { name: 'LOOM_S3_GATEWAY_URL', value: s3GatewayActive ? s3Gateway!.outputs.internalEndpoint : '' }
            // N7e — the Federated SQL (Trino) engine behind SQL Lab. DEFAULT-ON:
            // data-plane/loom-trino-aca.bicep deploys a scale-to-zero,
            // internal-ingress single-node Trino, so this URL is wired by the
            // deploy itself and the gate svc-loom-trino clears day one. Empty
            // only when an operator sets loomBackends.trino='disabled' — SQL Lab
            // then keeps serving on DuckDB / Synapse Serverless and the engine
            // picker honest-gates the Trino option with a Fix-it.
            { name: 'LOOM_TRINO_URL', value: trinoEngineActive ? trinoEngine!.outputs.trinoInternalEndpoint : '' }
            // #2678: the engine enforces Entra bearer authorization.
            // LOOM_TRINO_AUDIENCE is the resource the Console's UAMI mints a
            // token for (trino-client.ts already reads it); LOOM_TRINO_AUTH_MODE
            // tells the BFF the DEPLOYED posture so a SEALED engine renders the
            // honest Fix-it gate instead of firing a query that will 401.
            //   entra    = enforced + audience pinned  -> queries run
            //   sealed   = enforced + sentinel audience -> honest gate
            //   disabled = explicit anonymous opt-out   -> failing env-check
            { name: 'LOOM_TRINO_AUTH_MODE', value: trinoEngineActive ? trinoAuthPosture : '' }
            { name: 'LOOM_TRINO_AUDIENCE', value: trinoEngineActive ? trinoConsoleAudience : '' }
            // #2678: the per-catalog grant table the BFF enforces
            // (trino-authz.ts). Built-in catalogs are for tenant admins;
            // external federation catalogs are deny-by-default and need a
            // grant here. Empty on a fresh install (no external catalog yet).
            { name: 'LOOM_TRINO_CATALOG_POLICY', value: trinoEngineActive ? trinoCatalogPolicy : '' }
            // #3012: the ONE Trino user every Loom principal is mapped onto
            // (trino-client.ts `sessionUser()`). The trino app already receives this
            // via loom-trino-aca.bicep, but the CONSOLE — which is what actually opens
            // the Trino session — never did, so it silently fell back to its hardcoded
            // 'loom-console' default and would diverge the moment an operator set a
            // different sessionUser on the engine. Caught by check-env-sync's new
            // per-app delivery assertion, which is the whole point of that check:
            // the name WAS present in bicep, just on the wrong app.
            { name: 'LOOM_TRINO_SESSION_USER', value: trinoEngineActive ? trinoEngine!.outputs.mappedSessionUser : '' }
            // LU-7 — the SAME engine-rules URL the loom-trino app is given. The
            // Console reads it for two things: it is the endpoint it SERVES (the
            // engine pulls from here), and its presence is how the BFF knows the
            // engine is being served a document that carries the impersonation
            // rule, so `X-Trino-User` may carry the signed-in principal and the
            // engine's own per-caller table rules can match
            // (lib/azure/trino-client.ts `trinoImpersonationEnabled()`). Empty →
            // the BFF keeps sending the mapped session user exactly as before.
            { name: 'LOOM_TRINO_POLICY_URL', value: trinoPolicyRulesUrl }
            // The dedicated pull secret. A secretRef, never a literal — and a
            // DIFFERENT value from LOOM_INTERNAL_TOKEN so a leak of one internal
            // trust path does not open the engine-rules endpoint.
            { name: 'LOOM_TRINO_POLICY_TOKEN', secretRef: 'loom-trino-policy-token' }
            // The audited opt-out for the impersonation half of LU-7. Emitted
            // (empty = on) rather than left unset so the posture is INSPECTABLE
            // on the running app: `az containerapp show` shows the value that
            // decides whether the engine sees the real caller, instead of the
            // absence of a var you would have to read the code to interpret.
            // Set to 'disabled' to keep sending the mapped session user while
            // the compiled rules still govern the deployment as a whole.
            { name: 'LOOM_TRINO_IMPERSONATION', value: string(loomBackends.?trinoImpersonation ?? '') }
            // Day-one OSS Apache Airflow host (rel-T86). The airflow-job item
            // drives the Airflow REST API (list/trigger DAGs, runs, task logs)
            // against this managed host by default — NO Fabric capacity / ADF
            // WOM environment. LOOM_AIRFLOW_ENDPOINT is the internal-ingress
            // webserver URL; _USERNAME/_PASSWORD are the Basic-auth credentials
            // (password via the loom-airflow-admin-password ACA secret below).
            // Empty endpoint → the editor renders + honest-gates naming this var
            // + admin-plane/airflow.bicep. A per-item BYO webserver URL overrides
            // this host (opt-in alternative). Provisioned by the `airflow` module.
            { name: 'LOOM_AIRFLOW_ENDPOINT', value: airflowHostActive ? airflow!.outputs.airflowInternalEndpoint : '' }
            { name: 'LOOM_AIRFLOW_USERNAME', value: airflowHostActive ? 'loom' : '' }
            { name: 'LOOM_AIRFLOW_PASSWORD', secretRef: 'loom-airflow-admin-password' }
            // Report-designer R/Python script visual (wave-4) — the sandboxed
            // executor the /api/report/script-visual BFF route POSTs the user's
            // R/Python code + dataset.csv to, getting back a static PNG (Power BI
            // R/Python-visual parity; the executor mirrors PBI's grouped/deduped
            // `dataset`, active-figure capture, row/script/time caps). Backed by
            // the internal-ingress loom-script-runner ACA app (script-runner-app
            // .bicep). Empty → the /script-visual BFF returns an honest 503 naming
            // THIS var + that bicep module; the rest of the report designer
            // (free-form canvas, native visuals, /query data E2E, Copilot) is
            // unaffected. Azure-native (ACA + the existing Synapse /query path);
            // no Fabric / Power BI service is required.
            { name: 'LOOM_SCRIPT_RUNNER_URL', value: scriptRunnerActive ? 'https://${scriptRunner!.outputs.fqdn}' : '' }
            // Data Wrangler pandas host (rel-T83). Internal FQDN of the
            // loom-wrangler-host Container App; the /api/notebook/wrangler BFF
            // honest-gates on this when unset (the panel still renders).
            { name: 'LOOM_WRANGLER_ENDPOINT', value: wranglerActive ? 'https://${wrangler!.outputs.fqdn}' : '' }
            // M1 estate-assessment reader (inbound-migration on-ramp). Internal
            // FQDN of the loom-migrate Container App, deployed DEFAULT-ON by this
            // template (data-plane/loom-migrate-aca.bicep) — a fresh push-button
            // deploy closes the `svc-loom-migrate` gate with no operator step.
            // Empty only when an admin opts out (loomBackends.loomMigrate =
            // 'disabled') or before the apps tier deploys, in which case
            // /admin/migrate renders fully with its honest Fix-it gate.
            //
            // BLAST-RADIUS: the value is CONSTRUCTED from the Container Apps
            // environment's defaultDomain rather than read from the the module
            // `fqdn` output ON PURPOSE. Reading the output makes ARM emit
            // `appDeployments dependsOn [... loomMigrate ...]`, which means a
            // loom-migrate image that is missing from a boundary's ACR stops
            // loom-console from deploying at all — a degraded feature would
            // become a Console outage (the exact failure the reviewer of #2639
            // called out for Gov). ACA's documented internal-ingress FQDN is
            // `<app>.internal.<env-default-domain>`
            // (learn.microsoft.com/azure/container-apps/connect-apps#container-app-location-fqdn),
            // verified byte-for-byte against the live centralus estate:
            // loom-migrate.internal.calmglacier-81a7635c.centralus.azurecontainerapps.io.
            // Same string, no dependency.
            { name: 'LOOM_MIGRATE_URL', value: loomMigrateActive ? 'https://loom-migrate.internal.${containerPlatformModule.outputs.caeDefaultDomain}' : '' }
            // N7a stateful streaming-SQL tier. `host:port` on the Postgres wire
            // (the client parses a bare host, host:port, or a postgres:// URL) —
            // NOT https, the ingress is TCP. Deployed DEFAULT-ON by this template
            // (data-plane/loom-risingwave-aca.bicep). This is the one tier that
            // cannot scale to zero (single-node MV state lives in process), so it
            // runs 1 replica at the smallest ACA-legal size; disclosed cost is in
            // the module header (plan against the ACTIVE rate, ~$150/mo/cloud —
            // a single-node engine running barriers/compaction does not stay under
            // the <0.01 vCPU idle-billing threshold). Empty only on admin opt-out
            // (loomBackends.risingwave = 'disabled') — the streaming-sql editor
            // then renders fully with its Fix-it gate and Azure Stream Analytics
            // still covers simple jobs.
            // Constructed, not read from `risingwave.outputs.pgWireEndpoint`, for
            // the same blast-radius reason as LOOM_MIGRATE_URL above. APP NAME and
            // exposed port: that is the address Container Apps documents for
            // internal TCP ingress from the same environment. The FQDN form is
            // documented for external TCP ingress only.
            // https://learn.microsoft.com/azure/container-apps/ingress-overview#tcp
            { name: 'LOOM_RISINGWAVE_URL', value: risingwaveActive ? 'loom-risingwave:4566' : '' }
            // ── LU (#2681) — Loom Unity, the Unity-Catalog-compatible OSS metastore ──
            // Deployed DEFAULT-ON by this template (compute/loom-unity-app.bicep +
            // its Entra-only Postgres store). Before this change LOOM_UNITY_URL was
            // emitted by NO bicep at all: the module was an out-of-band entrypoint
            // that only a manual gov-uc-purview-wire.yml dispatch ever invoked, so
            // a from-scratch estate had no catalog AND `svc-loom-unity-authz` —
            // scoped `appliesWhenPresent(LOOM_UNITY_URL)` — reported PASS for the
            // catalog that was not there.
            //
            // CONSTRUCTED, not read from `loomUnity!.outputs.fqdn`, for the same
            // blast-radius reason as LOOM_MIGRATE_URL / LOOM_RISINGWAVE_URL above:
            // reading the output makes ARM emit `appDeployments dependsOn
            // [... loom-unity ...]`, so a loom-unity image missing from a
            // boundary's ACR would stop loom-console from deploying at all —
            // turning a degraded catalog into a Console outage. ACA's documented
            // internal-ingress FQDN is `<app>.internal.<env-default-domain>`.
            { name: 'LOOM_UNITY_URL', value: loomUnityActive ? 'https://loom-unity.internal.${containerPlatformModule.outputs.caeDefaultDomain}' : '' }
            // The Entra app registration the Console mints its bearer against —
            // the SAME confidential client as sign-in, so there is no second app
            // to register. Empty until an app registration exists (day-one
            // bicep-only deploy): the catalog then deploys SEALED rather than
            // anonymous, and csa-loom-post-deploy-bootstrap.yml re-runs this
            // module with the resolved id + wires these three vars.
            //
            // #3339 fix 1 — these now read unityAudienceClientId, which IS
            // effectiveMsalClientId until an estate pins
            // loomBackends.unityAudienceClientId. They are held in lockstep with
            // the `entraClientId` the loom-unity module call receives: the
            // audience the Console mints against and the audience the catalog
            // accepts must be the same string by construction, never by
            // coincidence.
            { name: 'LOOM_UNITY_CLIENT_ID', value: loomUnityActive ? unityAudienceClientId : '' }
            { name: 'LOOM_UNITY_AUDIENCE', value: loomUnityActive && !empty(unityAudienceClientId) ? 'api://${unityAudienceClientId}/.default' : '' }
            // The posture DECLARATION the Console acts on. 'entra' matches the
            // server half pinned at the module call. It is a hard literal — the
            // values `anonymous` / `disabled` / `none` / `off` are in the
            // svc-loom-unity-authz `rejectValues` set precisely because #2643 was
            // an anonymous catalog whose gate was satisfied BY being anonymous,
            // so no code path here may emit one.
            { name: 'LOOM_UNITY_AUTH_MODE', value: loomUnityActive ? 'entra' : '' }
            // Backend selector. resolveUcBackend() auto-selects 'oss' whenever no
            // Databricks workspace is bound and LOOM_UNITY_URL is set, so
            // Commercial estates with Databricks keep using Databricks UC with no
            // pin at all. GCC-High / IL5 are pinned EXPLICITLY: Azure Databricks
            // exists on those boundaries but Unity Catalog does not, so a bound
            // workspace there would auto-select a backend with no endpoint. The
            // uc-backend.ts header has claimed this pin since LU-2; until now no
            // bicep actually emitted it.
            { name: 'LOOM_UC_BACKEND', value: loomUnityActive && (boundary == 'GCC-High' || boundary == 'IL5') ? 'oss' : '' }
            // ── Hyperscale band (HYP-16 cross-cutting platform) ──
            // Loom OneLake and Loom Capacity Broker are STILL standalone ACA apps
            // deployed out-of-band via compute/loom-{onelake,capacity-broker}-app
            // .bicep on the shared substrate from compute/hband-shared.bicep
            // (Redis Premium + dedicated least-privilege UAMIs). Their URLs are
            // emitted empty so a from-scratch deploy is COHERENT (env-sync guard
            // satisfied): unset → the console lib client honest-503 gates and
            // SILENTLY falls back to the existing per-item library path (OneLake)
            // or unthrottled job submission (Broker) — never a Fabric gate, never
            // a regression (no-fabric-dependency.md, default-ON/opt-out). After
            // deploying the standalone modules the operator sets the real values
            // here via /admin/env-config; LOOM_BROKER_REDIS is
            // <hband-redis-host>:6380 from hband-shared.
            //
            // WHY THESE TWO ARE NOT WIRED THE WAY LOOM_DIRECTLAKE_URL NOW IS —
            // measured for #3370, because "deployed out-of-band" reads like the
            // operator merely has to run something, and that is NOT the blocker.
            // THE IMAGES HAVE NO PRODUCER. Measured on this tree:
            //
            //   apps/loom-onelake/          EXISTS (8 files)
            //   apps/loom-capacity-broker/  EXISTS (17 files)
            //   build entries in .github/workflows for either image → 0
            //     (build-fiab-images-acr-tasks.yml's APPS matrix carries 13 apps
            //      and includes loom-directlake; it includes NEITHER of these.
            //      The only two workflow mentions of `loom-onelake` anywhere are
            //      prose comments about test coverage in fiab-console-ci.yml and
            //      loom-guardrails.yml — not build steps.)
            //
            // So the app source and the bicep module both exist while nothing
            // ever pushes an image. Turning these on today would create Container
            // Apps referencing `<acr>/loom-onelake:<tag>` and
            // `<acr>/loom-capacity-broker:<tag>` that cannot be pulled, failing
            // every revision with MANIFEST_UNKNOWN — the identical trap
            // params/gcc.bicepparam documents for deployAppsEnabled (#3078).
            // auto-bind-by-default.md §5 wants the value PRODUCED BY THE DEPLOY,
            // and that remains the target; the prerequisite is an image lane for
            // these two apps, which is tracked by #3370 and is not in this
            // change (it needs .github/workflows/**, owned elsewhere).
            //
            // NOTE compute/hband-shared.bicep has ZERO module invocations
            // repo-wide, so the shared Redis + UAMIs it declares are unreachable
            // too — same class as #3893. Wiring the URLs without it would also
            // leave LOOM_BROKER_REDIS with no ledger to point at.
            //
            // LOOM_DIRECTLAKE_URL IS NO LONGER ONE OF THEM (#3291). It was, and
            // that was the bug: the value was hard-coded '' here while the BFF's
            // 503 told the operator to deploy a bicep module no orchestrator
            // invoked, backed by an image no CI built. The service is now
            // deployed by THIS orchestrator (directLakeSvcActive, default-ON) and
            // the URL comes from the app module's own fqdn output — per
            // auto-bind-by-default.md §5 the value is PRODUCED BY THE DEPLOY.
            // Empty only when an admin sets loomBackends.directLake='disabled',
            // which is the documented opt-out and still honest-gates cleanly.
            { name: 'LOOM_ONELAKE_URL', value: '' }
            { name: 'LOOM_DIRECTLAKE_URL', value: directLakeSvcActive ? 'https://${loomDirectLake!.outputs.fqdn}' : '' }
            { name: 'LOOM_BROKER_URL', value: '' }
            { name: 'LOOM_BROKER_REDIS', value: '' }
            // ── #2642 — the PSR-5/6 SHARED result cache, AUTO-BOUND ──
            // Until this change LOOM_RESULT_CACHE_REDIS was emitted by NO bicep
            // at all, and the svc-redis-result-cache env-check told the operator
            // to "set LOOM_RESULT_CACHE_REDIS to the shared H-band Redis
            // endpoint … from compute/hband-shared.bicep" — a module that has
            // ZERO invocations repo-wide. auto-bind-by-default.md §5 is explicit
            // that a value the deploy could produce must not be a user step, and
            // an unreachable remediation is the defect, not an honest gate.
            //
            // Sovereign boundaries now get the value from the deploy, read from
            // the module's own `endpoint` output.
            //
            // THIS COUPLES THE APP TIER TO THE CACHE MODULE, DELIBERATELY, AND
            // THE COST IS A GOV ONE. An earlier revision of this comment claimed
            // the value was "CONSTRUCTED rather than read from
            // `redisOss!.outputs.endpoint`" specifically to keep ARM from
            // emitting a dependency — the LOOM_RISINGWAVE_URL / LOOM_UNITY_URL
            // blast-radius argument above. That claim was FALSE for the shipped
            // code and the compiled artifact proves it: main.json carries
            // `reference('redisOss').outputs.endpoint.value` and `'redisOss'` in
            // `appDeployments.dependsOn`. It is deleted rather than softened
            // (deploy-integrity R7 — a shipped assertion the code did not
            // establish), and the real trade-off is stated here instead.
            //
            // What the coupling actually means: on GCC-High and IL5 a
            // valkey/valkey image that cannot be pulled fails the `redisOss`
            // nested deployment and therefore blocks the ENTIRE app tier, not
            // just the cache. That is a worse blast radius than the risingwave
            // pattern accepts, and it is chosen anyway because the alternative is
            // worse HERE: a hand-composed `<host>:<port>` couples the port by
            // hand across three backends that listen on three different ports
            // (OSS 6379, classic 6380, AMR 10000), and a stale hard-coded 6379
            // beside a `targetPort:` param that could move is a SILENT degrade —
            // the result cache falls back to its per-replica LRU and the estate
            // looks healthy while the shared cache is unreachable. A loud
            // deployment failure beats a silent cache outage. redis-oss-aca.bicep
            // publishes `endpoint` precisely so the port cannot be composed by
            // hand here (#4265 nit 1).
            //
            // MEASURED RISK AT MERGE, not a hypothetical: this PR is what ADDS
            // the `valkey/valkey` entry to platform/fiab/images/upstream-images.json,
            // so although the Gov mirror lane
            // (gov-provision-dataplane-images.yml → scripts/ci/mirror-upstream-images.sh,
            // which mirrors the manifest data-driven rather than by name) HAS
            // executed successfully (2026-08-07, 2026-08-11), every one of those
            // runs predates the entry. The image has therefore NEVER been
            // mirrored into a sovereign ACR, and the first GCC-High/IL5 deploy
            // after this merges will refuse until that lane is dispatched.
            // The refusal is the designed behaviour, not a surprise: both Gov
            // lanes preflight the ref through scripts/ci/assert-acr-image-tags.sh,
            // and `--skip-if-registry-absent` downgrades ONLY the
            // registry-does-not-exist-at-all case (a genuine from-scratch
            // deploy) — a registry that exists but lacks the tag still fails.
            // So the gate holds; the operator action is "run the mirror first".
            //
            // ACA's documented internal FQDN for a TCP ingress app is
            // `<app>.internal.<env-default-domain>`, reached by name + exposed
            // port; the wildcard `*.<env-id>` record in the CAE private DNS zone
            // resolves it.
            //
            // COMMERCIAL IS EMPTY ON PURPOSE. Its forward path is Azure Managed
            // Redis via the cutover of the live `redis-loom-hband-*` cache — a
            // scheduled operator action with its own change window
            // (docs/fiab/runbooks/redis-amr-cutover.md), not a second cache stood
            // up beside it. Empty => the result cache runs on its in-process
            // per-replica LRU, which is exactly what Commercial does TODAY (the
            // var has never been set on the live console), so this changes
            // nothing there and regresses nothing.
            { name: 'LOOM_RESULT_CACHE_REDIS', value: redisOssActive ? redisOss.outputs.endpoint : '' }
            // '0' == TLS OFF, and this is load-bearing rather than a relaxation.
            // ACA `transport: tcp` ingress does NOT terminate TLS, so the OSS
            // cache speaks plaintext RESP on the CAE VNet hop (the same posture
            // the estate already accepts for the loom-risingwave Postgres wire).
            // redis-cache-client.ts defaults TLS ON for the classic :6380 case;
            // left at the default it would attempt a TLS handshake against a
            // plaintext listener, fail, trip its circuit breaker and degrade
            // SILENTLY to the local tiers — a cache that is configured, green,
            // and never used. Emitted empty (=> client default ON) when the tier
            // is off, which is correct: there is then no endpoint to reach.
            { name: 'LOOM_RESULT_CACHE_REDIS_TLS', value: redisOssActive ? '0' : '' }
            // Governance → Data quality (run/results/monitors) and Master data
            // management (match/merge → golden records) REUSE the Databricks /
            // Synapse / Kusto bindings above (LOOM_DATABRICKS_SQL_WAREHOUSE_ID,
            // LOOM_SYNAPSE_WORKSPACE, LOOM_KUSTO_CLUSTER_URI) — no new env var or
            // top-level resource is required (constraint-based DQ + self-built
            // MDM avoid partner SaaS, honoring no-fabric-dependency). The Console
            // UAMI already holds Storage Blob Data Contributor + the Databricks
            // access-connector grant (see databricks-storage-rbac, tasks #87/#92).
            // One-time admin action for MDM golden-record table creation +
            // Databricks Lakehouse Monitoring: grant the Console UAMI Unity
            // Catalog USE_CATALOG/USE_SCHEMA + CREATE TABLE/MODIFY (and SELECT)
            // on the target schema — documented in docs/fiab/v3-tenant-bootstrap.md.
            // DQ data-profiling monitor REST surface. Empty/'data-quality' → the
            // GA `/api/data-quality/v1/monitors` API (keyed by table UUID — the
            // default). 'legacy' forces the DEPRECATED `quality_monitors`
            // (`/api/2.1/unity-catalog/tables/{name}/monitor`) surface for any
            // sovereign region where the GA API is not yet enabled. No new
            // resource/role — the same Console UAMI UC grant above applies.
            { name: 'LOOM_DBX_DQ_MONITOR_API', value: loomDbxDqMonitorApi }
            // Notebook per-cell execution backend (F16). Empty/'synapse' → Azure-
            // native Synapse Spark Livy (default). 'databricks' opts into the
            // Databricks Execution Context API. LOOM_CLOUD_TIER=IL5 makes the BFF
            // block the Databricks opt-in regardless (falls back to Livy).
            { name: 'LOOM_NOTEBOOK_BACKEND', value: loomNotebookBackend }
            { name: 'LOOM_CLOUD_TIER', value: loomCloudTier }
            // ADX / Kusto navigator + KQL editors. bicep formerly set only the
            // bare LOOM_KUSTO_CLUSTER (read nowhere); the client reads the URI,
            // name, RG, location, and default database.
            // Each prefers a reused existing<Service> (any RG/sub) over the
            // provisioned module output, and is '' when neither → honest gate.
            { name: 'LOOM_KUSTO_CLUSTER_URI',  value: !empty(existingAdxClusterName) ? 'https://${existingAdxClusterName}.${location}.${kustoSuffix}' : (adxEnabled ? adxCluster!.outputs.clusterUri : '') }
            // Data Management (ingestion) endpoint — REQUIRED for `.purge table
            // records` (GDPR erasure); the engine endpoint rejects purge. Prefer
            // the ARM clusterDataIngestionUri; for a reused cluster derive the
            // ingest-* host. kusto-client falls back to prepending `ingest-` to
            // the cluster URI when this is unset.
            { name: 'LOOM_KUSTO_DM_URI',       value: !empty(existingAdxClusterName) ? 'https://ingest-${existingAdxClusterName}.${location}.${kustoSuffix}' : (adxEnabled ? adxCluster!.outputs.clusterDataIngestionUri : '') }
            { name: 'LOOM_KUSTO_CLUSTER_NAME', value: !empty(existingAdxClusterName) ? existingAdxClusterName : (adxEnabled ? adxCluster!.outputs.clusterName : '') }
            { name: 'LOOM_KUSTO_RG',           value: !empty(existingAdxClusterName) ? byoAdxRg : (adxEnabled ? resourceGroup().name : '') }
            { name: 'LOOM_KUSTO_SUB',          value: !empty(existingAdxClusterName) ? byoAdxSub : ((adxEnabled) ? subscription().subscriptionId : '') }
            // Extra leader clusters a KQL database may follow (adxConfig.adxFollowerLeaders), comma-separated.
            // Empty = only clusters in LOOM_KUSTO_SUB / LOOM_KUSTO_RG (app/api/items/_lib/follower-attach.ts).
            { name: 'LOOM_KUSTO_FOLLOWER_LEADERS', value: join(adxConfig.?adxFollowerLeaders ?? [], ',') }
            // Console-created ADX children (KQL databases, Eventhouse data connections) must carry the CLUSTER's region.
            // A cluster this template creates is in adxLocationEff; an adopted one is assumed to be in the hub location.
            { name: 'LOOM_KUSTO_LOCATION',     value: !empty(existingAdxClusterName) ? location : (adxEnabled ? adxLocationEff : '') }
            // Per-DLZ ADX database is named loomdb_<domain>; the single-sub DLZ
            // uses domain "default" → loomdb_default. Underscore (not hyphen) so
            // the name is a valid bare KQL identifier. For a reused cluster the
            // real default DB is reconciled post-deploy by patch-navigator-env.sh.
            { name: 'LOOM_KUSTO_DEFAULT_DB',   value: (!empty(existingAdxClusterName) || adxEnabled) ? 'loomdb_default' : '' }
            // Digital Twin Builder (GCC-High replacement for Azure Digital Twins,
            // unavailable in Gov). The DEFAULT twin backend is the ADX graph-twin:
            // twins materialize as DT_<key>_E_*/DT_<key>_R_* tables on the cluster
            // above and are explored with make-graph/graph-match. This marker makes
            // the Azure-native default explicit (read by the twin query route) and
            // flips svc-digital-twins on deploy via LOOM_KUSTO_CLUSTER_URI. ADT is a
            // Commercial-only opt-in (set LOOM_ADT_ENDPOINT + LOOM_TWIN_BACKEND=adt).
            // See docs/fiab/gov-replacements/digital-twins-graph.md.
            { name: 'LOOM_TWIN_BACKEND',       value: 'adx-graph' }
            // Activator (Reflex) — continuous scheduled evaluation for
            // Eventhouse/ADX-sourced rules (lib/azure/activator-monitor.ts).
            // The value is the ADX cluster ARM id: the scope of the
            // Microsoft.Insights scheduledQueryRule the Console creates
            // (skipQueryValidation — the KQL targets ADX, not LA). Empty →
            // ADX rules evaluate on-demand via Trigger/Preview and carry an
            // honest gate note. The alert identity (Activator UAMI) holds
            // AllDatabasesViewer on the cluster (adx-cluster.bicep).
            { name: 'LOOM_ADX_ALERT_SCOPE',    value: !empty(existingAdxClusterName) ? resourceId(byoAdxSub, byoAdxRg, 'Microsoft.Kusto/clusters', existingAdxClusterName) : (adxEnabled ? adxCluster!.outputs.clusterId : '') }
            // ----------------------------------------------------------------
            // Azure Analysis Services (AAS) — Azure-native semantic-model
            // backend (lib/azure/aas-client.ts). When set, the SemanticModel
            // editor renders the AAS Storage-mode + Refresh surface and the
            // refresh routes dispatch to AAS by default (NEXT_PUBLIC_LOOM_BI_
            // BACKEND=aas). Prefer a reused server; else the provisioned module.
            // Empty when neither → editor shows the honest config-gate.
            // ----------------------------------------------------------------
            { name: 'LOOM_AAS_SERVER_NAME', value: !empty(existingAasServerName) ? existingAasServerName : (aasEnabled ? aasServer!.outputs.serverName : '') }
            { name: 'LOOM_AAS_REGION', value: effectiveAasRegion }
            // (LOOM_BI_BACKEND / NEXT_PUBLIC_LOOM_BI_BACKEND are emitted ONCE
            // below from effectiveBiBackend — the prior duplicate pair here
            // defaulted to 'powerbi' when no AAS, a no-fabric-dependency
            // violation. See effectiveBiBackend. B12/rel-T04.)
            // Workspace-monitoring read-only ADX DB (Azure Monitor diag-export
            // parity for Fabric workspace monitoring). Set only when deployed so
            // the provisioner + dashboard target the real DB; '' → honest gate.
            { name: 'LOOM_WORKSPACE_MONITOR_DB', value: (workspaceMonitorEnabled && adxEnabled && empty(existingAdxClusterName)) ? workspaceMonitorDbName : '' }
            // (LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID for the live LAW→EH→ADX feed is
            // set once above — shared with the eventhouse ingest route; the
            // workspaceMonitorEventHubNamespaceId param overrides it when provided.)
            // RTI — continuous-export destination. Points at the same DLZ ADLS
            // account as LOOM_ADLS_ACCOUNT. (LOOM_RTI_EXPORT_ADLS is emitted once
            // above from effectiveRtiExportAdls — was duplicated here, rel-T31/B7.)
            // RTI — queued / one-click ingestion endpoint (Get Data wizard). For a
            // provisioned cluster this is the ARM dataIngestionUri; for a reused
            // cluster the ingest-<name> host is reconciled post-deploy alongside
            // LOOM_KUSTO_CLUSTER_URI by patch-navigator-env.sh. Empty when ADX off.
            { name: 'LOOM_KUSTO_DATA_INGESTION_URI', value: !empty(existingAdxClusterName) ? 'https://ingest-${existingAdxClusterName}.${location}.${kustoSuffix}' : (adxEnabled ? adxCluster!.outputs.clusterDataIngestionUri : '') }
            // (LOOM_ARM_ENDPOINT for Azure Monitor metrics — Eventhouse Capacity/
            // throttle panel — is emitted once above from effectiveArmEndpoint.)
            // AI Search navigator + the loom-items grounding index + help copilot.
            // RG/sub fall back to LOOM_AI_SEARCH_RG / LOOM_SUBSCRIPTION_ID.
            { name: 'LOOM_AI_SEARCH_SERVICE',  value: !empty(existingAiSearchService) ? existingAiSearchService : (aiSearchEnabled ? aiSearch!.outputs.searchName : '') }
            { name: 'LOOM_AI_SEARCH_SUB',      value: !empty(existingAiSearchService) ? byoAiSearchSub : (aiSearchEnabled ? subscription().subscriptionId : '') }
            // Keyless storage connection string for AI Search indexer debug-session
            // state (ms-az-cognitive-search-debugsession container). Uses the
            // `ResourceId=` form so the search system-MSI authenticates via the
            // Storage Blob Data Contributor grant (ai-search.bicep
            // debugSessionStorageId) — no account key, matching the search
            // service's disableLocalAuth posture. Empty when reusing a BYO search
            // service (existingAiSearchService): the operator then supplies a
            // per-session connection string in the UI, or sets this env var.
            // Read by the /api/ai-search/debug-sessions BFF route.
            { name: 'LOOM_AI_SEARCH_DEBUG_STORAGE_CONN', value: (aiSearchEnabled && empty(existingAiSearchService)) ? 'ResourceId=${aiSearchDebugStorage.id};' : '' }
            // OneLake catalog Explore-tab backend (azure=AI Search/Cosmos default; fabric=opt-in OneLake REST).
            { name: 'LOOM_CATALOG_BACKEND', value: loomBackends.catalog }
            // APIM navigator (apis/products/named-values/backends/subscriptions) + marketplace.
            { name: 'LOOM_APIM_NAME',          value: !empty(existingApimName) ? existingApimName : (apimEnabled ? apim!.outputs.apimName : '') }
            { name: 'LOOM_APIM_RG',            value: !empty(existingApimName) ? byoApimRg : (apimEnabled ? resourceGroup().name : '') }
            { name: 'LOOM_APIM_SUB',           value: !empty(existingApimName) ? byoApimSub : (apimEnabled ? subscription().subscriptionId : '') }
            // API Gateway Plane (W1-2): feature switch (default ON, opt-out) and the
            // deploy-owned gateway ARM id the Console auto-registers on first admin load.
            { name: 'LOOM_APIPLANE_ENABLED',   value: 'true' }
            { name: 'LOOM_APIPLANE_DEPLOY_GATEWAY_ID', value: !empty(existingApimName) ? '/subscriptions/${byoApimSub}/resourceGroups/${byoApimRg}/providers/Microsoft.ApiManagement/service/${existingApimName}' : (apimEnabled ? apim!.outputs.apimResourceId : '') }
            // Cosmos DB control-plane navigator (databases/containers/sprocs). This
            // is the USER-navigated account (distinct from Loom's own store at
            // LOOM_COSMOS_ENDPOINT) and lives in the DLZ RG. Requires the Console
            // UAMI to hold "DocumentDB Account Contributor" (granted in cosmos.bicep).
            { name: 'LOOM_COSMOS_ACCOUNT',     value: effCosmosAccount }
            { name: 'LOOM_COSMOS_ACCOUNT_RG',  value: effCosmosRg }
            { name: 'LOOM_COSMOS_ACCOUNT_SUB', value: byoCosmosSub }
            // CMK1 — declared CMK-at-rest posture for the Loom Cosmos estate
            // (drConfig.cosmosRequireCmk; 'true' only when the deploy mandates
            // customer-managed keys, e.g. IL5). The svc-dr-restore-posture
            // audit row (probe-dr-restore-posture) reads it to decide whether a
            // missing properties.keyVaultKeyUri on the live account is a
            // posture GAP (mandated but absent) or the honest service-managed
            // default. Informational, never a runtime gate.
            { name: 'LOOM_COSMOS_REQUIRE_CMK', value: cosmosRequireCmk ? 'true' : 'false' }
            // Azure Batch pool/jobs/tasks navigator + BatchExecute pipeline
            // activity (SVC-5). Empty when the opt-in deploy-planner Batch
            // account (batch.bicep) is not wired → the editor honest-gates
            // naming LOOM_BATCH_ACCOUNT. The Console UAMI needs Contributor on
            // the account (granted in batch.bicep). Azure-native — no Fabric.
            { name: 'LOOM_BATCH_ACCOUNT',      value: loomBatchAccount }
            { name: 'LOOM_BATCH_RG',           value: empty(loomBatchAccount) ? '' : loomBatchRg }
            // Item-level Share (per-Azure-SQL-database Access control / IAM).
            // The RG of the SQL server(s); the Console UAMI holds constrained
            // RBAC-Admin here (sql-database-share-rbac.bicep) so the Share dialog
            // can PUT/DELETE Reader/Contributor/SQL DB Contributor role
            // assignments at the database scope.
            { name: 'LOOM_SQL_RG',             value: !empty(loomSqlServerRg) ? loomSqlServerRg : loomDlzRg }
            // Azure SQL schema source control (Source control tab). Empty
            // provider → honest gate; otherwise the named repo + KV PAT secret
            // drive the SqlPackage DACPAC diff pipeline.
            { name: 'LOOM_SQL_GIT_PROVIDER',          value: loomSqlGitProvider }
            { name: 'LOOM_SQL_GIT_ADO_ORG',           value: loomSqlGitAdoOrg }
            { name: 'LOOM_SQL_GIT_ADO_PROJECT',       value: loomSqlGitAdoProject }
            { name: 'LOOM_SQL_GIT_ADO_REPO',          value: loomSqlGitAdoRepo }
            { name: 'LOOM_SQL_GIT_ADO_PAT_SECRET',    value: loomSqlGitAdoPatSecretName }
            { name: 'LOOM_SQL_GIT_GITHUB_REPO',       value: loomSqlGitGithubRepo }
            { name: 'LOOM_SQL_GIT_GITHUB_BRANCH',     value: loomSqlGitGithubBranch }
            { name: 'LOOM_SQL_GIT_GITHUB_PAT_SECRET', value: loomSqlGitGithubPatSecretName }
            { name: 'AZURE_CLOUD', value: !empty(loomAzureCloud) ? loomAzureCloud : (boundary == 'GCC-High' || boundary == 'IL5' ? 'AzureUSGovernment' : 'AzureCloud') }
            // #5764: which body the "Mount persistence" re-PUT sends (identity vs account key).
            { name: 'LOOM_ACA_STORAGE_IDENTITY_MOUNTS', value: acaStorageIdentityMounts ? 'true' : 'false' }
            // Canonical 4-way sovereign discriminator for cloud-endpoints.ts.
            // IL5 collapses to GCC-High (same AzureUSGovernment endpoints); the
            // other boundaries pass through verbatim (Commercial | GCC | GCC-High).
            { name: 'LOOM_CLOUD', value: boundary == 'IL5' ? 'GCC-High' : boundary }
            { name: 'AZURE_TENANT_ID', value: loomMsalTenantId }
            // LOOM_MSAL_TENANT_ID is an alias of AZURE_TENANT_ID (self-audit anyOf:
            // AZURE_TENANT_ID | LOOM_MSAL_TENANT_ID). Set it on day one so the
            // env-config surface shows it satisfied rather than a false gap.
            { name: 'LOOM_MSAL_TENANT_ID', value: loomMsalTenantId }
            { name: 'LOOM_COSMOS_ENDPOINT', value: !empty(loomCosmosAccount) ? 'https://${loomCosmosAccount}.documents.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'azure.us' : 'azure.com'}:443/' : '' }
            { name: 'LOOM_COSMOS_DATABASE', value: 'loom' }
            // Durable rate limiting (rel-T16 / B16) — DEFAULT ON. The BFF engages
            // the two-tier limiter (in-memory burst + Cosmos fixed-window) unless
            // this is set to 'off'. Emitted as a literal so a from-scratch deploy
            // ships it enabled; set to 'off' to disable, or set
            // LOOM_RATE_LIMIT_BACKEND=memory to keep tier-1 only. No new param
            // (this module is at the 256-param ARM ceiling) — literal by design.
            { name: 'LOOM_RATE_LIMIT', value: 'on' }
            // Direct-Lake-shim (Azure-native parity for Fabric Direct Lake).
            // When enabled, the semantic-model "Direct Lake (shim)" tab is active
            // and the BFF can wire the Event Grid → Service Bus subscription at
            // runtime via LOOM_DIRECT_LAKE_SHIM_QUEUE_ID. Empty when opt-out →
            // the tab shows the honest setup MessageBar.
            { name: 'LOOM_DIRECT_LAKE_SHIM_ENABLED', value: loomDirectLakeShimEnabled ? 'true' : '' }
            { name: 'LOOM_DIRECT_LAKE_SHIM_QUEUE_ID', value: loomDirectLakeShimEnabled ? dlShimQueueId : '' }
            // Govern tab data-owner view (F3) — on-open posture refresh Function.
            // Empty → honest gate; the owner view still computes posture live.
            { name: 'LOOM_POSTURE_FUNCTION_URL', value: loomPostureFunctionUrl }
            // Paginated-report (RDL) export renderer Function — PDF/Excel/Word.
            // Empty → honest export gate in the designer; authoring still works.
            // #5524: bicep-derived internal FQDN of loom-prpt-renderer unless an
            // explicit loomPaginatedRenderUrl (external Function) overrides it.
            { name: 'LOOM_PAGINATED_RENDER_URL', value: paginatedRenderUrlEffective }
            // Loom-native report designer export renderer — the SAME headless
            // Functions host as the paginated (RDL) renderer above (both POST
            // HTML to ${base}/api/render). app/api/items/report/[id]/export
            // reads LOOM_REPORT_RENDERER; empty → its honest 412 gate (the
            // client Print / PNG paths still work). One param, two consumers.
            { name: 'LOOM_REPORT_RENDERER', value: paginatedRenderUrlEffective }
            // CSA Loom family sweep (Power Platform / ML / Geo / Graph) —
            // see scripts/csa-loom/powerplatform-tenant-bootstrap.sh for
            // the one-time tenant config required to use them.
            { name: 'LOOM_COSMOS_GREMLIN_ENDPOINT',  value: loomCosmosGremlinEndpoint }
            { name: 'LOOM_COSMOS_GREMLIN_DATABASE',  value: loomCosmosGremlinDatabase }
            { name: 'LOOM_COSMOS_GREMLIN_GRAPH',     value: loomCosmosGremlinGraph }
            { name: 'NEXT_PUBLIC_LOOM_COSMOS_GREMLIN_ENDPOINT', value: loomCosmosGremlinEndpoint }
            { name: 'LOOM_COSMOS_VECTOR_ENDPOINT',   value: loomCosmosVectorEndpoint }
            { name: 'LOOM_COSMOS_VECTOR_DATABASE',   value: loomCosmosVectorDatabase }
            { name: 'LOOM_COSMOS_VECTOR_CONTAINER',  value: loomCosmosVectorContainer }
            { name: 'LOOM_AZURE_MAPS_ACCOUNT',       value: effectiveMapsAccount }
            // Account name is not a secret (the key is, and stays in KV /
            // secretRef). Mirroring it as NEXT_PUBLIC lets the geo-map / map
            // editors prefill + display the deployed account, so the geo
            // surfaces verifiably "use the deployed account".
            { name: 'NEXT_PUBLIC_LOOM_AZURE_MAPS_ACCOUNT', value: effectiveMapsAccount }
            // Azure Maps backend selector + AAD client id (maps-client.ts and
            // the /map-token BFF routes). LOOM_MAPS_BACKEND=azure-maps turns
            // the map visual ON whenever an account is wired (deployed OR BYO
            // loomAzureMapsAccount); empty → the documented honest gate.
            // LOOM_AZURE_MAPS_CLIENT_ID is the account's uniqueId — the value
            // the Web SDK sends as x-ms-client-id on the AAD path (the Console
            // UAMI holds Azure Maps Data Reader, granted in azure-maps.bicep).
            // Only derivable for the DEPLOYED account; a BYO account falls back
            // to the subscription-key path (NEXT_PUBLIC_LOOM_AZURE_MAPS_KEY)
            // or the operator sets the client id post-deploy.
            { name: 'LOOM_MAPS_BACKEND',             value: mapsTileServerActive ? 'maplibre' : (!empty(effectiveMapsAccount) ? 'azure-maps' : '') }
            { name: 'LOOM_AZURE_MAPS_CLIENT_ID',     value: (azureMapsEnabled && (boundary == 'Commercial' || boundary == 'GCC')) ? azureMaps!.outputs.mapsClientId : '' }
            // OSS MapLibre (GCC-High / sovereign): the internal-ingress
            // loom-maps-tiles tileserver-gl style.json URL. Read server-side only
            // (maps-client.ts + the /api/maps/tiles proxy) — the browser is handed
            // the Console-relative proxy paths, never this internal host. Emitted
            // ONLY when the tile server deploys (Gov + Container Apps + apps).
            { name: 'LOOM_MAPS_TILE_URL',            value: mapsTileServerActive ? '${mapsTiles.outputs.tileServerInternalEndpoint}/style.json' : '' }
            // Slate-app / Workshop-app Publish → Azure Static Web Apps (ARM
            // Microsoft.Web/staticSites + listSecrets; app/api/items/
            // {slate-app,workshop-app}/[id]/publish). RG defaults to this
            // admin RG (byoExisting.swaResourceGroup overrides); the Console
            // UAMI holds Website Contributor there (swa-publish-rbac.bicep).
            // Location follows the deployment region — NEVER hard-coded
            // (the route's 'eastus2' fallback is invalid in Azure Government).
            { name: 'LOOM_SWA_SUBSCRIPTION_ID',      value: subscription().subscriptionId }
            { name: 'LOOM_SWA_RESOURCE_GROUP',       value: effectiveSwaRg }
            { name: 'LOOM_SWA_LOCATION',             value: location }
            { name: 'LOOM_KUSTO_CLUSTER',            value: !empty(existingAdxClusterName) ? existingAdxClusterName : (adxEnabled ? adxCluster!.outputs.clusterName : '') }
            { name: 'NEXT_PUBLIC_LOOM_KUSTO_CLUSTER', value: !empty(existingAdxClusterName) ? existingAdxClusterName : (adxEnabled ? adxCluster!.outputs.clusterName : '') }
            // Phase 2 — RBAC tenant-admin bootstrap + install-time provisioning targets
            { name: 'LOOM_TENANT_ADMIN_GROUP_ID', value: loomTenantAdminGroupId }
            // Bootstrap tenant admin (PRP deploy-readiness gap #4: all /admin
            // pages 403 when no admin principal is wired). When neither an
            // explicit OID nor a real admin group is supplied, DEFAULT to the
            // principal running the deployment (deployer().objectId) so the
            // push-button path is NEVER blank — whoever deploys can sign in and
            // configure access out of the empty state. An explicit
            // loomTenantAdminOid always wins.
            { name: 'LOOM_TENANT_ADMIN_OID', value: effectiveTenantAdminOid }
            { name: 'LOOM_DEFAULT_FABRIC_WORKSPACE', value: loomDefaultFabricWorkspace }
            { name: 'LOOM_WAREHOUSE_BACKEND', value: loomWarehouseBackend }
            // ----------------------------------------------------------------
            // Azure-native backend selectors (no-fabric-dependency)
            // ----------------------------------------------------------------
            { name: 'LOOM_BRONZE_CONTAINER', value: loomBronzeContainer }
            { name: 'LOOM_PIPELINE_BACKEND', value: loomPipelineBackend }
            { name: 'LOOM_EVENT_BACKEND', value: loomBackends.event }
            { name: 'LOOM_ACTIVATOR_BACKEND', value: loomBackends.activator }
            { name: 'LOOM_ACTIVATOR_DEFAULT_TABLE', value: loomBackends.activatorTable }
            { name: 'LOOM_DASHBOARD_BACKEND', value: loomBackends.dashboard }
            { name: 'LOOM_MIRROR_BACKEND', value: loomMirrorBackend }
            { name: 'LOOM_LAKEHOUSE_BACKEND', value: loomBackends.lakehouse }
            // (LOOM_SEMANTIC_BACKEND + LOOM_AAS_SERVER / _REGION / _MODEL / _DATABASE
            // are emitted once each above from the effective-* vars — rel-T31/B7.)
            // Analysis Services XMLA endpoint (semantic-model column metadata, PR #984).
            { name: 'LOOM_AAS_SERVER_URL', value: !empty(loomAasServerUrl) ? loomAasServerUrl : (deployAas ? analysisServices.outputs.aasServerUrl : '') }
            // BI backend for the semantic-model / report / dashboard / scorecard
            // editors + refresh routes. effectiveBiBackend = 'aas' when an AAS
            // server is present (Azure-native tabular default), else '' →
            // Loom-native renderer that queries the bound model with DAX (no
            // Power BI / Fabric). 'powerbi' is opt-in only (loomBackends.bi).
            // NEXT_PUBLIC_ mirror lets the client editor branch without a
            // round-trip. Emitted ONCE. (no-fabric-dependency.md, B12/rel-T04)
            { name: 'LOOM_BI_BACKEND', value: effectiveBiBackend }
            { name: 'NEXT_PUBLIC_LOOM_BI_BACKEND', value: effectiveBiBackend }
            // Data-products store backend (Wave 4 — Data Marketplace / F22).
            // Empty | 'cosmos' → the Azure-native Cosmos DataProductStore (no
            // Microsoft Fabric / Purview-unified-catalog dependency). Set to
            // 'unified-catalog' to opt into the Purview Unified Catalog REST
            // adapter (Commercial only — GCC / GCC-High / IL5 fall through to
            // Cosmos silently; CSA_LOOM_BOUNDARY is injected for every app by
            // app-deployments.bicep so the factory's Gov fall-through needs no
            // extra var here). When opted in WITHOUT loomPurviewUnifiedAccount
            // the factory renders an honest gate instead of fabricated data.
            { name: 'LOOM_DATAPRODUCTS_BACKEND', value: loomBackends.dataproducts }
            // F4 Governance Domains — Cosmos CRUD + Purview mirror (default) or
            // opt-in Fabric Admin. LOOM_DOMAIN_IMAGES_URL points at the F4 domain
            // gallery blob endpoint emitted by catalog.bicep ('' when Purview/
            // catalog storage is not deployed — the editor shows an honest gate).
            { name: 'LOOM_DOMAINS_BACKEND', value: loomBackends.domains }
            { name: 'LOOM_DOMAIN_IMAGES_URL', value: catalog.outputs.domainImagesEndpoint }
          ],
          // F22 — Purview Unified Catalog account for the data-product adapter.
          // Only emitted when set; absence makes the factory serve the honest
          // gate (501/503 + remediation) on Commercial when
          // LOOM_DATAPRODUCTS_BACKEND=unified-catalog, rather than fabricated data.
          !empty(loomPurviewUnifiedAccount) ? [
            { name: 'LOOM_PURVIEW_UNIFIED_ACCOUNT', value: loomPurviewUnifiedAccount }
          ] : [],
          // Azure Analysis Services XMLA endpoint backing the semantic-model
          // incremental-refresh / hybrid-table surface (opt-in:
          // loomSemanticBackend=analysis-services). Only emitted when set;
          // absence makes the /refresh-policy route serve an honest 503 gate
          // naming LOOM_AAS_XMLA_ENDPOINT rather than fabricated partitions.
          // AAS is Azure-native, NOT Microsoft Fabric — the default
          // loom-native semantic backend works with this unset. GCC-High/IL5
          // must point the endpoint at asazure.usgovcloudapi.net AND grant
          // the Console UAMI the AAS Server Administrator role on the model.
          !empty(loomAasXmlaEndpoint) ? [
            { name: 'LOOM_AAS_XMLA_ENDPOINT', value: loomAasXmlaEndpoint }
          ] : [],
          // (LOOM_AAS_RG is emitted once above from effectiveAasRg — explicit
          // loomAasResourceGroup wins, else the DLZ RG fallback. rel-T31/B7.)
          // Azure Maps subscription key — exposed to SPA as NEXT_PUBLIC_
          // so the MapEditor can use the static-map URL. AAD-auth path
          // doesn't need this. Only set when the maps account is wired.
          !empty(effectiveMapsAccount) ? [
            { name: 'NEXT_PUBLIC_LOOM_AZURE_MAPS_KEY', secretRef: 'loom-azure-maps-key' }
          ] : [],
          // Posture-refresh Function host key — only once the key is KNOWN to be
          // in Key Vault (postureFunctionKeyBound; NOT the URL alone — see the var).
          // Surfaced to the Govern owner-view refresh BFF, never to the browser.
          postureFunctionKeyBound ? [
            { name: 'LOOM_POSTURE_FUNCTION_KEY', secretRef: 'loom-posture-function-key' }
          ] : [],
          // O1 — optional on-call webhook bridge (observabilityConfig.
          // alertWebhookEnabled). lib/azure/alert-dispatch.ts pages this URL on
          // P1/P2 and mirrors it into the shared loom-default-alerts
          // notification; P3 stays email-band. Secret-typed (the URL embeds a
          // bearer token) → KV secretRef, never a plain env literal. Absent →
          // svc-alerting reports the honest optional-default (email + Owner
          // ARM-role receivers deliver every severity).
          alertWebhookEnabled ? [
            { name: 'LOOM_ALERT_WEBHOOK_URL', secretRef: 'loom-alert-webhook-url' }
          ] : [],
          // Paginated-report-renderer Function host key — only when the key is
          // KNOWN to exist in Key Vault (paginatedRenderKeyBound; NOT the URL
          // alone — see the var, #4779). Surfaced to the export BFF (?code=…),
          // never to the browser. The report-designer export route reads the
          // SAME host key as LOOM_REPORT_RENDER_KEY (one Functions host, two
          // consumers — see LOOM_REPORT_RENDERER above).
          paginatedRenderKeyBound ? [
            { name: 'LOOM_PAGINATED_RENDER_KEY', secretRef: 'loom-paginated-render-key' }
            { name: 'LOOM_REPORT_RENDER_KEY', secretRef: 'loom-paginated-render-key' }
          ] : [],
          // user-data-function invoke base. Defaults to the Loom-managed
          // loom-udf-runtime Container App (udf-runtime.bicep, stock MCR image
          // on the dab-runtime pattern) so the invoke path works day-one; a BYO
          // Azure Functions host (byoExisting.udfFunctionBase ← root param
          // loomUdfFunctionBase) overrides it. Empty only when neither is present
          // → the invoke route keeps its honest 503 gate (no-vaporware.md).
          // SECURITY (apps/fiab-console/lib/azure/udf-endpoint-policy.ts): this is
          // the ONLY approved invoke destination unless an operator adds more via
          // LOOM_UDF_ALLOWED_FUNCTION_BASES. An item's state.azureFunctionUrl may
          // only SELECT among them. A function key is DEPLOYMENT config too —
          // LOOM_UDF_FUNCTION_KEY_SECRET (or `<base>=<kv-secret>` in the allowed
          // list) — never item config, because the default host below executes the
          // item's own Python and must therefore never receive a credential.
          !empty(effectiveUdfFunctionBase) ? [
            { name: 'LOOM_UDF_FUNCTION_BASE', value: effectiveUdfFunctionBase }
          ] : [],
          // Report query acceleration runs on the Databricks SQL warehouse
          // (Photon) via LOOM_DATABRICKS_HOSTNAME + LOOM_DATABRICKS_SQL_WAREHOUSE_ID
          // (emitted with the other Databricks bindings above); no dedicated
          // accelerator env/host is required. Absent a warehouse the report query
          // route falls back to Synapse Serverless (no-vaporware.md; Azure-native,
          // no Fabric dependency).
          // Warm Spark session pool config (spark-session-pool.bicep, config-only)
          // — warms Azure-native Synapse Livy sessions to kill notebook cold
          // start. Always emitted (defaults: disabled / 1 / 3 / 900s); tenant
          // admins can also flip these live via /api/spark/session-pool.
          // LOOM_SPARK_POOL_LEASE_CONTAINER names the day-one Cosmos container
          // (landing-zone/cosmos.bicep → 'spark-warm-leases') so the cross-replica
          // warm-session lease registry is SHARED across Console replicas out of
          // the box (PSR-3, default-on / opt-out per loom_default_on_opt_out) — a
          // warm session created on one replica is reusable from any replica, with
          // no Redis dependency. Unset would fall back to a per-replica pool; wiring
          // the day-one container makes the shared registry the default posture.
          [
            { name: 'LOOM_SPARK_POOL_ENABLED',         value: sparkSessionPool.outputs.sparkPoolEnabledEnv }
            { name: 'LOOM_SPARK_POOL_MIN',             value: sparkSessionPool.outputs.sparkPoolMinEnv }
            { name: 'LOOM_SPARK_POOL_MAX',             value: sparkSessionPool.outputs.sparkPoolMaxEnv }
            { name: 'LOOM_SPARK_POOL_IDLE_TTL',        value: sparkSessionPool.outputs.sparkPoolIdleTtlEnv }
            { name: 'LOOM_SPARK_POOL_LEASE_CONTAINER', value: 'spark-warm-leases' }
          ],
          // Chargeback dashboard billing scope (/admin/usage-chargeback). The
          // Console UAMI holds Cost Management Reader at subscription scope
          // (main.bicep's cost-management-reader-rbac module); the default rollup
          // scope is this deployment subscription. No Fabric dependency.
          [
            { name: 'LOOM_BILLING_SCOPE', value: subscription().id }
          ],
          // Analysis Services — RLS/OLS Security tab backend (Azure-native).
          // LOOM_AAS_SERVER (the asazure://… data-plane name) is emitted once
          // above from effectiveAasServer. LOOM_AAS_CLIENT_ID is the SPN appId
          // (not secret); the SPN secret is wired separately as the KV secretRef
          // 'loom-aas-client-secret' → LOOM_AAS_CLIENT_SECRET (operator step,
          // see v3-tenant-bootstrap.md). Only the SPN identity is conditional here.
          aasEnabled ? [
            { name: 'LOOM_AAS_TENANT_ID', value: tenant().tenantId }
            { name: 'LOOM_AAS_CLIENT_ID', value: aasSpnClientId }
          ] : [],
          // Opt-in Power BI Premium / Fabric capacity XMLA endpoint (alternative
          // Security-tab backend). Only emitted when set; absence falls through
          // to AAS / the honest config-gate.
          !empty(loomPowerbiXmlaEndpoint) ? [
            { name: 'LOOM_POWERBI_XMLA_ENDPOINT', value: loomPowerbiXmlaEndpoint }
          ] : [],
          // Power BI data-gateway mode selector (Weave→Power BI D2). 'auto' =
          // use the VM on-prem data gateway now (default-on, Pro-only), prefer
          // the managed VNet data gateway when a Fabric/Premium capacity is bound
          // (LOOM_PBI_CAPACITY_ID). 'vm' / 'vnet' force a mode. Emitted default-on
          // so the Network pane reflects the deployed VM gateway + the upgrade CTA.
          [
            { name: 'LOOM_PBI_GATEWAY_MODE', value: 'auto' }
          ],
          // Power BI remote MCP server (Copilot agentic / preview) — STRICTLY
          // OPT-IN per no-fabric-dependency.md. Only emitted when an Entra app
          // (client) id is supplied; absence keeps the Azure-native
          // semantic-model/report authoring path as the DEFAULT and lets the
          // Copilot surface render the honest MessageBar gate (naming this env
          // var, the Entra app's 3 delegated Power BI Service permissions +
          // admin consent, and the Power BI tenant setting a PBI admin must
          // enable). NO secret here: the runtime mints a per-user On-Behalf-Of
          // delegated Power BI token (lib/azure/pbi-user-token-store.ts) using
          // the EXISTING LOOM_MSAL_CLIENT_SECRET confidential client and sends
          // it as the Bearer header (mcp-client authMethod 'entra-obo'). The
          // remote-builtin catalog entry (lib/mcp/catalog.ts) carries the
          // resource + delegated scopes; the Console reads only the client id +
          // endpoint from here. This flows through the existing buildMcpShim →
          // mcp_powerbiremote_* tool registration — no parallel system.
          !empty(loomPowerBiMcpClientId) ? [
            { name: 'LOOM_POWERBI_MCP_CLIENT_ID', value: loomPowerBiMcpClientId }
            { name: 'LOOM_POWERBI_MCP_ENDPOINT', value: loomPowerBiMcpEndpoint }
          ] : [],
          // Microsoft MCP servers (github.com/microsoft/mcp) + agent skills
          // (github.com/microsoft/skills) — EXTENDS the Power BI remote-MCP
          // plumbing above (lib/mcp/catalog.ts REMOTE_BUILTIN_MCP_CATALOG →
          // buildMcpShim → mcp-client). Emitted UNCONDITIONALLY so Microsoft
          // Learn (no-auth, no Fabric dep) is live day-one with zero config:
          // LOOM_MS_LEARN_MCP_ENABLED defaults 'true' and listMcpServers /
          // buildMcpShim inject the synthetic enabled Learn row. Every other
          // server is OPT-IN and OFF by default — its *_ENABLED toggle is empty
          // (honest gate) AND its *_ENDPOINT is empty (so an unconfirmed/preview
          // GA host is NEVER on a default code path; the Console renders the
          // honest MessageBar gate naming the exact env var / OBO scope until the
          // operator confirms + sets the endpoint). The ARM/Foundry/Graph/M365/
          // Teams/OneDrive/Sentinel/Admin-Center remotes use Entra On-Behalf-Of
          // (mcp-client authMethod 'entra-obo'): they REUSE the existing
          // LOOM_MSAL_CLIENT_ID + loom-msal-client-secret confidential client
          // (emitted in the MSAL block below) to exchange the signed-in user's
          // token for each server's *_SCOPE — NO new secret/param here. GitHub
          // (LOOM_GITHUB_MCP_*) uses a GitHub-OAuth PAT read from Key Vault via
          // secretRef (LOOM_GITHUB_MCP_PAT_SECRET), never a literal — emitted in
          // its own gated array below. Microsoft Fabric / Fabric RTI stay
          // explicit Fabric-family catalog opt-ins (govSafe:false) — never wired
          // here, so no api.fabric / api.powerbi host appears on this path.
          [
            { name: 'LOOM_MS_LEARN_MCP_ENABLED', value: loomMsLearnMcpEnabled }
            { name: 'LOOM_MS_LEARN_MCP_ENDPOINT', value: loomMsLearnMcpEndpoint }
            { name: 'LOOM_AZURE_ARM_MCP_ENABLED', value: loomAzureArmMcpEnabled }
            { name: 'LOOM_AZURE_ARM_MCP_ENDPOINT', value: loomAzureArmMcpEndpoint }
            { name: 'LOOM_AZURE_ARM_MCP_SCOPE', value: loomAzureArmMcpScope }
            { name: 'LOOM_FOUNDRY_MCP_ENABLED', value: loomFoundryMcpEnabled }
            { name: 'LOOM_FOUNDRY_MCP_ENDPOINT', value: loomFoundryMcpEndpoint }
            { name: 'LOOM_FOUNDRY_MCP_SCOPE', value: loomFoundryMcpScope }
            { name: 'LOOM_GRAPH_MCP_ENABLED', value: loomGraphMcpEnabled }
            { name: 'LOOM_GRAPH_MCP_ENDPOINT', value: loomGraphMcpEndpoint }
            { name: 'LOOM_GRAPH_MCP_SCOPE', value: loomGraphMcpScope }
            { name: 'LOOM_M365_MCP_ENABLED', value: loomM365McpEnabled }
            { name: 'LOOM_M365_MCP_ENDPOINT', value: loomM365McpEndpoint }
            { name: 'LOOM_M365_MCP_SCOPE', value: loomM365McpScope }
            { name: 'LOOM_TEAMS_MCP_ENABLED', value: loomTeamsMcpEnabled }
            { name: 'LOOM_TEAMS_MCP_ENDPOINT', value: loomTeamsMcpEndpoint }
            { name: 'LOOM_TEAMS_MCP_SCOPE', value: loomTeamsMcpScope }
            { name: 'LOOM_ONEDRIVE_MCP_ENABLED', value: loomOnedriveMcpEnabled }
            { name: 'LOOM_ONEDRIVE_MCP_ENDPOINT', value: loomOnedriveMcpEndpoint }
            { name: 'LOOM_ONEDRIVE_MCP_SCOPE', value: loomOnedriveMcpScope }
            { name: 'LOOM_SENTINEL_MCP_ENABLED', value: loomSentinelMcpEnabled }
            { name: 'LOOM_SENTINEL_MCP_ENDPOINT', value: loomSentinelMcpEndpoint }
            { name: 'LOOM_SENTINEL_MCP_SCOPE', value: loomSentinelMcpScope }
            { name: 'LOOM_ADMINCENTER_MCP_ENABLED', value: loomAdminCenterMcpEnabled }
            { name: 'LOOM_ADMINCENTER_MCP_ENDPOINT', value: loomAdminCenterMcpEndpoint }
            { name: 'LOOM_ADMINCENTER_MCP_SCOPE', value: loomAdminCenterMcpScope }
            { name: 'LOOM_GITHUB_MCP_ENABLED', value: loomGithubMcpEnabled }
            { name: 'LOOM_GITHUB_MCP_ENDPOINT', value: loomGithubMcpEndpoint }
          ],
          // GitHub remote MCP PAT (GitHub OAuth, NOT Entra) — injected via
          // secretRef from the KV-backed ACA secret 'loom-github-mcp-pat' (added
          // to the secrets concat below). Only emitted when the operator stored a
          // PAT in Key Vault and set loomBackends.mcp.githubPatKvSecret to its
          // secret name; absence ⇒ honest KV-secret gate. Never a literal.
          !empty(loomGithubMcpPatKvSecret) ? [
            { name: 'LOOM_GITHUB_MCP_PAT_SECRET', secretRef: 'loom-github-mcp-pat' }
          ] : [],
          !empty(loomStorageAccount) ? [
            { name: 'LOOM_BRONZE_URL',  value: 'https://${loomStorageAccount}.dfs.${environment().suffixes.storage}/bronze' }
            { name: 'LOOM_SILVER_URL',  value: 'https://${loomStorageAccount}.dfs.${environment().suffixes.storage}/silver' }
            { name: 'LOOM_GOLD_URL',    value: 'https://${loomStorageAccount}.dfs.${environment().suffixes.storage}/gold' }
            { name: 'LOOM_LANDING_URL', value: 'https://${loomStorageAccount}.dfs.${environment().suffixes.storage}/landing' }
            // LOOM_CSV_IMPORTS_URL backs the Data product "Import from CSV" flyout
            // (F2/F18): the BFF stages the raw uploaded CSV to the csv-imports
            // container before bulk-creating draft data products + writing the
            // dataproduct-jobs status doc. Only emitted when an ADLS account is
            // configured; otherwise the flyout's honest gate fires and the import
            // still runs inline (Cosmos-only, no Blob staging). The csv-imports
            // container is created in landing-zone/storage.bicep; the Console UAMI
            // already holds Storage Blob Data Contributor on the account.
            { name: 'LOOM_CSV_IMPORTS_URL', value: 'https://${loomStorageAccount}.dfs.${environment().suffixes.storage}/csv-imports' }
            // LOOM_ORG_VISUALS_URL backs Embed codes (F22) + Organizational
            // visuals (F23): the Console BFF stores custom-visual bundles +
            // embed-manifest blobs in the org-visuals Blob container and mints
            // read-only user-delegation SAS embed URLs over it. Uses the .blob
            // endpoint (block-blob + SAS), unlike the .dfs lake URLs above. The
            // container is created in landing-zone/storage.bicep; the Console
            // UAMI is granted Storage Blob Data Contributor (container) + Storage
            // Blob Delegator (account) by org-visuals-rbac.bicep. Emitted in the
            // separately-gated array below (loomOrgVisualsEnabled opt-out) so a
            // deploy can disable Embed codes / Org visuals while keeping the
            // medallion lake URLs. No Fabric/Power BI dependency.
            // LOOM_RECYCLE_RETENTION_DAYS — OneLake Recycle bin restore window.
            // Mirrors the storage account's blob soft-delete deleteRetentionPolicy
            // (landing-zone/storage.bicep recycleRetentionDays) so the recycle-bin
            // UI shows the correct days-remaining countdown and computes purgeAfter.
            { name: 'LOOM_RECYCLE_RETENTION_DAYS', value: string(recycleRetentionDays) }
            // LOOM_SAMPLE_ADLS gates the data-pipeline "Practice with sample data"
            // card: when set, the BFF uploads a sample CSV to landing/samples and
            // runs an ADF copy pipeline into bronze/samples. Defaults to the DLZ
            // storage account (same as LOOM_ADLS_ACCOUNT). Only emitted when an
            // ADLS account is configured, so the card's honest gate fires
            // otherwise. Requires the ADF factory MSI to hold Storage Blob Data
            // Contributor (granted in landing-zone/adf.bicep).
            { name: 'LOOM_SAMPLE_ADLS', value: loomStorageAccount }
          ] : [],
          // LOOM_ORG_VISUALS_URL backs Embed codes (F22) + Organizational
          // visuals (F23). Gated independently of the medallion lake URLs by
          // loomOrgVisualsEnabled (opt-out, default true): a deploy can disable
          // the embed-code SAS surface while keeping the lakehouse wired. Uses
          // the .blob endpoint (block-blob + SAS) over the org-visuals container
          // created in landing-zone/storage.bicep; the Console UAMI is granted
          // Storage Blob Data Contributor (container) + Storage Blob Delegator
          // (account) by org-visuals-rbac.bicep. Unset → the panes honest-gate.
          (!empty(loomStorageAccount) && (loomBackends.?orgVisuals ?? 'enabled') != 'disabled') ? [
            { name: 'LOOM_ORG_VISUALS_URL', value: 'https://${loomStorageAccount}.blob.${environment().suffixes.storage}/org-visuals' }
          ] : [],
          // ----------------------------------------------------------------
          // Unified Catalog federation + admin-security env wiring.
          //
          // The /catalog surface federates Purview + Unity Catalog + Fabric
          // OneLake. The /admin/security panel surfaces Purview + MIP + DLP.
          // Each backend is gated independently — when an env var is
          // missing, the corresponding UI surface renders a Fluent
          // MessageBar naming the missing env var and the Graph AppRole /
          // Purview portal role that must be granted.
          //
          // LOOM_PURVIEW_ACCOUNT precedence:
          //   1. Explicit `loomPurviewAccount` param (used by both
          //      /catalog federation and /admin/security Purview tab)
          //   2. catalog.outputs.purviewAccountName (purview-csa-loom-<purviewLocation
          //      ?? location>) when `purviewEnabled = true` and no explicit
          //      account name was supplied. Using the catalog output (not a
          //      re-derived '${location}' literal) keeps the env in lock-step
          //      with the REAL account name when purviewLocation is cross-region.
          // ----------------------------------------------------------------
          !empty(effPurviewAccount) ? [
            { name: 'LOOM_PURVIEW_ACCOUNT', value: effPurviewAccount }
          ] : (purviewEnabled ? [
            { name: 'LOOM_PURVIEW_ACCOUNT', value: catalog.outputs.purviewAccountName }
          ] : []),
          // Purview Unified Catalog data-plane endpoint + API version — used by
          // the data-product creation wizard (/api/data-products,
          // /api/governance-domains) to register data products + list business
          // domains. STRICTLY OPT-IN + Commercial-only.
          //
          // CRITICAL host fix: the Unified Catalog REST surface
          // (/datagovernance/catalog/dataProducts) is served from the well-known
          // GLOBAL host https://api.purview-service.microsoft.com — NOT
          // {account}.purview.azure.com. That latter host is the CLASSIC Data Map
          // endpoint (Atlas v2 / scan / collections); hitting /datagovernance on
          // it 404s/HTTP-000s. Previously this var was hardcoded to the classic
          // host, which (being the explicit-wins endpoint in resolveUnifiedEndpoint())
          // overrode LOOM_PURVIEW_UNIFIED_ACCOUNT and broke the opt-in
          // unified-catalog backend. Token scope stays https://purview.azure.net.
          //
          // Off-Commercial (GCC / GCC-High / IL5) we DO NOT wire this at all —
          // the data-product factory ignores Unified Catalog there and uses Cosmos
          // (resolveDataProductBackend() forces 'cosmos' when boundary != Commercial),
          // so the wizard saves the draft to Loom's Cosmos store and shows an honest
          // "not registered in Purview" hint (no gate; 100% functional Azure-native
          // per no-fabric-dependency.md). For a per-tenant UC host, set
          // loomPurviewUnifiedAccount to the {tenantId}-api.purview-service.microsoft.com
          // value, which wins over this global default.
          (purviewEnabled && boundary == 'Commercial') ? [
            { name: 'LOOM_PURVIEW_UC_ENDPOINT', value: 'https://api.purview-service.microsoft.com' }
            { name: 'LOOM_PURVIEW_UC_API_VERSION', value: '2026-03-20-preview' }
          ] : [],
          // Apache Atlas-on-AKS lineage endpoint (DoD / IL5 boundary). Read by
          // /api/items/[type]/[id]/lineage when detectLoomCloud() === 'DoD'.
          // STRICTLY the Azure-native lineage backend for sovereign clouds — no
          // Fabric/OneLake dependency. Empty when atlasOnAksEnabled = false, in
          // which case the lineage drawer shows an honest "set LOOM_ATLAS_ENDPOINT"
          // MessageBar gate (never an empty graph).
          atlasOnAksEnabled ? [
            { name: 'LOOM_ATLAS_ENDPOINT', value: catalog.outputs.atlasEndpoint }
          ] : [],
          // OpenLineage Spark column-lineage ingest (loom-next-level L2, rev-2
          // SRE-F2 redesign). AUTH_MODE selects the verifier: 'entra' (default —
          // per-pool AAD bearer, JWKS-validated, tenant+audience pinned) or
          // 'workspace-token' (per-WORKSPACE minted tokens). NEVER one global
          // static secret: the per-pool credential→workspace registration
          // (LOOM_OPENLINEAGE_POOL_PRINCIPALS) / the per-workspace token secret
          // (LOOM_OPENLINEAGE_WORKSPACE_TOKEN secretRef) are minted + rotated by
          // scripts/csa-loom/openlineage-pool-setup.sh (the svc-openlineage
          // Fix-it wizard) — not baked here. ENDPOINT is the IN-VNET console URL
          // stamped onto the Spark pools (informational + the wizard's source of
          // truth); the ingest route itself rejects the public Front Door path.
          [
            { name: 'LOOM_OPENLINEAGE_AUTH_MODE', value: 'entra' }
            { name: 'LOOM_OPENLINEAGE_ENDPOINT', value: 'https://loom-console.${containerPlatformModule.outputs.caeDefaultDomain}/api/lineage/openlineage' }
          ],
          loomMipEnabled ? [
            { name: 'LOOM_MIP_ENABLED', value: 'true' }
          ] : [],
          // SCC labels sidecar wiring — enables label/policy CRUD (create/edit/
          // delete) + policy reads. The MIP and DLP admin surfaces share the
          // SAME scc-labels Function endpoint + host key, so those two env vars
          // are emitted EXACTLY ONCE below under a combined gate; the per-surface
          // flags stay separate. When neither admin is enabled the Console
          // renders the honest *_admin_not_configured gate. (rel-T31/B7.)
          loomMipAdminEnabled ? [
            { name: 'LOOM_MIP_ADMIN_ENABLED', value: 'true' }
          ] : [],
          // Sovereign Graph base for MIP — GCC-High / IL5 use graph.microsoft.us.
          // mip-graph-client reads LOOM_MIP_GRAPH_BASE (defaults to graph.microsoft.com).
          boundary == 'GCC-High' || boundary == 'IL5' ? [
            { name: 'LOOM_MIP_GRAPH_BASE', value: 'https://graph.microsoft.us' }
          ] : [],
          // Custom domain-image gallery storage (honest-gated). The
          // /admin/domains Image tab lists image blobs here; preset swatches +
          // icons work regardless. Precedence: an explicit operator param wins;
          // otherwise fall back to the catalog the module auto-provisioned ADLS
          // (DFS) container URL so the custom-image gallery is wired with NO
          // manual step whenever Purview/catalog storage is deployed. Stays
          // unset (honest "not configured" gate) only when neither is present.
          // No Fabric/OneLake dependency.
          !empty(loomDomainImageStorage) ? [
            { name: 'LOOM_DOMAIN_IMAGE_STORAGE', value: loomDomainImageStorage }
          ] : (!empty(catalog.outputs.domainImagesDfsContainerUrl) ? [
            { name: 'LOOM_DOMAIN_IMAGE_STORAGE', value: catalog.outputs.domainImagesDfsContainerUrl }
          ] : []),
          loomDlpEnabled ? [
            { name: 'LOOM_DLP_ENABLED', value: 'true' }
          ] : [],
          // DLP policy CRUD via the SCC PowerShell sidecar (Graph has no DLP
          // write API). Reuses the same scc-labels Function endpoint+key as label
          // CRUD (emitted once below under the combined gate). Only the
          // LOOM_DLP_ADMIN_ENABLED flag is surface-specific here. When unset the
          // Console renders the honest dlp_admin_not_configured gate while DLP
          // reads / alerts / Restrict-access keep working.
          loomDlpAdminEnabled ? [
            { name: 'LOOM_DLP_ADMIN_ENABLED', value: 'true' }
          ] : [],
          // SCC labels Function endpoint + host key — shared by the MIP and DLP
          // admin surfaces. Emitted EXACTLY ONCE when either admin is enabled so
          // a redeploy can never duplicate these env keys (rel-T31/B7).
          (loomMipAdminEnabled || loomDlpAdminEnabled) ? [
            { name: 'LOOM_SCC_LABELS_ENDPOINT', value: sccLabels.outputs.endpoint }
            { name: 'LOOM_SCC_LABELS_KEY', value: sccLabels.outputs.functionKey }
          ] : [],
          // Govern → Admin view (F2) "View more" embedded report env. The
          // embed BFF gates honestly when LOOM_REPORT_KIND is empty; when set,
          // the matching report/dashboard env vars must also be present.
          !empty(loomReportKind) ? [
            { name: 'LOOM_REPORT_KIND', value: loomReportKind }
          ] : [],
          (loomReportKind == 'powerbi' && !empty(loomGovernPbiWorkspaceId) && !empty(loomGovernPbiReportId)) ? [
            { name: 'LOOM_GOVERN_PBI_WORKSPACE_ID', value: loomGovernPbiWorkspaceId }
            { name: 'LOOM_GOVERN_PBI_REPORT_ID', value: loomGovernPbiReportId }
          ] : [],
          (loomReportKind == 'grafana' && managedGrafanaEnabled) ? [
            { name: 'LOOM_GRAFANA_DASHBOARD_UID', value: loomGrafanaDashboardUid }
          ] : (loomReportKind == 'grafana' && !empty(loomGrafanaDashboardUid) ? [
            { name: 'LOOM_GRAFANA_DASHBOARD_UID', value: loomGrafanaDashboardUid }
          ] : []),
          // F21 Usage page (/admin/usage) "Open analytics" embed — per-cloud,
          // strictly opt-in (the native Fluent charts + Log Analytics telemetry
          // are the always-on default). Power BI is Fabric-family → opt-in only
          // (no-fabric-dependency.md). Gov renders Managed Grafana, never an
          // EmptyState upsell.
          !empty(loomUsageReportKind) ? [
            { name: 'LOOM_USAGE_REPORT_KIND', value: loomUsageReportKind }
          ] : [],
          (loomUsageReportKind == 'powerbi' && !empty(loomUsagePbiWorkspaceId) && !empty(loomUsagePbiReportId)) ? [
            { name: 'LOOM_USAGE_PBI_WORKSPACE_ID', value: loomUsagePbiWorkspaceId }
            { name: 'LOOM_USAGE_PBI_REPORT_ID', value: loomUsagePbiReportId }
          ] : [],
          (loomUsageReportKind == 'grafana' && !empty(loomGrafanaUsageDashboardUid)) ? [
            { name: 'LOOM_GRAFANA_USAGE_DASHBOARD_UID', value: loomGrafanaUsageDashboardUid }
          ] : [],
          // LOOM_GRAFANA_ENDPOINT is emitted EXACTLY ONCE here for whichever
          // grafana embed (Govern report and/or Usage analytics) is active — a
          // single combined gate so a redeploy can never duplicate the env key
          // regardless of which surface uses grafana (rel-T31/B7).
          (managedGrafanaEnabled && (loomReportKind == 'grafana' || loomUsageReportKind == 'grafana')) ? [
            { name: 'LOOM_GRAFANA_ENDPOINT', value: grafana.properties.endpoint }
          ] : [],
          // F6 item-level permissions: the Fabric /share mirror is strictly
          // opt-in and additive — the Azure-native backing (Cosmos
          // item-permissions + ADLS POSIX ACL + Storage data-plane RBAC) is
          // always on and needs NO Fabric workspace. Only set this flag when an
          // operator wants grants ALSO pushed to a bound Fabric item.
          (loomFabricPermissionsEnabled && boundary != 'GCC-High' && boundary != 'IL5') ? [
            { name: 'LOOM_FABRIC_PERMISSIONS_ENABLED', value: 'true' }
          ] : [],
          // Fabric / Power BI Copilot opt-in. The cross-item Copilot is
          // Azure-native (Azure OpenAI) by DEFAULT — these env vars are ONLY
          // injected when an operator explicitly sets loomCopilotBackend='fabric'
          // AND binds a workspace AND the boundary is Commercial/GCC. Never set
          // in GCC-High / IL5 (Fabric Copilot is unavailable in sovereign
          // clouds). With them unset the orchestrator makes ZERO
          // api.fabric.microsoft.com calls (per no-fabric-dependency.md).
          (loomCopilotBackend == 'fabric' && !empty(loomDefaultFabricWorkspace) && boundary != 'GCC-High' && boundary != 'IL5') ? [
            { name: 'LOOM_COPILOT_BACKEND', value: 'fabric' }
            { name: 'LOOM_COPILOT_FABRIC_WORKSPACE', value: loomDefaultFabricWorkspace }
          ] : [],
          loomPowerBiAdminLabels ? [
            { name: 'LOOM_POWERBI_ADMIN_LABELS', value: 'true' }
          ] : [],
          // (LOOM_POWERBI_XMLA_ENDPOINT — the opt-in Premium/Fabric XMLA write
          // surface for semantic-model authoring / Automatic aggregations — is
          // emitted once above under the same !empty(loomPowerbiXmlaEndpoint)
          // gate; the duplicate emission here was a redeploy-order race. rel-T31/B7.)
          // Identity Picker (Entra user/group/SPN search + transitive nested
          // groups) — gated on the Console UAMI's Graph User.Read.All +
          // Group.Read.All + Application.Read.All grants. When false the BFF
          // returns 503 with the exact remediation (no mock principals).
          loomIdentityPickerEnabled ? [
            { name: 'LOOM_IDENTITY_PICKER_ENABLED', value: 'true' }
          ] : [],
          // Workspace ↔ Microsoft 365 group linking (workspace settings → "Teams
          // and SharePoint" tab). When enabled the Console can CREATE an M365
          // group for a workspace (needs the Group.ReadWrite.All Graph grant
          // documented by identity-graph-rbac.bicep). Linking an existing group
          // needs only Group.Read.All. When false the tab gates honestly.
          loomWorkspaceM365LinkEnabled ? [
            { name: 'LOOM_WORKSPACE_M365_LINK', value: 'true' }
          ] : [],
          // Per-domain Entra security-group provisioning for the D2 domain-admin /
          // domain-contributor RBAC tiers. When enabled the Console can CREATE the
          // loom-domain-<id>-admins / -contributors security groups at domain-create
          // time (needs the Group.ReadWrite.All Graph grant documented by
          // identity-graph-rbac.bicep — same AppRole as M365 linking). When false the
          // provisionGroups path gates honestly (503) and the legacy admins[]/
          // contributors model still applies.
          loomDomainGroupProvisioningEnabled ? [
            { name: 'LOOM_DOMAIN_GROUP_PROVISIONING', value: 'true' }
          ] : [],
          // OneLake shortcuts → SharePoint document libraries / OneDrive folders
          // via Microsoft Graph (lakehouse editor → New shortcut → SharePoint /
          // OneDrive). Needs the Console UAMI's Sites.Read.All + Files.Read.All
          // Graph AppRoles (documented by identity-graph-rbac.bicep). When false
          // the SharePoint source renders but the browse/create return 503 with
          // the exact remediation (no mock data) — per no-vaporware.md.
          loomSharepointShortcutsEnabled ? [
            { name: 'LOOM_SHAREPOINT_SHORTCUTS_ENABLED', value: 'true' }
          ] : [],
          // Dedicated per-workspace backing resource-group name prefix used by
          // the workspace create wizard (Advanced → provision a dedicated RG).
          // The Console UAMI needs Contributor at subscription scope to create
          // them; otherwise the wizard records an honest backingRgProvision error.
          [
            { name: 'LOOM_WORKSPACE_RG_PREFIX', value: loomWorkspaceRgPrefix }
          ],
          // Sovereign Microsoft Graph endpoint. Commercial/GCC use the global
          // host; GCC-High uses graph.microsoft.us; IL5/DoD uses
          // dod-graph.microsoft.us. The identity-picker client derives BOTH the
          // base AND the token scope from this value so gov tenants mint a
          // sovereign-scoped token. Existing Graph callers (admin/users,
          // lakehouse/permissions) already read LOOM_GRAPH_BASE, so setting it
          // here also fixes their gov-cloud endpoint in one shot.
          [
            { name: 'LOOM_GRAPH_BASE', value: boundary == 'GCC-High' ? 'https://graph.microsoft.us' : (boundary == 'IL5' ? 'https://dod-graph.microsoft.us' : 'https://graph.microsoft.com') }
          ],
          catalogPrimary == 'unity-catalog-managed' || databricksUnityCatalogEnabled ? [
            // Unity Catalog federation hostname list. Uses the REAL workspace
            // hostname (same source as the singular LOOM_DATABRICKS_HOSTNAME) —
            // NOT a synthesized adb-csa-loom-* name, which never resolves
            // (Databricks workspace URLs embed a non-deterministic id). Empty
            // until patched post-deploy from the DLZ workspaceUrl, so UC gates
            // honestly rather than calling a phantom host (per no-vaporware.md).
            { name: 'LOOM_DATABRICKS_HOSTNAMES', value: effDatabricksHostname }
          ] : [],
          // Unified-lineage system-table warehouse (optional). When set, the
          // /api/.../lineage routes read system.access.table_lineage for the
          // entity-aware (notebook/job/pipeline) lineage depth; empty falls
          // back to the REST lineage-tracking preview. See unified-lineage.ts.
          !empty(loomDatabricksLineageWarehouseId) ? [
            { name: 'LOOM_DATABRICKS_LINEAGE_WAREHOUSE_ID', value: loomDatabricksLineageWarehouseId }
          ] : [],
          // Databricks ACCOUNT API — enables Catalog → Metastores one-click UC
          // metastore attach (account-plane assignment) + the account metastore
          // picker. Empty leaves the attach action gated honestly; registration
          // (persisted to Cosmos) + catalog listing still work without it.
          !empty(loomDatabricksAccountId) ? [
            { name: 'LOOM_DATABRICKS_ACCOUNT_ID', value: loomDatabricksAccountId }
          ] : [],
          !empty(loomDatabricksAccountHost) ? [
            { name: 'LOOM_DATABRICKS_ACCOUNT_HOST', value: loomDatabricksAccountHost }
          ] : [],
          // Fabric API base is always set — the runtime gates on UAMI authz.
          [
            { name: 'LOOM_CLOUD_BOUNDARY', value: boundary }
            { name: 'LOOM_FABRIC_BASE', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://api.fabric.microsoft.us/v1' : 'https://api.fabric.microsoft.com/v1' }
            // Power BI REST base — Azure-Government-backed Power BI host in
            // GCC-High / IL5 (api.powerbigov.us), Commercial host elsewhere.
            // This is a Power BI REST host (NOT a Fabric API host), so it is
            // permitted on the default path per no-fabric-dependency.md. Used by
            // the report Visual Designer's executeQueries calls + measure
            // validation. GCC runs on the Commercial api.powerbi.com host.
            { name: 'LOOM_POWERBI_BASE', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://api.powerbigov.us/v1.0/myorg' : 'https://api.powerbi.com/v1.0/myorg' }
            // Power BI REST AAD scope (GenerateToken / ExportTo / refresh). This
            // is the analysis.* powerbi/api audience and splits 4 ways across the
            // sovereign boundaries — hard-coding the Commercial scope silently
            // 401s against api.powerbigov.us in Gov/DoD. getPbiScope() derives it
            // from LOOM_CLOUD when this is unset; we pin it explicitly per
            // boundary so the paginated-report embed token mints correctly.
            { name: 'LOOM_POWERBI_SCOPE', value: boundary == 'IL5' ? 'https://mil.analysis.usgovcloudapi.net/powerbi/api/.default' : (boundary == 'GCC-High' ? 'https://high.analysis.usgovcloudapi.net/powerbi/api/.default' : (boundary == 'GCC' ? 'https://analysis.usgovcloudapi.net/powerbi/api/.default' : 'https://analysis.windows.net/powerbi/api/.default')) }
            // Semantic-model Model view — OPTIONAL Azure Analysis Services XMLA
            // write endpoint (azure-native, no Fabric). Empty by default: the
            // Loom-native Cosmos backend works without it. Set to the DLZ
            // aas.bicep `xmlaEndpoint` output to enable XMLA writes.
            { name: 'LOOM_AAS_XMLA_ENDPOINT', value: loomAasXmlaEndpoint }
            // Semantic-model backend selector. 'fabric' opts INTO the Fabric REST
            // write path (per no-fabric-dependency.md, strictly opt-in); any other
            // value keeps the azure-native default.
            { name: 'LOOM_SEMANTIC_MODEL_BACKEND', value: loomSemanticModelBackend }
            { name: 'LOOM_FABRIC_ADMIN_BASE', value: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://api.fabric.microsoft.us/v1.0/myorg/admin' : 'https://api.fabric.microsoft.com/v1.0/myorg/admin' }
            // F5/F9 Manage Access — Fabric role mirroring is OPT-IN and only
            // ever allowed in Commercial. GCC-High / IL5 / DoD are sovereign gov
            // boundaries where Fabric is not authorized for production workloads,
            // and even GCC should stay Azure-native by default. Unset → Azure-native only.
            { name: 'LOOM_WORKSPACE_ROLES_FABRIC', value: (loomWorkspaceRolesFabricEnabled && boundary == 'Commercial') ? '1' : '' }
            // SESSION_SECRET is ALWAYS set (not gated on MSAL) so the Console can
            // mint/verify session cookies even on the default push-button deploy
            // before LOOM_MSAL_CLIENT_ID is wired (PRP deploy-readiness gap #3 —
            // "signed-out after Entra login" was caused by SESSION_SECRET being
            // gated behind a non-empty loomMsalClientId). The session-secret ACA
            // secret is likewise always present (see secrets concat below).
            { name: 'SESSION_SECRET', secretRef: 'session-secret' }
          ],
          !empty(effectiveMsalClientId) ? [
            { name: 'LOOM_MSAL_CLIENT_ID', value: effectiveMsalClientId }
            // 'disabled' = sign-in asks only for the basic profile. Use it where users cannot consent to Azure access.
            { name: 'LOOM_SIGN_IN_AZURE_ACCESS', value: string(loomBackends.?signInAzureAccess ?? 'enabled') }
            { name: 'LOOM_MSAL_CLIENT_SECRET', secretRef: 'loom-msal-client-secret' }
            // NOTE: do NOT map this secret to AZURE_CLIENT_SECRET — the Console
            // authenticates to Azure with its MANAGED IDENTITY (AZURE_CLIENT_ID /
            // LOOM_UAMI_CLIENT_ID below). Setting AZURE_CLIENT_SECRET makes
            // @azure/identity's EnvironmentCredential attempt a client-secret
            // login with the UAMI client id → AADSTS7000232 (MSI can't use a
            // secret), which breaks Cost/Monitor/Defender calls. MSAL + Dataverse
            // read LOOM_MSAL_CLIENT_SECRET / LOOM_DATAVERSE_CLIENT_SECRET instead.
            // (SESSION_SECRET is now set unconditionally in the base env above.)
            { name: 'LOOM_UAMI_CLIENT_ID', value: identity.outputs.uamiConsoleClientId }
            // Orchestrator UAMI principal (object) id — the identity a DLZ-attach
            // deploy grants Contributor to. Emitted so script-context.ts can
            // pre-fill the `--assignee-object-id` on every remediation script
            // (no <orchestrator-principal-object-id> placeholder — .claude rule #70).
            { name: 'LOOM_ORCHESTRATOR_PRINCIPAL_ID', value: identity.outputs.uamiOrchestratorPrincipalId }
            // Console UAMI principal (object) id — used by the F16 Azure
            // Connections role check (azure-connections-client) to verify the
            // UAMI holds Storage Blob Data Contributor / Log Analytics
            // Contributor before recording a connection as 'connected'. Falls
            // back to decoding the MI token's oid claim when unset.
            { name: 'LOOM_UAMI_PRINCIPAL_ID', value: identity.outputs.uamiConsolePrincipalId }
            // Microsoft Graph user enrichment — flipped ON by default so
            // /admin/users surfaces displayName + department from Entra.
            // The Console UAMI also needs the Graph Directory.Read.All
            // app-role grant, which the
            // scripts/csa-loom/grant-uami-graph-roles.sh post-deploy
            // bootstrap step performs (idempotent).
            { name: 'LOOM_GRAPH_USERS_ENABLED', value: 'true' }
            // OneLake Security (F7) — Azure-native folder/table ACL roles for
            // lakehouse / mirrored items. The ADLS-ACL backend is enabled when
            // the Console UAMI holds Storage Blob Data Owner (granted by
            // synapse.bicep loomOnelakeSecurityEnabled). Fabric sync is opt-in.
            { name: 'LOOM_ONELAKE_SECURITY_ACL', value: string(loomOnelakeSecurityEnabled) }
            { name: 'LOOM_FABRIC_SECURITY_ENABLED', value: string(loomFabricSecurityEnabled) }
            // (LOOM_SEMANTIC_BACKEND / LOOM_AAS_ENDPOINT / LOOM_AAS_DATABASE are
            // emitted once each in the base env above from the effective-* vars —
            // the single AAS server owner is aas-server.bicep. rel-T31/B7.)
            // Dataverse auth — UAMIs can't be Dataverse Application Users
            // (Microsoft platform restriction), so re-use the MSAL Web App
            // SP credentials. The SP must be registered as a Dataverse
            // Application User with System Administrator role on every
            // env Loom should read. See docs/fiab/dataverse-app-user.md.
            { name: 'LOOM_DATAVERSE_CLIENT_ID', value: effectiveMsalClientId }
            { name: 'LOOM_DATAVERSE_CLIENT_SECRET', secretRef: 'loom-msal-client-secret' }
            { name: 'LOOM_DATAVERSE_TENANT_ID', value: tenant().tenantId }
            // Power Platform environment for the data-agent "Publish to Microsoft
            // 365 Copilot" action (Copilot Studio agent + Teams/M365 Copilot
            // channel via Dataverse). Empty = editor lists discoverable envs +
            // honest-gates. See docs/fiab/dataverse-app-user.md.
            { name: 'LOOM_COPILOT_STUDIO_ENVIRONMENT_ID', value: loomCopilotStudioEnvironmentId }
            // Power Apps canvas web-player base for the in-Loom "Play / embed"
            // tab + Studio tab (powerplatform-client.powerAppPlayerEmbedUri).
            // Commercial = apps.powerapps.com (the code default). Sovereign
            // clouds override: GCC/GCC-H = apps.gov.powerapps.us,
            // DoD = apps.appsplatform.us. Empty = code falls back to commercial.
            { name: 'LOOM_POWERAPPS_PLAYER_BASE', value: powerAppsPlayerBase }
            // Power Platform control-plane host overrides for sovereign clouds
            // (powerplatform-client BAP_BASE / POWERAPPS_BASE / FLOW_BASE).
            // Empty = code defaults to the Commercial hosts. For GCC/GCC-High/DoD
            // set these so environment lifecycle, apps, flows, and connections
            // target the *.gov / *.us control planes. Dataverse-scoped authoring
            // (tables, flow definitions) is per-env (<org>.crm.dynamics.com) and
            // auto-sovereign — no override needed.
            { name: 'LOOM_BAP_BASE', value: powerPlatformBapBase }
            { name: 'LOOM_POWERAPPS_BASE', value: powerPlatformPowerAppsBase }
            { name: 'LOOM_FLOW_BASE', value: powerPlatformFlowBase }
            // AI Foundry model-hosting account — used by the hub editor's
            // Models / Quota / Keys / Networking / RBAC tabs and the
            // data-agent test chat. Empty when AI Foundry isn't deployed.
            { name: 'LOOM_FOUNDRY_RG', value: byoFoundryRg }
            { name: 'LOOM_FOUNDRY_SUB', value: byoFoundrySub }
            { name: 'LOOM_FOUNDRY_NAME', value: (aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.hubName : '' }
            // Azure AI Content Safety endpoint — copilot persona moderation
            // pipeline (Prompt Shields + harm analyze). Default-ON: the dedicated
            // ContentSafety account when contentSafetyEnabled, else the multi-service
            // AIServices /contentsafety data plane (loomAiEnrichEndpoint). Empty only
            // when neither is deployed (BYO Foundry + Content Safety off) → the
            // Console honest-gates with a warning MessageBar (no silent pass).
            { name: 'LOOM_CONTENT_SAFETY_ENDPOINT', value: contentSafetyEnabled ? contentSafety!.outputs.endpoint : loomAiEnrichEndpoint }
            { name: 'NEXT_PUBLIC_LOOM_CONTENT_SAFETY_ENDPOINT', value: contentSafetyEnabled ? contentSafety!.outputs.endpoint : loomAiEnrichEndpoint }
            // AI-enrichment pipeline activities (SVC-1 / SVC-8) — Document Intelligence
            // / Vision / Language / Translator data planes on the DEFAULT multi-service
            // AIServices account (loomAiEnrichEndpoint = the agentFoundry / aiFoundry
            // cognitiveservices.azure.com custom-domain endpoint). Default-ON: each
            // ships the server var (read by the clients + preview route) AND its
            // NEXT_PUBLIC_ canvas-prefill mirror (activity-catalog.ts). Empty only when
            // no Foundry account is deployed (BYO) → honest infra gate on the node.
            { name: 'LOOM_DOCINTEL_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'NEXT_PUBLIC_LOOM_DOCINTEL_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'LOOM_VISION_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'NEXT_PUBLIC_LOOM_VISION_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'LOOM_LANGUAGE_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'NEXT_PUBLIC_LOOM_LANGUAGE_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'LOOM_TRANSLATOR_ENDPOINT', value: loomAiEnrichEndpoint }
            { name: 'NEXT_PUBLIC_LOOM_TRANSLATOR_ENDPOINT', value: loomAiEnrichEndpoint }
            // Translator on a single-region (multi-service) resource requires the
            // region on the Ocp-Apim-Subscription-Region header alongside the AAD
            // token (ai-translator-client.ts) — the deployment region.
            { name: 'LOOM_TRANSLATOR_REGION', value: location }
            // Azure ML workspace for notebook Library & Environment management
            // (aml-environments-client.ts) AND MLflow experiment tracking
            // (ml-experiment "Runs & metrics" tab, mlflow-client.ts). Default is
            // the hub-attached AML PROJECT workspace (ai-foundry amlProject) —
            // Foundry HUBS reject serverless/batch job submission ("Batch jobs
            // should not be submitted from workspacehub directly", live receipt
            // 2026-07-17), and projects share the hub's compute instances. Falls
            // back to the hub name only on classic kind=Default boundaries;
            // loomAmlWorkspace / loomAmlRg override to a dedicated AML workspace.
            // Falls back to LOOM_FOUNDRY_NAME/_RG in code when empty. No Fabric dep.
            { name: 'LOOM_AML_WORKSPACE', value: !empty(amlWorkspaceName) ? amlWorkspaceName : (!empty(loomAmlWorkspace) ? loomAmlWorkspace : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? (!empty(aiFoundry!.outputs.amlProjectName) ? aiFoundry!.outputs.amlProjectName : aiFoundry!.outputs.hubName) : '')) }
            { name: 'LOOM_AML_RG', value: !empty(amlWorkspaceRg) ? amlWorkspaceRg : (!empty(loomAmlRg) ? loomAmlRg : byoFoundryRg) }
            // Always-on default AML Compute Instance the deploy-planner provisions
            // (ml-workspace.bicep defaultCiName). The notebook editor auto-selects
            // this CI when workspaceType==='aml' and no compute is chosen, so the
            // "No Azure ML Compute Instance is available" gate clears with zero
            // post-deploy steps. Empty when the AML workspace isn't provisioned →
            // the editor honest-gates as before. IDLE_TTL surfaces the configured
            // auto-shutdown for the compute UI.
            { name: 'LOOM_AML_DEFAULT_COMPUTE', value: loomAmlDefaultCompute }
            { name: 'LOOM_AML_COMPUTE_IDLE_TTL', value: loomAmlComputeIdleTtl }
            // Per-user notebook Compute Instance policy (notebook-compute-pool
            // module above) — multi-user AML: aml-client.ts perUserCiPolicy()
            // + /api/aml/compute-instances/mine read these four values.
            { name: 'LOOM_AML_PERUSER_ENABLED', value: notebookComputePool.outputs.perUserEnabledEnv }
            { name: 'LOOM_AML_CI_SIZE', value: notebookComputePool.outputs.perUserVmSizeEnv }
            { name: 'LOOM_AML_CI_IDLE_TTL', value: notebookComputePool.outputs.perUserIdleTtlEnv }
            { name: 'LOOM_AML_CI_MAX', value: notebookComputePool.outputs.maxPerTenantEnv }
            { name: 'LOOM_AOAI_ACCOUNT', value: !empty(existingFoundryAccountName) ? existingFoundryAccountName : (aiFoundryEnabled ? aiFoundry!.outputs.aiServicesAccountName : '') }
            // The model-hosting account lives in this admin-plane RG. foundry-cs-client.ts
            // reads LOOM_AOAI_RG (falls back to LOOM_FOUNDRY_RG, but pin it explicitly).
            { name: 'LOOM_AOAI_RG', value: byoFoundryRg }
            { name: 'LOOM_AOAI_SUB', value: byoFoundrySub }
            // Foundry region — foundry-client.ts reads this for region-scoped
            // quota/model calls; falls back to a hard-coded 'eastus2' otherwise.
            { name: 'LOOM_FOUNDRY_REGION', value: location }
            // ML Experiment editor — Azure ML MLflow tracking. LOOM_AML_WORKSPACE
            // / LOOM_AML_RG are already set above (shared with aml-environments-
            // client AND the notebook "Azure ML" compute path in aml-client.ts →
            // list/start Compute Instances, list datastores, submit Command jobs);
            // mlflow-client.ts also reads LOOM_AML_REGION +
            // LOOM_SUBSCRIPTION_ID to construct the Commercial / GCC / sovereign
            // tracking URI automatically (amlDataPlaneHost picks the right host).
            // IL5 / GCC-High may instead pin an explicit tracking URI below.
            //
            // Standalone Azure ML workspace coordinates also back aml-client.ts
            // (resolveAmlTarget): the AML control-plane navigator (computes /
            // datastores / jobs / models / schedules / environments) and the
            // notebook AML toggle. Empty values fall back to LOOM_FOUNDRY_* /
            // LOOM_SUBSCRIPTION_ID in the resolver, so an AI Foundry hub doubles
            // as the AML workspace without extra config. The deploy-planner
            // mlWorkspace module provisions a dedicated workspace + grants the
            // Console UAMI AzureML Data Scientist. No Fabric dependency. Cloud
            // routing is handled at runtime.
            { name: 'LOOM_AML_REGION', value: empty(loomAmlRegion) ? location : loomAmlRegion }
            { name: 'LOOM_AML_RESOURCE_GROUP', value: loomAmlResourceGroup }
            { name: 'LOOM_AML_SUBSCRIPTION', value: loomAmlSubscription }
            // IL5 / GCC-High may set an explicit tracking URI when auto-
            // construction can't express the boundary-specific / private-link
            // shape. Empty in Commercial / GCC, where auto-construction applies.
            // When set, mlflow-client.ts uses it verbatim (highest priority).
            { name: 'LOOM_MLFLOW_TRACKING_URI', value: loomMlflowTrackingUri }
            // Foundry Agent Service (data-plane) — backs the data-agent Publish flow +
            // the Foundry agent editor. The dedicated Agent Service account
            // (foundry-project.bicep, aifndry-loom-<location>) takes precedence;
            // otherwise fall back to the shared Hub's project (ai-foundry.bicep).
            // Empty when neither is deployed.
            { name: 'LOOM_FOUNDRY_PROJECT_ENDPOINT', value: agentFoundryCreate ? agentFoundry!.outputs.projectEndpoint : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.projectEndpoint : '') }
            // Foundry ACCOUNT-level endpoint (alias of the project endpoint for
            // self-audit's anyOf: LOOM_AOAI_ENDPOINT | LOOM_FOUNDRY_PROJECT_ENDPOINT
            // | LOOM_FOUNDRY_ENDPOINT). Sourced from the dedicated Agent Service
            // account (aoaiEndpoint) when present, else the shared Foundry hub's
            // AI Services account endpoint. Empty when neither is deployed.
            { name: 'LOOM_FOUNDRY_ENDPOINT',         value: agentFoundryCreate ? agentFoundry!.outputs.aoaiEndpoint : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.aiServicesEndpoint : (!empty(existingFoundryAccountName) ? byoFoundryEndpoint : '')) }
            { name: 'LOOM_FOUNDRY_PROJECT_ID',       value: agentFoundryCreate ? agentFoundry!.outputs.projectId : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.projectId : '') }
            // #4185 — the name the CODE reads. evaluation.ts and prompt-flow.ts
            // both read the BARE var; nothing reads _NAME. Emitting only _NAME
            // meant a default deploy left both provisioners gated on a value the
            // platform had already computed. Same expression for both, so they
            // cannot diverge again.
            { name: 'LOOM_FOUNDRY_PROJECT',          value: loomFoundryProjectNameValue }
            // Retained: documented in docs/fiab/v3-tenant-bootstrap.md and
            // emitted since before #4185. Now shares the expression above, which
            // also gives it the shared-hub fallback it previously lacked.
            { name: 'LOOM_FOUNDRY_PROJECT_NAME',     value: loomFoundryProjectNameValue }
            // AOAI inference endpoint + model deployment names for the Agent
            // Service account. Consumed by the AOAI clients (chat + embeddings).
            // AOAI inference endpoint + model deployment names. Sourced from the
            // dedicated Agent Service account when present, else from the shared
            // Foundry hub (so the AI Functions Gov/AOAI path works on a hub-only
            // deploy — the deployment is then discovered from the hub connections
            // by resolveAoaiTarget()).
            { name: 'LOOM_AOAI_ENDPOINT',          value: agentFoundryCreate ? agentFoundry!.outputs.aoaiEndpoint : (!empty(existingFoundryAccountName) ? byoFoundryEndpoint : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.aoaiInferenceEndpoint : '')) }
            // Deployment-name resolution order: dedicated Agent Service account
            // (agentFoundry, default on) → an explicit BYO deployment → the shared
            // Foundry hub's default model (ai-foundry.bicep now deploys gpt-4o-mini
            // on its AIServices account by default). The hub fallback is what makes
            // LOOM_AOAI_ENDPOINT (already wired to aiFoundry's inference endpoint
            // below) actually resolve a model on a hub-only / partial deploy — the
            // exact gap that left the live estate's aoai-csa-loom account with NO
            // deployment and the self-audit warning "No AOAI model deployment resolved".
            { name: 'LOOM_AOAI_CHAT_DEPLOYMENT',   value: agentFoundryCreate ? agentFoundry!.outputs.chatDeployment : (!empty(byoFoundryChatDeployment) ? byoFoundryChatDeployment : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.defaultChatDeploymentName : '')) }
            // The copilot/data-agent orchestrators read LOOM_AOAI_DEPLOYMENT (not
            // the _CHAT_ variant) to resolve the model — keep both in sync so the
            // Copilot/data-agent chat works out of the box (the "no AOAI model"
            // gap was exactly this name mismatch on the live deploy).
            { name: 'LOOM_AOAI_DEPLOYMENT',        value: agentFoundryCreate ? agentFoundry!.outputs.chatDeployment : (!empty(byoFoundryChatDeployment) ? byoFoundryChatDeployment : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.defaultChatDeploymentName : '')) }
            // AOAI Chat Completions API version. resolveAoaiTarget() reads
            // process.env.LOOM_AOAI_API_VERSION (default 2024-10-21). Exposing it
            // here lets operators advance the version (e.g. for o-series reasoning
            // models) without a code change. Cloud-invariant — only the data-plane
            // host differs per boundary, derived above from environment().
            { name: 'LOOM_AOAI_API_VERSION',       value: loomAoaiApiVersion }
            // AOAI Evals (preview) + fine-tuning/files (v1) API versions. The
            // foundry-cs-client reads LOOM_AOAI_EVALS_API_VERSION (default
            // 'preview') for the evals data-plane and LOOM_AOAI_FT_API_VERSION
            // (default 2024-10-21) for fine_tuning/jobs + /files. Cloud-invariant —
            // only the host differs per boundary.
            { name: 'LOOM_AOAI_EVALS_API_VERSION', value: loomAoaiEvalsApiVersion }
            { name: 'LOOM_AOAI_FT_API_VERSION',    value: loomAoaiFtApiVersion }
            // AOAI token audience by cloud (public: cognitiveservices.azure.com,
            // Gov: cognitiveservices.azure.us). Derived from the ARM environment()
            // built-in so no new parameter is needed. Read by the NL2KQL + Notebook
            // assist routes (process.env.LOOM_AOAI_AUDIENCE) to mint the bearer.
            { name: 'LOOM_AOAI_AUDIENCE',          value: environment().suffixes.storage != 'core.windows.net' ? 'https://cognitiveservices.azure.us' : 'https://cognitiveservices.azure.com' }
            { name: 'LOOM_AOAI_EMBED_DEPLOYMENT',  value: agentFoundryCreate ? agentFoundry!.outputs.embedDeployment : byoFoundryEmbedDeployment }
            // OPT-IN multimodal AI columns (G2). Empty unless the operator sets a
            // vision-capable deployment; the table AI-functions route honest-gates
            // image/document inputs with the exact env var when unset.
            { name: 'LOOM_AOAI_VISION_DEPLOYMENT', value: loomAoaiVisionDeployment }
            // Model-strategy (AIF-12 / M3): the "mini" (cheap/lightweight) + "strong"
            // (reasoning) tier deployments the Loom-native model tier router routes
            // to DAY-ONE (lib/foundry/model-tier-router.ts reads these as the env
            // fallback for modelTiers.{mini,strong}; tenant Copilot config still
            // overrides). On an ADOPTED AOAI account there is no agentFoundry module
            // to read, so these bind to the adopted account's own mini / reasoning
            // deployments (resolved by the wizard / plan into adopt.foundry.extra),
            // falling back to its chat deployment. They are only '' when AOAI is
            // genuinely absent — NOT merely because the operator brought their own.
            { name: 'LOOM_AOAI_MINI_DEPLOYMENT',   value: agentFoundryCreate ? agentFoundry!.outputs.miniDeployment : effByoMiniDeployment }
            { name: 'LOOM_AOAI_STRONG_DEPLOYMENT', value: agentFoundryCreate ? agentFoundry!.outputs.strongDeployment : effByoStrongDeployment }
            // N11 / N12 tuning knobs — emitted EMPTY on purpose. Both features are
            // DEFAULT-ON with code defaults (GraphRAG traversal depth 2; bounded
            // NL2SQL self-healing repair attempts 2) and are 100% functional
            // unset; these entries exist so an operator can tune them from
            // /admin/env-config (the shared env-apply write path) without a bicep
            // edit. Turning GraphRAG grounding OFF is the FLAG0 runtime flag
            // n11-graphrag-grounding, never an env var.
            { name: 'LOOM_GRAPHRAG_MAX_HOPS',            value: '' }
            { name: 'LOOM_NL2SQL_REPAIR_MAX_ATTEMPTS',   value: '' }
            // Model-strategy M4 — OPT-IN APIM AI-gateway routing (default OFF /
            // direct). LOOM_AOAI_VIA_APIM flips the console onto the APIM gateway;
            // LOOM_AOAI_APIM_URL is the gateway URL, emitted ONLY when the AI-gateway
            // was actually authored (aoaiApimGatewayEnabled + Loom-provisioned APIM).
            // When the gateway is unauthored/unreachable the console falls back to the
            // direct-with-managed-identity path automatically (Gov). No live AI behavior
            // change until aoaiViaApim is flipped on.
            { name: 'LOOM_AOAI_VIA_APIM',  value: string(aoaiViaApim) }
            { name: 'LOOM_AOAI_APIM_URL',  value: (apimEnabled && empty(existingApimName) && aoaiApimGatewayEnabled) ? apim!.outputs.aoaiGatewayUrl : '' }
            // Inline code completion (ghost text) deployment. Explicit
            // loomAoaiCompletionDeployment wins; otherwise the Foundry the module
            // output (empty unless a dedicated slot was deployed). When empty the
            // /api/copilot/complete route falls back to LOOM_AOAI_DEPLOYMENT.
            { name: 'LOOM_AOAI_COMPLETION_DEPLOYMENT', value: !empty(loomAoaiCompletionDeployment) ? loomAoaiCompletionDeployment : (agentFoundryCreate ? agentFoundry!.outputs.completionDeployment : '') }
            // SQL editor Copilot (Fix / Explain / NL→T-SQL + inline ghost text).
            // Explicit loomAzureOpenAiEndpoint wins; otherwise reuse the Foundry
            // Agent Service AOAI endpoint. When both are empty the copilot route
            // returns an honest 503 gate naming this var + the Cognitive Services
            // OpenAI User role. LOOM_AOAI_DEPLOYMENT (above) supplies the model.
            { name: 'LOOM_AZURE_OPENAI_ENDPOINT',  value: !empty(loomAzureOpenAiEndpoint) ? loomAzureOpenAiEndpoint : (agentFoundryCreate ? agentFoundry!.outputs.aoaiEndpoint : byoFoundryEndpoint) }
            { name: 'LOOM_DAB_PREVIEW_URL',        value: dabRuntimeActive ? dabRuntime!.outputs.dabPreviewUrl : '' }
            // E2 copilot-evaluator — the eval-harness JOB's ARM resource id so
            // the admin "Run now" (E5) + gate surface can start an execution.
            // B-FN (2026-07-27): the evaluator is an ACA job, not a Y1 Function,
            // so this is an ARM id instead of an https host with a host key.
            // Computed with resourceId() rather than the module output ON
            // PURPOSE: the job module consumes containerPlatformModule outputs,
            // so reading its output here would make the two modules circular.
            // The name is fixed by copilot-evaluator-job.bicep, so the id is
            // deterministic.
            { name: 'LOOM_COPILOT_EVALUATOR_JOB_ID', value: copilotEvaluatorActive ? resourceId('Microsoft.App/jobs', 'loom-copilot-evaluator') : '' }
            // #3321 — these two lived ONLY in the ELSE branch of this ternary
            // (the !empty(effectiveMsalClientId) FALSE path), so an estate with a
            // working MSAL client id — i.e. every correctly-configured one — never
            // received them. Measured live: loomIqMcpEnabled was passed TRUE and
            // LOOM_IQ_MCP_ENABLED was absent from all 435 console env vars, while
            // its neighbours from the TRUE branch were present.
            { name: 'LOOM_IQ_MCP_ENABLED', value: string(loomIqMcpEnabled) }
            { name: 'LOOM_PIPELINE_CI_ENABLED', value: string(loomPipelineCiEnabled) }
          ] : [
            { name: 'LOOM_UAMI_CLIENT_ID', value: identity.outputs.uamiConsoleClientId }
            { name: 'LOOM_UAMI_PRINCIPAL_ID', value: identity.outputs.uamiConsolePrincipalId }
            { name: 'LOOM_ORCHESTRATOR_PRINCIPAL_ID', value: identity.outputs.uamiOrchestratorPrincipalId }
            { name: 'LOOM_GRAPH_USERS_ENABLED', value: 'true' }
            // OneLake Security (F7) — Azure-native folder/table ACL roles for
            // lakehouse / mirrored items. The ADLS-ACL backend is enabled when
            // the Console UAMI holds Storage Blob Data Owner (granted by
            // synapse.bicep loomOnelakeSecurityEnabled). Fabric sync is opt-in.
            { name: 'LOOM_ONELAKE_SECURITY_ACL', value: string(loomOnelakeSecurityEnabled) }
            { name: 'LOOM_FABRIC_SECURITY_ENABLED', value: string(loomFabricSecurityEnabled) }
            // (LOOM_SEMANTIC_BACKEND / LOOM_AAS_ENDPOINT / LOOM_AAS_DATABASE are
            // emitted once each in the base env above from the effective-* vars —
            // the single AAS server owner is aas-server.bicep. rel-T31/B7.)
            // Fabric IQ unified MCP tool surface (/api/iq/mcp). Off → the
            // token (external-agent) path is rejected; Console-session callers
            // always work. On → Agent 365 / Foundry can ground on ontology +
            // semantic + live-signals via the shared internal Bearer token.
            { name: 'LOOM_IQ_MCP_ENABLED', value: string(loomIqMcpEnabled) }
            // Headless CI Bearer-token path on the deployment-pipeline routes
            // (/api/deployment-pipelines/loom/**). Off → only Console-session
            // callers; the Azure DevOps / GitHub Actions task is rejected. On →
            // the CSA Loom DevOps task can drive deploys + management using the
            // shared internal Bearer token (or a dedicated LOOM_CI_TOKEN secret).
            { name: 'LOOM_PIPELINE_CI_ENABLED', value: string(loomPipelineCiEnabled) }
          ],
          // MAF orchestration tier (GCC-High / IL5). When the loom-copilot-maf
          // Container App deploys, set LOOM_MAF_ENDPOINT so copilot-orchestrator
          // auto-routes Gov turns to it, plus the shared internal token used to
          // authenticate the MAF → Console tool-dispatch callback.
          copilotMafActive ? [
            { name: 'LOOM_MAF_ENDPOINT', value: copilotMaf!.outputs.mafInternalEndpoint }
          ] : [],
          // Shared internal trust token — ALWAYS wired. It authenticates the
          // VNet-internal callbacks from the MAF tier, the setup-orchestrator,
          // topology register-domain AND the always-deployed scheduled jobs
          // (cost-anomaly-monitor, copilot-evaluator, asset-reconciler,
          // lineage-extractor, report-subscriptions), each of which is handed
          // `internalToken: loomInternalToken` UNCONDITIONALLY below. The two
          // EXTERNAL paths get their own dedicated secret and no longer fall
          // back to this.
          //
          // Until 2026-08-07 this was gated on
          // `(copilotMafActive || loomIqMcpEnabled || loomPipelineCiEnabled)`,
          // which was wrong TWICE over:
          //   1. FUNCTIONAL — with all three off, bicep still handed the token to
          //      those jobs, but the Console never learned to accept it.
          //      isValidInternalToken() does `if (!expected) return false`
          //      (lib/auth/internal-token.ts:45), so EVERY one of those internal
          //      callbacks failed closed on an otherwise healthy estate.
          //   2. DEPLOY — the matching secret was gated on the same expression,
          //      so the DECLARED SECRET SET VARIED BETWEEN RUNS of the same
          //      template. When a run resolved all three false while a live
          //      revision still referenced the secret, ARM refused the whole
          //      app-deployments module with ContainerAppSecretInUse (which is
          //      ARM protecting the running app — see the secrets concat below).
          // The token is deterministic and always computable, so there is no
          // reason to make either the env or the secret conditional.
          [
            { name: 'LOOM_INTERNAL_TOKEN', secretRef: 'loom-internal-token' }
          ],
          // Dedicated per-service Bearer for the IQ MCP external-agent path
          // (rel-T10/B3). Set → isValidIqToken accepts ONLY this token, never the
          // shared internal one, so a leak of the token handed to Agent 365 /
          // Foundry cannot reach the MAF callback or the CI path.
          loomIqMcpEnabled ? [
            { name: 'LOOM_IQ_MCP_TOKEN', secretRef: 'loom-iq-mcp-token' }
          ] : [],
          // Dedicated per-service Bearer for the deployment-pipeline CI path
          // (rel-T10/B3). Set → isValidCiToken accepts ONLY this token, isolating
          // the ADO / GitHub Actions credential from the internal + IQ secrets.
          loomPipelineCiEnabled ? [
            { name: 'LOOM_CI_TOKEN', secretRef: 'loom-ci-token' }
          ] : [],
          // N8 lab 1 — DuckLake catalog metadata store (gate svc-ducklake-catalog).
          // The DSN carries a password, so it is bound as a Key Vault secretRef
          // and NEVER as a plain env value. Present whenever the Postgres store
          // deployed; when the sovereign Postgres quota gate trips
          // (postgresQuotaAvailable=false) the var is simply absent and the
          // DuckLake editor renders in full with its honest Fix-it.
          ducklakeCatalogActive ? [
            { name: 'LOOM_DUCKLAKE_CATALOG_URL', secretRef: 'loom-ducklake-catalog-url' }
          ] : [],
          // N2b/N3 — loom-duckdb serving tier (gate svc-loom-duckdb). The engine
          // that runs DuckLake's ATTACH and every other DuckDB-backed surface.
          // Round 2: these two vars were emitted by NO bicep before this change,
          // which is what made svc-ducklake-catalog cosmetic on a fresh deploy.
          // LOOM_FLIGHTSQL_URL is empty when the Flight wire is off — the module
          // returns '' and the ADBC/JDBC panel honest-gates on it.
          duckdbTierActive ? [
            { name: 'LOOM_DUCKDB_URL', value: 'https://${duckdbTier!.outputs.fqdn}' }
            { name: 'LOOM_FLIGHTSQL_URL', value: duckdbTier!.outputs.flightEndpoint }
          ] : [],
          [
            { name: 'LOOM_FLIGHT_TICKET_SECRET', secretRef: 'flight-ticket-secret' }
            { name: 'LOOM_FLIGHT_TICKET_KEY_ID', value: uniqueString(loomFlightTicketSecret) }
          ],
          // N7a streaming tier — the Postgres-wire credential the BFF presents to
          // loom-risingwave. A secretRef, NEVER `value:`: this is the only thing
          // that distinguishes the Console from loom-script-runner and
          // loom-udf-runtime, which share the same Container Apps environment and
          // draw pod IPs from the same infrastructure subnet (so no ACA IP rule
          // could have separated them). Present ONLY when the tier is deployed —
          // the KV secret does not exist otherwise, and a dangling keyVaultUrl
          // secretRef would fail the CONSOLE revision, not just the feature.
          risingwaveActive ? [
            { name: 'LOOM_RISINGWAVE_PASSWORD', secretRef: 'loom-risingwave-password' }
          ] : [],
          // #2642 — the sovereign OSS cache's `requirepass` value. A secretRef,
          // NEVER `value:`, and present ONLY when the tier is deployed: the KV
          // secret does not exist otherwise, and a dangling keyVaultUrl secretRef
          // fails the CONSOLE revision rather than just the feature. With it set,
          // redis-cache-client.ts takes its access-key AUTH branch instead of the
          // Entra one — Valkey has no Entra data plane, so that selection is the
          // difference between a working tier and a silent auth failure.
          redisOssActive ? [
            { name: 'LOOM_RESULT_CACHE_REDIS_PASSWORD', secretRef: 'loom-redis-oss-password' }
          ] : [],
          // MCP stdio→HTTP/SSE bridge (apps/fiab-mcp-bridge). Deployed alongside
          // the other Loom apps; the External-MCP panel reads this to offer the
          // bridged npx/uvx servers for one-click registration. Empty when the
          // apps tier is off → the panel shows the honest gate.
          deployAppsEnabled ? [
            { name: 'LOOM_MCP_BRIDGE_URL', value: 'http://loom-mcp-bridge' }
          ] : []
        )
        secrets: concat(
          [
            // SESSION_SECRET is ALWAYS present (the env references it
            // unconditionally — PRP deploy-readiness gap #3). KV-backed when the
            // entra-app-registration script wrote a stable secret to Key Vault;
            // otherwise the inline stable per-RG GUID (or explicit param value)
            // so sign-ins survive redeploys even on a bicep-only day-one deploy.
            sessionSecretKvBacked
              ? { name: 'session-secret', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/session-secret', identity: identity.outputs.uamiConsoleId }
              : { name: 'session-secret', value: empty(loomSessionSecret) ? guid(loomGeneratedSecretSeed, 'loom-session-secret-v1') : loomSessionSecret }
            // Synapse Spark → LA shared key (LOOM_SPARK_LA_KEY secretRef). Always
            // present — sourced from the always-deployed monitoring LAW's listKeys.
            { name: 'spark-la-key', value: monitoring.outputs.lawSharedKey }
            // Airflow REST Basic-auth password (rel-T86). ALWAYS present — the
            // console env references LOOM_AIRFLOW_PASSWORD unconditionally. Same
            // UNPREDICTABLE seed-derived value the airflow module gives the host,
            // so the Console authenticates the managed webserver. Unused when the
            // host is off (LOOM_AIRFLOW_ENDPOINT is '' → the editor honest-gates).
            { name: 'loom-airflow-admin-password', value: airflowAdminPassword }
            // MIGRATION ALIAS (2026-08-07) — the pre-rename name of the secret
            // directly above. Live consoles provisioned before the
            // `airflow-admin-password` → `loom-airflow-admin-password` rename
            // still have revisions whose LOOM_AIRFLOW_PASSWORD binds the OLD
            // name, and ARM refuses to delete a secret an active revision
            // references (ContainerAppSecretInUse) — so a bare rename against a
            // live app is un-deployable. Declaring BOTH names with the SAME
            // value is the documented migration order (add the new name, keep
            // the old until no revision references it):
            // https://learn.microsoft.com/azure/container-apps/manage-secrets
            // The env above binds the NEW name only; this entry exists purely so
            // the old revision keeps resolving until it is superseded.
            // SAFE TO DELETE once every estate (Commercial + Gov) has rolled a
            // revision that no longer references it — tracked for cleanup.
            { name: 'airflow-admin-password', value: airflowAdminPassword }
          ],
          // N7a streaming tier root credential — the SAME Key Vault secret the
          // engine resolves, so the two never drift. Present only when the tier
          // is deployed (see the matching env entry above).
          risingwaveActive ? [
            { name: 'loom-risingwave-password', keyVaultUrl: risingwaveRootPasswordSecretUri, identity: identity.outputs.uamiConsoleId }
          ] : [],
          // #2642 — the SAME Key Vault secret the cache resolves, so the two can
          // never drift. Present only when the tier is deployed (see the matching
          // env entry above).
          redisOssActive ? [
            { name: 'loom-redis-oss-password', keyVaultUrl: redisOssPasswordSecretUri, identity: identity.outputs.uamiConsoleId }
          ] : [],
          !empty(effectiveMsalClientId) ? [
            // MSAL client secret — KV-backed when the entra-app-registration
            // script provisioned + stored it (the PRP "secret in Key Vault"
            // intent); otherwise the explicit param value (BYO existing app).
            msalSecretKvBacked
              ? { name: 'loom-msal-client-secret', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/loom-msal-client-secret', identity: identity.outputs.uamiConsoleId }
              : { name: 'loom-msal-client-secret', value: loomMsalClientSecret }
            // MIGRATION ALIAS (2026-08-07) — the pre-consolidation dedicated
            // Dataverse secret. Dataverse now deliberately re-uses the MSAL Web
            // App SP credential (UAMIs cannot be Dataverse Application Users), so
            // the LOOM_DATAVERSE_CLIENT_SECRET env above binds
            // `loom-msal-client-secret` and this dedicated secret is no longer
            // referenced by NEW revisions. It is still referenced by live
            // revisions provisioned before that consolidation, and ARM refuses to
            // delete a secret an active revision references
            // (ContainerAppSecretInUse), so it is declared here from the SAME
            // source as the MSAL secret — identical value, no divergence, and
            // no new literal in the template.
            //
            // NOTE this does NOT touch `loom-msal-client-secret` itself: it adds
            // a second ACA secret entry resolving the same Key Vault URI (or the
            // same param on the BYO path). The rotation-drift hazard in #3056 is
            // unchanged by this entry — it neither introduces nor widens it.
            // SAFE TO DELETE once no revision references it — tracked for cleanup.
            msalSecretKvBacked
              ? { name: 'loom-dataverse-client-secret', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/loom-msal-client-secret', identity: identity.outputs.uamiConsoleId }
              : { name: 'loom-dataverse-client-secret', value: loomMsalClientSecret }
          ] : [],
          !empty(effectiveMapsAccount) ? [
            // Read from KV at deploy time. The azure-maps module wrote the
            // primary key here as 'loom-azure-maps-primary-key' on the
            // Loom Key Vault.
            { name: 'loom-azure-maps-key', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${loomAzureMapsKeySecretName}', identity: identity.outputs.uamiConsoleId }
          ] : [],
          // Posture-refresh Function host key — stored in KV post-deploy as
          // 'loom-posture-function-key' (see azure-functions/posture-refresh/DEPLOYMENT.md).
          // Declared ONLY when postureFunctionKeyBound: ARM resolves a
          // keyVaultUrl secret at revision provision, so declaring it before
          // the secret exists fails the whole Console revision.
          postureFunctionKeyBound ? [
            { name: 'loom-posture-function-key', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${loomPostureFunctionKeySecretName}', identity: identity.outputs.uamiConsoleId }
          ] : [],
          // O1 — on-call webhook URL (operator-created KV secret, default name
          // loom-alert-webhook-url; docs/fiab/runbooks/on-call.md). Only bound
          // when observabilityConfig.alertWebhookEnabled — empty-safe day-one.
          alertWebhookEnabled ? [
            { name: 'loom-alert-webhook-url', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${alertWebhookSecretName}', identity: identity.outputs.uamiConsoleId }
          ] : [],
          // Paginated-report-renderer Function host key — declared ONLY when
          // paginatedRenderKeyBound: ARM resolves a secretRef at provision
          // time, so declaring it before the secret is known to exist would
          // fail the Console revision (#4779). Stored in Key Vault as
          // 'loom-paginated-render-key' by a manual step today — see
          // azure-functions/paginated-report-renderer/DEPLOYMENT.md — not by
          // post-deploy bootstrap.
          paginatedRenderKeyBound ? [
            { name: 'loom-paginated-render-key', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${loomPaginatedRenderKeySecretName}', identity: identity.outputs.uamiConsoleId }
          ] : [],
          // Shared internal trust token for the VNet-internal callbacks: the
          // MAF → Console tool-dispatch (GCC-High / IL5), the setup-orchestrator,
          // topology register-domain, and every always-deployed scheduled job.
          // Same deterministic value every first-party internal app gets. NOT the
          // Bearer for the external IQ / CI paths — those get their own dedicated
          // secrets below (rel-T10/B3).
          //
          // ALWAYS declared (see the matching LOOM_INTERNAL_TOKEN env above for
          // the full 2026-08-07 rationale): a secret whose PRESENCE depends on a
          // runtime-resolved expression makes the template non-idempotent, and
          // ARM rejects the whole module with ContainerAppSecretInUse the moment
          // a live revision still references what this run decided to drop.
          [
            { name: 'loom-internal-token', value: loomInternalToken }
          ],
          // Always declared, for the same reason.
          [
            { name: 'flight-ticket-secret', value: loomFlightTicketSecret }
          ],
          // LU-7 — the DEDICATED secret the loom-trino engine presents when it
          // pulls its governance-compiled authorization from
          // /api/governance/policy-code/engine-rules. Same deterministic value
          // the engine app is given, and a DIFFERENT value from the shared
          // internal token so a leak of one internal path does not open this
          // one. Always emitted (not gated on trinoEngineActive) so the Console
          // can serve + verify the endpoint even in a revision where the engine
          // is temporarily disabled — the route still fails closed for anyone
          // who does not hold the secret.
          [
            { name: 'loom-trino-policy-token', value: loomTrinoPolicyToken }
          ],
          // Dedicated IQ MCP external-agent Bearer secret (distinct value).
          loomIqMcpEnabled ? [
            { name: 'loom-iq-mcp-token', value: loomIqMcpToken }
          ] : [],
          // Dedicated deployment-pipeline CI Bearer secret (distinct value).
          loomPipelineCiEnabled ? [
            { name: 'loom-ci-token', value: loomCiToken }
          ] : [],
          // GitHub remote MCP PAT (github.com/microsoft/mcp GitHub server) —
          // GitHub OAuth, NOT Entra. KV-backed secret, NEVER a literal: read at
          // deploy time from the Loom Key Vault secret the operator created and
          // named via loomBackends.mcp.githubPatKvSecret. Only present when that
          // name is set (else no secret + the env's honest gate fires). The
          // Console UAMI already holds Key Vault Secrets User (keyvault.bicep).
          // The Entra On-Behalf-Of MS MCP servers need NO secret here — they
          // reuse the loom-msal-client-secret confidential client above.
          !empty(loomGithubMcpPatKvSecret) ? [
            { name: 'loom-github-mcp-pat', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${loomGithubMcpPatKvSecret}', identity: identity.outputs.uamiConsoleId }
          ] : [],
          // N8 lab 1 — the DuckLake catalog DSN. KV-backed, NEVER a literal:
          // data-plane/ducklake-catalog-postgres.bicep assembles the
          // postgresql:// string (with its @secure() seed-derived password) and
          // writes it to the Loom Key Vault; this reads it back at deploy time
          // through the Console UAMI's Key Vault Secrets User grant. Referencing
          // the the module own output name (not the local var) makes the ACA app
          // wait for the secret to exist before it binds it.
          ducklakeCatalogActive ? [
            { name: 'loom-ducklake-catalog-url', keyVaultUrl: '${keyvault.outputs.keyVaultUri}secrets/${ducklakeCatalog!.outputs.catalogUrlSecretName}', identity: identity.outputs.uamiConsoleId }
          ] : []
        )
      }
      {
        name: 'loom-mcp'
        // App name and image name differ on purpose. The app keeps `loom-mcp`
        // (FQDN, identity, smoke tests). The image is the Azure MCP Server built
        // from apps/fiab-mcp-config; the `loom-mcp` image is the stdio server in
        // apps/loom-mcp, which has no HTTP listener and would crash-loop here.
        image: 'loom-azmcp:${appImageTags.mcp}'
        uamiId: identity.outputs.uamiMcpId
        uamiClientId: identity.outputs.uamiMcpClientId
        ingressPort: 8080
        external: false
        // #5764: the Azure MCP Server's HTTP host maps exactly one anonymous
        // health route, `/health` (microsoft/mcp @ the SHA the Dockerfile pins,
        // ServerStartCommand.cs `app.MapHealthChecks("/health").AllowAnonymous()`).
        // `/.well-known/health` was never served, so every probe here 404'd.
        healthPath: '/health'
        tier: 'mcp'
        minReplicas: 1
        maxReplicas: 3
        // Azure Files persistence (Container Apps only). The share is registered
        // on the CAE as mcpEnvStorage above; here we attach it as a volume +
        // mount so deployable MCP-server state survives revisions. Empty arrays
        // when mcpPersistenceEnabled is false → no mount (Azure-native default
        // still works without persistence). app-deployments.bicep passes these
        // through to template.volumes / container.volumeMounts.
        volumes: mcpFilesActive ? [
          { name: 'mcp-data-vol', storageType: 'AzureFile', storageName: mcpStorageRegistrationName }
        ] : []
        volumeMounts: mcpFilesActive ? [
          { volumeName: 'mcp-data-vol', mountPath: mcpMountPath }
        ] : []
        // #5764: the image starts `server start --transport http
        // --outgoing-auth-strategy UseHostingEnvironmentIdentity` (Dockerfile).
        // That host ALWAYS authenticates incoming calls with Entra (upstream
        // never runs `--dangerously-disable-http-incoming-auth` on ACA), so it
        // needs the AzureAd section, set here the way upstream's ACA sample
        // (Azure-Samples/azmcp-foundry-aca-mi) sets it. The audience is the Loom
        // MSAL app, the same audience unity and trino use. Outgoing Azure calls
        // use the MCP UAMI: managedidentitycredential + the AZURE_CLIENT_ID that
        // app-deployments.bicep already injects.
        env: concat([
          { name: 'AzureAd__Instance', value: environment().authentication.loginEndpoint }
          { name: 'AzureAd__TenantId', value: tenant().tenantId }
          { name: 'AzureAd__ClientId', value: effectiveMsalClientId }
          { name: 'AZURE_TOKEN_CREDENTIALS', value: 'managedidentitycredential' }
          { name: 'AZURE_CLOUD', value: (boundary == 'GCC-High' || boundary == 'IL5') ? 'AzureUSGovernment' : 'AzureCloud' }
        ], mcpFilesActive ? [
          { name: 'LOOM_MCP_DATA_DIR', value: mcpMountPath }
        ] : [])
      }
      {
        // stdio→HTTP/SSE bridge (apps/fiab-mcp-bridge). Runs npx/uvx stdio MCP
        // servers as HTTP endpoints the External-MCP panel registers one-click.
        // AZURE_CLOUD drives the per-boundary catalog filter; AZURE_AUTHORITY_HOST
        // points Gov children at the .us login authority. Internal ingress only.
        name: 'loom-mcp-bridge'
        image: 'loom-mcp-bridge:${appImageTags.mcpBridge}'
        uamiId: identity.outputs.uamiMcpBridgeId
        uamiClientId: identity.outputs.uamiMcpBridgeClientId
        ingressPort: 8080
        external: false
        healthPath: '/.well-known/health'
        tier: 'mcp'
        minReplicas: 1
        maxReplicas: 3
        env: [
          { name: 'AZURE_CLOUD', value: (boundary == 'GCC-High' || boundary == 'IL5') ? 'AzureUSGovernment' : 'AzureCloud' }
          { name: 'AZURE_AUTHORITY_HOST', value: (boundary == 'GCC-High' || boundary == 'IL5') ? 'https://login.microsoftonline.us/' : 'https://login.microsoftonline.com/' }
          { name: 'LOOM_MCP_BRIDGE_CONFIG', value: '/app/config/loom-mcp-bridge.json' }
          { name: 'LOOM_MCP_BRIDGE_PORT', value: '8080' }
        ]
      }
      // NOTE: loom-setup-orchestrator is NOT in this generic appDeployments
      // array. It is deployed by the dedicated `setupOrchestrator` module below
      // (setup-orchestrator.bicep), gated on `setupOrchestratorActive`, running
      // AS the Console UAMI with the real Setup env (LOOM_ARM_ENDPOINT /
      // LOOM_SETUP_TEMPLATE_URI / internal token) and port 8000. A duplicate
      // entry here (a legacy agent-orchestrator stub) would collide on the
      // container-app name once the orchestrator deploys by default — removed.
      {
        // #5764: a BACKGROUND WORKER, so no ingress, no probes, no HTTP scale
        // rule. apps/fiab-activator-engine is a Microsoft.NET.Sdk.Worker host
        // (Host.CreateApplicationBuilder) and opens no port. With ingress on,
        // ACA injects a default TCP startup probe on the target port, and this
        // entry also declared HTTP /health probes on 8080. Either can only fail.
        // Measured (Commercial LAW, 2026-12-06..15): 8,647 "failed startup
        // probe, will be restarted" while the console log said "Application
        // started" and never "Now listening on". Nothing calls it over HTTP.
        //
        // minReplicas 0 is the honest state: the engine reads its rules from
        // ADX (WORKSPACE_ID / ADX_CLUSTER_URI / ADX_DATABASE), nothing in any
        // boundary wires those, and every replica logged "AdxRulePoller idling"
        // and did no work. The Azure-native Activator default is Azure Monitor
        // (loomBackends.activator in main.bicep), which does not use this app.
        // Raise minReplicas to 1 when those three values are wired; the worker
        // shape stays correct either way.
        name: 'loom-activator'
        image: 'loom-activator:${appImageTags.activator}'
        uamiId: identity.outputs.uamiActivatorId
        uamiClientId: identity.outputs.uamiActivatorClientId
        tier: 'activator'
        noProbes: true
        scaleRules: []
        minReplicas: 0
        maxReplicas: 1
      }
      {
        // #5764: Debezium Kafka Connect needs a Kafka broker and no boundary
        // supplies one. The image's BOOTSTRAP_SERVERS=localhost:9092 is the only
        // value it has run with (Commercial LAW: "Using
        // BOOTSTRAP_SERVERS=localhost:9092" 10,111 times, 2026-12-06..15;
        // GCC-High the same, #5123). It cannot be healthy, so it is DORMANT: no
        // ingress (so no injected TCP probe), no probes, no HTTP scale rule,
        // zero replicas. Nothing in the console calls its REST port. The
        // Azure-native mirrored-database default is ADF CDC / Synapse Link
        // (no-fabric-dependency.md), which does not use this app.
        //
        // Wiring a broker is more than an env var: Event Hubs' Kafka surface with
        // local auth disabled (MCAPSGovDeployPolicies EventHubDisableLocalAuth,
        // effect modify) needs SASL OAUTHBEARER with an Entra login callback
        // handler, which the Debezium image does not ship. Tracked on #5764.
        //
        // HEAP_OPTS: the replicas ran with jvm.args -Xms256M -Xmx2G (LAW), a heap
        // larger than the 1Gi every non-console app gets here, and exited 137
        // 10,113 times in the same window. HEAP_OPTS is the variable the
        // Debezium connect entrypoint reads for the worker heap. Sized now so
        // the JVM is not the next failure once a broker exists; NOT verified
        // live, because no replica runs while the app is dormant.
        name: 'loom-mirroring'
        image: 'loom-mirroring:${appImageTags.mirroring}'
        uamiId: identity.outputs.uamiMirroringId
        uamiClientId: identity.outputs.uamiMirroringClientId
        tier: 'mirroring'
        noProbes: true
        scaleRules: []
        minReplicas: 0
        maxReplicas: 1
        env: [
          { name: 'HEAP_OPTS', value: '-Xms256M -Xmx640M' }
        ]
      }
      {
        name: 'loom-direct-lake-shim'
        image: 'loom-direct-lake-shim:${appImageTags.directLake}'
        uamiId: identity.outputs.uamiDirectLakeId
        uamiClientId: identity.outputs.uamiDirectLakeClientId
        tier: 'direct-lake-shim'
        // #5764: a BACKGROUND WORKER (Service Bus consumer, no listener), so no
        // ingress, no probes and no HTTP scale rule in BOTH states. #5068 dropped
        // the declared probes when disabled but kept ingress, and ACA then
        // injects a default TCP startup probe on the target port. Measured
        // (Commercial LAW, 2026-12-06..15): 4,326 "failed startup probe, will be
        // restarted" on a revision with probes [] and minReplicas 0. The enabled
        // branch kept HTTP /health probes the worker cannot answer.
        // Disabled => zero replicas. Enabled => one replica consuming the queue
        // (an HTTP rule cannot scale a worker that takes no HTTP).
        minReplicas: loomDirectLakeShimEnabled ? 1 : 0
        noProbes: true
        scaleRules: []
        maxReplicas: 1
        env: [
          // Cosmos config store the shim reads its per-model refresh policy from
          // (direct-lake-config.refresh-policies). Same account as the Console
          // (the shim UAMI holds Cosmos DB Built-in Data Contributor).
          { name: 'COSMOS_ENDPOINT', value: loomCosmosEndpointVal }
          { name: 'COSMOS_DATABASE', value: 'direct-lake-config' }
          { name: 'COSMOS_CONTAINER', value: 'refresh-policies' }
          // (AZURE_CLIENT_ID is emitted once by app-deployments.bicep's common
          // set as app.uamiClientId = uamiDirectLakeClientId — the shim's own
          // duplicate emission was removed to keep the env deterministic. rel-T31/B7.)
          // Service Bus queue the Event Grid system topic delivers _delta_log
          // BlobCreated events to. Empty when the shim is disabled → the
          // BackgroundService idles (honest, see DeltaLogEventHandler).
          { name: 'SERVICEBUS_NAMESPACE', value: loomDirectLakeShimEnabled ? dlShimSbFqdn : '' }
          { name: 'EVENTGRID_QUEUE', value: loomDirectLakeShimEnabled ? loomDirectLakeShimQueue : '' }
          { name: 'LOOM_DIRECT_LAKE_SHIM_ENABLED', value: loomDirectLakeShimEnabled ? 'true' : '' }
        ]
      }
    ]
  }
}

// Presidio sidecars — Gov only (where Content Safety isn't available).
// The analyzer/anonymizer images come from mcr.microsoft.com/presidio/* and MUST
// be pre-imported (az acr import) into the boundary-local ACR by the operator —
// they are NOT built by the CSA Loom release image matrix. On a fresh sovereign
// deploy the ACR does not have them, so the Container App PUT fails "unable to
// pull image ... presidio/analyzer:...". Default OFF so the core app-tier deploys;
// the Copilot PII-redaction path honest-gates until the operator imports the
// images and flips presidioImagesImported=true (docs/fiab/v3-tenant-bootstrap.md).
var presidioImagesImported = false
module presidio 'presidio-sidecar.bicep' = if (presidioImagesImported && containerPlatform == 'containerApps' && deployAppsEnabled && (boundary == 'GCC-High' || boundary == 'IL5')) {
  name: 'presidio'
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    uamiId: identity.outputs.uamiCopilotId   // Reuses Copilot UAMI for ACR pull
    uamiClientId: identity.outputs.uamiCopilotClientId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    boundary: boundary
    complianceTags: complianceTags
  }
}

// =====================================================================
// MAF orchestration tier (GCC-High / IL5 only).
// Gov AOAI-direct copilot orchestration with NO AI Foundry Hub dependency.
// Auto-selected by copilot-orchestrator.ts when LOOM_MAF_ENDPOINT is set
// (only when this module deploys) + isGovCloud(). Tool dispatch + OBO are
// delegated back to the Console's token-gated internal endpoints.
// =====================================================================
module copilotMaf '../copilot/maf.bicep' = if (copilotMafActive) {
  name: 'copilot-maf'
  dependsOn: [
    govAppAcrPull
  ]
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    imageTag: appImageTags.maf
    uamiId: identity.outputs.uamiMafId
    uamiClientId: identity.outputs.uamiMafClientId
    // Gov AOAI endpoint — prefer the dedicated Agent Service account, then the
    // shared hub. Empty → the MAF app shows an honest runtime gate.
    aoaiEndpoint: agentFoundryCreate
      ? agentFoundry!.outputs.aoaiEndpoint
      : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.aoaiInferenceEndpoint : '')
    aoaiDeployment: agentFoundryCreate ? agentFoundry!.outputs.chatDeployment : ''
    aoaiApiVersion: '2024-10-21'
    consoleInternalEndpoint: 'http://loom-console'
    internalToken: loomInternalToken
    boundary: boundary == 'IL5' ? 'IL5' : 'GCC-High'
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
}

// =====================================================================
// dbt visual builder (audit-t144) — Synapse / Fabric dbt execution runtime.
// dbt-core + dbt-synapse + dbt-fabric + ODBC Driver 18 in a Container App.
// The Console (dbt-runner.ts) POSTs generated dbt projects here for the
// Synapse / opt-in Fabric targets (Databricks runs natively as a dbt_task and
// does NOT use this). Runs as uami-loom-runner, because a dbt project is user code;
// the Console adds that identity to the pool (lib/azure/runner-sql-access.ts).
// The runner authenticates with authentication=CLI. Scales to zero
// between batch runs. When absent the editor surfaces an honest gate.
// =====================================================================
module dbtRunner '../integration/dbt-runner.bicep' = if (dbtRunnerActive) {
  name: 'dbt-runner'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-dbt-runner-v1')
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    // NOT appImageTags.console (refs #2775). dbt-runner.bicep builds
    // `${acrLoginServer}/loom-dbt-runner:${imageTag}` — a DIFFERENT repository
    // from loom-console — so sharing the console key made one tag govern two
    // images. They already diverge in production (loom-console on a commit SHA,
    // loom-dbt-runner on v0.1), and commercial-full.bicepparam pins
    // `console: 'v2.1'`, which asks ACR for a `loom-dbt-runner:v2.1` that no
    // producer has ever pushed. It also made the scheduled reconcile's
    // image-immutability invariant unsatisfiable: pinning the key to either
    // running tag rewrites the other. Read optionally so no existing param bag
    // needs a new key. check-reconcile-safety.mjs (I2) keeps it split.
    imageTag: appImageTags.?dbtRunner ?? 'v0.1'
    uamiId: identity.outputs.uamiRunnerId
    uamiClientId: identity.outputs.uamiRunnerClientId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
  // The app pulls its image as this identity.
  dependsOn: [
    userCodeAcrPull
  ]
}

// =====================================================================
// N4 — loom-transform-runner: the DUAL-ENGINE transformation runtime behind the
// `transformation-project` item. dbt-core stays the DEFAULT backend (the whole
// dbt ecosystem, and the `target/manifest.json` artifact L6's lineage parser
// already consumes); SQLMesh is the opt-in second engine that adds virtual data
// environments, Terraform-style plan/apply with breaking/non-breaking
// categorization, and column-level model diff.
//
// Additive to the dbt-runner above (which keeps serving the existing dbt-job
// item). Runs as uami-loom-runner — identity-based auth only, no keys/secrets.
//
// WHAT THE ARTIFACT BINDING BELOW DOES AND DOES NOT DO (#3338 — corrected
// 2026-09-07 after MEASURING the runner instead of inferring from this block).
//
// This comment used to say the runner "is granted Storage Blob Data Contributor
// on the deployment's ADLS account so run artifacts + plan snapshots outlive the
// ephemeral container". The second half was never true, and #3338 ("artifact
// writes will 403") was filed off it. Measured at head in apps/loom-transform-runner:
//
//   * `LOOM_TRANSFORM_ARTIFACTS_ACCOUNT` (the env var `artifactsStorageAccountName`
//     feeds, integration/transform-runner-aca.bicep:117) has NO reader anywhere in
//     this repo — `git grep LOOM_TRANSFORM_ARTIFACTS_ACCOUNT` returns only the
//     bicep that emits it and the compiled ARM copy of that bicep.
//   * `requirements.txt` pulls no `azure-storage-*` package at all, so the image
//     has no ADLS/blob client to write with.
//   * every endpoint in `app/main.py` (/plan /apply /run /environments /diff)
//     runs inside `tempfile.TemporaryDirectory(prefix="loom-transform-")` and
//     `app/project.py::read_dbt_artifacts` returns target/manifest.json,
//     catalog.json and run_results.json INLINE in the response.
//
// So artifacts do NOT outlive the container, with or without the grant, and no
// 403 is reachable: there is no write to 403 on. `transformRunnerLakeRbac` below
// is a grant with no consumer yet. Making #3338's acceptance criterion true
// ("a real dbt run whose target/manifest.json lands in the lake") is a change to
// apps/loom-transform-runner — an artifact-persistence path that does not exist —
// NOT a change to this binding or to that grant.
//
// DO NOT "fix" this by adding `loomStorageWillBeGranted` to
// `transformRunnerActive` above in the shape `s3GatewayActive` uses.
// That flag means "SOME pass owns my lake grant", and the only cross-sub pass
// (modules/data-plane/dlz-lake-grant-pass.bicep) grants the S3 gateway's
// dedicated identity and nothing else. Borrowing it here would gate this deploy
// on an ownership claim that is false for this module. GUARD 3 in
// scripts/ci/__tests__/module-existing-scope.test.mjs reads both shapes of that
// edit — the activation var above and this module's own `if (...)` condition —
// and goes red naming whichever one took it. It is source analysis, so it holds
// for THIS file's vars and module conditions; it is not a claim about every way
// a module could come to depend on the flag indirectly.
// =====================================================================
module transformRunner '../integration/transform-runner-aca.bicep' = if (transformRunnerActive) {
  name: 'transform-runner'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-transform-runner-v1')
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    imageTag: appImageTags.?transformRunner ?? 'v0.1'
    uamiId: identity.outputs.uamiRunnerId
    uamiClientId: identity.outputs.uamiRunnerClientId
    artifactsStorageAccountName: loomStorageAccount
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
  // The app pulls its image as this identity.
  dependsOn: [
    userCodeAcrPull
  ]
}

// Lake grant for the transform runner. Scoped to the DLZ RG — the lake is NOT in
// the admin RG — exactly like s3GatewayLakeRbac / labelRbacGrants /
// azureConnectionsRbac / orgVisualsRbac / risingwaveLakeRbac / aasShim.
//
// transformRunner was the ONE lake consumer of seven that kept its `existing`
// storage reference INSIDE the app module and never consulted
// `loomStorageGrantable`. That is what failed the whole Commercial deploy on
// 2026-08-13 with ResourceNotFound the moment the runner was activated: it went
// looking for the DLZ lake in the admin resource group. Moving the grant out to
// a scoped module closes the last instance of a defect this repo had already
// diagnosed, documented and fixed six times over.
//
// TWO THINGS THIS GRANT IS NOT (#3338, 2026-09-07).
//
// 1. It is not load-bearing yet. Nothing in apps/loom-transform-runner writes to
//    ADLS (see the measurement in the block above), so today this grant has no
//    consumer. It is kept — a grant that precedes its consumer is cheap and the
//    consumer is the tracked work — but it must not be cited as evidence that
//    artifact persistence works.
// 2. It is NOT proven safe on an estate that already holds the tuple.
//    data-plane/transform-runner-lake-rbac.bicep's note above its
//    `lakeWriteRole` resource USED to claim its deterministic guid "also
//    collapses onto an equivalent grant already made for this pair elsewhere
//    rather than erroring on a duplicate". That claim was RETRACTED at its own
//    site on 2026-09-28 (#4387) — the two files no longer disagree, and the
//    surviving text is the one below. Cited by SYMBOL, not by line, because the
//    first revision of this very block cited a line number for the third one and
//    its own diff pushed that note further down the file:
//      * main.bicep's `adminAppResourcesRbac` gating note — the app-resources
//        leaf "failed RoleAssignmentExists on EVERY deploy in BOTH topologies;
//        it only ever 'worked' because the grant was created imperatively";
//      * main.bicep's monitoring-reader-rbac `digestPrincipalId: ''` note;
//      * this file's own note on the REMOVED `reportSubscriptionsPrincipalId`
//        output, below;
//      * admin-plane/swa-publish-rbac.bicep's header — the closest receipt to
//        the experiment #4387 asked for: an imperative `az role assignment
//        create` (random name, 2026-07-07) occupied the triple and that module's
//        deterministic guid() name could never be created beside it. COMMERCIAL
//        centralus 2026-08-07, runs 31194622139 / 31196922481; the same file's
//        `sovereignRedundant` note carries the Gov half (usgovvirginia
//        2026-07-10 round 2).
//    A second assignment for the same principal+role+scope under a different
//    guid() salt FAILS the deployment. guid() idempotency needs the NAME to
//    match, and an out-of-band `az role assignment create` names its assignment
//    randomly. Cross-sub estates do not hit it (loomStorageGrantable is false
//    there); a same-sub estate carrying an out-of-band Console-UAMI grant on the
//    lake would. Still NOT established, and #4387 stays open for it: the
//    isolated scratch-RG experiment against THIS role and THIS scope.
module transformRunnerLakeRbac '../data-plane/transform-runner-lake-rbac.bicep' = if (transformRunnerActive && !skipRoleGrants && loomStorageGrantable) {
  name: 'loom-transform-runner-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: identity.outputs.uamiRunnerPrincipalId
    assignRole: !skipRoleGrants
  }
}

// =====================================================================
// OSS MapLibre tile server (GCC-High / sovereign) — loom-maps-tiles ACA app
// (compute/loom-maps-app.bicep, tileserver-gl). The sovereign replacement for
// Azure Maps (no Government data plane): serves the MapLibre basemap + vector
// tiles + the maplibre-gl assets in-VNet. Internal ingress; the browser reaches
// it ONLY through the Console proxy /api/maps/tiles/*. Reuses the Console UAMI for
// ACR pull (AcrPull already held). Gov boundaries only (Commercial/GCC keep Azure
// Maps). When active, LOOM_MAPS_BACKEND=maplibre + LOOM_MAPS_TILE_URL are emitted
// on the Console app above; when the loom-maps-tileserver image is not yet in ACR
// the map surfaces honest-gate on LOOM_MAPS_TILE_URL (the aggregate rows render).
// =====================================================================
module mapsTiles '../compute/loom-maps-app.bicep' = if (mapsTileServerActive) {
  name: 'loom-maps-tiles'
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    imageTag: appImageTags.?mapsTiles ?? 'v1'
    uamiId: identity.outputs.uamiConsoleId
    uamiClientId: identity.outputs.uamiConsoleClientId
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
}

// =====================================================================
// Day-one OSS Apache Airflow host (rel-T86) — loom-airflow Container App
// (webserver + scheduler) + Postgres Flexible Server metadata DB + DAG/logs
// Azure Files shares. Gives the airflow-job item a managed Apache Airflow
// experience with NO Fabric capacity / ADF WOM environment (no-fabric-
// dependency.md). The Console reaches the internal-ingress webserver over the
// CAE VNet and drives the Airflow REST API (Basic auth). When absent the
// editor renders + honest-gates on LOOM_AIRFLOW_ENDPOINT; a per-item BYO
// webserver URL is always an opt-in override.
// =====================================================================
module airflow 'airflow.bicep' = if (airflowHostActive) {
  name: 'airflow-host'
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    // #5764: DAG/log shares mount with the env identity over a `file` private
    // endpoint (the tenant policy disables public access + shared keys).
    caePrincipalId: containerPlatformModule.outputs.caePrincipalId
    privateEndpointsSubnetId: network.outputs.privateEndpointsSubnetId
    fileDnsZoneId: network.outputs.privateDnsZoneIds.file
    skipRoleGrants: skipRoleGrants
    acaStorageIdentityMounts: acaStorageIdentityMounts
    uamiId: identity.outputs.uamiAirflowId
    uamiClientId: identity.outputs.uamiAirflowClientId
    // Estate ACR the deploy workflow mirrors apache/airflow into (az acr import);
    // the host pulls <acr>/apache/airflow:<tag> via uami-loom-airflow — NO public
    // registry egress on this (Commercial default-ON) shipped lane. Issue #2682.
    acrLoginServer: registry.outputs.acrLoginServer
    adminPassword: airflowAdminPassword
    webserverSecretKey: airflowWebserverSecretKey
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
    // Airflow's Postgres metadata DB: private endpoint in the hub PE subnet,
    // public network access Disabled, no Azure-services firewall rule. Password
    // auth stays (Airflow's SQLAlchemy connection cannot refresh an Entra token),
    // so the endpoint is the control that gates it.
    privateEndpointsEnabled: true
    postgresPrivateDnsZoneId: postgresPrivateDnsZoneId
  }
  // Storage-write chain on the shared CAE (ManagedEnvironmentStorageLockConflict):
  // mcpEnvStorage -> airflow -> loomUnity -> redisOss. ARM serializes only what
  // is ordered; unordered storages writes on one environment collide.
  dependsOn: [
    userCodeAcrPull
    mcpEnvStorage
    mcpEnvStorageKeyAuth
  ]
}

// =====================================================================
// N8 lab 1 — DuckLake catalog metadata store (DEFAULT-ON, gate svc-ducklake-catalog).
//
// DuckLake keeps lakehouse table metadata in a SQL database instead of a
// metadata-file tree; the N2 DuckDB serving tier ATTACHes it and reads the
// Delta/Parquet data in place on the deployment's own ADLS Gen2. This is that
// SQL database: a private-endpoint-only Azure Database for PostgreSQL Flexible
// Server (Standard_B1ms — the smallest SKU Azure sells) whose connection string
// is written to the Loom Key Vault and bound to the Console as a secretRef.
//
// A DEDICATED server, not a second database on the Airflow metadata server:
// that one is single-admin password auth (bicep cannot create a scoped Postgres
// role), so sharing it would hand the DuckLake DSN full rights over Airflow's
// control plane — and both are burstable, so a catalog scan storm could burn
// the credit balance the scheduler heartbeat depends on. Full rationale + cost
// in the module header.
// =====================================================================
module ducklakeCatalog '../data-plane/ducklake-catalog-postgres.bicep' = if (ducklakeCatalogActive) {
  name: 'ducklake-catalog-postgres'
  params: {
    location: location
    administratorPassword: ducklakePgPassword
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    // The hub has no privatelink.postgres zone, so the module creates it and
    // links the hub VNet (which owns both the PE subnet and the Container Apps
    // subnet) — a from-scratch deploy resolves the server privately with no
    // hub prerequisite.
    //
    // ZONE-COLLISION CONTRACT (round-2). Azure rejects a second
    // virtualNetworkLink to a DIFFERENT zone of the same name on the same VNet.
    // Any other Loom module that stands up a Postgres Flexible Server behind a
    // private endpoint on this VNet — notably LU-1's
    // data-plane/loom-unity-postgres.bicep, which is a standalone out-of-band
    // entrypoint — MUST consume the zone this module creates rather than create
    // its own. It is surfaced as the `ducklakePrivateDnsZoneId` output below;
    // pass it as that the module `privateDnsZoneId`. Deploying both into the SAME
    // resource group is also fine (identical resource, idempotent); it is only
    // a cross-RG second zone of the same name that conflicts.
    entraAdminPrincipalId: identity.outputs.uamiConsolePrincipalId
    entraAdminPrincipalName: identity.outputs.uamiConsoleName
    keyVaultId: keyvault.outputs.keyVaultId
    catalogUrlSecretName: ducklakeCatalogUrlSecretName
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

// =====================================================================
// N2b/N3 — loom-duckdb serving tier (DEFAULT-ON, gate svc-loom-duckdb).
//
// Round-2 fix. LOOM_DUCKDB_URL was emitted by NO bicep anywhere: duckdb-aca.bicep
// existed but nothing invoked it, and the var stayed on the check-env-sync
// allowlist as "deployed out-of-band". That made svc-ducklake-catalog cosmetic —
// the Postgres store deployed and billed, while listDucklakeTables() threw 503
// `duckdb_tier_required` before it ever reached it, because the DuckDB engine
// that runs the `ATTACH 'ducklake:postgres:…'` did not exist. The tier is now
// deployed by default and both vars are bound on the Console.
//
// SCALE-TO-ZERO (loom_default_on_opt_out): the the module own default is
// minReplicas 1 / 2 vCPU / 4 GiB (~$120-240/mo/cloud), which is the right shape
// for an operator who explicitly wants an always-warm interactive tier but the
// WRONG shape for a default-ON service. The orchestrator overrides to
// minReplicas 0 / 1 vCPU / 2 GiB so "on by default" is also ~$0 at idle; the
// trade is a container cold start (~5-15 s) on the first query after an idle
// window, which is disclosed on the runtime-flag description. Admins get the
// DISABLE toggle, never an enablement gate.
//
// LAKE ROLE: NOT made by the app module. duckdb-aca.bicep no longer declares an
// `existing` storage reference at all (#3357) — an unscoped one resolves in THIS
// (admin) RG and the lake is in the DLZ RG, or on a dlz-attach estate a
// different SUBSCRIPTION. Its Storage Blob Data Reader grant is made by
// `servingTierLakeRbac` below, at the lake's own RG scope.
// =====================================================================
module duckdbTier '../data-plane/duckdb-aca.bicep' = if (duckdbTierActive) {
  name: 'loom-duckdb'
  params: {
    location: location
    duckdbConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      uamiId: identity.outputs.uamiQueryId
      acrLoginServer: registry.outputs.acrLoginServer
      image: '${registry.outputs.acrLoginServer}/loom-duckdb:${appImageTags.?duckdb ?? 'v0.1'}'
      lakeStorageAccountName: loomStorageAccount
      minReplicas: 0
      cpu: '1.0'
      memory: '2Gi'
    }
    ticketSecret: loomFlightTicketSecret
    complianceTags: complianceTags
  }
  // The app pulls its image as this identity.
  dependsOn: [
    userCodeAcrPull
  ]
}

// =====================================================================
// N1 — iceberg-catalog: the Apache Iceberg REST Catalog, DEFAULT-ON.
//
// Unity Catalog OSS (the same image loom-unity runs) as an INTERNAL-ingress
// Container App exposing the standard Iceberg REST Catalog surface. This is what
// lets ANY external engine — Trino, Spark, DuckDB, Snowflake, Databricks — read
// Loom's tables off the CUSTOMER'S OWN ADLS Gen2 with zero copy, through a
// standard catalog rather than by being handed raw metadata paths.
//
// It was previously invoked by nothing at all (orphan-allowlisted, plus a
// best-effort step in a dispatch-only bootstrap workflow that last ran
// 2026-07-19). Deploying it HERE is the change that makes federated lake access
// real on a push-button install, and satisfies auto-bind-by-default.md §5 — the
// URL is produced by the deploy, never requested from the operator.
//
// PARAM BUDGET: one typed config bag, so this adds ZERO top-level params
// (main.bicep is at 251/256, admin-plane at its own ceiling).
//
// COST: minReplicas 0 — same override, same rationale, as duckdbTier above.
//
// LAKE ROLE: NOT made by the app module. iceberg-catalog-aca.bicep no longer
// declares an `existing` storage reference at all (#3357) — it used to declare
// an UNCONDITIONAL one, the thinnest margin of the three instances in that
// issue, spared only because `assignLakeRole: false` left the symbol
// unreferenced. Its Storage Blob Data Reader grant is made by
// `servingTierLakeRbac` below, at the lake's own RG scope.
//
// AUTHORIZATION: the module defaults to authMode=entra and deploys SEALED
// (sentinel `.invalid` audience nothing can mint) when no app registration can
// be pinned yet — up, probing healthy, rejecting every caller. Never anonymous,
// never crash-looping. consolePrincipalId is the AUTO-BIND the upstream
// AuthService requires: an Entra app-only token carries no `email`, so the
// Console's object id must exist as an ENABLED catalog user or an
// authorization-enabled catalog refuses the Console itself.
// =====================================================================
module icebergCatalog '../data-plane/iceberg-catalog-aca.bicep' = if (icebergCatalogActive) {
  name: 'iceberg-catalog'
  params: {
    location: location
    catalogConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      uamiId: identity.outputs.uamiConsoleId
      acrLoginServer: registry.outputs.acrLoginServer
      image: '${registry.outputs.acrLoginServer}/loom-unity:${appImageTags.?unity ?? 'v0.1'}'
      lakeStorageAccountName: loomStorageAccount
      // 1, NOT 0. iceberg-catalog runs the loom-unity image on an EPHEMERAL H2
      // store (LOOM_UNITY_DB_LOCAL=1 -> /tmp/loom-unity-db), so scaling to zero
      // DESTROYS the catalog: the warehouse, its namespaces and every grant are
      // re-seeded from the image on the next cold start. Measured live 2026-08-09
      // -- the app logged 'seeding empty catalog DB dir' on every wake and re-ran
      // WAREHOUSE-BIND, while its sibling loom-unity (same image, same DB mode)
      // ran minReplicas 1 and kept its state. iceberg-catalog-aca.bicep already
      // defaults this to 1 and documents 'never scale-to-zero' -- this call site
      // was overriding its own module.
      //
      // 2026-08-31 UPDATE (#3339 fix 2): the durable Postgres store IS now wired
      // below, so the ephemeral premise of the paragraph above no longer holds
      // where loomUnityPostgresActive is true. minReplicas STAYS 1 anyway, for a
      // DIFFERENT reason that Postgres does not address: #3110 §2 measured a
      // 23-30s cold start on this app against a hard 30s Front Door ceiling, so
      // a scaled-to-zero catalog answers the first federation call with Front
      // Door's own 504 page. Revisit only with a warm-up path in front of it.
      minReplicas: 1
      cpu: '1.0'
      memory: '2Gi'
      // #3339 fix 1 — the DEDICATED catalog audience when one is pinned, else
      // the sign-in app exactly as before. See the unityAudienceClientId block.
      entraClientId: unityAudienceClientId
      consolePrincipalId: identity.outputs.uamiConsolePrincipalId
      // ── STATE DURABILITY (#3110 §1, #3339 fix 2) — the amnesiac catalog ─────
      // Until now NOTHING passed catalogDbUrl, so this app took the module's
      // `LOOM_UNITY_DB_LOCAL=1` branch: an H2 file DB under /tmp INSIDE the
      // replica, plus the server's own signing key and its
      // SecurityContext.createServiceTokenFile admin token. Every roll — not
      // only a scale-to-zero — therefore discarded the warehouse, every
      // namespace, every grant and every internal token the Console had been
      // issued. minReplicas: 1 above stops the scale-to-zero half of that; it
      // does nothing about a revision roll, which is the half that fires on
      // every deploy.
      //
      // The durable store already exists: data-plane/loom-unity-postgres.bicep
      // is deployed for the sibling loom-unity app and emits a ready-made
      // `jdbcUrl`. The two apps SHARE it on purpose — they run the same image
      // over two surfaces of one catalog (#3339: "one system to fix, not two"),
      // so a table registered through the Iceberg REST surface is the same row
      // the Unity surface reads.
      //
      // THREE VALUES, NOT ONE. The entrypoint fails CLOSED on a URL without a
      // user (`die`: "LOOM_UNITY_DB_URL is set but LOOM_UNITY_DB_USER is
      // empty"), and the pgjdbc Entra plugin cannot infer WHICH user-assigned
      // identity to mint a token for. Passing the URL alone would have replaced
      // an amnesiac catalog with a crash-looping one:
      //   catalogDbUser     the PostgreSQL ROLE name — which IS the Entra
      //                     principal NAME of the identity this app runs as
      //                     (the Console UAMI; loom-unity uses its own).
      //                     loomUnityPostgres receives that principal as an
      //                     additionalAdministrator below, which is what
      //                     creates the role.
      //   catalogDbClientId AZURE_CLIENT_ID for the plugin.
      //
      // When Postgres is not deployed (the sovereign quota gate —
      // loomUnityPostgresActive false) all three stay empty and the module
      // keeps the ephemeral store, reporting metadataDurable=false. That is a
      // measured, declared degradation, not a silent one.
      catalogDbUrl: loomUnityPostgresActive ? loomUnityPostgres!.outputs.jdbcUrl : ''
      catalogDbUser: loomUnityPostgresActive ? identity.outputs.uamiConsoleName : ''
      catalogDbClientId: loomUnityPostgresActive ? identity.outputs.uamiConsoleClientId : ''
    }
    complianceTags: complianceTags
  }
}

// Lake grant for the two READ-ONLY serving tiers (loom-duckdb + iceberg-catalog).
// Scoped to the DLZ RG — the lake is NOT in the admin RG — exactly like
// s3GatewayLakeRbac / transformRunnerLakeRbac / labelRbacGrants /
// azureConnectionsRbac / orgVisualsRbac / risingwaveLakeRbac / aasShim.
//
// Both app modules used to declare their own `resource lake … existing`, which
// resolves in the ADMIN resource group. That is the defect that failed two full
// Commercial deploys on 2026-08-13 (#3333, fixed for transform-runner by #3329);
// here it stayed dormant only because both call sites passed
// `assignLakeRole: false`, leaving the symbol unreferenced so ARM never resolved
// it. Dormant is not fixed — transform-runner sat exactly that way until one
// boolean flipped — so the dereference is gone from both modules and the grant
// lives here (#3357).
//
// ONE invocation, BOTH tiers: they run as the SAME identity (the Console UAMI)
// and need the SAME role on the SAME account, so `guid(lake.id, principal, role)`
// is IDENTICAL for both. Two per-app calls would race to PUT one assignment.
//
// ROLE UNCHANGED — Storage Blob Data Reader, the role both modules already
// declared. Neither writes to the lake (DuckDB's sqlguard refuses every write
// verb; the catalog only reads metadata), and nobody is upgraded to Contributor
// by this move. On every current topology the Console UAMI already holds
// Contributor here via azureConnectionsRbac, which subsumes Reader — so this is
// a confirming no-op today. It exists so the read access these tiers actually
// need is DECLARED at the right scope and survives a future narrowing of that
// blanket grant, or a move to dedicated per-app identities.
// Spark code reads and writes the lake as uami-loom-spark.
module sparkLakeRbac '../data-plane/transform-runner-lake-rbac.bicep' = if (!skipRoleGrants && loomStorageGrantable) {
  name: 'loom-spark-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: identity.outputs.uamiSparkPrincipalId
    assignRole: !skipRoleGrants
  }
}

// DuckDB runs user SQL as uami-loom-query, which reads the lake and nothing else.
module duckdbLakeRbac '../data-plane/serving-tier-lake-rbac.bicep' = if (duckdbTierActive && !skipRoleGrants && loomStorageGrantable) {
  name: 'loom-duckdb-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: identity.outputs.uamiQueryPrincipalId
    assignRole: !skipRoleGrants
  }
}

module servingTierLakeRbac '../data-plane/serving-tier-lake-rbac.bicep' = if ((duckdbTierActive || icebergCatalogActive) && !skipRoleGrants && loomStorageGrantable) {
  name: 'loom-serving-tier-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: identity.outputs.uamiConsolePrincipalId
    assignRole: !skipRoleGrants
  }
}

// =====================================================================
// N8 lab 3 — S3-compatible ADLS gateway (DEFAULT-ON, gate svc-s3-gateway).
//
// Apache-2.0 s3proxy in front of the deployment's own ADLS Gen2 so s3://-native
// OSS clients (Trino, Spark, DuckDB's httpfs/s3 extension) can address the lake
// with an S3 API. Internal ingress only; read-only by default; minReplicas 0 so
// default-ON is also $0-at-idle. The AGPL MinIO gateway path is NOT used.
//
// IDENTITY: the proxy does NOT run as the Console UAMI. The module creates its
// own `uami-loom-s3gw-<location>` and that identity — which holds ONLY Storage
// Blob Data READER, granted by `s3GatewayLakeRbac` below at the lake's own RG
// scope — is what AZURE_CLIENT_ID selects for the storage data plane. The
// Console UAMI is passed in solely as the ACR pull credential. Running a Java
// proxy that parses attacker-influenced S3 signatures and XML as the Console
// identity (Blob Data CONTRIBUTOR + Key Vault Secrets User + Network Contributor
// + AKS Cluster Admin) was the wrong blast radius.
//
// IMAGE (#2682 / D14): pulled from the deployment's OWN ACR — the module
// composes `${acrLoginServer}/s3proxy:3.3.0` and has no public-registry branch.
// The upstream coordinate + its pinned manifest digest live in
// platform/fiab/images/upstream-images.json; scripts/ci/mirror-upstream-images.sh
// imports it BY DIGEST into the Commercial ACR (full-app-deploy-commercial.yml)
// and the Gov ACR (gov-provision-dataplane-images.yml).
// =====================================================================
module s3Gateway '../data-plane/s3-gateway-aca.bicep' = if (s3GatewayActive) {
  name: 'loom-s3-gateway'
  params: {
    location: location
    s3GatewayConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      // ACR pull credential ONLY — the storage data plane runs as the the module
      // own dedicated Storage-Blob-Data-Reader identity.
      uamiId: identity.outputs.uamiConsoleId
      lakeStorageAccountName: loomStorageAccount
      acrLoginServer: registry.outputs.acrLoginServer
    }
    // The two Key Vault secrets the tutorial / editor connect-snippet /
    // Admin env-check tell an operator to read. Passing a REAL vault here is
    // half of what #2640 round 4 found missing (the other half was the ACR).
    keyVaultId: keyvault.outputs.keyVaultId
    complianceTags: complianceTags
  }
}

// Least-privilege lake grant for the gateway's dedicated identity. Scoped to
// the DLZ RG — the lake is NOT in the admin RG — exactly like labelRbacGrants /
// azureConnectionsRbac / orgVisualsRbac.
// `loomStorageGrantable` for the same reason as its siblings: the comment above
// already says the lake is NOT in the admin RG, but the condition did not act
// on it, so on a multi-sub estate this took an `existing` reference in a RG
// that does not hold the account (#3202's remaining consumers).
module s3GatewayLakeRbac '../data-plane/s3-gateway-lake-rbac.bicep' = if (s3GatewayActive && !skipRoleGrants && loomStorageGrantable) {
  name: 'loom-s3-gateway-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: s3Gateway!.outputs.storageUamiPrincipalId
    assignRole: !skipRoleGrants
  }
}

// =====================================================================
// N7e — loom-trino: the Federated SQL engine behind SQL Lab, DEFAULT-ON.
//
// Single-node Trino OSS (Apache-2.0) as a scale-to-zero, INTERNAL-ingress
// Container App. Deployed on every push-button install (Commercial and Gov —
// both set containerPlatform='containerApps'), so LOOM_TRINO_URL is wired by
// the deploy and the svc-loom-trino gate clears day one with no operator step.
//
// Cost posture: `minReplicas: 0`, so the engine bills NOTHING while nobody is
// querying and Container Apps activates it on the first BFF request. That is
// what makes default-ON honest here — the historical opt-in carve-out existed
// only because the AKS shape forced an always-on node pool.
//
// The identity is the Console UAMI — already AcrPull on the registry AND already
// granted Storage Blob Data Contributor on the DLZ lake by
// console-azure-connections-rbac, so the Iceberg connector reads data files in
// place with no keys and no SAS. Opt out with loomBackends.trino='disabled'.
// =====================================================================
module trinoEngine '../data-plane/loom-trino-aca.bicep' = if (trinoEngineActive) {
  name: 'loom-trino'
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    acrLoginServer: registry.outputs.acrLoginServer
    imageTag: appImageTags.?trino ?? 'v0.1'
    uamiId: identity.outputs.uamiConsoleId
    uamiClientId: identity.outputs.uamiConsoleClientId
    lakeStorageAccountName: loomStorageAccount
    // THE POINT OF THIS WHOLE CHANGE. The engine used to be handed an EMPTY
    // catalog URL because the N1 Iceberg REST Catalog was an out-of-band deploy,
    // so a default-ON "Federated SQL" engine answered SHOW CATALOGS with jmx +
    // memory and could not see the lake at all — running, but not federating.
    // The catalog is now deployed above in the same pass, so the `iceberg`
    // catalog is rendered against a URL that actually answers.
    icebergCatalogUrl: icebergCatalogUrl
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    // Federation sources ride the loomBackends bag — no new top-level params.
    extraEnv: trinoExtraEnv
    keyVaultEnv: trinoKeyVaultEnv
    // Default-ON must mean SAFE by default. Engine-level Entra bearer
    // authorization is ON, with the audience pinned to the Console's own app
    // registration. On a from-scratch deploy that registration does not exist
    // yet (ARM cannot create a Graph object — it is provisioned by
    // csa-loom-post-deploy-bootstrap.yml / the in-bicep deploymentScript), so
    // effectiveMsalClientId is empty and the engine deploys SEALED: enforced,
    // sentinel audience nothing can mint, minReplicas 0 so it bills nothing.
    // It is never anonymous-on-the-VNet. Normalized to the the module union:
    // anything other than an explicit 'disabled' opt-out means ENFORCED.
    authMode: trinoAuthMode == 'disabled' ? 'disabled' : 'entra'
    entraClientId: trinoAudienceClientId
    // Scale-to-zero by default; `loomBackends.trinoMinReplicas` opts into an
    // always-warm engine. Forced to 0 when SEALED — see the var above.
    minReplicas: trinoMinReplicas
    // #2678 — engine-level catalog authorization is deny-by-default (file-based
    // system access control rendered from the wired catalogs). Opt out with
    // loomBackends.trinoAccessControl='none' (audited SECURITY WARNING).
    accessControl: string(loomBackends.?trinoAccessControl ?? 'file') == 'none' ? 'none' : 'file'
    // LU-7 — the engine pulls its governance-compiled authorization from the
    // Console. Both halves are deploy-produced; with the URL wired the engine
    // enforces Loom's row filters / column masks / table grants itself instead
    // of trusting whatever the federated source happened to apply.
    policyRulesUrl: trinoPolicyRulesUrl
    policyRulesToken: loomTrinoPolicyToken
    complianceTags: complianceTags
  }
}

// LAKE ROLE — deliberately NOT granted here. Both apps run as the CONSOLE UAMI,
// and console-azure-connections-rbac (azure-connections-rbac.bicep, scoped to
// loomDlzRg) already grants that principal Storage Blob Data Contributor on the
// lake on every deploy. A second CONTRIBUTOR assignment would be redundant, and
// because the guid() name is deterministic per (scope, principal, role) the two
// modules would have raced to create the SAME role-assignment resource.
// Both therefore omit the in-module grant — and, per #3357, they also declare no
// `resource … existing` for the lake at all, which is what makes that omission
// safe rather than merely dormant. Same shape as duckdbTier / icebergCatalog
// above, whose distinct READER grant is made once by servingTierLakeRbac at the
// lake's own RG scope (a different role id, so a different guid — no race with
// the Contributor assignment above).

// =====================================================================
// Script-visual executor (wave-4) — loom-script-runner Container App.
// Backs the report-designer's Power BI-parity R/Python script visual.
// The Console's /api/report/script-visual BFF route POSTs the user's
// R/Python code + the visual's grouped/deduped dataset (as dataset.csv)
// here; the runner executes the script in a REAL resource-limited
// subprocess (PBI parity: `dataset` DataFrame/data.frame, active-figure
// capture → static PNG, row/script-size/wall-clock caps) and returns the
// PNG. Internal ingress only (external:false — NEVER public), scales to
// zero between runs. Azure-native (Container Apps); no Fabric/Power BI.
//
// SANDBOX THREAT MODEL (honest, mirrors PBI's locked container): the
// CONTAINER is the boundary — arbitrary user code DOES run inside it.
// Isolation is enforced by script-runner-app.bicep + app.py: non-root
// `runner` user, internal ingress, per-request ephemeral mkdtemp (700,
// rmtree in finally), a SCRUBBED minimal env (no inherited secrets),
// POSIX rlimits (CPU/AS/FSIZE/NPROC), start_new_session + wall-clock
// timeout that SIGKILLs the process group, and script/row/PNG caps.
//
// ⚠ IDENTITY HARDENING — RESOLVED (sandbox hole closed). An ACA app exposes
// its assigned UAMI to in-container code via the IMDS endpoint, so arbitrary
// user script code can mint that identity's tokens. `scriptRunnerUamiId` MUST
// therefore be a LEAST-PRIVILEGE identity — AcrPull only, ZERO data-plane roles.
// We provision a DEDICATED `uami-loom-script-runner` below (NOT the broadly-
// permissioned Console UAMI): it is created with no role assignments other than
// a single AcrPull grant on the admin-plane ACR, so the worst a sandbox escape
// can mint via IMDS is an image-pull token — it can reach neither Storage,
// Cosmos, nor ARM. This closes the hole called out in script-runner-app.bicep +
// app.py's threat model. (The container is still the security boundary —
// arbitrary code runs inside it, exactly like Power BI's locked R/Python
// container — but the blast radius of its assigned identity is now nil.)
// =====================================================================

// Dedicated least-privilege identity for the script-visual executor. Kept OUT
// of identity.bicep (which holds the app UAMIs) precisely so NO data-plane role
// is ever attached to it. Always created when the runner is active; only the
// AcrPull grant below is gated on !skipRoleGrants (reconcile-pass convention).
resource scriptRunnerUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (scriptRunnerActive) {
  name: 'uami-loom-script-runner-${location}'
  location: location
  tags: complianceTags
}

// AcrPull (7f951dda-4ed3-4680-a7ca-43fe172d538d) on the admin-plane ACR — the
// runner identity's ONE and ONLY role. The existing-ref recomputes the registry
// the module deterministic name (take('acrloom${uniqueString(resourceGroup().id)}',
// 50)) rather than reading registry.outputs.acrName, because a roleAssignment's
// scope/name must be calculable at deployment START (a module output is a runtime
// value → BCP120). dependsOn the registry module keeps ordering correct.
// guid()-named ⇒ idempotent; gated on !skipRoleGrants so reconcile redeploys
// (or deployers lacking User Access Administrator) are a no-op.
resource acrForScriptRunner 'Microsoft.ContainerRegistry/registries@2025-04-01' existing = {
  name: take('acrloom${uniqueString(resourceGroup().id)}', 50)
}

resource scriptRunnerAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (scriptRunnerActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, scriptRunnerUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: scriptRunnerUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// Loom App Runtime (DBX-1): the app identity (uami-loom-apps, used by hosted apps
// only, because uami-loom-mcp can read the Loom key vault) needs
// AcrPull on the Loom ACR so a deployed loom-app-runtime Container App can pull
// its PRIVATE image (the ACR is publicNetworkAccess=Disabled). The Console UAMI
// already builds+pushes via its RG-scoped Contributor (console-operator-role) and assigns
// this identity via Managed Identity Operator (mcp-catalog-rbac). guid()-named ⇒
// idempotent; gated on !skipRoleGrants + the Container Apps app-deploy boundary.
resource loomAppsAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (containerPlatform == 'containerApps' && deployAppsEnabled && !skipRoleGrants) {
  scope: acrForScriptRunner
  // The name seed must be calculable at deployment START (BCP120), so it uses a
  // constant discriminator rather than identity.outputs.uamiAppsPrincipalId (a
  // runtime module output). guid(acr.id, constant) is still deterministic +
  // idempotent; the runtime principalId is fine in properties (not the name).
  name: guid(acrForScriptRunner.id, 'uami-loom-apps', 'loom-apps-acrpull')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: identity.outputs.uamiAppsPrincipalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// The MCP server (loom-mcp) pulls with uami-loom-mcp, so it
// keeps the AcrPull it always had. The name seed is unchanged on purpose: on an
// existing estate this is the same assignment.
resource loomMcpAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (containerPlatform == 'containerApps' && deployAppsEnabled && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, 'uami-loom-mcp', 'loom-apps-acrpull')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: identity.outputs.uamiMcpPrincipalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// AcrPull for the services that run user code, and for the setup service.
resource userCodeAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, 4): if (containerPlatform == 'containerApps' && deployAppsEnabled && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, ['uami-loom-runner', 'uami-loom-airflow', 'uami-loom-query', 'uami-loom-orchestrator'][i], 'acrpull')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: i == 0 ? identity.outputs.uamiRunnerPrincipalId : i == 1 ? identity.outputs.uamiAirflowPrincipalId : i == 2 ? identity.outputs.uamiQueryPrincipalId : identity.outputs.uamiOrchestratorPrincipalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}]

// AcrPull for the remaining app identities, Gov only. In Commercial full-app-deploy-commercial.yml
// grants it, and a second assignment for the same identity, role and scope fails the deploy (#3439).
var govAppPullNames = ['uami-loom-mcp-bridge', 'uami-loom-activator', 'uami-loom-mirroring', 'uami-loom-direct-lake', 'uami-loom-copilot', 'uami-loom-maf']
resource govAppAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, 6): if (containerPlatform == 'containerApps' && deployAppsEnabled && !skipRoleGrants && (boundary == 'GCC-High' || boundary == 'IL5')) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, govAppPullNames[i], 'acrpull')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: [
      identity.outputs.uamiMcpBridgePrincipalId
      identity.outputs.uamiActivatorPrincipalId
      identity.outputs.uamiMirroringPrincipalId
      identity.outputs.uamiDirectLakePrincipalId
      identity.outputs.uamiCopilotPrincipalId
      identity.outputs.uamiMafPrincipalId
    ][i]
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}]

module scriptRunner 'script-runner-app.bicep' = if (scriptRunnerActive) {
  name: 'script-runner'
  params: {
    name: 'loom-script-runner'
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    // Dedicated AcrPull-only identity (zero data-plane roles) provisioned just
    // above. This is the UAMI exposed to user script code via IMDS, so the only
    // token it can ever mint is an ACR image-pull token.
    scriptRunnerUamiId: scriptRunnerUami.id
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-script-runner:${appImageTags.scriptRunner}'
    targetPort: 8080
    complianceTags: complianceTags
    // #2720 — same unwired-pin defect as udf-runtime above. This host RUNS USER
    // SCRIPTS, so internal ingress alone means any workload on the CAE VNet can
    // drive it. The dedicated AcrPull-only UAMI limits what a script can mint;
    // it does not limit WHO can submit one. Pin the socket to the Console subnet.
    consoleAllowedCidrs: empty(containerPlatformModule.outputs.infrastructureSubnetPrefix)
      ? []
      : [ containerPlatformModule.outputs.infrastructureSubnetPrefix ]
  }
  // The app pulls from ACR as scriptRunnerUami, so the AcrPull grant must land
  // before the first revision is created — otherwise a from-scratch deploy races
  // role propagation and the revision fails its image pull ("Operation
  // expired"; measured live 2026-08-06 on the Commercial estate, where the
  // grant was absent and the app sat provisioningState=Failed). loomMigrate /
  // loomUnity / risingwave below already carry this dependsOn for exactly that
  // reason. (A dependsOn on a false-condition resource is a no-op in ARM, so
  // this is safe when skipRoleGrants is set.)
  dependsOn: [
    scriptRunnerAcrPull
  ]
}

// =====================================================================
// Data Wrangler pandas host (rel-T83) — loom-wrangler-host Container App.
// Backs LOOM_WRANGLER_ENDPOINT for the notebook editor's Data Wrangler panel
// (Microsoft Fabric "Data Wrangler" 1:1 on Azure). Real FastAPI + pandas app
// (integration/wrangler.bicep) that applies a CLOSED gallery of transform steps
// to a data sample and returns the preview grid + generated pandas/PySpark code.
// The BFF /api/notebook/wrangler POSTs the sample + steps here; when absent it
// honest-gates on LOOM_WRANGLER_ENDPOINT (the panel still renders). Internal
// ingress only, scales to zero. Azure-native (Container Apps); no Fabric.
//
// LEAST-PRIVILEGE identity (mirrors script-runner): a dedicated
// uami-loom-wrangler holding AcrPull ONLY, zero data-plane roles. The app runs
// no arbitrary code and touches no data plane, so an IMDS-minted token can do
// nothing but pull an image.
// =====================================================================
resource wranglerUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (wranglerActive) {
  name: 'uami-loom-wrangler-${location}'
  location: location
  tags: complianceTags
}

// AcrPull (7f951dda-4ed3-4680-a7ca-43fe172d538d) on the admin-plane ACR — the
// wrangler identity's ONE and ONLY role. Recomputes the registry the module
// deterministic name (same convention as scriptRunnerAcrPull) so the scope is
// calculable at deployment start; dependsOn the registry module keeps ordering.
// guid()-named ⇒ idempotent; gated on !skipRoleGrants so reconcile redeploys
// (or deployers lacking User Access Administrator) are a no-op.
resource acrForWrangler 'Microsoft.ContainerRegistry/registries@2025-04-01' existing = {
  name: take('acrloom${uniqueString(resourceGroup().id)}', 50)
}

resource wranglerAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (wranglerActive && !skipRoleGrants) {
  scope: acrForWrangler
  name: guid(acrForWrangler.id, wranglerUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: wranglerUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

module wrangler '../integration/wrangler.bicep' = if (wranglerActive) {
  name: 'wrangler-host'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-wrangler-host-v1')
    name: 'loom-wrangler-host'
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    wranglerUamiId: wranglerUami.id
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-wrangler-host:${appImageTags.wrangler}'
    targetPort: 8080
    complianceTags: complianceTags
  }
  // The app pulls from ACR as wranglerUami, so the AcrPull grant must land
  // before the first revision is created — otherwise a from-scratch deploy
  // races role propagation and the revision fails its image pull. Measured
  // live 2026-08-06 on the Commercial estate: uami-loom-wrangler-centralus had
  // NO AcrPull and loom-wrangler-host sat provisioningState=Failed with ZERO
  // revisions ever created. loomMigrate / loomUnity / risingwave below already
  // carry this dependsOn for exactly that reason. (A dependsOn on a
  // false-condition resource is a no-op in ARM, so this is safe when
  // skipRoleGrants is set.)
  dependsOn: [
    wranglerAcrPull
  ]
}

// =====================================================================
// M1 — loom-migrate estate-assessment reader (inbound-migration on-ramp).
// Backs LOOM_MIGRATE_URL for /admin/migrate + /api/migrate/assess. DEFAULT-ON
// in EVERY boundary (loom_default_on_opt_out.md): the module was previously an
// out-of-band standalone entrypoint, which meant a fresh push-button deploy
// shipped the `svc-loom-migrate` gate ON. It is now deployed by this
// orchestrator and the URL is wired onto the Console app below, so the gate is
// closed by the deploy itself. Idle cost is ~$0 — minReplicas 0 (the reader is
// only hit during a manual, non-interactive assessment).
//
// LEAST-PRIVILEGE identity (mirrors script-runner / wrangler): a dedicated
// uami-loom-migrate holding AcrPull ONLY, zero data-plane roles. The reader
// never touches the lake and holds no standing source credentials — every
// source token arrives per-request, resolved from Key Vault by the BFF — so an
// IMDS-minted token can do nothing but pull an image.
// =====================================================================
resource loomMigrateUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (loomMigrateActive) {
  name: 'uami-loom-migrate-${location}'
  location: location
  tags: complianceTags
}

// AcrPull (7f951dda-4ed3-4680-a7ca-43fe172d538d) on the admin-plane ACR — the
// reader identity's ONE and ONLY role. Same existing-ref convention as
// scriptRunnerAcrPull (the registry name must be calculable at deployment START,
// so it is recomputed rather than read from a module output → BCP120).
resource loomMigrateAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (loomMigrateActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, loomMigrateUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: loomMigrateUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

module loomMigrate '../data-plane/loom-migrate-aca.bicep' = if (loomMigrateActive) {
  name: 'loom-migrate'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-migrate-v1')
    name: 'loom-migrate'
    location: location
    migrateConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      uamiId: loomMigrateUami.id
      acrLoginServer: registry.outputs.acrLoginServer
      image: '${registry.outputs.acrLoginServer}/loom-migrate:${appImageTags.?loomMigrate ?? 'v0.1'}'
      targetPort: 8080
      // Scale-to-zero — the reader is called only during an assessment.
      minReplicas: 0
      maxReplicas: 2
    }
    complianceTags: complianceTags
  }
  // The app pulls from ACR as loomMigrateUami, so the AcrPull grant must have
  // landed before the first revision is created — otherwise a from-scratch
  // deploy can race role propagation and the revision fails to pull. (A
  // dependsOn on a false-condition resource is a no-op in ARM, so this is safe
  // when skipRoleGrants is set.)
  dependsOn: [
    loomMigrateAcrPull
  ]
}

// =====================================================================
// #5524 — loom-prpt-renderer: paginated-report (RDL) renderer. Backs
// LOOM_PAGINATED_RENDER_URL / LOOM_REPORT_RENDERER (wired above from
// paginatedRenderUrlEffective). Adopts, as bicep-owned IaC, the role of the
// hand-made `loom-prpt-r3` app (image loom-prpt-renderer:v0.1, no bicep, no
// workflow). A NEW name rather than adopting `loom-prpt-r3` in place: ARM
// cannot rename a Container App, a bicep PUT onto the old name would silently
// take over an out-of-band resource with unknown revision/secret/scale state,
// and the repo convention (loom-<app>, integration/prpt-renderer.bicep default,
// wire-bindings.ts) already says `loom-prpt-renderer`. The old app stays up
// until this one is verified, then is deleted by the operator.
//
// LEAST-PRIVILEGE identity (mirrors wrangler / loom-migrate): a dedicated
// uami-loom-prpt-renderer holding AcrPull ONLY — the renderer is stateless and
// touches no data plane, so an IMDS-minted token can do nothing but pull an
// image. Every boundary with containerPlatform=='containerApps' (Commercial,
// GCC, GCC-High, IL5): no sovereign-unavailable dependency.
// =====================================================================
resource prptRendererUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (prptRendererActive) {
  name: 'uami-loom-prpt-renderer-${location}'
  location: location
  tags: complianceTags
}

resource prptRendererAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (prptRendererActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, prptRendererUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: prptRendererUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

module prptRenderer '../integration/prpt-renderer.bicep' = if (prptRendererActive) {
  name: 'prpt-renderer'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-prpt-renderer-v1')
    // LITERAL on purpose (like loom-wrangler-host / loom-migrate): lib/brain-actions/scalability.ts
    // reads the compiled ARM and a name it cannot resolve statically becomes an
    // 'unnamed' declaration that makes every scale-to-zero perform refuse.
    name: 'loom-prpt-renderer'
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    uamiId: prptRendererUami.id
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-prpt-renderer:${appImageTags.?prptRenderer ?? 'v0.1'}'
    targetPort: 8080
    complianceTags: complianceTags
  }
  // AcrPull must land before the first revision or a from-scratch deploy races
  // role propagation and the image pull fails (the loom-wrangler-host failure,
  // 2026-08-06). A dependsOn on a false-condition resource is a no-op.
  dependsOn: [
    prptRendererAcrPull
  ]
}

// =====================================================================
// LU (#2681) — Loom Unity: the Unity-Catalog-compatible OSS metastore.
// Backs LOOM_UNITY_URL for lib/azure/uc-backend.ts when the OSS backend is
// selected — which is ALWAYS the case in Azure Government, where Databricks
// Unity Catalog has no endpoint at all.
//
// WHY THIS BLOCK EXISTS. `compute/loom-unity-app.bicep` shipped as a standalone
// out-of-band entrypoint, invoked by exactly one thing: a manual dispatch of
// `.github/workflows/gov-uc-purview-wire.yml`. So a from-scratch deploy produced
// NO catalog on any boundary, and the live Gov catalog existed only because a
// human ran that workflow once, on 2026-07-15. `.claude/rules/auto-bind-by-default.md`
// §5 is explicit that a prerequisite the platform can deploy must be DEPLOYED,
// not requested — and the second-order damage was worse than the missing
// feature: `svc-loom-unity-authz` is scoped `appliesWhenPresent(LOOM_UNITY_URL)`,
// so on every estate where no bicep set that var the authorization gate reported
// PASS for a catalog that did not exist, and `/admin/readiness` scored it ready.
//
// LEAST-PRIVILEGE IDENTITY. A dedicated `uami-loom-unity-<region>` holding
// AcrPull on the admin-plane ACR and Entra administrator on its OWN Postgres
// server — never the Console UAMI, which holds lake and control-plane rights the
// catalog process has no business inheriting.
// =====================================================================
resource loomUnityUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (loomUnityActive) {
  name: 'uami-loom-unity-${location}'
  location: location
  tags: complianceTags
}

// AcrPull (7f951dda-4ed3-4680-a7ca-43fe172d538d) — the identity's only
// admin-plane role. Same existing-ref convention as scriptRunnerAcrPull /
// loomMigrateAcrPull (the registry name must be calculable at deployment START,
// so it is recomputed rather than read from a module output → BCP120).
resource loomUnityAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (loomUnityActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, loomUnityUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: loomUnityUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// LU-1 — durable metastore. Entra-ONLY (there is no database credential to
// rotate or leak), publicNetworkAccess Disabled, reachable only over an in-module
// private endpoint. Skipped where the sovereign Postgres quota gate trips; the
// app then runs the EmptyDir H2 store (see loomUnityPostgresActive above).
module loomUnityPostgres '../data-plane/loom-unity-postgres.bicep' = if (loomUnityPostgresActive) {
  name: 'loom-unity-postgres'
  params: {
    location: location
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    // ZONE-COLLISION CONTRACT (see ducklakeCatalog above). Azure rejects a second
    // virtualNetworkLink to a DIFFERENT privatelink.postgres.<suffix> zone on the
    // same VNet, and the DuckLake store already created + linked one on the hub.
    // CONSUME it. `loomUnityPostgresActive` is a strict subset of
    // `ducklakeCatalogActive` (both require containerApps + deployAppsEnabled +
    // postgresStoresAllowed — the SAME derived gate, which is exactly why the
    // Airflow split above gave Airflow its own key and left these two sharing
    // one, and ducklakeCatalogEnabled is an unconditional true), so whenever
    // this module deploys, that output exists.
    privateDnsZoneId: ducklakeCatalogActive ? ducklakeCatalog!.outputs.privateDnsZoneId : ''
    unityPrincipalId: loomUnityUami!.properties.principalId
    unityPrincipalName: loomUnityUami!.name
    // #3339 fix 2 — the iceberg-catalog app persists into THIS server too, and
    // it runs as the CONSOLE UAMI (not uami-loom-unity: it also holds the lake
    // read and the ACR pull for that container). Azure Database for PostgreSQL
    // maps an Entra token to a role by principalNAME, so that identity needs a
    // role here or the catalog authenticates as nobody and the boot dies with
    // an opaque auth error minutes in.
    //
    // `principalName` MUST be the UAMI's display name — the same contract the
    // pgAdmin resource uses for uami-loom-unity, and the same string this
    // template hands the app as catalogDbUser above. The two cannot drift: both
    // read identity.outputs.uamiConsoleName.
    //
    // EMPTY when the catalog is not deployed, so no unused administrator is
    // created. The module serializes extra admins after the primary one
    // (@batchSize(1) + dependsOn) because concurrent Entra-admin writes on a
    // flexible server fail with AadAuthOperationCannotBePerformedWhenServerIsNot
    // Accessible — measured live on the dlz-attach provision.
    additionalAdministrators: icebergCatalogActive ? [
      {
        principalId: identity.outputs.uamiConsolePrincipalId
        principalName: identity.outputs.uamiConsoleName
        principalType: 'ServicePrincipal'
      }
    ] : []
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

module loomUnity '../compute/loom-unity-app.bicep' = if (loomUnityActive) {
  name: 'loom-unity'
  params: {
    name: 'loom-unity'
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    unityUamiId: loomUnityUami!.id
    unityUamiClientId: loomUnityUami!.properties.clientId
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-unity:${appImageTags.?unity ?? 'v0.1'}'
    // Postgres when the quota gate allows it; otherwise an EmptyDir H2 store.
    // dbEphemeral is what keeps Gov BOOTABLE — the alternative fallback
    // (H2 on an Azure Files SMB mount) blocks container start on that boundary.
    unityPostgresFqdn: loomUnityPostgresActive ? loomUnityPostgres!.outputs.fqdn : ''
    unityDbAadUser: loomUnityPostgresActive ? loomUnityPostgres!.outputs.aadUser : ''
    dbEphemeral: !loomUnityPostgresActive
    // AUTHORIZATION. `entra` is the module default and is NOT overridable from
    // here on purpose: #2643 was an anonymous catalog that anything on the CAE
    // VNet could read AND mutate, and the way it survived review was a caller
    // passing authMode=disabled. There is no such parameter on this path.
    // With no pinnable audience the module deploys SEALED (minReplicas 0,
    // unroutable audience) rather than open — fail-closed, by construction.
    authMode: 'entra'
    // #3339 fix 1 — the DEDICATED catalog audience when one is pinned, else the
    // sign-in app exactly as before. Kept in lockstep with the iceberg-catalog
    // call above ON PURPOSE: same image, same catalog, one audience.
    entraClientId: unityAudienceClientId
    // #2974 — the Console principal's OBJECT ID. An Entra app-only token carries
    // no `email` claim, and upstream AuthService resolves the caller as
    // claims.getOrDefault(EMAIL, claim(SUBJECT)), i.e. the object id. The
    // entrypoint registers exactly this id as an ENABLED Unity user over SCIM at
    // boot, so an ENFORCING catalog is also a USABLE one. Without it the catalog
    // comes up authenticated-and-refusing-everyone.
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    // Pin ingress to the Container Apps infrastructure subnet — the only source
    // range an in-environment caller (the Console) can present. Read from the
    // network module so it cannot drift from the actual subnet layout.
    consoleAllowedCidrs: [
      network.outputs.containerPlatformSubnetPrefix
    ]
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
  // The app pulls from ACR as loomUnityUami, so the AcrPull grant must land
  // before the first revision is created, otherwise a from-scratch deploy races
  // role propagation and the revision fails its image pull. (A dependsOn on a
  // false-condition resource is a no-op in ARM, so this is safe under
  // skipRoleGrants.)
  dependsOn: [
    loomUnityAcrPull
    airflow // storage-write chain on the shared CAE (see airflow module)
  ]
}

// =====================================================================
// N7a — loom-risingwave stateful streaming-SQL tier.
// Backs LOOM_RISINGWAVE_URL for the streaming-sql item + /api/streaming-sql/*.
// DEFAULT-ON in EVERY boundary (loom_default_on_opt_out.md); previously an
// out-of-band standalone entrypoint, so a fresh deploy shipped the
// `svc-loom-risingwave` gate ON. Now deployed here and env-wired below.
//
// COST DISCLOSURE — this is the ONE runtime in this band that cannot honour the
// "scale-to-zero so default-ON stays cheap" clause: single-node RisingWave holds
// the materialized-view + meta state IN PROCESS, so a scaled-to-zero replica
// loses every MV definition and its progress. It therefore runs minReplicas 1 at
// the SMALLEST ACA-legal footprint (2.0 vCPU / 4.0Gi — the Consumption profile
// requires memory == 2 x vCPU GiB). BUDGET THE ACTIVE RATE, about $150/mo/cloud:
// ACA charges idle rates only while a replica stays under 0.01 vCPU and 1 KB/s,
// which a single-node engine running meta heartbeats + compaction does not.
// KNOWN LIMITATION: the replica filesystem is EPHEMERAL (no volume mount, and
// RW_STATE_STORE is unset by default), so a revision roll or a platform replica
// replacement drops the MVs anyway — minReplicas 1 buys continuity WITHIN a
// revision, not durability. RW_STATE_STORE alone does NOT change that (see the
// header of loom-risingwave-aca.bicep). The rule's required admin
// DISABLE toggle is loomBackends.risingwave='disabled' (opt-OUT, not opt-in) —
// when set, the app is skipped, LOOM_RISINGWAVE_URL is emitted empty, and the
// streaming-sql editor renders fully with its honest Fix-it gate.
//
// LEAST-PRIVILEGE identity: a dedicated uami-loom-risingwave with AcrPull on the
// ACR plus Storage Blob Data Contributor on the DLZ lake (the streaming SINK
// writes Delta/Iceberg). The lake lives in the DLZ resource group, so the grant
// is made by a DLZ-RG-scoped module below rather than inside the app module — a
// roleAssignment cannot cross RGs from here. Per #3357 the app module also
// declares no `resource … existing` for the lake at all; it only BINDS the
// account name. It previously carried a dead one, unreferenced because this call
// site passed `assignLakeRole: false` — the exact dormant shape that took the
// estate down from transform-runner once its own gating boolean flipped.
// =====================================================================
resource risingwaveUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (risingwaveActive) {
  name: 'uami-loom-risingwave-${location}'
  location: location
  tags: complianceTags
}

resource risingwaveAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (risingwaveActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, risingwaveUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: risingwaveUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// Storage Blob Data Contributor for the streaming sink, scoped to the DLZ RG
// where the lake account lives (reuses the same account-scoped grant module the
// F16 Azure-connections wiring uses — its `consolePrincipalId` param is just
// "the principal to grant"). Skipped when no lake account is bound, in which
// case RisingWave still runs on single-node local state and serves the Postgres
// wire; only a CREATE SINK to the lake would gate.
// Same split: a role assignment ON the lake account cannot be created from a
// deployment scoped to a different subscription. RisingWave still BINDS the
// account name either way; only the grant is conditional.
module risingwaveLakeRbac 'azure-connections-rbac.bicep' = if (risingwaveActive && !skipRoleGrants && loomStorageGrantable) {
  name: 'risingwave-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    consolePrincipalId: risingwaveUami!.properties.principalId
    storageAccountName: loomStorageAccount
    logAnalyticsWorkspaceName: ''
    skipRoleGrants: skipRoleGrants
  }
}

module risingwave '../data-plane/loom-risingwave-aca.bicep' = if (risingwaveActive) {
  name: 'loom-risingwave'
  params: {
    name: 'loom-risingwave'
    location: location
    risingwaveConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      uamiId: risingwaveUami.id
      uamiClientId: risingwaveUami!.properties.clientId
      acrLoginServer: registry.outputs.acrLoginServer
      image: '${registry.outputs.acrLoginServer}/loom-risingwave:${appImageTags.?risingwave ?? 'v0.1'}'
      lakeStorageAccountName: loomStorageAccount
      frontendPort: 4566
      // Smallest ACA-Consumption-legal always-on footprint (memory == 2 x vCPU GiB).
      cpu: '2.0'
      memory: '4.0Gi'
      minReplicas: 1
      maxReplicas: 1
      // MANDATORY root credential, Key-Vault-backed. The engine resolves this
      // with its own UAMI at revision start; the value is never in the template,
      // the deployment history, or `az containerapp show`.
      rootPasswordSecretUri: risingwaveRootPasswordSecretUri
    }
    complianceTags: complianceTags
  }
  // AcrPull before the first revision (as loomMigrate above) AND the Key Vault
  // secret + the Secrets User grant before it, or the revision cannot resolve
  // LOOM_RW_ROOT_PASSWORD and the container fails closed by design.
  dependsOn: [
    risingwaveAcrPull
    keyvault
  ]
}

// =====================================================================
// #2642 — loom-redis-oss: the SOVEREIGN shared Redis substrate.
//
// Backs LOOM_RESULT_CACHE_REDIS for the PSR-5/6 shared query result cache in
// GCC-High / IL5 today — and in GCC once its apps lane lands (#3078), since
// redisOssActive also requires deployAppsEnabled, which params/gcc.bicepparam
// leaves unset. In all three, Azure Managed Redis does not exist and the classic
// Azure Cache for Redis is on a hard 2028-10-01 turn-off. See the redisOssActive
// derivation above for why this is sovereign-only and why that is cloud-parity
// COMPLIANCE rather than a gap: same capability everywhere, a different
// implementation only where the Azure platform forces one.
//
// AUTO-BIND (auto-bind-by-default.md §5). This is the whole point of deploying it
// from the orchestrator rather than shipping another out-of-band entrypoint: the
// deploy PROVISIONS the cache, MINTS its credential into Key Vault, and SETS
// LOOM_RESULT_CACHE_REDIS / _PASSWORD / _TLS on the Console below. "Set
// LOOM_RESULT_CACHE_REDIS to the shared H-band Redis endpoint" as a terminal
// user-facing state is exactly what that rule forbids, and it is what the
// svc-redis-result-cache env-check remediation says today.
//
// LEAST-PRIVILEGE identity: a dedicated uami-loom-redis-oss holding AcrPull on
// the ACR and "Key Vault Secrets User" on the vault — and NOTHING else. The
// cache stores derived query results and lease markers; it needs no data-plane
// role anywhere. Reusing the broadly-permissioned Console UAMI here would be an
// unnecessary grant AND would defeat the credential boundary, since the point of
// the KV grant is that only this app and the Console can read the password.
// =====================================================================
resource redisOssUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (redisOssActive) {
  name: 'uami-loom-redis-oss-${location}'
  location: location
  tags: complianceTags
}

resource redisOssAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (redisOssActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, redisOssUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: redisOssUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

module redisOss '../shared/redis-oss-aca.bicep' = if (redisOssActive) {
  name: 'loom-redis-oss'
  params: {
    name: 'loom-redis-oss'
    location: location
    redisConfig: {
      environmentId: containerPlatformModule.outputs.caeId
      uamiId: redisOssUami.id
      // The estate ACR mirror, always — the module composes
      // `<acrLoginServer>/valkey/valkey:<tag>` and has no public-registry branch,
      // so an air-gapped enclave can pull it (#2682).
      acrLoginServer: registry.outputs.acrLoginServer
      targetPort: 6379
      // ACA Consumption accepts ONLY pairs where memory == 2 x vCPU GiB. maxmemory
      // is ~70% of the container, leaving headroom for fragmentation and COW — an
      // unbounded Valkey grows until the container is OOM-killed, which reads as a
      // mystery restart loop rather than as the capacity problem it is.
      cpu: '0.5'
      memory: '1.0Gi'
      maxmemoryMb: 700
      maxmemoryPolicy: 'allkeys-lru'
      // EPHEMERAL BY DESIGN, and stated rather than implied: this is a CACHE, and
      // every Loom consumer of it degrades honestly (the result cache falls back
      // to its in-process LRU and then a direct query). A revision roll therefore
      // drops every key, which is correct here and is published on the module's
      // `dataDurable` output so no deploy receipt can imply otherwise. Switch to
      // persistence: 'aof' only for an estate that needs the keys to survive a
      // roll — it adds an Azure Files share and SMB-latency writes.
      persistence: 'none'
      // MANDATORY credential, Key-Vault-backed. The cache resolves this with its
      // own UAMI at revision start; the value never enters the template, the ARM
      // deployment history, or `az containerapp show`. With no password the
      // container's entrypoint exits before binding the port (fail closed).
      passwordSecretUri: redisOssPasswordSecretUri
      workspaceId: monitoring.outputs.lawId
    }
    complianceTags: complianceTags
  }
  // AcrPull before the first revision, AND the Key Vault secret + its Secrets
  // User grant before it — without them the revision cannot resolve
  // LOOM_REDIS_PASSWORD and the container fails closed by design.
  dependsOn: [
    redisOssAcrPull
    keyvault
    loomUnity // storage-write chain on the shared CAE (see airflow module)
  ]
}

// =====================================================================
// HYP-5 — loom-directlake: the Direct Lake columnar scan/frame service (#3291).
//
// Backs LOOM_DIRECTLAKE_URL for /api/directlake/{scan,frame} and the semantic
// layer's import-class path (lib/azure/columnar-cache-query.ts). A Rust/axum
// Container App (apps/loom-directlake) that FRAMES a Delta source (metadata-only
// version pin via delta-rs) and TRANSCODES the projected columns to an Arrow IPC
// stream through Apache DataFusion — the Azure-native, OSS outcome-equivalent of
// Microsoft Fabric's Direct Lake. It contacts NO Fabric / OneLake / Power BI
// service (no-fabric-dependency.md); the abfss:// path reads the customer's OWN
// ADLS Gen2 via Managed Identity.
//
// This is the wiring the module header used to describe in a COMMENT while
// nothing executed it. See directLakeSvcActive above for the full defect record
// and for why the "256-param ceiling" justification did not hold.
//
// LEAST-PRIVILEGE identity: a dedicated uami-loom-directlake holding exactly two
// grants — AcrPull on the admin-plane ACR (to pull its image) and Storage Blob
// Data READER on the DLZ lake (to read Delta+Parquet). Reader, not Contributor:
// this service only ever reads, and unlike script-runner it executes no
// user-supplied code, so its IMDS token is not a sandbox escape surface.
//
// The lake lives in the DLZ resource group — frequently in a DIFFERENT
// SUBSCRIPTION — so the grant is made by a DLZ-RG-scoped module below and NOT by
// a `resource … existing` inside the app module. That is the exact defect that
// took the whole Commercial deploy down from transform-runner on 2026-08-13
// (ResourceNotFound against the admin RG); compute/loom-directlake-app.bicep
// correctly declares no lake reference at all and only BINDS the account name.
// =====================================================================
resource directLakeUami 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = if (directLakeSvcActive) {
  name: 'uami-loom-directlake-${location}'
  location: location
  tags: complianceTags
}

resource directLakeAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (directLakeSvcActive && !skipRoleGrants) {
  scope: acrForScriptRunner
  name: guid(acrForScriptRunner.id, directLakeUami!.id, '7f951dda-4ed3-4680-a7ca-43fe172d538d')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d')
    principalId: directLakeUami!.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    registry
  ]
}

// Storage Blob Data READER on the DLZ lake, scoped to the RG the lake actually
// lives in. Reuses the same least-privilege read-grant module the S3 gateway
// uses — its `principalId` param is just "the principal to grant". Skipped when
// no lake account is bound or when this deployment cannot write RBAC here
// (loomStorageGrantable); the service still deploys and still serves the
// fixture:// and file:// scan paths, and only an abfss:// scan honest-gates
// inside the container — fail-closed and legible, never a silent wrong answer.
module directLakeLakeRbac '../data-plane/s3-gateway-lake-rbac.bicep' = if (directLakeSvcActive && !skipRoleGrants && loomStorageGrantable) {
  name: 'loom-directlake-lake-rbac'
  scope: resourceGroup(loomStorageRg)
  params: {
    storageAccountName: loomStorageAccount
    principalId: directLakeUami!.properties.principalId
    assignRole: !skipRoleGrants
  }
}

module loomDirectLake '../compute/loom-directlake-app.bicep' = if (directLakeSvcActive) {
  name: 'loom-directlake'
  params: {
    callerKey: guid(loomInternalToken, 'loom-caller-loom-directlake-v1')
    name: 'loom-directlake'
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    directLakeUamiId: directLakeUami!.id
    uamiClientId: directLakeUami!.properties.clientId
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-directlake:${appImageTags.?directLakeSvc ?? 'v0.1'}'
    // The DLZ lake the abfss:// Delta path reads. Empty (no lake bound yet) ⇒
    // the container still starts and still serves fixture:// + file://; only an
    // abfss:// scan honest-gates, which is the module's documented contract.
    storageAccountName: loomStorageAccount
    // Smallest always-on footprint that keeps a warm frame resident. maxReplicas
    // 2 (module default is 3) caps the aggregate warm-cache memory bill on a
    // default-ON tier; raise per-tenant where scan fan-out justifies it.
    maxReplicas: 2
    complianceTags: complianceTags
  }
  // AcrPull must land BEFORE the first revision is created or a from-scratch
  // deploy races role propagation and the revision fails its image pull — the
  // same ordering loomMigrate / loomUnity / risingwave all carry. (A dependsOn
  // on a false-condition resource is a no-op in ARM, so this is safe under
  // skipRoleGrants.)
  dependsOn: [
    directLakeAcrPull
  ]
}

// #3371 / #3372 — the Weave PG + pgvector server, deployed IN THE ADMIN PLANE so
// it exists on every topology (see the weavePgLocalActive derivation above for
// the measurement that every shipped .bicepparam is topology='tenant' and
// therefore never got one).
//
// Same module the DLZ path uses, so the two topologies deploy the IDENTICAL
// resource shape — server name, Entra-only auth, AGE preload, extension
// allowlist and firewall posture all come from one definition. Only the RG
// differs, which is the point: `uniqueString(resourceGroup().id)` inside the
// module derives the name from whichever RG hosts it, so the admin-plane server
// and a DLZ server can never collide.
//
// The FQDN is read from the module's OWN output rather than reconstructed from a
// deterministic name. main.bicep has to reconstruct because `adminPlane` deploys
// BEFORE `singleDlz` and referencing the DLZ output there would create a cycle;
// here the module is a CHILD of this file, so the real output is available and a
// name-reconstruction that could silently drift out of sync with the module is
// unnecessary. Preferring the measured value over a recomputed one is the same
// reasoning deploy-integrity.md R7 applies to error strings.
//
// privateEndpointsEnabled: true — the server sits behind a private endpoint in the
// hub PE subnet with public network access Disabled; the Console (same VNet)
// resolves it through the shared privatelink.postgres zone. The DLZ call site
// (landing-zone/main.bicep) still passes false: no privatelink.postgres zone is
// linked to the spoke VNet there. Entra-only token auth gates every connection.
module weavePg '../landing-zone/postgres-weave.bicep' = if (weavePgLocalActive) {
  name: 'admin-postgres-weave'
  params: {
    location: location
    boundary: boundary
    domainName: 'default'
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
    privateEndpointsEnabled: true
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    postgresPrivateDnsZoneId: postgresPrivateDnsZoneId
  }
}

// =====================================================================
// V1 — synthetic user-journey monitor (loom-next-level WS-V #1).
// Scheduled Microsoft.App/jobs (every 15 min, in-VNet, console UAMI) running
// the six real journeys — minted-session paths + the TRUE MSAL login probe
// that catches the 2026-07-19 secret-drift class. Default-ON (opt-out via
// observabilityConfig.syntheticMonitorEnabled). Runs the loom-uat image (the
// console image is slimmed of e2e/); until that image is pushed the scheduled
// execution fails honestly — build it via deploy-loom-uat-job.sh in the
// post-deploy app phase. Alerting: the ONE shared action group (rev-2).
// =====================================================================
var syntheticMonitorActive = syntheticMonitorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

// ROUND-2 (#2641) — the results STORE. Deployed whenever the monitor is enabled,
// INDEPENDENT of deployAppsEnabled/containerPlatform, so the account + the
// `uat-results` container already exist when the two-phase image path comes back
// for phase 2 with deployAppsEnabled=true. Admin-plane-scoped, so it exists in
// tenant / single-sub / multi-sub alike — the topology-dependence that made
// LOOM_UAT_RESULTS_ACCOUNT blank on every shipped bicepparam is gone.
var uatResultsStoreActive = syntheticMonitorEnabled

module uatResultsStore 'uat-results-storage.bicep' = if (uatResultsStoreActive) {
  name: 'uat-results-storage'
  params: {
    location: location
    containerName: uatResultsContainer
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId
    privateDnsZoneBlobId: network.outputs.privateDnsZoneIds.blob
    complianceTags: complianceTags
  }
}

module syntheticMonitor 'synthetic-monitor-job.bicep' = if (syntheticMonitorActive) {
  name: 'synthetic-monitor-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: syntheticMonitorCron
    sqlPoolPausesWhenIdle: observabilityConfig.?sqlPoolPausesWhenIdle ?? false
    // SESSION_SECRET — the SAME source precedence as the console app's own
    // session-secret (KV-backed when the entra-app-registration bootstrap wrote
    // it; else the stable per-RG literal), so minted sessions always validate.
    sessionSecretKeyVaultSecretUri: sessionSecretKvBacked ? '${keyvault.outputs.keyVaultUri}secrets/session-secret' : ''
    sessionSecretValue: empty(loomSessionSecret) ? guid(loomGeneratedSecretSeed, 'loom-session-secret-v1') : loomSessionSecret
    // ROUND-2 (#2641): the dedicated admin-plane results store, NOT the DLZ lake
    // (which is empty on every shipped bicepparam). Reading the module outputs
    // also makes the container a hard dependency of the job in the compiled ARM.
    resultsAccount: uatResultsStoreActive ? uatResultsStore!.outputs.accountName : ''
    resultsContainer: uatResultsStoreActive ? uatResultsStore!.outputs.resultsContainerName : ''
    // Sovereign-cloud blob host suffix for the runner's uploader. Without this
    // the runner hard-codes blob.core.windows.net and every Gov upload silently
    // fails (the upload is best-effort/try-catch), so the Journeys tab could
    // never populate in GCC-High / IL5 even with the CA exclusion in place.
    resultsBlobSuffix: uatResultsStoreActive ? uatResultsStore!.outputs.blobSuffix : ''
    syntheticLoginUpn: syntheticLoginUpn
    syntheticLoginSecretKeyVaultSecretUri: syntheticLoginSecretUri
    alertActionGroupId: defaultAlerts.outputs.actionGroupId
    automationOid: effectiveTenantAdminOid
    complianceTags: complianceTags
  }
}

// =====================================================================
// L3 — column-lineage extractor (loom-lineage-extractor Container App Job,
// observabilityConfig.lineageExtractorEnabled). Runs the loom-lineage-extractor
// image (built by scripts/csa-loom/deploy-lineage-extractor-job.sh); until that
// image is pushed the scheduled execution exits cleanly (honest gate). Parses
// completed ADF/Synapse Copy-activity translator.mappings -> the thread-edges L1
// column model. ACA-job (NOT Y1 Function) per the 2026-07-23 estate constraint.
// =====================================================================
var lineageExtractorActive = lineageExtractorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module lineageExtractor 'lineage-extractor-job.bicep' = if (lineageExtractorActive) {
  name: 'lineage-extractor-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    cronExpression: lineageExtractorCron
    loomCosmosEndpoint: loomCosmosEndpointVal
    loomCosmosDatabase: 'loom'
    adfFactoryName: effAdfName
    adfResourceGroup: effAdfRg
    adfSubscriptionId: byoAdfSub
    synapseWorkspace: effSynapseWorkspace
    complianceTags: complianceTags
  }
}

// C3 — cost-anomaly monitor (loom-next-level ws-copilot-cost.md C3).
// Scheduled Microsoft.App/jobs (daily 06:00 UTC, in-VNet, console UAMI) running
// e2e/run-cost-anomaly.mjs, which POSTs the console's
// /api/internal/cost-anomaly/run -- the console then runs the REAL Cost
// Management pull + the shared cost-anomaly-core detector + loom-notifications
// writes + the shared-action-group alert dispatch (O1). Default-ON (opt-out via
// observabilityConfig.costAnomalyEnabled). Runs the loom-uat image (the console
// image is slimmed of e2e/); until that image is pushed the scheduled execution
// fails honestly -- build it via deploy-loom-uat-job.sh in the post-deploy app
// phase. Per the estate constraint this is an ACA Job, NOT a Y1 Function.
// =====================================================================
var costAnomalyActive = costAnomalyEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module costAnomalyMonitor 'cost-anomaly-monitor-job.bicep' = if (costAnomalyActive) {
  name: 'cost-anomaly-monitor-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: costAnomalyCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

// =====================================================================
// LIN-GC-2 — lineage garbage collection (the SCHEDULED half of lineage GC).
// Scheduled Microsoft.App/jobs (daily, in-VNet, console UAMI) running
// e2e/run-lineage-reconcile.mjs, which POSTs the console's
// /api/internal/lineage/reconcile -- the console then runs the same
// lib/azure/lineage-gc.ts scan the Governance → Lineage → Reconcile dialog
// calls, across three orphan planes: Purview Atlas entities, Weave/Thread edges,
// and access artifacts (notifications + open requests) for deleted items.
//
// Delete-time cleanup (LIN-GC-1) already runs inside every DELETE. This catches
// what that structurally cannot: items deleted before it shipped, items deleted
// out-of-band, and deletes whose fire-and-forget cleanup half failed and which
// nothing ever retries.
//
// It REPORTS. Purging on a schedule is gated behind LOOM_LINEAGE_GC_PURGE on the
// console, off unless deliberately set, because an unattended purge would delete
// metadata for an item whose absence might be a READ failure rather than a real
// deletion. Per the estate constraint this is an ACA Job, NOT a Y1 Function.
// =====================================================================
var lineageGcActive = lineageGcEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module lineageGc 'lineage-gc-job.bicep' = if (lineageGcActive) {
  name: 'lineage-gc-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: lineageGcCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

// =====================================================================
// N5 — asset-reconciler (loom-next-level Phase-4 N5).
// Scheduled Microsoft.App/jobs (every 15 min, in-VNet, console UAMI) running
// e2e/run-asset-reconcile.mjs, which POSTs the console's
// /api/internal/assets/reconcile -- the console then derives the
// software-defined-asset graph from unified lineage, reads REAL Delta commit
// versions from `_delta_log` in the customer's own ADLS Gen2 (plus Event Hubs
// Capture watermarks), runs the pure decision engine (cooldown / in-flight /
// failure-backoff thrash guards + a hard per-pass dispatch bound), dispatches
// the REAL Synapse pipeline / Databricks job / SQLMesh-dbt runner, and alerts
// overdue assets through the shared action group (O1). Default-ON (opt-out via
// observabilityConfig.assetReconcilerEnabled); instant kill without a roll via
// the n5-asset-reconciler runtime flag. Runs the loom-uat image (the console
// image is slimmed of e2e/); until that image is pushed the scheduled execution
// fails honestly -- build it via deploy-loom-uat-job.sh in the post-deploy app
// phase. Per the estate constraint this is an ACA Job, NOT a Y1 Function -- and
// there is NO Dagster runtime anywhere: only its asset semantics are adopted.
// =====================================================================
var assetReconcilerActive = assetReconcilerEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module assetReconciler 'asset-reconciler-job.bicep' = if (assetReconcilerActive) {
  name: 'asset-reconciler-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: assetReconcilerCron
    maxTriggers: assetReconcilerMaxTriggers
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

// =====================================================================
// C17 — access-governance sweeper (three scheduled Container App Jobs).
//
// THE DEFECT THIS CLOSES (security finding). Measured 2026-08-08 on main:
//   grep -rn "LOOM_SWEEPER_TOKEN" platform/ scripts/ .github/ → exit 1, ZERO hits
//   grep -rni "sweeper"           platform/                   → exit 1, ZERO hits
// The `azure-functions/access-governance-sweeper` Function was ABSENT from
// platform bicep and the shared secret its three timers needed was set by no
// deploy. The console sweep routes fail closed when that variable is unset, so
// every scheduled call was rejected on every estate. Expiry auto-revoke was
// therefore ADMIN-BUTTON-ONLY: time-bound access that should have expired stayed
// LIVE (a real ARM role assignment plus a real SQL/ADX data-plane grant) until a
// human tenant-admin pressed "Run sweep", and past-deadline review campaigns
// never auto-closed so undecided grants were never revoked.
//
// Now: three in-VNet jobs (console UAMI) run `node e2e/run-access-sweep.mjs`,
// which POSTs the console's sweep routes with the SHARED deploy-minted
// LOOM_INTERNAL_TOKEN (`internalToken: loomInternalToken`, the same
// deterministic guid the Console already gets unconditionally). Per
// auto-bind-by-default.md §5 the credential is PRODUCED BY THE DEPLOY — no new
// env var, no operator step, no "set LOOM_SWEEPER_TOKEN" terminal state.
//
// Three instances, not one, because the retired Function had three independently
// scheduled timers and each cadence stays independently tunable. Default-ON
// (opt-out via functionAppsConfig.accessSweeperEnabled). Runs the loom-uat image
// (the console image is slimmed of e2e/); until that image is pushed the
// scheduled execution fails honestly -- build it via deploy-loom-uat-job.sh in
// the post-deploy app phase. Per the estate constraint these are ACA Jobs, NOT
// Y1 Functions. Completes the `access-governance-sweeper` row of
// docs/fiab/functions-to-aca-jobs.md §4.
// =====================================================================
var accessSweeperActive = accessSweeperEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module accessExpirySweep 'access-governance-sweeper-job.bicep' = if (accessSweeperActive) {
  name: 'access-expiry-sweep-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    jobName: 'loom-access-sweep'
    sweepMode: 'expiry'
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: accessSweepCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

module accessReviewSweep 'access-governance-sweeper-job.bicep' = if (accessSweeperActive) {
  name: 'access-review-sweep-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    jobName: 'loom-access-review-sweep'
    sweepMode: 'reviews'
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: accessReviewSweepCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

module accessGroupSync 'access-governance-sweeper-job.bicep' = if (accessSweeperActive) {
  name: 'access-group-sync-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    jobName: 'loom-access-group-sync'
    sweepMode: 'group-sync'
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: accessGroupSyncCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}

// =====================================================================
// #3226 — Spark warm-pool heartbeat on a scheduler that ACTUALLY FIRES.
//
// Was: `.github/workflows/csa-loom-spark-keepwarm.yml` `schedule: */5 * * * *`.
// MEASURED over 200 consecutive scheduled runs (2026-08-04 -> 2026-08-13,
// 231.9 h): 200 delivered of 2782 declared ticks (7.19%), median gap 56.9 min,
// min 22.0 min, max 349.9 min — and 199 of 199 intervals exceeded the 15-min
// warm-session idle TTL (LOOM_SPARK_POOL_IDLE_TTL default 900s) and the Spark
// pool's own autoPause delay (synapse.bicep sparkPoolAutoPauseDelay default 15).
// GitHub delays and drops high-frequency schedules on busy repos, so the
// heartbeat never once beat the TTL it exists to beat.
//
// Now: an in-VNet ACA Job on Azure's scheduler, which honours minute-granular
// crons (Learn documents `*/1 * * * *`), with zero GitHub dependency — the
// IL5-safe path, same as loom-synthetic-monitor and the three loom-access-*
// sweeps. The GitHub `schedule:` block is REMOVED in the same change so the
// heartbeat has exactly ONE scheduler (#3340) — never a duplicate timer.
//
// Gated on sparkPoolEnabled as well as the usual ACA conditions. That gate is
// deliberate and is the whole cost story: the JOB is ~free (0.25 vCPU for a few
// seconds per tick, scale-to-zero), but the warm pool it drives is not — a
// Synapse Spark instance runs a minimum of 3 nodes at the deployed default node
// size Small (4 vCore), so one continuously-warm session pins >= 12 vCores at a
// measured centralus retail rate of $0.14766/vCore-hour ~= $1.77/hr ~=
// ~$1,293/month. With the pool off there is nothing to warm, so we create NO job
// rather than run 288 no-op executions a day printing a false success — which is
// exactly what the retired workflow did (live estate, 2026-08-13T20:22:48Z:
// {"ok":true,"skipped":true,"reason":"warm pool disabled (LOOM_SPARK_POOL_ENABLED=false)"}
// logged under "warm pool topped up").
//
// Runs the loom-uat image (the console image is slimmed of e2e/); until that
// image is pushed the scheduled execution fails honestly — build it via
// deploy-loom-uat-job.sh in the post-deploy app phase.
// =====================================================================
var sparkKeepWarmActive = sparkKeepWarmEnabled && sparkPoolEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module sparkKeepWarm 'spark-keepwarm-job.bicep' = if (sparkKeepWarmActive) {
  name: 'spark-keepwarm-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    jobName: 'loom-spark-keepwarm'
    loomUrl: fdOn ? frontDoor.outputs.frontDoorPublicUrl : 'http://loom-console'
    cronExpression: sparkKeepWarmCron
    internalToken: loomInternalToken
    complianceTags: complianceTags
  }
}


// Setup Orchestrator Container App (loom-setup-orchestrator) — submits the real
// subscription-scoped ARM deployment of main.json (templateLink) for the Setup
// Wizard's Deploy step. Runs AS the Console UAMI (identity.outputs.uamiConsole*),
// which main.bicep grants Contributor per target subscription via
// setup-orchestrator-rbac. Internal ingress; the Console reaches it at
// LOOM_SETUP_ORCHESTRATOR_URL with the shared internal token. Azure-native
// (Container Apps + ARM) — no Fabric dependency.
module setupOrchestrator 'setup-orchestrator.bicep' = if (setupOrchestratorActive) {
  name: 'setup-orchestrator'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    uamiId: identity.outputs.uamiOrchestratorId
    uamiClientId: identity.outputs.uamiOrchestratorClientId
    acrLoginServer: registry.outputs.acrLoginServer
    image: '${registry.outputs.acrLoginServer}/loom-setup-orchestrator:${appImageTags.setupOrchestrator}'
    // #5764: the image's uvicorn binds 8000 (apps/fiab-setup-orchestrator/
    // Dockerfile). This said 8080, so the injected TCP startup probe never
    // connected and the latest revision is ActivationFailed (LAW, 2026-11-29:
    // "Uvicorn running on http://0.0.0.0:8000", then 233 x "Probe of StartUp
    // failed"). The Dockerfile now honours PORT as well, so a later change to
    // either side cannot reopen the gap.
    targetPort: 8000
    internalToken: loomInternalToken
    armEndpoint: boundary == 'GCC-High' || boundary == 'IL5' ? 'https://management.usgovcloudapi.net' : 'https://management.azure.com'
    setupTemplateUri: setupTemplateUri
    consoleInternalUrl: 'http://loom-console'
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
  // The app pulls its image as this identity.
  dependsOn: [
    userCodeAcrPull
  ]
}

// label-propagation timer Function (F15) — sensitivity-label downstream
// propagation over the Loom Cosmos lineage graph. No-op without a Cosmos
// account (loomCosmosEndpoint empty). The Function identity is granted Cosmos
// DB Built-in Data Contributor in post-deploy bootstrap (grant-navigator-rbac.sh).
module labelPropagation 'label-propagation-function.bicep' = if (labelPropagationEnabled) {
  name: 'label-propagation-function'
  params: {
    location: location
    loomCosmosEndpoint: !empty(loomCosmosAccount) ? 'https://${loomCosmosAccount}.documents.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'azure.us' : 'azure.com'}:443/' : ''
    loomCosmosDatabase: 'loom'
    labelPropagationCron: labelPropagationCron
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
}

// Secret-expiry monitor (S1) — MSAL app-registration credential + tracked KV
// secret expiry inventory, 60/30/7-day band alerts through the shared
// loom-default-alerts action group (the O1 alert convention). Default ON
// (functionAppsConfig.secretExpiryEnabled).
//
// B-FN (2026-07-27): an in-VNet scheduled Container App Job, NOT a Y1 Function
// (Y1 is structurally broken on this estate — sealed storage data-plane,
// AAD-only, no PE, and Y1 is not a trusted service). It runs as the CONSOLE
// UAMI, so its Key Vault Secrets User + RG Monitoring Contributor grants land
// on the same principal the Console already uses, its host storage account is
// gone entirely, and the ONE-TIME Graph Application.Read.All consent is the one
// scripts/csa-loom/grant-identity-graph-approles.sh already performs for the
// Identity Picker (docs/fiab/runbooks/secret-rotation.md).
var secretExpiryActive = secretExpiryEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module secretExpiry 'secret-expiry-monitor-job.bicep' = if (secretExpiryActive) {
  name: 'secret-expiry-monitor-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    consoleUamiPrincipalId: identity.outputs.uamiConsolePrincipalId
    acrLoginServer: registry.outputs.acrLoginServer
    msalClientId: effectiveMsalClientId
    keyVaultName: keyvault.outputs.keyVaultName
    keyVaultUri: keyvault.outputs.keyVaultUri
    warnDays: secretExpiryWarnDays
    cronExpression: secretExpiryCron
    actionGroupId: defaultAlerts.outputs.actionGroupId
    graphBase: boundary == 'GCC-High' ? 'https://graph.microsoft.us' : (boundary == 'IL5' ? 'https://dod-graph.microsoft.us' : 'https://graph.microsoft.com')
    opsStateAccount: loomStorageAccount
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// Report-subscriptions delivery Logic App (Consumption + O365 Send email V2
// with attachment) — Azure-native parity with Fabric/Power BI report
// subscription email delivery. Deployed alongside the timer Function in the
// admin-plane RG. Opt-in (reportSubscriptionsEnabled) because it requires an
// O365 mailbox connection authorized post-deploy. No Fabric / Power Automate.
module reportSubscriptionLogicApp '../integration/report-subscription-logicapp.bicep' = if (reportSubscriptionsEnabled) {
  name: 'report-subscription-logicapp'
  params: {
    location: location
    workflowName: loomSubscriptionLogicAppName
    // The Console UAMI is granted Logic App Contributor here so the BFF can
    // surface delivery status. The timer Function's MI is granted the same role
    // in post-deploy bootstrap (its principalId is an output of the Function
    // module below, not resolvable before this module deploys).
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    complianceTags: complianceTags
  }
}

// Report-subscriptions delivery runtime — scheduled Azure-native report render
// → ADLS archive → email delivery via the Logic App above. Honest-gates (exits
// 0 having done nothing) without a Cosmos account.
//
// B-FN C3 (2026-08-06): an in-VNet scheduled Container App Job, NOT a Y1
// Function. The Function-hosted runtime executes nothing, and this was MEASURED:
// FunctionExecutionCount (2026-07-25→08-06, P1D Total) sums to ZERO for all
// seven Function Apps in the admin RG — errorCode=Success, 13/13 datapoints with
// an explicit total of 0.0, none absent. func-rptsub-… additionally indexes no
// functions at all (`function list` → [], exit 0), so this timer never fired.
// The estate is not uniform — func-secexp/func-cpeval still INDEX their timer
// definitions where four hosts return [], and func-loom-prpt-renderer's list
// call returns Bad Request (unknown, not empty) — so the execution metric, not
// `function list`, is the evidence. No root cause is asserted: two hosts index
// fine under the same policy regime.
//
// OP-19 re-measurement 2026-09-17 (#4495): still ZERO, on a wider window and a
// live control. FunctionExecutionCount 2026-08-17→2026-09-17 (P1D, Total) is 0
// for all seven, 31/31 datapoints each carrying an explicit 0.0, absent=0,
// errorCode=Success — against func-csa-inabox-copilot-fg at 73 over the same
// window, metric and code path, so a broken query could not read as a quiet
// one. (P1D retention is ~31 days, so 2026-08-06..08-17 is no longer queryable;
// and `--start-time` WITHOUT `--end-time` returns exactly ONE datapoint, which
// is how a one-day sample gets published under a 31-day label.)
//
// What DID change: the two timer definitions are now DISABLED on the estate.
// `AzureWebJobs.secretExpiryMonitor.Disabled=true`,
// `AzureWebJobs.copilotEvaluatorTimer.Disabled=true` and
// `AzureWebJobs.copilotEvaluatorHttp.Disabled=true` are set, and
// `az functionapp function show` reports `isDisabled: true` for all three. That
// retires the double-execution hazard these comments used to name. It was done
// OUT OF BAND — nothing in this repo sets those settings and no issue or PR
// records it — so it is written down here, where the code can see it, and a
// re-enable would be silent. Verify with
// scripts/csa-loom/check-retired-function-timers.sh.
//
// Running as the CONSOLE UAMI removes the entire post-deploy RBAC step the
// Function needed: grant-navigator-rbac.sh had to grant the Function's own
// principal Cosmos Built-in Data Contributor + Storage Blob Data Contributor +
// Logic App Contributor after the fact (its principalId did not exist at
// template time). The Console UAMI already holds all three — and
// reportSubscriptionLogicApp above ALREADY grants it Logic App Contributor on
// the delivery workflow, which is exactly what listCallbackUrl needs.
var reportSubscriptionsActive = reportSubscriptionsEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module reportSubscriptions 'report-subscriptions-job.bicep' = if (reportSubscriptionsActive) {
  name: 'report-subscriptions-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    acrLoginServer: registry.outputs.acrLoginServer
    loomCosmosEndpoint: !empty(loomCosmosAccount) ? 'https://${loomCosmosAccount}.documents.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'azure.us' : 'azure.com'}:443/' : ''
    loomCosmosDatabase: 'loom'
    // 5-field UTC (Container Apps jobs). functionAppsConfig.reportSubscriptionsCron
    // is the legacy 6-field NCRONTAB, so drop its leading seconds field when set.
    cronExpression: length(split(trim(reportSubscriptionsCron), ' ')) == 6
      ? join(skip(split(trim(reportSubscriptionsCron), ' '), 1), ' ')
      : trim(reportSubscriptionsCron)
    // C3 fix: src/clients.ts has always read LOOM_REPORT_RENDERER_URL and bicep
    // set it NOWHERE, so every render threw before this. Wired from the same
    // renderer URL the Console consumes as LOOM_PAGINATED_RENDER_URL.
    reportRendererUrl: paginatedRenderUrlEffective
    reportRendererCallerKey: guid(loomInternalToken, 'loom-caller-loom-prpt-renderer-v1')
    adlsAccount: loomStorageAccount
    loomSubscriptionId: subscription().subscriptionId
    subscriptionLogicAppName: loomSubscriptionLogicAppName
    subscriptionLogicAppRg: resourceGroup().name
    loomDlzRg: loomDlzRg
    // B-N19d — digest narration on the Loom AOAI/Foundry deployment (the same
    // endpoint + chat deployment the Console uses). Empty in a deployment
    // without Foundry → digests deliver the deterministic summary instead.
    aoaiEndpoint: loomAoaiEndpointValue
    aoaiDeployment: agentFoundryCreate ? agentFoundry!.outputs.chatDeployment : (!empty(byoFoundryChatDeployment) ? byoFoundryChatDeployment : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.defaultChatDeploymentName : ''))
    aoaiApiVersion: loomAoaiApiVersion
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
}

// copilot-evaluator (loom-next-level E2) — manual-trigger job (the workflow
// copilot-quality-evals.yml is the one scheduler, #5691); Copilot quality
// evals over the E1 golden sets: REAL retrieval + one REAL Copilot turn via the
// console's internal eval-probe route (shared internal trust token),
// deterministic guards gated BEFORE the capped LLM judge, results to Cosmos
// loom-copilot-evals. Default-ON (R0 functionAppsConfig bag); a clean no-op
// execution without a Cosmos account.
//
// B-FN (2026-07-27): an in-VNet scheduled Container App Job, NOT a Y1 Function.
// It runs as the CONSOLE UAMI, which already holds every data-plane role the
// evaluator needs (Cognitive Services OpenAI User, Search Index Data Reader,
// Cosmos Built-in Data Contributor), so the module declares exactly ONE grant:
// Contributor scoped to the job itself, which is what lets the Console's
// "Run now" (E5) start an execution. The Function host key and the public
// *.azurewebsites.net surface are gone, and — because the job is inside the
// CAE — the eval probe now stays in-VNet instead of looping through Front Door.
var copilotEvaluatorActive = copilotEvaluatorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled

module copilotEvaluator 'copilot-evaluator-job.bicep' = if (copilotEvaluatorActive) {
  name: 'copilot-evaluator-job'
  params: {
    location: location
    environmentId: containerPlatformModule.outputs.caeId
    consoleUamiId: identity.outputs.uamiConsoleId
    consoleUamiClientId: identity.outputs.uamiConsoleClientId
    consoleUamiPrincipalId: identity.outputs.uamiConsolePrincipalId
    acrLoginServer: registry.outputs.acrLoginServer
    loomCosmosEndpoint: !empty(loomCosmosAccount) ? 'https://${loomCosmosAccount}.documents.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'azure.us' : 'azure.com'}:443/' : ''
    loomCosmosDatabase: 'loom'
    // In-VNet probe: the job runs inside the CAE, so it reaches the console
    // over the internal name — no Front Door hop, no public egress.
    consoleBaseUrl: 'http://loom-console'
    internalToken: loomInternalToken
    aoaiEndpoint: loomAoaiEndpointValue
    judgeDeployment: copilotEvalJudgeDeployment
    strongDeployment: agentFoundryCreate ? agentFoundry!.outputs.strongDeployment : effByoStrongDeployment
    miniDeployment: agentFoundryCreate ? agentFoundry!.outputs.miniDeployment : effByoMiniDeployment
    defaultDeployment: agentFoundryCreate ? agentFoundry!.outputs.chatDeployment : (!empty(byoFoundryChatDeployment) ? byoFoundryChatDeployment : ((aiFoundryEnabled && empty(existingFoundryAccountName)) ? aiFoundry!.outputs.defaultChatDeploymentName : ''))
    judgeDailyCap: copilotEvalJudgeDailyCap
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// SCC sensitivity-label + DLP CRUD sidecar (PowerShell). Performs New-/Set-/
// Remove-Label and *-LabelPolicy AND Get/New/Set/Remove-DlpCompliancePolicy
// via Security & Compliance PowerShell — the only API that can create/edit/
// delete labels, label policies, and DLP policies (Graph has no write surface).
// Opt-in: requires the SCC app + auth cert provisioned in post-deploy bootstrap.
// Deploys when EITHER label CRUD (loomMipAdminEnabled) OR DLP CRUD
// (loomDlpAdminEnabled) is requested. When both are false the Console renders
// the honest CRUD gates.
module sccLabels 'scc-labels-function.bicep' = if (loomMipAdminEnabled || loomDlpAdminEnabled) {
  name: 'scc-labels-function'
  params: {
    location: location
    sccAppId: sccAppId
    sccCertThumbprint: sccCertThumbprint
    sccOrganization: sccOrganization
    sccConnectionUri: sccConnectionUri
    appInsightsConnectionString: monitoring.outputs.appInsightsConnectionString
    complianceTags: complianceTags
  }
}

// =====================================================================
// User access patterns (Bastion is always-on via network.bicep).
// Each module is flag-gated so operators can pick the right path
// without rewriting Bicep. See docs/fiab/access-patterns.md.
// =====================================================================
module vpnGateway 'vpn-gateway.bicep' = if (vpnGatewayEnabled) {
  name: 'vpn-gateway'
  params: {
    location: location
    gatewaySubnetId: network.outputs.gatewaySubnetId
    complianceTags: complianceTags
    // Selects the sovereign Azure VPN Client audience app ID (Gov ≠ Commercial).
    boundary: boundary
    // D4c — a VNet holds exactly ONE Vpn-type gateway; when the estate already
    // has one (discovered by the workflow preflight) it is ADOPTED by name
    // instead of colliding with MultipleGatewaysOfTypeVpnUseSameVnet.
    existingGatewayName: existingVpnGatewayName
    aadAudience: string(byoExisting.?vpnAadAudience ?? '')
  }
}

// The gateway needs a TLS certificate: backendOverrides.appGatewayCertificateSecretId is the
// Key Vault secret id of one for the public name. Without it no gateway is deployed, and the
// Console is reached through Front Door or, on IL5 (no Front Door there), the VPN gateway.
var appGatewayCertificateSecretId = string(loomBackends.?appGatewayCertificateSecretId ?? '')
module appGateway 'app-gateway.bicep' = if (appGatewayEnabled && !empty(appGatewayCertificateSecretId) && containerPlatform == 'containerApps' && deployAppsEnabled) {
  name: 'app-gateway'
  dependsOn: [
    keyvault
  ]
  params: {
    tlsCertificateSecretId: appGatewayCertificateSecretId
    certificateIdentityId: identity.outputs.uamiSecretReaderId
    location: location
    appGatewaySubnetId: network.outputs.appGatewaySubnetId
    consoleFqdn: 'loom-console.${containerPlatformModule.outputs.caeDefaultDomain}'
    consoleBackendIp: containerPlatformModule.outputs.caeStaticIp
    consoleRequestTimeoutSeconds: appGatewayRequestTimeoutSeconds
    workspaceId: monitoring.outputs.lawId
    complianceTags: complianceTags
  }
}

module frontDoor 'front-door.bicep' = if (frontDoorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled) {
  name: 'front-door'
  params: {
    location: location
    caeId: containerPlatformModule.outputs.caeId
    caeDefaultDomain: containerPlatformModule.outputs.caeDefaultDomain
    consoleFqdn: 'loom-console.${containerPlatformModule.outputs.caeDefaultDomain}'
    vanityDomain: loomVanityDomain
    vanityCustomDomainName: loomVanityCustomDomainName
    // Auto-approve the FD -> ACA env Private Link connection so a clean deploy is
    // end-to-end functional (no manual portal "Approve"; otherwise FD 504s until
    // approved). The Console UAMI holds Network Contributor on this admin-plane RG
    // (network.bicep F15), which can approve the PE connection on the CAE.
    // SOVEREIGN GATE: GCC-High / IL5 subscriptions commonly enforce an Azure Policy
    // that DENIES shared-key storage accounts (allowSharedKeyAccess=false). ARM's
    // AzureCLI deploymentScript auto-provisions an ephemeral staging SA with
    // shared-key access, which that policy blocks — the script (and thus the whole
    // front-door module) then fails ("KeyBasedAuthenticationNotPermitted"). Front
    // Door itself does NOT depend on this script, so on Gov we pass an empty
    // scriptIdentityId to skip it; the operator approves the one PE connection
    // manually (ACA env -> Networking -> Private endpoint connections -> Approve).
    scriptIdentityId: (boundary == 'GCC-High' || boundary == 'IL5') ? '' : identity.outputs.uamiConsoleId
    complianceTags: complianceTags
  }
}

@description('Optional vanity hostname for the console (e.g. csa-loom.contoso.ai). Empty = generated Front Door host only. The deploy emits the CNAME + _dnsauth TXT to add at your DNS provider.')
param loomVanityDomain string = ''

@description('OPTIONAL. Existing Front Door customDomains RESOURCE name for loomVanityDomain. Empty => derived. See front-door.bicep (#3287): a derived name that does not match the live resource makes every apply fail Conflict instead of reconciling.')
param loomVanityCustomDomainName string = ''

// =====================================================================
// Outputs
// =====================================================================

// =====================================================================
// Scale-by-SKU console (/admin/scaling) — the Console UAMI scales compute
// SKUs that all live in THIS admin RG: ADX/Kusto cluster, Synapse dedicated
// SQL pool (DWU), APIM, Container Apps, Fabric/foundry compute, AI Search.
// Those are ARM control-plane PATCH calls, so the UAMI needs write here.
// Without this grant the UAMI has only narrow per-resource + Reader roles in
// this RG and EVERY scale operation returns 403. Delegated to a sub-module so
// the principalId (a module output) is start-time-known inside it (BCP177).
// =====================================================================
module scalingRbac 'console-operator-role.bicep' = {
  name: 'console-operator-role'
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    purpose: 'manage and scale the resources of the admin plane'
    skipRoleGrants: skipRoleGrants
  }
}

// MCP browse-catalog + deploy wizard — Console UAMI gets "Managed Identity
// Operator" so it can assign uami-loom-mcp to catalog-deployed MCP Container
// Apps (Contributor alone can't attach a user-assigned identity).
module mcpCatalogRbac 'mcp-catalog-rbac.bicep' = {
  name: 'console-mcp-catalog-rbac'
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
    identityNames: [
      'uami-loom-apps-${location}'
      'uami-loom-secret-reader-${location}'
    ]
  }
}

// =====================================================================
// =====================================================================
// Govern → Admin view (F2) — "View more" embedded report backends.
//
//   - Power BI Embedded (A1, Gen2): Commercial / GCC. The Console UAMI is set
//     as a capacity administrator so it can mint embed tokens.
//   - Azure Managed Grafana: GCC-High / IL5. The Console UAMI is granted
//     "Grafana Viewer" so the BFF can embed the dashboard.
//
// Both gate off new bool params (default false) → no change to existing
// deployments. Per .claude/rules/no-fabric-dependency.md these are OPT-IN
// alternatives; the Govern surface works (with an honest gate) without either.
// =====================================================================
resource pbiEmbeddedCapacity 'Microsoft.PowerBIDedicated/capacities@2021-01-01' = if (pbiEmbeddedEnabled) {
  name: take('pbicsaloom${uniqueString(resourceGroup().id)}', 24)
  location: location
  tags: complianceTags
  sku: {
    name: 'A1'
    tier: 'PBIE_Azure'
  }
  properties: {
    administration: {
      members: [
        identity.outputs.uamiConsolePrincipalId
      ]
    }
    mode: 'Gen2'
  }
}

// =====================================================================
// F5 Manage Access — constrained Role Based Access Control Administrator on
// the DLZ RG so the Console can mirror workspace membership to real Azure RBAC
// role assignments (Contributor + Reader only, enforced via ABAC condition).
// Scoped to the DLZ RG (where the workspace backing resources live), so the
// module is invoked at that RG scope.
// =====================================================================
module workspaceRbac 'workspace-rbac.bicep' = if (!empty(loomDlzRg) && !skipRoleGrants) {
  name: 'console-workspace-rbac'
  scope: resourceGroup(loomDlzRg)
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// =====================================================================
// Direct-Lake-shim — Azure-native parity for Fabric Direct Lake. Deploys the
// Service Bus queue + Event Grid system topic on the DLZ ADLS account and
// grants the shim UAMI (+ optional AAS MI) Storage Blob Data Reader, so the
// shim can keep a warm AAS / Power BI Premium XMLA cache fresh from Delta
// `_delta_log` change events. Opt-in (loomDirectLakeShimEnabled) + requires the
// DLZ storage account; otherwise skipped (the semantic-model editor stays fully
// functional, showing the honest setup MessageBar in the Direct Lake tab).
// =====================================================================
// `loomStorageGrantable`: aas.bicep takes an `existing` reference to the storage
// ACCOUNT itself (aas.bicep:52) inside `loomDlzRg`. MEASURED on run 31435481880:
// ResourceNotFound, "The Resource 'Microsoft.Storage/storageAccounts/
// saloomdefaulttr4nm4dcgsq' under resource group 'rg-csa-loom-admin-centralus'
// was not found" — the lake lives in the DLZ subscription, not the admin RG.
module aasShim 'aas.bicep' = if (loomDirectLakeShimEnabled && !empty(loomDlzRg) && loomStorageGrantable) {
  name: 'aas-direct-lake-shim'
  scope: resourceGroup(loomStorageRg)
  params: {
    location: location
    storageAccountName: loomStorageAccount
    serviceBusNamespaceName: dlShimSbNamespaceName
    serviceBusQueueName: loomDirectLakeShimQueue
    shimMiPrincipalId: identity.outputs.uamiDirectLakePrincipalId
    aasMiPrincipalId: loomAasMiPrincipalId
    skipRoleGrants: skipRoleGrants
    complianceTags: complianceTags
  }
}

// Item-level Share — constrained RBAC-Admin on the SQL server's RG so the
// per-database Share dialog can assign Reader/Contributor/SQL DB Contributor
// at the Microsoft.Sql/servers/databases scope (ABAC-limited to those roles).
//
// COLLISION GUARD: this grant and workspaceRbac (above) both assign the SAME
// role — Role Based Access Control Administrator — to the SAME principal (the
// Console UAMI). Azure dedupes role assignments by (principal, role, scope),
// NOT by name, so two RBAC-Admin assignments to the UAMI at the same RG fail the
// second one with `RoleAssignmentExists` (the centralus round-2 symptom, since
// loomSqlServerRg defaults to empty → this resolves to loomDlzRg, the very RG
// workspaceRbac targets). To stay idempotent on a fresh deploy we deploy THIS
// grant only when its RG is DISTINCT from the workspaceRbac RG; when they
// coincide, workspaceRbac's ABAC condition already includes SQL DB Contributor,
// so the single grant serves both the Manage Access and per-DB Share features.
var sqlShareRg = !empty(loomSqlServerRg) ? loomSqlServerRg : loomDlzRg
var workspaceRbacDeployed = !empty(loomDlzRg) && !skipRoleGrants
var sqlShareRgDistinct = !workspaceRbacDeployed || (toLower(sqlShareRg) != toLower(loomDlzRg))
module sqlDatabaseShareRbac 'sql-database-share-rbac.bicep' = if (!skipRoleGrants && !empty(sqlShareRg) && sqlShareRgDistinct) {
  name: 'console-sql-database-share-rbac'
  scope: resourceGroup(sqlShareRg)
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// audit-T64 — Plan (preview) backing SQL database (Azure-native parity of
// Fabric Plan's auto-provisioned Fabric SQL database). Opt-in: only when
// loomPlanBackingSqlServer names an EXISTING Azure SQL logical server. Creates
// the serverless `loom-plan` database (dbo.loom_plan_cells is created
// idempotently by the writeback BFF). Deploys into the SQL server's RG.
// No Microsoft Fabric dependency — planning cells always persist to Cosmos
// first; this DB is the governed, queryable writeback target.
module planBackingSql '../shared/plan-backing-sql.bicep' = if (!empty(loomPlanBackingSqlServer)) {
  name: 'console-plan-backing-sql'
  scope: resourceGroup(!empty(loomSqlServerRg) ? loomSqlServerRg : loomDlzRg)
  params: {
    sqlServerName: split(loomPlanBackingSqlServer, '.')[0]
    databaseName: !empty(loomPlanBackingSqlDatabase) ? loomPlanBackingSqlDatabase : 'loom-plan'
    location: location
  }
}

// =====================================================================
// Compute & Storage scale tab — SQL DB Contributor on the SQL server RG so
// the Console UAMI can PATCH database compute SKUs (DTU / vCore / serverless).
// Delegated to its own module (principalId is a runtime output — BCP177).
// Opt-in: set loomAzureSqlServerRg to the RG holding your SQL logical servers.
// =====================================================================
module sqlRbac 'sql-rbac.bicep' = if (!empty(loomAzureSqlServerRg) && !skipRoleGrants) {
  name: 'console-sql-scale-rbac'
  scope: resourceGroup(loomAzureSqlServerRg)
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// Eventstream IoT Hub source — Reader + Event Hubs Data Receiver on the bound
// IoT Hub so the Console UAMI can resolve + receive from its built-in endpoint.
// Opt-in: only when loomIotHubResourceId names a hub (scoped to that hub's RG).
module iotHubRbac 'iothub-rbac.bicep' = if (!empty(loomIotHubResourceId) && !skipRoleGrants) {
  name: 'console-iothub-rbac'
  scope: resourceGroup(split(loomIotHubResourceId, '/')[4])
  params: {
    iotHubName: last(split(loomIotHubResourceId, '/'))
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

// Identity Picker Graph AppRole documentation/wiring. AppRoles are granted
// out-of-band by grant-identity-graph-approles.sh (ARM can't grant Graph
// AppRoles); this module surfaces the required grants + sovereign Graph
// endpoint as deterministic outputs for the post-deploy bootstrap.
module identityGraphRbac 'identity-graph-rbac.bicep' = if (loomIdentityPickerEnabled || loomSharepointShortcutsEnabled || loomDomainGroupProvisioningEnabled) {
  name: 'console-identity-graph-rbac'
  params: {
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    boundary: boundary
    skipRoleGrants: skipRoleGrants
    workspaceM365LinkEnabled: loomWorkspaceM365LinkEnabled
    domainGroupProvisioningEnabled: loomDomainGroupProvisioningEnabled
    sharepointShortcutsEnabled: loomSharepointShortcutsEnabled
    identityPickerEnabled: loomIdentityPickerEnabled
  }
}

resource grafana 'Microsoft.Dashboard/grafana@2023-09-01' = if (managedGrafanaEnabled) {
  name: take('grafana-csa-loom-${location}', 23)
  location: location
  tags: complianceTags
  sku: {
    name: 'Standard'
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    apiKey: 'Enabled'
    deterministicOutboundIP: 'Disabled'
    publicNetworkAccess: 'Enabled'
    zoneRedundancy: 'Disabled'
  }
}

// Grafana Viewer (60921a7e-fef1-4a43-9b16-a26c52ad4769) for the Console UAMI —
// granted via a module (a role-assignment name must be calculable at deploy
// start, which a module output is not, but a module param is). NOTE: the role
// GUID lives in grafana-rbac.bicep; the previously-cited 60750a24-… is NOT a
// valid built-in role and caused RoleDefinitionDoesNotExist — corrected there.
module grafanaViewer 'grafana-rbac.bicep' = if (managedGrafanaEnabled) {
  name: 'console-grafana-viewer'
  params: {
    grafanaName: grafana.name
    consolePrincipalId: identity.outputs.uamiConsolePrincipalId
    skipRoleGrants: skipRoleGrants
  }
}

output pbiEmbeddedCapacityName string = pbiEmbeddedEnabled ? pbiEmbeddedCapacity.name : ''
output grafanaEndpoint string = managedGrafanaEnabled ? grafana.properties.endpoint : ''

output hubVnetId string = network.outputs.hubVnetId
output consoleUrl string = containerPlatform == 'containerApps'
  ? 'https://loom-console.${containerPlatformModule.outputs.caeDefaultDomain}'
  : 'https://loom-console.${location}.csa-loom.internal'

output mcpServerUrl string = containerPlatform == 'containerApps'
  ? 'https://loom-mcp.${containerPlatformModule.outputs.caeDefaultDomain}'
  : 'https://loom-mcp.${location}.csa-loom.internal'

output mcpBridgeUrl string = containerPlatform == 'containerApps'
  ? 'https://loom-mcp-bridge.${containerPlatformModule.outputs.caeDefaultDomain}'
  : 'https://loom-mcp-bridge.${location}.csa-loom.internal'

// Built-in MCP tool server (azure-functions/mcp-server) — empty until the
// Function code is published (deployAppsEnabled). The Console reads the same
// value as LOOM_BUILTIN_MCP_URL for one-click registration.
output builtinMcpUrl string = builtinMcpUrl
output builtinMcpApiKeySecretName string = loomBuiltinMcpActive ? loomBuiltinMcpApiKeySecretName : ''

// Purview endpoint uses the catalog the module own purviewEndpoint output (which
// is built from the SELF-HEALED purview region — catalog.bicep falls back to a
// Purview-supported region when the hub `location`, e.g. centralus, is not in the
// Purview availability set). Recomputing with `${location}` here would emit the
// wrong host for an unsupported hub region. Falls back to the location-derived
// host only when purviewEndpoint is empty (purview disabled).
output catalogEndpoint string = catalogPrimary == 'purview'
  ? (!empty(catalog.outputs.purviewEndpoint)
      ? catalog.outputs.purviewEndpoint
      : 'https://purview-csa-loom-${location}.purview.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}')
  : (catalogPrimary == 'unity-catalog-managed'
      ? 'https://adb-csa-loom-${location}.azuredatabricks.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'net'}'
      : 'https://atlas-csa-loom.${location}.aks.csa-loom.internal')

output keyVaultUri string = keyvault.outputs.keyVaultUri

// The hub Key Vault RESOURCE ID. Emitted (alongside acrLoginServer + caeId) so a
// later dlz-attach pass can deploy a hub-side workload that must WRITE a secret
// an operator is documented to read — the s3-gateway wire-credential pair is the
// worked example (#2682). The uri alone is not enough: modules take a vault
// resource id to scope a nested `Microsoft.KeyVault/vaults/secrets` resource.
output keyVaultId string = keyvault.outputs.keyVaultId
output appInsightsConnectionString string = monitoring.outputs.appInsightsConnectionString
output acrLoginServer string = registry.outputs.acrLoginServer

@description('Container Apps managed-environment resource id (empty on an AKS boundary). Surfaced into topologyManifest.hub.caeId so a future dlz-attach pass can deploy a hub-resident data-plane app into the SAME environment instead of guessing the name. NOTE: nothing consumes it yet — no dlz-attach parameter producer passes a hubCoordinates object, so threading it through that chain is a prerequisite for any such workload (see the comment on this field in the root main.bicep topologyManifest output).')
output caeId string = containerPlatformModule.outputs.caeId

@description('Resource id of the privatelink.postgres.<sovereign-suffix> private DNS zone the DuckLake catalog store created (empty when the Postgres quota gate skipped it). ZONE-COLLISION CONTRACT: any other module standing up a Postgres Flexible Server behind a private endpoint on the hub VNet — notably LU-1\'s data-plane/loom-unity-postgres.bicep — must pass THIS id as its `privateDnsZoneId` instead of creating a second same-named zone, which Azure rejects when both link the same VNet.')
output ducklakePrivateDnsZoneId string = ducklakeCatalogActive ? ducklakeCatalog!.outputs.privateDnsZoneId : ''
@description('Every identity a Loom app runs as, comma separated. The security guard watches these.')
output loomPrincipalIds string = join(filter([
  identity.outputs.allPrincipalIds
  scriptRunnerActive ? scriptRunnerUami!.properties.principalId : ''
  wranglerActive ? wranglerUami!.properties.principalId : ''
  loomMigrateActive ? loomMigrateUami!.properties.principalId : ''
  prptRendererActive ? prptRendererUami!.properties.principalId : ''
  loomUnityActive ? loomUnityUami!.properties.principalId : ''
  risingwaveActive ? risingwaveUami!.properties.principalId : ''
  redisOssActive ? redisOssUami!.properties.principalId : ''
  directLakeSvcActive ? directLakeUami!.properties.principalId : ''
], id => !empty(id)), ',')
output uamiConsoleId string = identity.outputs.uamiConsoleId
output uamiConsolePrincipalId string = identity.outputs.uamiConsolePrincipalId
output uamiConsoleName string = identity.outputs.uamiConsoleName
output uamiConsoleClientId string = identity.outputs.uamiConsoleClientId
output uamiOrchestratorId string = identity.outputs.uamiOrchestratorId
// Empty where the setup service is not deployed, so that its grant is not made either.
output setupOrchestratorPrincipalId string = setupOrchestratorActive ? identity.outputs.uamiOrchestratorPrincipalId : ''
output uamiSparkPrincipalId string = identity.outputs.uamiSparkPrincipalId
output uamiCopilotId string = identity.outputs.uamiCopilotId
output uamiMcpId string = identity.outputs.uamiMcpId
output uamiActivatorId string = identity.outputs.uamiActivatorId
output uamiActivatorPrincipalId string = identity.outputs.uamiActivatorPrincipalId

// ADX cluster system-assigned MI principal ID — threaded to the DLZ
// landing-zone module so eventhubs.bicep can grant it Azure Event Hubs Data
// Receiver (required for KQL-database Event Hub data connections). Empty when
// ADX is disabled or a BYO existing cluster is used (then bootstrap the grant
// manually — see docs/fiab/v3-tenant-bootstrap.md).
output adxClusterPrincipalId string = (adxEnabled && empty(existingAdxClusterName)) ? adxCluster!.outputs.clusterPrincipalId : ''
output uamiMirroringId string = identity.outputs.uamiMirroringId
output uamiDirectLakeId string = identity.outputs.uamiDirectLakeId

// AOAI (AIServices) account name the notebook AI-functions library calls for
// inference. Only emitted when THIS deployment created the account (Foundry hub
// path) so the orchestrator can grant the Spark identities the OpenAI User role
// in this RG; empty for the existing/external-account path (operator grants it).
// Gap B — feed the AOAI account name to aoai-spark-rbac.bicep so the DLZ Spark
// identities (Synapse MSI + Databricks Access Connector) get Cognitive Services
// OpenAI User on the REAL account. Precedence: dedicated agentFoundry account
// (the day-one default) > shared Foundry hub > reused existing account IN THE
// ADMIN RG. A cross-sub / external BYO account is left empty here (the RBAC
// the module `existing` ref is scoped to the admin RG, so it can't grant on an
// out-of-RG account — the operator grants that one manually, matching the
// the module documented note). Empty when AOAI is fully disabled → module no-ops.
output aiServicesAccountName string = agentFoundryCreate
  ? agentFoundry!.outputs.accountNameOut
  : ((aiFoundryEnabled && empty(existingFoundryAccountName))
      ? aiFoundry!.outputs.aiServicesAccountName
      : ((!empty(existingFoundryAccountName) && (empty(existingFoundryRg) || existingFoundryRg == resourceGroup().name)) ? existingFoundryAccountName : ''))

// Pass-through for DLZs
output privateDnsZoneIds object = network.outputs.privateDnsZoneIds
output lawId string = monitoring.outputs.lawId
output appInsightsId string = monitoring.outputs.appInsightsId

// Access-pattern outputs (only meaningful when their flag is on)
output vpnGatewayPublicIp string = vpnGatewayEnabled ? vpnGateway.outputs.vpnPublicIp : ''
output appGatewayPublicFqdn string = (appGatewayEnabled && !empty(appGatewayCertificateSecretId) && containerPlatform == 'containerApps' && deployAppsEnabled) ? appGateway.outputs.publicFqdn : ''
output frontDoorPublicUrl string = (frontDoorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled) ? frontDoor.outputs.frontDoorPublicUrl : ''
var fdOn = frontDoorEnabled && containerPlatform == 'containerApps' && deployAppsEnabled
@description('Vanity console URL (empty if no vanity domain set).')
output vanityPublicUrl string = fdOn ? frontDoor.outputs.vanityPublicUrl : ''
@description('DNS the admin must add at their provider to activate the vanity domain: CNAME <vanityDomain> → vanityCnameTarget, and TXT vanityDnsTxtName → vanityValidationToken.')
output vanityCnameTarget string = fdOn ? frontDoor.outputs.vanityCnameTarget : ''
output vanityDnsTxtName string = fdOn ? frontDoor.outputs.vanityDnsTxtName : ''
output vanityValidationToken string = fdOn ? frontDoor.outputs.vanityValidationToken : ''

// label-propagation timer Function (F15). principalId is granted Cosmos DB
// Built-in Data Contributor in post-deploy bootstrap (grant-navigator-rbac.sh).
output labelPropagationFunctionName string = labelPropagationEnabled ? labelPropagation.outputs.siteName : ''
output labelPropagationPrincipalId string = labelPropagationEnabled ? labelPropagation.outputs.principalId : ''

// report-subscriptions delivery runtime. B-FN C3 (2026-08-06): this is now a
// scheduled Container App Job, so the value is a JOB NAME, not a site name, and
// there is no separate principal to export — the job runs as the CONSOLE UAMI,
// which already holds Cosmos Built-in Data Contributor + Storage Blob Data
// Contributor + Logic App Contributor (the last granted by
// reportSubscriptionLogicApp above). The former `reportSubscriptionsPrincipalId`
// output is REMOVED rather than aliased to the console principal: its only
// consumer was main.bicep's monitoring-reader-rbac `digestPrincipalId`, and that
// module salts its guid() differently from the console grant, so passing the
// same principal twice would attempt two role assignments for the same
// principal+role+scope and fail the deployment with RoleAssignmentExists.
output reportSubscriptionsJobName string = reportSubscriptionsActive ? reportSubscriptions.outputs.jobName : ''
output reportSubscriptionLogicAppName string = reportSubscriptionsEnabled ? reportSubscriptionLogicApp.outputs.workflowName : ''
// S1 secret-expiry monitor — an in-VNet scheduled Container App Job (B-FN,
// 2026-07-27; it was a Y1 Function). ARM roles (hub KV Secrets User, RG
// Monitoring Contributor) are granted inside the module to the CONSOLE UAMI,
// which is also the principal that needs the ONE-TIME Graph
// Application.Read.All admin consent (docs/fiab/runbooks/secret-rotation.md) —
// the same grant scripts/csa-loom/grant-identity-graph-approles.sh performs.
output secretExpiryJobName string = secretExpiryActive ? secretExpiry.outputs.jobName : ''
output secretExpiryJobId string = secretExpiryActive ? secretExpiry.outputs.jobId : ''

// MAF orchestration tier (GCC-High / IL5). Internal endpoint the Console reads
// as LOOM_MAF_ENDPOINT; empty when the tier isn't active.
output copilotMafEndpoint string = copilotMafActive ? copilotMaf!.outputs.mafInternalEndpoint : ''
output copilotMafPrincipalId string = (copilotMafEnabled && (boundary == 'GCC-High' || boundary == 'IL5')) ? identity.outputs.uamiMafPrincipalId : ''

// N7a streaming-SQL tier identity. In single-sub the lake grant is made here by
// `risingwaveLakeRbac`; in tenant / dlz-attach topologies NO local DLZ exists at
// admin-plane deploy time (loomStorageAccount is deliberately empty there), so
// the Storage Blob Data Contributor grant for the streaming SINK has to be made
// when a landing zone attaches. Exposing the principal id is what makes that
// possible without guessing the UAMI name — the DLZ attach path and
// scripts/csa-loom/patch-navigator-env.sh consume it the same way they consume
// uamiConsolePrincipalId. Empty when the tier is disabled/inactive.
output risingwavePrincipalId string = risingwaveActive ? risingwaveUami!.properties.principalId : ''

// #3336/#3337 — the S3 gateway's DEDICATED storage identity, so the
// cross-subscription lake grant pass in platform/fiab/bicep/main.bicep can grant
// it Storage Blob Data Reader at the lake's own RG/subscription. Exposed for the
// same reason as `risingwavePrincipalId` directly above: a grant that must be
// made in another scope needs the principal id, and guessing the UAMI name is how
// a deployment ends up asserting a resource that is not there.
//
// This identity is MINTED BY THIS DEPLOYMENT (s3-gateway-aca.bicep creates
// `uami-loom-s3gw-<location>` unconditionally inside the module), which is what
// makes it safe for the cross-sub pass to grant: a freshly created principal
// cannot already hold an equivalent assignment, so ARM's
// (scope, principal, roleDefinition) uniqueness cannot be violated. See the
// header of data-plane/dlz-lake-grant-pass.bicep for why that property is a
// hard requirement for anything that pass grants.
//
// Empty when the gateway did not deploy on this run — the pass then makes no
// grant, which is a skip and not a failure.
output s3GatewayStorageUamiPrincipalId string = s3GatewayActive ? s3Gateway!.outputs.storageUamiPrincipalId : ''

// The ONE shared default action group (rev-2 alert standard; same id the apps
// consume as LOOM_ALERT_ACTION_GROUP_ID). Exposed so subscription-scoped
// alerting consumers at the top-level orchestrator — COST0's program-budget
// notifications — route through the SAME group. Empty when skipDefaultAlerts.
output alertActionGroupId string = defaultAlerts.outputs.actionGroupId
