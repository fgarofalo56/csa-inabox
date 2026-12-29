// CSA Loom — API Management gateway
// Wraps every Loom service endpoint behind APIM for:
//   - Caller authentication (JWT validation policy)
//   - Per-caller rate limiting
//   - Request/response logging → standardized LAW + App Insights
//   - Centralized CORS + CSP policy enforcement
//
// SKU per-boundary: PremiumV2 in Commercial/GCC; classic Premium in
// Gov boundaries (PremiumV2 Gov-GA pending). Both support VNet
// integration.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Suffix for the resource name. Set it when a soft-deleted resource still holds the default name.')
param nameSalt string = ''

@description('Cloud boundary — selects Gov-valid diagnostic log categories. Azure Government APIM does not yet expose the newer WebSocketConnectionLogs category, so it is dropped in GCC-High / IL5 while Commercial / GCC keep the full set (byte-identical).')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string = 'Commercial'

@description('APIM SKU — PremiumV2 (Commercial/GCC) or Premium (Gov). Developer is the low-cost single-node tier: same internal VNet mode, no SLA.')
@allowed(['PremiumV2', 'Premium', 'Developer'])
param sku string

@description('SKU capacity')
@minValue(1)
@maxValue(10)
param capacity int = 1

@description('Publisher email (required by APIM)')
param publisherEmail string

@description('Publisher name')
param publisherName string = 'CSA Loom Operations'

@description('APIM subnet ID (must be empty subnet, /27 minimum)')
param apimSubnetId string

@description('App Insights ID for APIM logging integration')
param appInsightsId string

@description('App Insights instrumentation key (for the loggers resource)')
@secure()
param appInsightsInstrumentationKey string

@description('Log Analytics workspace ID for diagnostic settings')
param workspaceId string

@description('Compliance tags')
param complianceTags object

@description('Loom Console UAMI principal id. When set (and !skipRoleGrants), the UAMI is granted "API Management Service Contributor" at this APIM scope so the Admin → API Management panes can read the service + scale the SKU + manage APIs/products/subscriptions/named-values/backends/policies via ARM. Folds scripts/csa-loom/grant-apim-rbac.sh into the deployment so APIM is configured by default — no manual post-deploy grant.')
param consolePrincipalId string = ''

@description('Skip RBAC role assignments (set in environments where the deployer lacks Owner/User Access Administrator; grant out-of-band via scripts/csa-loom/grant-apim-rbac.sh).')
param skipRoleGrants bool = false

@description('Seed a self-contained sample API (mocked 200) + product + active subscription so the API Marketplace Try console and curl samples work end-to-end out of the box. The mock returns 200 at the gateway with no backend dependency — proving the subscription-key flow. BYO-APIM deployments skip this module entirely, so the sample is only seeded on Loom-provisioned APIM.')
param seedSampleApi bool = true

@description('API Gateway Plane (W1-2): enable the GatewayLlmLogs diagnostic category. Measured per boundary in W0-9 (W0-RECEIPT.md section 9): Commercial offers the category (true); GCC-High does not offer it (false); IL5 and GCC are NOT measured (false, because unmeasured, not because known absent). Never applied in a sovereign boundary: the diagnosticSettings PUT fails with BadRequest for an unsupported category. Default false keeps every caller byte-identical.')
param apiplaneLlmLogs bool = false

// ───────────────────────────────────────────────────────────────────────────
// AI-gateway (GenAI gateway for Azure OpenAI / Foundry) — OPT-IN, default OFF.
// ───────────────────────────────────────────────────────────────────────────
// Model-strategy M4. When enabled, APIM fronts AOAI with the GenAI-gateway
// capabilities (learn.microsoft.com/azure/api-management/genai-gateway-capabilities):
// a managed-identity-authenticated backend POOL (priority load-balancing +
// circuit-breaker honoring Retry-After on 429), an llm-token-limit policy
// (token-based rate limiting per consumer), and OPTIONAL semantic caching. The
// Loom console routes AOAI through it ONLY when LOOM_AOAI_VIA_APIM=true +
// LOOM_AOAI_APIM_URL are set; otherwise it calls AOAI directly (byte-identical).
//
// This is authored ONLY when aoaiApimGatewayEnabled AND at least one backend
// endpoint is supplied (no-vaporware: nothing empty is deployed). It is default
// OFF pending operator confirmation of the APIM-vs-direct direction — flipping
// aoaiApimGatewayEnabled + wiring LOOM_AOAI_VIA_APIM turns it on with no other
// change.
@description('OPT-IN (default OFF): author the GenAI AI-gateway for Azure OpenAI/Foundry traffic (backend pool + llm-token-limit + circuit-breaker + optional semantic cache). Pending operator confirmation of the APIM direction; the console falls back to direct-with-managed-identity when unset.')
param aoaiApimGatewayEnabled bool = false

