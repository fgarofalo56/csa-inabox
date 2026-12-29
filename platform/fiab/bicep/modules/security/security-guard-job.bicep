// The security guard: a scheduled job that stops Loom when one of Loom's own identities acts
// like an intruder (azure-functions/secret-expiry-monitor/src/guard-core.ts has the rules).
//
// It sits in its own resource group, where the Console has no role: an intruder who controls
// the Console cannot stop the guard or change it. No ingress, no secret, a separate identity.

targetScope = 'resourceGroup'

@description('Region.')
param location string

@description('Compliance tags.')
param complianceTags object

@description('Container Apps environment the job runs in (admin-plane resource group).')
param environmentId string

@description('Registry login server.')
param acrLoginServer string

@description('Workspace (customer) id of the Log Analytics workspace.')
param workspaceCustomerId string

@description('Resource id of the group whose apps are stopped.')
param appGroupId string

@description('Object ids of Loom\'s own identities, comma-separated. Only their actions can stop Loom.')
param watchedPrincipalIds string

@description('block: remove the identity\'s roles and stop the apps. alert: only write the finding.')
@allowed([ 'block', 'alert' ])
param mode string = 'block'

@description('How many different secrets one Loom identity may read in an hour.')
param secretReadLimit int = 15

// The guard is a second entrypoint of the secret-expiry image, so there is one image to patch.
param image string = '${acrLoginServer}/loom-secret-expiry-monitor:latest'

resource guard 'Microsoft.ManagedIdentity/userAssignedIdentities@2024-11-30' existing = {
  name: 'uami-loom-guard-${location}'
}

resource job 'Microsoft.App/jobs@2025-02-02-preview' = {
  name: 'loom-security-guard'
  location: location
  tags: complianceTags
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: {
      '${guard.id}': {}
    }
  }
  properties: {
    environmentId: environmentId
    configuration: {
      triggerType: 'Schedule'
      replicaTimeout: 280
      replicaRetryLimit: 1
      scheduleTriggerConfig: {
        cronExpression: '*/5 * * * *'
        parallelism: 1
        replicaCompletionCount: 1
      }
      registries: [
        {
          server: acrLoginServer
          identity: guard.id
        }
      ]
    }
    template: {
      containers: [
        {
          name: 'guard'
          image: image
          command: [ 'node', 'dist/src/guard-main.js' ]
          resources: {
            cpu: json('0.25')
            memory: '0.5Gi'
          }
          env: [
            { name: 'AZURE_CLIENT_ID', value: guard.properties.clientId }
            { name: 'LOOM_ARM_ENDPOINT', value: environment().resourceManager }
            { name: 'LOOM_LOG_ANALYTICS_ENDPOINT', value: environment().name == 'AzureUSGovernment' ? 'https://api.loganalytics.us' : 'https://api.loganalytics.io' }
            { name: 'LOOM_LOG_ANALYTICS_WORKSPACE_ID', value: workspaceCustomerId }
            { name: 'LOOM_SUBSCRIPTION_ID', value: subscription().subscriptionId }
            { name: 'LOOM_GUARD_APP_GROUPS', value: appGroupId }
            { name: 'LOOM_GUARD_IDENTITIES', value: watchedPrincipalIds }
            { name: 'LOOM_GUARD_MODE', value: mode }
            { name: 'LOOM_GUARD_SECRET_LIMIT', value: string(secretReadLimit) }
          ]
        }
      ]
    }
  }
}

@description('Name of the job.')
output jobName string = job.name
