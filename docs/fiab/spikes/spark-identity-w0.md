# Per-workspace Spark identity: W00 measurement spike

**Status: Commercial measured (verified-live, 2026-12-20 UTC). GCC-High, IL5 and GCC not exercised.**

- Plan: `PRPs/backlog/per-workspace-spark-identity/spark-id-W00-spike.md`. Design context: `REFERENCE.md` sections 2.5, 2.6, 3 and 4(b).
- Operator approval for the Commercial sandbox spend: 2026-12-19. The Gov half (GCC-High, IL5) runs later from a GitHub Actions dispatch in a Gov window. Nothing in this report is a Gov result.
- Commercial numbers come from one run in a throwaway resource group. Each is a single observation, not a distribution, and says so where that matters.
- The sandbox had no Loom Console UAMI. Where the receipt template asks for a value "different from the Console UAMI", the comparison uses a sandbox admin UAMI (`uami-admin`) that holds Storage Blob Data Owner on the sandbox account. No estate identity, grant or resource was read or changed.

## Result in one table

| Question | Commercial answer |
|---|---|
| Does a Livy session created with a `uami-ws-*` token do ADLS I/O as that UAMI? | Yes. Storage logs show 344 operations from the UAMI's object id and none from the Synapse MSI. |
| Do batches run as the Synapse MSI? | No. A `/batches` job submitted with the `uami-ws-a` token ran as `uami-ws-a` (REFERENCE section 3 expected the MSI). |
| Does an ABAC path condition confine the UAMI, including rename? | Yes. Rename from inside to outside the root returned 403. Deleting the `move/action` clause turned that 403 into a 201 and the file landed outside. |
| Does the design's condition fit in one role assignment at 50 roots? | No. 50 roots in the design's shape is 25,726 characters against a hard 8,192 limit. At most 23 roots fit in one assignment; the split rule is below. |
| ABAC (b1) or ACL (b2) for Commercial? | (b1) ABAC, with the split rule and the List clause shape recorded below. |

## Sandbox

- Subscription `Limitlessdata - DLZ` (Commercial). Resource group `rg-sparkid-w0-sandbox-cus`, centralus, tags `delete-by=2026-12-27` and `purpose=spark-id-W00`. Nothing in `rg-lhds-w0-sandbox-cus` or the Loom estate subscription was used.
- Resources: ADLS Gen2 account (HNS) with containers `synapse` (workspace default filesystem) and `lake` (roots `rootA`, `rootB`); Synapse workspace with a managed VNet; Spark pool `sparkw0` (Small nodes, 3 nodes, auto-pause 5 min, Spark 3.4); `uami-ws-a`, `uami-ws-b`, `uami-admin`, and 48 filler UAMIs for measurement 9; one Ubuntu VM (B2s) in a VNet as the host that can obtain UAMI tokens; a Log Analytics workspace receiving the storage account's StorageRead, StorageWrite and StorageDelete logs; a Container Apps environment and one app for measurement 9.
- **Policy finding, not a measurement.** The tenant forces the new storage account to `publicNetworkAccess: Disabled` and `allowSharedKeyAccess: false`. `az storage account update --public-network-access Enabled` returns success and the account stays Disabled. No policy exemption tag was applied. The sandbox therefore uses a private endpoint (dfs and blob) with private DNS, the VM inside that VNet, and a Synapse managed private endpoint to the account's `dfs` group (approved on the storage side). This is the same shape the Loom estate uses, so it is a closer match than a public-network sandbox would have been.
- Synapse RBAC given to `uami-ws-a`: Synapse Compute Operator, scoped to the pool `workspaces/<ws>/bigDataPools/sparkw0`. Nothing else. That was enough to create sessions and batches.
- Storage grants given to `uami-ws-a`: Storage Blob Data Contributor at account scope with the ABAC condition below (root `rootA` in container `lake`), and Storage Blob Data Contributor at container scope on `synapse` with no condition. Whether the unconditioned `synapse` grant is necessary was not tested (see "Not measured").

## The ABAC condition that worked

Shape, with `<c>` the container and `<root>` each owned root:

