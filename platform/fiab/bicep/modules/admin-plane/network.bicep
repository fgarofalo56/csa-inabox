// CSA Loom — Admin Plane network foundation
// Hub VNet with subnets for Container Apps Env / AKS, Function App,
// APIM, Private Endpoints, Azure Firewall, Bastion.
// Private DNS zones for all PaaS dependencies.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Hub VNet CIDR')
param hubVnetCidr string

@description('Cloud boundary — affects DNS suffix selection')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

@description('Container platform — determines subnet sizing')
@allowed(['containerApps', 'aks'])
param containerPlatform string

@description('Log Analytics workspace ID for diagnostic settings (optional in first-pass deploy; re-apply once monitoring is provisioned)')
param workspaceId string = ''

@description('Compliance tags')
param complianceTags object

@description('Open the Application Gateway subnet to the internet on 80 and 443. False when no Application Gateway is published.')
param publicEdgeEnabled bool = true

@description('Console UAMI principal id (F15). Granted Network Contributor on this RG so the Console BFF can write NSG security rules + create private endpoints for the workspace Advanced-networking pane. Empty skips the grant.')
param consolePrincipalId string = ''

@description('Skip role grants on re-deploy to avoid RoleAssignmentExists (409).')
param skipRoleGrants bool = false

@description('Deploy the Azure Firewall + its policy + public IP for hub egress filtering. Nothing else in the template consumes the firewall (no forced-tunnel UDRs), so it is safe to disable. Default true. Set false to skip — useful when the firewall-policy re-PUT trips FirewallPolicyUpdateFailed on idempotent reconcile passes, or to reduce cost; the egress appliance can be added back later.')
param firewallEnabled bool = true

@description('''Idempotent-reconcile guard for the hub firewall policy. On a re-PUT,
ARM pushes the firewall *policy* down to every firewall that references it; if the
referenced firewall is in any non-Succeeded provisioning state at that instant the
policy PUT aborts with `FirewallPolicyUpdateFailed: Put on Firewall Policy ... Failed
with 1 faulted referenced firewalls`. On a fresh deploy leave this false (the policy
is created). On a reconcile/redeploy of an environment whose firewall + policy already
exist UNCHANGED, set this true: the module then references the EXISTING policy instead
of re-PUTing it, so the firewall keeps its reference but no policy push is triggered —
sidestepping the faulted-firewall race. Wired from the admin-plane skipRoleGrants flag
(the existing "this is a reconcile pass" signal). Has no effect when firewallEnabled is
false.''')
param firewallPolicyReconcile bool = false

@description('''Private IP the DNS Private Resolver INBOUND endpoint holds, when it
holds a STATIC one. Empty (the default) means dynamic allocation.

BOTH halves of this are IMMUTABLE on the live resource: ARM rejects any deployment
naming an allocation method — or a static address — differing from what the
endpoint was created with, and the rejection fails the WHOLE nested network
template. There is therefore no literal that is correct on every estate, which is
the defect this parameter removes (#3754).

ONE PARAMETER, NOT TWO, and no derived value anywhere: a Static endpoint is fully
described by its address, and a Dynamic one by the absence of it. The lane reads
the live endpoint with scripts/ci/resolve-dns-inbound-allocation.mjs and passes
what it found. A genuinely absent endpoint (greenfield) leaves this empty and the
deploy CREATES a dynamically-allocated one — the behaviour every estate has had
since #2881. An UNREADABLE control plane refuses rather than guessing
(deploy-integrity.md R5.3/R7). Do not replace this with a per-boundary literal in
a .bicepparam — that is the same bug in a different file.''')
param dnsResolverInboundStaticIp string = ''


// =====================================================================
// Subnet calculations
// =====================================================================

// Subnet layout under hubVnetCidr (e.g., 10.0.0.0/16):
// 10.0.0.0/24    - AzureFirewallSubnet
// 10.0.1.0/26    - AzureBastionSubnet
// 10.0.2.0/24    - ContainerAppsEnv / AKS nodes
// 10.0.3.0/24    - Function App (VNet integration)
// 10.0.4.0/24    - APIM internal
// 10.0.5.0/24    - Private Endpoints
// 10.0.6.0/24    - Reserved (future agent runtimes)
// 10.0.7.0/27    - GatewaySubnet (P2S/S2S VPN; /27 is the AzureRM minimum)
// 10.0.8.0/24    - snet-appgw (App Gateway v2 + WAF)
// 10.0.9.0/28    - snet-dns-inbound (DNS Private Resolver inbound)
// 10.0.10.0/24   - snet-pp-vnet-gateway (Power Platform VNet data gateway — delegated)

var firstOctets = take(split(hubVnetCidr, '.'), 2)
var prefix = '${firstOctets[0]}.${firstOctets[1]}'

