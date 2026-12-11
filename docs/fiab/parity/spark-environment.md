# spark-environment — parity with Azure Synapse Spark pool "Packages + configuration" / Fabric Environment

Source UI:
- Azure Synapse Studio → Manage → Apache Spark pools → Packages (requirements + workspace packages + spark config) and the Scale dialog
- Fabric → Data Engineering → Environment (Runtime, Compute, Public/Custom libraries, Spark properties, Publish)
- Learn: https://learn.microsoft.com/azure/synapse-analytics/spark/apache-spark-azure-portal-add-libraries
- Learn (session-scoped packages): https://learn.microsoft.com/azure/synapse-analytics/spark/apache-spark-manage-session-packages

Backend is **100% Azure-native** — Synapse `Microsoft.Synapse/workspaces/bigDataPools` (ARM, api-version 2021-06-01) + ADLS Gen2 + Livy. No Microsoft Fabric capacity or workspace is required (`no-fabric-dependency.md`).

## Publish targets (#5614)

Publishing an environment used to bake it into whichever Synapse Spark pool was picked — normally the **shared** pool every workspace runs on — and in doing so it deleted that pool's `libraryRequirements` / `sparkConfigProperties` when the environment had none, replaced its `customLibraries` wholesale, and overwrote its compute. Meanwhile the `environmentId` that Attach stamped on notebooks and Spark job definitions was read by nothing. Both are fixed; publish now has two targets.

| | **Session (default)** | **Dedicated pool (opt-in)** |
|---|---|---|
| What publish writes | The validated spec, as the server-owned receipt `state.provisioning.sparkEnvironment` on the environment item (no request body can forge or drop `state.provisioning`) | The same receipt, plus a Synapse Spark pool of its own |
| Pool writes | **None to any shared pool's libraries, conf or compute.** The single permitted write: when the environment carries packages and the pool has `sessionLevelPackagesEnabled=false`, it is flipped to `true` once, additively (the pool document is sent back unchanged apart from that flag). The write is reported in the publish response and recorded in the receipt | `envp<first 11 alphanumerics of the item id>` (Synapse pool names: letters/digits, start with a letter, ≤ 15 chars), tagged `loom-spark-environment=<item id>`. Libraries, Spark conf and — with *Apply compute* (default on) — compute go to **that pool only**. A pool of that name not tagged for this item is refused (409), never overwritten |
| How attached items use it | Notebook run (`POST /api/items/notebook/[id]/run`) and SJD submit (`POST /api/items/spark-job-definition/[id]/submit`) read `state.environmentId` from the item's **stored** state, load the environment **in the same workspace** (a cross-workspace environment is refused, fail closed), and merge its Spark properties + custom JARs (`spark.jars`, abfss URLs) into the Livy session / batch conf | Same, and Attach also defaults a notebook's pool to the dedicated pool |
| Precedence | LA diagnostic defaults < environment < the caller's own `sessionConfig` / `%%configure` conf | same |
| Python packages | **Not applicable as session conf on Synapse.** `.whl` libraries and pip/conda requirements are listed in the run response's `environment.notApplied` (never silently dropped); install them per session with `%pip`, or use a dedicated pool | Installed on the pool |
| Cost | No extra pool. The first run of an environment-bearing notebook cold-starts (its sessions warm in their own warm-pool group, keyed by environment id) | A separate pool billing its own vCore-hours, plus a cold start after each auto-pause |

The notebook/SJD response carries an `environment` block: `{ id, applied, confKeys, notApplied?, reason? }`. A missing, unpublished, recycled or cross-workspace environment applies nothing and says why.

## Azure/Fabric feature inventory → Loom coverage