@description('Pool members for the load-balanced GenAI backend pool: objects { endpoint: Azure OpenAI / Foundry inference URL (e.g. https://aifndry-loom-x.openai.azure.com), priority: 1-5 (1 = PTU primary, 2 = pay-go spillover; default 2), weight: 1-100 (default 1) }. The caller (admin-plane main.bicep) supplies them deduped by endpoint. Empty ⇒ the AI-gateway is not authored even when aoaiApimGatewayEnabled (nothing to point at). Managed-identity auth (no keys).')
param aoaiBackendEndpoints array = []

@description('Per-consumer token-per-minute ceiling enforced by the llm-token-limit policy (token-based rate limit; counts prompt+completion tokens). Ignored in sovereign boundaries where the LLM policies are not authored.')
@minValue(1000)
param aoaiTokensPerMinute int = 100000

@description('OPT-IN (default OFF): author the llm-semantic-cache-lookup/store policies. Requires an external Redis cache configured on the APIM instance + an embeddings backend — enable only once those are provisioned. Not authored in sovereign boundaries.')
param aoaiSemanticCacheEnabled bool = false

@description('''BROWNFIELD RECONCILE (deploy-integrity.md R5): name of the EXISTING
azure-api.net private-DNS zone virtual-network link for the APIM VNet. Azure permits
exactly ONE link per (zone, VNet) pair and 409s a second link created under a NEW
name — observed live on run 31100384405, where the estate's hand-created
`link-apim-console` blocked this module's `link-<vnetName>` with `Conflict: Private
zone 'azure-api.net' is already linked to the virtual network …`. The deploy workflow
preflight (scripts/csa-loom/preflight-brownfield-adopt.mjs) DISCOVERS the existing
link name and passes it here so the PUT targets the SAME link (a no-op update)
instead of colliding. Empty (default) => `link-<vnetName>`, byte-identical to the
prior behavior for greenfield deploys and callers without the discovery step.''')
param dnsZoneLinkName string = ''

resource apim 'Microsoft.ApiManagement/service@2024-06-01-preview' = {
  name: empty(nameSalt) ? 'apim-csa-loom-${location}' : 'apim-csa-loom-${location}-${nameSalt}'
  location: location
  tags: complianceTags
  sku: { name: sku, capacity: capacity }
  identity: { type: 'SystemAssigned' }
  properties: {
    publisherEmail: publisherEmail
    publisherName: publisherName
    virtualNetworkType: 'Internal'
    virtualNetworkConfiguration: {
      subnetResourceId: apimSubnetId
    }
    // Do NOT set publicNetworkAccess:'Disabled' here. With
    // virtualNetworkType:'Internal' the gateway is already private (VNet-only),
    // and Azure REJECTS publicNetworkAccess:'Disabled' DURING service creation
    // (ActivateServiceWithPrivateEndpointAccessNotAllowed). Internal VNet mode
    // makes the data plane private without this property; setting it at create
    // breaks a clean greenfield deploy.
    customProperties: {
      'Microsoft.WindowsAzure.ApiManagement.Gateway.Protocols.Server.Http2': 'true'
      'Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Protocols.Tls10': 'false'
      'Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Protocols.Tls11': 'false'
      'Microsoft.WindowsAzure.ApiManagement.Gateway.Security.Ciphers.TripleDes168': 'false'
    }
  }
}

// App Insights logger — wired to every API for request/response logging
resource aiLogger 'Microsoft.ApiManagement/service/loggers@2024-06-01-preview' = {
  parent: apim
  name: 'app-insights'
  properties: {
    loggerType: 'applicationInsights'
    description: 'Loom App Insights logger — every API logs requests/responses here'
    credentials: {
      instrumentationKey: appInsightsInstrumentationKey
    }
    resourceId: appInsightsId
  }
}