var subnets = [
  {
    name: 'AzureFirewallSubnet'
    addressPrefix: '${prefix}.0.0/24'
  }
  {
    name: 'AzureBastionSubnet'
    addressPrefix: '${prefix}.1.0/26'
  }
  {
    name: 'snet-container-platform'
    addressPrefix: '${prefix}.2.0/24'
    delegations: containerPlatform == 'containerApps' ? [
      {
        name: 'Microsoft.App/environments'
        properties: { serviceName: 'Microsoft.App/environments' }
      }
    ] : []
    // Microsoft.Storage service endpoint so Lakehouse SHORTCUTS can reach
    // firewalled (defaultAction=Deny) storage accounts via a VNet rule that
    // allows this subnet — the Console Container App has no stable egress IP,
    // so IP allow-lists don't work. See scripts/csa-loom/grant-shortcut-storage-rbac.sh.
    serviceEndpoints: [ { service: 'Microsoft.Storage' } ]
  }
  {
    name: 'snet-functions'
    addressPrefix: '${prefix}.3.0/24'
    delegations: [
      {
        name: 'Microsoft.Web/serverFarms'
        properties: { serviceName: 'Microsoft.Web/serverFarms' }
      }
    ]
  }
  {
    name: 'snet-apim'
    addressPrefix: '${prefix}.4.0/24'
    // APIM VNet injection requires an UNDELEGATED subnet in Azure Government:
    // "API Management service v1 deployment into a Virtual Network requires that
    // the subnet is not delegated to any service" (live GCC-High preflight; also
    // https://aka.ms/apimvnet). Commercial/GCC keep the existing
    // Microsoft.Web/hostingEnvironments delegation (byte-identical); Gov emits an
    // empty delegations array so the APIM control plane accepts the subnet.
    delegations: (boundary == 'GCC-High' || boundary == 'IL5') ? [] : [
      {
        name: 'Microsoft.Web/hostingEnvironments'
        properties: { serviceName: 'Microsoft.Web/hostingEnvironments' }
      }
    ]
  }
  {
    name: 'snet-private-endpoints'
    addressPrefix: '${prefix}.5.0/24'
    privateEndpointNetworkPolicies: 'Disabled'
  }
  {
    name: 'snet-reserved'
    addressPrefix: '${prefix}.6.0/24'
  }
  {
    name: 'GatewaySubnet'
    addressPrefix: '${prefix}.7.0/27'
  }
  {
    name: 'snet-appgw'
    addressPrefix: '${prefix}.8.0/24'
    delegations: [
      {
        name: 'Microsoft.Network/applicationGateways'
        properties: { serviceName: 'Microsoft.Network/applicationGateways' }
      }
    ]
  }
  {
    // DNS Private Resolver inbound endpoint subnet. Pushed to P2S VPN clients
    // as the DNS server (via the hub VNet's custom DNS, set post-deploy by
    // scripts/csa-loom/ensure-vpn-dns-resolver.sh) so they resolve every
    // private FQDN automatically. Delegated + dedicated per resolver reqs.
    name: 'snet-dns-inbound'
    addressPrefix: '${prefix}.9.0/28'
    delegations: [
      {
        name: 'Microsoft.Network/dnsResolvers'
        properties: { serviceName: 'Microsoft.Network/dnsResolvers' }
      }
    ]
  }
  {
    // Power Platform VNet data gateway subnet — a DEDICATED subnet delegated to
    // Microsoft.PowerPlatform/vnetaccesslinks is required to link a Power
    // Platform enterprise policy (VNet integration) so Power BI / Power Apps /
    // Power Automate / VNet data gateways can reach private Loom data sources.
    // Provisioned day-one so the admin → Network → "Data gateway" readiness
    // check is green out of the box (the GatewaySubnet/VPN subnet cannot be used
    // for this; PP requires its own delegated subnet). The remaining step —
    // creating the enterprise policy + granting its principal subnets/join/action
    // — is a Power Platform admin action surfaced as an honest gate.
    name: 'snet-pp-vnet-gateway'
    addressPrefix: '${prefix}.10.0/24'
    delegations: [
      {
        name: 'Microsoft.PowerPlatform/vnetaccesslinks'
        properties: { serviceName: 'Microsoft.PowerPlatform/vnetaccesslinks' }
      }
    ]
  }
]

// =====================================================================
// Hub VNet
// =====================================================================

resource hubVnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: 'vnet-csa-loom-hub-${location}'
  location: location
  tags: complianceTags
  properties: {
    addressSpace: {
      addressPrefixes: [hubVnetCidr]
    }
    subnets: [for s in subnets: {
      name: s.name
      properties: union(
        { addressPrefix: s.addressPrefix },
        contains(s, 'delegations') ? { delegations: s.delegations } : {},
        contains(s, 'privateEndpointNetworkPolicies') ? { privateEndpointNetworkPolicies: s.privateEndpointNetworkPolicies } : {},
        contains(s, 'serviceEndpoints') ? { serviceEndpoints: s.serviceEndpoints } : {}
      )
    }]
  }
}

// =====================================================================
// Network Security Groups (per non-system subnet)
// =====================================================================

var nsgSubnets = filter(subnets, s => !startsWith(s.name, 'Azure') && s.name != 'GatewaySubnet' && s.name != 'snet-dns-inbound')

// Associate NSGs with their corresponding subnets (required by APIM,
// recommended for all workload subnets). One subnet/NSG update per
// non-system subnet — runs after both VNet and NSG resources exist.
@batchSize(1)
resource subnetNsgAttach 'Microsoft.Network/virtualNetworks/subnets@2024-05-01' = [for (s, i) in nsgSubnets: {
  parent: hubVnet
  name: s.name
  properties: union(
    { addressPrefix: s.addressPrefix, networkSecurityGroup: { id: nsgs[i].id } },
    contains(s, 'delegations') ? { delegations: s.delegations } : {},
    contains(s, 'privateEndpointNetworkPolicies') ? { privateEndpointNetworkPolicies: s.privateEndpointNetworkPolicies } : {}
  )
}]

