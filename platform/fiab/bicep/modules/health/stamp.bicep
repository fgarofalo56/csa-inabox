// CSA Loom Health Data Services (LHDS) - stamp orchestrator (ADR-005, W1-1).
//
// A stamp is one region's self-contained cell: VNet + private DNS + optional
// egress firewall, private AKS, PostgreSQL Flexible Server, audit and export
// Blob accounts, Event Hubs, Key Vault with the CMK identity, a Log Analytics
// workspace, and the WAF v2 ingress. It knows nothing about other stamps, so its
// blast radius is the tenants placed on it. Tenants (databases, containers,
// per-tenant keys) are added by tenant.bicep (W1-2); the engine workloads by W2+.
//
// Scope: resource group `rg-csa-loom-health-<stamp>-<region>`, created by main.bicep
// behind `healthEnabled` (default false in every param file).
//
// Sizing is a `profile` (CAPACITY-MODEL.md s5):
//   dev - one D8s_v5 AKS node, egress pool at 0 nodes, PostgreSQL GP D2ds_v5 128 GB,
//         no HA/replicas, Event Hubs Standard. Function proof only.
//   S / M / L - the documented class sizes. Gov has no E-series v5 and no D/E v5
//         PostgreSQL SKUs (W0-RECEIPT.md s4.1b), so Gov boundaries resolve PostgreSQL
//         to the v4 generation. Storage is Premium SSD: SSD v2 was not seen in Gov,
//         which means class L as sized (about 55 TiB) does not fit one server there;
//         it is capped at the 32 TiB Premium SSD ceiling and the tenant working-set
//         cap / split-by-facility-group rule applies (CAPACITY-MODEL.md s5).

targetScope = 'resourceGroup'

@description('Primary region. Gov default is usgovarizona (zone-redundant PostgreSQL HA); usgovvirginia is offer-restricted for the measured subscription (W0-RECEIPT.md s4.1b).')
param location string = resourceGroup().location

@description('Paired region for DR. Recorded in tags and outputs; DR resources are W11. Gov default is usgovtexas.')
param pairedLocation string = ''

@description('Stamp short name, 2-12 chars: lowercase letters, digits and hyphen, starting with a letter.')
@minLength(2)
@maxLength(12)
param stampName string

@description('Cloud boundary. Selects sovereign DNS suffixes, the Gov PostgreSQL SKU generation, and the AKS KEDA add-on.')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

@description('Size profile.')
@allowed(['dev', 'S', 'M', 'L'])
param profile string = 'dev'

@description('Entra tenant id.')
param tenantId string = subscription().tenantId

@description('Object id of the Entra group that administers the vault, the PostgreSQL server and the cluster. Empty = the operator grants roles after the deploy.')
param adminEntraGroupId string = ''

@description('Stamp VNet address space. Stamps do not peer with each other, so the default can repeat across stamps; change it when the VNet is peered to a hub that uses the same range.')
param vnetAddressPrefix string = '10.60.0.0/16'

@description('Outbound model override. Empty = profile default (firewall for S/M/L, loadBalancer for dev).')
@allowed(['', 'firewall', 'loadBalancer'])
param egressModeOverride string = ''

@description('PostgreSQL HA override. Empty = profile default (ZoneRedundant for S/M/L, Disabled for dev). Use SameZone in a region without zone-redundant HA (usgovtexas).')
@allowed(['', 'Disabled', 'SameZone', 'ZoneRedundant'])
param postgresHaOverride string = ''

@description('Spread zonal resources over availability zones. Set false in a region without zones.')
param useAvailabilityZones bool = true

@description('Kubernetes version (W0 read 1.31 to 1.37 as offered in all three Gov regions).')
param kubernetesVersion string = '1.34'

@description('Login server of the shared ACR the stamp pulls images from. Empty = no ACR firewall rule.')
param acrLoginServer string = ''

@description('Resource id of the shared ACR (same subscription, another resource group). Non-empty = the stamp gets a private endpoint to it plus a stamp-scoped privatelink.azurecr zone (#5422): the hub ACR is public-access Disabled, so without it the kubelet cannot pull. Empty = neither is created.')
param acrResourceId string = ''

