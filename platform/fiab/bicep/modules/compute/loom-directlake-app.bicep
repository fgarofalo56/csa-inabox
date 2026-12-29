// CSA Loom — Loom Direct Lake columnar cache/scan service (HYP-5)
//
// Backs LOOM_DIRECTLAKE_URL for the semantic-model / report layer's
// import-class scan path. This ACA app is the Azure-native, OSS
// outcome-equivalent of Microsoft Fabric's Direct Lake: a Rust/axum service
// (apps/loom-directlake) that FRAMES a Delta/Parquet source (metadata-only
// version pin via delta-rs) and TRANSCODES scanned columns to an Arrow IPC
// stream via Apache DataFusion. It contacts NO Fabric / OneLake / Power BI
// service (.claude/rules/no-fabric-dependency.md) — the abfss:// Delta path
// reads the customer's OWN ADLS Gen2 via Managed Identity.
//
// REAL service (no-vaporware): apps/loom-directlake/src/scan.rs runs a real
// DataFusion scan and returns a real Arrow IPC stream; the bundled fixture makes
// the core path executable with zero Azure. When this module is not deployed the
// console BFF /api/directlake/scan returns an honest 503 naming
// LOOM_DIRECTLAKE_URL + THIS module, and the semantic layer falls back silently
// to its existing backend (AAS fast-path / Synapse-Serverless) — never a Fabric
// gate (.claude/rules/no-fabric-dependency.md).
//
// KEY DIFFERENCE FROM script-runner-app.bicep: this app is NOT scale-to-zero.
// Warm-cache retention (keeping framed columns resident) is the ENTIRE point of
// a Direct-Lake-equivalent, so minReplicas defaults to 1 (per the PRP §6.3 —
// "minReplicas tuned per-tenant, NOT scale-to-zero"). Idle cost is the honest
// trade for import-class latency; it is bounded by this minReplicas knob + idle
// eviction inside the service.
//
// IDENTITY: the app's UAMI needs Storage Blob Data Reader on the DLZ lake (to
// read Delta+Parquet) and AcrPull on the admin-plane ACR (to pull its image) —
// and NOTHING ELSE (least privilege). Unlike script-runner, this container does
// NOT execute arbitrary user code, so IMDS token exposure is not a user-code
// sandbox hole; the least-privilege posture is still enforced because the app
// only ever needs to READ lake data.
//
// Redis wiring (the shared cross-replica segment-residency index) is HYP-6 and
// is intentionally NOT built here.
//
// ---------------------------------------------------------------------------
// DEPLOYED BY THE ORCHESTRATOR (#3291). admin-plane/main.bicep INVOKES this
// module as `loomDirectLake`, gated on `directLakeSvcActive` (default-ON via
// loomBackends.directLake; opt out with 'disabled'), and binds
// LOOM_DIRECTLAKE_URL on the Console app from this module's `fqdn` output.
//
// IT DID NOT ALWAYS. Until #3291 this header carried a "STANDALONE ENTRYPOINT"
// block claiming the module was deployed out-of-band because
// "admin-plane/main.bicep is at the hard ARM 256-parameter ceiling", and the
// module sat in check-bicep-sync.mjs's ORPHAN_ALLOWLIST repeating that reason.
// Both were wrong, and together they kept a real capability dark since it
// shipped:
//   * NO orchestrator invoked this module, so it never deployed anywhere.
//   * NO CI lane built the loom-directlake image, so there was nothing to pull.
//   * `LOOM_DIRECTLAKE_URL` was hard-coded '' in admin-plane/main.bicep.
// So the console BFF's well-written honest 503 pointed the operator at THIS
// file — a remediation that could not be executed. Under
// .claude/rules/auto-bind-by-default.md §5 ("infra prerequisites are DEPLOYED,
// not requested") an unreachable remediation is not an honest gate, it IS the
// defect.
//
// The ceiling claim was also measurably false: admin-plane/main.bicep held 238
// params with 18 of headroom, and wiring this module added ZERO new params —
// the ARM 256 cap is per-deployment, and a child module's params do not count
// against its parent's. The same misconception had already been corrected for
// loom-migrate, loom-risingwave and loom-unity.
//
// The image is now produced by full-app-deploy-commercial.yml (Commercial),
// build-fiab-images-acr-tasks.yml (both matrices) and
// gov-provision-dataplane-images.yml (GCC-High / IL5), and the crate is
// compiled + unit-tested on every PR by loom-directlake-ci.yml.
// ---------------------------------------------------------------------------

targetScope = 'resourceGroup'

@description('Container App name (DNS-label safe, <= 32 chars).')
@maxLength(32)
param name string = 'loom-directlake'

@description('Deployment region (e.g. centralus / usgovvirginia).')
param location string = resourceGroup().location

@description('Container Apps managed-environment (CAE) resource id — the console VNet-integrated env.')
param environmentId string