// APIM-in-VNet mandatory inbound NSG rules. An APIM service injected into a VNet
// (virtualNetworkType:'Internal') CANNOT provision unless its subnet NSG allows the
// control-plane management endpoint on TCP 3443 from the `ApiManagement` service tag
// — otherwise the service PUT fails with `ManagementApiRequestFailed: Failed to
// connect to management endpoint <name>.management.azure-api.us:3443 ... in a Virtual
// Network` (seen live in usgovvirginia). The generic DenyInternetInbound (priority
// 4000) would otherwise drop this traffic because the ApiManagement service tag
// resolves to public IPs, so these higher-priority Allow rules are required.
// This is a real APIM-in-VNet requirement for BOTH clouds (not Gov-specific), so it
// is applied unconditionally on the snet-apim NSG. 6390 from AzureLoadBalancer is the
// stv2 infrastructure load-balancer health probe (explicit per Learn, though the
// default AllowAzureLoadBalancerInbound rule also covers it).
// Ref: https://aka.ms/apim-vnet-common-issues / learn.microsoft.com/azure/api-management/api-management-using-with-internal-vnet
// Application Gateway v2 MANDATORY inbound NSG rules. An App Gateway with a V2
// SKU (Standard_v2 / WAF_v2) CANNOT provision if its subnet NSG blocks the
// Gateway-manager health/control traffic on TCP 65200-65535 from the
// `GatewayManager` service tag — ARM rejects the gateway PUT with "Network
// security group nsg-snet-appgw blocks incoming internet traffic on ports
// 65200 - 65535 ... not permitted for Application Gateways that have V2 Sku"
// (seen live in usgovvirginia). The generic DenyInternetInbound (priority 4000)
// otherwise drops it because GatewayManager resolves to public IPs, so these
// higher-priority Allow rules are required. The gateway is internet-facing
// (public frontend IP in app-gateway.bicep), so client 80/443 from Internet is
// also allowed above the deny. AzureLoadBalancer is the stv2 infrastructure
// health-probe path (also covered by the default AllowAzureLoadBalancerInbound
// rule, added explicitly for clarity). Applied unconditionally on the
// snet-appgw NSG — a real App Gateway v2 requirement for BOTH clouds.
// Ref: learn.microsoft.com/azure/application-gateway/configuration-infrastructure#network-security-groups
var appgwNsgRules = [
  {
    name: 'AllowGatewayManagerInbound'
    properties: {
      priority: 200
      access: 'Allow'
      direction: 'Inbound'
      protocol: 'Tcp'
      sourceAddressPrefix: 'GatewayManager'
      sourcePortRange: '*'
      destinationAddressPrefix: '*'
      destinationPortRange: '65200-65535'
    }
  }
  {
    name: 'AllowAzureLoadBalancerInboundAppGw'
    properties: {
      priority: 210
      access: 'Allow'
      direction: 'Inbound'
      protocol: '*'
      sourceAddressPrefix: 'AzureLoadBalancer'
      sourcePortRange: '*'
      destinationAddressPrefix: '*'
      destinationPortRange: '*'
    }
  }
]

// Only a deployment that publishes Loom through the Application Gateway accepts traffic from the internet.
var appGatewayInternetRules = [
  {
    name: 'AllowInternetHttpsInbound'
    properties: {
      priority: 220
      access: 'Allow'
      direction: 'Inbound'
      protocol: 'Tcp'
      sourceAddressPrefix: 'Internet'
      sourcePortRange: '*'
      destinationAddressPrefix: '*'
      destinationPortRange: '443'
    }
  }
  {
    name: 'AllowInternetHttpInbound'
    properties: {
      priority: 230
      access: 'Allow'
      direction: 'Inbound'
      protocol: 'Tcp'
      sourceAddressPrefix: 'Internet'
      sourcePortRange: '*'
      destinationAddressPrefix: '*'
      destinationPortRange: '80'
    }
  }
]

var apimNsgRules = [
  {
    name: 'AllowApimManagementInbound'
    properties: {
      priority: 200
      access: 'Allow'
      direction: 'Inbound'
      protocol: 'Tcp'
      sourceAddressPrefix: 'ApiManagement'
      sourcePortRange: '*'
      destinationAddressPrefix: 'VirtualNetwork'
      destinationPortRange: '3443'
    }
  }
  {
    name: 'AllowApimLoadBalancerInbound'
    properties: {
      priority: 210
      access: 'Allow'
      direction: 'Inbound'
      protocol: 'Tcp'
      sourceAddressPrefix: 'AzureLoadBalancer'
      sourcePortRange: '*'
      destinationAddressPrefix: 'VirtualNetwork'
      destinationPortRange: '6390'
    }
  }
]

resource nsgs 'Microsoft.Network/networkSecurityGroups@2024-05-01' = [for s in nsgSubnets: {
  name: 'nsg-${s.name}'
  location: location
  tags: complianceTags
  properties: {
    securityRules: concat([
      {
        name: 'DenyInternetInbound'
        properties: {
          priority: 4000
          access: 'Deny'
          direction: 'Inbound'
          protocol: '*'
          sourceAddressPrefix: 'Internet'
          sourcePortRange: '*'
          destinationAddressPrefix: '*'
          destinationPortRange: '*'
        }
      }
      {
        name: 'AllowVnetInbound'
        properties: {
          priority: 100
          access: 'Allow'
          direction: 'Inbound'
          protocol: '*'
          sourceAddressPrefix: 'VirtualNetwork'
          sourcePortRange: '*'
          destinationAddressPrefix: 'VirtualNetwork'
          destinationPortRange: '*'
        }
      }
    ], s.name == 'snet-apim' ? apimNsgRules : (s.name == 'snet-appgw' ? concat(appgwNsgRules, publicEdgeEnabled ? appGatewayInternetRules : []) : []))
  }
}]

// =====================================================================
// Azure Bastion (Standard SKU for IL5 compliance)
// =====================================================================

resource bastionPip 'Microsoft.Network/publicIPAddresses@2024-05-01' = {
  name: 'pip-bastion-csa-loom-${location}'
  location: location
  tags: complianceTags
  sku: { name: 'Standard' }
  properties: {
    publicIPAllocationMethod: 'Static'
    publicIPAddressVersion: 'IPv4'
  }
}

