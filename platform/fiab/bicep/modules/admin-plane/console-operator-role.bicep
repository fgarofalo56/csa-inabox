// CSA Loom — the management role of the Console identity on ONE resource group.
//
// It replaces the built-in Contributor. The Console creates and scales resources, so it
// needs broad write access in Loom's own groups. It does not need what Contributor adds and
// an intruder uses: reading keys and secrets of every resource, entering containers,
// attaching identities, changing a key vault, or deleting the logs.
//
// A subtraction (notActions) is no deny: another role on the same scope adds the action
// back. So the Console gets this role and never Contributor (check-user-code-identity.mjs).

targetScope = 'resourceGroup'

@description('Console UAMI principalId. Empty skips the grant.')
param consolePrincipalId string

@description('Why the Console holds the role on this group. Part of the assignment name.')
param purpose string

@description('When true, skip the role definition and the grant.')
param skipRoleGrants bool = false

var active = !empty(consolePrincipalId) && !skipRoleGrants

resource role 'Microsoft.Authorization/roleDefinitions@2022-04-01' = if (active) {
  name: guid(resourceGroup().id, 'loom-console-operator-v1')
  properties: {
    roleName: 'Loom Console Operator (${uniqueString(resourceGroup().id)})'
    description: 'Create, change and scale Loom resources in this resource group. No keys, secrets, container access, identity attachment, role or vault changes, and no deleting of logs.'
    type: 'CustomRole'
    assignableScopes: [ resourceGroup().id ]
    permissions: [
      {
        actions: [ '*' ]
        notActions: [
          // What Contributor excludes too.
          'Microsoft.Authorization/*/Delete'
          'Microsoft.Authorization/*/Write'
          'Microsoft.Authorization/elevateAccess/Action'
          // Keys and secrets of any resource.
          '*/listKeys/action'
          '*/listSecrets/action'
          '*/listConnectionStrings/action'
          '*/listCredentials/action'
          '*/listAccountSas/action'
          '*/listServiceSas/action'
          '*/regenerateKey/action'
          // The same power under the names other services use.
          '*/listAdminKeys/action'
          '*/listQueryKeys/action'
          '*/listAuthKeys/action'
          '*/readonlykeys/action'
          '*/regenerateKeys/action'
          '*/regenerateAdminKey/action'
          '*/regenerateAuthKey/action'
          '*/regenerateCredential/action'
          '*/config/list/action'
          '*/publishxml/action'
          // A shell in a container, with that container's identity.
          'Microsoft.App/containerApps/getAuthToken/action'
          // Attaching an identity gives its power to the code that gets it.
          // mcp-catalog-rbac.bicep allows the two that hosted apps and MCP servers need.
          'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action'
          'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write'
          // The platform vault.
          'Microsoft.KeyVault/vaults/write'
          'Microsoft.KeyVault/vaults/delete'
          'Microsoft.KeyVault/vaults/accessPolicies/write'
          'Microsoft.KeyVault/locations/deletedVaults/purge/action'
          // The evidence.
          'Microsoft.Insights/diagnosticSettings/delete'
          'Microsoft.OperationalInsights/workspaces/delete'
          'Microsoft.OperationalInsights/workspaces/purge/action'
        ]
      }
    ]
  }
}

resource grant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (active) {
  name: guid(resourceGroup().id, consolePrincipalId, purpose, 'loom-console-operator-v1')
  properties: {
    roleDefinitionId: role.id
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
    description: 'Loom Console: ${purpose}.'
  }
}
