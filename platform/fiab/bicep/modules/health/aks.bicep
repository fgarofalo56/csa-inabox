// CSA Loom Health Data Services (LHDS) - stamp AKS cluster.
//
// ADR-009: the stamp runs on AKS in every cloud (Container Apps in Azure
// Government is audit-scoped to IL2 only, AKS reaches IL5). Private cluster,
// Azure CNI overlay, availability zones, system + user node pools, workload
// identity, Azure Policy and Defender for Containers. Image admission (cosign)
// and the KEDA Helm install in clouds without the add-on are cluster content,
// installed by the W1-3 control-plane job, not by ARM.
//
// Pools:
//   system  - the AKS system pool. In the dev profile it is the ONLY pool with
//             nodes (one D8s_v5), so it also runs the engines.
//   engines - autoscaling user pool for the per-tenant engines (FHIR, DICOM archive, LDAP, refresher, gateway). #5627: in dev
//             the engines used to share the single system node with the control-plane runCommand pods and starved them.
//             The label and taint are the constants below; stamp.bicep -> health.bicep -> control-plane.bicep pass them to
//             the control plane as LOOM_HEALTH_CP_ENGINE_NODE_LABEL / _TAINT, which renders the matching nodeSelector and
//             toleration. In dev the pool is tainted (the untainted system node keeps system and runCommand pods); in S/M/L
//             the system pool is already tainted CriticalAddonsOnly, so the pool is NOT tainted there, because the control
//             plane's own pods need an untainted pool.
//   egress  - user pool for workloads that must reach the internet through the
//             egress firewall allow-list. Scales from zero (0 nodes in dev),
//             tainted so nothing else lands on it.

targetScope = 'resourceGroup'

@description('Region of the cluster.')
param location string

@description('Stamp short name; folded into resource names.')
param stampName string

@description('Cloud boundary. KEDA is enabled as the AKS add-on outside Azure Government only; Gov availability of the add-on is unconfirmed (ADR-009), so Gov installs KEDA by Helm.')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

@description('Kubernetes version. W0 read 1.31 through 1.37 as offered in all three Gov regions.')
param kubernetesVersion string = '1.34'

@description('Node subnet id.')
param aksSubnetId string

@description('Name of the stamp VNet in this resource group. The cluster identity is granted Network Contributor on it.')
param vnetName string

@description('Route table id when egress goes through the firewall; empty otherwise. The cluster identity needs Network Contributor on it.')
param routeTableId string = ''

@description('Outbound model. userDefinedRouting requires the route table from network.bicep.')
@allowed(['loadBalancer', 'userDefinedRouting'])
param outboundType string = 'userDefinedRouting'

@description('Pod CIDR for Azure CNI overlay. Must not overlap the VNet or service CIDR.')
param podCidr string = '10.244.0.0/16'

@description('Service CIDR.')
param serviceCidr string = '10.250.0.0/16'

@description('DNS service IP inside the service CIDR.')
param dnsServiceIp string = '10.250.0.10'

@description('Spread node pools across availability zones. Set false for a region without zones.')
param useAvailabilityZones bool = true

@description('System pool shape.')
param systemPool object = {
  vmSize: 'Standard_D4s_v5'
  count: 3
  minCount: 3
  maxCount: 5
}

@description('Engines pool shape. Set maxCount to 0 to omit the pool; a stamp without it emits no placement to the control plane, so engines then schedule wherever there is room.')
param enginesPool object = {
  vmSize: 'Standard_D8s_v5'
  count: 6
  minCount: 6
  maxCount: 12
}

@description('Taint the engines pool so only engine pods (which tolerate it) schedule there. Only valid while another UNTAINTED pool exists for system and control-plane pods, which is the dev profile (isolateSystemPool false).')
param isolateEnginesPool bool = false

@description('Egress pool shape. Scales from zero.')
param egressPool object = {
  vmSize: 'Standard_D4s_v5'
  count: 0
  minCount: 0
  maxCount: 3
}

@description('Taint the system pool with CriticalAddonsOnly so only add-ons schedule on it. False in the dev profile, where the single node must also run the engines.')
param isolateSystemPool bool = true

@description('Object ids of Entra groups granted cluster-admin through Azure RBAC for Kubernetes. Empty = none; the control plane grants roles after creation.')
param adminGroupObjectIds array = []

@description('Log Analytics workspace resource id (container insights + Defender). Empty = both off.')
param workspaceId string = ''

