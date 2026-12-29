// What the security guard may do in the admin-plane group: stop apps, read the logs, pull its image.

targetScope = 'resourceGroup'

@description('Object id of the guard.')
param guardPrincipalId string

@description('Name of the registry.')
param acrName string

@description('Name of the Log Analytics workspace.')
param workspaceName string

@description('When true, skip the role definition and the grants.')
param skipRoleGrants bool = false

resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: acrName
}

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: workspaceName
}

resource stopApps 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (!skipRoleGrants) {
  name: guid(resourceGroup().id, 'loom-guard-stop-apps-v1')
  properties: {
    roleName: 'Loom Guard Stop Apps (${uniqueString(resourceGroup().id)})'
    description: 'List and stop the container apps of this resource group. Nothing else.'
    type: 'CustomRole'
    assignableScopes: [ resourceGroup().id ]
    permissions: [
      {
        actions: [
          'Microsoft.App/containerApps/read'
          'Microsoft.App/containerApps/stop/action'
        ]
      }
    ]
  }
}

resource stopGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  name: guid(resourceGroup().id, guardPrincipalId, 'loom-guard-stop-apps-v1')
  properties: {
    roleDefinitionId: stopApps.id
    principalId: guardPrincipalId
    principalType: 'ServicePrincipal'
    description: 'Loom security guard: stop the apps after an attack sign.'
  }
}

resource pull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  name: guid(acr.id, guardPrincipalId, 'acrpull')
  scope: acr
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '7f951dda-4ed3-4680-a7ca-43fe172d538d') // AcrPull
    principalId: guardPrincipalId
    principalType: 'ServicePrincipal'
  }
}

resource readLogs 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  name: guid(law.id, guardPrincipalId, 'log-analytics-reader')
  scope: law
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '73c42c96-874c-492b-b04d-ab87d138a893') // Log Analytics Reader
    principalId: guardPrincipalId
    principalType: 'ServicePrincipal'
  }
}

@description('Workspace (customer) id, for the guard\'s queries.')
output workspaceCustomerId string = law.properties.customerId
