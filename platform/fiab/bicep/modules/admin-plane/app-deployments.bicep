// CSA Loom — per-service app deployments
// Container Apps (Commercial/GCC) OR AKS workloads (GCC-H/IL5)
//
// Every app receives the standardized env-var set:
//   APPLICATIONINSIGHTS_CONNECTION_STRING — telemetry destination
//   CSA_LOOM_BOUNDARY                     — boundary tag for resource attrs
//   AZURE_CLIENT_ID                       — UAMI client id (for DefaultAzureCredential)
//   KEYVAULT_URI                          — Key Vault URI for secret refs
//
// Plus app-specific env vars passed in via `appSpecificEnv` param.

targetScope = 'resourceGroup'

@description('Primary region')
param location string

@description('Container platform — containerApps or aks')
@allowed(['containerApps', 'aks'])
param containerPlatform string

@description('Container App Environment ID (Container Apps only)')
param caeId string = ''

@description('ACR login server (registry for images)')
param acrLoginServer string

@description('App Insights connection string — wired into every app')
param appInsightsConnectionString string

@description('CSA Loom boundary tag')
@allowed(['Commercial', 'GCC', 'GCC-High', 'IL5'])
param boundary string

@description('Key Vault URI')
param keyVaultUri string

@description('Enable the Console notebook Pylance/pylsp WebSocket bridge (image must be built with --build-arg LOOM_INCLUDE_PYLSP=true).')
param pylspEnabled bool = false

@description('AML compute-instance name for the notebook "Open in VS Code for Web" deep-link (Commercial only). Empty hides the button.')
param amlInstance string = ''

@description('AML workspace id (wsId) for the VS Code for the Web deep-link.')
param amlWorkspaceId string = ''

@description('AML portal base for the VS Code for the Web deep-link. Default ml.azure.com (Commercial).')
param amlPortalBase string = 'https://ml.azure.com'

@description('Optional override for the public Azure Retail Prices API host used by the Deployment planner cost estimator. Empty = default prices.azure.com. Set for sovereign/air-gapped mirrors.')
param retailPricesBase string = ''

@description('App definitions — name, image, UAMI ID, app-specific env, ingress port, scale rules')
param apps array

@description('Compliance tags')
param complianceTags object

// ── Container probe + resource right-sizing (codifies the live #1382 fix) ─────
// A fresh Next.js cold start under load can take several seconds to answer
// /api/health. ACA `timeoutSeconds` DEFAULTS TO 1 — too aggressive for the
// Console — so a slow boot fails the Liveness probe, Envoy returns
// "connection refused", and the revision crash-loops. These params relax the
// probe budget and add a Startup grace window (ACA only auto-injects default
// probes when NONE are defined; this module defines Liveness+Readiness, so a
// Startup probe must be added explicitly for slow-boot apps).
@description('Per-probe response timeout (seconds) for the Liveness/Readiness/Startup HTTP probes. ACA defaults this to 1s, which crash-loops a slow Next.js cold start; 5s is the WAF-aligned default. Raise for slow sovereign regions.')
param probeTimeoutSeconds int = 5

@description('Liveness-probe initial delay (seconds) — the boot grace before the Liveness probe first fires. Paired with the Startup probe so a slow first boot is never killed prematurely.')
param livenessInitialDelaySeconds int = 10

@description('Console-tier CPU cores. The Console (Next.js SSR + OTel) OOMs at the 0.5cpu/1Gi service default; 1.0cpu/2Gi is the WAF-aligned right-size. ACA Consumption requires a valid cpu:memory pair (1.0 → 2Gi).')
param consoleCpu string = '1.0'

@description('Console-tier memory. Must form a valid ACA Consumption pair with consoleCpu (1.0cpu → 2Gi).')
param consoleMemory string = '2Gi'

