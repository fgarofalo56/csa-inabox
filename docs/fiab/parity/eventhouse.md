# eventhouse — parity with Fabric Eventhouse (Real-Time Intelligence)

Source UI: https://learn.microsoft.com/fabric/real-time-intelligence/eventhouse
            https://learn.microsoft.com/fabric/real-time-intelligence/manage-monitor-eventhouse
Editor: `apps/fiab-console/lib/editors/phase3-editors.tsx` → `EventhouseEditor`
Routes: `apps/fiab-console/app/api/items/eventhouse/[id]/{route,database/route,ingest/route,policies/route}.ts`
Client: `apps/fiab-console/lib/azure/kusto-client.ts`, `kusto-arm-client.ts`
Bicep:  `platform/fiab/bicep/modules/admin-plane/adx-cluster.bicep`

> A Fabric Eventhouse is a container for one or more KQL databases. The
> Azure-native default backend is an **Azure Data Explorer (ADX) cluster**
> (`Microsoft.Kusto/clusters`) — database listing, provisioning, ingestion, and
> data policies all run against ADX. No Fabric capacity is required and the
> editor works with `LOOM_DEFAULT_FABRIC_WORKSPACE` **unset** (per
> `no-fabric-dependency.md`).

## Source-UI feature inventory (grounded in Learn + live portal)

The Eventhouse opens to a database card grid + a system-overview pane, with
per-database **Get data**, **data policies**, and lifecycle controls.

| # | Fabric capability | Fabric behavior in the real UI |
| --- | --- | --- |
| 1 | Database card grid | List KQL databases with per-DB row count / size / last-ingest |
| 2 | New KQL database | Provision a database in the Eventhouse |
| 3 | Open database → Query | Jump into the KQL-database editor for the selected DB |
| 4 | Get data → Upload file | Ingest a CSV/JSON file inline |
| 5 | Get data → Event Hub | Create a streaming data connection from an Event Hub |
| 6 | Get data → OneLake / ADLS path | Ingest from a storage path |
| 7 | Data policies | Hot-cache (caching) days + soft-delete (retention) days at DB level |
| 8 | OneLake availability toggle | Mirror the database to OneLake Delta |
| 9 | System overview pane | Storage metrics / ingestion rate / top queried + ingested DBs |
| 10 | Per-table metadata | Compressed size, retention, caching, OneLake availability, creation date |
| 11 | Query insights | Duration percentiles, cache-hit %, top queries by CPU/memory |
| 12 | Stop / Start cluster | Suspend / resume the compute |
| 13 | Cluster permissions | AllDatabasesAdmin / AllDatabasesViewer role assignments |
| 14 | New dashboard | Create a Real-Time Dashboard pre-wired to the eventhouse's default KQL database as a data source, then land on the dashboard canvas |

## Loom coverage

| Inventory row | Loom coverage | Notes |
| --- | --- | --- |
| 1 Database card grid | ✅ built | `GET /api/items/eventhouse/[id]` → `loadKustoItem` → `.show databases` on ADX |
| 2 New KQL database (ARM provision) | ✅ built | `POST /api/items/eventhouse/[id]/database` → ARM `PUT Microsoft.Kusto/clusters/{c}/databases/{d}` |
| 3 Open database → Query | ✅ built | `router.push(/items/kql-database/new?eventhouseId=…&database=…)` opens the KQL-database editor |
| 4 Get data → Upload file (CSV/JSON ≤5 MB) | ✅ built | `POST /api/items/eventhouse/[id]/ingest` (multipart) → `.ingest inline into table` |
| 5 Get data → Event Hub data connection | ⚠️ honest-gate | ARM `PUT …/dataConnections/{n}` — gated on `LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID` + `LOOM_SUBSCRIPTION_ID`; honest 503 MessageBar naming the env vars otherwise; the wizard still renders |
| 6 Get data → ADLS / OneLake path | ⚠️ honest-gate | `.ingest into table (h'<path>')` from a single text path; the Azure-native ADLS path works, a OneLake browser is the opt-in Fabric extra |
| 7 Data policies (hot-cache + soft-delete) | ✅ built | `POST /api/items/eventhouse/[id]/policies` → `.alter database policy caching` / `.alter database policy retention` |
| 8 OneLake availability toggle | ⚠️ honest-gate | `.alter database policy OneLakeAvailability` only when `LOOM_KUSTO_FABRIC_MANAGED=true`; otherwise a skip-note MessageBar (Fabric-managed feature, opt-in per `no-fabric-dependency.md`) |
| 9 System overview pane | ⚠️ tracked | follow-up — `.show database details` + `.show ingestion failures` summary panel; pure ADX `.show` commands, no Fabric dependency, no backend client gap (`kusto-client.executeMgmtCommand`) |
| 10 Per-table metadata view | ⚠️ tracked | follow-up — `.show tables details` already returns size / retention / caching; needs the rich per-table card beyond the count surfaced today |
| 11 Query insights pane | ⚠️ tracked | follow-up — `.show queries` + `.show cache` aggregation panel; Azure-native ADX, no Fabric dependency |
| 12 Stop / Start cluster | ⚠️ tracked | follow-up — surface the existing `kusto-arm-client.ts` cluster suspend/resume (already used by the admin-scaling surface) inside the Eventhouse editor |
| 13 Cluster permissions (AllDatabasesAdmin/Viewer) | ⚠️ tracked | follow-up — ARM `clusterPrincipalAssignments` read/write; the bootstrap grants the Loom UAMI today (`az kusto cluster-principal-assignment create`) |
| 14 New dashboard | ✅ built | Ribbon **Home → New → New dashboard** opens a name dialog, then creates a `kql-dashboard` Cosmos item in the same workspace (`POST /api/workspaces/[id]/items`), seeds a data source bound to the current/default KQL database + a starter tile (`PUT /api/items/kql-dashboard/[id]`), and routes to `KqlDashboardEditor`. No Fabric workspace required |
| Cluster URI unconfigured | ✅ honest-gate | routes 503 `not_configured` → editor shows one MessageBar naming `LOOM_KUSTO_CLUSTER_URI` + the AllDatabasesAdmin role; the full editor still renders |