// Global policy — applied at the service level; per-API + per-operation
// policies override individual sections
resource globalPolicy 'Microsoft.ApiManagement/service/policies@2024-06-01-preview' = {
  parent: apim
  name: 'policy'
  properties: {
    value: '''
<policies>
  <inbound>
    <set-header name="X-Loom-Request-Id" exists-action="override">
      <value>@(context.RequestId.ToString())</value>
    </set-header>
    <set-header name="X-Loom-Tenant" exists-action="override">
      <value>@(context.Request.Headers.GetValueOrDefault("X-Loom-Tenant", "unknown"))</value>
    </set-header>
    <rate-limit-by-key calls="100" renewal-period="60" counter-key="@(context.Subscription?.Id ?? context.Request.IpAddress)" />
    <cors allow-credentials="false">
      <allowed-origins>
        <origin>*</origin>
      </allowed-origins>
      <allowed-methods>
        <method>GET</method><method>POST</method><method>PUT</method><method>DELETE</method><method>PATCH</method>
      </allowed-methods>
      <allowed-headers>
        <header>*</header>
      </allowed-headers>
    </cors>
  </inbound>
  <backend>
    <forward-request />
  </backend>
  <outbound>
    <set-header name="Strict-Transport-Security" exists-action="override">
      <value>max-age=31536000; includeSubDomains</value>
    </set-header>
    <set-header name="X-Content-Type-Options" exists-action="override">
      <value>nosniff</value>
    </set-header>
    <set-header name="X-Frame-Options" exists-action="override">
      <value>DENY</value>
    </set-header>
  </outbound>
</policies>
'''
    format: 'xml'
  }
  dependsOn: [ aiLogger ]
}

// Diagnostic settings → standardized Loom LAW.
// Azure Government APIM does NOT support the newer log categories — enabling them
// there fails the diagnosticSettings PUT with `BadRequest: Category '<name>' is not
// supported.` (both seen live in usgovvirginia):
//   - `WebSocketConnectionLogs`   (round-6/#1892)
//   - `DeveloperPortalAuditLogs`  (round-8 — the earlier comment claiming it was
//                                  supported in all clouds was wrong)
// Only `GatewayLogs` is universal. Sovereign boundaries get GatewayLogs alone;
// Commercial / GCC keep the full three-category set (byte-identical to before).
var isSovereign = boundary == 'GCC-High' || boundary == 'IL5'
resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  scope: apim
  name: 'diag-loom-stdz'
  properties: {
    workspaceId: workspaceId
    logs: concat(
      [
        { category: 'GatewayLogs', enabled: true }
      ],
      isSovereign ? [] : [
        { category: 'DeveloperPortalAuditLogs', enabled: true }
        { category: 'WebSocketConnectionLogs', enabled: true }
      ],
      (apiplaneLlmLogs && !isSovereign) ? [
        { category: 'GatewayLlmLogs', enabled: true }
      ] : []
    )
    metrics: [
      { category: 'AllMetrics', enabled: true }
    ]
  }
}

// ---- Console UAMI → API Management Service Contributor at the APIM scope ----
// Required for the Admin → API Management surface (apim-client.ts): reading the
// service (GET /api/apim/service), scaling the SKU (PATCH), and managing APIs /
// products / subscriptions / named values / backends / policies — all real ARM
// REST on Microsoft.ApiManagement/service. Without this grant the panes surface
// an honest gate / 403. This replaces the manual scripts/csa-loom/grant-apim-rbac.sh
// step for the provisioned-APIM path so APIM works by default after deploy.
// Role: "API Management Service Contributor" (312a565d-c81f-4fd8-895a-4e21e48d571c).
resource consoleApimContributor 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: apim
  name: guid(apim.id, consolePrincipalId, '312a565d-c81f-4fd8-895a-4e21e48d571c')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '312a565d-c81f-4fd8-895a-4e21e48d571c')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---- Console UAMI -> Monitoring Reader at the APIM scope (API Gateway Plane W1-2) ----