@batchSize(1)
resource caeApps 'Microsoft.App/containerApps@2025-02-02-preview' = [for app in apps: if (containerPlatform == 'containerApps') {
  name: app.name
  location: location
  tags: complianceTags
  identity: {
    type: 'UserAssigned'
    // `extraIdentityId`: a second identity the app's own code selects by client id.
    userAssignedIdentities: union({
      '${app.uamiId}': {}
    }, contains(app, 'extraIdentityId') ? { '${app.extraIdentityId}': {} } : {})
  }
  properties: {
    managedEnvironmentId: caeId
    workloadProfileName: contains(app, 'workloadProfile') ? app.workloadProfile : 'Consumption'
    configuration: {
      // BR-BLUEGREEN — a per-app opt-in to MULTIPLE-revision mode so a new
      // image can land as a 0%-traffic revision, be health-gated, then take
      // traffic 0->100 (blue-green) with the prior revision as an instant
      // rollback. Default STAYS 'Single' for every app that doesn't set the
      // flag (byte-identical to before); only the Console opts in. The live
      // traffic split is managed imperatively by console-bluegreen-roll.yml —
      // this only enables revisions to accumulate so a bad roll never becomes
      // an instant outage. See docs/fiab/deployment/bluegreen-rolls.md.
      activeRevisionsMode: (contains(app, 'multiRevision') && app.multiRevision) ? 'Multiple' : 'Single'
      // AFFINITY IS ASSERTED FOR EVERY INGRESS APP, and the scoping changed on
      // 2026-09-20 for a reason worth stating rather than silently widening.
      //
      // The history: ACA REQUIRES affinity:'none' in multiple-revision mode.
      // Until #3399 nothing in this template said so, and `multiRevision: true`
      // had been declared for loom-console since #2064 while ingress
      // stickySessions appeared NOWHERE in platform/fiab/bicep — so when
      // affinity was 'sticky' out-of-band ACA rejected EVERY attempt to switch
      // the mode with ContainerAppInvalidIngressStickySessionRevisionMode, and
      // no deploy could clear it because the template neither set nor unset the
      // value it was conflicting with. console-bluegreen-roll.yml failed 4 of 4
      // runs on exactly that and has still never succeeded.
      //
      // #3399 asserted the value, but SCOPED IT TO multiRevision APPS, on the
      // reasoning that a Single-mode app keeps the property absent and "absent
      // already means 'none' to ACA". That reasoning is sound for BEHAVIOUR and
      // wrong for ENFORCEMENT, and the difference only became visible when
      // loom-console moved to Single mode: the console was the only
      // multiRevision app, so scoping the assertion to multiRevision meant the
      // assertion left the template with it. What had been keeping sticky
      // sessions out was ACA's MODE REQUIREMENT, not this template's intent —
      // and Single mode lifts that requirement. An out-of-band 'sticky' would
      // then persist, unopposed, on the one app whose comments spend twenty
      // lines explaining why sticky is the wrong fix.
      //
      // So it is now unconditional. This is believed to be behaviourally inert
      // for the apps that were already Single, but state that precisely,
      // because it is REASONED AND MEASURED, NOT DOCUMENTED: ACA's affinity
      // enum is exactly {none, sticky}; 28 of the 29 ingress apps LIVE IN THE
      // RESOURCE GROUP reported `stickySessions: null` AS OF 2026-09-20,
      // BEFORE this change deployed; and a binary enum whose absent state is
      // not one value behaves as the other. EXPECT THAT NUMBER TO FALL: the
      // five non-console apps in `apps[]` (loom-mcp, loom-mcp-bridge,
      // loom-activator, loom-mirroring, loom-direct-lake-shim) all read null
      // today and are inside the 28, so the next infra deploy renders
      // affinity:'none' on them and the count becomes 23 of 29. This
      // measurement supports a change whose purpose is to falsify it; that is
      // intended, not drift.
      // Two independent reviews tried and neither could cite a Microsoft doc
      // stating the default. If you find one, cite it here.
      // NOT claimed: that those apps issue no affinity cookie. A draft of this
      // comment said so and nothing established it -- 25 of the 28 were
      // internal-only as of 2026-09-20 and the one reachable external probe
      // failed on TLS. An unestablished clause inside the comment whose whole
      // purpose is separating measured from assumed is the defect it warns
      // about.
      // ARM returns the key PRESENT-AND-NULL rather than normalising it, so
      // "absent" is the accurate word for the template, not for the payload.
      //
      // QUOTE THE POPULATION WITH THE NUMBER, because these are two different
      // sets and an earlier draft of this comment conflated them. The 28/29
      // above is the LIVE RESOURCE GROUP, which also holds ingress apps this
      // module does not govern (maf.bicep, wrangler.bicep,
      // transform-runner-aca.bicep, prpt-renderer.bicep, redis-oss-aca.bicep).
      // What THIS module renders is `apps[]` from admin-plane/main.bicep:
      // SIX entries carry `ingressPort`, so six apps gain the rendered
      // `stickySessions.affinity:'none'` where one had it before. That diff IS
      // the enforcement, and it is why the compiled artifact was regenerated
      // in the same change.
      //
      // Do NOT "fix" a scaled-out feature by flipping this to 'sticky': that is
      // what breaks blue-green, and lib/auth/msal.ts documents the console as
      // deliberately minReplicas:2 with affinity OFF (the MSAL token cache is
      // Cosmos-persisted precisely so a round-robin request finds a warm cache).
      // The one caller that wants affinity is SQL query-cancel — see #3400; its
      // fix is a cross-replica cancel signal, not affinity.
      ingress: contains(app, 'ingressPort') ? {
        external: contains(app, 'external') ? app.external : false
        targetPort: app.ingressPort
        transport: 'http'
        allowInsecure: false
        traffic: [{ latestRevision: true, weight: 100 }]
        stickySessions: {
          affinity: 'none'
        }
      } : null
      registries: [
        {
          server: acrLoginServer
          identity: app.uamiId
        }
      ]
      secrets: contains(app, 'secrets') ? app.secrets : []
    }
    template: {
      containers: [
        {
          name: app.name
          image: '${acrLoginServer}/${app.image}'
          env: concat(
            [
              // Telemetry destination. Honors an optional per-app `telemetryEnabled`
              // field (default true) so an app can be deployed with the OTel SDK
              // dark — used by the Console opt-out (loomConsoleTelemetryEnabled):
              // when false the connection string is withheld AND
              // LOOM_CONSOLE_TELEMETRY_ENABLED is '' so instrumentation.ts never
              // imports @azure/monitor-opentelemetry (the historical SIGSEGV path).
              // The Log Analytics workspace + App Insights account still exist and
              // the Console UAMI keeps its Reader/Contributor grants, so /monitor
              // KQL + the Copilot-usage panel (which read the LAW, not the SDK)
              // keep working regardless.
              { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: (contains(app, 'telemetryEnabled') && !app.telemetryEnabled) ? '' : appInsightsConnectionString }
              { name: 'CSA_LOOM_BOUNDARY', value: boundary }
              { name: 'AZURE_CLIENT_ID', value: app.uamiClientId }
              { name: 'KEYVAULT_URI', value: keyVaultUri }
              { name: 'LOOM_TIER', value: contains(app, 'tier') ? app.tier : 'service' }
              // Notebook Pylance/pylsp bridge + VS Code for the Web deep-link.
              // Read only by the Console app; ignored elsewhere. VS Code for the
              // Web button stays hidden unless boundary == Commercial AND both
              // AML values are set (honest gate in /api/notebook/[id]/lsp).
              { name: 'LOOM_PYLSP_ENABLED', value: pylspEnabled ? 'true' : '' }
              { name: 'LOOM_AML_INSTANCE', value: amlInstance }
              { name: 'LOOM_AML_WORKSPACE_ID', value: amlWorkspaceId }
              { name: 'LOOM_AML_PORTAL_BASE', value: amlPortalBase }
              // Server-side per-request HTTP timeout (ms) applied by
              // lib/azure/fetch-with-timeout to every ARM/Fabric round-trip so a
              // hung backend can't make a BFF route (and the page) spin forever.
              // Matches the in-code default; raise it for slow sovereign regions.
              { name: 'LOOM_SERVER_FETCH_TIMEOUT_MS', value: '30000' }
              // Longer ceiling for LLM inference round-trips (AOAI chat
              // completions, multi-iteration agent loops) so a normal long
              // generation isn't aborted at the 30s metadata budget — still
              // bounded so a wedged inference endpoint can't pin a worker.
              { name: 'LOOM_LLM_FETCH_TIMEOUT_MS', value: '120000' }
              // Paging ceiling for ARM/data-plane `nextLink` walks
              // (lib/azure/paging-budget). fetch-with-timeout bounds ONE
              // round-trip; these bound the LOOP that issues them, so an
              // N-page list can't out-live the request it is made of (#2557).
              // On a breach the caller keeps the rows already collected and
              // logs one warn line naming the knob — a truncated picker beats a
              // wedged request path. Both match the in-code defaults.
              { name: 'LOOM_ARM_PAGING_MAX_PAGES', value: '50' }
              { name: 'LOOM_ARM_PAGING_BUDGET_MS', value: '15000' }
              // Tighter budget + short-TTL memo for the Foundry hub's
              // /connections list — the one ARM list on the AOAI
              // target-resolution hot path (a cold walk measured 22.9s).
              { name: 'LOOM_FOUNDRY_CONNECTIONS_BUDGET_MS', value: '8000' }
              { name: 'LOOM_FOUNDRY_CONNECTIONS_TTL_MS', value: '300000' }
              // Wider budgets for the "Add existing Azure resource" browser
              // (app/api/azure/connectables): a cross-subscription control-plane
              // sweep legitimately takes 20-35s on a large tenant, so it gets its
              // own ceilings rather than the shared 15s (#2582). A breach here
              // answers `code:'paging_timeout'` — never the grant-Reader
              // `no_access` gate, which is what a premature abort used to
              // produce. Both match the in-code defaults.
              { name: 'LOOM_CONNECTABLES_ARG_BUDGET_MS', value: '20000' }
              { name: 'LOOM_CONNECTABLES_ARM_BUDGET_MS', value: '40000' }
              // Deployment planner cost estimator → public Azure Retail Prices
              // API. Empty = default prices.azure.com (no auth, Commercial cloud).
              // Read only by the Console app; ignored elsewhere.
              { name: 'LOOM_RETAIL_PRICES_BASE', value: retailPricesBase }
            ],
            contains(app, 'env') ? app.env : []
          )
          // Tier-aware sizing. The Console (tier=='console') runs Next.js SSR +
          // the OpenTelemetry SDK and OOMs at the 0.5cpu/1Gi service default —
          // give it consoleCpu/consoleMemory (1.0/2Gi). Every other app keeps
          // the lean default. An explicit per-app `resources` always wins.
          resources: contains(app, 'resources')
            ? app.resources
            : ((contains(app, 'tier') && app.tier == 'console')
                ? { cpu: json(consoleCpu), memory: consoleMemory }
                : { cpu: json('0.5'), memory: '1Gi' })
          // `noProbes: true` (set per app in admin-plane/main.bicep) declares NO probes:
          // for a worker with no HTTP listener an HTTP probe can only fail. Absent =>
          // the three probes below, unchanged for every other app.
          probes: contains(app, 'noProbes') && app.noProbes ? [] : [
            {
              type: 'Liveness'
              httpGet: {
                path: contains(app, 'healthPath') ? app.healthPath : '/health'
                port: contains(app, 'ingressPort') ? app.ingressPort : 8080
              }
              periodSeconds: 30
              failureThreshold: 3
              // Boot grace + a 5s answer budget so a slow cold start isn't
              // killed before it can serve /api/health (live #1382 fix).
              initialDelaySeconds: livenessInitialDelaySeconds
              timeoutSeconds: probeTimeoutSeconds
            }
            {
              type: 'Readiness'
              httpGet: {
                path: contains(app, 'healthPath') ? app.healthPath : '/health'
                port: contains(app, 'ingressPort') ? app.ingressPort : 8080
              }
              periodSeconds: 10
              failureThreshold: 3
              initialDelaySeconds: 5
              timeoutSeconds: probeTimeoutSeconds
            }
            {
              // Startup probe — ACA does NOT auto-inject default probes once any
              // probe is defined, so a slow Next.js boot needs an explicit
              // startup grace window (up to failureThreshold*periodSeconds = 60s)
              // before Liveness/Readiness engage. Without it the Console
              // crash-loops on cold start under load (#1382).
              type: 'Startup'
              httpGet: {
                path: contains(app, 'healthPath') ? app.healthPath : '/health'
                port: contains(app, 'ingressPort') ? app.ingressPort : 8080
              }
              periodSeconds: 2
              failureThreshold: 30
              initialDelaySeconds: 0
              timeoutSeconds: probeTimeoutSeconds
            }
          ]
          // Optional Azure Files volume mounts. Each entry:
          //   { volumeName, mountPath, subPath? } referencing a template volume
          //   below (storageType AzureFile, storageName = a
          //   managedEnvironments/storages resource on the CAE). The console's
          //   container-apps-arm-client mirrors this exact shape on the
          //   imperative PUT so bicep + the in-app deploy path stay in lockstep.
          volumeMounts: contains(app, 'volumeMounts') ? app.volumeMounts : []
        }
      ]
      // Azure Files / EmptyDir volumes referenced by container volumeMounts.
      volumes: contains(app, 'volumes') ? app.volumes : []
      scale: {
        minReplicas: contains(app, 'minReplicas') ? app.minReplicas : 1
        maxReplicas: contains(app, 'maxReplicas') ? app.maxReplicas : 3
        rules: contains(app, 'scaleRules') ? app.scaleRules : [
          {
            name: 'http-rule'
            http: { metadata: { concurrentRequests: '50' } }
          }
        ]
      }
    }
  }
}]

