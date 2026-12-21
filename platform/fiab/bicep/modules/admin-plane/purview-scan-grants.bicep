// CSA Loom - Purview scan grants as infrastructure (governance-autopilot W3, DESIGN s5.6)
//
// auto-bind-by-default.md item 5: a scan that needs a hand-run grant is a defect.
// This module deploys the ARM roles the Purview account managed identity needs to
// SCAN the Loom lake storage account, plus the Reader the Console UAMI needs to tell
// the operator exactly which role is missing:
//
//   Purview MSI  -> Storage Blob Data Reader on the lake storage account (ADLS Gen2)
//   Console UAMI -> Reader on the same account
//
// What is deliberately NOT here:
//   - ADX (AllDatabasesViewer for the Purview MSI, Reader for the Console UAMI): granted
//     by the bootstrap workflow step "Grant Purview account MSI scan roles (ARM + ADX)".
//     A second module invocation cost about 7 KB of main.json, which sits close to the
//     ARM 4 MiB inline-template ceiling; the bootstrap step covers every boundary.
//   - Synapse SQL contained user db_datareader + VIEW DEFINITION (T-SQL, bootstrap step)
//   - Azure SQL contained users (Entra admin script, customer-owned servers; W9 Fix-it)
//   - Purview Data Map collection roles for the Console UAMI (grant-purview-datamap-role.sh)
//
// Scope and spark-identity compatibility (DESIGN s6.3): every assignment here is
// account-level, read-only and CONDITION-FREE. per-workspace-spark-identity narrows
// shared grants with path-conditioned (ABAC) assignments; a condition-free account-level
// Reader grant for a different principal is not touched by that and must be kept by it.
// RG scope is rejected on purpose: it would widen the Purview MSI beyond Loom storage.
//
// Rollback: incremental ARM deployments never delete. Reverting this module stops
// managing the assignments; remove the deployed ones with `az role assignment delete`.
// They are read-only, so leaving them only means Purview can still read what it could.
//
// Cloud parity (cloud-parity.md): built-in role GUIDs are identical in every cloud.
// Supported-in-code wherever purviewEnabled is true; exercised only where a deploy
// receipt exists.
//
// Parameters (comments, not @description: every decorator is embedded in main.json):
//   purviewPrincipalId  Purview account system-assigned MSI object id; empty = no Purview grant
//   consolePrincipalId  Console UAMI object id; empty = no Reader grant
//   storageAccountName  lake ADLS Gen2 account in THIS resource group
//   skipRoleGrants      skip every grant (same meaning as everywhere else in admin-plane)

targetScope = 'resourceGroup'

param purviewPrincipalId string = ''
param consolePrincipalId string = ''
param storageAccountName string
param skipRoleGrants bool = false

// Built-in role definition GUIDs (global, identical in every cloud).
var storageBlobDataReaderRoleId = '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1'
var readerRoleId = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'

resource sa 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

// guid() seeds include a fixed label so a future grant of the same role to the same
// principal for a different purpose cannot collide with these names.
resource purviewStorageReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants && !empty(purviewPrincipalId)) {
  scope: sa
  name: guid(sa.id, purviewPrincipalId, storageBlobDataReaderRoleId, 'purview-scan-grants')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataReaderRoleId)
    principalId: purviewPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource consoleStorageReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants && !empty(consolePrincipalId)) {
  scope: sa
  name: guid(sa.id, consolePrincipalId, readerRoleId, 'purview-scan-grants')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRoleId)
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}