Every inventory row is built ✅ or an honest ⚠️ gate / tracked follow-up — none unbuilt. Every executable control hits real ADX (control commands via
`/v1/rest/mgmt` or ARM); not-yet-built rows are honest ⚠️ tracked follow-ups
whose note names the exact `.show`/`.alter` command or ARM client already
present — never a fake list (per `no-vaporware.md` + `ui-parity.md`).

## Backend per control

| Control | Backend |
| --- | --- |
| Load databases | `GET /api/items/eventhouse/[id]` → `loadKustoItem` → `.show databases` (`/v1/rest/mgmt`) |
| New database | `POST /api/items/eventhouse/[id]/database` → ARM `PUT Microsoft.Kusto/clusters/{c}/databases/{d}` (`kusto-arm-client.ts`) |
| Upload-file ingest | `POST /api/items/eventhouse/[id]/ingest` → `.ingest inline into table T <…>` |
| Event Hub data connection | ARM `PUT .../dataConnections/{n}` (gated on `LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID`) |
| Data policies | `POST /api/items/eventhouse/[id]/policies` → `.alter database policy caching` / `… retention` |
| Open database editor | client `router.push(/items/kql-database/new?eventhouseId=…&database=…)` |
| New dashboard | `POST /api/workspaces/[id]/items` (create `kql-dashboard`) + `PUT /api/items/kql-dashboard/[id]` (seed data source + starter tile) → `router.push(/items/kql-dashboard/[id])`; tiles run on the shared ADX cluster |

Azure-native default: every executable control uses the ADX cluster
(`LOOM_KUSTO_CLUSTER_URI`) + ARM (`Microsoft.Kusto`); nothing on this path calls
`api.fabric.microsoft.com`. OneLake availability (8) is the only Fabric-managed
control and is gated behind `LOOM_KUSTO_FABRIC_MANAGED`.

## Cloud boundary (Commercial / GCC / GCC-High / IL5)

| Boundary | Coverage | Notes |
| --- | --- | --- |
| Commercial | ✅ full | ADX cluster + Event Hubs |
| GCC | ✅ full | ADX cluster + Event Hubs |
| GCC-High | ✅ full | ADX cluster + Event Hubs |
| IL5 | ✅ full | ADX cluster + Event Hubs |

ADX (`Microsoft.Kusto/clusters`) and Event Hubs (`Microsoft.EventHub/namespaces`)
are authorized in all four boundaries, so the Eventhouse executable surface is
identical everywhere. OneLake availability (8) is opt-in Fabric and not part of
the sovereign default.

## Bicep / env sync

- Cluster: `platform/fiab/bicep/modules/admin-plane/adx-cluster.bicep`
  (`Microsoft.Kusto/clusters@2024-04-13`, SKU `Dev(No SLA)_Standard_E2a_v4`),
  with the Loom UAMI granted AllDatabasesAdmin via `clusterPrincipalAssignments`.
- Env vars: `LOOM_KUSTO_CLUSTER_URI` (honest config gate), `LOOM_KUSTO_DEFAULT_DB`,
  `LOOM_UAMI_CLIENT_ID`, `LOOM_SUBSCRIPTION_ID`,
  `LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID` (Event Hub data-connection gate),
  `LOOM_KUSTO_FABRIC_MANAGED` (OneLake availability opt-in).
