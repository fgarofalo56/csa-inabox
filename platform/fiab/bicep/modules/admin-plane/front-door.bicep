// CSA Loom — Front Door Premium + Private Link to ACA
//
// Best UX for the SaaS-feel: global edge, managed cert, WAF, and a
// private-link tunnel into the internal Container Apps env. End users
// hit a public *.azurefd.net (or custom) hostname; traffic exits FD
// edge into the env's internal LB without traversing the public
// internet between FD and ACA.
//
// Cost: ~$330/mo base + traffic + WAF rules.
// Provisioning time: ~5-10 min, but PE approval on ACA env is manual
// the first time (operator clicks Approve in the portal).

targetScope = 'resourceGroup'

@description('Primary region')
param location string = resourceGroup().location

@description('Container Apps env resource ID (for the Private Link origin)')
param caeId string

@description('Container Apps env default domain (used as the origin host header)')
param caeDefaultDomain string

@description('Console FQDN to route to — must be the external-ingress hostname')
param consoleFqdn string

@description('Compliance tags')
param complianceTags object

@description('''DEPRECATED and IGNORED since #3203. The Front Door -> ACA env
private-endpoint approval moved out of an ARM deploymentScript and into the deploy
itself (scripts/csa-loom/approve-cae-private-endpoints.sh), because the script
could not run under a policy denying shared-key storage and its az command did not
support managedEnvironments anyway. Retained so existing callers do not break.''')
param scriptIdentityId string = ''

@description('DEPRECATED and IGNORED since #3203 — there is no longer an approval deployment script to place.')
param scriptLocation string = location

@description('Cache-busting tag so the approval script re-runs on each deploy (idempotent — approve is a no-op once Approved).')
param forceUpdateTag string = utcNow()

