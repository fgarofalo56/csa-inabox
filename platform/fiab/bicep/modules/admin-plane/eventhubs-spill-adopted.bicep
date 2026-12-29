// CSA Loom — Event Hubs SPILL namespaces beside an ADOPTED Loom-owned namespace (#5614 item 5c).
//
// WHY THIS EXISTS. Item 5 (#5729) deploys `<main>-spill<N>` from
// landing-zone/eventhubs.bicep, which only runs for the single-sub / multi-sub /
// dlz-attach DLZ paths. A `topology=tenant` run (the live Commercial estate)
// ADOPTS its Event Hubs namespace (LOOM_ADOPT_JSON eventhubs.mode=adopt) and never
// reaches that module, so the namespace sat at 10/10 hubs with no spill and every
// new workspace eventstream failed `eventhubs_capacity_exhausted`.
//
// WHAT IT DEPLOYS. Deployed at the ADOPTED namespace's resource group (which may be
// in another subscription than the admin plane — the caller scopes it with
// `resourceGroup(sub, rg)`). Creates the spill namespaces with the SAME posture as
// landing-zone/eventhubs.bicep spill namespaces: Standard, Entra-only (local auth
// disabled), public network access Disabled, TLS 1.2, zone redundant, diagnostics to
// the hub LAW, and the same Console UAMI grants (Data Owner, Contributor, Data
// Receiver) plus the ADX cluster MI Data Receiver. The private endpoint + private DNS
// zone group live in the ADMIN-PLANE resource group (the consumer VNet's
// subscription), created by admin-plane/main.bicep from this module's `namespaceIds`
// output — a PE belongs with the subnet it sits in, and the hub private DNS zone is
// already linked to that VNet.
//
// NAMES. `<spillBase>-spill<N>`, spillBase derived EXACTLY as in
// landing-zone/eventhubs.bicep (50-char namespace cap). Keep the expressions
// byte-identical; admin-plane/main.bicep derives the same names for
// LOOM_EVENTHUB_SPILL_NAMESPACES.
//
// ADF GRANT. landing-zone spill namespaces carry an Event Hubs Data Sender grant for the
// ADF factory MI (CDC source pipelines write to the item's recorded namespace). Here the
// factory is the ADOPTED one (adopt.adf -> adfFactoryName/Rg/Sub), whose system-assigned
// principal is resolved cross-subscription with an `existing` lookup, exactly as
// adf-keyvault-rbac.bicep does. No adopted factory => the grant is skipped (nothing to
// grant to) and CDC sources then have no factory identity on the spill namespaces.
//
// REGION. Spill is created in `location` (the adopted namespace's region when discovery
// measured it, adopt eventhubs.extra.location; else the hub region) in the adopted
// namespace's subscription and resource group.

targetScope = 'resourceGroup'

@description('Name of the ADOPTED main Event Hubs namespace (in this resource group). The spill namespaces are named from it.')
param mainNamespaceName string

@description('Region for the spill namespaces. Must be the adopted namespace\'s region ("beside it"); a location cannot be read from the existing resource at deploy start. The caller defaults it to the admin-plane region and lets adopt eventhubs.extra.location override it.')
param location string

@description('Number of spill namespaces `<main>-spill<N>`.')
@minValue(1)
@maxValue(8)
param spillNamespaceCount int = 1

@description('Throughput units for each spill namespace. 1 = the approved spill cost (#5614, 2026-12-12). Auto-inflate is OFF so the cost cannot grow past this without an operator change.')
@minValue(1)
@maxValue(40)
param throughputUnits int = 1

@description('Loom Console UAMI principal ID — Event Hubs Data Owner + Contributor + Data Receiver on each spill namespace (the same three grants as the main namespace). Empty skips them.')
param consolePrincipalId string = ''

@description('ADX cluster system-assigned MI principal ID — Event Hubs Data Receiver so KQL data connections can read a hub placed in a spill namespace. Empty skips it.')
param adxClusterPrincipalId string = ''

@description('Name of the ADOPTED Data Factory whose system-assigned MI gets Event Hubs Data Sender on each spill namespace (CDC sources). Empty skips the grant.')
param adfFactoryName string = ''

@description('Resource group of the adopted Data Factory. Empty = this module\'s resource group.')
param adfFactoryRg string = ''

@description('Subscription of the adopted Data Factory. Empty = the deployment subscription.')
param adfFactorySub string = ''