| Capability (source UI) | Loom coverage | Backend per control |
|---|---|---|
| Pick Spark runtime version (3.5 GA / 3.4) | ✅ Runtime tab dropdown + deprecation warning on 3.4 | dedicated pool: `properties.sparkVersion` |
| Node family (MemoryOptimized / GPU) | ✅ Runtime tab dropdown | dedicated pool: `properties.nodeSizeFamily` |
| Node size (Small…XXLarge) | ✅ Compute tab dropdown (Dedicated target) | dedicated pool: `properties.nodeSize` |
| Autoscale (min/max) vs fixed node count | ✅ Compute tab (Dedicated target) | dedicated pool: `properties.autoScale` / `properties.nodeCount` |
| Auto-pause (idle minutes ≥ 5) | ✅ Compute tab (Dedicated target) | dedicated pool: `properties.autoPause` |
| Session-level packages | ✅ Automatic: on for a dedicated pool; enabled once, additively, on the session pool when the environment has packages | `properties.sessionLevelPackagesEnabled` |
| Public libraries — pip (requirements.txt) | ✅ Public libraries tab, pip format | dedicated: `properties.libraryRequirements`; session: recorded + disclosed as `%pip` |
| Public libraries — conda (environment.yml) | ✅ Public libraries tab, conda format | dedicated: `properties.libraryRequirements`; session: recorded + disclosed |
| Custom libraries — upload .whl / .jar | ✅ Custom libraries tab upload → ADLS `landing/spark-env-libs/<id>/` | `POST /api/spark-environment/[id]/libraries` → ADLS `uploadFile`; `.jar` → session `spark.jars`; dedicated → `properties.customLibraries[]` |
| Custom libraries — list / delete | ✅ Table + delete | `DELETE …/libraries?name=` → ADLS `deletePath` |
| Spark properties (spark-defaults.conf) | ✅ Spark properties tab KeyValueGrid | session: Livy `conf`; dedicated: `properties.sparkConfigProperties` |
| Publish | ✅ Footer target choice (Session default / Dedicated pool) + Publish | `POST /api/spark-environment/[id]/publish` `{ target, applyCompute? }` |
| Validate libraries importable | ✅ Validate import — live Livy session installs + imports, returns JSON receipt | `POST/GET /api/spark-environment/[id]/validate` → Livy session on the dedicated pool, else the default pool |
| Attach to notebooks | ✅ Attach table — stamps `environmentId` (+ `preferredPool` for a dedicated pool); **applied at run** | `POST /api/spark-environment/[id]/attach` (Cosmos) → `lib/spark/spark-environment-session.ts` |
| Attach to Spark job definitions | ✅ Attach table — stamps `environmentId`; **applied at submit** | same |
| Save spec | ✅ Ribbon Save + Ctrl+S | `PUT /api/items/spark-environment/[id]` (Cosmos) |

Zero ❌. The only non-functional states are honest infra gates (Fluent `MessageBar intent="warning"`):
- Custom-library upload when ADLS `landing` / UAMI role missing → names `LOOM_LANDING_URL` + the storage bicep module.
- Publish when no Spark pool resolves (`LOOM_SYNAPSE_WORKSPACE` / empty workspace) → the pool resolver's error.
- Managed-VNet / IL5 PyPI-blocked note on the Public libraries tab → directs to `.whl` upload or Managed Private Endpoints.

Open gap, tracked on #5614: a dedicated `envp…` pool is not torn down when its environment item is deleted (teardown is owned by `lib/azure/resource-teardown.ts`).

## Per-cloud status

Code paths are boundary-neutral (ARM + Livy hosts and the ADLS DFS suffix come from `cloud-endpoints`; the dedicated pool takes the default pool's region). Verified by unit tests only; **not yet exercised live** in Commercial or GCC-High.

## Verify (operator)

1. Create a Spark environment, add `spark.sql.shuffle.partitions=64` (Spark properties) and upload a `.jar`.
2. Leave **Session (default)**, click **Publish** → "Published at session level"; the shared pool's Packages blade is unchanged.
3. Attach the env to a notebook, run a cell → the run response's `environment.applied` is `true`, and `spark.conf.get("spark.sql.shuffle.partitions")` returns `64`.
4. Switch to **Dedicated pool**, Publish → an `envp…` pool appears in Synapse with the environment's packages.

## Bicep sync

`platform/fiab/bicep/modules/landing-zone/synapse.bicep` — `loompool` sets
`sessionLevelPackagesEnabled: true`, so on a bicep-deployed estate the session
publish's one-time flag write is a no-op. No new resources, env vars, or role
grants (Console UAMI already has Synapse Administrator + RG Contributor, which
covers creating the dedicated pool).