// ── ORIGIN RESPONSE TIMEOUT: PINNED, NOT INHERITED (#3472) ──────────────────
//
// Until this change, this template set `originResponseTimeoutSeconds` NOWHERE
// in platform/fiab/bicep, so the edge used whatever the AFD default (60s) or an
// out-of-band portal change left it — and three separate places in this repo
// cited that absence in prose while nothing enforced it. THAT IS NOW HISTORY,
// stated in the past tense because this file is what changed it: the
// `param originResponseTimeoutSeconds` declaration below, and the property of
// the same name on the `fdProfile` (`Microsoft.Cdn/profiles`) resource, declare
// and apply the value. It is a PROFILE-level property — `fdOriginGroup` exists
// in this file and does NOT carry it, so do not go looking there.
// (This one sentence is deliberately cited by SYMBOL, not line number, because
// it is the sentence that has gone stale twice: it said `:121`/`:287` when the
// real lines were 153 and 319, and its round-7 replacement named the wrong
// RESOURCE. It sits at the top of the file, so every comment edit below it
// shifts the numbers it would cite. Every OTHER line number in this comment
// points into a DIFFERENT file, which this file's edits cannot move — a
// different risk, and one this note does not claim to cover.)
// All three citations were updated in the same change to describe the pin
// rather than its absence
// (apps/fiab-console/app/api/help-copilot/reindex/route.ts,
// apps/fiab-console/lib/azure/reindex-job.ts, scripts/ci/reindex-loom-docs.sh).
//
// WHAT IS MEASURED, in this tree, today:
//   * 71 console API routes declare `maxDuration`, and 30 of them declare MORE
//     THAN 60 SECONDS — 11 at 90s, 7 at 120s, 12 at 300s:
//       git grep -h "export const maxDuration" -- 'apps/fiab-console/app/api/**/*.ts'
//     Every one of those 30 is, by its own declaration, allowed to run longer
//     than the un-set edge default would wait for it. That is a template gap
//     regardless of any single incident.
//   * copilot-quality-evals has repeatedly gone red on an EDGE `HTTP 504` for
//     `POST /api/help-copilot/reindex` (runs 33472611043 2026-09-01 and
//     33347903080 2026-08-31; 4 of 12 runs on 2026-08-13) — a handler that
//     returns 202 without awaiting the rebuild.
//
// WHAT IS *NOT* MEASURED, and is therefore NOT asserted here (deploy-integrity
// R7). This value was chosen from the route declarations above, not from a
// reading of the live edge:
//   * the LIVE profile's effective value. No `az cdn profile show` receipt
//     exists for ANY boundary from this change — the estate is paused and Gov
//     is only reachable from an in-boundary runner.
//   * WHY the edge gave up at ~30s when the default is 60s, or whether the POST
//     ever reached a replica.
//   * whether pinning this changes the reindex 504 rate AT ALL. This is not
//     offered as the fix for that; it removes an unpinned variable. The CI half
//     of #3472 (scripts/ci/reindex-loom-docs.sh) is what converts the remaining
//     unknown into a measurement, and it still fails closed either way.
//
// RESIDUAL GAP #1, stated rather than hidden: the AFD portal exposes 16–240s, so
// the 12 routes declaring `maxDuration = 300` exceed ANY value settable here.
// Those must stay async-and-pollable the way the reindex route already is; this
// pin does not cover them and must not be read as covering them.
//
// Pinning it in the template also closes the re-render hazard: an operator's
// portal change to this field was invisible to this module and would be dropped
// by the next apply (the class that blanked the bootstrap admin OID and
// LOOM_ADLS_ACCOUNT).
//
// WHICH BOUNDARIES THIS ACTUALLY COVERS — one module, but not every boundary
// instantiates it (#4373 review §B2, cloud-parity.md). admin-plane/main.bicep
// gates it `if (frontDoorEnabled && containerPlatform == 'containerApps' &&
// deployAppsEnabled)`, and the param files set `frontDoorEnabled` as follows:
//   * true  — commercial-full, commercial, tenant-dmlz (Commercial), gcc-high
//             (GCC-High). Those are the boundaries this value can reach.
//             `commercial.bicepparam` leaves `deployAppsEnabled` unset and has
//             it passed by deploy-fiab-commercial.yml (see its note at :271-275),
//             so its coverage depends on that workflow input, not on the file.
//   * FALSE — il5.bicepparam:419, stated at its :8 as "Front Door not
//             IL5-certified — use AGW only". IL5 NEVER deploys this module.
//   * unset (=> false, main.bicep:1007) — gcc.bicepparam and
//             dlz-attach.bicepparam, which also leave `deployAppsEnabled`
//             unset, so they stand up no apps to front.
// Per cloud-parity.md those four are NOT equivalent states and must not be
// listed as though they were. Re-measured 2026-09-09:
//   * commercial (the live Commercial lane) — EXERCISED.
//     deploy-fiab-commercial.yml deploys it and passes `deployAppsEnabled`.
//   * gcc-high — EXERCISED ONCE, AND IT FAILED. Of its last 12 runs exactly one
//     executed the `Deploy + validate CSA Loom in GCC-High` job: 33519232492
//     (2026-09-01), 33 steps, conclusion `failure`. The other 11 sit at
//     `status: waiting` (environment approval) with that job at 0 steps. A
//     failing job that RAN is a receipt; a waiting one is not.
//   * commercial-full — LATENT, not exercised. Every known invocation overrides
//     `deployAppsEnabled=false` (grep that string in bicep-whatif.yml and
//     loom-drift-check.yml, and no-vaporware.md's from-scratch PHASE 1) — the
//     very gate this module hangs on — so it compiles this value and has never
//     deployed it. Recorded in loom-guardrails.yml's boundary table. (Cited by
//     grep, not line number: loom-guardrails.yml's own copy of this note says
//     `bicep-whatif.yml:291`, which is a `clientSecret` line — the real one is
//     406. That stale citation is out of this PR's lane and is left alone.)
//   * tenant-dmlz — SUPPORTED-IN-CODE, NEVER EXERCISED. `git grep -ln
//     tenant-dmlz.bicepparam -- .github/` returns NOTHING: no workflow
//     references it at all, and loom-guardrails.yml:570-571 records it as
//     having "no automated caller at all (operator/manual only)".
// IL5 sits outside that list entirely (frontDoorEnabled=false) and has no deploy
// receipt of its own either — `gh run list --workflow deploy-fiab-il5.yml`
// returns ZERO runs.
//
// RESIDUAL GAP #2 — CLOSED by #4431, 2026-09-28. This note previously said the
// App Gateway edge "hardcodes `requestTimeout: 30` with no param to override it
// (the only occurrence in the bicep tree) — below 54 of the 71 route
// declarations". All four of those particulars are now false, so the text is
// corrected here rather than left as a signpost to a falsehood:
//   * app-gateway.bicep no longer hardcodes the value. It reads
//     `param consoleRequestTimeoutSeconds`, threaded from
//     platform/fiab/bicep/main.bicep `appGatewayRequestTimeoutSeconds`
//     (default 120, matching THIS module's pin) via admin-plane/main.bicep.
//   * An override path therefore exists, settable per boundary in a
//     .bicepparam.
//   * `requestTimeout` is no longer a bare literal anywhere in the tree.
//   * The route counts were re-measured at 2026-09-28: 81 routes declare
//     `maxDuration`, 64 of them above 30s and 12 at 300s — not 54 of 71. The
//     60s bucket grew from 21 to 31 between the two measurements, which is why
//     a transcribed count goes stale; re-run
//     `git grep -h "export const maxDuration" -- 'apps/fiab-console/app/api/**/*.ts'`
//     rather than quoting either figure.
// What has NOT changed: the App Gateway is still a SEPARATE edge from this
// module, gated alongside it in admin-plane/main.bicep (`module appGateway` /
// `module frontDoor`, same three-way condition), and still stood up by four
// params files — commercial-full, gcc-high, il5 and tenant-dmlz. Both edges are
// handed the SAME origin, `loom-console.${caeDefaultDomain}`, so wherever both
// flags and `deployAppsEnabled` are true the console has two public edges and
// THIS pin still moves only one of them. IL5 remains the boundary where the App
// Gateway is the only edge (`frontDoorEnabled = false`). So this pin closes the
// FRONT DOOR path's edge-timeout gap, with the exercise caveats stated above;
// #4431 closed the App Gateway path's.
@description('Seconds Front Door waits on the origin before giving up. AFD defaults to 60 when unset; 30 of the console\'s API routes declare a maxDuration above that. Portal range is 16-240. Front Door is not deployed on IL5 (frontDoorEnabled=false) — that boundary\'s edge is App Gateway, see #4431.')
@minValue(16)
// BOTH ENDS OF THE RANGE, NOT ONE (#4373 review §5). The description and the
// note above both state the settable range as 16-240, and `maxDuration: 300`
// is called out as exceeding it — but only the floor was enforced, so a caller
// passing 300 compiled fine and was rejected by ARM at deploy time. A bound
// that the docs assert and the type does not is the cheap half of an honest
// claim; 240 makes the rejection a compile-time one.
@maxValue(240)
param originResponseTimeoutSeconds int = 120