```
((  !(ActionMatches{'.../blobs/read'} AND !(SubOperationMatches{'Blob.List'}))
    AND !(ActionMatches{'.../blobs/write'})
    AND !(ActionMatches{'.../blobs/add/action'})
    AND !(ActionMatches{'.../blobs/delete'})
    AND !(ActionMatches{'.../blobs/move/action'}))
 OR (@Resource[.../containers:name] StringEquals '<c>'
     AND (@Resource[.../blobs:path] StringEquals '<root>' OR @Resource[.../blobs:path] StringStartsWith '<root>/')))
AND
(!(SubOperationMatches{'Blob.List'})
 OR (@Resource[.../containers:name] StringEquals '<c>'
     AND (@Request[.../blobs:prefix] StringEquals '<root>' OR @Request[.../blobs:prefix] StringStartsWith '<root>/')))
```

Two things the first draft got wrong, both measured:

1. A plain `!(ActionMatches{read})` makes every List fail, because List carries the `read` action but no `blobs:path` attribute. The first draft returned 403 on `directory=rootA` and on a Spark parquet write to `rootA` (the committer lists its staging directory). Writing the read exclusion as `!(ActionMatches{read} AND !(SubOperationMatches{'Blob.List'}))` fixed both.
2. `runAsSuperUser/action` cannot be in the condition for Storage Blob Data Contributor. ARM refuses it: `Action pattern .../blobs/runAsSuperUser/action is not referenced in role ba92f5b4-...`. The design's "same restriction on runAsSuperUser" is moot for Contributor, because that role does not carry the action. Do not grant Blob Data Owner to `uami-ws-*`.

## Boundary: Commercial      Status: verified-live

Date (UTC): 2026-12-20. Run/PR link: this PR. Operator/identity that ran it: operator's workstation `az` (Commercial tenant) for ARM and sandbox setup; token calls and storage/Livy probes ran on the sandbox VM under the sandbox UAMIs. Sandbox sub/rg: `Limitlessdata - DLZ` / `rg-sparkid-w0-sandbox-cus`. Torn down: yes, readback `az group exists` = false (see "Teardown readback" below).

