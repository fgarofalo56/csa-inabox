// CSA Loom — admin-plane/airflow.bicep
// Day-one OSS Apache Airflow host on Azure Container Apps (rel-T86).
//
// Azure-native, NO-FABRIC parity for the Loom `airflow-job` item. Microsoft
// Fabric ships "Apache Airflow job" and Azure Data Factory ships "Workflow
// Orchestration Manager" — both are managed Apache Airflow. Loom provides the
// SAME managed-Airflow experience WITHOUT a Fabric capacity or an ADF WOM
// environment by running the upstream OSS `apache/airflow` image here:
//
//   • webserver container  — serves the Airflow UI + the stable REST API
//     (/api/v1/dags, dagRuns, taskInstances) the Loom BFF proxies. Also runs
//     the one-time `airflow db migrate` + admin-user create on boot (the
//     official image entrypoint honours _AIRFLOW_DB_MIGRATE / _AIRFLOW_WWW_USER_*).
//   • scheduler container  — schedules + executes DAGs (LocalExecutor). Shares
//     the metadata DB + the DAG/logs file shares with the webserver.
//   • Azure Database for PostgreSQL Flexible Server — the Airflow metadata DB
//     (SQLite is single-process only; a webserver+scheduler split needs a real
//     concurrent DB, exactly as WOM/Fabric use a managed store behind Airflow).
//   • Azure Files DAG + logs shares — mounted into BOTH containers at
//     /opt/airflow/dags and /opt/airflow/logs. Operators drop DAG .py files in
//     the `dags` share (WOM's "provide your DAGs in Blob Storage" equivalent);
//     an empty share is a real, healthy Airflow that returns an empty DAG list.
//
// The Console reaches the webserver over the CAE VNet (internal ingress only —
// NEVER public) and authenticates with HTTP Basic auth (WOM's "Basic
// authentication" mode). LOOM_AIRFLOW_ENDPOINT / _USERNAME / _PASSWORD are
// wired to the Console app env in admin-plane/main.bicep; when unset the
// airflow-job editor renders its full surface + an honest MessageBar naming
// this module (per no-vaporware.md / no-fabric-dependency.md). BYO webserver
// stays an opt-in alternative (a per-item webserver URL overrides this host).
//
// DAG/LOG STORAGE: a DEDICATED account holding only DAG source + task logs,
// mounted with the Container Apps environment's managed identity over a `file`
// private endpoint (#5764). The earlier shared-key mount could not work here:
// the tenant policy forces allowSharedKeyAccess=false and disables public
// network access on every storage account. Entra still gates the Postgres
// metadata DB and the webserver API.
//
// Grounding: Microsoft Learn "How does Azure Data Factory Workflow
// Orchestration Manager work?" + "What is an Apache Airflow job?" (Fabric) +
// Apache Airflow stable REST API reference. Parity doc: docs/fiab/parity/airflow.md.

targetScope = 'resourceGroup'

@description('Primary region.')
param location string = resourceGroup().location

@description('Container Apps Environment (managed environment) resource ID — the Console CAE. The Airflow host runs here so the Console reaches it over the VNet.')
param caeId string

@description('Resource ID of uami-loom-airflow (DAGs are user code: never a platform identity) — attached to the Airflow host so in-DAG Azure operators can auth via managed identity (AZURE_CLIENT_ID) and, when a mirrored image tag is used, pull it from ACR.')
param uamiId string

@description('Client ID of uami-loom-airflow — injected as AZURE_CLIENT_ID for managed-identity auth from DAGs.')
param uamiClientId string

@description('Estate ACR login server (e.g. <name>.azurecr.io) the Airflow image is pulled from. The deploy workflow (full-app-deploy-commercial.yml / gov-provision-dataplane-images.yml) mirrors the upstream image into THIS registry with `az acr import`, and the host pulls the mirrored copy via uami-loom-airflow — NO public-registry egress on any shipped lane. REQUIRED: the admin-plane call site always supplies registry.outputs.acrLoginServer, so the effective image is always <acrLoginServer>/<airflowImage>.')
param acrLoginServer string

@description('Apache Airflow container image REPOSITORY:TAG (no registry host), mirrored UNCHANGED into the estate ACR. The upstream Docker Hub coordinate is recorded here as the mirror source-of-truth AND the LIC0 licence record (github.com/apache/airflow = Apache-2.0); the EFFECTIVE pull is always <acrLoginServer>/<this> — never docker.io. Bump this to re-point the mirror; the workflow imports exactly this ref.')
param airflowImage string = 'apache/airflow:2.10.5-python3.12'