resource wafPolicy 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies@2024-02-01' = {
  name: 'wafloomfd${uniqueString(resourceGroup().id)}'
  location: 'global'
  tags: complianceTags
  sku: { name: 'Premium_AzureFrontDoor' }
  properties: {
    policySettings: {
      enabledState: 'Enabled'
      mode: 'Prevention'
      // Request-body inspection is DISABLED by design. The console's BFF (`/api/*`)
      // is a session-gated (Entra) backend-for-frontend that legitimately carries
      // SQL / KQL / OData / Gremlin / GraphQL query text in request bodies (Cosmos
      // Data Explorer, AI Search, ADX, Azure SQL, Gremlin, GraphQL editors). The
      // OWASP SQLI/RCE managed rules (Microsoft_DefaultRuleSet 2.1) inspect both the
      // parsed JSON args AND the raw `InitialBodyContents` (which exclusions cannot
      // cover), so they BLOCK every non-trivial query through Front Door in
      // Prevention mode (verified live 2026-06-01: `SELECT … WHERE … ORDER BY` → 403).
      // A custom Allow rule on `/api/*` did NOT bypass the managed body rules in
      // practice, and per-arg exclusions miss InitialBodyContents — so the only
      // reliable fix is to stop inspecting request bodies. URL / query-string /
      // header / cookie inspection + the Bot Manager rule set all remain ACTIVE, so
      // the public / login / static surface keeps WAF protection; only the request
      // *body* (which the app parses safely and forwards as parameterized data-plane
      // calls) is no longer scanned. Acceptable for an authenticated analytics BFF.
      requestBodyCheck: 'Disabled'
    }
    // ── Custom rules (evaluated BEFORE managed rules) ────────────────────────
    // F12 Git integration: the console's BFF exposes session-gated admin routes
    // under `/api/admin/workspaces/{id}/git/**` (connect / sync / status / meta).
    // Front Door's Microsoft_DefaultRuleSet has a `.git`-exposure rule that 403s
    // any request whose URL path carries the `git` segment — which would block
    // the real ADO/GitHub commit flow. A narrow Allow custom rule, matched on the
    // request URI carrying BOTH `/api/admin/workspaces/` AND `/git`, short-circuits
    // managed-rule evaluation for exactly that admin path family (and nothing
    // else). These routes are Entra-session-gated in the app, body inspection is
    // already disabled (above), and URL/header/cookie + Bot Manager protection
    // still apply to every other path — so this is scoped, not a blanket bypass.
    customRules: {
      rules: [
        // ── Block the VNet-internal service-to-service surface at the edge ────
        // (rel-T10/B3) The `/api/internal/**` routes (copilot tool-dispatch,
        // topology register-domain) are token-gated callbacks the MAF app +
        // setup-orchestrator invoke over the Container Apps INTERNAL network
        // (http://loom-console) — they never traverse Front Door in the
        // legitimate flow. So any request for `/api/internal/` arriving at the
        // PUBLIC edge is illegitimate: block it (403) before it reaches the
        // origin, defense-in-depth on top of the app's shared-token gate. Lowest
        // priority number ⇒ evaluated first. Note this does NOT touch the
        // INTENTIONALLY external `/api/iq/mcp` or `/api/deployment-pipelines/**`
        // Bearer paths — only the `/api/internal/` prefix.
        {
          name: 'BlockInternalApiAtEdge'
          priority: 90
          enabledState: 'Enabled'
          ruleType: 'MatchRule'
          action: 'Block'
          matchConditions: [
            {
              matchVariable: 'RequestUri'
              operator: 'Contains'
              negateCondition: false
              transforms: ['UrlDecode', 'Lowercase']
              matchValue: ['/api/internal/']
            }
          ]
        }
        {
          name: 'AllowAdminWorkspaceGitApi'
          priority: 100
          enabledState: 'Enabled'
          ruleType: 'MatchRule'
          action: 'Allow'
          matchConditions: [
            {
              // RequestUri holds the query string too, and Allow skips every managed rule.
              // So this matches the path from its start: text in a query cannot trigger it.
              matchVariable: 'RequestUri'
              operator: 'RegEx'
              negateCondition: false
              transforms: ['Lowercase']
              matchValue: ['^(https?://[^/?#]+)?/api/admin/workspaces/[^/?#]+/git([/?]|$)']
            }
          ]
        }
      ]
    }
    managedRules: {
      // Exclude Loom's OWN encrypted session cookie from DRS inspection. The
      // `loom_session` value is an AES-256-GCM base64url blob; to the OWASP
      // SQLI/RCE rules that opaque ciphertext looks like an attack payload, so
      // an AUTHENTICATED browser (which always sends it) gets 403'd at Front Door
      // ("The request is blocked") while an anonymous curl (no cookie) passes —
      // exactly the signed-in-only block seen on the Gov console 2026-07-14.
      // Scoped to just this cookie NAME (RequestCookieNames), so every other
      // request part is still fully inspected. Applies to Commercial + Gov.
      // PER RULE SET, not on `managedRules`. ARM rejected the parent-level form
      // outright — measured on run 31435481880:
      //   BadRequest on 'wafloomfdk6mvh5sm6z7do': "Could not find member
      //   'exclusions' on object of type 'ManagedRules'"
      // Microsoft.Network/FrontDoorWebApplicationFirewallPolicies models
      // `managedRules` as a ManagedRuleSetList, whose only members are
      // `managedRuleSets` (+ `exceptionsList` on newer API versions).
      // `exclusions` is a member of each ManagedRuleSet — "the exclusions that
      // are applied to all rules in the set". The parent-level spelling belongs
      // to the APPLICATION GATEWAY policy type, which is a different resource.
      // Schema: learn.microsoft.com/azure/templates/microsoft.network/
      //         2024-02-01/frontdoorwebapplicationfirewallpolicies
      //
      // The intent: exclude Loom's OWN encrypted session cookie from inspection,
      // scoped to that cookie NAME alone. It is applied to the DefaultRuleSet
      // only — Bot Manager REJECTS exclusions outright (see the note on that
      // entry). An earlier revision of this comment said "applied to BOTH sets",
      // which is what the deploy then failed on.
      managedRuleSets: [
        {
          ruleSetType: 'Microsoft_DefaultRuleSet'
          ruleSetVersion: '2.1'
          ruleSetAction: 'Block'
          exclusions: [
            {
              matchVariable: 'RequestCookieNames'
              selectorMatchOperator: 'StartsWith'
              selector: 'loom_session'
            }
            // Entra now appends `&clientdata=e|||microsoftonline.com|none` to the
            // /auth/callback redirect. The raw pipes trip DRS 2.1 and sign-in dies
            // on "The request is blocked" (measured 2026-11-10: 403 with the param,
            // 200 without, on the Commercial and Gov Front Door hosts). Excluded by
            // NAME only: the value is IdP telemetry the console never reads, and
            // every other query arg stays scanned.
            {
              matchVariable: 'QueryStringArgNames'
              selectorMatchOperator: 'Equals'
              selector: 'clientdata'
            }
          ]
        }
        {
          ruleSetType: 'Microsoft_BotManagerRuleSet'
          ruleSetVersion: '1.0'
          // NO `exclusions` HERE. Azure rejects the whole policy:
          //   WebApplicationFirewallPolicy validation failed. More information
          //   "Managed rule set of "Microsoft_BotManagerRuleSet" type does not
          //   support exclusions"
          // Measured on deploy-fiab-commercial run 31468134448 (2026-08-11).
          //
          // #3202 fixed the SCHEMA error — `exclusions` belongs inside each
          // managedRuleSets[] entry, not on the parent `managedRules` object —
          // and that was correct. This is the next layer: the key is accepted by
          // the schema on every set, but only the OWASP-style sets IMPLEMENT it.
          // Bot Manager classifies by client reputation, not by inspecting named
          // request members, so there is nothing for a cookie-name exclusion to
          // exclude.
          //
          // Losing the exclusion here does not weaken the intent. The exclusion
          // exists so the DefaultRuleSet does not inspect Loom's own encrypted
          // session cookie; Bot Manager never inspected it in the first place.
        }
      ]
    }
  }
}

