// Sends the subscription's Activity Log to the Loom workspace.
//
// Azure keeps it for 90 days in a place no alert rule here can query. Role assignments, key
// listing and deleted diagnostic settings are recorded only there, and
// monitoring-security-alerts.bicep watches for all three. Azure allows five such settings per
// subscription: if yours are used up, set activityLogExportEnabled=false and send the log to
// the workspace with one that exists.

targetScope = 'subscription'

@description('Resource id of the Log Analytics workspace.')
param workspaceId string

resource export 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'loom-activity-log'
  properties: {
    workspaceId: workspaceId
    logs: [for category in [ 'Administrative', 'Security', 'Policy', 'Alert' ]: {
      category: category
      enabled: true
    }]
  }
}
