// CSA Loom - Cognitive Services OpenAI User grant for the APIM AI-gateway identity (WB1, #4442)
//
// The AI-gateway API policy re-authenticates to Azure OpenAI with
// `authentication-managed-identity`, i.e. as the APIM service's SYSTEM-ASSIGNED
// identity (apim.bicep aoaiApiPolicyXml). Without inference rights on the account
// every routed call returns 401/403, and the console does NOT fall back on an HTTP
// status, so routing ON without this grant breaks Copilot.
//
// Granted here, on the Loom-provisioned AOAI / AIServices account, as
// "Cognitive Services OpenAI User" (inference-only; the same role and pattern as
// aoai-spark-rbac.bicep and the console UAMI grant in ai-foundry.bicep).
//
// NOT granted here: BYO pool members (aoaiApimExtraEndpoints) and an existing
// account in another resource group - those stay a documented operator gate (#5536).

targetScope = 'resourceGroup'

@description('Name of the Loom AOAI (AIServices) account the gateway pool targets, in THIS resource group. Empty skips the grant.')
param aiServicesAccountName string

@description('APIM system-assigned identity principalId (apim.bicep output apimManagedIdentityPrincipalId). Empty skips the grant.')
param apimPrincipalId string

@description('When true, skip the role grant (re-deploy where RBAC already exists or the deployer lacks User Access Administrator).')
param skipRoleGrants bool = false

var openAiUserRoleId = '5e0bd9bd-7b93-4f28-af87-19fc36ad61bd'

resource aiServices 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {
  name: aiServicesAccountName
}

resource apimOpenAiUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(aiServicesAccountName) && !empty(apimPrincipalId) && !skipRoleGrants) {
  scope: aiServices
  name: guid(aiServices.id, apimPrincipalId, openAiUserRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', openAiUserRoleId)
    principalId: apimPrincipalId
    principalType: 'ServicePrincipal'
  }
}