resource fdProfile 'Microsoft.Cdn/profiles@2024-02-01' = {
  name: 'fd-loom-${uniqueString(resourceGroup().id)}'
  location: 'global'
  tags: complianceTags
  sku: { name: 'Premium_AzureFrontDoor' }
  properties: {
    // See the #3472 note above the parameter: template-owned, not inherited.
    originResponseTimeoutSeconds: originResponseTimeoutSeconds
  }
}

// AFD Standard/Premium derives the endpoint's public hostname deterministically
// from the endpoint NAME (loom-console-<hash>.z01.azurefd.net). A bare
// 'loom-console' therefore collides globally with any OTHER hub's endpoint of the
// same name ("That resource name isn't available." — hit live on the centralus
// clean-rebuild while the old eastus2 hub's 'loom-console' endpoint was still up).
// Suffixing with uniqueString(rg.id) makes the name unique per admin-plane RG so a
// new hub can stand up alongside an old one during a migration. Cosmetic only —
// end users reach the console via the vanity custom domain, not this host.
resource fdEndpoint 'Microsoft.Cdn/profiles/afdEndpoints@2024-02-01' = {
  parent: fdProfile
  name: 'loom-console-${uniqueString(resourceGroup().id)}'
  location: 'global'
  tags: complianceTags
  properties: {
    enabledState: 'Enabled'
  }
}