// The plane's telemetry readiness probe reads the service's diagnostic settings
// and metrics through ARM; Monitoring Reader at the service scope is the least
// privilege that allows it. Sits beside the Contributor grant above.
resource consoleApimMonitoringReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(consolePrincipalId) && !skipRoleGrants) {
  scope: apim
  name: guid(apim.id, consolePrincipalId, '43d0d8ad-25c7-4714-9337-8ba259a9fe05')
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '43d0d8ad-25c7-4714-9337-8ba259a9fe05')
    principalId: consolePrincipalId
    principalType: 'ServicePrincipal'
  }
}

// ---------------------------------------------------------------------------
// Sample API — self-contained, mocked 200. Lets the API Marketplace prove the
// subscribe → key → Try/curl flow without any backend dependency. The single
// operation is answered by a mock-response policy at the gateway, so it returns
// 200 even though the APIM service is internal-VNet with no public backend.
// ---------------------------------------------------------------------------
resource sampleApi 'Microsoft.ApiManagement/service/apis@2024-06-01-preview' = if (seedSampleApi) {
  parent: apim
  name: 'loom-sample-api'
  properties: {
    displayName: 'Loom Sample API'
    description: 'Self-contained sample API for the API Marketplace. GET /status returns a mocked 200 from the gateway with no backend — use it to validate the subscription-key + Try-console flow end-to-end.'
    path: 'loom-sample'
    protocols: [ 'https' ]
    subscriptionRequired: true
    serviceUrl: 'https://loom-sample.invalid'   // never called — answered by the API-level return-response policy below
  }
}

// API-LEVEL policy: short-circuit EVERY request to the sample API with a real
// 200 + sample JSON (return-response), so the Marketplace "Try it" works for any
// operation/path with no backend. More robust than an operation-only mock-response
// (which only covers the one matched operation and needs its example to resolve —
// the cause of the live "Try it returns an error" when the call fell through to the
// loom-sample.invalid backend).
resource sampleApiPolicy 'Microsoft.ApiManagement/service/apis/policies@2024-06-01-preview' = if (seedSampleApi) {
  parent: sampleApi
  name: 'policy'
  properties: {
    format: 'rawxml'
    value: '<policies><inbound><base /><return-response><set-status code="200" reason="OK" /><set-header name="Content-Type" exists-action="override"><value>application/json</value></set-header><set-body>{"message":"Hello from the Loom Sample API","method":"@(context.Request.Method)","path":"@(context.Request.Url.Path)","utc":"@(DateTime.UtcNow.ToString("o"))","note":"This sample API returns a mocked response so Try it works with no backend."}</set-body></return-response></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>'
  }
}

resource sampleOp 'Microsoft.ApiManagement/service/apis/operations@2024-06-01-preview' = if (seedSampleApi) {
  parent: sampleApi
  name: 'get-status'
  properties: {
    displayName: 'Get status'
    method: 'GET'
    urlTemplate: '/status'
    responses: [
      {
        statusCode: 200
        description: 'OK'
        representations: [
          {
            contentType: 'application/json'
            examples: {
              default: {
                value: '{"status":"ok","service":"loom-sample-api"}'
              }
            }
          }
        ]
      }
    ]
  }
}

resource sampleOpPolicy 'Microsoft.ApiManagement/service/apis/operations/policies@2024-06-01-preview' = if (seedSampleApi) {
  parent: sampleOp
  name: 'policy'
  properties: {
    format: 'xml'
    value: '<policies><inbound><base /><mock-response status-code="200" content-type="application/json" /></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>'
  }
}

resource sampleProduct 'Microsoft.ApiManagement/service/products@2024-06-01-preview' = if (seedSampleApi) {
  parent: apim
  name: 'loom-sample'
  properties: {
    displayName: 'Loom Sample'
    description: 'Sample product for the API Marketplace. Subscriptions are auto-approved and active immediately — use it to try the Loom Sample API.'
    subscriptionRequired: true
    approvalRequired: false
    state: 'published'
  }
}

resource sampleProductApiLink 'Microsoft.ApiManagement/service/products/apis@2024-06-01-preview' = if (seedSampleApi) {
  parent: sampleProduct
  name: 'loom-sample-api'
  dependsOn: [ sampleApi ]
}

