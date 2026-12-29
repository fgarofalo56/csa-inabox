// CSA Loom — Admin Plane Key Vault Premium
// IL5: HSM-isolated (managed HSM); otherwise Premium with RBAC.
//
// FOUNDATIONAL — ALWAYS PROVISIONED (no opt-out flag, no BYO reuse).
// This vault is a hard dependency of the admin plane: it stores the MSAL
// confidential-client secret, the stable SESSION_SECRET, the Azure Maps
// subscription key, and the Loom Connections data-source credential store
// (LOOM_KEY_VAULT_URI, consumed by kv-secrets-client.ts). Because so much of
// the console signs in / encrypts sessions / resolves secrets against it, the
// deploy-readiness scan-and-choose surfaces Key Vault as "new (recommended)"
// with the disable + reuse choices intentionally NOT offered — it is never a
// `not_configured` gate on a fresh deploy. (Per .claude/rules/no-vaporware.md
// the scan only offers choices it can fully wire; cross-sub BYO-vault reuse
// would leave the secret-write child resources unwireable, so it is omitted.)

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('HSM isolated mode (IL5 only)')
param hsmIsolated bool

@description('Cloud boundary — controls sovereign diagnostic-category support. In Azure Government (GCC-High/IL5) the Key Vault diagnosticSettings resource rejects the separate categoryGroup:\'audit\' entry (supported: \'allLogs\' only), so Gov emits just \'allLogs\' — a superset that still includes the audit events.')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string = 'Commercial'

@description('Tenant ID')
param tenantId string = subscription().tenantId

@description('Admin Entra group object ID')
param adminEntraGroupId string

@description('Console UAMI principalId — granted Key Vault Secrets Officer so Loom Connections can write source-credential secrets. Empty skips the grant.')
param consolePrincipalId string = ''

@description('Principal id of uami-loom-secret-reader — granted Key Vault Secrets User (read) so Container Apps can resolve the keyVaultUrl secrets of catalog MCP servers and hosted apps. Attached to them with lifecycle None only, so their code cannot use it. Empty skips the grant.')
param secretReaderPrincipalId string = ''

@description('Grant the Console UAMI "Key Vault Crypto Service Encryption User" so it can list keys and act as the storage account encryption identity for Customer-Managed Keys (F14). Off by default.')
param consolePrincipalNeedsCmkRole bool = false

@description('Skip role-assignment grants — set true when re-provisioning an environment that already has the grants, to avoid RoleAssignmentExists.')
param skipRoleGrants bool = false

@description('B9 — enable Key Vault purge protection. Required in Gov/prod (Gov boundaries keep it on): irreversible + blocks name reuse for 90 days, which is the compliance-desired posture. Disabled in commercial/test so a teardown can `az keyvault purge` the vault and let a redeploy reclaim the SAME name in the SAME resource group. main.bicep derives this from the deployment boundary (Commercial → purgeable). Passed to the resource as null (never false) when off, so an EXISTING purge-protected vault is never asked to downgrade — that is irreversible and ARM would reject it.')
param enablePurgeProtection bool = true

@allowed(['default', 'recover'])
@description('B9 — Key Vault create mode. "recover" re-attaches this deployment to a SOFT-DELETED vault of the same name instead of colliding on it — the reconcile path for a Gov/prod redeploy into a resource group whose vault was soft-deleted (purge protection prevented a purge). "default" provisions a fresh vault. Left at "default" for normal deploys; set "recover" only when redeploying over a known soft-deleted vault of this exact name.')
param createMode string = 'default'

@description('Private endpoints subnet ID')
param privateEndpointSubnetId string

@description('Private DNS zone ID for vault')
param privateDnsZoneVaultId string

@description('Log Analytics workspace ID for diagnostic settings')
param workspaceId string

@description('Compliance tags')
param complianceTags object

@description('Built-in MCP server shared API key secret name. Empty skips the secret. The Console loads this secret (via the MCP UAMI) to register the built-in MCP endpoint.')
param builtinMcpApiKeySecretName string = ''

@description('Built-in MCP server shared API key value (deterministic GUID from the orchestrator). Written as a KV secret so the Console can resolve it over the private endpoint.')
@secure()
param builtinMcpApiKey string = ''

