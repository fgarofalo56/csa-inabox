// CSA Loom Health Data Services (LHDS) - per-tenant resources inside a stamp (W1-2).
//
// Deployed by the control-plane job `tenant.create` into the stamp resource group,
// once per tenant, as the deployment `lhds-tenant-<tenantSlug>`. It consumes the
// stamp manifest (stamp.bicep output `stamp`) so it never re-derives a stamp name.
//
//   keys        4 HSM-backed per-tenant keys in the STAMP vault (ADR-012), RSA-HSM `keySize` bits
//               (3072; 2048 only for a synthetic probe tenant on Commercial, #5691):
//                 t-<slug>-st-pixel  CMK of the tenant pixel account (in use at creation)
//                 t-<slug>-st-audit  CMK of the tenant audit account (in use at creation)
//                 t-<slug>-pg        reserved for the W2 engine's envelope encryption of
//                                    tenant rows (PostgreSQL's server CMK is stamp-wide)
//                 t-<slug>-backup    reserved for tenant backup/export envelope encryption
//               Crypto-shred (tenant.destroy) disables then deletes these; the key state
//               read back from ARM is the evidence. Purge protection is mandatory, so the
//               key material stays recoverable for the vault soft-delete window (90 d).
//   containers  a tenant pixel account (blob, private endpoint, CMK st-pixel) and an
//               immutable tenant audit account (CMK st-audit), both from storage.bicep.
//   databases   one PostgreSQL database per tenant on the stamp server (ADR-003).
//               PostgreSQL ROLES are SQL objects and cannot be created by ARM: the engine
//               init (W2) creates the in-database role; this module creates the Azure
//               side (below).
//   roles       a per-tenant user-assigned identity, granted Storage Blob Data Contributor
//               on the tenant pixel account, Storage Blob Data Contributor on the tenant
//               audit account, Key Vault Crypto Service Encryption User on ONLY the
//               tenant's own keys (key-scoped, so it cannot unwrap another tenant's key),
//               and Azure Event Hubs Data Sender/Receiver on the tenant event hub.
//   hub         one Event Hub per tenant in the stamp namespace (`eh-t-<slug>`).
//   DNS         every private endpoint carries a privatelink zone group; the zone ids
//               come from the stamp manifest, so the stamp's linked VNets (hub included,
//               via extraDnsLinkVnetIds) resolve the tenant accounts privately.
//   dicom       the DICOM pixel layout (W3-2, ADR-004) lives in the tenant pixel account: container `pixel`,
//               blob path `<tenant>/<yyyy>/<studyUid>/<seriesUid>/<sopUid>` (yyyy = UTC year of receipt),
//               CMK st-pixel, versioning + 30 d blob/container soft delete (storage.bicep), and a lifecycle
//               policy `dicom-pixel-tiering` below (hot -> cool, optional archive, old versions purged).
//               The blob endpoint is built from the environment's storage suffix, never a literal one.
//               The `dicom_content_hash` table is a SQL object in the tenant database (not ARM): the
//               control-plane job dicom-tenant.ensure-storage creates it.
//   quotas      a Log Analytics-free metric alert on the pixel account UsedCapacity at
//               the tenant's maxStorageGiB (the request-rate quota is enforced at the
//               edge, W1-6). The alert is a signal, not a hard cap.
//
// UNMEASURED at authoring time: this module has never been deployed.

targetScope = 'resourceGroup'

@description('Stamp manifest (stamp.bicep output `stamp`). Everything stamp-level is read from here.')
param stamp object

@description('Tenant slug, 2-20 chars of a-z, 0-9 and hyphen (the control plane allows 40; the Azure names derived from it are tighter).')
@minLength(2)
@maxLength(20)
param tenantSlug string

@description('Tenant display name; recorded in tags only.')
param displayName string = tenantSlug

@description('Maximum tenant storage in GiB. Drives the capacity alert.')
@minValue(1)
param maxStorageGiB int = 1024

@description('Audit blob retention in days (Unlocked version-level immutability). 2190 = 6 years.')
param auditRetentionDays int = 2190