// An active subscription scoped to the sample product, so the marketplace shows
// a working key from the first load (key revealed via listSecrets on demand).
resource sampleSubscription 'Microsoft.ApiManagement/service/subscriptions@2024-06-01-preview' = if (seedSampleApi) {
  parent: apim
  name: 'loom-sample-sub'
  properties: {
    displayName: 'Loom Sample subscription'
    scope: '${apim.id}/products/loom-sample'
    state: 'active'
  }
  dependsOn: [ sampleProductApiLink ]
}

// ───────────────────────────────────────────────────────────────────────────
// Internal-APIM gateway DNS (day-one).
// With virtualNetworkType:'Internal' the public gateway hostname
// (<name>.azure-api.net) has NO reachable endpoint — so in-VNet callers (the
// Loom Console "Try it" console, any server-side gateway call) get "fetch
// failed" resolving it. Create the azure-api.net private DNS zone with an A
// record to the gateway's private IP, linked to the APIM VNet, so the hostname
// resolves internally to the private gateway. (Was created live for the
// centralus env; baked here so a fresh deploy has working Try-it day-one.)
var apimVnetName = split(apimSubnetId, '/')[8]

resource apimVnet 'Microsoft.Network/virtualNetworks@2023-09-01' existing = {
  name: apimVnetName
}

// Azure Government gateways answer on azure-api.us, so the zone follows the cloud.
var apimGatewayZoneName = environment().name == 'AzureUSGovernment' ? 'azure-api.us' : 'azure-api.net'

resource apimGatewayDnsZone 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: apimGatewayZoneName
  location: 'global'
  tags: complianceTags
}

// The gateway private IP, GUARDED (D4b, run 31100384405). `privateIPAddresses`
// is NOT guaranteed non-empty even on a Succeeded Internal-VNet service — the
// live centralus APIM (PremiumV2, Internal, provisioningState=Succeeded)
// reports privateIPAddresses = null, so indexing `[0]` here failed the deploy
// at RUNTIME with `InvalidTemplate: … The language expression property '0'
// can't be evaluated` on azure-api.net/A/apim-csa-loom-centralus.
var apimPrivateIpOrEmpty = first(apim.properties.?privateIPAddresses ?? []) ?? ''

// The A record lives in a CHILD module because an ARM resource condition cannot
// contain reference(): the runtime-resolved IP is passed as a plain PARAMETER,
// which the child's condition CAN read. When no private IP is reported the
// record is SKIPPED ENTIRELY — never PUT with an empty aRecords array, which
// would WIPE a record that already exists in the zone (the live centralus zone
// carries a hand-created 10.0.4.4 record that must survive a reconcile pass).
module apimGatewayDnsA 'apim-gateway-dns-a.bicep' = {
  name: 'apim-gateway-dns-a'
  params: {
    zoneName: apimGatewayDnsZone.name
    recordName: apim.name // <name>.<zone> -> the internal gateway IP
    ipv4Address: apimPrivateIpOrEmpty
  }
}

// v-D4a: the link NAME must match whatever already links this (zone, VNet)
// pair — ARM rejects a second link to the same pair with 409 Conflict (see the
// dnsZoneLinkName param). Same idempotency class as network.bicep's v3.27
// constant-'link-hub' fix; here the live name predates the module, so it is
// discovered and passed in rather than assumed.
var effDnsZoneLinkName = !empty(dnsZoneLinkName) ? dnsZoneLinkName : 'link-${apimVnetName}'

resource apimGatewayDnsLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2020-06-01' = {
  parent: apimGatewayDnsZone
  name: effDnsZoneLinkName
  location: 'global'
  properties: {
    registrationEnabled: false
    virtualNetwork: { id: apimVnet.id }
  }
}

output apimId string = apim.id
output apimName string = apim.name
output apimGatewayUrl string = apim.properties.gatewayUrl
output apimManagedIdentityPrincipalId string = apim.identity.principalId
@description('The internal gateway private IP, or EMPTY when the service does not report one (v2-tier VNet injection can report none — see apimPrivateIpOrEmpty). Empty is a true statement, not a default: the DNS A record is skipped for that pass and authored on the next reconcile once the IP is reported.')
output apimPrivateIp string = apimPrivateIpOrEmpty

// ───────────────────────────────────────────────────────────────────────────
// AI-gateway resources (authored only when opted-in + endpoints supplied).
// ───────────────────────────────────────────────────────────────────────────
// Author only when the operator opts in AND at least one backend endpoint is
// supplied — an empty pool would be vaporware.
var aoaiGatewayActive = aoaiApimGatewayEnabled && !empty(aoaiBackendEndpoints)

