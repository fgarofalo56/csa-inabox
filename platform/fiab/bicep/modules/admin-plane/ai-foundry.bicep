// CSA Loom — Azure AI Foundry Hub + Project
// Hub is shared (one per Admin Plane); Projects scope per workspace.
// AOAI + AI Services connections registered as Hub connections.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Suffix for the resource name. Set it when a soft-deleted resource still holds the default name.')
param nameSalt string = ''

@description('Boundary — controls Foundry vs Azure ML classic dispatch')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

@description('Whether Foundry Portal is available in this boundary (false uses Azure ML classic)')
param foundryPortalEnabled bool

@description('Storage account name for Hub (workspace-specific datastore)')
param hubStorageAccountId string

@description('Key Vault ID for Hub secret store')
param hubKeyVaultId string

@description('Container Registry ID')
param hubContainerRegistryId string

@description('Application Insights ID for Hub telemetry')
param hubAppInsightsId string

@description('Log Analytics workspace ID for diagnostic settings')
param workspaceId string

@description('Private endpoint subnet ID')
param privateEndpointSubnetId string

@description('Private DNS zone ID for AML')
param privateDnsZoneAmlId string

@description('Private DNS zone ID for AML API')
param privateDnsZoneAmlApiId string

@description('Private DNS zone ID for notebooks')
param privateDnsZoneNotebooksId string

@description('Admin Entra group object ID')
param adminEntraGroupId string

@description('Console UAMI principal ID — granted Cognitive Services Contributor on the model-hosting account so the BFF can deploy models / read quota / read keys. Empty skips the role assignment.')
param consolePrincipalId string = ''

@description('''AI Search service SYSTEM-assigned MSI principal (object) ID. When
set, it is granted Cognitive Services OpenAI User on the AOAI (AIServices)
account so an AI Search integrated-vectorization vectorizer / AzureOpenAIEmbedding
skill can call the embedding deployment as the search service identity (AIF-2).
Empty skips the grant. Pass aiSearch.outputs.searchPrincipalId from the caller.''')
param searchServicePrincipalId string = ''

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('Compliance tags')
param complianceTags object

// --- Default chat model deployment (day-one Copilot model) -------------------
// The AIServices account below hosts AOAI model deployments. On a fresh deploy
// NO model exists unless one is created here, so the self-audit "Azure OpenAI /
// Foundry" + "Copilot/agents model reachable" checks warn ("No AOAI model
// deployment resolved") even though the account is live. Deploy a small,
// broadly-available chat model by default so the shared-hub AOAI endpoint
// (LOOM_AOAI_ENDPOINT, wired from this account's aoaiInferenceEndpoint when the
// dedicated Agent Service account is not the resolved source) has a working
// model day-one. gpt-4o-mini / GlobalStandard is the cheapest gpt-4o-class slot
// and is available in Commercial + Azure Government regions used by Loom.
@description('Deploy a default chat model on the AIServices account so the shared-hub AOAI endpoint has a model day-one (clears the self-audit "No AOAI model" warning). Set false to skip (e.g. a region without GlobalStandard quota for this model).')
param deployDefaultChatModel bool = true

@description('Default chat deployment name (becomes LOOM_AOAI_DEPLOYMENT when this account is the resolved AOAI source).')
param defaultChatDeploymentName string = 'gpt-4o-mini'

@description('Default chat model name.')
param defaultChatModelName string = 'gpt-4o-mini'

@description('Default chat model version. 2024-07-18 is the GA gpt-4o-mini version (Commercial + Azure Government).')
param defaultChatModelVersion string = '2024-07-18'

@description('Default chat deployment SKU. GlobalStandard so the deploy succeeds in regions (e.g. centralus) that only offer GlobalStandard for gpt-4o-class models.')
param defaultChatModelSkuName string = 'GlobalStandard'

@description('Default chat deployment capacity (thousands of TPM).')
@minValue(1)
param defaultChatModelCapacity int = 10