// HUB-VNET consumer serialization. Bastion, Firewall and the DNS resolver each
// deploy INTO a hub subnet (AzureBastionSubnet / AzureFirewallSubnet /
// snet-dns-inbound), which is a VNet-level write that flips the hub VNet to
// 'Updating'. Running them in parallel with each other — or with the batched
// subnetNsgAttach subnet patches above — makes one bail with "Virtual network
// in NRP is not in the succeeded provisioning state". Chaining them
// (subnetNsgAttach → bastion → firewall → dnsResolver → inbound) means only one
// hub-VNet write is in flight at a time. Ordering-only; same resources.
resource bastion 'Microsoft.Network/bastionHosts@2024-05-01' = {
  name: 'bastion-csa-loom-${location}'
  location: location
  tags: complianceTags
  sku: { name: 'Standard' }
  dependsOn: [ subnetNsgAttach ]
  properties: {
    ipConfigurations: [
      {
        name: 'ipconfig'
        properties: {
          subnet: {
            id: '${hubVnet.id}/subnets/AzureBastionSubnet'
          }
          publicIPAddress: { id: bastionPip.id }
        }
      }
    ]
    enableTunneling: true
  }
}

// =====================================================================
// Azure Firewall (Premium for TLS inspection in Gov)
// =====================================================================

var firewallSku = boundary == 'IL5' || boundary == 'GCC-High' ? 'Premium' : 'Standard'

var firewallPolicyName = 'fwpol-csa-loom-${location}'

// Create the policy only on a fresh deploy (or a reconcile that intends to update
// it). On a pure reconcile pass (firewallPolicyReconcile=true) we DON'T re-PUT it —
// re-PUTing a firewall policy re-pushes it to its referenced firewall, which faults
// the deploy if that firewall is mid-/post-update (FirewallPolicyUpdateFailed:
// "... Failed with 1 faulted referenced firewalls"). See firewallPolicyReconcile.
//
// ORDERING (added 2026-08-07, refs #3038). firewallPolicyReconcile alone did NOT
// stop the error: runs 31194622139 and 31196922481 both failed here with
// `FirewallPolicyUpdateFailed: Put on Firewall Policy fwpol-csa-loom-<region>
// Failed with 1 faulted referenced firewalls` even though the referenced firewall
// was `Succeeded`, allocated, and Standard-tier at rest. The ARM operation
// timestamps name the cause — the policy had NO dependsOn at all, so ARM
// scheduled it in the FIRST parallel wave, concurrently with the hub VNet PUT:
//
//   16:35:56.372  PT6.9040S   Succeeded  virtualNetworks   vnet-csa-loom-hub-centralus
//   16:35:56.372  PT11.6141S  FAILED     firewallPolicies  fwpol-csa-loom-centralus
//
// Identical start instant. The hub VNet declares AzureFirewallSubnet inline, so
// re-PUTing the VNet transiently faults the firewall attached to that subnet; the
// concurrent policy push then finds its referenced firewall faulted and aborts.
// That is why a hand-run `az network firewall policy update` SUCCEEDS from the
// same "broken" state — at rest there is no concurrent VNet writer.
//
// The firewall resource below was already serialized behind subnetNsgAttach +
// bastion; the POLICY was not, and it is the policy that ARM PUTs first. Give it
// the SAME anchors so the ordering is hub subnets → bastion → policy → firewall,
// and the policy push only ever runs against a quiescent hub.
resource firewallPolicy 'Microsoft.Network/firewallPolicies@2024-05-01' = if (firewallEnabled && !firewallPolicyReconcile) {
  name: firewallPolicyName
  location: location
  tags: complianceTags
  // Serialize behind every hub-subnet writer so the policy push cannot race the
  // VNet PUT that owns AzureFirewallSubnet (see the header). No cycle: the
  // firewall depends on this policy, this policy depends only on the subnet/
  // bastion writers, and bastion already depends on subnetNsgAttach.
  dependsOn: [ subnetNsgAttach, bastion ]
  properties: {
    sku: { tier: firewallSku }
    threatIntelMode: 'Alert'
  }
}

// Existing reference used on reconcile passes so the firewall can keep its policy
// binding without the module re-PUTing (and re-pushing) the policy.
resource firewallPolicyExisting 'Microsoft.Network/firewallPolicies@2024-05-01' existing = if (firewallEnabled && firewallPolicyReconcile) {
  name: firewallPolicyName
}

// Resolve the policy id from whichever path is active.
var firewallPolicyId = firewallPolicyReconcile ? firewallPolicyExisting.id : firewallPolicy.id

resource firewallPip 'Microsoft.Network/publicIPAddresses@2024-05-01' = if (firewallEnabled) {
  name: 'pip-fw-csa-loom-${location}'
  location: location
  tags: complianceTags
  sku: { name: 'Standard' }
  properties: {
    publicIPAllocationMethod: 'Static'
    publicIPAddressVersion: 'IPv4'
  }
}

// The firewall references the policy via firewallPolicyId. On a FRESH deploy
// (firewallPolicyReconcile=false) the policy resource is created in THIS
// deployment, so the firewall MUST wait for the policy to reach a Succeeded
// provisioning state before it is PUT — otherwise ARM can PUT the firewall
// while the policy is still settling and then, when finalizing the policy,
// report `FirewallPolicyUpdateFailed: Put on Firewall Policy ... Failed with 1
// faulted referenced firewalls` (the centralus round-2 symptom). An EXPLICIT
// dependsOn on the just-created policy makes the policy-then-firewall ordering
// deterministic (Learn quickstart pattern: firewallPolicies → azureFirewalls).
// On a reconcile pass the policy is referenced as `existing`, so there is
// nothing to wait on — only depend on the freshly-created policy.
resource firewall 'Microsoft.Network/azureFirewalls@2024-05-01' = if (firewallEnabled) {
  name: 'fw-csa-loom-${location}'
  location: location
  tags: complianceTags
  // Keep the policy-then-firewall ordering (fresh deploy) AND serialize the
  // hub-VNet write after the subnet-NSG attach + Bastion (see the bastion
  // header) so no two hub-subnet writers run concurrently.
  dependsOn: firewallPolicyReconcile ? [ subnetNsgAttach, bastion ] : [ firewallPolicy, subnetNsgAttach, bastion ]
  properties: {
    sku: {
      name: 'AZFW_VNet'
      tier: firewallSku
    }
    firewallPolicy: { id: firewallPolicyId }
    ipConfigurations: [
      {
        name: 'ipconfig'
        properties: {
          subnet: {
            id: '${hubVnet.id}/subnets/AzureFirewallSubnet'
          }
          publicIPAddress: { id: firewallPip.id }
        }
      }
    ]
  }
}