@description('Extra FQDNs allowed through the egress firewall. A reviewed change.')
param extraAllowedFqdns array = []

@description('VNets (for example the hub that hosts the control plane) linked to every stamp private DNS zone.')
param extraDnsLinkVnetIds array = []

@description('Version-less Key Vault secret URI of a CA-issued ingress TLS certificate (override). Empty = the stamp issues a Key Vault self-signed certificate for the ingress FQDN (selfSignedTlsEnabled).')
param tlsCertificateSecretUri string = ''

@description('When tlsCertificateSecretUri is empty, the control plane issues a Key Vault self-signed certificate for the ingress FQDN (#5345) so the HTTPS listener exists by default. false = no TLS listener (port 80 only redirects).')
param selfSignedTlsEnabled bool = true

@description('Name of the Key Vault certificate the control plane issues.')
param issuedCertificateName string = 'lhds-ingress-selfsigned'

@description('Phase 2: VERSIONLESS secret URI of the control-plane-issued certificate, passed by deploy-health once it has confirmed the secret exists. Empty = phase 1 (no TLS listener yet).')
param issuedTlsSecretUri string = ''

@description('Per-client-address requests per minute at the WAF (volumetric backstop; per-tenant quotas live in APIM). 0 disables the rule. Same default on every boundary; the rule type is UNVERIFIED in Azure Government, so a Gov What-If/deploy rejection is cleared by passing 0 via healthConfig.wafClientRateLimitPerMinute.')
@minValue(0)
@maxValue(1000000)
param wafClientRateLimitPerMinute int = 6000

@description('#5495: Front Door Premium reaches the FHIR edge router through a Private Link Service on the AKS internal load balancer. true = the network gets the NAT subnet for that service (the service itself is created by AKS from the edge router Service annotations). The stamp App Gateway gets NO Private Link configuration (it is network-isolated and ARM refuses one, #5560). Decided by health.bicep from inputs only.')
param fhirPlsEnabled bool = false

@description('#5495 decision 3: the gateway public listener is reachable from Front Door only (NSG, network.bicep). deploy-health sets it after a fail-closed read through Front Door.')
param publicListenerLocked bool = false

@description('Audit blob retention in days applied as an Unlocked version-level immutability policy. 2190 = 6 years (45 CFR 164.316). Locking is irreversible and left to the operator.')
param auditRetentionDays int = 2190

@description('Log Analytics retention in days.')
@minValue(30)
@maxValue(730)
param logRetentionDays int = 90

@description('Engines node pool minimum nodes (#5627). -1 = profile default. The dev default is 1 so a tenant create never waits for a node scale-up.')
@minValue(-1)
@maxValue(100)
param enginesPoolMin int = -1

@description('Engines node pool maximum nodes (#5627). -1 = profile default. 0 omits the pool.')
@minValue(-1)
@maxValue(100)
param enginesPoolMax int = -1

@description('AKS pricing tier (#5691). Standard (default) = uptime SLA; Free = no SLA, for a Commercial dev stamp only. health.bicep forwards healthConfig.aksTier.')
@allowed(['Free', 'Standard'])
param aksSkuTier string = 'Standard'

@description('Tags applied to every resource.')
param tags object = {}

@description('PostgreSQL gate (3449d). main.bicep forwards the per-stamp resolved value (healthPgAllowed); the stamp does not deploy a PostgreSQL server when false.')
param postgresQuotaAvailable bool = true

var isGov = boundary == 'GCC-High' || boundary == 'IL5'
var stampTags = union(tags, {
  'lhds-stamp': stampName
  'lhds-profile': profile
  'lhds-paired-region': empty(pairedLocation) ? 'none' : pairedLocation
})