// EFFECTIVE image ref: the estate-ACR mirror, ALWAYS. Composed from the ACR
// login server + the reviewed upstream repo:tag, so the container image the
// host pulls is <acr>.azurecr.io/apache/airflow:<tag> and never a public
// registry. no-fabric-dependency.md / issue #2682 (supply-chain: no third-party
// public pull on a deploy path).
var airflowImageRef = '${acrLoginServer}/${airflowImage}'

// REVISION FORCING. Container Apps resolves a secret into a replica's environment
// when the replica STARTS; writing a new secret value does not replace a running
// revision. When the database password changed in one apply but the app template
// did not, the running revision kept the old value and retried it against the
// server until someone restarted it. This marker is a short, non-reversible
// digest of the password placed in the container env, so ANY password change
// changes the template, and the app moves to a new revision in the same apply.
// Keyed with webserverSecretKey (a loomInternalToken-derived secret) so the digest
// cannot be checked offline against a guessed password. Truncated to 8 characters: enough to notice a change, not enough to be a
// useful oracle for the password.
var credentialFingerprint = take(uniqueString(adminPassword, webserverSecretKey, 'loom-airflow-pg-credential-v1'), 8)

@description('Airflow admin (and REST Basic-auth) username the Console authenticates as.')
param adminUsername string = 'loom'

// Password: stable across redeploys (derived from loomInternalToken by the orchestrator); a change is folded into the pod template via credentialFingerprint.
@secure()
param adminPassword string

@description('Airflow webserver SECRET_KEY (session signing). Stable, seed-derived value passed as an ACA secret.')
@secure()
param webserverSecretKey string

@description('Postgres Flexible Server SKU name (Burstable B1ms is the cheapest functional size).')
param pgSkuName string = 'Standard_B1ms'

@description('Postgres compute tier.')
@allowed(['Burstable', 'GeneralPurpose', 'MemoryOptimized'])
param pgTier string = 'Burstable'

@description('Postgres storage size in GB.')
@allowed([32, 64, 128, 256, 512])
param pgStorageSizeGB int = 32

@description('App Insights connection string for the host containers.')
param appInsightsConnectionString string = ''

@description('Compliance tags applied to every resource.')
param complianceTags object = {}

@description('#5764: principal id of the Container Apps environment system-assigned identity (container-platform.bicep output caePrincipalId). The DAG/log share mounts authenticate as it; this module grants it Storage File Data SMB MI Admin on the share account.')
param caePrincipalId string

@description('#5764: private-endpoints subnet for the share account `file` private endpoint (network.bicep privateEndpointsSubnetId). The tenant policy disables public network access on the account, so without this endpoint the environment has no path to the shares. Empty = no endpoint.')
param privateEndpointsSubnetId string = ''

@description('#5764: privatelink.file.<storage suffix> zone id (network.bicep privateDnsZoneIds.file) the endpoint registers its A record in. Required when privateEndpointsSubnetId is set.')
param fileDnsZoneId string = ''

@description('Skip the role grant (redeploys where it already exists, or a deployer without User Access Administrator). Same switch as every other grant in admin-plane.')
param skipRoleGrants bool = false

@description('#5764: true = mount the DAG/log shares with the Container Apps environment managed identity (storage API 2025-01-01 + SMB OAuth + storages 2026-03-02-preview). false = the previous account-key mounts, unchanged. Set by admin-plane/main.bicep; Gov boundaries pass false until #5792.')
param acaStorageIdentityMounts bool = false

// Postgres admin login (password auth — Airflow's SQLAlchemy conn is password-based;
// Entra-token auth can't be refreshed inside the long-lived scheduler process).
var pgAdminLogin = 'loomairflow'
var pgServerName = take('psql-loom-airflow-${uniqueString(resourceGroup().id)}', 63)
var pgDatabaseName = 'airflow'
var storageAccountName = take('stloomaf${uniqueString(resourceGroup().id)}', 24)
var caeName = last(split(caeId, '/'))
var dagsShareName = 'dags'
var logsShareName = 'logs'
var dagsStorageLink = 'airflowdags'
var logsStorageLink = 'airflowlogs'