// =====================================================================
// Private DNS zones for every PaaS dependency
// =====================================================================

// B10 — Gov (GCC-High / IL5) private-link DNS suffixes differ from Commercial
// for every zone below. Applied the same boundary conditional the analytics
// zones already use, grounded in Microsoft Learn
// (learn.microsoft.com/azure/private-link/private-endpoint-dns#government) so a
// PE-locked KV / ACR / AppConfig / Search / Event Grid / ACA / AML resolves on
// Gov. GCC (moderate) runs in commercial Azure regions, so only GCC-High / IL5
// switch to the sovereign suffixes.
var baseDnsZones = [
  'privatelink.vaultcore.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'azure.net'}'
  'privatelink.azurecr.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'io'}'
  'privatelink.blob.${environment().suffixes.storage}'
  'privatelink.dfs.${environment().suffixes.storage}'
  'privatelink.azconfig.${boundary == 'GCC-High' || boundary == 'IL5' ? 'azure.us' : 'io'}'
  'privatelink.cognitiveservices.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  'privatelink.openai.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  // Gov Search zone is search.azure.us (NOT search.windows.us) per Learn.
  'privatelink.search.${boundary == 'GCC-High' || boundary == 'IL5' ? 'azure.us' : 'windows.net'}'
  'privatelink.documents.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  'privatelink.servicebus.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'windows.net'}'
  'privatelink.eventgrid.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'net'}'
  'privatelink.azurewebsites.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'net'}'
  // Gov ACA is NOT in Learn's private-endpoint-dns Government table; the suffix
  // is derived from the ACA Government default domain (*.azurecontainerapps.us),
  // which the PE must resolve. Confirm on the Gov proof deploy.
  'privatelink.${location}.azurecontainerapps.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'io'}'
  // Index 13 — legacy AML workspace zone. Gov has no equivalent (the Gov
  // amlworkspace PE resolves on api.ml.azure.us + notebooks.usgovcloudapi.net,
  // indices 14/15), so this stays on the commercial name in all clouds; it is a
  // harmless unused zone in Gov (no matching FQDN → no records).
  'privatelink.azureml.ms'
  'privatelink.api.${boundary == 'GCC-High' || boundary == 'IL5' ? 'ml.azure.us' : 'azureml.ms'}'
  'privatelink.notebooks.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'azure.net'}'
  'privatelink.${location}.kusto.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'windows.net'}'
  // v2.0 — Synapse SQL + Dev endpoints (Dedicated + Serverless + Studio)
  'privatelink.sql.azuresynapse.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'net'}'
  'privatelink.dev.azuresynapse.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'net'}'
  // v2 — Azure Data Factory (Pipeline / Dataset / Trigger editors)
  'privatelink.${boundary == 'GCC-High' || boundary == 'IL5' ? 'datafactory.azure.us' : 'adf.azure.com'}'
  // T95 — Cosmos Gremlin (graph editor). The Gremlin account's private
  // endpoint (groupIds: ['Gremlin']) resolves on a DEDICATED zone, NOT the
  // NoSQL documents zone at index 8. Because the Gremlin account sets
  // publicNetworkAccess: 'Disabled', the wss://<acct>.gremlin.cosmos.azure.*
  // host only resolves when this zone is linked to the hub VNet. Without it
  // the DLZ falls back to the documents zone and the cosmos-gremlin-graph
  // editor fails at runtime. Gov: gremlin.cosmos.azure.us.
  'privatelink.gremlin.cosmos.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  // Governance deploy-readiness (#229) — Microsoft Purview classic Data Map.
  // catalog.bicep deploys the account with publicNetworkAccess='Disabled', so
  // the Console (in the hub VNet) can only reach the data plane
  // ({account}.purview.azure.{tld}/{catalog,scan,policystore}) and Studio
  // ({account}.purviewstudio.azure.{tld}) through PRIVATE ENDPOINTS that resolve
  // on these two zones. Without them the account is unreachable even when
  // provisioned, so /api/governance/purview/status returns a network-error
  // not_configured AFTER a "successful" deploy (the live-centralus symptom).
  // Index 21 = account host, 22 = portal/Studio host (see privateDnsZoneIds).
  // Gov: .purview.azure.us / .purviewstudio.azure.us.
  'privatelink.purview.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  'privatelink.purviewstudio.azure.${boundary == 'GCC-High' || boundary == 'IL5' ? 'us' : 'com'}'
  // #1466 — Azure Databricks workspace (front-end / UI-API private link). The
  // DLZ databricks.bicep deploys the workspace with publicNetworkAccess:
  // 'Disabled', so the Console (in the hub VNet) gets "403 Unauthorized network
  // access to workspace" unless it reaches the workspace privately. A
  // databricks_ui_api private endpoint (DLZ spoke) registers the per-workspace
  // host (adb-<id>.NN.azuredatabricks.net) on this zone; linking the zone to the
  // hub VNet lets the Console resolve it to the PE's private IP. Index 23.
  // Commercial: privatelink.azuredatabricks.net; Gov (GCC-High/IL5):
  // privatelink.databricks.azure.us. Grounded in Microsoft Learn
  // (private-endpoint-dns: Microsoft.Databricks/workspaces, subresources
  // databricks_ui_api / browser_authentication).
  'privatelink.${boundary == 'GCC-High' || boundary == 'IL5' ? 'databricks.azure.us' : 'azuredatabricks.net'}'
  // #53 (2026-07-16) — Azure Cache for Redis (H-band shared cache: query-result
  // cache tier + Direct Lake residency + Broker ledger). hband-shared.bicep
  // deploys the cache with publicNetworkAccess='Disabled', but NO PE/zone was
  // ever wired — the console's redis-cache-client silently fell back to
  // per-replica local tiers ("shared Redis tier unavailable"), which is why
  // rarely-hit monitor reads stayed cold across replicas. Index 24.
  // Gov suffix per Learn private-endpoint-dns: redis.cache.usgovcloudapi.net.
  'privatelink.redis.cache.${boundary == 'GCC-High' || boundary == 'IL5' ? 'usgovcloudapi.net' : 'windows.net'}'
  // #2642 (2026-08) — Azure MANAGED Redis (Microsoft.Cache/redisEnterprise).
  // A DIFFERENT private-link sub-resource ('redisEnterprise', not 'redisCache')
  // on a DIFFERENT zone, so the classic zone above cannot serve it. Azure Cache
  // for Redis is retiring (per the July 2026 Learn revision the creation blocks
  // were withdrawn for all clouds bar the 2026-04-01 public-cloud new-customer
  // block; all caches off 2028-10-01), so hband-shared.bicep now
  // defaults to the managed provider in Commercial and needs this zone for its
  // PE DNS group. Index 25.
  // NO SOVEREIGN VARIANT: Learn's private-endpoint-dns Government table does
  // not list Azure Managed Redis at all, because AMR is not available in Azure
  // Government (Learn, AMR planning FAQ) — Gov deployments stay on the classic
  // zone above. The zone name is therefore NOT boundary-templated; inventing a
  // `*.usgovcloudapi.net` variant would be a guess, and in Gov this zone is
  // created but inert (nothing there resolves *.redis.azure.net).
  //   https://learn.microsoft.com/azure/private-link/private-endpoint-dns
  'privatelink.redis.azure.net'
  // #2958 (2026-08-04) — Azure Files private-link zone, sub-resource 'file'.
  // The MCP persistence account (samcp…, inline in admin-plane/main.bicep) is
  // mounted by loom-mcp as an SMB volume through the managed environment's
  // azureFile storage registration. Loom's bicep does NOT set
  // publicNetworkAccess on it, but the platform Azure Policy assignment
  // `StorageAccount_PublicNetwork_Modify` (effect: modify) does — verified live
  // on 2026-08-04, where the account reports NonCompliant against exactly that
  // assignment, i.e. the seal is pending and lands on the next ARM write. With
  // no `file` private endpoint the SMB mount would then have no network path in.
  // Index 26. Gov suffix comes from environment().suffixes.storage, the same
  // derivation the blob/dfs zones at indices 2/3 already use, so this is correct
  // in every cloud without a boundary conditional.
  //
  // EMPTY-ZONE SAFETY (the hazard in csa_loom_gov_purview_dns_empty_zone): a
  // linked-but-empty privatelink zone only shadows a name when PUBLIC DNS
  // CNAMEs that name into the zone. For Microsoft.Storage that CNAME is created
  // BY the private endpoint, not at account creation — verified empirically on
  // 2026-08-04 against a PE-less, publicNetworkAccess=Disabled account in this
  // estate, whose blob host resolves straight to `blob.<cluster>.store.core.
  // windows.net` with no privatelink hop. So the sibling Azure Files accounts
  // that have no `file` PE (airflow dags/logs, the optional Unity Catalog H2
  // share) keep resolving publicly and are NOT shadowed by this zone. Contrast
  // Purview, where the CNAME exists regardless — which is why an empty zone
  // broke it there and does not here.
  'privatelink.file.${environment().suffixes.storage}'
]