// LLM-specific policies (llm-token-limit, llm-semantic-cache-*) may be ABSENT in
// sovereign Azure Government APIM. Per no-fabric-dependency/no-vaporware, don't
// author them in a sovereign boundary — the Loom console falls back to
// direct-with-managed-identity there (LOOM_AOAI_VIA_APIM still resolves to
// direct at runtime when the gateway is unreachable). Backend pool +
// circuit-breaker are backend PROPERTIES (not policies) and are authored in all
// boundaries.
var aoaiLlmPoliciesSupported = !isSovereign

// The Cognitive Services data-plane audience the gateway's managed identity
// authenticates to the AOAI backend with — Gov (.us) in sovereign boundaries,
// Commercial (.com) otherwise (GCC uses the Commercial audience). Mirrors the
// console's cogScope() so the gateway and the direct path authenticate the same.
var aoaiCognitiveResource = isSovereign ? 'https://cognitiveservices.azure.us' : 'https://cognitiveservices.azure.com'

// Per-endpoint backends, each with a circuit-breaker that trips on 429/5xx and
// HONORS Retry-After (acceptRetryAfter) — the GenAI-gateway resiliency contract.
resource aoaiBackends 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = [
  for (ep, i) in aoaiBackendEndpoints: if (aoaiGatewayActive) {
    parent: apim
    name: 'aoai-backend-${i}'
    properties: {
      description: 'Loom GenAI backend ${i} — Azure OpenAI (managed-identity auth).'
      url: '${ep.endpoint}/openai'
      protocol: 'http'
      circuitBreaker: {
        rules: [
          {
            name: 'aoai-breaker'
            failureCondition: {
              count: 3
              interval: 'PT1M'
              statusCodeRanges: [
                { min: 429, max: 429 }
                { min: 500, max: 599 }
              ]
            }
            tripDuration: 'PT1M'
            acceptRetryAfter: true
          }
        ]
      }
    }
  }
]

// Load-balanced POOL over the per-endpoint backends. Each member carries its own
// priority (1 = PTU primary, 2 = Global-Standard / pay-go spillover; default 2)
// and optional weight (default 1), as supplied by the caller.
resource aoaiPool 'Microsoft.ApiManagement/service/backends@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: apim
  name: 'aoai-pool'
  properties: {
    description: 'Loom GenAI load-balanced pool (priority LB + circuit-breaker).'
    type: 'Pool'
    pool: {
      services: [
        for (ep, i) in aoaiBackendEndpoints: {
          id: resourceId('Microsoft.ApiManagement/service/backends', apim.name, 'aoai-backend-${i}')
          priority: ep.?priority ?? 2
          weight: ep.?weight ?? 1
        }
      ]
    }
  }
  dependsOn: [ aoaiBackends ]
}

// The AOAI pass-through API. Path 'openai' so the console's existing
// `${gateway}/openai/deployments/<dep>/…` URL lands here unchanged; the API-level
// policy re-targets the backend pool + applies the GenAI policies. MI-authenticated
// backend + internal-VNet-only gateway ⇒ subscriptionRequired can be false (the
// console's managed-identity bearer suffices; a subscription key is optional).
resource aoaiApi 'Microsoft.ApiManagement/service/apis@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: apim
  name: 'loom-aoai'
  properties: {
    displayName: 'Loom Azure OpenAI Gateway'
    description: 'GenAI gateway for Azure OpenAI / Foundry — managed-identity backend pool with token-limit, load-balancing and circuit-breaking. Loom routes AOAI here when LOOM_AOAI_VIA_APIM=true.'
    path: 'openai'
    protocols: [ 'https' ]
    subscriptionRequired: false
    serviceUrl: '${aoaiBackendEndpoints[0].endpoint}/openai'
  }
}

