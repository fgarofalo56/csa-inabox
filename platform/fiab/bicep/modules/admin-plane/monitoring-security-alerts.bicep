// Alerts for signs that someone is attacking the deployment. Both clouds, on by default.
//
// Each rule looks back an hour every 15 minutes, because the Activity Log can arrive 20
// minutes late, and stays quiet for an hour after it fires. What to do when one fires:
// docs/fiab/runbooks/security-alerts.md.
//
// The Activity Log reaches the workspace through activity-log-export.bicep, and vault reads
// through the vault's own diagnostic setting (keyvault.bicep).

@description('Region of the workspace.')
param location string

@description('Compliance tags.')
param complianceTags object

@description('Resource id of the Log Analytics workspace.')
param lawId string

@description('Who is told. The default Loom action group.')
param actionGroupId string

@description('How many different secrets one caller may read in an hour before the rule fires.')
param secretReadLimit int = 25

var rules = [
  {
    name: 'loom-security-foreign-sign-in'
    band: 'P1'
    description: 'An account of another tenant tried to use the Loom Console and was refused.'
    // The text is FOREIGN_TENANT_LOG in apps/fiab-console/lib/auth/tenant-boundary.ts.
    query: '''
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "loom-console"
| where Log_s has "[auth/security] refused an account of another tenant"
'''
  }
  {
    name: 'loom-security-many-secret-reads'
    band: 'P1'
    description: 'One caller read many different Key Vault secrets within an hour.'
    query: replace('''
AzureDiagnostics
| where ResourceProvider == "MICROSOFT.KEYVAULT" and OperationName == "SecretGet"
| extend Oid = tostring(column_ifexists("identity_claim_oid_g", "")), App = tostring(column_ifexists("identity_claim_appid_g", ""))
| extend Secret = tolower(tostring(split(tostring(split(requestUri_s, "/secrets/")[1]), "/")[0]))
| where isnotempty(Secret)
| summarize Secrets = dcount(strcat(Resource, "/", Secret)) by Oid, App, CallerIPAddress
| where Secrets > __LIMIT__
''', '__LIMIT__', string(secretReadLimit))
  }
  {
    name: 'loom-security-many-key-reads'
    band: 'P1'
    description: 'One caller listed the access keys of several resources within an hour.'
    query: '''
AzureActivity
| where ActivityStatusValue in~ ("Success", "Succeeded")
| where OperationNameValue matches regex @"(?i)/list[a-z]*(key|secret|credential|connectionstring|sas|callbackurl)[a-z]*(/action)?$"
| summarize Resources = dcount(tolower(_ResourceId)) by Caller, CallerIpAddress
| where Resources >= 5
'''
  }
  {
    name: 'loom-security-privileged-role'
    band: 'P1'
    description: 'Someone assigned Owner, User Access Administrator or Role Based Access Control Administrator, or tried to.'
    query: '''
AzureActivity
| where OperationNameValue =~ "MICROSOFT.AUTHORIZATION/ROLEASSIGNMENTS/WRITE"
| where Properties has_any ("8e3af657-a8ff-443c-a75c-2fe8c4bcb635", "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9", "f58310d9-a9f6-439a-9e8d-f62e7b41a168")
'''
  }
  {
    name: 'loom-security-logging-removed'
    band: 'P1'
    description: 'Someone deleted a diagnostic setting, a log workspace, an action group or a Loom security alert.'
    query: '''
AzureActivity
| where ActivityStatusValue in~ ("Success", "Succeeded")
| where OperationNameValue in~ ("MICROSOFT.INSIGHTS/DIAGNOSTICSETTINGS/DELETE", "MICROSOFT.OPERATIONALINSIGHTS/WORKSPACES/DELETE", "MICROSOFT.INSIGHTS/ACTIONGROUPS/DELETE")
    or (OperationNameValue =~ "MICROSOFT.INSIGHTS/SCHEDULEDQUERYRULES/DELETE" and _ResourceId contains "/loom-security-")
'''
  }
  {
    name: 'loom-security-remote-command'
    band: 'P2'
    description: 'Someone ran a command inside a virtual machine through Azure.'
    query: '''
AzureActivity
| where ActivityStatusValue in~ ("Start", "Started", "Accept", "Accepted")
| where OperationNameValue has_any ("VIRTUALMACHINES/RUNCOMMAND", "VIRTUALMACHINES/RUNCOMMANDS/WRITE", "VIRTUALMACHINESCALESETS/VIRTUALMACHINES/RUNCOMMAND")
'''
  }
]

resource alerts 'Microsoft.Insights/scheduledQueryRules@2023-12-01' = [for rule in rules: {
  name: rule.name
  location: location
  tags: union(complianceTags, { 'loom-severity': rule.band })
  kind: 'LogAlert'
  properties: {
    displayName: rule.name
    description: rule.description
    severity: rule.band == 'P1' ? 1 : 2
    enabled: true
    // A new workspace has no ContainerAppConsoleLogs_CL table yet (monitoring-default-alerts.bicep).
    skipQueryValidation: true
    scopes: [ lawId ]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT1H'
    criteria: {
      allOf: [
        {
          query: rule.query
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    // Stays open until a person closes it.
    autoMitigate: false
    muteActionsDuration: 'PT1H'
    actions: {
      actionGroups: empty(actionGroupId) ? [] : [ actionGroupId ]
    }
  }
}]

@description('Names of the rules, for the post-deploy receipt.')
output ruleNames array = [for rule in rules: rule.name]