// ── Profiles (CAPACITY-MODEL.md s5, W0 DEV measurements) ──────────────────────
// PostgreSQL size is the v5 name without generation; Gov resolves to _v4.
var profiles = {
  dev: {
    // #5627: min 1 / max 2 is PERMANENT. The system node is the only untainted one, so it must hold the control-plane runCommand pods while the
    // engines pool takes over the engines. Existing engines are moved off it by the placement reconcilers (FHIR revision, DICOM annotation), and
    // until that finishes a max of 1 would be the original deadlock: Unschedulable runCommand cannot move anything. The autoscaler returns to 1 node when idle.
    aksSystem: { vmSize: 'Standard_D8s_v5', count: 1, minCount: 1, maxCount: 2 }
    // #5627: dev engines get their own autoscaling pool (1 to 3 x D8s_v5, about 4 DICOM tenants per node by memory) so they stop starving the one system node.
    aksEngines: { vmSize: 'Standard_D8s_v5', count: 1, minCount: 1, maxCount: 3 }
    aksEgress: { vmSize: 'Standard_D4s_v5', count: 0, minCount: 0, maxCount: 2 }
    isolateSystemPool: false
    isolateEnginesPool: true
    pgSize: 'D2ds'
    pgTier: 'GeneralPurpose'
    pgStorageGB: 128
    pgHa: 'Disabled'
    pgReplicas: 0
    eventHubsTier: 'Standard'
    eventHubsCapacity: 1
    storageSku: 'Standard_LRS'
    egressMode: 'loadBalancer'
    agwMin: 1
    agwMax: 2
  }
  S: {
    aksSystem: { vmSize: 'Standard_D4s_v5', count: 3, minCount: 3, maxCount: 5 }
    aksEngines: { vmSize: 'Standard_D8s_v5', count: 6, minCount: 6, maxCount: 12 }
    aksEgress: { vmSize: 'Standard_D4s_v5', count: 0, minCount: 0, maxCount: 3 }
    isolateSystemPool: true
    isolateEnginesPool: false
    pgSize: 'E8ds'
    pgTier: 'MemoryOptimized'
    pgStorageGB: 8192
    pgHa: 'ZoneRedundant'
    pgReplicas: 1
    eventHubsTier: 'Premium'
    eventHubsCapacity: 1
    storageSku: 'Standard_ZRS'
    egressMode: 'firewall'
    agwMin: 2
    agwMax: 6
  }
  M: {
    aksSystem: { vmSize: 'Standard_D4s_v5', count: 3, minCount: 3, maxCount: 5 }
    aksEngines: { vmSize: 'Standard_D16s_v5', count: 12, minCount: 12, maxCount: 20 }
    aksEgress: { vmSize: 'Standard_D4s_v5', count: 0, minCount: 0, maxCount: 4 }
    isolateSystemPool: true
    isolateEnginesPool: false
    pgSize: 'E16ds'
    pgTier: 'MemoryOptimized'
    pgStorageGB: 32767
    pgHa: 'ZoneRedundant'
    pgReplicas: 2
    eventHubsTier: 'Premium'
    eventHubsCapacity: 2
    storageSku: 'Standard_ZRS'
    egressMode: 'firewall'
    agwMin: 2
    agwMax: 10
  }
  L: {
    aksSystem: { vmSize: 'Standard_D4s_v5', count: 3, minCount: 3, maxCount: 5 }
    aksEngines: { vmSize: 'Standard_D16s_v5', count: 24, minCount: 24, maxCount: 36 }
    aksEgress: { vmSize: 'Standard_D8s_v5', count: 0, minCount: 0, maxCount: 6 }
    isolateSystemPool: true
    isolateEnginesPool: false
    pgSize: 'E32ds'
    pgTier: 'MemoryOptimized'
    pgStorageGB: 32767
    pgHa: 'ZoneRedundant'
    pgReplicas: 2
    eventHubsTier: 'Premium'
    eventHubsCapacity: 4
    storageSku: 'Standard_ZRS'
    egressMode: 'firewall'
    agwMin: 3
    agwMax: 15
  }
}
var p = profiles[profile]
var enginesMin = enginesPoolMin >= 0 ? enginesPoolMin : p.aksEngines.minCount
var enginesMax = enginesPoolMax >= 0 ? enginesPoolMax : p.aksEngines.maxCount
var enginesPoolShape = {
  vmSize: p.aksEngines.vmSize
  count: enginesMin
  minCount: enginesMin
  maxCount: enginesMax
}
var egressMode = empty(egressModeOverride) ? p.egressMode : egressModeOverride
var pgHa = empty(postgresHaOverride) ? p.pgHa : postgresHaOverride
var pgSkuName = 'Standard_${p.pgSize}_${isGov ? 'v4' : 'v5'}'
var storageSku = useAvailabilityZones ? p.storageSku : 'Standard_LRS'