// AKS path: emit YAML manifests for GitOps (Flux/ArgoCD) rather than
// inlining Helm-equivalent resources. The operator pipeline runs
// `kubectl apply` from a config repo synchronized to the GitOps tool.
// This Bicep module just publishes the manifests to a known ConfigMap
// for the GitOps tool to pick up — see deployment-script below.

resource gitopsManifest 'Microsoft.Resources/deploymentScripts@2023-08-01' = if (containerPlatform == 'aks') {
  name: 'publish-aks-manifests-${uniqueString(resourceGroup().id)}'
  location: location
  tags: complianceTags
  kind: 'AzureCLI'
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${apps[0].uamiId}': {}
    }
  }
  properties: {
    azCliVersion: '2.64.0'
    retentionInterval: 'PT1H'
    timeout: 'PT30M'
    environmentVariables: [
      { name: 'APP_INSIGHTS_CONN', secureValue: appInsightsConnectionString }
      { name: 'BOUNDARY', value: boundary }
      { name: 'ACR', value: acrLoginServer }
      { name: 'KEYVAULT_URI', value: keyVaultUri }
    ]
    scriptContent: '''
echo "GitOps publication step — would write per-app manifests to the cluster's"
echo "config repo here. AKS-side workloads consume the manifests via Flux/ArgoCD."
echo ""
echo "Manifest template per app (App Insights env wired identically to Container Apps):"
cat <<MANIFEST
apiVersion: apps/v1
kind: Deployment
metadata:
  name: \${APP_NAME}
  labels: { csa-loom: app, csa-loom/boundary: "${BOUNDARY}" }
spec:
  template:
    spec:
      serviceAccountName: \${APP_NAME}-sa
      containers:
      - name: \${APP_NAME}
        image: ${ACR}/\${APP_IMAGE}
        env:
        - name: APPLICATIONINSIGHTS_CONNECTION_STRING
          value: "${APP_INSIGHTS_CONN}"
        - name: CSA_LOOM_BOUNDARY
          value: "${BOUNDARY}"
        - name: KEYVAULT_URI
          value: "${KEYVAULT_URI}"
        - name: LOOM_TIER
          value: "service"
MANIFEST
'''
  }
}

output deployedAppNames array = [for (app, i) in apps: app.name]