@description('DICOM pixel lifecycle: move blobs to Cool this many days after last modification. 0 disables tiering.')
@minValue(0)
@maxValue(36500)
param dicomCoolAfterDays int = 90

@description('DICOM pixel lifecycle: move blobs to Archive this many days after last modification. 0 (default) = never archive: an archived instance needs the 202 rehydration path (W03b lifecycle), so it is opt-in per tenant policy. Ignored unless greater than dicomCoolAfterDays, and ALWAYS ignored when dicomCoolAfterDays is 0 (archive only follows cool).')
@minValue(0)
@maxValue(36500)
param dicomArchiveAfterDays int = 0

@description('DICOM pixel lifecycle: delete NON-current blob versions this many days after they were created. 0 disables. Current versions are never deleted by policy.')
@minValue(0)
@maxValue(36500)
param dicomPurgeVersionsAfterDays int = 365

@description('#5555 guard: true when the tenant has time-based immutability or a legal hold on the pixel container. It forces the EFFECTIVE version purge to 0 (disabled), so a lifecycle delete can never remove a held version. The 365-day default of dicomPurgeVersionsAfterDays is the tamper-evidence window (how long a superseded or overwritten pixel version stays recoverable); a hold overrides it. See ADR-004 retention line.')
param dicomImmutabilityOrLegalHold bool = false

@description('Action group resource id that receives the capacity alert. Empty = the alert is created with no action.')
param alertActionGroupId string = ''

@description('Skip role assignments (re-deploys where the deployer cannot write RBAC).')
param skipRoleGrants bool = false

@description('Kubernetes namespace of the tenant FHIR ServiceAccount (the federated credential subject). Must equal the stamp workload namespace.')
param fhirNamespace string = 'loom-health'

@description('Tags applied to every resource.')
param tags object = {}

@description('#5691: RSA-HSM size of the 4 per-tenant keys. 3072 (default) bills as an Azure Key Vault "Advanced" HSM key; 2048 bills at the standard HSM key price. The control plane passes 2048 ONLY for a synthetic probe tenant on the Commercial cloud (apps/loom-health-cp/src/jobs/tenant-key-size.ts); every real tenant and every Gov / GCC / IL5 / DoD tenant gets 3072. Applied at key CREATION only: the keys resource PUT is create-if-not-exist (it never creates a new version or updates an existing key), so a different value on a redeploy leaves an existing tenant key as it is.')
@allowed([2048, 3072])
param keySize int = 3072

var location = string(stamp.location)
var stampName = string(stamp.stampName)
var cleanSlug = replace(tenantSlug, '-', '')
var nameSeed = uniqueString(resourceGroup().id, tenantSlug)
var tenantTags = union(tags, {
  'lhds-stamp': stampName
  'lhds-tenant': tenantSlug
  'lhds-tenant-name': take(displayName, 120)
})

// The stamp manifest carries ids; names are the last path segment.
var vaultName = last(split(string(stamp.keyVaultId), '/'))
var pgServerName = last(split(string(stamp.postgresServerId), '/'))
var hasPostgres = !empty(string(stamp.postgresServerId))
var ehNamespaceName = string(stamp.eventHubsNamespace)

var keySuffixes = ['st-pixel', 'st-audit', 'pg', 'backup']
var keyNameList = [for k in keySuffixes: 't-${tenantSlug}-${k}']
var pixelAccountName = take('sthpx${take(cleanSlug, 8)}${nameSeed}', 24)
var auditAccountName = take('sthta${take(cleanSlug, 8)}${nameSeed}', 24)

// Built-in role ids, global GUIDs (identical in every cloud).
var storageBlobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var kvCryptoServiceEncryptionUserRoleId = 'e147488a-f6f5-4113-8e2d-b22465e65bf6'
var eventHubsDataSenderRoleId = '2b629674-e913-4c01-ae53-ef4638d8f975'
var eventHubsDataReceiverRoleId = 'a638d3c7-ab3a-418d-83e6-5f17a39d4fde'

resource vault 'Microsoft.KeyVault/vaults@2024-11-01' existing = {
  name: vaultName
}