// Azure Government has two Databricks environments. A workspace in the newer one answers at
// adb-<id>.<n>.usgov.databricks.azure.us, whose CNAME is in this zone and not in the one above
// (measured). Appended, so the indexes above stay the same. Index 27.
// https://learn.microsoft.com/azure/databricks/security/privacy/gov-cloud
var isGovCloud = boundary == 'GCC-High' || boundary == 'IL5'
var dnsZones = concat(baseDnsZones, isGovCloud ? [ 'privatelink.usgov.databricks.azure.us' ] : [])

resource privateDnsZones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for zone in dnsZones: {
  name: zone
  location: 'global'
  tags: complianceTags
}]

// v3.27: link name MUST be stable across deploys. Earlier revisions used
// '${zone}/link-hub-${uniqueString(hubVnet.id)}' which broke idempotency:
// once the link existed (any name), ARM rejects a *new* link to the same
// (zone, vnet) pair with a 409 Conflict — the deploy-fiab-commercial
// scheduled workflow has been failing on this for ~3 days. Using a
// constant 'link-hub' (matching what's already in the tenant) lets ARM
// treat subsequent deploys as no-op updates.
resource dnsLinks 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (zone, i) in dnsZones: {
  name: '${zone}/link-hub'
  location: 'global'
  dependsOn: [ privateDnsZones[i] ]
  properties: {
    registrationEnabled: false
    virtualNetwork: { id: hubVnet.id }
  }
}]

// =====================================================================
// Outputs
// =====================================================================

// F15 — Network Contributor (4d97b98b-1d4f-4787-a291-c67834d212e7) on this RG
// for the Console UAMI. Needed so the BFF can: PUT/DELETE NSG securityRules
// (IP firewall + trusted instances) and PUT/DELETE privateEndpoints +
// privateDnsZoneGroups (inbound protection + outbound rules). Azure-native —
// no Microsoft Fabric dependency.
resource networkContributorGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: resourceGroup()
  name: guid(resourceGroup().id, consolePrincipalId, '4d97b98b-1d4f-4787-a291-c67834d212e7')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4d97b98b-1d4f-4787-a291-c67834d212e7')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// VNet diagnostic log categories. Commercial / GCC keep the explicit