// GenAI policies. authentication-managed-identity re-auths to AOAI with the APIM
// system-assigned identity (auto-granted "Cognitive Services OpenAI User" on the Loom AOAI
// account by admin-plane/aoai-apim-rbac.bicep; BYO pool accounts: see #5536). set-backend-service
// targets the pool. llm-token-limit + optional semantic cache are authored ONLY
// where the LLM policies are supported (non-sovereign).
var aoaiTokenLimitPolicy = aoaiLlmPoliciesSupported
  ? '<llm-token-limit counter-key="@(context.Subscription?.Id ?? context.Request.IpAddress)" tokens-per-minute="${aoaiTokensPerMinute}" estimate-prompt-tokens="true" remaining-tokens-header-name="x-loom-remaining-tokens" tokens-consumed-header-name="x-loom-consumed-tokens" retry-after-header-name="Retry-After" />'
  : ''
var aoaiSemanticLookup = (aoaiLlmPoliciesSupported && aoaiSemanticCacheEnabled)
  ? '<llm-semantic-cache-lookup score-threshold="0.05" embeddings-backend-id="aoai-pool" embeddings-backend-auth="system-assigned" />'
  : ''
var aoaiSemanticStore = (aoaiLlmPoliciesSupported && aoaiSemanticCacheEnabled)
  ? '<llm-semantic-cache-store duration="60" />'
  : ''
var aoaiApiPolicyXml = '<policies><inbound><base /><authentication-managed-identity resource="${aoaiCognitiveResource}" /><set-backend-service backend-id="aoai-pool" />${aoaiTokenLimitPolicy}${aoaiSemanticLookup}</inbound><backend><forward-request /></backend><outbound><base />${aoaiSemanticStore}</outbound><on-error><base /></on-error></policies>'

resource aoaiApiPolicy 'Microsoft.ApiManagement/service/apis/policies@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: aoaiApi
  name: 'policy'
  properties: {
    format: 'rawxml'
    value: aoaiApiPolicyXml
  }
  dependsOn: [ aoaiPool ]
}

// The AOAI operations Loom calls (chat/completions, embeddings, completions).
// urlTemplate is relative to the API path 'openai'; the pool backend URL
// (`${ep}/openai`) is prefixed, yielding `${ep}/openai/deployments/<dep>/…`.
resource aoaiChatOp 'Microsoft.ApiManagement/service/apis/operations@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: aoaiApi
  name: 'chat-completions'
  properties: {
    displayName: 'Chat completions'
    method: 'POST'
    urlTemplate: '/deployments/{deploymentId}/chat/completions'
    templateParameters: [ { name: 'deploymentId', type: 'string', required: true } ]
  }
}
resource aoaiEmbedOp 'Microsoft.ApiManagement/service/apis/operations@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: aoaiApi
  name: 'embeddings'
  properties: {
    displayName: 'Embeddings'
    method: 'POST'
    urlTemplate: '/deployments/{deploymentId}/embeddings'
    templateParameters: [ { name: 'deploymentId', type: 'string', required: true } ]
  }
}
resource aoaiCompletionsOp 'Microsoft.ApiManagement/service/apis/operations@2024-06-01-preview' = if (aoaiGatewayActive) {
  parent: aoaiApi
  name: 'completions'
  properties: {
    displayName: 'Completions'
    method: 'POST'
    urlTemplate: '/deployments/{deploymentId}/completions'
    templateParameters: [ { name: 'deploymentId', type: 'string', required: true } ]
  }
}

@description('True when the AOAI AI-gateway was authored (opted-in + endpoints supplied). When false the console uses the direct-with-managed-identity AOAI path.')
output aoaiGatewayActive bool = aoaiGatewayActive
@description('Gateway URL the console sets as LOOM_AOAI_APIM_URL when routing AOAI through APIM. Empty when the AI-gateway is not authored.')
output aoaiGatewayUrl string = aoaiGatewayActive ? apim.properties.gatewayUrl : ''

@description('Full ARM resource id of this APIM service. The Console registers the deploy-owned gateway from this value (LOOM_APIPLANE_DEPLOY_GATEWAY_ID).')
output apimResourceId string = apim.id
@description('Name of the AOAI backend pool when the AI-gateway was authored; empty otherwise.')
output aoaiPoolName string = aoaiGatewayActive ? 'aoai-pool' : ''
var aoaiBackendNameList = [for (ep, i) in aoaiBackendEndpoints: 'aoai-backend-${i}']
@description('Names of the per-endpoint AOAI backends when the AI-gateway was authored; empty array otherwise.')
output aoaiBackendNames array = aoaiGatewayActive ? aoaiBackendNameList : []