// Sovereign Gov boundaries (GCC-High / IL5) run on the Azure Government cloud,
// which does NOT offer GlobalStandard deployments, and usgovvirginia has neither
// gpt-4o-mini nor a NON-deprecating gpt-4o slot for new deployments (Microsoft
// Learn: "Azure OpenAI and features in Azure Government" — Standard model
// availability). gpt-4.1 version 2025-04-14 IS Standard-available in
// usgovvirginia + usgovarizona and is current, so the shared-hub default chat
// model flips to it on the regional 'Standard' SKU there. GCC runs on Azure
// Public cloud (GlobalStandard + gpt-4o-mini both available) and Commercial are
// left on the param defaults — byte-identical. Override via params to pin a
// different slot per boundary.
var isSovereignGov = boundary == 'GCC-High' || boundary == 'IL5'
var effectiveChatDeploymentName = isSovereignGov ? 'gpt-4.1' : defaultChatDeploymentName
var effectiveChatModelName = isSovereignGov ? 'gpt-4.1' : defaultChatModelName
var effectiveChatModelVersion = isSovereignGov ? '2025-04-14' : defaultChatModelVersion
var effectiveChatModelSkuName = isSovereignGov ? 'Standard' : defaultChatModelSkuName

// =====================================================================
// Foundry Hub (Azure ML Workspace kind=Hub for Foundry; kind=Default
// for classic in boundaries without Foundry support)
// =====================================================================

var workspaceKind = foundryPortalEnabled ? 'Hub' : 'Default'

// Workspace names stop at 33 characters, so the salted form drops 'csa-'.
var hubWorkspaceName = empty(nameSalt) ? 'aifoundry-csa-loom-${location}' : 'aifoundry-loom-${location}-${nameSalt}'
var projectWorkspaceName = empty(nameSalt) ? 'aiproj-csa-loom-${location}' : 'aiproj-loom-${location}-${nameSalt}'

resource foundryHub 'Microsoft.MachineLearningServices/workspaces@2024-10-01' = {
  name: hubWorkspaceName
  location: location
  tags: complianceTags
  kind: workspaceKind
  sku: { name: 'Basic', tier: 'Basic' }
  identity: { type: 'SystemAssigned' }
  properties: {
    friendlyName: 'CSA Loom AI Foundry Hub'
    description: 'Shared AI Foundry Hub for Loom Console agent runtime + Data Agents grounding'
    storageAccount: hubStorageAccountId
    keyVault: hubKeyVaultId
    containerRegistry: hubContainerRegistryId
    applicationInsights: hubAppInsightsId
    publicNetworkAccess: 'Disabled'
    managedNetwork: {
      isolationMode: 'AllowOnlyApprovedOutbound'
      outboundRules: {}
    }
    hbiWorkspace: boundary == 'IL5' || boundary == 'GCC-High'
    v1LegacyMode: false
  }
}

// AML PROJECT workspace (kind=Project, hub-attached). Foundry HUB workspaces
// reject serverless/batch job submission ("Batch jobs should not be submitted
// from workspacehub directly" — live receipt 2026-07-17), so the notebook AML
// path (submitCiJob + the owner-400 serverless fallback in
// aml-client.submitServerlessJob) targets THIS project via LOOM_AML_WORKSPACE
// instead of the hub. Projects share the hub's compute instances and
// auto-provision their own workspaceblobstore datastores — which serverless
// job staging requires. Hub-only (a Project needs a Hub parent), so classic
// kind=Default boundaries skip it and LOOM_AML_WORKSPACE falls back to the hub.
// Live mapping: aiproj-csa-loom-centralus (shipped imperatively 2026-07-17).
resource amlProject 'Microsoft.MachineLearningServices/workspaces@2024-10-01' = if (foundryPortalEnabled) {
  name: projectWorkspaceName
  location: location
  tags: complianceTags
  kind: 'Project'
  identity: { type: 'SystemAssigned' }
  properties: {
    friendlyName: 'Loom AML project (serverless jobs)'
    description: 'Hub-attached AML project — notebook AML runs + serverless-job fallback land here (hubs reject batch submission).'
    hubResourceId: foundryHub.id
  }
}

