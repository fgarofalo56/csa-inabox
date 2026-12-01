// LHDS tenant FHIR base through the EXISTING Azure Front Door Premium profile (#5495, W1b).
//
// WHY. Real SMART apps cannot trust the tenant FHIR base while it is the stamp Application Gateway: that
// listener presents a Key Vault SELF-SIGNED certificate (#5345). The issuer is already behind Front Door with
// a trusted certificate (#5413); the FHIR base now is too, so https://<this endpoint host>/{tenant}/fhir
// presents the Front Door certificate. The SMART authorization server derives aud / iss / fhirUser from this
// host (health.bicep cpAuthFhirBaseUrl; decision 13 holds, only the host changes).
//
// WHAT. A DEDICATED endpoint (lhds-fhir-<stamp>), an origin group probing the edge router's /healthz, one
// origin = the FHIR edge router's Private Link Service (an AKS internal load balancer) reached over Front Door Premium PRIVATE
// LINK, one route, a DEDICATED WAF policy in Prevention mode, and a security policy attaching it to this endpoint only.
//
// WHY NOT THE STAMP APPLICATION GATEWAY (#5556, #5560). The first design made the gateway the origin. The stamp gateway is
// network-isolated (subscription feature EnableApplicationGatewayNetworkIsolation) and ARM refuses a Private Link configuration on
// an isolated gateway (ApplicationGatewayNetworkIsolationNotSupportedWithFeature, deploy-health run 46342664556). FHIR traffic
// through Front Door therefore does not touch the gateway at all.
//
// TWO-STEP CREATION (origin and route are gated on plsReady). The Private Link Service is created by AKS when the edge router
// manifest is APPLIED (deploy-health.yml, after the infrastructure deployment), so it does not exist while health.bicep runs.
// A Front Door origin whose Private Link target does not exist is refused. So health.bicep deploys this module with plsReady=false
// (endpoint, origin group, WAF, security policy: the endpoint host exists, and the AS can derive aud / iss / fhirUser from it),
// and deploy-health.yml deploys THIS module again on its own, after the service exists, with plsReady=true (origin and route).
// Every resource is the same PUT either way.
//
// WHY A DEDICATED ENDPOINT AND NOT A SECOND ROUTE ON THE ISSUER ENDPOINT. A route's patternsToMatch allows a
// wildcard only as the LAST segment ('/foo/*', Learn azure/frontdoor/front-door-route-matching), so
// '/{tenant}/fhir/*' cannot be written: the route has to be '/*'. On the issuer endpoint that '/*' would sit
// beside '/auth/*' and '/api/health/pdp/*' (the more specific patterns win) and would need its own WAF policy,
// but a request is inspected by ONE policy and the issuer endpoint is already attached to the issuer's
// (afd-issuer.bicep securityPolicy, patterns '/*'). Giving a different policy to one ROUTE of an endpoint is
// the route-scoped association, which compiles only against a PREVIEW api-version of Microsoft.Cdn
// (2026-04-01-preview in bicep 0.47.16; GA 2025-12-01 has no `routes` on the association). A preview
// api-version in the sovereign boundaries, and a change to the working issuer endpoint, are both worse than a
// second host name. On a FHIR-only endpoint the '/*' route is safe: the origin is the edge router, which
// answers 404 to everything but /healthz and /{tenant}/fhir (edge-router-nginx.conf `location /`).
//
// WHAT '/*' EXPOSES THROUGH THE ROUTER. Only what the edge router serves: GET /healthz (200 "ok", no data) and
// /{tenant}/fhir[/...], which the engine's PDP interceptor authorizes per request. Every other path answers the
// router's 404 OperationOutcome. No control plane API is on this endpoint at all.
//
// ORIGIN LEG IS PLAIN HTTP INSIDE PRIVATE LINK (operator decision 2026-11-29). Front Door refuses a
// self-signed or internal-CA certificate on an HTTPS origin and cannot take a custom root (Learn
// azure/frontdoor/end-to-end-tls), and a public-CA certificate on the gateway was considered and not chosen.
// TLS terminates at Front Door. The trade-off for PHI is recorded in SECURITY-AND-COMPLIANCE.md.
//
// PRIVATE LINK TO THE ROUTER'S PRIVATE LINK SERVICE (Learn azure/frontdoor/standard-premium/how-to-enable-private-link-internal-load-balancer,
// azure/aks/internal-lb "Connect Azure Private Link Service to an AKS internal load balancer"): the origin's sharedPrivateLinkResource
// names the Private Link Service itself (privateLink.id = the service id) and NO groupId: a Private Link Service has no sub-resource
// (groupId applies to Azure PaaS resources such as an Application Gateway frontend or a storage blob endpoint). The service is created by
// AKS from the azure-pls-* annotations on the edge router's internal LoadBalancer Service (edge-router.bicep), in the node resource
// group, under the name this module is given. The connection is Pending until approved; deploy-health.yml runs
// scripts/csa-loom/approve-pls-private-endpoints.sh after this module, which approves ONLY the connection Front Door raised (its
// private endpoint id and this module's exact request message, output requestMessage) and fails the run on any other connection
// (#5558). A deploymentScript cannot run where policy forces shared-key storage off (#3203).
//
// SUBSCRIPTION-RESTRICTED APPROVAL. A Private Link Service can restrict who may request a connection by subscription (visibility and
// auto-approval lists). Front Door's private endpoint lives in a subscription Microsoft manages (Learn private-link: "the private
// endpoint is hosted within a subscription managed by Azure Front Door"), unnamed and not stable, so it cannot be allow-listed: no
// visibility or auto-approval list is set (edge-router.bicep), the approval filter is the control.
//
// ONE ROUTE FOR ALL TENANTS: no per-tenant route, so tenant sprawl never reaches Front Door.
//
// Scope: deployed at resourceGroup scope = the resource group of the existing profile. IL5 / DoD have no
// Front Door: health.bicep does not invoke this module there (supported in code with a warning).