| # | Measurement | Observed value | Pass/fail vs expectation |
|---|---|---|---|
| 1 | Storage principal id of a session created with `uami-ws-a` | objectId `f6ef3151-170e-4b38-a675-c93eb4fece31` (`uami-ws-a`). Read two ways: `mssparkutils.credentials.getToken('Storage')` inside the session decodes to that `oid`, and `StorageBlobLogs` shows `RequesterObjectId` = that id on 344 operations over the run. Synapse workspace MSI is `376db0b0-772a-4661-9e7c-591f44a61fe8` and had zero storage operations. Sandbox admin UAMI (stand-in for the Console UAMI) is `01183f51-31d8-4690-9fab-56d42a350cb2`. | PASS. Differs from both. Session sizing: driver 4 cores/4g, 1 executor 4 cores/4g. |
| 2 | Storage principal id of a batch | objectId `f6ef3151-170e-4b38-a675-c93eb4fece31` (`uami-ws-a`), not the MSI. Evidence: batch 3 (`POST .../sparkPools/sparkw0/batches`, token from `uami-ws-a`) wrote to `rootA/batch_out` and the file it wrote contains `oid f6ef3151-...`; batch 2, same code writing to `rootB`, died with `Spark_User_ABFS_Unauthorized` on `HEAD /lake/rootB/batch_out` 403, and the storage log shows that 403 under `f6ef3151-...`. The MSI id has no rows in the storage log. | FAIL against the expectation "Synapse MSI". The result is better for the design: a Livy batch submitted with the workspace UAMI token stays scoped to that UAMI, so batches can move to `/batches` without a separate pipeline path (Q3). Scope of the claim: Livy `/batches` with a user-assigned-identity token only. Pipeline notebook or Spark-job-definition activities were not run. |
| 3 | Default-FS paths a session touches | Session `4` (create, 240 s idle, then `create database` and `saveAsTable`), identity `uami-ws-a`, container `synapse` (the workspace default filesystem). Read/list/getacl of the container root `/` (`GetPathAccessControl`, 200). `SetPathAccessControl` and `GetPathStatus` on `/synapse/synapse` (403 for the chmod, fatal to nothing). Create, rename, delete under `/synapse/synapse/workspaces/<ws>/warehouse/**` (database dir `w0db.db`, table `t1`, `.spark-staging-<guid>/_temporary/**`). Read of the batch files `/synapse/w0/batch.py` and `batch2.py` by the two batch runs, under `uami-ws-a`. `spark.sql.warehouse.dir` = `abfss://synapse@<acct>.dfs.core.windows.net/synapse/workspaces/<ws>/warehouse`. The event-log directory is `wasbs://<guid>@<internal>.blob.core.windows.net/events/<n>/eventLogs/`, an account Synapse owns, so it is not on the workspace storage. Plain `abfss` I/O to `lake` touched nothing under `synapse`. | MEASURED. Allowlist for a `uami-ws-*` that uses the Hive catalog: Contributor on container `synapse` (or on the warehouse path), plus the batch file path. Libraries and workspace packages were not configured, so no library path was observed. |
| 4 | ABAC condition size at 50 roots / platform max | Design's shape (two clauses per root per attribute, roots like `lakehouses/ws-0001--lh`): 25,726 characters at 50 roots. Platform maximum: 8,192 characters (ARM error `Role assignment Condition length cannot exceed '8192' characters`). ARM accepted: **n** at 50 roots. Compact form that ARM accepted (list-valued `ForAnyOfAnyValues:StringEquals` for exact roots, one `StringStartsWith` per root): 7,019 characters at 20 roots, 7,625 at 22, 7,928 at 23 (accepted), 8,231 at 24 (rejected). Per-root cost is about 303 characters at a 22-character root, plus about 959 fixed. `StringStartsWith` and `StringEqualsAny` have no list form: ARM answers `The given role assignment condition is invalid`. | Split rule: pack roots greedily into assignments until the rendered condition would pass about 8,000 characters (23 roots of 22 characters, fewer for longer roots). 50 roots is 3 assignments. The BFF must size by rendered length, not by a fixed count. ARM acceptance and rejection above were measured with the first-draft read clause, run before the List fix. The final shape adds 40 characters (computed locally from the same builder: 25,766 at 50 roots in the design's shape, 7,968 at 23 roots and 8,271 at 24 in the compact shape). The limit is a plain length check, so 23 still fits (7,968 is under 8,192) and 24 still does not; the final shape was not re-submitted to ARM at those sizes because the sandbox was already torn down. Recompute when the BFF builder exists. |
| 5 | Rename in-root to out-of-root under condition | HTTP **403** `AuthorizationPermissionMismatch` (`PUT lake/rootB/t1b` with `x-ms-rename-source: /lake/rootA/t1b`). Out-to-in (`rootB/seed.txt` to `rootA/stolen`): 403. In-to-in: 201. Delete in `rootB`: 403. Admin `HEAD` confirms nothing landed in `rootB`. Mutation (sandbox identity `uami-ws-b`, same condition with the `move/action` clause removed): the same rename returned **201** and `rootB/my` existed. `runAsSuperUser`: not conditionable on Storage Blob Data Contributor (ARM rejects the action, see above). | PASS. Expected 403, observed 403. The 201 under the mutation shows the `move/action` clause is what produces the 403 and is not satisfied by some other check. The out-of-scope write `PUT rootB/direct` was 403 in both runs. |
| 6 | ABAC available in this boundary | **y.** Evidence: ARM accepted the conditioned assignment; the data plane enforced it (read `rootA` 200, read `rootB` 403, list `rootA` 200, list `rootB` 403, in-root Spark parquet write and read-back count 2, out-of-root Spark read and write `AccessDeniedException` 403); the mutation above changes the outcome. Propagation after replacing a role assignment was under 2.5 minutes in both cases where it was timed (not a controlled measurement). | PASS. |
| 7 | Recursive ACL per 10k files | 18.4 s, 5 continuations (`maxRecords=2000`, 6 requests, 101 directories, 10,000 files, 0 failures). `maxRecords=500`: 19.5 s, 20 continuations, same tree. Run from a VM in the same region over the private endpoint; the tree took 46.1 s to create at 32 threads. The second pass changed the ACL entries from `rwx` to `r-x`, so it was a real rewrite. | MEASURED. One run each; no repeat. |
| 8 | Dev-endpoint token audience | Commercial: `aud` = `https://dev.azuresynapse.net` on the token requested for resource `https://dev.azuresynapse.net` (IMDS, `client_id` of `uami-ws-a`). The storage token read inside the session has `aud` `https://storage.azure.com`. GCC-High and IL5: `not-exercised (Gov window pending)`. GCC: `not-exercised`. | Commercial value recorded. The Gov audiences are unmeasured. |
| 9 | UAMI attachment limit on submitter host (Q2) | Container Apps app: 2, 25 and 50 user-assigned identities attached to one app, all accepted by ARM, and all 50 returned a token from `IDENTITY_ENDPOINT` on the same loop (`ok=50`). First loop after the revision started, 50 identities: p50 98 ms, max 617 ms. Steady state, 50 identities: p50 1 ms, max 88 to 94 ms. 2 identities: first token 636 ms, then 3 to 6 ms. The ceiling was not found: the run stopped at 50 on purpose. VM (not a Q2 candidate, used as the probe host): 3 identities attached, first token 313 ms and 427 ms. | 50 or more per Container App. Ceiling unmeasured, so "at least 50". |

