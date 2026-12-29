# Idle auto-pause for Container Apps

> **Surface:** `/admin/scaling` (Estate power panel) and the banner in the shared shell
> **BFF:** `app/api/admin/estate/{state,pause,resume,autopause}/route.ts`, `app/api/estate/paused/route.ts`
> **Lane:** `.github/workflows/estate-idle-autopause.yml` (every 30 minutes, per boundary)
> **Bicep dependency:** none new. The setting lives in the existing Cosmos `maintenance-jobs` container.

Since 2026-10-22 the idle auto-pause includes **Azure Container Apps by default**.
When nobody has used the console and no pipeline has run for the idle window
(2 hours unless you change it), the estate pauses: each eligible Container App is
scaled to zero replicas, and **resume restores the exact replica range recorded at
pause time**. Nothing is deleted.

## What changed, and why it was not already happening

The pause set used to come only from the deploy manifest, which names four things:
the Synapse dedicated pool, the ADX cluster, the Analysis Services server and the
SHIR scale set. Container Apps were allowed by the pause tier but nothing named
them, so the auto-pause lane could fire and leave every app billing. The console
now lists the Container Apps in its own resource group (`LOOM_ACA_RG`, else
`LOOM_ADMIN_RG`) and decides **per app**. An app joins only if it carries the
`loom-estate-id` tag for this estate. The resource-group name is never used as
evidence.

### Other pausable types are found by tag (#5099)

AKS clusters, VMs, Databricks workspaces, Stream Analytics jobs, web sites and (phase
B, below) PostgreSQL / MySQL flexible servers, Application Gateways and Power BI
Embedded capacities are found with one Azure Resource Graph query: resources of those types whose
`loom-estate-id` equals this estate's id, in every subscription the console identity
can read. They are added to the manifest and Container Apps sets (nothing already
discovered changes). A resource with no tag, or another estate's tag, is not
discovered even when it sits in the same resource group. Tag a resource
`loom-estate-pause=exempt` to keep it running.

- **The AKS cluster that hosts the console is never paused** (`containerPlatform=aks`,
  `LOOM_AKS_CLUSTER_NAME`). If the console runs on AKS and cannot tell which cluster is
  its own, no cluster is paused.
- **A failed or partial discovery says so.** The panel shows "Discovery incomplete" with
  the raw reason when the Resource Graph query fails (403, 500, throttled) or when a
  subscription this console is configured for (`LOOM_SUBSCRIPTION_ID`,
  `LOOM_DLZ_SUBSCRIPTION_ID`, ...) is not readable by its identity. That is not
  "nothing to pause". A throttled query also blocks the pause (retry).
- **Container Apps outside the console's resource group are not covered yet**; they keep
  their own per-app policy above.
- Resources created by the console at run time (Stream Analytics jobs carry only
  `loomItemId`) or by bootstrap workflows (some function apps) are not tagged by the
  bicep and are therefore not discovered until their creators stamp the tag.

### Databases, Application Gateway and Power BI Embedded (#5099 phase B)

Four more types join the tag-discovered set. They stop and start with these ARM verbs
(Microsoft Learn REST reference, checked 2026-10-23):

| Type | Stop / start | Power read-back | Tier |
|---|---|---|---|
| PostgreSQL flexible server | `POST .../stop`, `.../start` (api `2024-08-01`) | `properties.state`: Ready, Stopped, Stopping, Starting, Updating | data |
| MySQL flexible server | `POST .../stop`, `.../start` (api `2023-12-30`) | `properties.state`, same values | data |
| Application Gateway | `POST .../stop`, `.../start` (api `2024-05-01`) | `properties.operationalState`: Running, Stopped, Starting, Stopping | platform |
| Power BI Embedded capacity | `POST .../suspend`, `.../resume` (api `2021-01-01`) | `properties.state`: Succeeded, Paused, Suspended, Pausing, Resuming | data |

The platform tier resumes first and pauses last; the data tier resumes before the apps
that use it and pauses after them. A stop is only reported as done after a fresh ARM
read shows it stopped, and a start reads the state first: Learn documents that starting
a server that is not Stopped fails (`ServerIsNotStopped`), so an already-running server
is reported as already running and no start is sent.

**A database is stopped only if every app that uses it is stopped too.** Most estate
Postgres servers back always-on apps (`loom-unity`, `loom-airflow`, `loom-duckdb`, the
console), and stopping one breaks the app. The consumers come from a tag stamped by
bicep, `loom-estate-pause-consumers=<comma-separated app names>`:

- **No tag, or an empty one: held out, "consumers unknown".** Nothing is guessed. The
  panel lists it under "deliberately NOT paused" with that reason.
- **A consumer on the never-pause list, the console, or an app that is not in this pause
  set (exempt, opted out, not tagged for this estate): held out.** The reason and a
  "pinned by" badge name the exact consumer.
- **Every consumer is in the set:** the server is stopped after them. At pause time the
  check is repeated against what actually happened: a consumer whose pause was skipped or
  rejected pins the server, which is then left running.
- `loom-estate-pause-consumers=none` is the one explicit way to say no running app uses a
  server. It is an operator decision; bicep stamps never write it. The shipped modules
  stamp their real consumers, so as deployed **none of the stock servers is stopped**
  (each is pinned by the console or a never-pause app). Each module exposes an
  `estatePauseConsumers` parameter; a redeploy rewrites the tag, so change it there, not
  by hand.