// ── Metadata DB: Azure Database for PostgreSQL Flexible Server ────────────────
// true = private endpoint + public access Disabled; needs privateEndpointsSubnetId + postgresPrivateDnsZoneId.
param privateEndpointsEnabled bool = true

// The hub's single privatelink.postgres zone (never created here; see ZONE-COLLISION CONTRACT in admin-plane/main.bicep).
param postgresPrivateDnsZoneId string = ''

var effectivePublicNetworkAccess = privateEndpointsEnabled ? 'Disabled' : 'Enabled'

// Estate Power (#5099 phase B): the Container Apps that connect to this server. Estate
// Power stops a flexible server ONLY when every app named here is itself being paused.
// loom-airflow is on the never-pause list (LocalExecutor scheduler is a minReplicas-1
// singleton; pausing it silently stops every cron DAG), so this server is never stopped.
// Tag only; no behavioural change to the deployment.
@description('Estate Power consumers tag (loom-estate-pause-consumers): comma-separated Container App names that use this server. Absent/empty means "consumers unknown" and the server is never stopped; the literal value none certifies no running app uses it.')
param estatePauseConsumers string = 'loom-airflow'

resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: pgServerName
  location: location
  tags: union(complianceTags, { 'loom-estate-pause-consumers': estatePauseConsumers })
  sku: {
    name: pgSkuName
    tier: pgTier
  }
  properties: {
    version: '16'
    administratorLogin: pgAdminLogin
    administratorLoginPassword: adminPassword
    storage: {
      storageSizeGB: pgStorageSizeGB
    }
    authConfig: {
      activeDirectoryAuth: 'Disabled'
      passwordAuth: 'Enabled'
    }
    network: {
      publicNetworkAccess: effectivePublicNetworkAccess
    }
    highAvailability: {
      mode: 'Disabled'
    }
  }
}

// Allow Azure-internal services (the CAE's egress) to reach the server. Declared
// only on the public-access path (privateEndpointsEnabled=false). When private the
// server has public access Disabled and this rule is not declared. An incremental
// deploy never deletes a rule an earlier deploy created, so on a server that
// predates the private endpoint the old rule stays, inert while public access is
// Disabled.
resource pgFwAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = if (!privateEndpointsEnabled) {
  parent: pg
  name: 'AllowAllAzureServicesAndResourcesWithinAzureIps'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

// Private endpoint for the metadata DB: same shape as the DuckLake catalog store
// (data-plane/ducklake-catalog-postgres.bicep). An existing public-access flexible
// server takes a private endpoint in place, with no recreate.
var pgPrivateActive = privateEndpointsEnabled && !empty(privateEndpointsSubnetId) && !empty(postgresPrivateDnsZoneId)

resource pgPe 'Microsoft.Network/privateEndpoints@2024-05-01' = if (pgPrivateActive) {
  name: 'pe-${pgServerName}'
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointsSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'loom-airflow-pg'
        properties: {
          privateLinkServiceId: pg.id
          groupIds: ['postgresqlServer']
        }
      }
    ]
  }
}

resource pgPeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (pgPrivateActive) {
  parent: pgPe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'postgres-zone', properties: { privateDnsZoneId: postgresPrivateDnsZoneId } }
    ]
  }
}

resource pgDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: pg
  name: pgDatabaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

// ── DAG + logs storage: dedicated account (managed-identity SMB mount) ────────
// #5764: the key-based mount never worked on the estate. The tenant's MCAPS
// policy forces allowSharedKeyAccess=false (StorageAccount_DisableLocalAuth_Modify)
// and publicNetworkAccess=Disabled (StorageAccount_PublicNetwork_Modify), and
// loom-airflow logged 7,494 "mount error(13): Permission denied" per container.
// The mount now authenticates with the Container Apps environment's identity
// (Learn "Use storage mounts in Azure Container Apps", ARM tab) and reaches the
// account over the `file` private endpoint below.
// #5764 BOUNDARY GATE: the key-auth twin is origin/main's account, deployed
// where acaStorageIdentityMounts is false (GCC, IL5 and DoD until #5792). Same name; one of
// the two deploys.
resource storageKeyAuth 'Microsoft.Storage/storageAccounts@2024-01-01' = if (!acaStorageIdentityMounts) {
  name: storageAccountName
  location: location
  tags: complianceTags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    // Required: ACA Azure Files volume mounts authenticate with the account key.
    allowSharedKeyAccess: true
    supportsHttpsTrafficOnly: true
  }
}