// Azure ML Data Scientist role to admin group.
// Guarded on !empty(adminEntraGroupId): an empty admin-group principal would
// trigger ARM InvalidPrincipalId (day-one centralus deploy failure 2026-06-17).
resource hubOwnerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants && !empty(adminEntraGroupId)) {
  scope: foundryHub
  name: guid(foundryHub.id, adminEntraGroupId, 'f6c7c914-8db3-469d-8ca1-694a8f32e121')
  properties: {
    // AzureML Data Scientist
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      'f6c7c914-8db3-469d-8ca1-694a8f32e121')
    principalId: adminEntraGroupId
    principalType: 'Group'
  }
}

// Console UAMI → AzureML Data Scientist on the Foundry Hub workspace. This one
// data-plane grant serves several BFF surfaces:
//   - ml-model + ml-experiment editors → foundry-client.ts (listMlWorkspaces /
//     listModels / listModelVersions / getModel / registerModelVersion /
//     createOnlineEndpoint) AND mlflow-client.ts experiment tracking
//     (searchRuns / getMetricHistory). Without this grant they 403 on a clean deploy.
//   - notebook Library & Environment management → aml-environments-client.ts
//     (list + register AML Environment versions; read + environment-version PUT)
//   - ml-model editor stage-transition + register-from-run → MLflow registry
//     data plane (model-versions/transition-stage, model-versions/create).
//     Stages are an MLflow-layer concept (Learn "how-to-manage-models-mlflow");
//     no new Azure resource is required, only this role grant — without it the
//     MLflow REST calls 403.
// Role f6c7c914-8db3-469d-8ca1-694a8f32e121 = AzureML Data Scientist.
resource hubConsoleDataScientist 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: foundryHub
  name: guid(foundryHub.id, consolePrincipalId, 'f6c7c914-8db3-469d-8ca1-694a8f32e121')
  properties: {
    // AzureML Data Scientist
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      'f6c7c914-8db3-469d-8ca1-694a8f32e121')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// AzureML Compute Operator — lets the Console UAMI list / start / stop /
// restart Compute Instances on the Foundry hub workspace. Required by the CI
// lifecycle BFF routes:
//   GET  /api/foundry/computes
//   POST /api/foundry/computes/{id}/start
//   GET  /api/foundry/computes/{id}/status
// `AzureML Data Scientist` (granted to the admin group above) does NOT include
// Microsoft.MachineLearningServices/workspaces/computes/* — so without this
// grant the routes return 403 with an honest-gate MessageBar naming this role.
// Role: e503ece1-11d0-4e8e-8e2c-7a6c3bf38815
resource amlComputeOperatorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: foundryHub
  name: guid(foundryHub.id, consolePrincipalId, 'e503ece1-11d0-4e8e-8e2c-7a6c3bf38815')
  properties: {
    // AzureML Compute Operator
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      'e503ece1-11d0-4e8e-8e2c-7a6c3bf38815')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Private endpoint to the Hub
resource pe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-${foundryHub.name}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'aml-link'
        properties: {
          privateLinkServiceId: foundryHub.id
          groupIds: ['amlworkspace']
        }
      }
    ]
  }
}

resource peDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: pe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'aml', properties: { privateDnsZoneId: privateDnsZoneAmlId } }
      { name: 'amlapi', properties: { privateDnsZoneId: privateDnsZoneAmlApiId } }
      { name: 'notebooks', properties: { privateDnsZoneId: privateDnsZoneNotebooksId } }
    ]
  }
}

// Diagnostic settings → standardized Loom LAW
resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: foundryHub
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: [
      { categoryGroup: 'allLogs', enabled: true }
    ]
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

// =====================================================================
// Model-hosting account (Cognitive Services kind=AIServices).
// This is what hosts AOAI model deployments, regional quota, keys and the
// inference endpoint. The Foundry hub above does NOT host deployments —
// the Loom hub editor's Models / Quota / Keys / Networking / RBAC tabs all
// target THIS account (foundry-cs-client.ts resolves it by name).
// =====================================================================