Verdict (Commercial): **(b1) ABAC.** Reason: the condition is accepted, enforced on read, write, list and rename, and a deliberate mutation shows it is the control doing the blocking. Conditions on the BFF side: build the List guard shape above, size assignments by rendered length (23 roots at most for 22-character roots), never grant Blob Data Owner.

## Boundary: GCC-High      Status: not-exercised (Gov window pending)

Date (UTC): n/a. Run/PR link: none yet. Sandbox sub/rg: none. Torn down: n/a.

| # | Measurement | Observed value | Pass/fail vs expectation |
|---|---|---|---|
| 1 | Storage principal id of a session created with `uami-ws-a` | not-exercised (Gov window pending) | not measured |
| 2 | Storage principal id of a batch | not-exercised (Gov window pending) | not measured |
| 3 | Default-FS paths a session touches | not-exercised (Gov window pending) | not measured |
| 4 | ABAC condition size at 50 roots / platform max | not-exercised (Gov window pending) | not measured |
| 5 | Rename in-root to out-of-root under condition | not-exercised (Gov window pending) | not measured |
| 6 | ABAC available in this boundary | not-exercised (Gov window pending) | not measured |
| 7 | Recursive ACL per 10k files | not-exercised (Gov window pending) | not measured |
| 8 | Dev-endpoint token audience | not-exercised (Gov window pending) | not measured |
| 9 | UAMI attachment limit on submitter host (Q2) | not-exercised (Gov window pending) | not measured |

Verdict: **(b2) ACL** by default, because ABAC is unconfirmed here (PRP acceptance rule).

## Boundary: IL5      Status: not-exercised (Gov window pending)

IL5 has never produced a deploy receipt (`cloud-parity.md`). Measurements 1 to 9 are `not-exercised (Gov window pending)`, same as GCC-High above.

Verdict: **(b2) ACL** by default, because ABAC is unconfirmed here (PRP acceptance rule).

## Boundary: GCC      Status: not-exercised

GCC is supported-in-code and has never been exercised: no GCC tenant exists to authenticate against (`cloud-parity.md`). Measurements 1 to 9 are `not-exercised`.

Verdict: **(b2) ACL** by default, because ABAC is unconfirmed here.

## Go/no-go

| Boundary | Verdict | Reason |
|---|---|---|
| Commercial | (b1) ABAC | Measured: accepted, enforced, rename blocked with a mutation receipt. |
| GCC-High | (b2) ACL (default) | ABAC unmeasured in this boundary. Revisit after the Gov dispatch. |
| IL5 | (b2) ACL (default) | ABAC unmeasured; IL5 has no deploy receipt. |
| GCC | (b2) ACL (default) | Never exercised. |

## What this changes in the design