resource ehNamespace 'Microsoft.EventHub/namespaces@2024-05-01-preview' existing = {
  name: ehNamespaceName
}

// ── Keys ──────────────────────────────────────────────────────────────────────
resource keys 'Microsoft.KeyVault/vaults/keys@2024-11-01' = [for (k, i) in keySuffixes: {
  parent: vault
  name: keyNameList[i]
  tags: tenantTags
  properties: {
    kty: 'RSA-HSM'
    keySize: keySize
    keyOps: ['wrapKey', 'unwrapKey']
    attributes: { enabled: true }
    rotationPolicy: {
      attributes: { expiryTime: 'P1Y' }
      lifetimeActions: [
        {
          trigger: { timeBeforeExpiry: 'P60D' }
          action: { type: 'rotate' }
        }
        {
          trigger: { timeBeforeExpiry: 'P90D' }
          action: { type: 'notify' }
        }
      ]
    }
  }
}]

// ── Containers (storage) ──────────────────────────────────────────────────────
module pixelStorage 'storage.bicep' = {
  name: 'lhds-tenant-${tenantSlug}-pixel'
  params: {
    location: location
    accountName: pixelAccountName
    skuName: string(stamp.profile) == 'dev' ? 'Standard_LRS' : 'Standard_ZRS'
    containers: ['pixel']
    peSubnetId: string(stamp.peSubnetId)
    blobZoneId: string(stamp.privateDnsZoneIds.blob)
    cmkIdentityId: string(stamp.cmkIdentityId)
    keyVaultUri: string(stamp.keyVaultUri)
    keyName: keys[0].name
    workspaceId: string(stamp.lawId)
    tags: tenantTags
  }
}

module auditStorage 'storage.bicep' = {
  name: 'lhds-tenant-${tenantSlug}-audit'
  params: {
    location: location
    accountName: auditAccountName
    skuName: string(stamp.profile) == 'dev' ? 'Standard_LRS' : 'Standard_ZRS'
    containers: ['audit']
    immutableVersioning: true
    immutabilityRetentionDays: auditRetentionDays
    peSubnetId: string(stamp.peSubnetId)
    blobZoneId: string(stamp.privateDnsZoneIds.blob)
    cmkIdentityId: string(stamp.cmkIdentityId)
    keyVaultUri: string(stamp.keyVaultUri)
    keyName: keys[1].name
    workspaceId: string(stamp.lawId)
    tags: tenantTags
  }
  // Two accounts behind one private endpoint subnet and one zone: serialise so
  // concurrent privateDnsZoneGroup writes against the same zone do not race.
  dependsOn: [
    pixelStorage
  ]
}

// ── Database ──────────────────────────────────────────────────────────────────
resource pgServer 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' existing = if (hasPostgres) {
  name: hasPostgres ? pgServerName : 'unused'
}

resource tenantDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = if (hasPostgres) {
  parent: pgServer
  name: 'lhds_${replace(tenantSlug, '-', '_')}'
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// ── Hub (Event Hub) ───────────────────────────────────────────────────────────
resource tenantHub 'Microsoft.EventHub/namespaces/eventhubs@2024-05-01-preview' = {
  parent: ehNamespace
  name: 'eh-t-${tenantSlug}'
  properties: {
    partitionCount: 2
    retentionDescription: {
      cleanupPolicy: 'Delete'
      retentionTimeInHours: 24
    }
  }
}

// ── Identity + roles ──────────────────────────────────────────────────────────
resource tenantIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-lhds-${stampName}-${tenantSlug}'
  location: location
  tags: tenantTags
}

// Dedicated FHIR engine identity (#5422 decision 9). Deliberately NOT tenantIdentity: that one can reach the
// DICOM pixel storage and Event Hubs. This one carries ONLY the federated credential below (and, later, a
// PostgreSQL principal created by the control plane's role Job). It has NO role assignment, so the control
// plane's ABAC-conditioned RBAC Administrator grant (4 role ids, control-plane.bicep) stays valid; adding a
// role assignment here would make tenant.create 403 (health-cp-stamp-rg-grants.test.mjs pins that).
resource fhirIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-lhds-${stampName}-${tenantSlug}-fhir'
  location: location
  tags: tenantTags
}

