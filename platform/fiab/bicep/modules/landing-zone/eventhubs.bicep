// CSA Loom DLZ — Event Hubs namespace (Kafka protocol surface)
// Used by Mirroring Engine for Debezium CDC transport.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Domain name')
param domainName string

@description('Throughput units (1-40 for Standard; auto-inflate enabled)')
@minValue(1)
@maxValue(40)
param throughputUnits int = 2

@description('Kafka enabled')
param kafkaEnabled bool = true

@description('Auto-inflate enabled')
param autoInflate bool = true

@description('Max throughput units when auto-inflating')
@minValue(1)
@maxValue(40)
param maxThroughputUnits int = 20

@description('Private endpoint subnet ID')
param privateEndpointSubnetId string

@description('Private DNS zone ID for Service Bus / Event Hubs. Empty (dlz-attach with no hub DNS coordinates) skips the PE private DNS zone group.')
param privateDnsZoneServicebusId string = ''

@description('Log Analytics workspace ID for diagnostic settings. Empty (dlz-attach with no hub LAW coordinate) skips the diagnostic settings.')
param workspaceId string = ''

@description('Loom Console UAMI principal ID — granted Azure Event Hubs Data Owner (data plane) + Contributor (ARM control plane) on the namespace so the Eventstream editor\'s Event Hubs navigator can create/list/delete hubs, consumer groups, and schema groups. Empty skips the grants.')
param consolePrincipalId string = ''

@description('ADF system-assigned MI principal ID — granted Azure Event Hubs Data Sender so ADF CDC pipelines (Eventstream "CDC" source nodes) can write decoded change events to namespace Event Hubs. Empty skips the grant.')
param adfPrincipalId string = ''

@description('Disable local (SAS key) authentication on the namespace. Defaults true (Entra-only — the secure default and the only allowed posture at IL5/GCC-High). Set false ONLY in Commercial deployments where a custom-app Eventstream source must push events with a SAS connection string; Entra/HTTPS-REST ingest works regardless.')
param disableLocalAuth bool = true

@description('ADX cluster system-assigned MI principal ID (from admin-plane adx-cluster.bicep output clusterPrincipalId). When set, granted Azure Event Hubs Data Receiver on the namespace so a KQL-database Event Hub data connection can read events without SAS. REQUIRED before PUT .../dataConnections succeeds (the portal auto-grants this; the ARM REST API does not). Empty skips the grant.')
param adxClusterPrincipalId string = ''

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('Compliance tags')
param complianceTags object

// ---------------------------------------------------------------------
// SPILL namespaces (#5614 item 5). Eventstreams share ONE hub per workspace; an
// Event Hubs Standard namespace caps at 10 hubs and a hub at 20 consumer groups,
// so when the main namespace has no room the Console (lib/azure/eventhubs-allocator.ts)
// places the workspace's next shared hub in a SPILL namespace. Spill namespaces
// are Standard, named deterministically `<main>-spill<N>` (the admin plane
// derives the same names for LOOM_EVENTHUB_SPILL_NAMESPACES), and carry the SAME
// network posture and Console UAMI grants as the main namespace.
// ---------------------------------------------------------------------
@description('Number of additional (spill) Event Hubs namespaces `<main>-spill<N>`. Each adds 10 hubs of capacity for shared eventstream hubs. 0 disables spill-over. Raise this when the Console reports eventhubs_capacity_exhausted.')
@minValue(0)
@maxValue(8)
param spillNamespaceCount int = 1

// ---------------------------------------------------------------------
// Capture configuration support (Loom console "Configure capture" panel).
// Capture archives an event hub's stream to Blob/ADLS Gen2 as Avro. Capture is
// configured PER HUB at runtime via the console (PUT captureDescription on the
// event-hub ARM resource), NOT at namespace deploy time. These params only
// pre-fill the console form and document the storage RBAC requirement.
//
// NOTE: For Capture WRITES to succeed, the Console UAMI (consolePrincipalId)
// needs 'Storage Blob Data Contributor' on the target storage account. The ARM
// PUT of captureDescription succeeds without it, but Capture archive writes
// then 403 at runtime. Grant that role in the storage account's bicep module
// (the capture storage account is intentionally not provisioned here so any
// existing ADLS/Blob account can be used as the destination).
// ---------------------------------------------------------------------
@description('Optional storage account ARM resource ID to PRE-FILL the console Capture form (LOOM_EVENTHUB_CAPTURE_STORAGE_ID). Capture is configured per-hub at runtime; empty leaves the form blank. The Console UAMI needs Storage Blob Data Contributor on this account for Capture writes.')
param captureStorageAccountId string = ''

@description('Optional blob container / ADLS filesystem name to pre-fill the console Capture form (LOOM_EVENTHUB_CAPTURE_CONTAINER). Only meaningful when captureStorageAccountId is set.')
param captureBlobContainerName string = 'captures'