resource aiServices 'Microsoft.CognitiveServices/accounts@2025-04-01-preview' = {
  name: 'aoai-csa-loom-${location}'
  location: location
  tags: complianceTags
  kind: 'AIServices'
  sku: { name: 'S0' }
  identity: { type: 'SystemAssigned' }
  properties: {
    customSubDomainName: 'aoai-csa-loom-${location}'
    // Enable Microsoft Foundry project management on this AIServices account so
    // the Foundry Agent Service (data-agent Publish + Foundry agent editor) has a
    // real project endpoint to target (foundry-agent-client.ts). REQUIRED before
    // the `foundryProject` child below can be created — without it the project
    // deploy fails: "Project can only be created under AIServices Kind account
    // with allowProjectManagement set to true." This property is only recognized
    // from api-version 2025-04-01-preview onward; the previous 2024-10-01 silently
    // dropped it (BCP037), so the account was created WITHOUT project management
    // and the child project failed (pass-6 centralus deploy 2026-06-17). Bumped to
    // 2025-04-01-preview (same family as the project child + ai/foundry-project.bicep).
    allowProjectManagement: true
    publicNetworkAccess: boundary == 'Commercial' ? 'Enabled' : 'Disabled'
    networkAcls: { defaultAction: boundary == 'Commercial' ? 'Allow' : 'Deny' }
    // Entra tokens only outside Commercial: account keys do not work, so a stolen key is useless.
    disableLocalAuth: boundary != 'Commercial'
  }
}

// Microsoft Foundry project (child of the AIServices account). Backs the
// Foundry Agent Service endpoint shaped
//   https://<account-subdomain>.services.ai.azure.com/api/projects/<project>
// which foundry-agent-client.ts targets. The project's internalId is the
// workspace GUID downstream Foundry / Copilot Studio connections paste in.
resource foundryProject 'Microsoft.CognitiveServices/accounts/projects@2025-04-01-preview' = {
  parent: aiServices
  name: 'loom'
  location: location
  tags: complianceTags
  identity: { type: 'SystemAssigned' }
  properties: {
    displayName: 'CSA Loom'
    description: 'CSA Loom default Foundry project — Data Agents runtime + agent grounding'
  }
}

// Default chat model deployment (day-one Copilot model). Created on the
// AIServices account so the shared-hub AOAI endpoint has a working model the
// moment the deploy finishes — this is what clears the self-audit
// "No AOAI model deployment resolved" warning when this account (not the
// dedicated Agent Service account) is the resolved LOOM_AOAI_ENDPOINT source.
// Serialized after the project (CognitiveServices rejects concurrent writes to
// one account; the project is created first so both don't race).
resource defaultChatDeployment 'Microsoft.CognitiveServices/accounts/deployments@2025-04-01-preview' = if (deployDefaultChatModel) {
  parent: aiServices
  name: effectiveChatDeploymentName
  dependsOn: [ foundryProject ]
  sku: {
    name: effectiveChatModelSkuName
    capacity: defaultChatModelCapacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: effectiveChatModelName
      version: effectiveChatModelVersion
    }
    versionUpgradeOption: 'OnceNewDefaultVersionAvailable'
    raiPolicyName: 'Microsoft.DefaultV2'
  }
}