resource storage 'Microsoft.Storage/storageAccounts@2025-01-01' = if (acaStorageIdentityMounts) {
  name: storageAccountName
  location: location
  tags: complianceTags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    // Nothing reads the key any more; false matches what the policy enforces.
    allowSharedKeyAccess: false
    supportsHttpsTrafficOnly: true
    // Managed Identity for SMB (`SMBOAuth`). directoryServiceOptions is a
    // required sibling; 'None' leaves end-user Kerberos share auth off.
    azureFilesIdentityBasedAuthentication: {
      directoryServiceOptions: 'None'
      smbOAuthSettings: {
        isSmbOAuthEnabled: true
      }
    }
  }
}

// Storage File Data SMB MI Admin (built-in) for the environment identity, at the
// account scope Learn specifies.
var storageFileDataSmbMiAdminRoleId = 'a235d3ee-5935-4cfb-8cc5-a3303ad5995e'

resource caeSmbMiAdmin 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (acaStorageIdentityMounts && !skipRoleGrants) {
  name: guid(resourceId('Microsoft.Storage/storageAccounts', storageAccountName), caeId, storageFileDataSmbMiAdminRoleId)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageFileDataSmbMiAdminRoleId)
    principalId: caePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// `file` private endpoint + DNS zone group: same shape as admin-plane/main.bicep's
// mcpStoragePe / mcpStoragePeDnsGroup. The zone name derives from
// environment().suffixes.storage in network.bicep, so one definition serves
// Commercial and Gov. The pair is created together or not at all.
var fileEndpointActive = !empty(privateEndpointsSubnetId) && !empty(fileDnsZoneId)

resource storageFilePe 'Microsoft.Network/privateEndpoints@2024-05-01' = if (fileEndpointActive) {
  name: 'pe-${storageAccountName}-file'
  // Whichever twin of the account this boundary deploys. API 2024-05-01 is the
  // one mcpStoragePe already deploys in GCC-High, so this stays boundary-neutral.
  dependsOn: [ storage, storageKeyAuth ]
  location: location
  tags: complianceTags
  properties: {
    subnet: { id: privateEndpointsSubnetId }
    privateLinkServiceConnections: [
      {
        name: 'file-link'
        properties: {
          privateLinkServiceId: resourceId('Microsoft.Storage/storageAccounts', storageAccountName)
          groupIds: ['file']
        }
      }
    ]
  }
}

resource storageFilePeDnsGroup 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = if (fileEndpointActive) {
  parent: storageFilePe
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      { name: 'file-zone', properties: { privateDnsZoneId: fileDnsZoneId } }
    ]
  }
}

// Parent by name so the shares hang off whichever account twin deployed.
resource storageRef 'Microsoft.Storage/storageAccounts@2024-01-01' existing = {
  name: storageAccountName
}

resource fileSvc 'Microsoft.Storage/storageAccounts/fileServices@2024-01-01' = {
  parent: storageRef
  name: 'default'
  dependsOn: [ storage, storageKeyAuth ]
}

resource dagsShare 'Microsoft.Storage/storageAccounts/fileServices/shares@2024-01-01' = {
  parent: fileSvc
  name: dagsShareName
  properties: {
    shareQuota: 100
  }
}

resource logsShare 'Microsoft.Storage/storageAccounts/fileServices/shares@2024-01-01' = {
  parent: fileSvc
  name: logsShareName
  properties: {
    shareQuota: 100
  }
}

// ── CAE managed-environment storage links (Azure Files → ACA volumes) ─────────
resource cae 'Microsoft.App/managedEnvironments@2024-03-01' existing = {
  name: caeName
}

// #5764: API 2026-03-02-preview is the first that accepts azureFile.identity.
// Only these children move to it; the environment resource stays on its own API
// in container-platform.bicep. `identity: 'system'` selects the environment's
// system-assigned identity, and accountKey is deliberately absent (Learn: the
// two modes are mutually exclusive). Ordered after the role grant and the
// private endpoint; a dependsOn does not wait out RBAC propagation.
resource dagsCaeStorage 'Microsoft.App/managedEnvironments/storages@2026-03-02-preview' = if (acaStorageIdentityMounts) {
  parent: cae
  name: dagsStorageLink
  properties: {
    azureFile: {
      accountName: storageAccountName
      identity: 'system'
      shareName: dagsShareName
      accessMode: 'ReadWrite'
    }
  }
  dependsOn: [
    dagsShare
    caeSmbMiAdmin
    storageFilePeDnsGroup
  ]
}

