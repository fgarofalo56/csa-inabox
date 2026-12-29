// CSA Loom — Admin Plane managed identities
// User-Assigned Managed Identities for each app + Setup Orchestrator.
// All apps use UAMI; no client secrets stored anywhere.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Compliance tags')
param complianceTags object

// =====================================================================
// One UAMI per app component
// =====================================================================

resource uamiConsole 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-console-${location}'
  location: location
  tags: complianceTags
}

resource uamiMcp 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-mcp-${location}'
  location: location
  tags: complianceTags
}

// Hosted Loom Apps run code that a user wrote. Their identity pulls their image and
// holds what a user attaches to an app. NEVER grant it the Loom key vault.
resource uamiApps 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-apps-${location}'
  location: location
  tags: complianceTags
}

// ---- Identities of services that run code a USER wrote ----
// Code in a container can use every identity attached to it (unless its
// identitySettings lifecycle is 'None'). So these services never get the Console
// identity or any other platform identity: scripts/ci/check-user-code-identity.mjs.
// User data functions (loom-udf-runtime). Holds NO role: a role added here is given
// to every user who can write a function.
resource uamiFunctions 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-functions-${location}'
  location: location
  tags: complianceTags
}

// dbt and transformation projects: AcrPull, the lake grant of the transform runner,
// and database roles in the dedicated SQL pool. No Azure management role.
resource uamiRunner 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-runner-${location}'
  location: location
  tags: complianceTags
}

// Spark sessions and jobs: a notebook cell acts as the identity that submits it. Holds
// Synapse Compute Operator and data access to the lake. No Azure management or vault role.
resource uamiSpark 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-spark-${location}'
  location: location
  tags: complianceTags
}

// Airflow DAGs: AcrPull only.
resource uamiAirflow 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-airflow-${location}'
  location: location
  tags: complianceTags
}

// DuckDB (user SQL): AcrPull and read access to the lake.
resource uamiQuery 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-query-${location}'
  location: location
  tags: complianceTags
}

// Reads the Loom key vault so that Container Apps can resolve keyVaultUrl secrets of
// hosted apps and catalog MCP servers. ALWAYS attached with lifecycle 'None': the
// platform uses it, code in the container cannot.
resource uamiSecretReader 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-secret-reader-${location}'
  location: location
  tags: complianceTags
}

resource uamiMcpBridge 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-mcp-bridge-${location}'
  location: location
  tags: complianceTags
}

resource uamiOrchestrator 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-orchestrator-${location}'
  location: location
  tags: complianceTags
}

resource uamiCopilot 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-copilot-${location}'
  location: location
  tags: complianceTags
}

resource uamiActivator 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-activator-${location}'
  location: location
  tags: complianceTags
}

resource uamiMirroring 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-mirroring-${location}'
  location: location
  tags: complianceTags
}

resource uamiDirectLake 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-direct-lake-${location}'
  location: location
  tags: complianceTags
}

// MAF orchestration tier (GCC-High / IL5). Calls Gov AOAI direct; needs
// Cognitive Services OpenAI User on the AOAI account (granted in main.bicep)
// + ACR pull. Distinct identity so the AOAI grant is scoped to the MAF tier.
resource uamiMaf 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' = {
  name: 'uami-loom-maf-${location}'
  location: location
  tags: complianceTags
}

// =====================================================================
// Outputs
// =====================================================================

@description('Object ids of every identity above, comma-separated. The security guard watches them. Add a new identity here.')
output allPrincipalIds string = join([
  uamiConsole.properties.principalId
  uamiMcp.properties.principalId
  uamiApps.properties.principalId
  uamiFunctions.properties.principalId
  uamiRunner.properties.principalId
  uamiSpark.properties.principalId
  uamiAirflow.properties.principalId
  uamiQuery.properties.principalId
  uamiSecretReader.properties.principalId
  uamiMcpBridge.properties.principalId
  uamiOrchestrator.properties.principalId
  uamiCopilot.properties.principalId
  uamiActivator.properties.principalId
  uamiMirroring.properties.principalId
  uamiDirectLake.properties.principalId
  uamiMaf.properties.principalId
], ',')

output uamiConsoleId string = uamiConsole.id
output uamiConsoleClientId string = uamiConsole.properties.clientId
output uamiConsolePrincipalId string = uamiConsole.properties.principalId
output uamiConsoleName string = uamiConsole.name

output uamiMcpId string = uamiMcp.id
output uamiMcpClientId string = uamiMcp.properties.clientId
output uamiMcpPrincipalId string = uamiMcp.properties.principalId

output uamiAppsId string = uamiApps.id
output uamiAppsPrincipalId string = uamiApps.properties.principalId

output uamiFunctionsId string = uamiFunctions.id
output uamiFunctionsClientId string = uamiFunctions.properties.clientId
output uamiFunctionsPrincipalId string = uamiFunctions.properties.principalId

output uamiRunnerId string = uamiRunner.id
output uamiRunnerClientId string = uamiRunner.properties.clientId
output uamiRunnerPrincipalId string = uamiRunner.properties.principalId

output uamiAirflowId string = uamiAirflow.id
output uamiAirflowClientId string = uamiAirflow.properties.clientId
output uamiAirflowPrincipalId string = uamiAirflow.properties.principalId

output uamiSecretReaderId string = uamiSecretReader.id
output uamiSecretReaderClientId string = uamiSecretReader.properties.clientId
output uamiSecretReaderPrincipalId string = uamiSecretReader.properties.principalId

output uamiSparkId string = uamiSpark.id
output uamiSparkClientId string = uamiSpark.properties.clientId
output uamiSparkPrincipalId string = uamiSpark.properties.principalId

output uamiQueryId string = uamiQuery.id
output uamiQueryPrincipalId string = uamiQuery.properties.principalId

output uamiRunnerName string = uamiRunner.name

output uamiMcpBridgeId string = uamiMcpBridge.id
output uamiMcpBridgeClientId string = uamiMcpBridge.properties.clientId
output uamiMcpBridgePrincipalId string = uamiMcpBridge.properties.principalId

output uamiOrchestratorId string = uamiOrchestrator.id
output uamiOrchestratorClientId string = uamiOrchestrator.properties.clientId
output uamiOrchestratorPrincipalId string = uamiOrchestrator.properties.principalId

output uamiCopilotId string = uamiCopilot.id
output uamiCopilotClientId string = uamiCopilot.properties.clientId
output uamiCopilotPrincipalId string = uamiCopilot.properties.principalId

output uamiActivatorId string = uamiActivator.id
output uamiActivatorClientId string = uamiActivator.properties.clientId
output uamiActivatorPrincipalId string = uamiActivator.properties.principalId

output uamiMirroringId string = uamiMirroring.id
output uamiMirroringClientId string = uamiMirroring.properties.clientId
output uamiMirroringPrincipalId string = uamiMirroring.properties.principalId

output uamiDirectLakeId string = uamiDirectLake.id
output uamiDirectLakeClientId string = uamiDirectLake.properties.clientId
output uamiDirectLakePrincipalId string = uamiDirectLake.properties.principalId

output uamiMafId string = uamiMaf.id
output uamiMafClientId string = uamiMaf.properties.clientId
output uamiMafPrincipalId string = uamiMaf.properties.principalId