var nameSeed = uniqueString(resourceGroup().id)
var cleanStamp = replace(stampName, '-', '')

// ── Observability ─────────────────────────────────────────────────────────────
resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-lhds-${stampName}'
  location: location
  tags: stampTags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: logRetentionDays
  }
}

var acrPrivateLinkEnabled = !empty(acrResourceId)

// ── Network ───────────────────────────────────────────────────────────────────
module network 'network.bicep' = {
  name: 'lhds-${stampName}-network'
  params: {
    location: location
    stampName: stampName
    boundary: boundary
    vnetAddressPrefix: vnetAddressPrefix
    egressMode: egressMode
    acrLoginServer: acrLoginServer
    acrPrivateLinkEnabled: acrPrivateLinkEnabled
    fhirPlsEnabled: fhirPlsEnabled
    publicListenerLocked: publicListenerLocked
    extraAllowedFqdns: extraAllowedFqdns
    extraDnsLinkVnetIds: extraDnsLinkVnetIds
    tags: stampTags
  }
}

// ── Private endpoint to the hub registry (#5422, decision 8) ──────────────────
module acrPe 'acr-pe.bicep' = if (acrPrivateLinkEnabled) {
  name: 'lhds-${stampName}-acr-pe'
  params: {
    location: location
    stampName: stampName
    acrResourceId: acrResourceId
    peSubnetId: network.outputs.peSubnetId
    acrZoneId: network.outputs.acrZoneId
    tags: stampTags
  }
}

// ── Key Vault + CMK identity + stamp keys ─────────────────────────────────────
module keyvault 'keyvault.bicep' = {
  name: 'lhds-${stampName}-keyvault'
  params: {
    location: location
    stampName: stampName
    tenantId: tenantId
    adminEntraGroupId: adminEntraGroupId
    peSubnetId: network.outputs.peSubnetId
    vaultZoneId: network.outputs.privateDnsZoneIds.vault
    workspaceId: law.id
    tags: stampTags
  }
}

// ── Storage: immutable audit trail + export staging ───────────────────────────
module auditStorage 'storage.bicep' = {
  name: 'lhds-${stampName}-storage-audit'
  params: {
    location: location
    accountName: take('sthaud${take(cleanStamp, 6)}${nameSeed}', 24)
    skuName: storageSku
    containers: ['audit']
    immutableVersioning: true
    immutabilityRetentionDays: auditRetentionDays
    peSubnetId: network.outputs.peSubnetId
    blobZoneId: network.outputs.privateDnsZoneIds.blob
    cmkIdentityId: keyvault.outputs.cmkIdentityId
    keyVaultUri: keyvault.outputs.vaultUri
    keyName: 'stamp-storage'
    workspaceId: law.id
    tags: stampTags
  }
}

module exportStorage 'storage.bicep' = {
  name: 'lhds-${stampName}-storage-export'
  params: {
    location: location
    accountName: take('sthexp${take(cleanStamp, 6)}${nameSeed}', 24)
    skuName: storageSku
    containers: ['export-staging']
    peSubnetId: network.outputs.peSubnetId
    blobZoneId: network.outputs.privateDnsZoneIds.blob
    cmkIdentityId: keyvault.outputs.cmkIdentityId
    keyVaultUri: keyvault.outputs.vaultUri
    keyName: 'stamp-storage'
    workspaceId: law.id
    tags: stampTags
  }
  // Two accounts behind one private endpoint subnet and one zone: serialise so
  // concurrent privateDnsZoneGroup writes against the same zone do not race.
  dependsOn: [
    auditStorage
  ]
}