@description('loom-risingwave UAMI principalId — granted "Key Vault Secrets User" so the streaming engine can resolve its MANDATORY Postgres-wire root password via an ACA keyVaultUrl secretRef at revision start. Empty skips the grant. This grant is what keeps the credential OUT of reach of the code-execution apps (loom-script-runner / loom-udf-runtime) that share the Container Apps environment: they hold no role on this vault, and a Container Apps environment gives every app a pod IP in the SAME infrastructure subnet, so no CIDR rule could have separated them.')
param risingwavePrincipalId string = ''

@description('KV secret name holding the loom-risingwave Postgres-wire root password. Empty skips the secret (the streaming tier is then either not deployed, or deployed with the @secure() inline parameter instead).')
param risingwaveRootPasswordSecretName string = ''

@description('The loom-risingwave root password (UNPREDICTABLE, derived by the orchestrator from loomGeneratedSecretSeed = newGuid()). @secure() so ARM redacts it from deployment history, outputs and logs. Written here so BOTH the engine and the Console resolve the same value through a Key-Vault-backed Container Apps secretRef instead of a plain env literal.')
@secure()
param risingwaveRootPassword string = ''

@description('loom-redis-oss UAMI principalId (#2642) — granted "Key Vault Secrets User" so the sovereign Valkey cache can resolve its MANDATORY `requirepass` value via an ACA keyVaultUrl secretRef at revision start. Empty skips the grant. Exactly the boundary that keeps the cache credential away from the code-execution apps (loom-script-runner / loom-udf-runtime) that share the Container Apps environment: they hold no role on this vault, and every app in a CAE draws its pod IP from the SAME infrastructure subnet, so no CIDR rule could have separated them.')
param redisOssPrincipalId string = ''

@description('KV secret name holding the loom-redis-oss Valkey `requirepass` value (#2642). Empty skips the secret (the sovereign OSS cache is then either not deployed, or deployed with the module\'s @secure() inline parameter instead).')
param redisOssPasswordSecretName string = ''

@description('The loom-redis-oss `requirepass` value (UNPREDICTABLE, derived by the orchestrator from loomGeneratedSecretSeed = newGuid()). @secure() so ARM redacts it from deployment history, outputs and logs. Written here so BOTH the cache and the Console resolve the same value through a Key-Vault-backed Container Apps secretRef instead of a plain env literal.')
@secure()
param redisOssPassword string = ''

@description('Changes the generated vault name. Use it when the default name is held by a soft-deleted, purge-protected vault that must not be recovered. Empty keeps the default name.')
param nameSalt string = ''

var kvName = take('kv-loom-${empty(nameSalt) ? uniqueString(resourceGroup().id) : uniqueString(resourceGroup().id, nameSalt)}', 24)

resource keyVault 'Microsoft.KeyVault/vaults@2024-11-01' = {
  name: kvName
  location: location
  tags: complianceTags
  properties: {
    createMode: createMode
    sku: {
      family: 'A'
      name: 'premium'
    }
    tenantId: tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    // B9 — off in commercial/test so teardown can purge + redeploy reclaims the
    // name; on in Gov/prod. null (not false) when off so an existing protected
    // vault is never asked to make the irreversible true→false downgrade.
    enablePurgeProtection: enablePurgeProtection ? true : null
    publicNetworkAccess: 'Disabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Deny'
    }
  }
}

// Admin group gets Key Vault Administrator role
var keyVaultAdministratorRoleId = '00482a5a-887f-4fb3-b363-3b7fe8e74483'

// Role assignment skipped when adminEntraGroupId not configured —
// operator runs `scripts/csa-loom/grant-admin-kv-access.sh` post-
// deploy once they've identified the admin group.
resource adminKvRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(adminEntraGroupId) && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, adminEntraGroupId, keyVaultAdministratorRoleId)
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', keyVaultAdministratorRoleId)
    principalId: adminEntraGroupId
    principalType: 'Group'
  }
}