**Azure restarts a stopped flexible server on its own.** PostgreSQL after 7 days
(`how-to-stop-server`); MySQL after 30 days (`how-to-stop-start-server-portal`). The
estate stays PAUSED when that happens: `drifted` and the per-row state say the server is
running again, and the state never becomes an error or RESUME_FAILED. The idle auto-pause
lane reads the state every 30 minutes, and on that read Loom re-sends the stop for a
PostgreSQL or MySQL server (only those two types, only when the arming switch is on, only
for a server that was running before Loom paused it) unless one of its consumers is
running again, in which case the server is left running and the row names that consumer.
A panel poll never re-stops anything. The panel row says all of this.

**An Application Gateway fronting the console is never stopped.** Loom reads the
gateway's backend pools and holds it out if any pool targets the console (its app name,
its configured public host, any host containing "console"), targets an IP with no FQDN
(an IP cannot be shown not to be the console's), or if the console cannot be identified,
runs on AKS, or the config could not be read ("could not be established"). A throttled
read refuses the pause with a retry rather than counting as a hold-out. The bicep also
stamps the shipped gateway `loom-estate-pause=exempt`.

**The console's custom hostnames also hold a gateway out** (#5099 phase C). Besides the
app name and the configured public host, the console identity now includes
`LOOM_PUBLIC_URL`, `LOOM_SELF_BASE_URL`, `LOOM_VANITY_DOMAIN` and a comma-separated
`LOOM_CONSOLE_HOSTNAMES`, and a gateway listener whose host name is one of those holds the
gateway out too. A hostname that is in none of those is not known to the console, so a pool
on it is judged like any other app; list your Front Door or vanity hostnames in
`LOOM_CONSOLE_HOSTNAMES` if the gateway fronts them. With no console identity at all, the
gateway is still held out.

**Resume order for a database's consumers** (#5099 phase C). A database is started first,
and its consumers (the apps named in its consumers tag) are held until the database reads
Online; the state poll starts them then, and the estate is not reported RUNNING until each
one answers a real request. If the database's start request fails, its consumers are not
started: they are reported "database not started" and the resume ends RESUME_FAILED.
At pause time a consumer's scale-to-zero being accepted is not enough: its replicas must
read back as zero (or its state as stopped) within a bounded wait before the database is
stopped, otherwise the database is left running with that reason.

**Web apps.** The only `Microsoft.Web/sites` in the Loom bicep on a non-Consumption plan
is the deploy-planner App Service; it is stamped `loom-estate-pause=exempt`, as are the
two Function Apps the console calls synchronously (built-in MCP server, SCC labels).
Consumption (Y1) sites are held out of the pause set at plan time ("Consumption plan:
nothing to stop and no idle charge"), because a site that bills nothing at idle never
reads Stopped and would keep the estate in PAUSING for ever (#5111). A site already in a
snapshot from before that change is settled as "no-op (Consumption plan)", never shown as
Stopped.

### Always on, not pausable, with what it costs (#5099 phase C)

Some resources the estate owns have no pause verb, or are deliberately never paused. The
panel lists them in an "Always on, not pausable" section, so a PAUSED estate does not hide
what is still billing. Ownership is the same `loom-estate-id` tag the pause set uses, read
with one Resource Graph query (`GET /api/admin/estate/always-on`, tenant admin only,
read-only). Each row has the name, type, a plain-words reason and a cost.

| Type | Why it is not paused |
|---|---|
| Azure Firewall | Never paused (operator decision): the console's outbound traffic routes through it, so a deallocated firewall would make a paused estate impossible to resume from Loom. There is no pause action for it. |
| Azure Bastion, VPN gateway, ExpressRoute gateway | Azure has no stop verb; the only way to stop the charge is to delete the resource, which Loom never does on its own. |
| API Management, Azure Cache for Redis / Managed Redis, Azure AI Search, Event Hubs, Purview, Container Registry | No stop verb; the resource bills while it exists (a registry's images are also needed to resume apps, and stopping Redis would discard the cache). |
| Azure OpenAI / AI Services | No stop verb; billed by use, so there is no idle charge to save. Only accounts of kind `OpenAI` or `AIServices` are listed. |
| Front Door | Never paused: it is the public path to the console. |

Container Apps and databases that are in the pause set but held out keep their reasons in
the existing "Loom-owned, but deliberately NOT paused" list; the new section links to it
rather than repeating them.

**Where each cost comes from** (a figure is never shown without its provenance):

- **actual month-to-date**: Azure Cost Management spend for that exact resource id
  (`MonthToDate`, grouped by `ResourceId`, one query per subscription). It needs Cost
  Management Reader and can lag by a day or more. Used whenever Cost Management returns a
  row for the resource.
- **estimate (list price, East US)**: otherwise, in Commercial only, a list price from a
  small SKU table in `lib/estate/estate-always-on.ts` (Azure Retail Prices API, East US,
  USD, read 2026-10-23). It covers Firewall, Bastion, ExpressRoute and Basic VPN gateway,
  API Management, Redis (Basic/Standard C0-C1, Premium P1), AI Search, Event Hubs
  (Basic/Standard), Front Door (Standard/Premium base fee) and Container Registry. It
  excludes data processing, ingress, egress, discounts and usage charges, so it is labelled
  an estimate on the badge and on the card, and a resource outside East US says it was
  priced at East US.
- **cost unknown**: any SKU not in the table, usage-priced types (OpenAI / AI Services,
  Purview, Managed Redis, classic Front Door), and every non-Commercial cloud without an
  actual row. No number is shown.

The totals keep actual and estimate separate and never add them. If Cost Management
cannot be read for a subscription the section says so and the affected rows fall back to a
labelled estimate or "cost unknown".

**Incomplete, not empty.** If the Resource Graph query fails, the console has no estate
id, or a configured subscription cannot be read, the section shows "inventory incomplete:
<reason>" and never "nothing is always on". The empty state appears only for a complete
inventory with zero rows.

## Never paused

| App | Why (from the Bicep that deploys it) |
|---|---|
| `loom-console` and anything this process is, or that is tagged `loom-role=console` / `resume-surface` | It is the surface that resumes the estate and signs people in. If the console cannot be identified, **no** app is paused. |
| `loom-risingwave` | Holds materialized-view and meta state in process; scale-to-zero loses every MV. |
| `iceberg-catalog`, `loom-unity` | Cold start is 23-30 s against a hard 30 s Front Door ceiling, so the first call after a pause returns a 504; where the durable Postgres store is not wired, scale-to-zero also destroys the catalog. |
| `loom-airflow` | LocalExecutor runs the webserver and the singleton scheduler in one replica pinned to minReplicas 1 (`airflow.bicep`). The console never scales it; the `estate-power` and `estate-idle-autopause` workflows do (minReplicas 0 on pause, the bicep value on resume), see [Hourly-billed compute the workflows keep down](#hourly-billed-compute-the-workflows-keep-down-5691). Cron DAGs do not run while the estate is paused. |
| `loom-redis-oss` | A shared cache that scales to zero loses every key. |
| `loom-capacity-broker` | HA-critical admission control (minReplicas 2). |
| `loom-onelake` | Namespace resolution is on the hot path. |
| `loom-duckdb` | The interactive serving tier is documented "never scale-to-zero". |
| any app tagged `loom-estate-pause=exempt` | Your own infrastructure-level exemption. |

The list is in code (`NEVER_PAUSE_CONTAINER_APPS` in `lib/estate/pause-guards.ts`),
checked at plan time, at act time and again in the ARM actuator. It is not a runtime
setting on purpose: lifting an entry means accepting the loss written next to it.

Apps that already scale to zero (`minReplicas 0`) are listed as "already scales to
zero" and are not touched: pausing them would save nothing.

### Paused with the estate since 2026-12-14: Activator, Mirroring, MCP

`loom-activator`, `loom-mirroring`, `loom-mcp` and `loom-mcp-bridge` used to be on the
never-pause list and now pause like any other app (scaled to 0 on pause, restored to
exactly the recorded `minReplicas/maxReplicas` on resume, read back; the resume path is
the generic Container App one and is unchanged). `loom-mcp` and `loom-mcp-bridge` stayed
at minReplicas 1 through the 2026-12-14 pause only because they were on that list.

What you lose while the estate is PAUSED, and what you get back:

| App | While paused | After resume |
|---|---|---|
| `loom-activator` | No rule is evaluated and no action fires. Each poll looks at the **last 60 seconds** of ADX data (`AdxRulePoller`), so a condition that began and ended during the pause **never fires**; it is not replayed. | Polling restarts from "now". A condition still true fires on the next poll. A "no data for X" (silence) rule compares each object's last-seen time with the clock, so after a long pause it can fire at once for objects that were silent through the pause. |
| `loom-mirroring` | No change capture (this app is the Debezium Connect cluster; the Spark replicator is a Databricks job and is not stopped by this). Mirrored tables go stale. | Connect resumes from its committed offsets, so changes made at the source during the pause are replayed **if the source still holds the log** (a PostgreSQL replication slot grows WAL on the source while paused; a source whose log retention is shorter than the pause needs a new snapshot). Unverified in this estate: it depends on each source. |
| `loom-mcp`, `loom-mcp-bridge` | A console call to either (agent flows, MCP server list and test-connection, the External-MCP panel) is refused with the same "The estate is PAUSED ... Resume the estate first" answer the Synapse wake guard gives, instead of waking the app and timing out at the 5 s client budget. The check matches the endpoint's first host label exactly, so external MCP servers are unaffected. | Replicas are back as soon as resume restores the range. The first call can still meet a cold replica (its start time with an Azure Files volume is unmeasured). |

The wake guard fails open (as for the pool): if the estate state cannot be read, the
call proceeds and may time out. No PostgreSQL server lists any of these four as a
consumer (`loom-estate-pause-consumers`), so database ordering is not affected.

## Opting out

Both switches are in the Estate power panel (Admin > Scaling) and are saved to the
existing auto-pause setting (`GET/PUT /api/admin/estate/autopause`):

- **Global:** "Include Container Apps in pause". Off leaves every Container App
  running; the data services still pause.
- **Per app:** one switch per app that can be paused. Unticked apps are stored in
  `containerApps.exempt` and never paused, by auto-pause or by the manual button.
- **Auto-pause itself** (all of it) is the existing "Auto-pause when idle" switch.

Every change writes an audit row and a SIEM event with the before and after values.
If the setting cannot be read, **no** Container App is paused until it can.

## How an app is paused and resumed

Pause order is the reverse of resume: apps first, then data services, then the
platform. Resume order is platform, then data services, then apps, so an app is never
started before what it depends on. Each step is read back: Loom reports a service
paused or running only after Azure confirms it. No app-to-app dependency exists in the
deploy wiring (every cross-app URL is console to app), so ordering is by type.

An app with ingress wakes on traffic even while "paused", because its minimum is 0 and its HTTP rule is unchanged. The panel then reports that app as running again (drift); this is true, not a fault. Apps that do background work with nothing calling them are on the never-pause list for that reason; exempt any other app whose schedule must keep running.

## Crash safety

Before each app is scaled down, its exact replica range is written to the pause snapshot (record first, then patch). A process death or a Cosmos error mid-pause therefore leaves a PAUSING record that resume can restore from, and a re-pause cannot lose the original range. If the record cannot be written, that app is not touched. A pause in which every verb is rejected leaves no record behind. A service whose pause verb was rejected is shown in the banner as "failed to pause" and is not counted as stopped.

## The banner

While any service is paused, every page shows a banner: how many services, which,
when, and by whom (the identity is shown to administrators only; others see the kind
of actor). Administrators get a **Resume** button that calls the same resume route as
the panel, shows progress, and hides when the estate is running. If the resume fails
the banner turns red, names the services not confirmed back up, and keeps the button
as **Retry resume**. Everyone else sees "An administrator can resume them."

The banner reads the pause snapshot only (no Azure call per page) and its polling is
excluded from the idle signal, so it cannot keep the estate awake. While a pause or
resume is in flight it polls every 10 s, backs off while Azure throttles, and stops
after 10 minutes (pause) or 20 minutes (resume) with a visible notice and a
"Check again" link.

## Nothing wakes a paused estate behind your back (#5111)

While the estate is PAUSING or PAUSED, the routine paths that restart a resource it
paused are refused: the warehouse provisioner, grant enforcement, the Copilot
`synapse_pool_resume` tool, the compute-targets Start, the ADX start and the Databricks
cluster and warehouse starts. Each says who paused the estate and when, and that you
resume it from **Admin > Scale by SKU > Estate power**. The estate's own Resume is never
blocked. If the stored state cannot be read (a Cosmos fault), the wake is allowed and a
warning is logged: a database hiccup must not make every warehouse unusable.

## Deploy lanes stand down while the estate is paused (#5111)

On 2026-10-24 a scheduled `deploy-fiab-commercial` run started ADX and re-rendered the
paused Container Apps (`minReplicas` 0 back to 1), undoing a pause made eight hours
earlier. Every deploy lane that writes a paused resource now asks the console for the
estate state first (reusable workflow `estate-pause-gate.yml`, script
`scripts/ci/estate-pause-state.mjs`, the same service-principal state call the idle lane
makes: no new secret, no new role).

| State read | What the lane does |
|---|---|
| PAUSING, PAUSED | **Stands down.** Nothing is deployed. The job summary says "Stood down: estate paused" and a `::notice::` names who paused it and when. |
| RUNNING, RESUMING, RESUME_FAILED | Proceeds. |
| UNKNOWN or no verdict, on a **`schedule`** run (console unreachable, variable unset, token refused, or the gate job itself failed / timed out / was cancelled) | **Stands down (fail-closed).** The run says "Stood down: estate state could not be established on a scheduled run (fail-closed)" in its summary and the next scheduled run retries. A missed daily reconcile is cheap; waking a paused estate is not. |
| UNKNOWN or no verdict, on a **`workflow_dispatch`** run | **Proceeds** with a `::warning::` (fail-open): a human chose to deploy. If the estate is paused at that moment, the run wakes it. |
| UNKNOWN or no verdict, on any other event (`push`, `workflow_run`) | **Proceeds** with a `::warning::`, unchanged from before. The operator decision (2026-10-24) named only schedule versus manual. |

**The record is reconciled against measured power state (#5325).** The console's record can
go stale: on 2026-11-16 it said PAUSED (since 2026-11-15T04:35:55Z) while the estate's
gateway and AKS cluster were Running, so every scheduled Commercial deploy stood down for
three weeks. The gate now measures exactly what the pause stopped: the state body's
`resources` array is the pause snapshot (resolved from the deploy manifest, the tag sweep and
the Container Apps list), so no tag is relied on (the live gateway and cluster carry no
`loom-estate-id`). Resources that were already stopped before the pause are skipped; the rest
are looked up by id with `az graph query` in the cloud the caller logged into: Application
Gateway `operationalState`, AKS `powerState.code`, Container App `minReplicas` (above 0 means
the pause was undone; the console is never in the snapshot) and ADX `state`. New output
`measured_state` is RUNNING, STOPPED or FAILED.

| Recorded | Measured | Result |
|---|---|---|
| PAUSED | RUNNING | Not paused: proceeds, `::warning::` names the stale record time and the running resources |
| PAUSED | STOPPED | PAUSED: stands down |
| RUNNING | n/a | No snapshot, so nothing to measure (FAILED); the record stands |
| PAUSING, RESUMING, RESUME_FAILED, UNKNOWN | any | The record stands (a transition reads mixed) |
| any | FAILED (az error, extension missing, empty inventory, snapshot rows not found) | The record stands and the cause is printed; a failed query is never read as RUNNING |

Verified in code for both clouds (the measurement refuses an `az` on the wrong cloud);
Gov has no live receipt. If the pause snapshot does not contain the resources that were
resumed out of band, the gate cannot see them.

Why fail-closed on schedule: on 2026-10-24 `deploy-fiab-commercial` run 40113111843's gate
hung in `azure/login` until its 10-minute timeout. A timed-out gate leaves no outputs, the
lane's old `!= 'true'` test read that as "proceed", and the run was heading for the ADX
preflight (which had started ADX during a pause that morning) when it was cancelled by
hand. Each lane's `if:` now carries one expression:
`github.event_name == 'schedule' && needs.estate-gate.result == 'success' && needs.estate-gate.outputs.standdown == 'false' || github.event_name != 'schedule' && needs.estate-gate.outputs.standdown != 'true'`.
The estate-gate run may itself conclude `failure` in that case (the gate job failed); that
is accurate, and the run is still not a deployed SHA.

Lanes and what stands down: `deploy-fiab-commercial` (the whole `deploy-validate` job;
`whatif-only` dispatches still run), `deploy-fiab-gcch`, `deploy-fiab-gcc` and
`deploy-fiab-il5` (the whole `deploy-validate` job, before any approval is requested),
`full-app-deploy-commercial` (only the Container App roll; the image build still runs) and
`loom-dataplane-roll` (the whole roll of loom-unity, iceberg-catalog and loom-trino).
The console-only rolls (`loom-roll-and-validate`, `gov-console-roll`) keep running: the
console is never paused.

To proceed anyway: resume the estate (below), or dispatch the lane with
`override_estate_pause: true`. A scheduled, push or `workflow_run` run can never
override. A stood-down run (paused, or fail-closed on an unreadable state: the job is
named `Stood down - estate state unknown`) is not a deployed SHA: `check-deploy-staleness.mjs` skips it,
so a lane that has only stood down since its last deploy still reads as stale.

The console's state body does not yet carry who paused the estate, so the notice says
"not reported by the console state route" until it does. GCC and IL5 read UNKNOWN today
(their console variables `CSA_LOOM_GCC_CONSOLE_*` / `CSA_LOOM_IL5_CONSOLE_*` do not
exist); both are supported-in-code, never exercised.

## Hourly-billed compute the workflows keep down (#5691)

Measured 2026-12-10, three hourly-billed items escaped the pause:

- **Synapse dedicated SQL pool** (`loompool`). The console pause does pause it (it is
  in the deploy manifest), and it did on 2026-11-29. An operator identity resumed it
  out of band on 2026-12-01 19:28Z; the estate stayed PAUSED and nothing re-paused it
  until 2026-12-08 05:04Z (Azure activity log), about $43/day. The idle lane skipped
  the PAUSED boundary on every run (e.g. run 47260899033: `SKIP (not-running)`), and
  the console's re-stop covers only PostgreSQL/MySQL.
- **LHDS stamp AKS** (`rg-csa-loom-health-<stamp>-<region>`). Stamp resources carry
  `lhds-stamp`, not `loom-estate-id`, so tag discovery never saw them.
- **`loom-airflow`**, on the never-pause list above.

`scripts/estate-power/hourly-compute.mjs` now covers them. It runs on the Actions
runner as the deploy service principal, only after the console has verified its own
pause or resume, and the run is red if any item is not verified:

| When | SQL pool(s) the console names | Every stamp AKS (`rg-csa-loom-health-*` with an `lhds-stamp` tag; its gateway and PostgreSQL follow, see below) | `loom-airflow` (tagged with this estate id) |
|---|---|---|---|
| `estate-power` pause, and every idle-lane run that finds the estate PAUSED | paused, read back `Paused` | stopped, read back `Stopped` | minReplicas 0, read back; if replicas stay up on a failed revision, stopped natively, read back `Stopped` |
| `estate-power` resume (also when the estate is already RUNNING) | resumed, read back `Online` | started, read back `Running`, then the FHIR Private Link check below | minReplicas set to the `airflow.bicep` value (1), read back |

**FHIR Private Link check after an AKS start.** The Front Door FHIR origin is a
Private Link Service (`pls-lhds-*`) that AKS creates in the node (`MC_`) resource
group. After the start, the script finds the Front Door Premium origin
`lhds-fhir-pls/lhds-pls-origin` that targets a service in that node resource group,
waits (bounded) for the service to read `Succeeded`, and runs
`scripts/csa-loom/approve-pls-private-endpoints.sh` with the origin's own request
message, the same script deploy-health uses. Its exit 0 means the Front Door
connection is Approved (approved here if it was Pending) and no other connection is
live; anything else fails the run. A stamp with no `pls-lhds-*` service and no origin
targeting it is reported "not applicable" (read, not assumed).

Held, with the reason printed: stamps tagged `loom-health-tier=production` or
`loom-estate-pause=exempt`. Before every mutation the console state is re-read; if
the estate has moved (for example a resume started while the idle lane re-asserts),
nothing is sent and the item is reported held. A failed re-read fails the item.

**The stamp's Application Gateway and PostgreSQL stop and start with its AKS (2026-12-14).**
Resources in the same `rg-csa-loom-health-*` group that carry the `lhds-stamp` tag and
are `Microsoft.Network/applicationGateways` or `Microsoft.DBforPostgreSQL/flexibleServers`
(including read replicas) follow the cluster, in this order:

- **Pause:** the AKS first. Only when every AKS in the stamp reads `Stopped` (and carries
  no hold) are the gateway and then the PostgreSQL servers stopped, primary before its
  replicas. An AKS stop that is not verified leaves them running and fails the run.
- **Resume:** the gateway, then PostgreSQL replicas, then the primary, each read back up
  (`Running` / `Ready`); only then the AKS and the FHIR Private Link check. A dependency
  that is not verified up keeps the AKS stopped and fails the run, instead of starting a
  cluster against a down database.
- **Hold:** a `loom-power-hold` on the stamp AKS holds the whole stamp, including when the
  AKS is already stopped. `loom-estate-pause=exempt` and `loom-health-tier=production` on
  the AKS hold the stamp the same way. The tag is never written to the gateway or the
  server (see below).
- **7-day restart:** Azure starts a stopped PostgreSQL flexible server again after seven
  days. The idle lane re-asserts every 30 minutes while the estate is PAUSED and stops any
  server that reads `Ready`, so the restart costs at most one lane interval.
- **Probe lanes** (`deploy-health`, `lhds-fhir-crud-probe`, `lhds-dicom-probe`,
  `lhds-tenant-destroy`) call `power-hold.mjs set ... --ensure-running`, which now starts
  PostgreSQL and the gateway (each verified) before the AKS and fails the step otherwise.

What Microsoft Learn documents, and what it does not:

- Application Gateway: stop and start stop and start **billing**; **any PUT on a stopped
  gateway, such as adding a tag, starts it**, so Loom never writes a tag to one (a deploy
  that re-applies the template does start it, and the next idle-lane re-assert stops it
  again). A v2 gateway has a static frontend IP, so stop/start does not move it. Learn
  does not say what a stopped gateway does to a Private Link configuration. Here it does
  not matter: the LHDS gateway takes no Private Link configuration (network isolated,
  #5495), and the Front Door FHIR origin is a Private Link Service on the AKS internal load
  balancer, so FHIR traffic does not pass through the gateway.
- PostgreSQL flexible server: a stopped server restarts by itself after 7 days; no other
  management operation is available while it is stopped (so no tag write); it can be
  briefly started for monthly maintenance and returned to stopped; stopping needs state
  `Ready` and no operation in flight (`ServerIsNotReady`, `ServerBusyWithOtherOperation`);
  a server with read replicas: stop the primary first, start the replicas first. Learn's
  stop page lists no high-availability restriction; an HA server that refuses would show
  as a failed item with the ARM message.
- Permissions: Contributor on the stamp resource group covers
  `Microsoft.Network/applicationGateways/{stop,start}/action` and
  `Microsoft.DBforPostgreSQL/flexibleServers/{stop,start}/action`. The deploy principal
  already holds Contributor or Owner for the stamp deploy, so no new role and no bicep
  change is needed; the AKS stop and start use the same grant.
- Worst-case time is now longer (each resource has its own 15-20 min read-back budget,
  run one after another per stamp). The job timeouts (90 and 75 min) are unchanged and
  fit a normal stamp; a stamp with replicas that all stall could hit them, and that run
  fails rather than reporting success.

Every az call's exit status is classified (transient, permission, not found, quota,
config, defect). Reads retry transient failures up to 3 times with backoff; a
mutation is re-sent only on 429/503, where Azure did not process it. A Resource Graph
answer that is truncated or unreadable fails the run; it is never read as "nothing
to pause". The workflow job timeouts are 90 min (`estate-power`) and 75 min (idle
lane) to fit an AKS stop or start.

**Power hold: keeping one of them up on purpose.** LHDS probes deliberately run while
the admin plane is PAUSED (the DICOM kill-criterion run is about 3.5 h), and an
operator may resume the pool for a work session. A tag
`loom-power-hold=<ISO-8601 UTC expiry>` (for example `2026-12-10T22:00Z`) on the SQL
pool, a stamp AKS or `loom-airflow` stops the pause and the idle lane from pausing,
stopping or scaling it in until the expiry. The log says `HOLD until <ts>`. It never
blocks the up direction (resume still starts a held cluster). These do not hold, and
the item is paused as usual:

- an expired value;
- a value that is not ISO-8601 UTC (logged as a `::warning::`);
- a value more than 12 h ahead (logged as a `::warning::`).

This way a forgotten or mistyped hold costs nothing.

Set and clear holds with the helper, which clamps to 12 h and reads the tag back:

```bash
# a 4 h work session on the SQL pool
node scripts/estate-power/power-hold.mjs set --resource-id <pool resource id> --minutes 240
# the stamp AKS, started if Stopped
node scripts/estate-power/power-hold.mjs set --stamp-rg rg-csa-loom-health-dev01-centralus --minutes 240 --ensure-running
node scripts/estate-power/power-hold.mjs clear --stamp-rg rg-csa-loom-health-dev01-centralus
```

Each LHDS lane that needs the stamp sets the hold on the stamp AKS before its first
cluster call. The hold covers the job timeouts plus a margin, and the step starts the
cluster if it is Stopped. Each lane clears the hold under `always()`:

| Lane | Hold | Released by |
|---|---|---|
| `deploy-health` (full runs) | 150 min | a step at the end of the deploy job |
| `lhds-fhir-crud-probe` | 390 min | the `release-power-hold` job |
| `lhds-dicom-probe` | 680 min for `kill_criterion`, 390 min for `receipt` | the `release-power-hold` job |
| `lhds-tenant-destroy` | 60 min | a step at the end of the job |

The G1 gate tenants (`g1-*`) are created outside a workflow, so whoever runs G1 sets
the hold with the helper.

**Not covered yet:** the console still shows only its own pause set, so the stamp
AKS and airflow do not appear in the panel or the banner. The runs' logs and step
summaries are the record.

## How to resume

1. Click **Resume** in the banner, or **Resume estate** in the panel; then run the
   `estate-power` workflow with `action: resume` so the stamp AKS, the FHIR Private
   Link check and `loom-airflow` come back (the console button does not do those); or
2. run the `estate-power` workflow with `action: resume` for the boundary (does both).

## Clouds

Same code path in every boundary: the GCC-High and IL5 parameter files also set
`containerPlatform = 'containerApps'`, and the ARM host comes from `armBase()`, so the
listing, the guard, the banner and the opt-outs behave identically. The one exception
is a deployment that sets `LOOM_CONTAINER_PLATFORM=aks`: there are no Container Apps
to list, the panel says so, and the AKS cluster stays in its own pause tier.

Phase-B types, per cloud (**none exercised live in any cloud**; the ARM path is the
cloud's own host via `armBase()`):

| Type | Commercial | GCC-High / DoD | GCC | IL5 |
|---|---|---|---|---|
| PostgreSQL flexible | supported-in-code | supported-in-code. Learn lists PostgreSQL flexible server availability in Azure Government regions | supported-in-code, never exercised | supported-in-code, never exercised |
| MySQL flexible | supported-in-code | supported-in-code. Azure Government availability **not established** on Learn in this pass | supported-in-code, never exercised | supported-in-code, never exercised |
| Application Gateway | supported-in-code | supported-in-code. The `/stop` and `/start` verbs are the same ARM operations; v2 SKU only | supported-in-code, never exercised | supported-in-code, never exercised |
| Power BI Embedded | supported-in-code | supported-in-code. Learn: Azure Embedded (F) capacities are supported in GCC High and DoD, only EM and P SKUs in GCC; whether `Microsoft.PowerBIDedicated` `suspend`/`resume` behaves the same there is **not established** | supported-in-code, never exercised | supported-in-code, never exercised |

The shipped `gcc-high` and `il5` parameter files do not stamp anything the Commercial
ones do not (the tags are in the modules), and every touched module compiles.

The always-on section (#5099 phase C) uses the cloud's own ARM and Cost Management hosts.
Commercial: estimates and actual cost. GCC-High / DoD: supported-in-code, actual cost or
"cost unknown" (no Gov price table exists), never exercised. GCC and IL5: supported-in-code,
never exercised. No live run in any cloud.

**Verified:** unit and component tests only (jsdom), with mutation runs for the
load-bearing arms. **Not verified:** no live pause or resume of any Container App in
any cloud, no in-browser walk (ux-baseline G1). GCC-High and IL5 are exercised only
through GitHub Actions, and have not been exercised for this change. GCC is
supported-in-code and has never been exercised.

## A failed resume can be paused again (#5348)

A resume that ends RESUME_FAILED leaves most of the estate running. It used to be a dead end:
the console, the `estate-power` CLI and the idle lane all refused to pause from it, so the
estate billed until someone fixed the failed resource. Measured on GCC-High, 2026-12-14: 4 of
6 resources up, a deleted gateway VM and a Synapse pool login failure holding the verdict.

- **Pause is offered from RESUME_FAILED** (the panel keeps Resume as the primary button; Pause is
  secondary and uses the same confirm dialog), the `estate-power` CLI accepts `pause` from
  RESUME_FAILED, and the idle lane treats RESUME_FAILED like RUNNING, with one extra rule: the idle
  clock also starts no earlier than the failed resume (`resumeStartedAt`). A missing, unparseable or
  future value skips, because unknown is never idle.
- **Nothing is lost.** The new pause replaces the RESUME_FAILED snapshot, so before any change Loom
  re-reads every entry of the old one. A resource still stopped keeps its ORIGINAL restore entry
  (power state, SKU, replica range, children, consumers); a Container App still at minReplicas 0 keeps
  its original range. A Databricks workspace keeps each recorded child that is still stopped, merged with what is running now. An entry ARM reports does not exist (the strict 404 above) is dropped and audited; one that is
  running now is dropped. An entry whose state cannot be read refuses the whole pause, naming it, and
  nothing is changed.
- **A resume drops resources ARM reports gone.** A positive 404 / ResourceNotFound read is
  `confirmed-absent` (only when the resource's own ARM GET answers 404 with ResourceNotFound or ResourceGroupNotFound; SubscriptionNotFound, ParentResourceNotFound, a bare 404 and data-plane errors are not): it does not block RUNNING and its reason says it was dropped. Throttling, 403,
  5xx and timeouts stay `unknown` and still block. If every resource is absent the verdict stays
  RESUME_FAILED.

**Verified:** unit, route and CLI tests, with mutation runs. **Not verified:** no live run in any
cloud. Commercial and GCC-High run the same code; IL5 and GCC are supported-in-code and have never
been exercised.

## An app that cannot start no longer holds the estate in PAUSING (#5348, #5691)

Container Apps in **single revision mode** keep the old revision active until its replacement is
ready. The pause scales an app to zero with a new revision from the same image; if that image cannot
start (revision `ActivationFailed` / `Failed`), the replacement never becomes ready, the old revision
keeps its replicas, and the app read "minReplicas 0 but replicas live" for ever. Measured 2026-12-15:
four apps held GCC-High in PAUSING (estate-power run 49450464683), and five apps in Commercial billed
about $505/month while `hourly-compute.mjs` called `loom-airflow` paused because it read only
`minReplicas` (it had 2 replicas, 4 vCPU). Deactivating the revision does not hold: Azure reactivates
it on the return to Single mode. The native verb does (measured on a throwaway app, api-version
2024-03-01): `POST .../containerApps/<name>/stop` returned 202, then `runningStatus` `Stopped` and 0
replicas in about 20 s; `POST .../start` restored the previous state.

- **Scale-to-zero stays the first verb for every app.** The native `stop` is sent only by the state
  poll of a PAUSING estate (not by the pause button, which sees an app before its PATCH, when "still
  draining" and "will never drain" look the same; an estate already stuck cannot be re-paused, so
  only a poll-side step can unstick it), and only when ALL of these hold on fresh reads: the app was
  running before the pause; it is at minReplicas 0; it has live replicas and does not read `Stopped`;
  it has at least one active revision, **every** active revision is `Failed` or `ActivationFailed`
  (a revision whose `runningState` is `Running` is never failed, whatever its `provisioningState`),
  the oldest of them has been failing for at least 10 minutes, and Loom has not already sent a stop
  in the last 10 minutes. A healthy, running, provisioning or
  mixed set of revisions is a slow drain and is never stopped. The send also requires
  `LOOM_ESTATE_PAUSE_ENABLED`; the actuator re-reads the revisions and re-runs the console/never-pause
  guard against fresh tags immediately before the POST. The console and the never-pause apps are
  never in the pause snapshot, so the step never walks them, and the actuator refuses them again.
- **Recorded before the verb, by conditional writes.** This read can therefore send one verb (and
  writes an `estate-pause.native-stop.*` audit event). `nativeStoppedAt` is written to the pause snapshot
  with an etag condition (`pause-snapshot-cas.ts`) against the FRESH stored document, only while it is still
  the same PAUSING snapshot, and changes only that entry; a lost race (a resume, another reader) means
  nothing is sent and the next poll retries. A confirm read runs immediately before the verb. The record is
  taken back off only when the verb was definitely not sent (a guard hold, or a 4xx other than 408 from ARM).
  A lost response, a timeout or a 5xx is ambiguous: ARM may have accepted the stop, so the record is KEPT
  and a resume starts the app if it did stop (it only starts an app that reads Stopped). The resume's own
  write merges any stamp recorded since it loaded the snapshot, also under an etag, and the PAUSING to PAUSED
  promotion writes the fresh document, never the poll's older copy. If the promotion cannot be stored, or the
  resume's merged write cannot be stored after its retries, nothing is written (there is no unconditional
  fallback): the read keeps reporting PAUSING and the next read retries, and the resume answers 503 saying the
  requests WERE sent and to retry (the stored state is still PAUSING or PAUSED, from which a resume is legal and
  idempotent: it starts only an app that reads Stopped). A retry that stamps over an earlier stamp restores that
  earlier value if the new stop was not sent. The record is carried through a failed
  resume and a second pause like the rest of the entry.
- **Stopped is a power state.** An app reads paused when `runningStatus` is `Stopped` with 0 replicas,
  whatever its minReplicas says (an operator-stopped app keeps min 1). `Stopped` with replicas still
  live is not paused; an unreadable status changes nothing. The preview lists an already-stopped app as
  "already stopped (left stopped)": it is recorded as stopped before the pause and left alone by pause,
  resume, a failed-resume-then-pause cycle and the state read. An app recorded Online that reads
  `Stopped` with no Loom stamp (someone stopped it after the snapshot) is re-recorded as stopped, so the
  resume leaves it stopped instead of failing to "restore" it. That re-record happens only when the FRESH stored
  entry has no stamp (positive evidence that Loom never sent a stop), and it keeps the app's recorded min/max:
  if Loom had already scaled it to 0, resume restores that range **without starting it**.
- **Resume.** An app Loom stopped is **started first**, then its recorded min/max range restored, then
  read back. If the start is accepted but the app still reads `Stopped` after 8 reads, the resume fails
  for that app and says so. An app that reads `Stopped` with no Loom stamp is never started; the resume
  fails for it with `aca-stopped-not-by-loom` (it can only happen if it was stopped after the pause had
  already settled).
- **Visible.** The state read names a failing app, its failed revisions and how long they have been
  failing in the progress detail of the Estate power panel ("FAILING: every active revision of
  loom-mcp (...) is Failed/ActivationFailed for 156d 3h"), and lists each stop under `nativeStops`. An
  app that is stopped reads "runningStatus Stopped", never "failing". Apps outside the pause snapshot
  (the never-pause list, apps without the estate tag) are not covered by this surface.
- **`loom-airflow` (the workflows).** `hourly-compute.mjs` now verifies live replicas as well as
  minReplicas, using the same stuck test, and falls back to the native stop. It writes a
  `loom-estate-stopped-at` tag on the app first (Azure tags API, no revision is created), then stops;
  on resume it starts only an app that carries the tag, restores the range and removes the tag. An
  app that reads `Stopped` with no tag stays stopped (its recorded range is restored, it is not started)
  and the run prints a `::warning::` naming the app and the `az containerapp start` command: no tag means
  an operator stopped it OR an infra deploy rewrote the tags after this lane stopped it, and the lane
  cannot tell which. `Stopped` is a valid paused state there. The same Running-revision and 10-minute
  rules apply.
- **Permissions.** The console identity holds Contributor on the admin-plane resource group
  (`modules/admin-plane/console-operator-role.bicep`, deployed by `admin-plane/main.bicep` for every boundary
  unless `skipRoleGrants` is set), which includes `Microsoft.App/containerApps/stop/action` and
  `start/action`; no role change is needed. The deploy service principal that runs the workflows
  already writes to these apps and tags.

**Not covered:** an app already at minReplicas 0 before the pause is not in the pause set, so the
estate does not look at it; an operator-stopped app that is stopped *after* the estate settled PAUSED
fails its resume with a clear message instead of being auto-reclassified; the MCP wake guard
(`estate-wake-guard.ts`) answers from the estate state, not from the app's `runningStatus`, so a call to
an app that is `Stopped` while the estate is RUNNING still times out rather than answering "stopped"
(follow-up).

**Verified:** unit and handler tests against a fake ARM that models the measured behaviour, with
mutation runs (recorded in the PR). **Not verified:** no live pause, stop or resume in any cloud for
this change; Commercial and GCC-High run the same code, IL5 and GCC are supported-in-code and have
never been exercised.