// ---------------------------------------------------------------------
// Geo-DR pairing support (Loom console "Geo-recovery" panel). A pairing can be
// created at deploy time here, OR at runtime via the console
// (PUT .../disasterRecoveryConfigs/{alias}). The secondary namespace must
// already exist in another region (Standard tier or higher). Empty params skip
// deploy-time pairing — the console can still pair at runtime.
// ---------------------------------------------------------------------
@description('Secondary Event Hubs namespace ARM resource ID for deploy-time Geo-DR pairing. Empty = no pairing at deploy time (configure via the console).')
param geoDrSecondaryNamespaceId string = ''

@description('Geo-DR alias name. Only used when geoDrSecondaryNamespaceId is set.')
param geoDrAliasName string = ''

// dlz-attach may pass an EMPTY domainName; a bare '-${domainName}-' interpolation
// emits consecutive hyphens, which strict validators (Event Hubs / Service Bus
// namespaces, etc.) reject as InvalidName. Collapse the segment when empty.
var nameInfix = empty(domainName) ? '' : '${domainName}-'

var nsName = 'evhns-loom-${nameInfix}${location}'

// Spill namespace base (#5614). Event Hubs namespace names are capped at 50
// characters and `-spill<N>` adds 7 (count <= 8, one digit). A long domain +
// long region (24-char domain in southcentralus => main name 50 chars) would
// deploy main but fail on `<main>-spill1` (57 chars). When the plain name would
// not fit, keep the first 35 chars of the main name and append a 6-char
// uniqueString of it: 35 + 6 + 7 = 48. Deterministic from nsName alone, so the
// admin plane (admin-plane/main.bicep effEventHubSpillNamespaces) derives the
// IDENTICAL names. Keep the two expressions byte-identical.
var spillBase = length(nsName) + 7 <= 50 ? nsName : '${take(nsName, 35)}${take(uniqueString(nsName), 6)}'

resource ns 'Microsoft.EventHub/namespaces@2024-05-01-preview' = {
  name: nsName
  location: location
  tags: complianceTags
  sku: {
    name: 'Standard'
    tier: 'Standard'
    capacity: throughputUnits
  }
  properties: {
    isAutoInflateEnabled: autoInflate
    maximumThroughputUnits: maxThroughputUnits
    kafkaEnabled: kafkaEnabled
    publicNetworkAccess: 'Disabled'
    disableLocalAuth: disableLocalAuth
    minimumTlsVersion: '1.2'
    zoneRedundant: true
  }
}

// Spill namespaces: same SKU / posture as `ns` (public access Disabled, private
// endpoint, DNS zone group, diagnostics, Console UAMI grants).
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
    isAutoInflateEnabled: autoInflate
    maximumThroughputUnits: maxThroughputUnits
    kafkaEnabled: kafkaEnabled
    publicNetworkAccess: 'Disabled'
    disableLocalAuth: disableLocalAuth
    minimumTlsVersion: '1.2'
    zoneRedundant: true
  }
}]

// Per-mirror Event Hubs (event hub + consumer group) are created at
// mirror-registration time, not at namespace deploy time. The
// Mirroring Engine setup wizard creates them via the Kafka Connect
// REST API when a new mirror config is registered. See
// docs/fiab/services/mirroring-engine.md for the registration flow.

// ---------------------------------------------------------------------
// Default telemetry hub — backs the Event Hubs Data Explorer "receive"
// path (real AMQP receive). Provisioned at deploy time (not per-mirror)
// so the Eventstream / Data Explorer surface has a hub to read from on a
// fresh deploy. Mirrors the live Commercial deployment one-for-one:
//   hub            : loom-telemetry  (2 partitions, 24h / 1-day retention)
//   consumer group : loom-receiver
//   UAMI grant     : Azure Event Hubs Data Receiver (namespace scope)
// ---------------------------------------------------------------------
@description('Telemetry event hub name (Data Explorer receive path). Live: loom-telemetry.')
param telemetryHubName string = 'loom-telemetry'

@description('Telemetry event hub partition count.')
@minValue(1)
@maxValue(32)
param telemetryHubPartitionCount int = 2

@description('Telemetry event hub message retention in days.')
@minValue(1)
@maxValue(7)
param telemetryHubRetentionDays int = 1

@description('Telemetry consumer group name. Live: loom-receiver.')
param telemetryConsumerGroupName string = 'loom-receiver'

resource telemetryHub 'Microsoft.EventHub/namespaces/eventhubs@2024-05-01-preview' = {
  parent: ns
  name: telemetryHubName
  properties: {
    partitionCount: telemetryHubPartitionCount
    messageRetentionInDays: telemetryHubRetentionDays
  }
}