@description('UserAssigned UAMI resource id — assigned to the app for ACR pull AND the app identity. Least-privilege: Storage Blob Data Reader on the DLZ lake + AcrPull on the admin-plane ACR, and NOTHING else.')
param directLakeUamiId string

@description('ACR login server, e.g. acrloomk6mvh5sm6z7do.azurecr.io.')
param acrLoginServer string

@description('Container image reference (the loom-directlake image in ACR — pin an explicit tag, never :latest).')
param image string

@description('The DLZ ADLS Gen2 storage-account NAME the service reads Delta/Parquet from (sets LOOM_DIRECTLAKE_STORAGE_ACCOUNT). Empty ⇒ only the fixture:// / file:// scan paths run; abfss:// scans honest-gate (503) until set.')
param storageAccountName string = ''

@description('The UAMI client-id to pin for object_store when more than one identity is bound (sets LOOM_DIRECTLAKE_UAMI_CLIENT_ID). Empty ⇒ object_store resolves the sole assigned identity.')
param uamiClientId string = ''

@description('Internal ingress target port the service listens on (matches PORT env / main.rs).')
param targetPort int = 8080

@description('Minimum replicas. NOT scale-to-zero — warm-cache retention is the point of a Direct-Lake-equivalent (PRP §6.3). Tune per-tenant.')
@minValue(1)
param minReplicas int = 1

@description('Maximum replicas — caps concurrent scan fan-out + warm-cache memory footprint.')
param maxReplicas int = 3

@description('vCPU for the columnar working set. Direct-Lake-equivalent scans are memory-bound; default 2 vCPU / 4Gi.')
param cpu string = '2.0'

@description('Memory for the columnar working set.')
param memory string = '4Gi'

@description('The key the Console proves itself with (apps/fiab-console/lib/auth/service-caller.ts). Without it the service answers only its health probes.')
@secure()
param callerKey string = ''

@description('Compliance/cost tags.')
param complianceTags object = {}

// Pinned to the same Container Apps api-version the sibling ACA modules use
// (script-runner-app.bicep, mcp-catalog-app.bicep) — bicep/runtime sync.
resource app 'Microsoft.App/containerApps@2025-02-02-preview' = {
  name: name
  location: location
  tags: complianceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${directLakeUamiId}': {}
    }
  }
  properties: {
    environmentId: environmentId
    configuration: {
      activeRevisionsMode: 'Single'
      secrets: empty(callerKey) ? [] : [
        { name: 'caller-key', value: callerKey }
      ]
      ingress: {
        // INTERNAL only — reached by the Console BFF over the CAE network, never public.
        external: false
        targetPort: targetPort
        transport: 'auto'
      }
      // Private ACR image pulled via the app UAMI (AcrPull granted out-of-band).
      registries: [
        {
          server: acrLoginServer
          identity: directLakeUamiId
        }
      ]
    }
    template: {
      containers: [
        {
          name: name
          image: image
          env: concat([
            {
              name: 'PORT'
              value: string(targetPort)
            }
            {
              // Empty ⇒ the abfss:// Delta path honest-gates (503) inside the
              // service; the fixture:// / file:// scan paths still run.
              name: 'LOOM_DIRECTLAKE_STORAGE_ACCOUNT'
              value: storageAccountName
            }
            {
              name: 'LOOM_DIRECTLAKE_UAMI_CLIENT_ID'
              value: uamiClientId
            }
            {
              name: 'RUST_LOG'
              value: 'loom_directlake=info'
            }
          ], empty(callerKey) ? [] : [
            // The id starts a new revision when the key changes: a changed secret alone does not.
            { name: 'LOOM_CALLER_KEY', secretRef: 'caller-key' }
            { name: 'LOOM_CALLER_KEY_ID', value: uniqueString(callerKey) }
          ])
          resources: {
            cpu: json(cpu)
            memory: memory
          }
          // Probe the dedicated health path, never the scan endpoint.
          probes: [
            {
              type: 'Liveness'
              httpGet: {
                path: '/healthz'
                port: targetPort
                scheme: 'HTTP'
              }
              initialDelaySeconds: 10
              periodSeconds: 30
              failureThreshold: 3
            }
            {
              type: 'Readiness'
              httpGet: {
                path: '/healthz'
                port: targetPort
                scheme: 'HTTP'
              }
              initialDelaySeconds: 5
              periodSeconds: 15
              failureThreshold: 6
            }
          ]
        }
      ]
      // NOT scale-to-zero: minReplicas >= 1 keeps framed columns warm between
      // scans (the Direct-Lake-equivalent contract). maxReplicas caps concurrent
      // scan fan-out + the aggregate warm-cache memory footprint.
      scale: {
        minReplicas: minReplicas
        maxReplicas: maxReplicas
      }
    }
  }
}

@description('Internal FQDN of the deployed loom-directlake service (Console reads it as LOOM_DIRECTLAKE_URL, prefixed https://).')
output fqdn string = app.properties.configuration.ingress.fqdn

@description('Container App resource id.')
output appId string = app.id