// Console UAMI gets Key Vault Secrets Officer (set/get/delete secrets) so Loom
// Connections can store data-source credentials. Role: b86a8fe4-44ce-4948-aee5-eccb2c155cd7.
resource consoleKvSecretsRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, consolePrincipalId, 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// uami-loom-secret-reader gets "Key Vault Secrets User" (read secret values) so
// catalog-deployed MCP server Container Apps can resolve their per-field secrets
// (GITHUB_PERSONAL_ACCESS_TOKEN, GRAFANA_API_KEY, …) at runtime via the ACA
// keyVaultUrl secretRef. Role: 4633458b-17de-408a-b874-0445c86b69e6 — built-in,
// global GUID (all clouds). The Console UAMI writes those secrets (Secrets
// Officer above); this identity only reads them.
resource mcpKvSecretsUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(secretReaderPrincipalId) && !skipRoleGrants) {
  scope: keyVault
  // Two switched-off grants of one role would share a name, and ARM then rejects the template, so an empty
  // principal is replaced by a label. The name of a grant that is deployed does not change.
  name: guid(keyVault.id, empty(secretReaderPrincipalId) ? 'secretReaderPrincipalId' : secretReaderPrincipalId, '4633458b-17de-408a-b874-0445c86b69e6')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
    principalId: secretReaderPrincipalId
    principalType: 'ServicePrincipal'
    description: 'Container Apps secret resolver: read secrets for catalog MCP servers and hosted apps.'
  }
}

// Console UAMI gets "Key Vault Certificate User" (read certificate objects +
// their secret material) so the eventstream MQTT/Kafka mTLS cert pickers can
// list CA + client certificates and the connector can read them at connect/
// preview time. Role: db79e9a7-68ee-4b58-9aeb-b90e7c24fcba — built-in, global
// GUID (all clouds). Read by kv-secrets-client.listKeyVaultCertificates().
resource consoleKvCertUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, consolePrincipalId, 'db79e9a7-68ee-4b58-9aeb-b90e7c24fcba')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', 'db79e9a7-68ee-4b58-9aeb-b90e7c24fcba')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
    description: 'Console UAMI: read Key Vault certificates for eventstream MQTT/Kafka mTLS connections.'
  }
}

// Console UAMI gets "Key Vault Crypto Service Encryption User" (F14 Customer-
// Managed Keys). This single role both lets the BFF list keys/versions
// (keys/read) for the bind wizard AND lets the backing storage account use the
// key as its encryption identity (wrap/unwrap). Role:
// e147488a-f6f5-4113-8e2d-b22465e65bf6 — built-in, global GUID (all clouds).
resource consoleKvCmkRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && consolePrincipalNeedsCmkRole && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, consolePrincipalId, 'e147488a-f6f5-4113-8e2d-b22465e65bf6')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', 'e147488a-f6f5-4113-8e2d-b22465e65bf6')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
    description: 'Console UAMI: list keys + act as storage CMK encryption identity (F14 Customer-Managed Keys).'
  }
}

// Private endpoint
resource pe 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: 'pe-${kvName}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'kv-link'
        properties: {
          privateLinkServiceId: keyVault.id
          groupIds: ['vault']
        }
      }
    ]
  }
}

resource peDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: pe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'kv-zone'
        properties: { privateDnsZoneId: privateDnsZoneVaultId }
      }
    ]
  }
}

// =====================================================================
// HSM-isolated mode (IL5) — also deploy a managed HSM
// =====================================================================

resource hsm 'Microsoft.KeyVault/managedHSMs@2024-11-01' = if (hsmIsolated && !empty(adminEntraGroupId)) {
  name: take('hsm-loom-${uniqueString(resourceGroup().id)}', 24)
  location: location
  tags: complianceTags
  sku: {
    family: 'B'
    name: 'Standard_B1'
  }
  properties: {
    tenantId: tenantId
    initialAdminObjectIds: [adminEntraGroupId]
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Disabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Deny'
    }
  }
}

// =====================================================================
// Outputs
// =====================================================================

// Diagnostic log categoryGroups — boundary-aware. Commercial/GCC keep both
// 'allLogs' and the explicit 'audit' group; Azure Government (GCC-High/IL5)
// rejects a separate 'audit' entry on Key Vault diagnosticSettings ("CategoryGroup:
// 'audit' is not supported, supported ones are: 'allLogs'"), so Gov emits only
// 'allLogs', which is a superset that already carries the audit events.
var kvDiagLogs = (boundary == 'GCC-High' || boundary == 'IL5') ? [
  { categoryGroup: 'allLogs', enabled: true }
] : [
  { categoryGroup: 'allLogs', enabled: true }
  { categoryGroup: 'audit', enabled: true }
]

// Diagnostic settings → standardized Loom LAW
resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: keyVault
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: kvDiagLogs
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