resource telemetryConsumerGroup 'Microsoft.EventHub/namespaces/eventhubs/consumergroups@2024-05-01-preview' = {
  parent: telemetryHub
  name: telemetryConsumerGroupName
}

// ---------------------------------------------------------------------
// Schema group — backs the Loom Event Schema Set editor's OPT-IN
// server-side compatibility enforcement (Avro). When the console app is
// given LOOM_EH_SCHEMA_GROUP = this group's name, registering a new schema
// version PUTs into this group and the service enforces the group's
// compatibility policy at registration time. When LOOM_EH_SCHEMA_GROUP is
// unset, the editor falls back to the in-process Avro validator (the
// Azure-native default, no Fabric / no extra infra). Empty name skips it.
// ---------------------------------------------------------------------
@description('Event Hubs schema group name for Loom event-schema-set server-side Avro compatibility enforcement. Empty skips creation (the console uses its in-process Avro validator instead). Live default: loom-schemas.')
param schemaGroupName string = 'loom-schemas'

@description('Schema group compatibility policy enforced server-side on PUT (Avro only): None | Backward | Forward. The Loom editor still tracks a per-set policy in Cosmos; this is the namespace-level default for the opt-in EH SR path.')
@allowed([
  'None'
  'Backward'
  'Forward'
])
param schemaGroupCompatibility string = 'Backward'

resource loomSchemaGroup 'Microsoft.EventHub/namespaces/schemagroups@2024-05-01-preview' = if (!empty(schemaGroupName)) {
  parent: ns
  name: schemaGroupName
  properties: {
    schemaType: 'Avro'
    groupProperties: {}
    schemaCompatibility: schemaGroupCompatibility
  }
}

// Deploy-time Geo-DR pairing (optional). The console can also pair/break/fail
// over at runtime via PUT/DELETE/failover on disasterRecoveryConfigs/{alias}.
resource geoDrConfig 'Microsoft.EventHub/namespaces/disasterRecoveryConfigs@2024-05-01-preview' = if (!empty(geoDrSecondaryNamespaceId) && !empty(geoDrAliasName)) {
  parent: ns
  name: geoDrAliasName
  properties: {
    partnerNamespace: geoDrSecondaryNamespaceId
  }
}

// Private endpoint
resource pe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-${ns.name}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'evhns-link'
        properties: {
          privateLinkServiceId: ns.id
          groupIds: ['namespace']
        }
      }
    ]
  }
}

resource peDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (!empty(privateDnsZoneServicebusId)) {
  parent: pe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'sb-zone', properties: { privateDnsZoneId: privateDnsZoneServicebusId } }
    ]
  }
}

resource spillPe 'Microsoft.Network/privateEndpoints@2024-05-01' = [for i in range(0, spillNamespaceCount): {
  name: 'pe-${spillBase}-spill${i + 1}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'evhns-link'
        properties: {
          privateLinkServiceId: spillNs[i].id
          groupIds: ['namespace']
        }
      }
    ]
  }
}]

resource spillPeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = [for i in range(0, spillNamespaceCount): if (!empty(privateDnsZoneServicebusId)) {
  parent: spillPe[i]
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'sb-zone', properties: { privateDnsZoneId: privateDnsZoneServicebusId } }
    ]
  }
}]

// Diagnostic settings → standardized Loom LAW
resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: ns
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
}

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