resource fdOriginGroup 'Microsoft.Cdn/profiles/originGroups@2024-02-01' = {
  parent: fdProfile
  name: 'aca-console'
  properties: {
    loadBalancingSettings: {
      sampleSize: 4
      successfulSamplesRequired: 3
      additionalLatencyInMilliseconds: 50
    }
    healthProbeSettings: {
      // Probe the cheap liveness endpoint (no SSR render) rather than '/'.
      probePath: '/api/health'
      probeRequestType: 'GET'
      probeProtocol: 'Https'
      probeIntervalInSeconds: 30
    }
    sessionAffinityState: 'Disabled'
  }
}

// Private Link origin into the Container Apps env. The PE request
// shows up on the env's "Network → Private endpoint connections"
// blade and must be approved manually the first time.
resource fdOrigin 'Microsoft.Cdn/profiles/originGroups/origins@2024-02-01' = {
  parent: fdOriginGroup
  name: 'aca-console-origin'
  properties: {
    hostName: consoleFqdn
    httpPort: 80
    httpsPort: 443
    originHostHeader: consoleFqdn
    priority: 1
    weight: 1000
    enabledState: 'Enabled'
    enforceCertificateNameCheck: true
    sharedPrivateLinkResource: {
      privateLink: { id: caeId }
      privateLinkLocation: location
      groupId: 'managedEnvironments'
      requestMessage: 'Front Door Premium → ACA env (CSA Loom Console)'
    }
  }
}

