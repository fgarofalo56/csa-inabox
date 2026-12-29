// Event Hubs Data Sender for the adopted Data Factory on ONE spill namespace.
//
// A module of its own so that the assignment NAME can use the factory's principal id (elsewhere BCP120).
// landing-zone/eventhubs.bicep makes the same grant with the same name. With another name, Azure refuses
// the second one (RoleAssignmentExists) and the deployment fails.
targetScope = 'resourceGroup'

@description('Spill Event Hubs namespace, in this module\'s resource group.')
param namespaceName string

@description('Principal id of the Data Factory\'s system-assigned identity.')
param adfPrincipalId string

resource ns 'Microsoft.EventHub/namespaces@2024-01-01' existing = {
  name: namespaceName
}

resource spillAdfDataSenderRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: ns
  name: guid(ns.id, adfPrincipalId, '2b629674-e913-4c01-ae53-ef4638d8f975')
  properties: {
    // Azure Event Hubs Data Sender
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '2b629674-e913-4c01-ae53-ef4638d8f975')
    principalId: adfPrincipalId
    principalType: 'ServicePrincipal'
  }
}