// Console UAMI grants so the Event Hubs navigator can manage entities.
// Azure Event Hubs Data Owner — data plane (send/receive + entity ownership).
resource ehDataOwnerRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: ns
  name: guid(ns.id, consolePrincipalId, 'f526a384-b230-433a-b45c-95f59c4a2dec')
  properties: {
    // Azure Event Hubs Data Owner
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'f526a384-b230-433a-b45c-95f59c4a2dec')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Contributor (namespace scope only) — ARM control-plane CRUD of event hubs,
// consumer groups, schema groups, and authorization rules.
resource ehContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: ns
  name: guid(ns.id, consolePrincipalId, 'b24988ac-6180-42a0-ab88-20f7382dd24c')
  properties: {
    // Contributor
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'b24988ac-6180-42a0-ab88-20f7382dd24c')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Azure Event Hubs Data Receiver — data-plane receive on the namespace so
// the Data Explorer "receive" path (loom-telemetry / loom-receiver) can read
// events via AMQP with the Console UAMI.
resource ehDataReceiverRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: ns
  name: guid(ns.id, consolePrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
  properties: {
    // Azure Event Hubs Data Receiver
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// The SAME three Console UAMI grants the main namespace carries, on every spill
// namespace: Data Owner (data plane + entity ownership), Contributor (ARM CRUD of
// hubs / consumer groups / auth rules / keys), Data Receiver (AMQP preview).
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

// Spill-namespace mirror of ehAdfDataSenderRole (same principal, role, guard; the
// GUID includes the spill namespace id so each assignment is unique). The CDC
// source route creates its hub in the item's recorded (spill) namespace and the
// ADF factory MI writes to it.
resource spillAdfDataSenderRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for i in range(0, spillNamespaceCount): if (!empty(adfPrincipalId) && !skipRoleGrants) {
  scope: spillNs[i]
  name: guid(spillNs[i].id, adfPrincipalId, '2b629674-e913-4c01-ae53-ef4638d8f975')
  properties: {
    // Azure Event Hubs Data Sender
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2b629674-e913-4c01-ae53-ef4638d8f975')
    principalId: adfPrincipalId
    principalType: 'ServicePrincipal'
  }
}]

// Azure Event Hubs Data Sender — granted to the ADF factory MI so Eventstream
// "CDC" source pipelines (database change feed → Event Hub) can write decoded
// change events to the namespace's hubs with the factory's managed identity.
resource ehAdfDataSenderRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(adfPrincipalId) && !skipRoleGrants) {
  scope: ns
  name: guid(ns.id, adfPrincipalId, '2b629674-e913-4c01-ae53-ef4638d8f975')
  properties: {
    // Azure Event Hubs Data Sender
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2b629674-e913-4c01-ae53-ef4638d8f975')
    principalId: adfPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Azure Event Hubs Data Receiver for the ADX cluster's system-assigned MI.
// ADX uses this identity (managedIdentityResourceId = the cluster ARM id) to
// pull events when a KQL-database Event Hub data connection is created. The
// PUT .../dataConnections call FAILS until this grant exists — the Azure
// portal auto-grants it, but the ARM REST API (what the Loom wizard calls)
// does not, so we pre-grant here. Role GUID a638d3c7-... = Azure Event Hubs
// Data Receiver.
resource adxEhDataReceiverRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(adxClusterPrincipalId) && !skipRoleGrants) {
  scope: ns
  name: guid(ns.id, empty(adxClusterPrincipalId) ? 'adxClusterPrincipalId' : adxClusterPrincipalId, 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
  properties: {
    // Azure Event Hubs Data Receiver
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde')
    principalId: adxClusterPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Spill-namespace mirror of adxEhDataReceiverRole (KQL data connections read the
// shared hub from whichever namespace it was placed in).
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

// Schema Registry Contributor — data-plane read/write/delete of schemas in the
// namespace's schema groups. Required for the Loom console UAMI to PUT schema
// versions on the EH SR data plane (the opt-in server-side compatibility path).
// The namespace-scoped Contributor grant above also covers this, but the
// explicit named role follows least-privilege and documents intent.
// Role GUID 5dffeca3-4936-4216-b2bc-10343a5abb25 = Schema Registry Contributor.
resource ehSchemaRegistryContributorRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants && !empty(schemaGroupName)) {
  scope: ns
  name: guid(ns.id, consolePrincipalId, '5dffeca3-4936-4216-b2bc-10343a5abb25')
  properties: {
    // Schema Registry Contributor
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '5dffeca3-4936-4216-b2bc-10343a5abb25')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

output namespaceId string = ns.id
output namespaceName string = ns.name
// Spill namespace NAMES (`<spillBase>-spill<N>`; spillBase = main name, or truncated+uniqueString when the main name is over 43 chars), in order -> LOOM_EVENTHUB_SPILL_NAMESPACES.
output spillNamespaceNames array = [for i in range(0, spillNamespaceCount): spillNs[i].name]
output loomSchemaGroupName string = empty(schemaGroupName) ? '' : loomSchemaGroup.name
// Sovereign-cloud Service Bus suffix, derived from the storage suffix the same
// way main.bicep derives the Cosmos suffix (Commercial/GCC servicebus.windows.net;
// GCC-High/IL5 servicebus.usgovcloudapi.net) so the FQDN is correct per cloud.
output namespaceFqdn string = '${ns.name}.servicebus.${environment().suffixes.storage == 'core.usgovcloudapi.net' ? 'usgovcloudapi.net' : 'windows.net'}'
output telemetryHubName string = telemetryHub.name
output telemetryConsumerGroupName string = telemetryConsumerGroup.name
// Capture form pre-fill (consumed as LOOM_EVENTHUB_CAPTURE_STORAGE_ID /
// LOOM_EVENTHUB_CAPTURE_CONTAINER in the console app env). Capture itself is
// configured per-hub at runtime via the console; these only seed the form.
output captureStorageAccountId string = captureStorageAccountId
output captureBlobContainerName string = captureBlobContainerName
// Deploy-time Geo-DR alias (empty when no pairing was configured at deploy).
output geoDrAliasName string = (empty(geoDrSecondaryNamespaceId) || empty(geoDrAliasName)) ? '' : geoDrConfig.name