resource diagHsm 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (hsmIsolated) {
  scope: hsm
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: kvDiagLogs
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

// Built-in MCP shared API key — written so the Console can resolve it over the
// private endpoint (the MCP UAMI holds Key Vault Secrets User, granted above).
// Declared as a child of the keyVault symbol so the name is start-calculable.
resource builtinMcpKeySecret 'Microsoft.KeyVault/vaults/secrets@2024-11-01' = if (!empty(builtinMcpApiKeySecretName)) {
  parent: keyVault
  name: empty(builtinMcpApiKeySecretName) ? 'placeholder' : builtinMcpApiKeySecretName
  properties: {
    value: builtinMcpApiKey
  }
}

// loom-risingwave streaming engine — MANDATORY Postgres-wire root password.
// RisingWave's built-in `root` superuser has NO password upstream, so the engine
// image now refuses to start without one (apps/loom-risingwave/scripts/entrypoint.sh).
// The secret is written here, and BOTH the engine and the Console bind it as a
// Key-Vault-backed Container Apps secretRef — the value never becomes an env
// literal on either app.
//
// CREATE ONLY. The orchestrator derives a new value on every deploy (newGuid()
// seed), and both references are versionless, so a new secret version makes
// Container Apps restart the engine, which empties it. @onlyIfNotExists() has
// ARM leave an existing secret alone. It is a control-plane check, so the vault
// firewall does not apply and no workflow has to read anything first.
@onlyIfNotExists()
resource risingwaveRootPasswordSecret 'Microsoft.KeyVault/vaults/secrets@2024-11-01' = if (!empty(risingwaveRootPasswordSecretName)) {
  parent: keyVault
  name: empty(risingwaveRootPasswordSecretName) ? 'placeholder-risingwave' : risingwaveRootPasswordSecretName
  properties: {
    value: risingwaveRootPassword
  }
}

// loom-risingwave UAMI gets "Key Vault Secrets User" (read secret values) so the
// engine's revision can resolve the password above. Role 4633458b-… is built-in
// and a global GUID (all clouds). Deliberately NOT granted to any other
// workload identity: this is the boundary that keeps loom-script-runner and
// loom-udf-runtime — which share the Container Apps environment and execute
// user-supplied code — out of the streaming database.
resource risingwaveKvSecretsUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(risingwavePrincipalId) && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, empty(risingwavePrincipalId) ? 'risingwavePrincipalId' : risingwavePrincipalId, '4633458b-17de-408a-b874-0445c86b69e6')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
    principalId: risingwavePrincipalId
    principalType: 'ServicePrincipal'
    description: 'loom-risingwave UAMI: read its own Postgres-wire root password at revision start.'
  }
}

// loom-redis-oss (#2642) — the sovereign Valkey cache's MANDATORY `requirepass`
// value. Valkey, like Redis, ships with NO authentication, so the module's
// entrypoint refuses to bind its port without one (fail closed). The secret is
// written here, and BOTH the cache and the Console bind it as a Key-Vault-backed
// Container Apps secretRef — the value never becomes an env literal on either.
//
// CREATE ONLY, for the same reason as the RisingWave secret above: a new value on
// every deploy left the cache and the Console holding different passwords until
// both had restarted (Gov, 2026-12-29: WRONGPASS).
@onlyIfNotExists()
resource redisOssPasswordSecret 'Microsoft.KeyVault/vaults/secrets@2024-11-01' = if (!empty(redisOssPasswordSecretName)) {
  parent: keyVault
  name: empty(redisOssPasswordSecretName) ? 'placeholder-redis-oss' : redisOssPasswordSecretName
  properties: {
    value: redisOssPassword
  }
}

// loom-redis-oss UAMI gets "Key Vault Secrets User" (read secret values) so the
// cache's revision can resolve the password above. Role 4633458b-… is built-in
// and a global GUID (all clouds). Same deliberate narrowness as the risingwave
// grant directly above: it is the ONLY thing standing between the shared cache
// and the code-execution apps that share its Container Apps environment.
resource redisOssKvSecretsUserRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(redisOssPrincipalId) && !skipRoleGrants) {
  scope: keyVault
  name: guid(keyVault.id, empty(redisOssPrincipalId) ? 'redisOssPrincipalId' : redisOssPrincipalId, '4633458b-17de-408a-b874-0445c86b69e6')
  properties: {
    roleDefinitionId: resourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')
    principalId: redisOssPrincipalId
    principalType: 'ServicePrincipal'
    description: 'loom-redis-oss UAMI: read its own Valkey requirepass value at revision start.'
  }
}

output keyVaultId string = keyVault.id
output keyVaultName string = keyVault.name
output keyVaultUri string = keyVault.properties.vaultUri
output managedHsmId string = hsmIsolated ? hsm.id : ''
