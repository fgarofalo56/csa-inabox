// Key Vault Secrets User for a Data Factory that adf-keyvault-rbac.bicep looked up.
//
// A module of its own so that the assignment NAME can use the looked-up principal id (elsewhere BCP120).
// The name is then the one adf-keyvault-rbac.bicep uses when it is handed the principal id. With another
// name, Azure refuses the second grant (RoleAssignmentExists) and the deployment fails.
targetScope = 'resourceGroup'

@description('Loom Key Vault, in this module\'s resource group.')
param keyVaultName string

@description('Principal id of the Data Factory\'s system-assigned identity.')
param dataFactoryPrincipalId string

var keyVaultSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6'

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: keyVaultName
}

resource adfKvSecretsUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: keyVault
  name: guid(resourceGroup().id, keyVaultName, dataFactoryPrincipalId, keyVaultSecretsUser)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUser)
    principalId: dataFactoryPrincipalId
    principalType: 'ServicePrincipal'
    description: 'Data Factory MI: read Loom Connection secrets BY REFERENCE for auto-bound mirroring linked services (Snowflake password / private key).'
  }
}