targetScope = 'resourceGroup'

@description('Name of the EXISTING Front Door Premium profile (fd-loom-<suffix>) in this resource group.')
param profileName string

@description('Stamp name, used in the endpoint name.')
param stampName string

@description('#5495: true once the Private Link Service exists (AKS creates it when the edge router manifest is applied): the origin and the route are deployed. false = endpoint, origin group, WAF policy and security policy only (health.bicep default; deploy-health.yml deploys this module again with true after it has read the service back).')
param plsReady bool = false

@description('Resource id of the edge router Private Link Service (the Private Link target). In the AKS node resource group, named by the azure-pls-name annotation (edge-router.bicep). Required when plsReady.')
param plsId string = ''

@description('Region of the Private Link Service (Private Link location): the region of the AKS cluster.')
param plsLocation string

@description('Origin host name. With Private Link Front Door does not resolve it; it is the stamp ingress FQDN for readability in the portal.')
param originHostName string

@description('Tags.')
param tags object = {}

resource profile 'Microsoft.Cdn/profiles@2024-02-01' existing = {
  name: profileName
}

// AFD derives the public host from the endpoint name plus a hash. Capped at the 46-character endpoint name limit.
var endpointName = take('lhds-fhir-${stampName}', 46)

resource endpoint 'Microsoft.Cdn/profiles/afdEndpoints@2024-02-01' = {
  parent: profile
  name: endpointName
  location: 'global'
  tags: tags
  properties: {
    enabledState: 'Enabled'
  }
}

resource originGroup 'Microsoft.Cdn/profiles/originGroups@2024-02-01' = {
  parent: profile
  name: 'lhds-fhir-pls'
  properties: {
    loadBalancingSettings: {
      sampleSize: 4
      successfulSamplesRequired: 3
      additionalLatencyInMilliseconds: 50
    }
    healthProbeSettings: {
      // The edge router's own liveness location (edge-router-nginx.conf): 200 "ok", no data, no token. It proves
      // Front Door -> Private Link Service -> internal LB -> router. It does NOT prove an engine is up.
      probePath: '/healthz'
      probeRequestType: 'GET'
      probeProtocol: 'Http'
      probeIntervalInSeconds: 30
    }
    sessionAffinityState: 'Disabled'
  }
}

// The Private Link request message is the only identity the approval can bind to besides the private endpoint id shape (which
// is attacker-reproducible): it carries the profile, the endpoint and a hash of the profile id, so it is not guessable from the
// service alone. It is compared for EQUALITY by approve-pls-private-endpoints.sh.
var requestMessage = 'Front Door Premium ${profileName}/${endpointName} ${uniqueString(profile.id, stampName)} -> LHDS FHIR edge router Private Link Service'