// VMProtectionAlerts category (byte-identical to prior behavior). In Azure
// Government (GCC-High / IL5) VNets support NO diagnostic log categories at
// all — round 1 (2026-07-10, usgovvirginia) rejected `VMProtectionAlerts`
// and round 2 rejected categoryGroup 'allLogs' with `supported ones are: ''`
// — so Gov ships a METRICS-ONLY diagnostic setting (empty logs array). Only
// GCC-High / IL5 switch; GCC (moderate) runs in commercial Azure regions and
// keeps the Commercial category.
var vnetDiagLogs = (boundary == 'GCC-High' || boundary == 'IL5')
  ? []
  : [ { category: 'VMProtectionAlerts', enabled: true } ]

// Diagnostic settings → standardized Loom LAW
resource diagVnet 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: hubVnet
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: vnetDiagLogs
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

resource diagFw 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: firewall
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: [
      { categoryGroup: 'allLogs', enabled: true }
    ]
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

resource diagBastion 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(workspaceId)) {
  scope: bastion
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: [
      { category: 'BastionAuditLogs', enabled: true }
    ]
  }
}

// =====================================================================
// DNS Private Resolver — lets P2S VPN clients resolve every privatelink.*
// zone linked to the hub VNet (admin-plane + DLZ Databricks). The hub VNet's
// custom DNS is pointed at the inbound endpoint by the post-deploy bootstrap
// (scripts/csa-loom/ensure-vpn-dns-resolver.sh) — NOT here, because setting it
// at VNet-create time (before the endpoint is up) would break DNS for every
// other resource provisioning in the VNet. The resolver forwards non-private
// names to Azure DNS, so public URLs (incl. the gateway control plane) resolve.
// =====================================================================

resource dnsResolver 'Microsoft.Network/dnsResolvers@2022-07-01' = {
  name: 'dnspr-loom-${location}'
  location: location
  tags: complianceTags
  // Tail of the hub-VNet writer chain (see the bastion header): the resolver
  // links to the hub VNet and its inbound endpoint writes into snet-dns-inbound,
  // so it runs only after the subnet-NSG attach + Bastion + Firewall settle.
  dependsOn: [ subnetNsgAttach, bastion, firewall ]
  properties: {
    virtualNetwork: { id: hubVnet.id }
  }
}

resource dnsResolverInbound 'Microsoft.Network/dnsResolvers/inboundEndpoints@2022-07-01' = {
  parent: dnsResolver
  name: 'inbound'
  location: location
  properties: {
    ipConfigurations: [
      // THE ALLOCATION METHOD IS SUPPLIED, NOT DECIDED HERE (#3754).
      //
      // HISTORY, because this literal has now broken a deploy in BOTH directions
      // and the second break was caused by the fix for the first:
      //
      //   * Originally `Static` + `${prefix}.9.4`. The live COMMERCIAL endpoint
      //     had been created Dynamic, so every Commercial deploy failed:
      //       ... IP allocation method cannot be changed after creation.
      //           ipAllocationMethod=Static, existingIpAllocationMethod=Dynamic
      //     That aborted the whole nested `network` template and with it the
      //     2026-07-23 admin-plane deployment (refs #2775).
      //   * #2881 (2026-08-03) therefore hard-coded `Dynamic` to match Commercial.
      //     The live GCC-High endpoint had been created by the EARLIER template,
      //     so it holds Static — and the exact mirror image has failed every
      //     GCC-High deploy since (deploy-fiab-gcch run 32126019475, ARM leaf on
      //     `admin-plane`):
      //       ... IP allocation method cannot be changed after creation.
      //           .../dnsResolvers/dnspr-loom-usgovvirginia/inboundEndpoints/inbound,
      //           ipAllocationMethod=Dynamic, existingIpAllocationMethod=Static
      //
      // Both literals were correct for the estate they were measured against and
      // wrong for the other. A per-boundary literal in each .bicepparam would only
      // move the guess; the property is immutable, so the ONLY correct source is
      // the live resource. The lane discovers it and passes it in — greenfield
      // (no endpoint) leaves it empty and gets Dynamic, an unreadable control
      // plane refuses. See scripts/ci/resolve-dns-inbound-allocation.mjs.
      //
      // THE ADDRESS IS MEASURED, NOT DERIVED. An earlier revision of this fix
      // emitted `${prefix}.9.4` on the Static branch, reasoning that the /28
      // snet-dns-inbound has this endpoint as its only occupant and that Azure
      // reserves x.x.x.0-3, so the first assignable address is the one the
      // original Static template asked for and the one a Dynamic allocation
      // lands on. That reasoning is sound and it is still only an INFERENCE —
      // and `privateIpAddress` is immutable too, so being wrong would have
      // swapped this failure for the identical one about a different field.
      // Passing the address the live endpoint actually reports removes the last
      // guess from the resource.
      empty(dnsResolverInboundStaticIp)
        ? {
            privateIpAllocationMethod: 'Dynamic'
            subnet: { id: '${hubVnet.id}/subnets/snet-dns-inbound' }
          }
        : {
            privateIpAllocationMethod: 'Static'
            privateIpAddress: dnsResolverInboundStaticIp
            subnet: { id: '${hubVnet.id}/subnets/snet-dns-inbound' }
          }
    ]
  }
}

// Report the address Azure actually assigned rather than the one we assumed.
// scripts/csa-loom/ensure-vpn-dns-resolver.sh points the hub VNet's custom DNS
// at this endpoint, so a hard-coded literal that drifted from reality would
// break VPN name resolution silently.
output dnsResolverInboundIp string = dnsResolverInbound.properties.ipConfigurations[0].privateIpAddress