- REFERENCE section 3 says batches run as the Synapse MSI. For Livy `/batches` with a UAMI token that was not true here. If it holds in Gov, the "class U / class W batches move to sessions" step in option (b) is not needed for those paths. Re-measure there before relying on it.
- REFERENCE section 4(b1) says "the same restriction on `runAsSuperUser`". Contributor cannot carry that action, so the restriction is unnecessary and cannot be written.
- A per-workspace condition for a workspace that owns more than about 23 roots needs more than one role assignment. The 4,000 role-assignments-per-subscription limit then caps at roughly 4,000 / ceil(roots / 23) workspaces rather than 4,000 workspaces.
- Rename needs its own clause (`move/action`). With it removed the rename succeeded in this sandbox.

## Not measured

- Whether the unconditioned Contributor on container `synapse` is required, or whether a narrower path grant works. Only the working configuration was run.
- Libraries and workspace packages: none were configured.
- Throughput under concurrent sessions per workspace, the 2 requests per second create-session limit, and per-user pool instance quota. Not part of the nine.
- Role-assignment and token cache expiry beyond a few minutes. The PRP's 4 hour "do not reuse sandbox principal ids" rule still applies; the sandbox is deleted.
- All Gov measurements.
- Cost. Cost Management data lags about a day, so the spend is an estimate, not a reading: a few US dollars (about 1.5 hours of two Small-node Spark sessions and two batches, one B2s VM, one 0.25 vCPU Container App, a Log Analytics workspace and a few GB of storage).

## Commands, verbatim

Resource group, identities, storage (`MSYS_NO_PATHCONV=1` on Git Bash):

```
az group create -n rg-sparkid-w0-sandbox-cus -l centralus --tags delete-by=2026-12-27 purpose=spark-id-W00
az identity create -g rg-sparkid-w0-sandbox-cus -n uami-ws-a -l centralus     # also uami-ws-b, uami-admin, uami-h-01 .. uami-h-48
az storage account create -g rg-sparkid-w0-sandbox-cus -n <acct> -l centralus --sku Standard_LRS --kind StorageV2 --hns true --allow-shared-key-access true --min-tls-version TLS1_2
az monitor log-analytics workspace create -g rg-sparkid-w0-sandbox-cus -n law-sparkid-w0 -l centralus
az monitor diagnostic-settings create -n diag-w0 --resource <acct-id>/blobServices/default --workspace <law-id> --logs '[{"category":"StorageRead","enabled":true},{"category":"StorageWrite","enabled":true},{"category":"StorageDelete","enabled":true}]'
```

Private path and Synapse:

```
az network vnet create -g <rg> -n vnet-w0 -l centralus --address-prefixes 10.50.0.0/16 --subnet-name snet-w0 --subnet-prefixes 10.50.1.0/24
az network private-endpoint create -g <rg> -n pe-dfs -l centralus --vnet-name vnet-w0 --subnet snet-w0 --private-connection-resource-id <acct-id> --group-id dfs --connection-name pec-dfs   # and blob
az network private-dns zone create -g <rg> -n privatelink.dfs.core.windows.net                                   # and blob
az network private-dns link vnet create -g <rg> -z privatelink.dfs.core.windows.net -n lnk-dfs -v vnet-w0 -e false
az network private-endpoint dns-zone-group create -g <rg> --endpoint-name pe-dfs -n zg-dfs --private-dns-zone privatelink.dfs.core.windows.net --zone-name dfs
az synapse workspace create -g <rg> -n <ws> -l centralus --storage-account <acct> --file-system synapse --sql-admin-login-user sqladminw0 --sql-admin-login-password <generated, not recorded> --enable-managed-virtual-network true
az synapse managed-private-endpoints create --workspace-name <ws> --pe-name mpe-dfs --file @mpe.json      # {"privateLinkResourceId":"<acct-id>","groupId":"dfs"}
az network private-endpoint-connection approve --id <acct-id>/privateEndpointConnections/<mpe-connection> --description "w0 sandbox"
az synapse spark pool create --workspace-name <ws> -n sparkw0 --node-size Small --node-count 3 --enable-auto-pause true --delay 5 --spark-version 3.4 --resource-group <rg>
az synapse workspace firewall-rule create -g <rg> --workspace-name <ws> -n vm --start-ip-address <vm-ip> --end-ip-address <vm-ip>
az synapse role assignment create --workspace-name <ws> --role "Synapse Compute Operator" --assignee-object-id <uami-ws-a oid> --assignee-principal-type ServicePrincipal --scope "workspaces/<ws>/bigDataPools/sparkw0"
az vm create -g <rg> -n vm-w0 -l centralus --image Canonical:0001-com-ubuntu-server-jammy:22_04-lts-gen2:latest --size Standard_B2s --vnet-name vnet-w0 --subnet snet-w0 --public-ip-sku Standard --nsg-rule NONE --admin-username azw0 --generate-ssh-keys --assign-identity <uami-ws-a id> <uami-ws-b id>
```

