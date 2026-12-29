/**
 * Security guard: finds attack signs by one of LOOM'S OWN identities and says what to do.
 * Pure functions, no network. guard-main.ts does the calls.
 *
 * Only events that Azure carried out under a Loom identity count. A refused sign-in or a call
 * by anyone else never blocks: otherwise an outsider could switch Loom off at will. Those
 * events alert (monitoring-security-alerts.bicep).
 */

export interface Rule {
  name: string;
  what: string;
  query: string;
}

export interface Finding {
  rule: string;
  what: string;
  principalId: string;
  detail: string;
}

/** The normal maximum in 30 days of one estate was 7 different secrets in an hour. */
export const DEFAULT_SECRET_LIMIT = 15;
export const KEY_LIST_LIMIT = 5;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Comma-separated object ids. Throws on anything else: a guard that watches nobody must fail. */
export function parseIdentities(raw: string | undefined): string[] {
  const ids = (raw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = ids.filter((id) => !GUID.test(id));
  if (!ids.length || bad.length) {
    throw new Error(`LOOM_GUARD_IDENTITIES must list object ids (${ids.length} given, ${bad.length} invalid)`);
  }
  return [...new Set(ids)];
}

/**
 * Each query returns PrincipalId, Detail. It looks back an hour, but needs one event that
 * arrived in the last `freshMinutes`: an operator who restarts Loom is not stopped again for
 * the same old event. `isfuzzy` lets a new workspace without the table answer "nothing".
 */
export function buildRules(ids: string[], secretLimit = DEFAULT_SECRET_LIMIT, freshMinutes = 15): Rule[] {
  const list = parseIdentities(ids.join(',')).map((id) => `"${id}"`).join(', ');
  const fresh = `| where Newest > ago(${freshMinutes}m)`;
  const vault = [
    'union isfuzzy=true (datatable(TimeGenerated: datetime, Seen: datetime, ResourceProvider: string, OperationName: string, Resource: string, CallerIPAddress: string, requestUri_s: string)[]), (AzureDiagnostics | extend Seen = ingestion_time())',
    '| where TimeGenerated > ago(1h) and ResourceProvider == "MICROSOFT.KEYVAULT"',
    '| extend PrincipalId = tolower(tostring(column_ifexists("identity_claim_oid_g", "")))',
    `| where PrincipalId in (${list})`,
  ].join('\n');
  const activity = [
    'union isfuzzy=true (datatable(TimeGenerated: datetime, Seen: datetime, Caller: string, OperationNameValue: string, ActivityStatusValue: string, _ResourceId: string, Properties: string)[]), (AzureActivity | extend Seen = ingestion_time())',
    '| where TimeGenerated > ago(1h)',
    '| extend PrincipalId = tolower(Caller)',
    `| where PrincipalId in (${list})`,
  ].join('\n');
  const done = '| where ActivityStatusValue in~ ("Success", "Succeeded")';
  return [
    {
      name: 'vault-from-outside',
      what: 'used the key vault from an address outside the private network',
      query: `${vault}
| where isnotempty(CallerIPAddress) and ipv4_is_private(CallerIPAddress) == false
| summarize Newest = max(Seen), N = count(), From = make_set(CallerIPAddress, 5) by PrincipalId
${fresh}
| project PrincipalId, Detail = strcat(N, " calls from ", strcat_array(From, ", "))`,
    },
    {
      name: 'many-secret-reads',
      what: 'read many different secrets within an hour',
      query: `${vault}
| where OperationName == "SecretGet"
| extend Secret = tolower(tostring(split(tostring(split(requestUri_s, "/secrets/")[1]), "/")[0]))
| where isnotempty(Secret)
| summarize Newest = max(Seen), N = dcount(strcat(Resource, "/", Secret)) by PrincipalId
| where N > ${secretLimit}
${fresh}
| project PrincipalId, Detail = strcat(N, " secrets")`,
    },
    {
      name: 'many-key-reads',
      what: 'listed the access keys of several resources within an hour',
      query: `${activity}
${done}
| where OperationNameValue matches regex @"(?i)/list[a-z]*(key|secret|credential|connectionstring|sas|callbackurl)[a-z]*(/action)?$"
| summarize Newest = max(Seen), N = dcount(tolower(_ResourceId)) by PrincipalId
| where N >= ${KEY_LIST_LIMIT}
${fresh}
| project PrincipalId, Detail = strcat(N, " resources")`,
    },
    {
      name: 'privileged-role',
      what: 'gave out a role that controls access',
      // Azure names the role in the "Start" record and the outcome in another one.
      query: `${activity}
| where OperationNameValue =~ "MICROSOFT.AUTHORIZATION/ROLEASSIGNMENTS/WRITE"
| summarize Newest = max(Seen), Done = countif(ActivityStatusValue in~ ("Success", "Succeeded")), Privileged = countif(Properties has_any ("8e3af657-a8ff-443c-a75c-2fe8c4bcb635", "18d7d88d-d35e-4fb5-a5c3-7773c20a72d9", "f58310d9-a9f6-439a-9e8d-f62e7b41a168")) by PrincipalId, Assignment = tolower(_ResourceId)
| where Done > 0 and Privileged > 0
| summarize Newest = max(Newest), N = count() by PrincipalId
${fresh}
| project PrincipalId, Detail = strcat(N, " assignments")`,
    },
    {
      name: 'logging-removed',
      what: 'deleted logging, or changed a security alert',
      query: `${activity}
${done}
| where OperationNameValue in~ ("MICROSOFT.INSIGHTS/DIAGNOSTICSETTINGS/DELETE", "MICROSOFT.OPERATIONALINSIGHTS/WORKSPACES/DELETE", "MICROSOFT.INSIGHTS/ACTIONGROUPS/DELETE")
    or (OperationNameValue in~ ("MICROSOFT.INSIGHTS/SCHEDULEDQUERYRULES/DELETE", "MICROSOFT.INSIGHTS/SCHEDULEDQUERYRULES/WRITE") and _ResourceId contains "/loom-security-")
| summarize Newest = max(Seen), Ops = make_set(OperationNameValue, 4) by PrincipalId
${fresh}
| project PrincipalId, Detail = strcat_array(Ops, ", ")`,
    },
    {
      name: 'remote-command',
      what: 'ran a command inside a virtual machine',
      query: `${activity}
| where ActivityStatusValue in~ ("Start", "Started", "Accept", "Accepted", "Success", "Succeeded")
| where OperationNameValue has_any ("VIRTUALMACHINES/RUNCOMMAND", "VIRTUALMACHINES/RUNCOMMANDS/WRITE", "VIRTUALMACHINESCALESETS/VIRTUALMACHINES/RUNCOMMAND")
| summarize Newest = max(Seen), N = count() by PrincipalId
${fresh}
| project PrincipalId, Detail = strcat(N, " events")`,
    },
  ];
}

/** Rows of one query to findings. Drops a row for an identity that is not Loom's. */
export function toFindings(rule: Rule, columns: string[], rows: unknown[][], ids: string[]): Finding[] {
  const p = columns.indexOf('PrincipalId');
  const d = columns.indexOf('Detail');
  if (p < 0 || d < 0) throw new Error(`${rule.name}: unexpected columns ${columns.join(',')}`);
  return rows
    .map((r) => ({ rule: rule.name, what: rule.what, principalId: String(r[p]).toLowerCase(), detail: String(r[d]) }))
    .filter((f) => ids.includes(f.principalId));
}

/** 'block' unless someone explicitly chose 'alert'. A typo must not switch blocking off. */
export function parseMode(raw: string | undefined): 'block' | 'alert' {
  return (raw || '').trim().toLowerCase() === 'alert' ? 'alert' : 'block';
}