@description('Weekly maintenance window applied to BOTH `aksManagedAutoUpgradeSchedule` (Kubernetes patch upgrades) and `aksManagedNodeOSUpgradeSchedule` (node image upgrades). Default: Sunday 06:00 UTC for 4 hours, every week. Without it the cluster runs `upgradeChannel: patch` + `nodeOSUpgradeChannel: NodeImage` at ANY time, which drained and rebooted the system and engines nodes mid kill-criterion run 47909696490 (#5555). The DICOM kill-criterion probe reads these configurations and refuses to start a run that overlaps the next window. Same value in every boundary; override per params file if a boundary needs another slot.')
param maintenanceWindow object = {
  dayOfWeek: 'Sunday'
  startTime: '06:00'
  durationHours: 4
  utcOffset: '+00:00'
}

@description('AKS pricing tier (#5691). Standard (the default, every boundary and every non-dev stamp) carries the uptime SLA on the API server; Free has no SLA and suits a dev stamp only. Changing it on a live cluster is an in-place update. Premium is deliberately not offered: it adds LTS, which no stamp uses.')
@allowed(['Free', 'Standard'])
param skuTier string = 'Standard'

@description('Tags applied to every resource.')
param tags object = {}

var isGov = boundary == 'GCC-High' || boundary == 'IL5'
var zones = useAvailabilityZones ? ['1', '2', '3'] : null
var hasEngines = enginesPool.maxCount > 0

// The ONE definition of the engines pool's label and taint (#5627). nodeLabels, nodeTaints and the outputs below all read these.
var enginesLabel = { key: 'workload', value: 'engines' }
var enginesTaint = { key: 'workload', value: 'engines', effect: 'NoSchedule' }

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' existing = {
  name: vnetName
}

// Cluster control-plane identity. A user-assigned identity is required: with a
// system-assigned one the role on the BYO VNet can only be granted after the
// cluster exists, which is after AKS has already tried to use it.
resource clusterIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: 'id-lhds-${stampName}-aks'
  location: location
  tags: tags
}

// Network Contributor, a built-in role with a global GUID.
resource vnetRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vnet
  name: guid(vnet.id, clusterIdentity.id, '4d97b98b-1d4f-4787-a291-c67834d212e7')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4d97b98b-1d4f-4787-a291-c67834d212e7')
    principalId: clusterIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

var routeTableName = empty(routeTableId) ? 'unused' : last(split(routeTableId, '/'))

resource routeTable 'Microsoft.Network/routeTables@2024-05-01' existing = if (!empty(routeTableId)) {
  name: routeTableName
}

resource routeTableRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(routeTableId)) {
  scope: routeTable
  name: guid(routeTableId, clusterIdentity.id, '4d97b98b-1d4f-4787-a291-c67834d212e7')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4d97b98b-1d4f-4787-a291-c67834d212e7')
    principalId: clusterIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

var systemPoolProfile = {
  name: 'system'
  mode: 'System'
  osType: 'Linux'
  osSKU: 'AzureLinux'
  vmSize: systemPool.vmSize
  count: systemPool.count
  minCount: systemPool.minCount
  maxCount: systemPool.maxCount
  enableAutoScaling: true
  vnetSubnetID: aksSubnetId
  availabilityZones: zones
  nodeTaints: isolateSystemPool ? ['CriticalAddonsOnly=true:NoSchedule'] : []
}

var egressPoolProfile = {
  name: 'egress'
  mode: 'User'
  osType: 'Linux'
  osSKU: 'AzureLinux'
  vmSize: egressPool.vmSize
  count: egressPool.count
  minCount: egressPool.minCount
  maxCount: egressPool.maxCount
  enableAutoScaling: true
  vnetSubnetID: aksSubnetId
  availabilityZones: zones
  nodeLabels: { workload: 'egress' }
  nodeTaints: ['workload=egress:NoSchedule']
}

resource aks 'Microsoft.ContainerService/managedClusters@2025-04-01' = {
  name: 'aks-lhds-${stampName}'
  location: location
  tags: tags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${clusterIdentity.id}': {}
    }
  }
  sku: {
    name: 'Base'
    tier: skuTier
  }
  properties: {
    dnsPrefix: 'lhds-${stampName}'
    kubernetesVersion: kubernetesVersion
    enableRBAC: true
    disableLocalAccounts: true
    aadProfile: {
      managed: true
      enableAzureRBAC: true
      adminGroupObjectIDs: adminGroupObjectIds
    }
    apiServerAccessProfile: {
      enablePrivateCluster: true
      privateDNSZone: 'system'
      enablePrivateClusterPublicFQDN: false
    }
    agentPoolProfiles: [systemPoolProfile, egressPoolProfile]
    networkProfile: {
      networkPlugin: 'azure'
      networkPluginMode: 'overlay'
      networkPolicy: 'cilium'
      networkDataplane: 'cilium'
      loadBalancerSku: 'standard'
      outboundType: outboundType
      podCidr: podCidr
      serviceCidr: serviceCidr
      dnsServiceIP: dnsServiceIp
    }
    autoUpgradeProfile: {
      upgradeChannel: 'patch'
      nodeOSUpgradeChannel: 'NodeImage'
    }
    oidcIssuerProfile: { enabled: true }
    securityProfile: {
      workloadIdentity: { enabled: true }
      imageCleaner: {
        enabled: true
        intervalHours: 24
      }
      defender: empty(workspaceId) ? null : {
        logAnalyticsWorkspaceResourceId: workspaceId
        securityMonitoring: { enabled: true }
      }
    }
    workloadAutoScalerProfile: {
      keda: { enabled: !isGov }
    }
    azureMonitorProfile: {
      metrics: { enabled: true }
    }
    addonProfiles: union({
      azurepolicy: { enabled: true }
    }, empty(workspaceId) ? {} : {
      omsagent: {
        enabled: true
        config: { logAnalyticsWorkspaceResourceID: workspaceId }
      }
    })
  }
  dependsOn: [
    vnetRole
    routeTableRole
  ]
}

