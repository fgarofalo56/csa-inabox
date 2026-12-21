// CSA Loom - Purview scan grants as infrastructure (governance-autopilot W3, DESIGN s5.6)
//
// auto-bind-by-default.md item 5: a scan that needs a hand-run grant is a defect.
// This module deploys the ARM-level (and ADX control-plane) roles that the Purview
// account managed identity needs to SCAN Loom-owned backing stores, plus the Reader
// the Console UAMI needs to tell the operator exactly which role is missing:
//
//   Purview MSI -> Storage Blob Data Reader on the lake storage account (ADLS Gen2)
//   Purview MSI -> AllDatabasesViewer principalAssignment on the ADX cluster
//   Console UAMI -> Reader on the storage account and on the ADX cluster
//
// What is deliberately NOT here (not ARM roles, so not bicep):
//   - Synapse SQL contained user db_datareader + VIEW DEFINITION for the Purview MSI
//     (T-SQL, bootstrap workflow step "Grant Purview account MSI scan access (Synapse SQL)")
//   - Azure SQL contained users (Entra admin script, customer-owned servers; W9 Fix-it)
//   - Purview Data Map collection roles for the Console UAMI (grant-purview-datamap-role.sh)
//
// Scope and spark-identity compatibility (DESIGN s6.3): every role assignment here is
// account-level, read-only and CONDITION-FREE. per-workspace-spark-identity narrows
// shared grants with path-conditioned (ABAC) assignments; a condition-free account-level
// Reader grant for a different principal is not touched by that and must be kept by it.
// RG scope is rejected on purpose: it would widen the Purview MSI beyond Loom storage.
//
// Invoked twice by admin-plane/main.bicep because the lake storage account and the ADX
// cluster can live in different resource groups (module scope is a single RG):
//   purviewScanGrantsLake -> storageAccountName set, adxClusterName empty
//   purviewScanGrantsAdx  -> adxClusterName set, storageAccountName empty
//
// Rollback: incremental ARM deployments never delete. Reverting this module stops
// managing the assignments; remove the deployed ones with `az role assignment delete`
// (storage, Reader) and `az kusto cluster-principal-assignment delete` (ADX). They are
// read-only, so leaving them only means Purview can still read what it could read.
//
// Cloud parity (cloud-parity.md): the built-in role GUIDs are identical in every cloud
// and the Kusto principalAssignments API version is the one adx-cluster.bicep already
// uses in GCC-High / IL5. Supported-in-code in every boundary where purviewEnabled is
// true or the caller supplies a principal id; exercised only where a deploy receipt exists.

targetScope = 'resourceGroup'

// Parameters (comments, not @description: every decorator is embedded in main.json,
// which sits close to the ARM 4 MiB inline-template ceiling):
//   purviewPrincipalId  Purview account system-assigned MSI object id; empty = no Purview grants
//   consolePrincipalId  Console UAMI object id; empty = no Reader grants
//   storageAccountName  lake ADLS Gen2 account in THIS resource group; empty = skip storage grants
//   adxClusterName      ADX cluster in THIS resource group; empty = skip ADX grants
//   skipRoleGrants      skip every grant (same meaning as everywhere else in admin-plane)
param purviewPrincipalId string = ''
param consolePrincipalId string = ''
param storageAccountName string = ''
param adxClusterName string = ''
param skipRoleGrants bool = false

// Built-in role definition GUIDs (global, identical in every cloud).
var storageBlobDataReaderRoleId = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
var readerRoleId = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'

var purviewGrants = !skipRoleGrants && !empty(purviewPrincipalId)
var consoleGrants = !skipRoleGrants && !empty(consolePrincipalId)

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' existing = if (!empty(storageAccountName)) {
  name: empty(storageAccountName) ? 'placeholder' : storageAccountName
}

resource adx 'Microsoft.Kusto/clusters@2024-04-13' existing = if (!empty(adxClusterName)) {
  name: empty(adxClusterName) ? 'placeholder' : adxClusterName
}

// guid() seeds include a fixed label so a future grant of the same role to the same
// principal for a different purpose cannot collide with these names.
resource purviewStorageReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (purviewGrants && !empty(storageAccountName)) {
  scope: sa
  name: guid(sa.id, purviewPrincipalId, storageBlobDataReaderRoleId, 'purview-scan-grants')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalId: purviewPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource consoleStorageReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (consoleGrants && !empty(storageAccountName)) {
  scope: sa
  name: guid(sa.id, consolePrincipalId, readerRoleId, 'purview-scan-grants')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRoleId)
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource consoleAdxReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (consoleGrants && !empty(adxClusterName)) {
  scope: adx
  name: guid(adx.id, consolePrincipalId, readerRoleId, 'purview-scan-grants')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRoleId)
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ADX is a control-plane principal assignment, not an ARM role. 'App' = an Entra
// application/service principal (a managed identity is one). ADX serializes
// principalAssignment writes per cluster, so the caller sequences this module after
// the cluster module (which writes its own assignments).
resource purviewAdxViewer 'Microsoft.Kusto/clusters/principalAssignments@2024-04-13' = if (purviewGrants && !empty(adxClusterName)) {
  parent: adx
  name: 'purview-msi-alldatabasesviewer'
  properties: {
    principalId: purviewPrincipalId
    principalType: 'App'
    role: 'AllDatabasesViewer'
  }
}
