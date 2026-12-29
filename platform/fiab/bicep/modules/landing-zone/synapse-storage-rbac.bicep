// Grants the Synapse workspace managed identity "Storage Blob Data Contributor"
// on its DEFAULT ADLS Gen2 storage account. Without this, Synapse Spark fails to
// initialize the Hive metastore (HiveExternalCatalog.createDatabase →
// InvalidAbfsRestOperationException) because the workspace MSI cannot write the
// default-database directory under the default filesystem.
//
// This grant ALSO covers Delta Lake OPTIMIZE / VACUUM / ZORDER BY maintenance
// jobs (F19) submitted via Livy interactive sessions: the Spark executor nodes
// run as the workspace MSI and must write compacted Parquet files + update the
// Delta transaction log (_delta_log) back to the same ADLS account. VACUUM also
// deletes tombstoned files. Storage Blob Data Contributor is required for all of
// these — no additional role assignment is needed for maintenance.
//
// It ALSO covers the mirror-paired SQL analytics endpoint (Paired SQL analytics
// endpoint over the mirror): the Azure-native mirror engine lands each mirrored
// table as CSV under the Bronze container of THIS same `defaultStorageAccountName`
// (mirrors/<workspaceId>/<mirrorId>/<schema>.<table>/), so the Synapse Serverless
// `WorkspaceIdentity` credential (IDENTITY = 'Managed Identity') reads it under
// the Contributor grant below — no extra role assignment in the common single-DLZ
// topology. The optional `mirrorBronzeStorageAccountName` param below covers the
// split topology where mirror Bronze lives on a SEPARATE storage account.
//
// Deployed at the storage account's resource group scope (it may differ from the
// workspace RG), so the parent passes the storage RG via a module scope.
targetScope = 'resourceGroup'

@description('Default ADLS Gen2 storage account name backing the Synapse workspace.')
param defaultStorageAccountName string

@description('Synapse workspace system-assigned MI principal (object) id.')
param synapseManagedIdentityPrincipalId string

@description('OPTIONAL — a SEPARATE ADLS Gen2 account that hosts the mirror Bronze container, when it differs from defaultStorageAccountName (split-DLZ topology). When set, the Synapse workspace MSI is granted Storage Blob Data Reader on it so the mirror-paired Serverless SQL analytics endpoint can OPENROWSET the mirrored CSV. Must reside in this module RG scope. Empty = skip (the common topology where mirror Bronze == defaultStorageAccountName is already covered by the Contributor grant).')
param mirrorBronzeStorageAccountName string = ''

@description('Console UAMI principal (object) id — granted Storage Blob Data Reader so the BFF live Tables catalog scan can list paths + read _delta_log entries without needing write/Contributor. Empty = skip.')
param consolePrincipalId string = ''

@description('Shared ADX cluster system-assigned MI principal (object) id — granted Storage Blob Data Reader so .create external table kind=delta (…;managed_identity=system) over this lakehouse ADLS account can read the delta log + data files (Eventhouse → lakehouse/warehouse Delta endpoint). Empty = skip.')
param adxClusterPrincipalId string = ''

@description('Grant the Console UAMI "Storage Blob Data Owner" on the lakehouse ADLS account so the OneLake Security tab (F7) can SET POSIX ACLs on Delta folders/tables on behalf of role members. Owner is the only built-in role with the ACL-modify superuser bit. Only enabled when loomOnelakeSecurityEnabled=true — keep OFF in deployments that do not use OneLake security roles.')
param consolePrincipalNeedsOwner bool = false

@description('Grant the Console UAMI "Storage Blob Data Contributor" on the lakehouse ADLS account so the mirrored-database engine can WRITE snapshot CSV (built-in CSV engine) to ADLS Bronze. The opt-in ADF CDC path writes Delta via the ADF system MI (granted separately in adf.bicep), so this Contributor grant covers the default CSV engine writes only. Defaults true — the Azure-native mirror engine is the no-Fabric default per no-fabric-dependency.md.')
param consolePrincipalNeedsContributor bool = true

// Storage Blob Data Contributor
var storageBlobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
// Storage Blob Data Reader (read-only data plane — sufficient for the catalog scan)
var storageBlobDataReaderRoleId = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
// Storage Blob Data Owner (data plane + ACL-modify superuser bit — required to
// set ACLs on behalf of other principals for OneLake security roles, F7).
var storageBlobDataOwnerRoleId = 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'

resource sa 'Microsoft.Storage/storageAccounts@2023-01-01' existing = {
  name: defaultStorageAccountName
}