// The engines pool is a CHILD resource, never an inline agentPoolProfiles entry (#5627). ARM refuses to add a pool to an EXISTING
// cluster through a managed-cluster PUT ("Adding agent pools to an existing cluster is not allowed through managed cluster
// operations", deploy-health 47206871300), so an inline engines pool deploys on a greenfield cluster and fails on every brownfield one.
// A child agentPools resource works for both. `system` and `egress` stay inline: the live clusters already carry exactly those two
// pools inline, and dropping an existing pool from agentPoolProfiles would let ARM try to delete it. Do not move them.
// Implicit dependsOn via `parent: aks`; the placement outputs below are plain strings and the control plane module only runs after
// this module returns, i.e. after the pool exists.
resource enginesAgentPool 'Microsoft.ContainerService/managedClusters/agentPools@2025-04-01' = if (hasEngines) {
  parent: aks
  name: 'engines'
  properties: {
    mode: 'User'
    osType: 'Linux'
    osSKU: 'AzureLinux'
    vmSize: enginesPool.vmSize
    count: enginesPool.count
    minCount: enginesPool.minCount
    maxCount: enginesPool.maxCount
    enableAutoScaling: true
    vnetSubnetID: aksSubnetId
    availabilityZones: zones
    nodeLabels: { '${enginesLabel.key}': enginesLabel.value }
    nodeTaints: isolateEnginesPool ? ['${enginesTaint.key}=${enginesTaint.value}:${enginesTaint.effect}'] : []
  }
}

// The two managed-upgrade maintenance configurations (Microsoft.ContainerService/managedClusters/maintenanceConfigurations; the names are
// fixed by the service). A child of `aks`, so it deploys on greenfield and brownfield alike and never touches the inline pools. They are
// siblings: ARM serialises writes to one cluster, so the second waits on the first rather than racing it (ARM `dependsOn`).
var windowProps = {
  maintenanceWindow: {
    schedule: { weekly: { intervalWeeks: 1, dayOfWeek: maintenanceWindow.dayOfWeek } }
    durationHours: maintenanceWindow.durationHours
    utcOffset: maintenanceWindow.utcOffset
    startTime: maintenanceWindow.startTime
  }
}

resource autoUpgradeWindow 'Microsoft.ContainerService/managedClusters/maintenanceConfigurations@2025-04-01' = {
  parent: aks
  name: 'aksManagedAutoUpgradeSchedule'
  properties: windowProps
}

resource nodeOsUpgradeWindow 'Microsoft.ContainerService/managedClusters/maintenanceConfigurations@2025-04-01' = {
  parent: aks
  name: 'aksManagedNodeOSUpgradeSchedule'
  properties: windowProps
  dependsOn: [autoUpgradeWindow]
}

output clusterId string = aks.id
output clusterName string = aks.name
@description('Node resource group (MC_*): where AKS creates the internal load balancer and, with the azure-pls-create annotation, the FHIR edge router Private Link Service.')
output nodeResourceGroup string = aks.properties.nodeResourceGroup
output oidcIssuerUrl string = aks.properties.oidcIssuerProfile.issuerURL
output clusterIdentityPrincipalId string = clusterIdentity.properties.principalId
output kubeletIdentityObjectId string = aks.properties.identityProfile.kubeletidentity.objectId
output kedaAddon bool = !isGov
@description('`key=value` label of the engines pool for the control plane (LOOM_HEALTH_CP_ENGINE_NODE_LABEL). Empty = no engines pool.')
output enginesNodeLabel string = hasEngines ? '${enginesLabel.key}=${enginesLabel.value}' : ''
@description('`key=value:effect` taint of the engines pool (LOOM_HEALTH_CP_ENGINE_NODE_TAINT). Empty = no pool or untainted pool.')
output enginesNodeTaint string = hasEngines && isolateEnginesPool ? '${enginesTaint.key}=${enginesTaint.value}:${enginesTaint.effect}' : ''
