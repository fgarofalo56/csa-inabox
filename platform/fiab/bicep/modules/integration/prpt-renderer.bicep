// CSA Loom — integration/prpt-renderer.bicep
// Paginated-report (RDL) renderer — ACA host for PDF / Excel / Word export.
//
// A Flask + ReportLab/openpyxl/python-docx Container App that backs
// LOOM_PAGINATED_RENDER_URL (and LOOM_REPORT_RENDERER) for the paginated-report
// editor's export action and the report-subscriptions job
// (source: apps/fiab-prpt-renderer, same HTTP contract as the Azure Functions
// variant in azure-functions/paginated-report-renderer). This is the default
// renderer: it is INVOKED BY admin-plane/main.bicep (#5524), which derives its
// internal FQDN and wires the Console env, so a clean deploy needs no operator
// step. It also suits estates where Azure Policy forces
// publicNetworkAccess=Disabled on storage — a Y1 consumption Function has no
// VNet integration, so its host cannot reach its own AzureWebJobsStorage and
// never starts (diagnosed live 2026-07-15).
// The renderer is stateless (definition arrives in the request body): no
// storage, no data-plane roles, internal ingress only, scales to zero.
//
// Azure-native only. No Microsoft Fabric / Power BI dependency.

targetScope = 'resourceGroup'

@description('Container App name (DNS-label safe, <= 32 chars).')
@maxLength(32)
param name string = 'loom-prpt-renderer'

@description('Deployment region (e.g. centralus / usgovvirginia).')
param location string

@description('Container Apps managed-environment (CAE) resource id — the console VNet-integrated env.')
param environmentId string

@description('UserAssigned UAMI resource id — assigned to the app for BOTH ACR pull AND the app identity. It MUST be a least-privilege, AcrPull-ONLY identity (a dedicated uami-loom-prpt-renderer with ZERO data-plane roles): the ACA app exposes this identity to in-container code via IMDS.')
param uamiId string

@description('ACR login server, e.g. acrloomk6mvh5sm6z7do.azurecr.io.')
param acrLoginServer string

@description('Container image reference (the loom-prpt-renderer image in ACR — pin an explicit tag, never :latest).')
param image string

@description('Internal ingress target port the host listens on (matches the gunicorn bind in apps/fiab-prpt-renderer/Dockerfile).')
param targetPort int = 8080

@description('The key the Console proves itself with (apps/fiab-console/lib/auth/service-caller.ts). Without it the service answers only its health probes.')
@secure()
param callerKey string = ''

@description('Compliance/cost tags.')
param complianceTags object = {}

// Pinned to the same Container Apps api-version the sibling ACA modules use
// (script-runner-app.bicep, dbt-runner.bicep, mcp-catalog-app.bicep) — bicep/runtime sync.
resource app 'Microsoft.App/containerApps@2025-02-02-preview' = {
  name: name
  location: location
  tags: complianceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${uamiId}': {}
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
      // ACR pull via the UAMI (the image is a private ACR image).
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
          name: name
          image: image
          env: concat([
            {
              name: 'PORT'
              value: string(targetPort)
            }
          ], empty(callerKey) ? [] : [
            // The id starts a new revision when the key changes: a changed secret alone does not.
            { name: 'LOOM_CALLER_KEY', secretRef: 'caller-key' }
            { name: 'LOOM_CALLER_KEY_ID', value: uniqueString(callerKey) }
          ])
          // 1 vCPU / 2Gi — two gunicorn workers rendering PDF / XLSX / DOCX in
          // memory from a request-body definition; no persistent state.
          resources: {
            cpu: json('1.0')
            memory: '2Gi'
          }
          // apps/fiab-prpt-renderer/app.py serves GET /api/health (NOT /healthz).
          probes: [
            {
              type: 'Liveness'
              httpGet: {
                path: '/api/health'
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
                path: '/api/health'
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
      // Scale-to-zero: only hit on demand by the Console BFF (paginated-report
      // export) and the report-subscriptions job. No standing replica, no
      // standing cost. The CAE default HTTP scale rule scales it up from 0 on
      // the first inbound request.
      scale: {
        minReplicas: 0
        maxReplicas: 3
      }
    }
  }
}

@description('Internal FQDN of the deployed renderer (Console reads it as LOOM_PAGINATED_RENDER_URL / LOOM_REPORT_RENDERER, prefixed https://).')
output fqdn string = app.properties.configuration.ingress.fqdn

@description('Container App resource id.')
output appId string = app.id