// HTTP port 80 = the port the internal load balancer Service exposes (edge-router.bicep Service port 80, targetPort the router's
// 8080). The router answers the same locations as on the gateway path.
resource origin 'Microsoft.Cdn/profiles/originGroups/origins@2024-02-01' = if (plsReady) {
  parent: originGroup
  name: 'lhds-pls-origin'
  properties: {
    hostName: originHostName
    httpPort: 80
    httpsPort: 443
    // Front Door sends this as Host (and X-Forwarded-Host): the host the CLIENT used, not the stamp FQDN. The router forwards
    // $host as X-Forwarded-Host and ignores any client X-Original-Host (edge-router-nginx.conf).
    originHostHeader: endpoint.properties.hostName
    priority: 1
    weight: 1000
    enabledState: 'Enabled'
    // Required by Front Door when Private Link is enabled (Learn how-to-enable-private-link-internal-load-balancer); it is inert on
    // the HTTP leg.
    enforceCertificateNameCheck: true
    sharedPrivateLinkResource: {
      privateLink: { id: plsId }
      privateLinkLocation: plsLocation
      requestMessage: requestMessage
    }
  }
}

resource route 'Microsoft.Cdn/profiles/afdEndpoints/routes@2024-02-01' = if (plsReady) {
  parent: endpoint
  name: 'lhds-fhir-route'
  properties: {
    originGroup: { id: originGroup.id }
    supportedProtocols: ['Https']
    // '/{tenant}/fhir/*' is not expressible (a wildcard is valid only at the end of the path), so '/*'. Safe on this
    // FHIR-only endpoint: see the header.
    patternsToMatch: ['/*']
    // Plain HTTP to the origin: TLS terminates at Front Door (see the header).
    forwardingProtocol: 'HttpOnly'
    linkToDefaultDomain: 'Enabled'
    httpsRedirect: 'Enabled'
  }
  dependsOn: [origin]
}

// Dedicated WAF policy (alphanumeric name, deterministic per resource group + stamp): Front Door allows a WAF
// policy in ONE security policy per profile (#5419), so the issuer's policy cannot be reused.
//
// Same managed-rule posture as the issuer policy (afd-issuer.bicep): Premium_AzureFrontDoor, Prevention,
// Microsoft_DefaultRuleSet 2.1, no Bot Manager (SMART apps and backend services are machine clients), request body
// inspection off at THIS layer. FHIR traffic no longer passes the stamp Application Gateway (whose WAF inspects bodies, OWASP 3.2,
// ingress.bicep), so with request body inspection off here NO WAF inspects a FHIR request body on this path: the router has no WAF, and
// the engine's PDP interceptor authorizes the token, not the payload. Turning body inspection on is a measured follow-up (it needs
// the CRUD probe and Inferno run through this policy first, decision 2); it is not done blind.
//
// NO EXCLUSIONS. None is added for a false positive nobody has measured on this policy. They are added when the
// live receipt (CRUD probe and the Inferno SMART run through this host) shows a Front Door WAF log hit, one rule
// and one argument or header name per hit, each recorded with the request that triggered it.
resource wafPolicy 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies@2024-02-01' = {
  name: 'waflhdsfhir${uniqueString(resourceGroup().id, stampName)}'
  location: 'global'
  tags: tags
  sku: { name: 'Premium_AzureFrontDoor' }
  properties: {
    policySettings: {
      enabledState: 'Enabled'
      mode: 'Prevention'
      requestBodyCheck: 'Disabled'
    }
    managedRules: {
      managedRuleSets: [
        {
          ruleSetType: 'Microsoft_DefaultRuleSet'
          ruleSetVersion: '2.1'
          ruleSetAction: 'Block'
        }
      ]
    }
  }
}

resource securityPolicy 'Microsoft.Cdn/profiles/securityPolicies@2024-02-01' = {
  parent: profile
  name: 'lhds-fhir-waf-policy'
  properties: {
    parameters: {
      type: 'WebApplicationFirewall'
      wafPolicy: { id: wafPolicy.id }
      associations: [
        {
          domains: [ { id: endpoint.id } ]
          patternsToMatch: ['/*']
        }
      ]
    }
  }
  dependsOn: [route]
}

@description('Exact request message of the origin Private Link request. The connection Front Door raises carries it as its description; deploy-health.yml passes it to approve-pls-private-endpoints.sh, which approves a connection only on an EXACT match. Empty until plsReady (no origin, no request).')
output requestMessage string = plsReady ? requestMessage : ''

@description('Whether the origin and route exist (plsReady). false = the endpoint, WAF and security policy only.')
output originDeployed bool = plsReady

@description('Public host name of the dedicated FHIR endpoint (<name>-<hash>.z01.azurefd.net).')
output endpointHostName string = endpoint.properties.hostName

@description('Public base the SMART authorization server derives aud / iss / fhirUser from (https://<host>); a tenant FHIR base is <this>/{tenant}/fhir.')
output fhirEdgeBaseUrl string = 'https://${endpoint.properties.hostName}'

@description('Whether a WAF security policy was attached to the FHIR endpoint.')
output wafAttached bool = true