// ── PG role-job identity (#5422 decision 10) ──────────────────────────────────
// The in-cluster Job that creates each tenant's Entra PostgreSQL principal runs as the Kubernetes
// ServiceAccount lhds-pg-admin (declared in engines.bicep's stamp manifest), federated to this identity.
// It is a PostgreSQL Entra administrator (postgres.bicep) and holds NO Azure role assignment.
var pgAdminIdentityName = 'id-lhds-${stampName}-pgadmin'

resource pgAdminIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: pgAdminIdentityName
  location: location
  tags: stampTags
}

resource pgAdminFederation 'Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials@2023-01-31' = {
  parent: pgAdminIdentity
  name: 'lhds-pg-admin'
  properties: {
    issuer: aks.outputs.oidcIssuerUrl
    subject: 'system:serviceaccount:loom-health:lhds-pg-admin'
    audiences: ['api://AzureADTokenExchange']
  }
}

// ── PostgreSQL ────────────────────────────────────────────────────────────────
module postgres 'postgres.bicep' = if (postgresQuotaAvailable) {
  name: 'lhds-${stampName}-postgres'
  params: {
    location: location
    stampName: stampName
    skuName: pgSkuName
    tier: p.pgTier
    storageSizeGB: p.pgStorageGB
    highAvailabilityMode: pgHa
    replicaCount: p.pgReplicas
    delegatedSubnetId: network.outputs.postgresSubnetId
    vnetId: network.outputs.vnetId
    privateDnsZoneName: network.outputs.postgresZoneName
    extraDnsLinkVnetIds: extraDnsLinkVnetIds
    cmkIdentityId: keyvault.outputs.cmkIdentityId
    cmkKeyUri: keyvault.outputs.keyUris['stamp-postgres']
    tenantId: tenantId
    adminEntraGroupId: adminEntraGroupId
    pgAdminPrincipalId: pgAdminIdentity.properties.principalId
    pgAdminPrincipalName: pgAdminIdentityName
    workspaceId: law.id
    tags: stampTags
  }
}

// ── Event Hubs ────────────────────────────────────────────────────────────────
module eventing 'eventing.bicep' = {
  name: 'lhds-${stampName}-eventing'
  params: {
    location: location
    stampName: stampName
    skuTier: p.eventHubsTier
    capacity: p.eventHubsCapacity
    peSubnetId: network.outputs.peSubnetId
    eventHubsZoneId: network.outputs.privateDnsZoneIds.eventhubs
    cmkIdentityId: keyvault.outputs.cmkIdentityId
    keyVaultUri: keyvault.outputs.vaultUri
    keyName: 'stamp-eventhubs'
    workspaceId: law.id
    tags: stampTags
  }
  dependsOn: [
    exportStorage
  ]
}

// ── AKS ───────────────────────────────────────────────────────────────────────
module aks 'aks.bicep' = {
  name: 'lhds-${stampName}-aks'
  params: {
    location: location
    stampName: stampName
    boundary: boundary
    kubernetesVersion: kubernetesVersion
    aksSubnetId: network.outputs.aksSubnetId
    vnetName: network.outputs.vnetName
    routeTableId: network.outputs.routeTableId
    outboundType: egressMode == 'firewall' ? 'userDefinedRouting' : 'loadBalancer'
    useAvailabilityZones: useAvailabilityZones
    systemPool: p.aksSystem
    enginesPool: enginesPoolShape
    isolateEnginesPool: p.isolateEnginesPool
    egressPool: p.aksEgress
    isolateSystemPool: p.isolateSystemPool
    adminGroupObjectIds: empty(adminEntraGroupId) ? [] : [adminEntraGroupId]
    workspaceId: law.id
    skuTier: aksSkuTier
    tags: stampTags
  }
}

