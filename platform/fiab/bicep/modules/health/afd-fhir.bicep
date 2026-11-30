// LHDS tenant FHIR base through the EXISTING Azure Front Door Premium profile (#5495, W1b).
//
// WHY. Real SMART apps cannot trust the tenant FHIR base while it is the stamp Application Gateway: that
// listener presents a Key Vault SELF-SIGNED certificate (#5345). The issuer is already behind Front Door with
// a trusted certificate (#5413); the FHIR base now is too, so https://<this endpoint host>/{tenant}/fhir
// presents the Front Door certificate. The SMART authorization server derives aud / iss / fhirUser from this
// host (health.bicep cpAuthFhirBaseUrl; decision 13 holds, only the host changes).
//
// WHAT. A DEDICATED endpoint (lhds-fhir-<stamp>), an origin group probing the edge router's /healthz, one
// origin = the stamp Application Gateway reached over Front Door Premium PRIVATE LINK, one route, a DEDICATED
// WAF policy in Prevention mode, and a security policy attaching it to this endpoint only.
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
// WHAT '/*' EXPOSES THROUGH THE GATEWAY. Only what the edge router serves: GET /healthz (200 "ok", no data) and
// /{tenant}/fhir[/...], which the engine's PDP interceptor authorizes per request. Every other path answers the
// router's 404 OperationOutcome. No control plane API is on this endpoint at all.
//
// ORIGIN LEG IS PLAIN HTTP INSIDE PRIVATE LINK (operator decision 2026-11-29). Front Door refuses a
// self-signed or internal-CA certificate on an HTTPS origin and cannot take a custom root (Learn
// azure/frontdoor/end-to-end-tls), and a public-CA certificate on the gateway was considered and not chosen.
// TLS terminates at Front Door. The trade-off for PHI is recorded in SECURITY-AND-COMPLIANCE.md.
//
// PRIVATE LINK TO THE GATEWAY (Learn azure/frontdoor/how-to-enable-private-link-application-gateway): the origin's
// sharedPrivateLinkResource names the Application Gateway itself (privateLink.id = the gateway id) and the
// frontend IP configuration that carries the gateway's Private Link configuration (groupId). The gateway side
// (private link configuration, dedicated subnet, HTTP listener) is ingress.bicep + network.bicep. The
// connection is Pending until approved; deploy-health.yml runs scripts/csa-loom/approve-agw-private-endpoints.sh
// after the deploy, the same pattern as the issuer's approve-cae-private-endpoints.sh (a deploymentScript
// cannot run where policy forces shared-key storage off, #3203).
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

@description('Resource id of the stamp Application Gateway (the Private Link target).')
param gatewayId string

@description('Name of the gateway frontend IP configuration that carries the Private Link configuration (the Private Link sub-resource, groupId).')
param gatewayFrontendName string

@description('Port of the gateway HTTP listener Front Door connects to (ingress.bicep frontDoorListenerPort).')
@minValue(1)
@maxValue(65535)
param gatewayHttpPort int

@description('Region of the Application Gateway (Private Link location).')
param gatewayLocation string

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
  name: 'lhds-fhir-agw'
  properties: {
    loadBalancingSettings: {
      sampleSize: 4
      successfulSamplesRequired: 3
      additionalLatencyInMilliseconds: 50
    }
    healthProbeSettings: {
      // The edge router's own liveness location (edge-router-nginx.conf): 200 "ok", no data, no token. It proves
      // Front Door -> Private Link -> gateway -> internal LB -> router. It does NOT prove an engine is up.
      probePath: '/healthz'
      probeRequestType: 'GET'
      probeProtocol: 'Http'
      probeIntervalInSeconds: 30
    }
    sessionAffinityState: 'Disabled'
  }
}

resource origin 'Microsoft.Cdn/profiles/originGroups/origins@2024-02-01' = {
  parent: originGroup
  name: 'lhds-agw-origin'
  properties: {
    hostName: originHostName
    httpPort: gatewayHttpPort
    httpsPort: 443
    // The gateway sends the host it received to the router in X-Original-Host, and the router forwards it as
    // X-Forwarded-Host: keep it the host the client used (this endpoint), not the stamp FQDN.
    originHostHeader: endpoint.properties.hostName
    priority: 1
    weight: 1000
    enabledState: 'Enabled'
    enforceCertificateNameCheck: true
    sharedPrivateLinkResource: {
      privateLink: { id: gatewayId }
      privateLinkLocation: gatewayLocation
      groupId: gatewayFrontendName
      requestMessage: 'Front Door Premium -> stamp Application Gateway (LHDS tenant FHIR base)'
    }
  }
}

resource route 'Microsoft.Cdn/profiles/afdEndpoints/routes@2024-02-01' = {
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
// inspection off at THIS layer. The stamp Application Gateway behind it inspects bodies (OWASP 3.2, body check on,
// ingress.bicep), so a body is still inspected once.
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

@description('Public host name of the dedicated FHIR endpoint (<name>-<hash>.z01.azurefd.net).')
output endpointHostName string = endpoint.properties.hostName

@description('Public base the SMART authorization server derives aud / iss / fhirUser from (https://<host>); a tenant FHIR base is <this>/{tenant}/fhir.')
output fhirEdgeBaseUrl string = 'https://${endpoint.properties.hostName}'

@description('Whether a WAF security policy was attached to the FHIR endpoint.')
output wafAttached bool = true