@description('Log Analytics workspace ID for diagnostic settings. Empty skips them.')
param workspaceId string = ''

@description('Skip role-assignment grants (re-provisioning an environment that already has them).')
param skipRoleGrants bool = false

@description('Compliance tags')
param complianceTags object = {}


// Byte-identical to landing-zone/eventhubs.bicep `spillBase` (nsName = the main name).
var spillBase = length(mainNamespaceName) + 7 <= 50 ? mainNamespaceName : '${take(mainNamespaceName, 35)}${take(uniqueString(mainNamespaceName), 6)}'

resource spillNs 'Microsoft.EventHub/namespaces@2024-05-01-preview' = [for i in range(0, spillNamespaceCount): {
  name: '${spillBase}-spill${i + 1}'
  location: location
  tags: complianceTags
  sku: {
    name: 'Standard'
    tier: 'Standard'
    capacity: throughputUnits
  }
  properties: {
    isAutoInflateEnabled: false
    kafkaEnabled: true
    publicNetworkAccess: 'Disabled'
    disableLocalAuth: true
    minimumTlsVersion: '1.2'
    zoneRedundant: true
  }
}]

resource spillDiag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = [for i in range(0, spillNamespaceCount): if (!empty(workspaceId)) {
  scope: spillNs[i]
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: [
      { category: 'ArchiveLogs', enabled: true }
      { category: 'OperationalLogs', enabled: true }
      { category: 'AutoScaleLogs', enabled: true }
      { category: 'KafkaCoordinatorLogs', enabled: true }
      { category: 'KafkaUserErrorLogs', enabled: true }
      { category: 'EventHubVNetConnectionEvent', enabled: true }
      { category: 'CustomerManagedKeyUserLogs', enabled: true }
      { category: 'RuntimeAuditLogs', enabled: true }
      { category: 'ApplicationMetricsLogs', enabled: true }
    ]
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}]

// Console UAMI: the SAME three grants landing-zone/eventhubs.bicep puts on its spill
// namespaces (role GUIDs and name seeds identical so a later DLZ deploy converges).
resource spillDataOwnerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, consolePrincipalId, 'f526a384-b230-433a-b45c-95f59c4a2dec')
  properties: {
    // Azure Event Hubs Data Owner
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'f526a384-b230-433a-b45c-95f59c4a2dec')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}]

resource spillContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, consolePrincipalId, 'b24988ac-6180-42a0-ab88-20f7382dd24c')
  properties: {
    // Contributor
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}]

resource spillDataReceiverRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, consolePrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
  properties: {
    // Azure Event Hubs Data Receiver
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}]

resource spillAdxEhDataReceiverRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (!empty(adxClusterPrincipalId) && !skipRoleGrants) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, empty(adxClusterPrincipalId) ? 'adxClusterPrincipalId' : adxClusterPrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
  properties: {
    // Azure Event Hubs Data Receiver
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
    principalId: adxClusterPrincipalId
    principalType: 'ServicePrincipal'
  }
}]

// ADF factory MI -> Azure Event Hubs Data Sender on every spill namespace (mirror of
// landing-zone/eventhubs.bicep spillAdfDataSenderRole; same role GUID). The assignment
// NAME is seeded from the factory's ADDRESS because the principalId is only known at
// deploy time (BCP120) - the same device as adf-keyvault-rbac.bicep.
var adfGrantActive = !empty(adfFactoryName) && !skipRoleGrants
var effAdfRg = !empty(adfFactoryRg) ? adfFactoryRg : resourceGroup().name
var effAdfSub = !empty(adfFactorySub) ? adfFactorySub : subscription().subscriptionId

resource adfFactory 'Microsoft.DataFactory/factories@2018-06-01' existing = if (adfGrantActive) {
  name: adfFactoryName
  scope: resourceGroup(effAdfSub, effAdfRg)
}

resource spillAdfDataSenderRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (adfGrantActive) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, '${effAdfSub}/${effAdfRg}/${adfFactoryName}', '2b629674-e913-4c01-ae53-ef4638d8f975')
  properties: {
    // Azure Event Hubs Data Sender
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2b629674-e913-4c01-ae53-ef4638d8f975')
    principalId: adfGrantActive ? adfFactory!.identity.principalId : ''
    principalType: 'ServicePrincipal'
  }
}]

output spillNamespaceNames array = [for i in range(0, spillNamespaceCount): spillNs[i].name]
output spillNamespaceIds array = [for i in range(0, spillNamespaceCount): spillNs[i].id]