// One federated credential per identity, so no serialisation edge is needed (credentials on ONE identity
// must be written serially; add dependsOn if a second is ever added here).
resource fhirFederation 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2023-01-31' = {
  parent: fhirIdentity
  name: 'fhir-${tenantSlug}'
  properties: {
    issuer: string(stamp.aksOidcIssuerUrl)
    subject: 'system:serviceaccount:${fhirNamespace}:fhir-${tenantSlug}'
    audiences: ['api://AzureADTokenExchange']
  }
}

// The DICOM engine (W3-4) runs as the tenant identity, which already holds Storage Blob Data Contributor on the pixel
// account (pixelRole below): its pods reach the Blob endpoint and PostgreSQL with workload identity, no key or secret.
// This is the ONE federated credential on tenantIdentity, so no serialisation edge is needed (add dependsOn if a second
// is ever added). No new role assignment, so the control plane's ABAC-conditioned RBAC Administrator grant stays valid.
resource dicomFederation 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2023-01-31' = {
  parent: tenantIdentity
  name: 'dicom-${tenantSlug}'
  properties: {
    issuer: string(stamp.aksOidcIssuerUrl)
    subject: 'system:serviceaccount:${fhirNamespace}:dcm-${tenantSlug}'
    audiences: ['api://AzureADTokenExchange']
  }
}

// These two `existing` handles point at accounts the pixelStorage / auditStorage
// modules above CREATE. An `existing` reference carries no edge to the module, so
// every resource that scopes to or references them MUST name its storage module in
// `dependsOn`; without it ARM runs them concurrently with the account write and the
// tenant deployment fails ResourceNotFound (#5380, lhds-tenant-g1-202611200452).
// Guarded by apps/loom-health-cp/test/cp-bicep-tenant-dependson.test.ts.
resource pixelAccount 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: pixelAccountName
}

resource auditAccount 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: auditAccountName
}

resource pixelRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  scope: pixelAccount
  name: guid(pixelAccount.id, tenantIdentity.id, storageBlobDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributorRoleId)
    principalId: tenantIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    pixelStorage
  ]
}

resource auditRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  scope: auditAccount
  name: guid(auditAccount.id, tenantIdentity.id, storageBlobDataContributorRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributorRoleId)
    principalId: tenantIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
  dependsOn: [
    auditStorage
  ]
}

// Key-scoped: the tenant identity can use ONLY its own four keys.
resource keyRoles 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (k, i) in keySuffixes: if (!skipRoleGrants) {
  scope: keys[i]
  name: guid(keys[i].id, tenantIdentity.id, kvCryptoServiceEncryptionUserRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', kvCryptoServiceEncryptionUserRoleId)
    principalId: tenantIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}]

resource hubSender 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  scope: tenantHub
  name: guid(tenantHub.id, tenantIdentity.id, eventHubsDataSenderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', eventHubsDataSenderRoleId)
    principalId: tenantIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource hubReceiver 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  scope: tenantHub
  name: guid(tenantHub.id, tenantIdentity.id, eventHubsDataReceiverRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', eventHubsDataReceiverRoleId)
    principalId: tenantIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// ── DICOM pixel lifecycle (W3-2) ──────────────────────────────────────────────
// Scoped to the `pixel/` container prefix. Only actions with a non-zero day count are emitted, and an action
// KEY (baseBlob / version) is omitted when it would be empty, because ARM rejects an empty action object.
// When cool AND purge are both 0 there is nothing to do, so the WHOLE POLICY is omitted (no rule is deployed).
// Archive is ignored when cool is 0.
var dicomArchiveEffective = dicomArchiveAfterDays > dicomCoolAfterDays && dicomCoolAfterDays > 0 ? dicomArchiveAfterDays : 0
var dicomBaseBlobActions = union(
  dicomCoolAfterDays > 0 ? { tierToCool: { daysAfterModificationGreaterThan: dicomCoolAfterDays } } : {},
  dicomArchiveEffective > 0 ? { tierToArchive: { daysAfterModificationGreaterThan: dicomArchiveEffective } } : {}
)
var dicomPurgeEffective = dicomImmutabilityOrLegalHold ? 0 : dicomPurgeVersionsAfterDays
var dicomVersionActions = dicomPurgeEffective > 0 ? { delete: { daysAfterCreationGreaterThan: dicomPurgeEffective } } : {}
var dicomLifecycleActions = union(
  !empty(dicomBaseBlobActions) ? { baseBlob: dicomBaseBlobActions } : {},
  !empty(dicomVersionActions) ? { version: dicomVersionActions } : {}
)

resource pixelLifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2024-01-01' = if (!empty(dicomLifecycleActions)) {
  parent: pixelAccount
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          name: 'dicom-pixel-tiering'
          enabled: true
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: ['blockBlob']
              prefixMatch: ['pixel/']
            }
            actions: dicomLifecycleActions
          }
        }
      ]
    }
  }
  dependsOn: [
    pixelStorage
  ]
}