output hubVnetId string = hubVnet.id
output hubVnetName string = hubVnet.name
output firewallPrivateIp string = firewallEnabled ? firewall!.properties.ipConfigurations[0].properties.privateIPAddress : ''
output bastionId string = bastion.id
output containerPlatformSubnetId string = '${hubVnet.id}/subnets/snet-container-platform'
// The CIDR of the Container Apps infrastructure subnet — the source range every
// in-environment pod (the Console included) draws its IP from. Internal-ingress
// apps that additionally IP-pin their ingress (compute/loom-unity-app.bicep's
// `consoleAllowedCidrs`) need this LITERAL, not the subnet resource id, because
// an ACA `ipSecurityRestrictions` rule takes a CIDR.
//
// READ FROM `subnets`, NOT RE-DERIVED. An earlier revision recomputed
// '${prefix}.2.0/24' at the output; that is a second source of truth for the
// same value, and the day the layout above moves the CAE subnet the IP pin
// would silently allow the WRONG range (or nothing, which locks the Console out
// of its own catalog). Reading the array entry makes the two impossible to drift.
output containerPlatformSubnetPrefix string = filter(subnets, s => s.name == 'snet-container-platform')[0].addressPrefix
output functionsSubnetId string = '${hubVnet.id}/subnets/snet-functions'
output apimSubnetId string = '${hubVnet.id}/subnets/snet-apim'
output privateEndpointsSubnetId string = '${hubVnet.id}/subnets/snet-private-endpoints'
// F15 — the NSG attached to snet-private-endpoints (named nsg-${subnetName} by
// the nsgs loop above). The Advanced-networking pane writes IP-firewall +
// trusted-instance security rules onto this NSG. Threaded into the Console as
// LOOM_NSG_NAME so the BFF targets the right NSG.
output nsgPrivateEndpointsName string = 'nsg-snet-private-endpoints'
output gatewaySubnetId string = '${hubVnet.id}/subnets/GatewaySubnet'
output appGatewaySubnetId string = '${hubVnet.id}/subnets/snet-appgw'
output privateDnsZoneIds object = {
  keyvault: privateDnsZones[0].id
  acr: privateDnsZones[1].id
  blob: privateDnsZones[2].id
  dfs: privateDnsZones[3].id
  appconfig: privateDnsZones[4].id
  cognitiveservices: privateDnsZones[5].id
  openai: privateDnsZones[6].id
  search: privateDnsZones[7].id
  cosmos: privateDnsZones[8].id
  servicebus: privateDnsZones[9].id
  eventgrid: privateDnsZones[10].id
  webapp: privateDnsZones[11].id
  containerapps: privateDnsZones[12].id
  azureml: privateDnsZones[13].id
  azuremlapi: privateDnsZones[14].id
  notebooks: privateDnsZones[15].id
  kusto: privateDnsZones[16].id
  synapseSql: privateDnsZones[17].id
  synapseDev: privateDnsZones[18].id
  // v2 — Azure Data Factory zone (index 19 in the dnsZones array above).
  // Without this key the DLZ never receives a non-empty adfPrivateDnsZoneId, so
  // the ADF factory + SHIR modules silently skip in a clean-sub deploy and the
  // data-pipeline / copy-job / mapping-data-flow editors have no real factory to
  // drive. Exposing it lets main.bicep thread the zone into the landing zone.
  adf: privateDnsZones[19].id
  // T95 — Cosmos Gremlin zone (index 20). The DLZ cosmos-graph-vector module
  // reads adminPlanePrivateDnsZoneIds.cosmosGremlin for the Gremlin PE's DNS
  // group. Without this key it falls back to the NoSQL documents zone and the
  // graph editor's wss:// host never resolves over Private Link.
  cosmosGremlin: privateDnsZones[20].id
  // Governance deploy-readiness (#229) — Microsoft Purview Data Map private
  // endpoint zones. `purview` (index 21) backs the account-host PE (groupId
  // 'account': catalog/scan/policystore data plane the Console probes); studio
  // (index 22) backs the portal PE (groupId 'portal': purviewstudio web host).
  // catalog.bicep consumes both so a PE-locked Purview account is reachable from
  // the hub VNet by default.
  purview: privateDnsZones[21].id
  purviewStudio: privateDnsZones[22].id
  // #1466 — Azure Databricks front-end private-link zone (index 23). The DLZ
  // databricks.bicep reads adminPlanePrivateDnsZoneIds.databricks for the
  // databricks_ui_api PE's DNS group so the PE-locked workspace
  // (publicNetworkAccess Disabled) resolves to a private IP from the hub VNet.
  // Without it the Console hits "403 Unauthorized network access to workspace".
  databricks: privateDnsZones[23].id
  databricksUsgov: isGovCloud ? privateDnsZones[27].id : ''
  // #53 — Azure Cache for Redis zone (index 24). hband-shared.bicep consumes
  // this for the shared cache's PE DNS group so the PE-locked cache resolves
  // privately from the hub VNet (the console cache tier depends on it).
  redis: privateDnsZones[24].id
  // #2642 — Azure MANAGED Redis zone (index 25), sub-resource
  // 'redisEnterprise'. hband-shared.bicep consumes this as
  // privateDnsZoneRedisManagedId when redisBackend='managed' (the Commercial
  // default). Distinct from `redis` above — the classic zone cannot resolve an
  // AMR private endpoint.
  redisManaged: privateDnsZones[25].id
  // #2958 — Azure Files zone (index 26), sub-resource 'file'. admin-plane/
  // main.bicep consumes this for the MCP persistence account's `file` private
  // endpoint DNS group, so the loom-mcp SMB mount survives the platform
  // policy sealing the account's public network access.
  file: privateDnsZones[26].id
}
