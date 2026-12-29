// Lets the security guard take roles away from Loom's own identities, anywhere in the
// subscription. The condition is the limit: it cannot remove the role of anyone else, and it
// cannot give a role to anyone.

targetScope = 'subscription'

@description('Object id of the guard.')
param guardPrincipalId string

@description('Object ids of Loom\'s own identities, comma-separated.')
param watchedPrincipalIds string

@description('When true, skip the role definition and the grant.')
param skipRoleGrants bool = false

var watched = join(split(watchedPrincipalIds, ','), ', ')

resource removeRoles 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (!skipRoleGrants) {
  name: guid(subscription().id, 'loom-guard-remove-roles-v1')
  properties: {
    roleName: 'Loom Guard Remove Roles (${uniqueString(subscription().id)})'
    description: 'Read and delete role assignments. Assign it only with a condition that names the identities.'
    type: 'CustomRole'
    assignableScopes: [ subscription().id ]
    permissions: [
      {
        actions: [
          'Microsoft.Authorization/roleAssignments/read'
          'Microsoft.Authorization/roleAssignments/delete'
        ]
      }
    ]
  }
}

resource grant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!skipRoleGrants) {
  name: guid(subscription().id, guardPrincipalId, 'loom-guard-remove-roles-v1')
  properties: {
    roleDefinitionId: removeRoles.id
    principalId: guardPrincipalId
    principalType: 'ServicePrincipal'
    description: 'Loom security guard: remove the roles of a Loom identity after an attack sign.'
    conditionVersion: '2.0'
    condition: '((!(ActionMatches{\'Microsoft.Authorization/roleAssignments/delete\'})) OR (@Resource[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${watched}}))'
  }
}