resource grant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(synapseManagedIdentityPrincipalId)) {
  name: guid(sa.id, synapseManagedIdentityPrincipalId, storageBlobDataContributorRoleId)
  scope: sa
  properties: {
    principalId: synapseManagedIdentityPrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributorRoleId)
    principalType: 'ServicePrincipal'
  }
}

// Console UAMI → Storage Blob Data Reader on the lakehouse storage account.
// Powers the live Delta catalog scan in /api/lakehouse/tables (ADLS listing +
// _delta_log read). Read-only by design — catalog discovery never writes.
resource consoleReaderGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId)) {
  name: guid(sa.id, consolePrincipalId, storageBlobDataReaderRoleId)
  scope: sa
  properties: {
    principalId: consolePrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalType: 'ServicePrincipal'
  }
}

// Console UAMI → Storage Blob Data Contributor on the lakehouse storage account.
// Powers the built-in mirrored-database engine's Bronze snapshot WRITES: it reads
// the source over TDS/PG/Cosmos and uploads CSV under mirrors/<ws>/<mirror>/. The
// opt-in ADF CDC path writes Delta via the ADF system MI (granted in adf.bicep),
// so this grant covers the default CSV engine. Gated behind
// consolePrincipalNeedsContributor (default true — the Azure-native mirror engine
// is the no-Fabric default). Read-only catalog scan stays on Reader above.
resource consoleContributorGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (consolePrincipalNeedsContributor && !empty(consolePrincipalId)) {
  name: guid(sa.id, consolePrincipalId, storageBlobDataContributorRoleId)
  scope: sa
  properties: {
    principalId: consolePrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributorRoleId)
    principalType: 'ServicePrincipal'
    description: 'Console UAMI — Storage Blob Data Contributor for mirrored-database engine Bronze snapshot writes (no Fabric).'
  }
}

// Shared ADX cluster system MI → Storage Blob Data Reader on the lakehouse
// storage account. Required for the Eventhouse → lakehouse/warehouse Delta
// endpoint: .create-or-alter external table kind=delta (…;managed_identity=system)
// + query_acceleration read the _delta_log + Parquet data files as the cluster MI.
// Read-only — external tables never write back. No Fabric/OneLake dependency.
resource adxReaderGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(adxClusterPrincipalId)) {
  name: guid(sa.id, empty(adxClusterPrincipalId) ? 'adxClusterPrincipalId' : adxClusterPrincipalId, storageBlobDataReaderRoleId)
  scope: sa
  properties: {
    principalId: adxClusterPrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalType: 'ServicePrincipal'
  }
}

// Console UAMI → Storage Blob Data Owner on the lakehouse storage account.
// Required ONLY for the OneLake Security tab (F7): setting POSIX ACLs on behalf
// of role members needs the Owner role's ACL-modify superuser bit (Reader /
// Contributor cannot set ACLs for other principals). Gated behind
// consolePrincipalNeedsOwner so deployments that don't use OneLake security
// roles keep the Console UAMI at least-privilege (Reader, granted above).
resource consoleOwnerGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (consolePrincipalNeedsOwner && !empty(consolePrincipalId)) {
  name: guid(sa.id, consolePrincipalId, storageBlobDataOwnerRoleId)
  scope: sa
  properties: {
    principalId: consolePrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataOwnerRoleId)
    principalType: 'ServicePrincipal'
  }
}

// Synapse workspace MSI → Storage Blob Data Reader on a SEPARATE mirror Bronze
// storage account (split-DLZ topology only). Read-only: the mirror-paired
// Serverless SQL analytics endpoint reads the mirrored CSV via OPENROWSET but
// never writes back. Skipped in the common topology where mirror Bronze ==
// defaultStorageAccountName (already covered by the Contributor grant above).
resource mirrorBronzeSa 'Microsoft.Storage/storageAccounts@2023-01-01' existing = if (!empty(mirrorBronzeStorageAccountName)) {
  name: empty(mirrorBronzeStorageAccountName) ? defaultStorageAccountName : mirrorBronzeStorageAccountName
}

resource synapseMirrorBronzeReaderGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(mirrorBronzeStorageAccountName) && !empty(synapseManagedIdentityPrincipalId)) {
  name: guid(mirrorBronzeSa.id, synapseManagedIdentityPrincipalId, storageBlobDataReaderRoleId)
  scope: mirrorBronzeSa
  properties: {
    principalId: synapseManagedIdentityPrincipalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalType: 'ServicePrincipal'
  }
}