Grants (measurements 4 to 6):

```
az role assignment create --assignee-object-id <uami-ws-a oid> --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope <acct-id> --condition "<condition above, root rootA, container lake>" --condition-version 2.0
az role assignment create --assignee-object-id <uami-ws-a oid> --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope <acct-id>/blobServices/default/containers/synapse
az role assignment create --assignee-object-id <uami-admin oid> --assignee-principal-type ServicePrincipal --role "Storage Blob Data Owner" --scope <acct-id>
```

Probes (from the VM; each token from IMDS `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=<res>&client_id=<uami client id>`, header `Metadata: true`):

```
POST https://<ws>.dev.azuresynapse.net/livyApi/versions/2019-11-01-preview/sparkPools/sparkw0/sessions        {"kind":"pyspark","name":"w0-uami-a","driverMemory":"4g","driverCores":4,"executorMemory":"4g","executorCores":4,"numExecutors":1}
POST .../sparkPools/sparkw0/sessions/<id>/statements   {"code":"<pyspark>","kind":"pyspark"}
POST .../sparkPools/sparkw0/batches   {"name":"w0-batch-a3","file":"abfss://synapse@<acct>.dfs.core.windows.net/w0/batch2.py","driverMemory":"4g","driverCores":4,"executorMemory":"4g","executorCores":4,"numExecutors":1}
PUT  https://<acct>.dfs.core.windows.net/lake/rootB/t1b          x-ms-rename-source: /lake/rootA/t1b     (measurement 5)
PATCH https://<acct>.dfs.core.windows.net/lake/acltest?action=setAccessControlRecursive&mode=modify&maxRecords=2000   x-ms-acl: user:<oid>:rwx,default:user:<oid>:rwx     (measurement 7, loop on x-ms-continuation)
PUT https://management.azure.com/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.App/containerApps/app-w0?api-version=2024-03-01     (50 identities, measurement 9)
```

Storage-log reads (ARM query API, because the workstation network sinkholes `api.loganalytics.io`):

```
az rest --method post --uri "https://management.azure.com/subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.OperationalInsights/workspaces/law-sparkid-w0/api/query?api-version=2017-01-01-preview" --body @query.json
StorageBlobLogs | summarize n=count() by RequesterObjectId, AuthenticationType
```

The probe scripts lived under `temp/` (gitignored) and are not committed.

## Teardown readback

Delete issued 2026-12-20T05:26:34Z with `az group delete -n rg-sparkid-w0-sandbox-cus --yes --no-wait`. Readback at 2026-12-20T05:54:53Z: `az group exists -n rg-sparkid-w0-sandbox-cus` returned `false`. `az group list --query "[?contains(name,'sparkid')].name"` returned nothing, and `az role assignment list --all` returned no assignment scoped under that group. The group took about 28 minutes to delete (the Container Apps environment and the private endpoints were the slow parts).

One residue: the Log Analytics workspace `law-sparkid-w0` is in the soft-deleted state that Azure applies to every deleted workspace (`az monitor log-analytics workspace list-deleted-workspaces` lists it). It holds no data of interest, bills nothing, and purges itself after 14 days. Synapse workspace, storage account, VM, Container App, identities, and the Entra principals of the 51 UAMIs went with the group. The sandbox principal ids should not be reused for 4 hours (cache rule in the PRP's Rollback section); none will be, since the group no longer exists.
