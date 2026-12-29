# Security alerts

Every Loom deployment, Commercial and Government, creates six alerts that look for signs of an attack. They tell the same people as the other Loom alerts: the owners of the subscription, plus anyone you add to the `loom-default-alerts` action group. An alert stays open until a person closes it.

The rules are in `platform/fiab/bicep/modules/admin-plane/monitoring-security-alerts.bicep`. They have been compiled and their patterns tested, but not yet deployed to either cloud.

| Alert | Fires when | Check first |
|---|---|---|
| `loom-security-foreign-sign-in` | An account of another tenant tried to use the Console. Loom refused it. | Whether the Entra app registration still accepts one tenant only. |
| `loom-security-many-secret-reads` | One caller read more than 25 different Key Vault secrets in an hour. | Who the object id belongs to, and the IP address. |
| `loom-security-many-key-reads` | One caller listed the access keys of five or more resources in an hour. | Whether a deployment by that identity was running. |
| `loom-security-privileged-role` | Someone assigned Owner, User Access Administrator or Role Based Access Control Administrator, or tried to. | Whether you know the assignment. |
| `loom-security-logging-removed` | Someone deleted a diagnostic setting, a log workspace, an action group or one of these alerts. | Whether it was a planned teardown. |
| `loom-security-remote-command` | Someone ran a command inside a virtual machine through Azure. | Who the caller is. The command text is in the Activity Log entry. |

## If it is not yours

1. Stop the identity. For a managed identity, remove its role assignments. For an app registration, disable its enterprise application in Entra. For a person, block sign-in and revoke sessions.
2. Stop the Console if it is the source: `az containerapp revision deactivate`.
3. Export the logs before you change anything else. The Activity Log keeps 90 days, and the workspace keeps what its retention setting says.
4. Replace every secret the caller read. The vault query below names them.

```kusto
AzureDiagnostics
| where ResourceProvider == "MICROSOFT.KEYVAULT" and OperationName == "SecretGet"
| where TimeGenerated > ago(1d)
| summarize Reads = count(), First = min(TimeGenerated), Last = max(TimeGenerated)
    by requestUri_s, CallerIPAddress, tostring(column_ifexists("identity_claim_oid_g", ""))
```

## What these alerts cannot see

The Activity Log export covers every subscription the deployment uses. Azure allows five export settings per subscription. If yours are used up, deploy with `activityLogExportEnabled=false` and point an existing setting at the Loom workspace, or four of the six alerts have nothing to read.

Sign-ins to Azure itself, and new secrets on app registrations, are recorded by Entra and not by the subscription. Only a Security Administrator can export them: in the Entra admin center, open Monitoring, Diagnostic settings, and send `SignInLogs`, `ServicePrincipalSignInLogs`, `ManagedIdentitySignInLogs` and `AuditLogs` to the Loom workspace. Loom has no alert for them.