resource logsCaeStorage 'Microsoft.App/managedEnvironments/storages@2026-03-02-preview' = if (acaStorageIdentityMounts) {
  parent: cae
  name: logsStorageLink
  properties: {
    azureFile: {
      accountName: storageAccountName
      identity: 'system'
      shareName: logsShareName
      accessMode: 'ReadWrite'
    }
  }
  dependsOn: [
    logsShare
    caeSmbMiAdmin
    storageFilePeDnsGroup
    // Serialize storage writes on the shared CAE: ARM rejects concurrent
    // writes with ManagedEnvironmentStorageLockConflict.
    dagsCaeStorage
  ]
}

resource dagsCaeStorageKeyAuth 'Microsoft.App/managedEnvironments/storages@2024-03-01' = if (!acaStorageIdentityMounts) {
  parent: cae
  name: dagsStorageLink
  properties: {
    azureFile: {
      accountName: storageAccountName
      accountKey: storageKeyAuth!.listKeys().keys[0].value
      shareName: dagsShareName
      accessMode: 'ReadWrite'
    }
  }
  dependsOn: [
    dagsShare
  ]
}

resource logsCaeStorageKeyAuth 'Microsoft.App/managedEnvironments/storages@2024-03-01' = if (!acaStorageIdentityMounts) {
  parent: cae
  name: logsStorageLink
  properties: {
    azureFile: {
      accountName: storageAccountName
      accountKey: storageKeyAuth!.listKeys().keys[0].value
      shareName: logsShareName
      accessMode: 'ReadWrite'
    }
  }
  dependsOn: [
    logsShare
    dagsCaeStorageKeyAuth // serialize: ManagedEnvironmentStorageLockConflict
  ]
}

// SQLAlchemy conn string for the Airflow metadata DB. The seed-derived password
// contains only [A-Za-z0-9!] so it is URL-safe in the DSN. sslmode=require
// enforces TLS to the flexible server.
var sqlAlchemyConn = 'postgresql+psycopg2://${pgAdminLogin}:${adminPassword}@${pg.properties.fullyQualifiedDomainName}:5432/${pgDatabaseName}?sslmode=require'

// Env shared by BOTH containers (webserver + scheduler).
var airflowSharedEnv = [
  { name: 'AIRFLOW__DATABASE__SQL_ALCHEMY_CONN', secretRef: 'pg-conn' }
  { name: 'AIRFLOW__CORE__EXECUTOR', value: 'LocalExecutor' }
  { name: 'AIRFLOW__CORE__LOAD_EXAMPLES', value: 'False' }
  { name: 'AIRFLOW__CORE__DAGS_FOLDER', value: '/opt/airflow/dags' }
  // Basic-auth backend for the REST API (WOM "Basic authentication") + the
  // session backend so the UI keeps working. The Console authenticates Basic.
  { name: 'AIRFLOW__API__AUTH_BACKENDS', value: 'airflow.api.auth.backend.basic_auth,airflow.api.auth.backend.session' }
  { name: 'AIRFLOW__WEBSERVER__SECRET_KEY', secretRef: 'webserver-secret-key' }
  { name: 'AIRFLOW__WEBSERVER__EXPOSE_CONFIG', value: 'False' }
  // Managed identity for in-DAG Azure operators (Storage/ADF/etc.).
  { name: 'AZURE_CLIENT_ID', value: uamiClientId }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsightsConnectionString }
  // Template-visible digest of the DB credential: a password change replaces the revision.
  { name: 'LOOM_PG_CREDENTIAL_FINGERPRINT', value: credentialFingerprint }
]

var airflowVolumes = [
  { name: 'dags', storageType: 'AzureFile', storageName: dagsStorageLink }
  { name: 'logs', storageType: 'AzureFile', storageName: logsStorageLink }
]

var airflowVolumeMounts = [
  { volumeName: 'dags', mountPath: '/opt/airflow/dags' }
  { volumeName: 'logs', mountPath: '/opt/airflow/logs' }
]