- Event Hub data connection also requires the ADX cluster MI to hold
  **Event Hubs Data Receiver** on the namespace — granted in the landing-zone
  Event Hubs bicep module.

## Verification

- `pnpm build` — clean (the four routes compile: `/[id]`, `/[id]/database`,
  `/[id]/ingest`, `/[id]/policies`).
- Backend Vitest contract tests cover auth gates, `.show databases` shaping,
  ARM database-create payload, inline-ingest table targeting, and the
  caching/retention `.alter` commands.
- Live probe (minted-session browser walk against the ADX cluster) runs the
  same `executeMgmtCommand` / ARM path the deployed Loom uses.

_Last updated: 2026-06-10 (row 14 New dashboard wired)._

## Shared workspace database (eventhouse view) (#5614, ADR fiab-0013)

By default every KQL item (kql-database and eventhouse) in a Loom workspace keeps
its tables in ONE ADX database, `loomws_<workspaceId>`, created by the first item
and attached to by the rest (no database per item).

| Aspect | Behaviour |
| --- | --- |
| Table names | `<prefix><name>`, prefix `t<12 hex of sha256(item id)>_`; shown in the editor with the prefix stripped, but queries and inserts use the REAL name |
| Folder | The item's display name (`.create table ... with (folder="...")`) |
| Receipt | `state.provisioning.secondaryIds {shared:'true', database, tablePrefix, folder}` |
| Policies | Retention and caching are TABLE-level (`.alter-merge table ... policy retention`, `.alter table ... policy caching`); a database-level policy is never applied from an item |
| Isolation | Database-granular at the WORKSPACE boundary. Items in the same workspace share one database and can see each other's tables (disclosed in the editor); another workspace's `loomws_*` database is refused by `resolveItemDatabase`, `scopeAdxDatabase`, `crossDatabaseReference` and the KQL reference guard |
| Dedicated | "Dedicated KQL database" toggle (cost note from `AZURE_SERVICES_DEDICATED_OPT_INS`); server-owned; 409 once the item has tables |
| Teardown | Item delete drops only the item's prefixed tables; the workspace database is retained; deleting the WORKSPACE (single or bulk, cascade) drops its own `loomws_<workspaceId>` database, and keeps it (reported) if a KQL item failed to tear down or the existence read failed |
| Cloud parity | Same code path in every boundary. ADX is off in GCC-High (`gcc-high.bicepparam`, a pre-existing cloud-parity defect), so this is NOT exercisable there. IL5 and DoD: supported-in-code, never exercised. Commercial: pending the live receipt (merged, not deployed) |

### What KQL text may use

These rules apply wherever Loom sends KQL with its own identity: Synapse KQL scripts, KQL databases, querysets, dashboards, reports, Slate apps, schedules, item installs and Copilot tools.

- Outside strings, KQL is sent with plain spaces. A control or format character other than tab and line break is refused, and the message names it.
- In a string, the escapes `\\`, `\'`, `\"`, `\n`, `\r`, `\t`, `\xHH` and `\uHHHH` are accepted, and a string ends on its own line unless it is a ``` string. For another escape, use a verbatim string such as `@'\d+'`.
- A line that starts with `#` and a quote or a comment inside a literal such as `datetime(...)` are refused. Use `todatetime('...')` for a quoted date.
- `externaldata` accepts plain-string addresses of storage the user can read, or SAS addresses on a storage host of the cloud.
- `evaluate` accepts the plugins that work on the rows they are given, such as `pivot`, `bag_unpack` and `autocluster`. Plugins that call another service, run code or read storage are refused.
- Management commands: editors can manage the tables, functions, materialized views, mappings and table policies of the item's own database, and ingest inline, from a query, or from storage they can read. Any other command needs a tenant admin. That includes external tables, exports, principals, cluster settings and `.show queries`.
- External tables and Delta binding need a path in a lakehouse the user can open. A continuous export needs a path in a lakehouse the user can edit.

A schedule has no signed-in user, so its commands follow the editor list and it can ingest from a SAS address only.

### Get data from a storage path

Preview and ingest need edit access to the eventhouse. The path follows the storage rule in [connections](connections.md). A SAS URL is read with its own signature on a storage host of the cloud, without a Console token. Redirects are not followed. The only options accepted after the path are `;managed_identity=system` and `;impersonate`. OneLake addresses are not accepted here.

Known limits, stated rather than implied: the schema-designer / `/api/adx/tables`
create-table path is not yet prefix-aware (a table made there is unprefixed and
listed for the item that made it), and a table-picker fed by `/api/adx/*` is
narrowed client-side.