// ── Ingress ───────────────────────────────────────────────────────────────────
module ingress 'ingress.bicep' = {
  name: 'lhds-${stampName}-ingress'
  params: {
    location: location
    stampName: stampName
    agwSubnetId: network.outputs.agwSubnetId
    backendIp: network.outputs.ingressIlbIp
    tlsCertificateSecretUri: tlsCertificateSecretUri
    selfSignedTlsEnabled: selfSignedTlsEnabled
    issuedTlsSecretUri: issuedTlsSecretUri
    issuedCertificateName: issuedCertificateName
    wafClientRateLimitPerMinute: wafClientRateLimitPerMinute
    keyVaultId: keyvault.outputs.vaultId
    minCapacity: p.agwMin
    maxCapacity: p.agwMax
    useAvailabilityZones: useAvailabilityZones
    workspaceId: law.id
    tags: stampTags
  }
}

@description('Stamp manifest: everything the control plane records in the stamp registry and tenant.bicep consumes.')
output stamp object = {
  stampName: stampName
  profile: profile
  boundary: boundary
  location: location
  pairedLocation: pairedLocation
  resourceGroup: resourceGroup().name
  lawId: law.id
  vnetId: network.outputs.vnetId
  peSubnetId: network.outputs.peSubnetId
  privateDnsZoneIds: network.outputs.privateDnsZoneIds
  acrPrivateEndpoint: acrPrivateLinkEnabled ? {
    deployed: true
    privateEndpointName: acrPe!.outputs.privateEndpointName
    zoneId: network.outputs.acrZoneId
    reason: ''
  } : {
    deployed: false
    privateEndpointName: ''
    zoneId: ''
    reason: 'no hub registry resource id was supplied to the stamp (controlPlaneConfig acrName/acrLoginServer/acrResourceGroup are not all set), so the stamp has no private path to a registry'
  }
  egressMode: egressMode
  egressFqdns: network.outputs.egressFqdns
  keyVaultId: keyvault.outputs.vaultId
  keyVaultUri: keyvault.outputs.vaultUri
  cmkIdentityId: keyvault.outputs.cmkIdentityId
  auditStorageAccount: auditStorage.outputs.accountName
  exportStorageAccount: exportStorage.outputs.accountName
  postgresServerId: postgresQuotaAvailable ? postgres!.outputs.serverId : ''
  postgresFqdn: postgresQuotaAvailable ? postgres!.outputs.fqdn : ''
  postgresSku: pgSkuName
  eventHubsNamespace: eventing.outputs.namespaceName
  eventHubsCustomerManagedKey: eventing.outputs.customerManagedKey
  aksClusterName: aks.outputs.clusterName
  aksOidcIssuerUrl: aks.outputs.oidcIssuerUrl
  kedaAddon: aks.outputs.kedaAddon
  // #5627: the engines pool's label and taint, produced once in aks.bicep, passed on to the control plane.
  aksEnginesNodeLabel: aks.outputs.enginesNodeLabel
  aksEnginesNodeTaint: aks.outputs.enginesNodeTaint
  ingressPublicFqdn: ingress.outputs.publicFqdn
  ingressTlsConfigured: ingress.outputs.tlsConfigured
  ingressTlsMode: ingress.outputs.tlsMode
  ingressTlsCertificateName: ingress.outputs.tlsCertificateName
  ingressTlsSecretUri: ingress.outputs.tlsSecretUri
  ingressTlsExpectedIssuedSecretUri: ingress.outputs.tlsExpectedIssuedSecretUri
  wafPolicyId: ingress.outputs.wafPolicyId
  ingressGatewayId: ingress.outputs.gatewayId
  // #5495: the FHIR edge router's Private Link Service (the Front Door origin). AKS creates it in the node resource group, named by the Service annotation; the NAT subnet is network.bicep snet-fhir-pls. plsSubnetName is empty when fhirPlsEnabled is false.
  aksNodeResourceGroup: aks.outputs.nodeResourceGroup
  plsSubnetName: network.outputs.plsSubnetName
  ingressPublicListenerLocked: publicListenerLocked
}

@description('Stamp PG role-job identity (#5422 decision 10): a PostgreSQL Entra administrator federated to the ServiceAccount loom-health/lhds-pg-admin. The control plane reads it from the lhds-stamp-<id> deployment outputs.')
output pgAdminIdentity object = {
  name: pgAdminIdentity.name
  clientId: pgAdminIdentity.properties.clientId
  principalId: pgAdminIdentity.properties.principalId
}