// Grant the Console UAMI Cognitive Services Contributor so the BFF can
// deploy models, read quota, read keys, and toggle public access.
resource aiServicesUamiRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: aiServices
  name: guid(aiServices.id, consolePrincipalId, '25fbc0a9-bd7c-42a3-aa1a-3b75d497ee68')
  properties: {
    // Cognitive Services Contributor
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      '25fbc0a9-bd7c-42a3-aa1a-3b75d497ee68')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Grant the Console UAMI Cognitive Services OpenAI User so the BFF can run
// inference (chat/completions) against AOAI deployments — this is the role the
// AI Functions surface (sentiment/classify/translate/summarize/extract) needs
// to call the gpt-4o deployment. Granted explicitly (least-privilege) alongside
// Contributor, which the model-deploy/quota flows use.
// Also enables: Copilot chat, help-agent, the data-agent test chat, and the
// data-agent Config Copilot persona (agent-config-copilot — example-query +
// field-description generation grounded on a source's real schema). No new role
// or resource is required for the Config Copilot; it reuses this AOAI grant.
resource aiServicesOpenAIUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: aiServices
  name: guid(aiServices.id, consolePrincipalId, '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')
  properties: {
    // Cognitive Services OpenAI User — inference-only
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Grant the AI Search service's system-assigned MSI Cognitive Services OpenAI
// User on the AOAI account (AIF-2). This is what lets an AI Search integrated-
// vectorization vectorizer (or AzureOpenAIEmbedding skill) call the embedding
// deployment as the search identity — `authIdentity: null` on the vectorizer
// means "use the search service system MI", which returns 403 without this
// grant. Guarded on searchServicePrincipalId so it is skipped when AI Search is
// disabled / BYO. Role id 5e0bd9bd-7b93-4f28-af87-19fc36ad61bd.
resource searchOpenAIUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(searchServicePrincipalId) && !skipRoleGrants) {
  scope: aiServices
  name: guid(aiServices.id, empty(searchServicePrincipalId) ? 'searchServicePrincipalId' : searchServicePrincipalId, '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')
  properties: {
    // Cognitive Services OpenAI User — inference-only (embeddings)
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd')
    principalId: searchServicePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Grant the Console UAMI Cognitive Services OpenAI Contributor so the BFF can
// create / cancel fine-tuning jobs and start evaluation runs against the AOAI
// account. Fine-tuning (POST {endpoint}/openai/v1/fine_tuning/jobs) and Evals
// run-create require write access on the OpenAI data-plane that the User role
// (inference-only) does not grant. This role is listed in ROLE_NAMES in
// foundry-cs-client.ts and is the one the Fine-tuning + Evals "start run" tabs
// depend on. Least-privilege: granted in addition to (not instead of) the
// Contributor + OpenAI User grants above.
resource aiServicesOpenAIContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: aiServices
  name: guid(aiServices.id, consolePrincipalId, 'a001fd3d-188f-4b5d-821b-7da978bf7442')
  properties: {
    // Cognitive Services OpenAI Contributor — create deployments + fine-tuning + evals runs
    roleDefinitionId: subscriptionResourceId(
      'Microsoft.Authorization/roleDefinitions',
      'a001fd3d-188f-4b5d-821b-7da978bf7442')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

output hubId string = foundryHub.id
output hubName string = foundryHub.name
// The hub-attached AML Project workspace name — the LOOM_AML_WORKSPACE target
// (empty on classic kind=Default boundaries where no project is created).
output amlProjectName string = foundryPortalEnabled ? amlProject!.name : ''
output hubKind string = workspaceKind
output hubManagedIdentityPrincipalId string = foundryHub.identity.principalId
output aiServicesAccountName string = aiServices.name
output aiServicesEndpoint string = aiServices.properties.endpoint
// LOOM_AOAI_DEPLOYMENT when this shared-hub account is the resolved AOAI source.
// Empty when no default model was deployed (deployDefaultChatModel=false).
output defaultChatDeploymentName string = deployDefaultChatModel ? effectiveChatDeploymentName : ''
// AOAI inference endpoint (the .openai.azure.* host the AI Functions / Copilot
// clients call — distinct from the generic Cognitive Services endpoint above).
// Sovereign-aware: GCC-High / IL5 / IL6 use .openai.azure.us. Wired into
// LOOM_AOAI_ENDPOINT when only the shared Foundry hub is deployed.
output aoaiInferenceEndpoint string = environment().suffixes.storage != 'core.windows.net'
  ? 'https://${aiServices.properties.customSubDomainName}.openai.azure.us/'
  : 'https://${aiServices.properties.customSubDomainName}.openai.azure.com/'

// Foundry Agent Service project wiring (LOOM_FOUNDRY_PROJECT_ENDPOINT / _ID).
output projectName string = foundryProject.name
// Sovereign-aware, matching aoaiInferenceEndpoint above: GCC-High / IL5 / IL6
// use services.ai.azure.us. Gov Foundry project host per
// https://learn.microsoft.com/azure/foundry/concepts/foundry-azure-government#endpoints
output projectEndpoint string = environment().suffixes.storage != 'core.windows.net'
  ? 'https://${aiServices.properties.customSubDomainName}.services.ai.azure.us/api/projects/${foundryProject.name}'
  : 'https://${aiServices.properties.customSubDomainName}.services.ai.azure.com/api/projects/${foundryProject.name}'
// The CognitiveServices project type doesn't surface a bare workspace GUID in
// bicep; the ARM resource id is the real, stable identifier the Foundry agent
// editor surfaces for downstream connection wiring.
output projectId string = foundryProject.id
