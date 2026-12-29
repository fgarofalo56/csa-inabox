# Security alerts

Every Loom deployment, Commercial and Government, creates six alerts that look for signs of an attack, and two about the security guard, which stops Loom by itself when one of its own identities is misused. They tell the same people as the other Loom alerts: the owners of the subscription, plus anyone you add to the `loom-default-alerts` action group. An alert stays open until a person closes it.

The rules are in `platform/fiab/bicep/modules/admin-plane/monitoring-security-alerts.bicep`. All eight run in Azure Government since December 29, 2026. The privileged-role alert has fired there on deployments, and in a test the guard removed the roles of one identity and stopped every app. They have not been deployed to Commercial.

| Alert | Fires when | Check first |
|---|---|---|
| `loom-security-foreign-sign-in` | An account of another tenant tried to use the Console. Loom refused it. | Whether the Entra app registration still accepts one tenant only. |
| `loom-security-many-secret-reads` | One caller read more than 25 different Key Vault secrets in an hour. | Who the object id belongs to, and the IP address. |
| `loom-security-many-key-reads` | One caller listed the access keys of five or more resources in an hour. | Whether a deployment by that identity was running. |
| `loom-security-privileged-role` | Someone assigned Owner, User Access Administrator or Role Based Access Control Administrator, or tried to. | Whether you know the assignment. |
| `loom-security-logging-removed` | Someone deleted a diagnostic setting, a log workspace, an action group or one of these alerts. | Whether it was a planned teardown. |
| `loom-security-remote-command` | Someone ran a command inside a virtual machine through Azure. | Who the caller is. The command text is in the Activity Log entry. |
| `loom-security-blocked` | The security guard saw an attack sign. Loom is stopped, unless the guard runs in alert mode. | The `[guard]` lines in the log. They name the identity, the reason and every role that was removed. |
| `loom-security-guard-silent` | The guard has not finished a check for an hour. It also fires once after a first deployment, until the guard has run. | The last runs of the job `loom-security-guard`. |

## Automatic blocking

The job `loom-security-guard` reads the logs every five minutes. It acts when one of Loom's own identities does one of these things, and Azure carried it out:

- uses the key vault from an address outside the private network;
- reads more than 15 different secrets in an hour (the highest normal value in 30 days of the Government deployment was 7);
- lists the access keys of five or more resources in an hour;
- gives out Owner, User Access Administrator or Role Based Access Control Administrator;
- deletes logging, or changes one of these alerts;
- runs a command inside a virtual machine.

It then removes every Azure role of that identity in the subscription and stops all Loom apps. Data is not touched.

A refused sign-in, or anything done by a person or by an identity that is not Loom's, never stops Loom. It only alerts. If it did, anyone who can reach the sign-in page could switch Loom off.

The logs arrive 7 to 10 minutes late (measured in Azure Government), so expect the block about 10 to 15 minutes after the act. The guard limits the damage. It does not prevent the first step.

The guard runs under its own identity in its own resource group, `rg-csa-loom-guard-<region>`, where the Console has no role. It can stop apps, read the logs and remove roles of Loom identities. It cannot give a role to anyone.

It does not cover roles inside a database (Cosmos DB, SQL, Data Explorer), landing zones in other subscriptions, or the managed identities of Synapse and Data Factory.

### Start Loom again after a block

1. Read the `[guard]` lines first, and find out how the identity was misused:

    ```kusto
    ContainerAppConsoleLogs_CL
    | where Log_s has "[guard]" and not(Log_s has "pass complete")
    | project TimeGenerated, Log_s
    ```

2. Fix the cause and replace the secrets that were read.
3. Run the deployment again. It puts the removed roles back.
4. Start each app: `az containerapp start -n <app> -g <admin resource group>`.

The guard ignores an event 15 minutes after it reached the log, so it does not stop Loom a second time for the same one.

To only report, set `securityGuardMode: 'alert'` in `observabilityConfig`. To leave the guard out, set `securityGuardEnabled: false`.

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