// ── Front Door -> ACA env Private Link: APPROVED BY THE DEPLOY, NOT BY ARM ────
//
// This was a `Microsoft.Resources/deploymentScripts` (AzureCLI) that approved the
// pending private-endpoint connection the FD origin raises. It is gone, for two
// independent reasons — both measured, neither hypothetical (#3203).
//
// 1. IT COULD NOT RUN. ARM auto-provisions an ephemeral SHARED-KEY staging
//    storage account for a deploymentScript. Any subscription with a policy
//    denying `allowSharedKeyAccess` blocks it:
//        DeploymentScriptOperationFailed  script-loom-fd-aca-pe-approve
//        ErrorCode: KeyBasedAuthenticationNotPermitted
//    deploy-fiab-commercial run 31435481880 — one of four ARM leaves that failed
//    the WHOLE apply, for a step Front Door does not depend on. The mitigation in
//    place was to pass an empty scriptIdentityId on GCC-High/IL5 and tell the
//    operator to click Approve in the portal, which violates
//    auto-bind-by-default.md (a remediation the platform could perform itself)
//    and cloud-parity.md (the sovereign boundaries got the lesser path). MCAPS
//    policy has since reached Commercial too, so the split stopped holding there.
//
// 2. ITS az COMMAND DID NOT WORK EITHER. It called
//    `az network private-endpoint-connection list --id <caeId>`, which answers
//    "Resource ID is invalid. Please check it." for
//    Microsoft.App/managedEnvironments — verified live 2026-08-11. That read was
//    wrapped in `2>/dev/null || true`, so the error became an empty list and the
//    empty list became "nothing pending". The script could only ever time out.
//
// The deploy now runs scripts/csa-loom/approve-cae-private-endpoints.sh with the
// deploy identity: no staging storage, the ARM child path with a probed
// api-version, every failure classified, and idempotent — so a deleted or
// re-raised connection is re-approved on the next deploy instead of erroring.

// ── Optional vanity custom domain (e.g. csa-loom.contoso.ai) ──────────────────
// When the admin supplies a vanity URL at deploy time, create a Front Door
// managed-cert custom domain. The deploy then surfaces the CNAME + _dnsauth TXT
// (outputs below) to add at the DNS provider; once those validate, the domain is
// associated to the route (post-deploy bootstrap, or auto when the DNS zone is
// Azure-managed). Empty vanityDomain → no-op (the *.azurefd.net host still works).
@description('Optional vanity hostname for the console (e.g. csa-loom.contoso.ai). Empty = use the generated Front Door host.')
param vanityDomain string = ''

@description('OPTIONAL. The EXISTING customDomains resource name for vanityDomain, when the estate already has one whose name the convention here would not produce. Empty => derive it. Front Door refuses a second customDomain resource for a host name that is already claimed, so deriving a name that does not match the live resource makes every deploy fail Conflict rather than reconcile it.')
param vanityCustomDomainName string = ''

// The DERIVED name, used only when no existing resource is named.
//
// ADOPT-FIRST (#3287). This estate's live custom domain is named
// `csa-loom-limitlessdata` while the convention below derives
// `csa-loom-limitlessdata-ai` from `csa-loom.limitlessdata.ai` — so the module
// tried to CREATE a second resource for a host name Front Door had already
// claimed, and every apply that supplied a vanity domain failed:
//
//   Conflict: We couldn't create your custom domain. Another custom domain with
//   the same host name already exists.  (on .../csa-loom-limitlessdata-ai)
//
// That is not a naming preference, it is the difference between reconciling the
// estate and being unable to deploy at all. The deploy discovers the live name
// and passes it; the derived form remains the greenfield default.
var vanityNameDerived = empty(vanityDomain) ? 'unused-vanity' : replace(replace(vanityDomain, '.', '-'), '*', 'wild')
var vanityName = empty(vanityCustomDomainName) ? vanityNameDerived : vanityCustomDomainName