// ── Quota signal ──────────────────────────────────────────────────────────────
resource capacityAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-lhds-${stampName}-${tenantSlug}-capacity'
  location: 'global'
  tags: tenantTags
  properties: {
    description: 'Tenant ${tenantSlug} pixel storage exceeded its ${maxStorageGiB} GiB quota.'
    severity: 2
    enabled: true
    scopes: [pixelAccount.id]
    evaluationFrequency: 'PT1H'
    windowSize: 'PT6H'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'usedCapacity'
          criterionType: 'StaticThresholdCriterion'
          metricName: 'UsedCapacity'
          metricNamespace: 'Microsoft.Storage/storageAccounts'
          operator: 'GreaterThan'
          threshold: maxStorageGiB * 1073741824
          timeAggregation: 'Average'
        }
      ]
    }
    actions: empty(alertActionGroupId) ? [] : [
      { actionGroupId: alertActionGroupId }
    ]
  }
  dependsOn: [
    pixelStorage
  ]
}

@description('Tenant manifest: every resource id the control plane reads back and records. Names equal the ones derived from the tenant slug.')
output tenant object = {
  tenantSlug: tenantSlug
  stampName: stampName
  pixelAccountId: pixelStorage.outputs.accountId
  pixelAccountName: pixelStorage.outputs.accountName
  auditAccountId: auditStorage.outputs.accountId
  auditAccountName: auditStorage.outputs.accountName
  databaseId: hasPostgres ? tenantDb.id : ''
  databaseName: hasPostgres ? tenantDb.name : ''
  eventHubId: tenantHub.id
  eventHubName: tenantHub.name
  identityId: tenantIdentity.id
  identityPrincipalId: tenantIdentity.properties.principalId
  identityClientId: tenantIdentity.properties.clientId
  capacityAlertId: capacityAlert.id
  maxStorageGiB: maxStorageGiB
  fhirIdentity: {
    id: fhirIdentity.id
    name: fhirIdentity.name
    clientId: fhirIdentity.properties.clientId
    principalId: fhirIdentity.properties.principalId
  }
}

@description('DICOM storage layout the control plane records in the tenant state and the engine descriptor is rendered from. Names are derived, never typed.')
output dicomStorage object = {
  accountName: pixelAccountName
  container: 'pixel'
  blobEndpoint: 'https://${pixelAccountName}.blob.${environment().suffixes.storage}'
  storageSuffix: environment().suffixes.storage
  pathLayout: '${tenantSlug}/<yyyy>/<studyUid>/<seriesUid>/<sopUid>'
  cmkKeyName: keyNameList[0]
  lifecycleRule: 'dicom-pixel-tiering'
  lifecycleDeployed: !empty(dicomLifecycleActions)
  coolAfterDays: dicomCoolAfterDays
  archiveAfterDays: dicomArchiveEffective
  purgeVersionsAfterDays: dicomPurgeEffective
  contentHashTable: 'dicom_content_hash'
}

@description('Resource ids of the four tenant keys, in the order st-pixel, st-audit, pg, backup.')
output keyIds array = [for (k, i) in keySuffixes: keys[i].id]

@description('Names of the four tenant keys, same order.')
output keyNames array = keyNameList