// ── Airflow host: Container App (webserver + scheduler) ───────────────────────
resource airflow 'Microsoft.App/containerApps@2025-02-02-preview' = {
  name: 'loom-airflow'
  location: location
  tags: complianceTags
  // The private path must resolve before the first replica starts.
  dependsOn: [
    pgPeDnsGroup
  ]
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${uamiId}': {}
    }
  }
  properties: {
    managedEnvironmentId: caeId
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        // VNet-internal only — reached by the Console over the CAE network.
        external: false
        targetPort: 8080
        transport: 'http'
        allowInsecure: false
        traffic: [
          { latestRevision: true, weight: 100 }
        ]
      }
      secrets: [
        { name: 'pg-conn', value: sqlAlchemyConn }
        { name: 'admin-password', value: adminPassword }
        { name: 'webserver-secret-key', value: webserverSecretKey }
      ]
      // Pull the mirrored Airflow image from the estate ACR with
      // uami-loom-airflow — the ONLY registry this host authenticates to. No admin-enabled
      // registry, no public-registry egress (issue #2682).
      registries: [
        {
          server: acrLoginServer
          identity: uamiId
        }
      ]
    }
    template: {
      containers: [
        {
          // Webserver — serves the UI + REST API and runs the one-time DB
          // migrate + admin-user create on boot (official image entrypoint).
          name: 'webserver'
          image: airflowImageRef
          // The official entrypoint only CREATES the admin user (a no-op once it
          // exists), so a rotated password would never reach the Airflow web user
          // and the Console's Basic auth would 401. Run the stock entrypoint and,
          // in the background, reset the admin password once the user exists. The
          // reset is backgrounded and `|| true`, so it cannot block the webserver.
          command: [ '/bin/bash', '-c' ]
          args: [ '(for i in $(seq 1 120); do airflow users list 2>/dev/null | grep -q "$_AIRFLOW_WWW_USER_USERNAME" && airflow users reset-password --username "$_AIRFLOW_WWW_USER_USERNAME" --password "$_AIRFLOW_WWW_USER_PASSWORD" && break; sleep 15; done) >/dev/null 2>&1 || true & exec /usr/bin/dumb-init -- /entrypoint webserver' ]
          env: concat(airflowSharedEnv, [
            { name: '_AIRFLOW_DB_MIGRATE', value: 'true' }
            { name: '_AIRFLOW_WWW_USER_CREATE', value: 'true' }
            { name: '_AIRFLOW_WWW_USER_USERNAME', value: adminUsername }
            { name: '_AIRFLOW_WWW_USER_PASSWORD', secretRef: 'admin-password' }
          ])
          resources: { cpu: json('1.0'), memory: '2Gi' }
          volumeMounts: airflowVolumeMounts
          probes: [
            {
              type: 'Liveness'
              httpGet: { path: '/health', port: 8080 }
              periodSeconds: 30
              failureThreshold: 5
              initialDelaySeconds: 60
            }
            {
              type: 'Readiness'
              httpGet: { path: '/health', port: 8080 }
              periodSeconds: 15
              failureThreshold: 6
              initialDelaySeconds: 30
            }
            {
              // Airflow db migrate + first boot is slow; give a wide startup
              // window (up to 40*15s = 10min) before Liveness/Readiness engage.
              type: 'Startup'
              httpGet: { path: '/health', port: 8080 }
              periodSeconds: 15
              failureThreshold: 40
              initialDelaySeconds: 20
            }
          ]
        }
        {
          // Scheduler — schedules + executes DAGs. Shares the metadata DB +
          // file shares. On a cold DB it retries until the webserver migrate
          // completes (ACA restarts a crashed container), then runs steadily.
          name: 'scheduler'
          image: airflowImageRef
          args: [ 'scheduler' ]
          env: airflowSharedEnv
          resources: { cpu: json('1.0'), memory: '2Gi' }
          volumeMounts: airflowVolumeMounts
        }
      ]
      volumes: airflowVolumes
      scale: {
        // LocalExecutor runs webserver + scheduler in a single replica — the
        // scheduler must be a singleton, so this host is pinned to 1 replica.
        minReplicas: 1
        maxReplicas: 1
      }
    }
  }
}

output airflowAppId string = airflow.id
output airflowAppName string = airflow.name
// Internal endpoint the Console reads as LOOM_AIRFLOW_ENDPOINT.
output airflowInternalEndpoint string = 'https://${airflow.properties.configuration.ingress.fqdn}'
output pgServerName string = pg.name
output pgFqdn string = pg.properties.fullyQualifiedDomainName
output dagShareName string = dagsShareName
output storageAccountName string = storageAccountName