resource fdCustomDomain 'Microsoft.Cdn/profiles/customDomains@2024-02-01' = if (!empty(vanityDomain)) {
  parent: fdProfile
  name: vanityName
  properties: {
    hostName: vanityDomain
    tlsSettings: {
      certificateType: 'ManagedCertificate'
      minimumTlsVersion: 'TLS12'
    }
  }
}

resource fdRoute 'Microsoft.Cdn/profiles/afdEndpoints/routes@2024-02-01' = {
  parent: fdEndpoint
  name: 'console-route'
  properties: {
    // ASSOCIATE THE VANITY DOMAIN. This was a hard-coded `[]`, which meant the
    // route served ONLY the default *.azurefd.net host: Front Door had no route
    // bound to the custom hostname, so the edge answered it with a fallback
    // `CN=*.azureedge.net` certificate and every browser reported
    // ERR_CERT_COMMON_NAME_INVALID. Measured live on csa-loom.limitlessdata.ai
    // 2026-08-11 — the custom domain itself was Approved/Succeeded with a
    // ManagedCertificate the whole time; nothing was expired. It simply was not
    // attached to a route.
    //
    // Because the association had to be made out-of-band, it was also invisible
    // to this template and therefore DELETED by any apply that reached this
    // module — the same "a bicep re-render drops whatever is not in the
    // template" class that blanked the bootstrap admin OID and LOOM_ADLS_ACCOUNT.
    //
    // `linkToDefaultDomain` stays Enabled, so the generated *.azurefd.net host
    // keeps working alongside the vanity name (the roll gates and the in-VNet
    // UAT both target it).
    customDomains: empty(vanityDomain) ? [] : [ { id: fdCustomDomain!.id } ]
    originGroup: { id: fdOriginGroup.id }
    supportedProtocols: ['Http', 'Https']
    patternsToMatch: ['/*']
    forwardingProtocol: 'HttpsOnly'
    linkToDefaultDomain: 'Enabled'
    httpsRedirect: 'Enabled'
  }
  dependsOn: [fdOrigin]
}

resource fdSecurityPolicy 'Microsoft.Cdn/profiles/securityPolicies@2024-02-01' = {
  parent: fdProfile
  name: 'console-waf-policy'
  properties: {
    parameters: {
      type: 'WebApplicationFirewall'
      wafPolicy: { id: wafPolicy.id }
      associations: [
        {
          // EVERY DOMAIN `fdRoute` SERVES. The route serves the endpoint's
          // generated *.azurefd.net host (`linkToDefaultDomain: 'Enabled'`) AND,
          // when `vanityDomain` is set, `fdCustomDomain` — so both are listed
          // here, under the same `empty(vanityDomain)` condition the route's
          // `customDomains` uses. Keep this list equal to the route's served
          // domains whenever either changes.
          // Pinned by scripts/ci/__tests__/front-door-security-policy-domains.test.mjs,
          // which compiles this module and compares the two sets for both an
          // empty and a non-empty vanityDomain.
          domains: empty(vanityDomain) ? [ { id: fdEndpoint.id } ] : [ { id: fdEndpoint.id }, { id: fdCustomDomain!.id } ]
          patternsToMatch: ['/*']
        }
      ]
    }
  }
}

output frontDoorProfileId string = fdProfile.id
output frontDoorEndpointHostName string = fdEndpoint.properties.hostName
output frontDoorPublicUrl string = 'https://${fdEndpoint.properties.hostName}'
// Vanity-domain wiring — the deploy surfaces these so the admin can add DNS.
output vanityDomain string = vanityDomain
output vanityPublicUrl string = empty(vanityDomain) ? '' : 'https://${vanityDomain}'
output vanityCnameTarget string = fdEndpoint.properties.hostName
output vanityDnsTxtName string = empty(vanityDomain) ? '' : '_dnsauth.${vanityDomain}'
output vanityValidationToken string = empty(vanityDomain) ? '' : fdCustomDomain.properties.validationProperties.validationToken
output frontDoorOriginGroupId string = fdOriginGroup.id
output wafPolicyId string = wafPolicy.id
output caeDefaultDomainEcho string = caeDefaultDomain

@description('The Container Apps managed environment whose Front Door private-endpoint connection the deploy must approve (scripts/csa-loom/approve-cae-private-endpoints.sh --cae-id).')
output caeIdForPeApproval string = caeId
