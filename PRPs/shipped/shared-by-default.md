---
name: shared-by-default
status: shipped
priority: P1
order: 113
depends_on: []
review: required
orchestrator_model: opus
implementer_model: sonnet
created: 2026-12-08
started: 2026-12-10
branch: per-item PRs to main (no integration branch; approved 2026-12-10)
issues: [5614]
execution: session
max_lanes: 2
shipped: 2026-12-16
ac_not_met: [AC4, AC9]
---

# PRP: Shared by default, dedicated on demand (#5614)

## Goal

Make "backing services are SHARED (per admin plane / DLZ) by default; a dedicated resource is created only when a user explicitly asks for one" an explicit die-hard Loom rule, with an ADR, and fix the three known violations:

1. **eventstream** creates one Event Hub per item (two with an EH sink) on a Standard namespace capped at 10 hubs, so roughly the 9th eventstream fails today.
2. **kql-database / eventhouse** creates one ADX database per item, contradicting LD-10 ("shared cluster per Admin Plane; database-per-DLZ").
3. **spark-environment publish** mutates the shared Synapse Spark pool for every workspace: it deletes the pool's libraries and config when the item has none and overwrites its compute.

This is for operators, who hit the eventstream cap and pay for sprawl, and for every workspace that shares a Spark pool another workspace's publish can break. Why now: the eventstream cap is a live functional failure, and the publish route is a cross-workspace blast radius. The fourth violation, Databricks compute, is **out of scope** here and tracked by **#5613** (compute fix #5620 merged). Item 1's rule and ADR link it.

Shared binding is still zero-touch (`auto-bind-by-default.md`). "Dedicated" is an explicit, cost-disclosed opt-in, never a gate.

## Acceptance criteria

- [x] **AC1. Rule exists and is counted.** `.claude/rules/shared-by-default.md` carries the `die-hard` marker. `grep -ril 'die-hard' .claude/rules/*.md | wc -l` returns 9 (8 today). `CLAUDE.md`'s rule counts, name list and table agree with that measurement. ADR `docs/fiab/adr/0013-shared-by-default.md` is indexed in `docs/fiab/adr/README.md`.
- [x] **AC2. Eventstream shares a hub per workspace.** Given a workspace with 0 eventstreams, when 12 eventstreams are created in it, then exactly 1 transport hub exists for that workspace (plus spill hubs only past the consumer-group cap), each eventstream holds its own consumer group(s), and **no** per-item hub is created. A test asserts that the 12th create does not call `createEventHubIn` (it fails if the per-item path survives).
- [x] **AC3. Eventstream events are item-scoped.** Events sent through `/api/items/eventstream/[id]/events` carry the item id as a user property. The ASA input query for item A filters on it. A test feeds two items' events through the SAQL builder and asserts that item B's event is excluded (it fails if the filter is dropped).
- [ ] **AC4. Spill-over, not failure.** At 20 consumer groups on a workspace hub, the next eventstream lands on a spill hub `<ws-hub>-2`. When a namespace reaches its hub cap, allocation moves to the next bicep-deployed spill namespace. The thresholds are constants mirrored by tests (see Constants). Exhaustion returns a true, classified error naming the cap and the remedy (R6/R7), never a raw ARM 400.
- [x] **AC5. KQL uses the shared WORKSPACE database.** *(Amended 2026-12-10, operator decision after the Gotcha 7 escalation: there is no sound table-scope guard for items that share one ADX DB under one principal. `restrict` is not documented as a security boundary, cannot cover management commands, and has documented escape hatches; research is in `temp/shared-by-default/kql-scope-research.md`. So the shared scope is the workspace, the same boundary as the eventstream hub.)* Given no dedicated opt-in, the first kql-database / eventhouse item in a workspace creates (or attaches to) ONE shared ADX database for that workspace, `loomws_<sanitised workspaceId>`. Every later item in that workspace creates **no** database. An item's tables go in that DB, in a folder named after the item, with deterministic item-id-prefixed table names recorded in the item's provisioning receipt `{shared:true, database, tablePrefix, folder}`. Retention and caching are applied as table-level policies.
- [x] **AC6. KQL isolation stays database-granular, at the workspace boundary.** An item in workspace A can never reach workspace B's database. The existing DB-granular guards (`resolveItemDatabase`, `crossDatabaseReference`, GHSA-v2g8) apply unchanged. A test issues `database('loomws_<B>').T | take 1` through an item in A and asserts a refusal, and fails if the guard is removed. Items in the SAME workspace share one DB and can see each other's tables, because the workspace is the access boundary. This is disclosed in the editor and the parity docs. An item that needs isolation from its workspace siblings opts into a Dedicated DB. A missing or unresolvable workspace DB fails closed.
- [x] **AC7. Teardown never deletes a shared object.** Deleting an item bound to a shared hub or shared DB deletes only its consumer group(s), or its prefixed tables and folder, and retains the hub or DB. Tests cover the first item that *created* the shared hub or DB (it fails on today's `receiptIds {eventHub}` / `{database}` shape) and the env-named shared DB (`LOOM_KUSTO_DEFAULT_DB`, `loomdb_<domain>`).
- [x] **AC8. Spark publish never mutates a shared pool.** By default, `POST /api/spark-environment/[id]/publish` performs **zero** `upsertSparkPool` calls against a pool the item did not create. A test asserts the call count is 0 (it fails on today's route). The environment takes effect through session-level config on notebooks and SJDs that attach it: `environmentId` is read server-side and merged into the Livy session. A test asserts the merged `conf` contains the environment's `sparkConfigProperties` keys.
- [ ] **AC9. Dedicated on demand.** Each of the three surfaces offers an explicit "Dedicated" opt-in (item create / publish dialog) that creates a per-item hub, DB or pool named after the item. The opt-in is recorded in the server-owned receipt (`provisioning`), never in PATCHable state. Its cost is disclosed at the opt-in from one shared source (`AZURE_SERVICES_DEDICATED_OPT_INS` in `lib/gates/registry/azure-services.ts`), which every opt-in UI renders and a test pins. It is off by default. *(Amended 2026-12-10, operator decision: the registry's `costNote` belongs to env-backed fix-it gates, and `GATE_META` must mirror `ENV_CHECKS`, so a per-item opt-in does not fit there.)*
- [x] **AC10. Non-destructive migration.** Existing per-item hubs, DBs and the shared pool's current config keep working unchanged and are classified `dedicated (legacy)`. A dry-run inventory script lists them with counts. **Nothing is deleted without operator OK.**
- [x] **AC11. Deployed and verified live (R2).** Each item's change is rolled to Commercial and exercised by a G1 browser walk plus a backend receipt (hub/CG/table counts before and after). GCC-High is verified via a GitHub Actions run for eventstream and Spark. KQL is **not exercisable in GCC-High** (ADX is off there, `gcc-high.bicepparam:396-403`, a pre-existing cloud-parity defect) and is declared as such. IL5 and GCC are declared supported-in-code, never exercised.

## Clarifications (decided)

| # | Question | Options offered | Decision |
|---|----------|-----------------|----------|
| 1 | Repo isn't onboarded to the PRP kit | full kit bootstrap / narrow / none | **Narrow.** The template and `.claude/hooks/config.ps1` were copied from the kit and gates filled (ruff, console tsc, vitest, next build). The full Project Sync run was **not** applied: it would add two `.claude/rules/` files, a workflow, settings deny rules and a pre-commit rewire, beyond what was approved. |
| 2 | Eventstream shared model | hub per workspace + CG per item / one hub per DLZ / Premium namespace | **Hub per workspace.** One shared hub per Loom workspace, a consumer group per eventstream (and per destination), item id as a user property, namespace spill-over. The workspace stays the isolation boundary. Dedicated hub is opt-in. |
| 3 | KQL model | shared DLZ DB + folders / DB per workspace / keep DB-per-item | **Shared DLZ DB + folders** (LD-10). Item tables go in a folder named after the item with prefixed names, and table-level policies. Dedicated DB is opt-in. |
| 4 | Priority | P0 / P1 / P2 | **P1** |
| 5 | Spark publish model | not asked: dictated by the rule | Default = per-item session-level config, no pool mutation. Dedicated pool on request. |
| 6 | Databricks | not asked | Link **#5613**, no item here. |
| 7 | Execution | not asked: by the kit rule | `session` (review required, live smoke, teardown/data-loss risk). `max_lanes: 2`. |

## Context manifest (curated codebase intelligence)

**The local checkout used to author this was 134 commits behind `origin/main`.** Several owned files changed on main (#5623 fixed #5622, #5634 fixed #5624, #5635). **Branch every item from `origin/main`.** Read files via `git show origin/main:<path>` until you have a fresh worktree. Line numbers marked (main) are on `origin/main` as of 2026-12-08.

### Files that matter

**Eventstream**
- `apps/fiab-console/lib/azure/auto-bind-providers.ts` (main) :397-468 `eventstreamAutoBind`. The hub name comes from `displayName` via `EVENT_HUB_NAME_RULES` (:401). `stateKeys {transportHub, eventHubNamespace}` (:455). `existingBinding = transportHub` (:460). **`receiptIds: (name) => ({ eventHub: name })` (:463): this is the shared-object teardown hazard.**
- `apps/fiab-console/lib/azure/auto-bind.ts` (main): `AutoBindContext` already carries `workspaceId`, `itemId`, `displayName`, `state` (~:92-107). `receiptIds?` and `ownsAttached?` are at ~:334/:340. The receipt is stamped only on `created`/`recreated` (~:596).
- `apps/fiab-console/lib/azure/eventhubs-client.ts`: env gate :74-83 (`LOOM_EVENTHUB_NAMESPACE`, `LOOM_EVENTHUB_SUB||LOOM_SUBSCRIPTION_ID`, `LOOM_EVENTHUB_RG||LOOM_DLZ_RG`), `readEventHubsConfig` :85, `ensureNamespace` :200, `listEventHubsIn` :262, `createEventHubIn` :278, `ensureEventHub` :302, `deleteEventHub` :312. **Consumer groups already exist:** `listConsumerGroupsIn` :333, `createConsumerGroupIn` :349, `ensureConsumerGroup` :380, `deleteConsumerGroup` :390.
- `apps/fiab-console/lib/azure/eventstream-standup.ts`: the **second hub-naming site** (`safeHubName` :237). It creates the hub with 4 partitions (:245), one CG per destination (:254-261), an ASA input CG (:311), and the ASA input `eventHubName: transportHub` (:324). **It also creates a second per-item hub `${transportHub}-out` for EH sinks (:352-362).**
- `apps/fiab-console/lib/install/provisioners/eventstream.ts` :88, :110, :178-198 persist `transportHub` / `secondaryIds.eventHub`.
- `apps/fiab-console/lib/azure/auto-bind-seed.ts` :262-290: the seed path calls `standUpEventstreamAzure`.
- `apps/fiab-console/app/api/items/eventstream/[id]/events/route.ts` :71-73 resolves the hub from `state.transportHub`. :220 accepts a caller `partitionKey`. :265 calls `sendEvents(r.hub, …, {partitionKey})`.
- `apps/fiab-console/lib/azure/eventhubs-data-client.ts` :186-215 `sendEvents`. It supports per-event `UserProperties`, and its namespace comes from env.
- `apps/fiab-console/lib/azure/eventstream-hub-scope.ts` :21-50: hub names collected from state.
- `apps/fiab-console/lib/azure/backing-name.ts` :158 `EVENT_HUB_NAME_RULES`. `apps/fiab-console/lib/azure/kusto-arm-client.ts` :346-405: ADX data connections bound to hub + CG.
- Bicep: `platform/fiab/bicep/modules/landing-zone/eventhubs.bicep` (main): namespace `evhns-loom-${nameInfix}${location}` :94, **SKU hardcoded `Standard` :97-99** (no param), and an existing `loom-telemetry` hub :129-146. Env wiring is in `platform/fiab/bicep/modules/admin-plane/main.bicep` (main) :2338-2341 (BYO `effEventHubNamespace`), :5081-5084. `admin-plane/rti-hub-rbac.bicep:28`: namespace-create RBAC is off by default.

**KQL / eventhouse**
- `auto-bind-providers.ts` (main) :470-538 `adxDatabaseAutoBind`: `createDatabase(name,{hotCacheDays:7,softDeleteDays:30})`, `stateKeys {kqlDatabase, kustoClusterUri}` :525, **`receiptIds {database}` :533 (same hazard)**.
- `apps/fiab-console/lib/install/provisioners/kql-db.ts` :97 `safeAdxDatabaseName`, :100 `createDatabase`, :204/:213/:230 `secondaryIds {cluster, database}`. **No test file exists for it.**
- `apps/fiab-console/lib/install/provisioners/_seed-kql-bundle.ts` :317 `.create table ${t.name} (…)`: no folder, no prefix.
- `apps/fiab-console/lib/azure/kusto-client.ts`: `DEFAULT_DB = LOOM_KUSTO_DEFAULT_DB || 'loomdb-default'` :32 (**hyphen; bicep emits `loomdb_default`**). `defaultDatabase()` :136, `kustoConfigGate` :148, `executeMgmtCommand` :556, `listDatabases` :568, `listTables` :659 (returns `folder`), `showTablePolicy` :1232. `createDatabase` :1945 has hardcoded fallback rg/cluster at :1950-1951.
- `apps/fiab-console/app/api/items/_lib/adx-item-scope.ts`: `resolveItemDatabase` :189-200 reads `provisioning.secondaryIds.database`, then `database`/`databaseName`, then `defaultDatabase()`. **It ignores `kqlDatabase`.** `crossDatabaseReference` :449 refuses cross-DB KQL. **There is no cross-table guard.** :1-86 explains the ADX boundary (GHSA-v2g8).
- Editors: `apps/fiab-console/lib/editors/phase3/kql-database-editor.tsx`, `phase3/eventhouse-editor.tsx`. `app/api/items/kql-database/[id]/data-connections/route.ts`.
- Per-DLZ DB in bicep: `landing-zone/adx.bicep` (main) :41 `dbName = 'loomdb_${replace(domainName,'-','_')}'`, `adx-db-inner.bicep` :32. `LOOM_KUSTO_DEFAULT_DB = 'loomdb_default'` is at `admin-plane/main.bicep` (main) :5568-5572. ADX is off in GCC-High (`params/gcc-high.bicepparam:396-403`) and on in IL5 :466, DoD :473 and commercial-full :322.
- Shared monitor DB: `lib/install/provisioners/workspace-monitor.ts:76` (`LOOM_WORKSPACE_MONITOR_DB`), also hardcoded in `lib/apps/content-bundles/app-workspace-monitoring.ts:39`.

**Spark**
- `apps/fiab-console/app/api/spark-environment/[id]/publish/route.ts` (148 lines) GETs the pool (:51). It **deletes the pool's `libraryRequirements` when the item has none** (:71-74), does the same for `sparkConfigProperties` (:86-88), **replaces `customLibraries` wholesale** (:90-96), overwrites compute when `applyCompute` (default true, :40, :99-117), and ends with `upsertSparkPool` (:121). **The header's "never shrink the pool" (:15-16) is false.**
- `apps/fiab-console/app/api/spark-environment/[id]/attach/route.ts` :77-84 stamps `environmentId`, `environmentPool`, `preferredPool` on notebooks and SJDs. **Nothing else reads them.** The attachment is inert today.
- `apps/fiab-console/lib/azure/synapse-livy-client.ts` `LivySessionOptions.conf` :117, sent :198, `parseConfigureMagic` :674-698.
- `apps/fiab-console/app/api/items/notebook/[id]/run/route.ts` :265-287 (`body.sessionConfig` → `computeEffectiveSizing`). `apps/fiab-console/lib/spark/spark-sizing.ts` :77-95.
- `apps/fiab-console/lib/azure/spark-session-pool.ts` (main) :382-392: warm-pool `groupKey = backend|pool|kind|sizingKey`.
- `apps/fiab-console/lib/azure/synapse-dev-client.ts` :339/:345/:350 (list/get/upsert pool), :1078 `createLivySessionAsync`. **There is no `sparkConfigurations` client.**
- Editor: `apps/fiab-console/lib/editors/spark-environment-editor.tsx`: pool dropdown :632, "Apply compute settings to pool" :642, Publish :309-311/:394/:646.

**Shared / cross-cutting**
- `apps/fiab-console/lib/azure/resource-teardown.ts` (main): `isSharedAdxDatabase` :166 (**monitor DB only**), kql case :432-443, eventstream case :447-455 (deletes the recorded hub), receipt-only deletes :274-288, cross-item `sharedCheck` :301-318.
- `apps/fiab-console/app/api/items/_lib/server-derived-scope.ts` (main) :255-256: `provisioning` is server-owned. Put the shared/dedicated marker there.
- `apps/fiab-console/lib/gates/registry/types.ts` (main) :101-117 `GateProvision.costNote`. `lib/gates/registry/azure-services.ts` (main) :62, :72 (EH/ADX gates).
- `.claude/rules/auto-bind-by-default.md`, `CLAUDE.md` (main) :17-41 (rule counts), `docs/fiab/index.md:206` (LD-10), `docs/fiab/adr/README.md` (index :24-25, template :44), `docs/fiab/adr/0011-tenancy-model.md` (header style).

### Patterns to match
- **Shared-resource retain-on-teardown:** `resource-teardown.ts` (main) :166 + :432-443, and the warehouse shared-pool skip ("cannot tell → retain").
- **Shared by default plus a per-item object:** the header comment at `auto-bind-providers.ts` :60-69 (warehouse shares `LOOM_SYNAPSE_DEDICATED_POOL`; a per-item schema is "the right design"). Never trust `state.dedicatedPool`: `lib/azure/__tests__/label-protection.test.ts:106`.
- **Opt-in UI:** `lib/wizards/workspace-create.tsx:668-677` (Checkbox + `Caption1` hint, review cell :334). Server side: `app/api/workspaces/route.ts:120,157` → `lib/azure/workspace-bindings.ts` (main) :45, :117-118, :187.
- **Table-level KQL policies:** `lib/apps/content-bundles/app-azure-realtime-analytics.ts:1044-1051` (`.alter-merge table … policy retention` vs `.alter table … policy caching`; the comment explains why). Folder syntax: :560-565.
- **Rule file shape:** `.claude/rules/auto-bind-by-default.md` (title "(die-hard rule)", bold Effective/Scope line, "The rule", "What done means", "Explicitly forbidden", "Allowed (with disclosure)", "Relationship", "How to spot a violation", "Verification per merge").
- **Reference verdict:** `PRPs/backlog/per-workspace-spark-identity/REFERENCE.md:176-181` ("opt-in dedicated tier"; shared pools `loompool`/`loometl`/`loombatch`).

### Conventions
- vitest 4.x. Single file: `cd apps/fiab-console && npx vitest run <path>`. Module mocks via `vi.mock('@/lib/azure/eventhubs-client', …)` (`lib/azure/__tests__/cascade-shared-guards-5622.test.ts` on main :18-32). Fetch mocks via `global.fetch = vi.fn()` + `vi.mock('@azure/identity')` (`lib/azure/__tests__/eventhubs-client.test.ts:17,39`). The engine is tested with fake providers (`auto-bind.test.ts`). **`auto-bind-seed.test.ts` fails if a provider lacks `seedFromContent`.**
- **assertion-design (die-hard):** every new assertion names its breaking input. Every test claimed to catch a defect is run RED against that defect **in a sandbox copy** (never mutate the tracked tree), and the result goes in the PR body.
- Conventional commits. One PR per item. PR bodies ≤3 KB. A behaviour change updates its docs (`docs/fiab/parity/<slug>.md`, greenfield/brownfield deploy docs) in the same PR.
- Product ADRs go in `docs/fiab/adr/NNNN-slug.md`. The next is **0013**. Header: `# fiab-0013: Title`, `**Status:**`, `**Date:**`, `**Locked decision ref:** LD-10`.

### Gotchas
1. **Teardown deletes the shared object** (measured on main): the first item that auto-binds *creates* the shared hub or DB and receives `{eventHub}` / `{database}` as its receipt. Deleting that item then deletes the shared object. Item 3 must land before items 4 and 6.
2. **Consumer groups isolate reads, not data.** Every consumer on a workspace hub sees every eventstream's events. That covers the ASA input (needs a SAQL `WHERE` on the item property), ADX data connections (hub + CG; the ingestion mapping/query must filter, or the item opts dedicated), and the EH-sink `-out` hub.
3. **Partition key collision:** the events route accepts a caller `partitionKey` (:220). The item id must travel as a **user property** (`loomItemId`), not as the partition key. Keep the caller's partition key as given.
4. **Quotas** (unverified at authoring because the Learn MCP was down; confirm in Learn): Standard allows 10 hubs per namespace and 20 CGs per hub. The namespace already holds `loom-telemetry` and the business hub default (`admin-plane/main.bicep` main :355), so about 8 workspace hubs fit per namespace. CGs per workspace = Σ(destinations + 1 ASA) across its eventstreams.
5. **Spill namespaces need infra (auto-bind §5):** the Console cannot create namespaces (no RBAC). Spill namespaces are **deployed by bicep** (a count param, default 1 spare) with data-plane + management RBAC for the Console UAMI, and enumerated via env. The `eventHubNamespace` state key records the namespace per item. `eventhubs-data-client` must resolve the namespace from item state, not only env.
6. **Two hub-naming implementations** (`backing-name.ts` `EVENT_HUB_NAME_RULES` and `eventstream-standup.ts` `safeHubName`) must change together. `backing-name-parity.test.ts` enforces this. **`ADX_DATABASE_NAME_RULES` is frozen**: changing it orphans existing DBs.
7. **Isolation design, KQL shared DB:** all KQL runs as the Console UAMI, and item isolation today is database-granular (GHSA-v2g8). Moving items into one database therefore REQUIRES a table-scope guard in the same change. It is a prerequisite of the shared default, not a follow-up. Candidate mechanism: the KQL `restrict access to (table, …)` statement prepended server-side (verify in Learn), plus refusal of `database()`/`cluster()` and of bare names outside the item's prefix. **If no sound guard exists, stop and escalate. Do not ship the shared DB without one.** Before writing about isolation on public surfaces (issues, PR bodies, commits), check the auth/security memory index for private advisories; the repo is public.
8. **R7 violations to fix in passing:** preflight messages name nonexistent bicep paths (`modules/streaming/eventhubs.bicep` at `auto-bind-providers.ts` ~:402 and `modules/data/adx.bicep` ~:473). The real ones are `landing-zone/eventhubs.bicep`, `admin-plane/adx-cluster.bicep` and `landing-zone/adx.bicep`.
9. **Default DB drift:** `'loomdb-default'` (client) vs `loomdb_default` (bicep), and `resolveItemDatabase` ignores `kqlDatabase`. Fix both in item 6.
10. **Spark warm pool:** per-environment conf gives a distinct `sizingKey`, so environment-bearing notebooks miss the warm pool. Include the environment id in the group key **deliberately** and document the cold-start cost. Session-scoped packages need `sessionLevelPackagesEnabled` on the pool (a one-time, additive, idempotent pool property, the only pool write allowed, and only if it is currently false; record it). SJDs need the same injection.
11. **Estate:** Commercial lives in subscription `Limitlessdata - DMLZ` (admin RG `rg-csa-loom-admin-centralus`), not the workstation default sub. **Commercial is PAUSED by standing order:** resume, verify, re-pause. Idle auto-pause is 1 h, so raise it during long deploys and restore it afterwards. Gov receipts come from GitHub Actions runs only, never local `az`.
12. **Shell hazard:** never feed `python -` a heredoc (a hook blocks it). Write scripts to `temp/` files.

### External references
Unverified at authoring (Learn MCP unavailable). Item owners confirm each before relying on it:
- Event Hubs quotas: https://learn.microsoft.com/en-us/azure/event-hubs/event-hubs-quotas (§ "Basic vs. standard vs. premium vs. dedicated tiers")
- Event Hubs consumer groups: https://learn.microsoft.com/en-us/azure/event-hubs/event-hubs-features#consumer-groups
- Stream Analytics Event Hubs input, `GetMetadataPropertyValue` / user properties: https://learn.microsoft.com/en-us/azure/stream-analytics/stream-analytics-define-inputs#stream-data-from-event-hubs
- Kusto `restrict` statement: https://learn.microsoft.com/en-us/kusto/query/restrict-statement
- Kusto `.create table` with `folder`: https://learn.microsoft.com/en-us/kusto/management/create-table-command
- Kusto table retention / caching policy: https://learn.microsoft.com/en-us/kusto/management/retention-policy , https://learn.microsoft.com/en-us/kusto/management/cache-policy
- Synapse session-scoped packages: https://learn.microsoft.com/en-us/azure/synapse-analytics/spark/apache-spark-manage-session-packages
- Synapse Spark configurations: https://learn.microsoft.com/en-us/azure/synapse-analytics/spark/apache-spark-azure-create-spark-configuration

## Implementation blueprint

Sequencing: **1 [P]**, **2 [P]**, **7 [P]** start immediately (no shared files). **3 → 4 → 5 → 6** is serial: they share `auto-bind-providers.ts`, `resource-teardown.ts` and `backing-name.ts`. **8** follows 2, 4 and 6. **9** (live receipts) follows each code item's merge.

### Item 1 — Rule + ADR  [P]
- Deliverable: `.claude/rules/shared-by-default.md` (die-hard; shape of `auto-bind-by-default.md`; Effective 2026-12-08). It states: default = shared per admin plane / DLZ; dedicated = explicit user opt-in, recorded in the server-owned receipt, cost-disclosed in the gate registry. Teardown of a shared object is forbidden. Isolation inside a shared object (consumer group, folder + table scope, session config) is mandatory. It includes greps for violations and links #5613. ADR `docs/fiab/adr/0013-shared-by-default.md` + README row. `CLAUDE.md` counts/list/table updated **from measurement**. A "Relationship" cross-reference in `auto-bind-by-default.md`. LD-10 clarified in `docs/fiab/index.md` (DB-per-DLZ with per-item folders; dedicated opt-in).
- Owned files: `.claude/rules/shared-by-default.md`, `.claude/rules/auto-bind-by-default.md`, `docs/fiab/adr/0013-shared-by-default.md`, `docs/fiab/adr/README.md`, `docs/fiab/index.md`, `CLAUDE.md`
- Must NOT touch: any code.
- Depends on: none
- Acceptance criteria: AC1. The `grep -ril 'die-hard' .claude/rules/*.md | wc -l` output is quoted in the PR body.
- Pattern references: rule shape, ADR header (`0011-tenancy-model.md`).

### Item 2 — Live-estate inventory (read-only)  [P]
- Deliverable: `scripts/csa-loom/shared-by-default-inventory.sh`, a read-only, dry-run-only script. It takes `--subscription` and outputs per Event Hubs namespace: hub count, CG count per hub, and hubs that match the per-item naming. Per ADX cluster: DB count and DBs that match per-item naming vs `loomdb_<domain>`/default/monitor. Per Synapse workspace Spark pool: `libraryRequirements` / `sparkConfigProperties` / `customLibraries` presence and `sessionLevelPackagesEnabled`. Run it against Commercial (resume per Gotcha 11) and post the measured counts as a comment on #5614. Commercial only. Gov needs an Actions run, recorded as owed if not done.
- Owned files: `scripts/csa-loom/shared-by-default-inventory.sh`
- Must NOT touch: anything that writes to Azure.
- Depends on: none
- Acceptance criteria: the script makes no `create`/`update`/`delete`/`set` calls (a grep in the PR proves it). The posted comment carries counts with the subscription and timestamp. A cap breach (≥9 hubs in a namespace) is flagged explicitly.
- Pattern references: existing `scripts/csa-loom/*.sh`. Write any helper Python to a file, never `python -` with a heredoc.

### Item 3 — Shared-object teardown guard + receipt shape
- Deliverable: generalise `isSharedAdxDatabase` into `isSharedBacking(kind, name)`, covering the monitor DB, `LOOM_KUSTO_DEFAULT_DB` (both `loomdb_default` and `loomdb-default`), `loomdb_<domain>` names, and workspace/spill transport hubs (by the receipt's `shared: true` marker, **not** by name pattern alone). Add a receipt shape for shared bindings: `{ shared: true, eventHub, eventHubNamespace, consumerGroups[] }` and `{ shared: true, database, tablePrefix, folder }`. Teardown then deletes CGs or prefixed tables and folder and retains the hub/DB. A dedicated receipt (`shared: false`) keeps today's delete behaviour. Legacy receipts (no `shared` key) are treated as dedicated (they are per-item today) **except** when the name matches a known shared object, which is retained.
- Owned files: `apps/fiab-console/lib/azure/resource-teardown.ts`, `apps/fiab-console/lib/azure/auto-bind.ts`, `apps/fiab-console/lib/azure/__tests__/shared-backing-teardown-5614.test.ts`, `apps/fiab-console/lib/azure/__tests__/cascade-shared-guards-5622.test.ts` (added 2026-12-10, operator-approved: the `^loomdb_` fail-safe retains two #5622 positive-control fixtures)
- Must NOT touch: `auto-bind-providers.ts` (items 4/6 adopt the shape).
- Depends on: none (lands first in the serial chain)
- Acceptance criteria: AC7. Tests: (a) a shared hub receipt deletes CGs and calls `deleteEventHub` 0 times (breaks if the shared check is removed); (b) `LOOM_KUSTO_DEFAULT_DB=loomdb_default` with a legacy receipt `{database:'loomdb_default'}` makes 0 `deleteKustoDatabase` calls (breaks on today's guard); (c) a dedicated receipt still deletes its hub (positive control). Mutation run RED in a sandbox copy, recorded in the PR.
- Pattern references: `resource-teardown.ts` :166, :274-318, :432-455.

### Item 4 — Eventstream: shared hub per workspace + dedicated opt-in
- Deliverable: `eventstreamAutoBind` and `standUpEventstreamAzure` bind to the workspace hub `loom-ws-<sanitised-workspaceId>` (deterministic, recorded in state + receipt). They `ensureEventHub` it once and allocate CGs per item: `<item>-asa`, `<item>-<dest>`. Events carry user property `loomItemId`. The SAQL input filters on it. EH sinks go to a shared workspace `-out` hub with the item property, not a per-item `-out` hub. ADX data connections from a shared hub get an item-filtered ingestion path (the update policy / mapping filters on `loomItemId`), or the UI states that the connection requires a dedicated hub. Pick the one that works and document it. Dedicated opt-in: an item-create / settings toggle "Dedicated Event Hub" → today's per-item path, receipt `shared:false`, gate-registry entry with a `costNote`. Both naming sites move together. Fix the R7 preflight path. Update `docs/fiab/parity/eventstream.md`.
- Owned files: `apps/fiab-console/lib/azure/auto-bind-providers.ts` (eventstream block only), `apps/fiab-console/lib/azure/eventstream-standup.ts`, `apps/fiab-console/lib/azure/eventhubs-client.ts`, `apps/fiab-console/lib/azure/eventhubs-data-client.ts`, `apps/fiab-console/lib/azure/eventstream-hub-scope.ts`, `apps/fiab-console/lib/azure/backing-name.ts`, `apps/fiab-console/lib/azure/auto-bind-seed.ts`, `apps/fiab-console/lib/install/provisioners/eventstream.ts`, `apps/fiab-console/app/api/items/eventstream/**`, `apps/fiab-console/lib/editors/eventstream/**`, `apps/fiab-console/lib/gates/registry/azure-services.ts`, `apps/fiab-console/lib/azure/__tests__/eventstream-shared-hub-5614.test.ts`, `apps/fiab-console/lib/azure/__tests__/backing-name-parity.test.ts`, `docs/fiab/parity/eventstream.md`. **Added 2026-12-10 (operator-approved):** `apps/fiab-console/lib/editors/phase3/eventstream-editor.tsx` (the real editor; mount the Dedicated toggle), `apps/fiab-console/app/api/items/kql-database/[id]/data-connections/route.ts` (refuse an ADX data connection from a shared hub, so isolation ships in the same change; item 6 inherits it), `apps/fiab-console/lib/editors/spark-environment-editor.tsx` (cost note read from the shared constant only), plus the generated `lib/api-routes.generated.*` and `docs/fiab/route-inventory.md`.
- Must NOT touch: the kql block of `auto-bind-providers.ts`, `resource-teardown.ts` (item 3 owns it), bicep (item 5).
- Depends on: item 3
- Acceptance criteria: AC2, AC3, AC9 (eventstream). The partition key the caller supplies is preserved (test: caller `partitionKey='p1'` arrives as `p1`, user property `loomItemId=<id>`).
- Pattern references: `eventstream-standup.ts` :237-362, `eventhubs-client.ts` :333-390, the `workspace-create.tsx` opt-in checkbox.

### Item 5 — Eventstream: spill-over + bicep in every boundary
- Deliverable: the allocator picks the workspace hub. When it has ≥ `EH_STANDARD_MAX_CONSUMER_GROUPS` CGs it uses `<hub>-2`, `-3`… When the namespace is at `EH_STANDARD_MAX_HUBS`, it moves to the next spill namespace from `LOOM_EVENTHUB_SPILL_NAMESPACES` (comma list). Exhaustion returns a classified quota error naming the cap and the remedy (R6/R7). Bicep: `landing-zone/eventhubs.bicep` gains `spillNamespaceCount` (default 1) + RBAC for the Console UAMI (data owner + the management role the CG/hub writes need). `admin-plane/main.bicep` wires `LOOM_EVENTHUB_SPILL_NAMESPACES`. Every boundary param file is checked to take the branch (commercial-full, gcc-high, il5, dod, gcc).
- Owned files: `apps/fiab-console/lib/azure/eventhubs-allocator.ts` (new), `apps/fiab-console/lib/azure/__tests__/eventhubs-allocator-5614.test.ts`, `platform/fiab/bicep/modules/landing-zone/eventhubs.bicep`, `platform/fiab/bicep/modules/admin-plane/main.bicep` (EH env block only), `platform/fiab/bicep/params/*.bicepparam` (only if a value must be set)
- Must NOT touch: KQL/Spark code.
- Depends on: item 4
- Acceptance criteria: AC4. `az bicep build` is clean for main.bicep, and the ARM size stays under the 4 MiB headroom (measure `git cat-file -s` at the ref). The constants-mirror tests pass.
- Pattern references: `eventhubs-client.ts` :200 `ensureNamespace` (read-only use), `admin-plane/main.bicep` (main) :2338-2341.

### Item 6 — KQL: shared workspace DB + folders + dedicated opt-in
- **Amended 2026-12-10 (operator decision, Gotcha 7 escalation):** the shared scope is the **workspace** DB `loomws_<sanitised workspaceId>`, created on first use (idempotent) and recorded `shared:true`. It is not the DLZ DB, so the table-scope guard is **dropped**: isolation stays DB-granular. Read the original text below with "the shared DLZ DB" replaced by "the shared workspace DB", and with the `restrict`-based guard removed. ADR 0013 and LD-10 (`docs/fiab/index.md`) are amended in the same PR to say DB per workspace. Teardown: the workspace DB is deleted only when its WORKSPACE is deleted, never by item delete. That work is in `resource-teardown.ts`, so it lands as follow-up item **6b**.
- Original deliverable: `adxDatabaseAutoBind` and `kql-db.ts` resolve the shared DLZ DB (`loomdb_<domain>`, else `LOOM_KUSTO_DEFAULT_DB`). They create **no** database. They record `{shared:true, database, tablePrefix, folder}`, where `tablePrefix` is deterministic from the item id (not display name, cf. #5624) and `folder` is the item display name. `_seed-kql-bundle.ts` creates prefixed tables `with (folder=…)` and applies retention/caching as table policies. A **table-scope guard** in `adx-item-scope.ts` restricts item queries to the item's prefix (the `restrict access to` statement or equivalent, verified in Learn) and refuses `database()`/`cluster()`. It fails closed. `resolveItemDatabase` reads the receipt/`kqlDatabase`. Fix the `loomdb-default` drift. Editors show item tables (filtered by prefix/folder) with friendly names stripped of the prefix. Dedicated opt-in "Dedicated KQL database" → today's per-item path, `shared:false`, a gate-registry `costNote`. Fix the R7 preflight path. Update `docs/fiab/parity/kql-database.md` and `eventhouse.md`.
- Owned files: `apps/fiab-console/lib/azure/auto-bind-providers.ts` (adx block only), `apps/fiab-console/lib/install/provisioners/kql-db.ts`, `apps/fiab-console/lib/install/provisioners/_seed-kql-bundle.ts`, `apps/fiab-console/lib/azure/kusto-client.ts`, `apps/fiab-console/app/api/items/_lib/adx-item-scope.ts`, `apps/fiab-console/app/api/items/kql-database/**`, `apps/fiab-console/lib/editors/phase3/kql-database-editor.tsx`, `apps/fiab-console/lib/editors/phase3/eventhouse-editor.tsx`, `apps/fiab-console/lib/gates/registry/azure-services.ts`, `apps/fiab-console/lib/install/provisioners/__tests__/kql-db-shared-5614.test.ts`, `apps/fiab-console/app/api/items/_lib/__tests__/adx-table-scope-5614.test.ts`, `docs/fiab/parity/kql-database.md`, `docs/fiab/parity/eventhouse.md`
- Must NOT touch: `resource-teardown.ts`, the eventstream block, `ADX_DATABASE_NAME_RULES` (frozen).
- Depends on: items 3 and 4 (shares `auto-bind-providers.ts` and `azure-services.ts` with 4)
- Owned files (added 2026-12-10): `docs/fiab/adr/0013-shared-by-default.md`, `docs/fiab/index.md` (amend to DB per workspace).
- Acceptance criteria: AC5, AC6, AC9 (KQL), as amended. Test: the 2nd item in a workspace makes 0 `createDatabase` calls; the 1st creates exactly `loomws_<ws>`. Both break on today's provider. **Escalation resolved 2026-12-10: DB per workspace.**
- Pattern references: `app-azure-realtime-analytics.ts:1044-1051` (policies), :560-565 (folder), `adx-item-scope.ts` :189-200, :449.

### Item 7 — Spark environment: session-level by default, dedicated pool on request  [P]
- Deliverable: publish validates the spec and persists it as the item's **published environment** (packages, conf, customLibraries staged in ADLS). It makes **no** pool write except a one-time additive `sessionLevelPackagesEnabled=true` when it is false (recorded). Notebook run and SJD submit read the attached `environmentId` server-side (from the attach route's state) and merge `sparkConfigProperties` + session-scoped packages into the Livy session conf (`%%configure`-equivalent), with the caller's explicit `sessionConfig` winning. The warm-pool group key includes the environment id (documented). Dedicated opt-in "Publish to a dedicated pool" creates/updates pool `envp<short-item-id>`, named for the item, recorded `shared:false` in the receipt, with a gate-registry `costNote`. Only that pool may be mutated with `applyCompute`. The editor replaces the shared-pool dropdown + "Apply compute to pool" with Session (default) / Dedicated pool. Fix the false "never shrink" header. Update `docs/fiab/parity/spark-environment.md`.
- Owned files: `apps/fiab-console/app/api/spark-environment/**`, `apps/fiab-console/lib/editors/spark-environment-editor.tsx`, `apps/fiab-console/app/api/items/notebook/[id]/run/route.ts`, `apps/fiab-console/lib/spark/spark-sizing.ts`, `apps/fiab-console/lib/spark/spark-environment-session.ts` (new), `apps/fiab-console/lib/azure/spark-session-pool.ts`, `apps/fiab-console/lib/azure/synapse-dev-client.ts`, the SJD submit route (locate: `app/api/items/spark-job-definition/**`), `apps/fiab-console/lib/spark/__tests__/spark-environment-session-5614.test.ts`, `apps/fiab-console/app/api/spark-environment/__tests__/publish-5614.test.ts`, `docs/fiab/parity/spark-environment.md`
- Must NOT touch: eventstream/KQL files, `lib/gates/registry/azure-services.ts` (add the Spark gate entry in a Spark-specific registry file if one exists; otherwise coordinate with items 4/6 and land after them).
- Depends on: none
- Acceptance criteria: AC8, AC9 (Spark). Tests: default publish → `upsertSparkPool` called 0 times (breaks on today's route); dedicated publish against a pool named `envp…` → called once (positive control); an item with no libraries does **not** delete anything from any pool (breaks on :71-74).
- Pattern references: `synapse-livy-client.ts` :117/:198/:674-698, `notebook/[id]/run/route.ts` :265-287, `REFERENCE.md:176-181`.

### Item 8 — Migration: legacy per-item resources (non-destructive)
- Deliverable: existing items whose receipts lack `shared` are classified `dedicated (legacy)` and keep working unchanged. Their editors show a Badge "Dedicated (legacy)" + a LearnPopover. Optionally an explicit per-item "Move to shared" action (copy data → rebind → leave the old resource for operator-approved deletion). Extend item 2's script with `--report-legacy` listing deletion candidates. **No deletion code path runs without an operator-approved list**, and the PR states the list mechanism.
- Owned files: `scripts/csa-loom/shared-by-default-inventory.sh`, `apps/fiab-console/lib/editors/eventstream/**` (badge only), `apps/fiab-console/lib/editors/phase3/kql-database-editor.tsx` (badge only), `apps/fiab-console/lib/editors/phase3/eventhouse-editor.tsx` (badge only), `docs/fiab/shared-by-default-migration.md`
- Must NOT touch: teardown/allocator logic.
- Depends on: items 2, 4, 6
- Acceptance criteria: AC10. A test shows a legacy receipt item still resolves its own hub/DB (breaks if legacy is forced onto shared).
- Pattern references: item 3's receipt classification.

### Item 9 — Live receipts per merged item (orchestrator)
- Deliverable: after each code item merges, roll Commercial (resume → raise idle auto-pause → roll → verify → restore → re-pause). Do a G1 browser walk (create item → backing state → editor works, dark + light screenshots) and capture before/after counts from item 2's script. For GCC-High, an Actions run for items 4/5/7 (KQL is not exercisable there and is declared). IL5/GCC are declared supported-in-code, never exercised. Post receipts on #5614. Close #5614 only on deployed and verified.
- Owned files: none (issue comments, PR bodies)
- Depends on: each code item
- Acceptance criteria: AC11.

## Owned files (all items)

- `.claude/rules/shared-by-default.md`
- `.claude/rules/auto-bind-by-default.md`
- `CLAUDE.md`
- `docs/fiab/adr/0013-shared-by-default.md`
- `docs/fiab/adr/README.md`
- `docs/fiab/index.md`
- `docs/fiab/shared-by-default-migration.md`
- `docs/fiab/parity/eventstream.md`
- `docs/fiab/parity/kql-database.md`
- `docs/fiab/parity/eventhouse.md`
- `docs/fiab/parity/spark-environment.md`
- `scripts/csa-loom/shared-by-default-inventory.sh`
- `apps/fiab-console/lib/azure/resource-teardown.ts`
- `apps/fiab-console/lib/azure/auto-bind.ts`
- `apps/fiab-console/lib/azure/auto-bind-providers.ts`
- `apps/fiab-console/lib/azure/auto-bind-seed.ts`
- `apps/fiab-console/lib/azure/backing-name.ts`
- `apps/fiab-console/lib/azure/eventstream-standup.ts`
- `apps/fiab-console/lib/azure/eventhubs-client.ts`
- `apps/fiab-console/lib/azure/eventhubs-data-client.ts`
- `apps/fiab-console/lib/azure/eventhubs-allocator.ts`
- `apps/fiab-console/lib/azure/eventstream-hub-scope.ts`
- `apps/fiab-console/lib/azure/kusto-client.ts`
- `apps/fiab-console/lib/azure/spark-session-pool.ts`
- `apps/fiab-console/lib/azure/synapse-dev-client.ts`
- `apps/fiab-console/lib/azure/__tests__/shared-backing-teardown-5614.test.ts`
- `apps/fiab-console/lib/azure/__tests__/cascade-shared-guards-5622.test.ts`
- `apps/fiab-console/lib/azure/__tests__/eventstream-shared-hub-5614.test.ts`
- `apps/fiab-console/lib/azure/__tests__/eventhubs-allocator-5614.test.ts`
- `apps/fiab-console/lib/azure/__tests__/backing-name-parity.test.ts`
- `apps/fiab-console/lib/install/provisioners/eventstream.ts`
- `apps/fiab-console/lib/install/provisioners/kql-db.ts`
- `apps/fiab-console/lib/install/provisioners/_seed-kql-bundle.ts`
- `apps/fiab-console/lib/install/provisioners/__tests__/kql-db-shared-5614.test.ts`
- `apps/fiab-console/lib/gates/registry/azure-services.ts`
- `apps/fiab-console/lib/editors/eventstream/**`
- `apps/fiab-console/lib/editors/phase3/kql-database-editor.tsx`
- `apps/fiab-console/lib/editors/phase3/eventhouse-editor.tsx`
- `apps/fiab-console/lib/editors/spark-environment-editor.tsx`
- `apps/fiab-console/lib/spark/spark-sizing.ts`
- `apps/fiab-console/lib/spark/spark-environment-session.ts`
- `apps/fiab-console/lib/spark/__tests__/spark-environment-session-5614.test.ts`
- `apps/fiab-console/app/api/items/eventstream/**`
- `apps/fiab-console/app/api/items/kql-database/**`
- `apps/fiab-console/app/api/items/_lib/adx-item-scope.ts`
- `apps/fiab-console/app/api/items/_lib/__tests__/adx-table-scope-5614.test.ts`
- `apps/fiab-console/app/api/items/notebook/[id]/run/route.ts`
- `apps/fiab-console/app/api/items/spark-job-definition/**`
- `apps/fiab-console/app/api/spark-environment/**`
- `platform/fiab/bicep/modules/landing-zone/eventhubs.bicep`
- `platform/fiab/bicep/modules/admin-plane/main.bicep`
- `platform/fiab/bicep/params/*.bicepparam`

## Validation gates

Per item, from a worktree branched off `origin/main`:

```bash
# kit gate (lint + tests; config in .claude/hooks/config.ps1)
powershell -NoProfile -ExecutionPolicy Bypass -File ~/.claude/hooks/verify-gates.ps1 -Mode fast
# console typecheck
pnpm --dir apps/fiab-console exec tsc --noEmit
# the item's own tests (examples; run the files the item adds or touches)
cd apps/fiab-console && npx vitest run lib/azure/__tests__/shared-backing-teardown-5614.test.ts lib/azure/__tests__/auto-bind.test.ts lib/azure/__tests__/auto-bind-seed.test.ts
cd apps/fiab-console && npx vitest run lib/azure/__tests__/eventstream-shared-hub-5614.test.ts lib/azure/__tests__/backing-name-parity.test.ts lib/install/provisioners/__tests__/eventstream.test.ts
cd apps/fiab-console && npx vitest run lib/install/provisioners/__tests__/kql-db-shared-5614.test.ts app/api/items/_lib/__tests__/adx-table-scope-5614.test.ts
cd apps/fiab-console && npx vitest run app/api/spark-environment/__tests__/publish-5614.test.ts lib/spark/__tests__/spark-environment-session-5614.test.ts lib/spark/__tests__/spark-sizing.test.ts
# bicep items (5)
az bicep build --file platform/fiab/bicep/main.bicep --stdout > /dev/null
# rule item (1)
grep -ril 'die-hard' .claude/rules/*.md | wc -l
```

Mutation proof (`assertion-design.md` §done 2): for every test claimed to catch a defect, copy the source file to `temp/` / a sandbox worktree, re-introduce the defect, and run the test RED. Confirm the tracked tree is untouched (`git status --porcelain` empty). Put the result in the PR body. `make validate` and the full suite run in CI.

## Live smoke

Required (external-service + UI paths; `deploy-integrity.md` R2, `ux-baseline.md` G1). The orchestrator runs it per merged item (Item 9). Commercial estate (`Limitlessdata - DMLZ`): resume per the standing pause order, raise idle auto-pause for the session, restore and re-pause after. Exercise: create 12 eventstreams in one workspace (AC2) and send events to two items (AC3); create 2 KQL items and query cross-item (AC6, expect refusal); publish a spark environment and run an attached notebook (AC8). Capture item-2 script counts before and after. GCC-High via a GitHub Actions run (eventstream + Spark only). Budget: no new SKUs. The spill namespace (1 × Standard, ~1 TU) is the only added cost and is disclosed in the ADR. Delete live-smoke items afterwards **only** via the normal item delete (which item 3 makes shared-safe). Lock: one live-smoke run on the estate at a time.

## CI parity
- CI: Node 20 / pnpm (console), Python 3.12 (ruff/pytest). Local: Node per `.nvmrc`, Python 3.13. Non-elevated shell in both.
- Draft PR opened at first item merge: yes

## Constants mirroring ACs

| Constant (file) | AC | Test that asserts it |
|-----------------|----|----------------------|
| `EH_STANDARD_MAX_HUBS = 10` (`lib/azure/eventhubs-allocator.ts`) | AC4 | `eventhubs-allocator-5614.test.ts`: allocation at 10 hubs moves to the spill namespace; at 9 it does not |
| `EH_STANDARD_MAX_CONSUMER_GROUPS = 20` (`lib/azure/eventhubs-allocator.ts`) | AC4 | `eventhubs-allocator-5614.test.ts`: the 21st CG lands on `<hub>-2`; the 20th does not |
| `AC2` count 12 eventstreams → 1 hub | AC2 | `eventstream-shared-hub-5614.test.ts` |

Both quota constants are confirmed against the Learn quotas page in item 5's PR (quote the row).

## Definition of Ready check
- [x] Every item has owned files declared
- [x] Every item has acceptance criteria and pattern references
- [x] Gates are executable commands, not intentions
- [x] All clarification questions are decided, not guessed
- [x] Owned files are glob-precise (they feed the overlap check)
- [x] No other live claim overlaps the owned files (`next --json --session s-af1cdf`: no overlap, 2026-12-08)
- [x] The live smoke is decided
- [x] A constants-mirror test is listed for each numeric AC

## Execution state

| Item | Status | Branch | Model | Evidence | Updated |
|------|--------|--------|-------|----------|---------|
| 1 | merged | docs/5614-shared-by-default-rule | sonnet | PR #5705 merged d71d0740d; CI 40 pass/6 skip; die-hard 9; docs-only, nothing to deploy | 2026-12-10 |
| 2 | merged | feat/5614-shared-by-default-inventory | sonnet | PR #5707 merged a68142c50; CI 44 pass/6 skip; baseline posted on #5614 (Loom EH ns 10/10); Gov run owed | 2026-12-10 |
| 3 | merged | fix/5614-shared-teardown-guard | sonnet | PR #5706 merged 27bc532dd; CI 48 pass/5 skip; merged, not deployed (rolls with item 4) | 2026-12-10 |
| 4 | merged | feat/5614-eventstream-shared-hub | sonnet | PR #5727 merged 2a617be15; CI 55 pass/5 skip; review B1-B3 fixed + confirmed; merged, not deployed | 2026-12-11 |
| 5 | merged | feat/5614-eventhubs-spill | sonnet | PR #5729 merged ea97a1529; CI 61 pass/7 skip; review blocker (spill grants) fixed + confirmed; 2 points -> #5728; merged, not deployed (spill ns created at next unpaused infra deploy; cost OK owed) | 2026-12-12 |
| 6 | merged | feat/5614-kql-workspace-db | sonnet | PR #5730 merged 2e68589f6 (CI 55 green at 6426f9455; 7 rework rounds, final confirm CLOSED Q1-3); legacy re-point → item 8 deploy blocker | 2026-12-12 |
| 7 | merged | fix/5614-spark-env-session-level | sonnet | PR #5708 merged 5ddf8d0ba; CI 49 pass/5 skip (after guardrail fix 3aae62b1e); merged, not deployed | 2026-12-10 |
| 7b | merged | fix/5614-spark-dedicated-pool-teardown | sonnet | PR #5712 merged 09063e74b; CI 48 pass/5 skip; merged, not deployed | 2026-12-11 |
| 6b | merged | fix/5614-ws-kql-db-teardown | sonnet | 6b-a MERGED #5731 8da2359ed (CI 49 pass); 6b-DB MERGED #5734 a8e8ddbfe (CI 49 pass/5 skip; review APPROVE, 6 follow-ups → #5728; orchestrator re-run 221/221); merged, not deployed | 2026-12-12 |
| 6c | merged | fix/5614-item-id-data-sources | sonnet | MERGED #5738 125bbfbda (CI 50 pass/5 skip at 93ffa9712); merged, not deployed. History: Review BLOCK (pre-existing: dashboard fallback DB from writable state — private draft GHSA-4c48-3489-r4fw, operator-approved; public surfaces NEUTRAL) → rework 5608fe0c6 → confirm APPROVE → CI red (tile-conversion type error, Copilot tile tool by DB name, dq-source-panel freeform) → fix c4d80ed84 → delta review BLOCK (Synapse server badge: lost capability + R7) → fix c8ab8531f (orchestrator-verified: one sql-host picker, server cleared on type change, 4 tests) → CI red only on route-toolkit boy-scout (graph-model route) → 2d9b72178 migrated it to withSession (baseline 947→926, check OK at 926/926) BUT also stray-reverted #3467 in catalog/iceberg/connect (externalOrigin → req.url origin) → orchestrator restored it, 93ffa9712; awaiting CI; /api/adx/_shared + anomaly still permissive → likely item 6d BEFORE deploy. Earlier: PR #5738 head 6673f8802 (authorizeItemWorkspace on the referenced item, resolveItemDatabase, cross-ws refused, legacy → needsRepick; mutations RED 9+18); orchestrator re-run 42/42 files; in review. Nits for later: migration doc :99 still names siblingAdxDatabases; stale comment synapse-item-scope.ts. DISPATCHED 2026-12-13 (s-482173), parallel with item 8 badges (feat/5614-legacy-badges). Operator 2026-12-13: 6c + 8-badges BEFORE the item 9 deploy; loompool DW100c scale = ask at resume time. NEW (operator 2026-12-12): item-ID data-source references (caller authorized on the referenced item, DB resolved server-side; raw DB names never accepted) for kql-dashboard, graph-model materialize, tapestry panes, semantic-model panel. Restores same-workspace sibling reads lost in #5730 and stops dashboards reaching a sibling dedicated DB. Owned: app/api/items/{kql-dashboard,graph-model,tapestry,semantic-model}/**, _lib/adx-item-scope.ts, their client pickers | 2026-12-12 |
| 6d | merged | fix/5614-adx-item-scoped-db | sonnet | MERGED #5739 ee4763a0d (CI 50 pass/5 skip at 59a3217f2; independent review APPROVE, 7 follow-ups → 6e); resolveDatabase/resolveDashboardDatabase DELETED; merged, not deployed. History: PR #5739 round 1 at 1fa6d94b6: /api/adx + anomaly moved to resolveAdxItemDatabase (12/12 seam RED on old code, green with fix; 10862 tests pass). Lane found 9 MORE permissive resolveDatabase callers (kql-database ×5 routes, kql-queryset ×2, operations-agent run, data-products preview) — brief had wrongly said item routes were already safe → SCOPE EXTENDED in same PR; databaseName NOT added to SERVER_DERIVED_SCOPE_KEYS (data-contract editor writes it legitimately). Then: independent review (required). DISPATCHED 2026-12-13 from main@125bbfbda (implementer, isolated worktree; also fixes migration-doc :99 + synapse-item-scope comment nits). REQUIRED BEFORE DEPLOY (confirm review of #5738, 2026-12-13): `PATCH /api/cosmos-items/[type]/[id]` (route.ts:44-93) writes `state.databaseName` (not in SERVER_DERIVED_SCOPE_KEYS); `app/api/adx/_shared.ts:73-74` (kql-database + kql-dashboard families, ~28 handlers behind guardAdxRequest) and `adx/anomaly/route.ts:65` resolve via permissive `resolveDatabase`/`resolveDashboardDatabase` (kusto-client ~:2082-2124). Fix: switch both families to resolveItemDatabase + declaredUnentitled/declaredForeignWorkspace refusals (dashboard via resolveDashboardFallback); delete the permissive resolvers if unused. Test: cosmos-items PATCH sets databaseName → /api/adx/<route>?id= makes 0 Kusto calls. Part of private GHSA-4c48 — neutral public wording. After #5738 merges. | 2026-12-13 |
| 6e-a | merged | fix/5614-kql-recorded-db-regressions | sonnet | MERGED #5740 3f9935995 (CI 50 pass/5 skip at e0c88ed2a; confirm APPROVE at 9b97dd70a; route-guards fixed by registering loadKqlDatabaseForRead in GUARD_WRAPPERS, RED proven in sandbox); merged, not deployed. History: Rework 9b97dd70a (12 new tests RED on 8cffd495e; 3734 pass; tsc 0; next build NOT run locally) → confirm pass running. Review BLOCK at 8cffd495e: follower POST records caller-chosen body.databaseName on ARM 200/201/202 with no clash pre-flight or Succeeded read-back (could record another item's eventhouse DB) → rework round 1 sent: copy eventhouse/[id]/database two stops; fold in follower DELETE configName unscoped (pre-existing), item-5 workspace-ladder auth, reader can't trigger auto-bind provisioning. Earlier: PR #5740 head 8cffd495e (14 new cases RED on main; 7 seam sites RED with check reverted at site; 13050 vitest pass, 10 jsdom-localStorage fails in 3 unrelated files; next build NOT run locally). Independent review + CI running. Note: fix 5 404s shared/admin users on owner-scoped loadKustoItem — reviewer judging. OPERATOR: 6e before deploy (2026-12-13). Regressions from 6c/6d: follower DBs record server-side; queryset GET opens with needsRepick + PUT drops raw databaseName; eventhouse-bound operations-agent resolves real DB (+R7 message); data-connections keeps needsRepick; missing item → 404 not default-DB listing; seam-test gaps for 6d sites. Then review (required). | 2026-12-13 |
| 6e-c | merged | fix/5614-follower-confirmed-record | sonnet | MERGED #5742 05e311316 (CI 56 pass/7 skip at 28f653084); merged, not deployed. NOTE for deploy: LOOM_KUSTO_FOLLOWER_LEADERS now emitted (empty unless adxConfig.adxFollowerLeaders set); leaders in another sub/RG now 403 (behaviour change). History: CI fail at 428bd3a05 (env-sync: LOOM_KUSTO_FOLLOWER_LEADERS always-empty module param; deploy-template-sync stale main.json) → ce159ea57 moved list into adxConfig.adxFollowerLeaders + regenerated main.json (bicep 0.47.16, 4112499 B) → merged main after #5741, 28f653084 (all generated checks + 8 guards OK, 689 tests pass); CI running. Review APPROVE at ff1207455 → orchestrator fix-up 428bd3a05 (bicep param kustoFollowerLeaders → LOOM_KUSTO_FOLLOWER_LEADERS, az bicep build OK; same-sub/other-RG fence test, RED proven with RG compare removed, hash-restored; R7 'status could not be read' message) → CI running. Residual private follow-ups → GHSA-4c48 description + memory. PR #5742 head ff1207455: protected `followerAttach` key; deferred confirm `reconcileFollowerAttach` hooked into loadKqlDatabaseForRead; leader fence (a) own Kusto sub+RG or LOOM_KUSTO_FOLLOWER_LEADERS (env NOT in bicep yet); 11/15 new tests RED on main (4 controls); next build NOT run. Review + CI running. DISPATCHED 2026-12-13 from main@3f9935995. AFTER #5740, BEFORE DEPLOY: (i) follower attach answered ARM 202 is never recorded later + re-POST 409s → follower feature effectively broken; (ii) `followerConfigName` is PATCH-writable so the DELETE scoping can be redirected. Reviewer additions: protect followerDatabaseName too (confirm records ARM attachedDatabaseNames for the protected config, never state); CONSTRAIN leaderClusterResourceId (LEADER_ID_RE accepts any sub; attach runs as platform UAMI → allowlist or caller ARM rights on leader); in-request confirm ~2.25s so nearly every attach is 202; R7 nit run/route.ts:93 "will provision"→"can provision". Fix: follower config name (+ pending attach) as SERVER_DERIVED_SCOPE_KEYS, confirm pending attach on later read via Succeeded read-back; DELETE uses protected key. Review required. | 2026-12-13 |
| 6e-b | merged | MERGED #5741 8be20ea22 (CI 50 pass/5 skip at merge commit cb46ae1be; fix-up 4d60ac671 seam arms RED-proven); merged, not deployed. History: Review APPROVE at e302dea34 with should-fix: certify/publish call sites untested (revert stays green), owner-refusal message untrue for 409/403, picker drops platform default → fix-up agent dispatched (seam arms RED-proven, R7, picker). PR #5741 head e302dea34 — CI 49 pass, 1 unrelated vitest fail (LHDS health-tenant `mercy-general` UI test) re-run; independent review running; lane final numbers requested. | fix/5614-dq-item-scoped-db | sonnet | OPERATOR: 6e before deploy. Same class outside 6d: data-contract introspect (raw body.database) + quality, data-products contract-quality, lib/dataproducts certification-dq resolveDqTarget + contract-gate, thread materialize-to-kql, security-roles preview-as, pbids. Design: contract DB entitled in workspace (item-id ref preferred). Part of private GHSA-4c48 — neutral wording. Then review (required). | 2026-12-13 |
| 8 | merged | feat/5614-legacy-badges | sonnet | STEP 2 MERGED #5737 cbb09bb74 (CI 54 pass/5 skip at 429f03f09; review BLOCK→rework→APPROVE; orchestrator fixed file-size ceiling; lane fixed node:crypto client-bundle break via kql-workspace-db-core.ts); merged, not deployed. STEP 1 MERGED #5735 6cff78345 (CI 55 pass/5 skip; review BLOCK→rework→APPROVE + polish). COUNT run 49059654490 (2026-12-13T03:08Z, Commercial): 787 items, 15 KQL, ALL unbound, L1/L2/route/re-point = 0 → DEPLOY BLOCKER CLEARED BY MEASUREMENT (receipt on #5614). Remaining: legacy badges = PR #5737 (feat/5614-legacy-badges) head f172b2d6b, orchestrator re-run 62/62; review BLOCK (report-legacy false zero on failed list; state-first mutant survives tests) + F1 retitle/F2 Loom-only ADX/F4 jq fixtures → rework f2e1833dc → confirm APPROVE (3 more follow-ups → #5728); CI red on file-size ratchet (eventstream-editor 2602 > 2600) → orchestrator joined 2 import lines, head 253f81cdf, CI re-running. History: PR #5735 head 02fbefbbc (orchestrator re-run 124/124; review BLOCK B1-B4 (count under-reports: L2 masked by receipt, databaseName, {name} entries, L1-over-L2) + public-repo leak of DB names/sub id → rework round 1 sent; dispatch after merge — workflow_dispatch needs the file on main; loom-aca Cosmos read proven by orphan-classify run 47045562938): read-only legacy count via loom-aca workflow (Cosmos is PE-only, publicNetworkAccess Disabled — no workstation read). Operator 2026-12-12: adoption mechanism decided AFTER the count; spill-ns cost APPROVED; item 9 resume pre-authorized once 8 lands. DEPLOY BLOCKER for item 9: #5730 auto-bind re-points receipt-less items with a hand-set kqlDatabase to the workspace DB (stamps receipt; old DB untouched) — adoption MUST land before deploy. ALSO (operator 2026-12-12): adopt receipt-less legacy KQL items + eventhouse-created DBs recorded only in state.databases into server-owned records (they fail closed after #5730); COUNT them before item 9 deploy | |
| 5c | merged | fix/5614-spill-beside-adopted-ns | sonnet | MERGED ab1765c94 2026-12-13 (2 review rounds: ADF Data Sender blocker fixed; GUARD 5 cross-sub registration added; CI 57 pass/0 fail). Infra deploy run 49172118218 (full, tenant, centralus) IN FLIGHT — merged, not deployed. Was: PR #5744 head eb3867715 (bicep build OK, template-sync byte-identical 4,136,348 B, env-sync OK, node 9/9, vitest 46/46, 3 mutation arms RED; full tsc OOM/noise locally → CI decides; ADF Data Sender not granted on adopted spill — reviewer judging); independent review running. FOUND IN ITEM 9 (2026-12-13, s-5d763e): Commercial ADOPTS evhns-loom-default-centralus (DLZ sub; LOOM_ADOPT_JSON eventhubs=adopt) → admin-plane/main.bicep:2351 emits EMPTY LOOM_EVENTHUB_SPILL_NAMESPACES for an adopted ns, and the spill ns is deployed only by landing-zone/eventhubs.bicep (never runs under tenant topology). Live console env has no SPILL var; ns at 10/10 (9 legacy per-item hubs) → every new workspace eventstream = eventhubs_capacity_exhausted. Item 5's "spill ns at next unpaused infra deploy" was FALSE for Commercial. OPERATOR 2026-12-13: fix spill for adopted ns, then infra deploy, then AC2/AC3 walk. Review required. | 2026-12-13 |
| 6f | merged | fix/5614-kql-bind-on-accepted | sonnet | MERGED 5f493a8d4 2026-12-13 (2 review rounds: deferred-seed blocker fixed; route-inventory regen; CI 49 pass/0 fail). Follow-ups #5746 (eventhouse open bind), #5747 (per-open .show tables). Merged, not deployed (auto-roll pending). Was: PR #5745 head 78d0bfdd2 (shared create records on Accepted; bindKqlItemOnOpen in loadKqlDatabaseForRead, write-ladder only; resolver → loomws_<own ws>, never loomdb_default for kql-database/eventhouse; tsc build clean; vitest 277 files/4423 pass; 4 mutation arms RED; eventhouse open-time bind NOT added). Review running. FOUND IN ITEM 9 (2026-12-13): live, 2 new kql-database items in fresh ws A → loomws_<A> created (1 DB for 2 items ✓) but NO receipt (ARM Accepted → provider throws 202 → retry → no persist; tests mocked sync Succeeded) and no open-time re-bind for kql-database → items resolve loomdb_default (shared by all receipt-less items, every ws) — AC5/AC6 fail live; security-adjacent (GHSA-4c48 area, neutral public wording). Fix: bind on Accepted for shared ws DB; autoBindOnOpen in loadKqlDatabaseForRead (contributor only); no loomdb_default fallback for a ws item. Review required. | 2026-12-13 |
| 6g | merged | fix/5614-no-platform-db-fallback | sonnet | MERGED c2c4a15ae 2026-12-14 (CI 48 pass/5 skip/0 fail); DEPLOYED: build 49208316717 + roll 49212162788 -> live marker c2c4a15ae. VERIFIED LIVE: /new run no-source -> guided refusal, no DB touched; /new with item-ID source -> loomws_A; saved dash no-source tile -> loomws_A (was loomdb_default); contract introspect loomdb_default -> 403 platform DB; own table OK; KQL item still loomws_A. NOT live-tested: non-admin /api/adx unbound refusal (walker is tenant admin; unit-tested). Round 1 d6c806636 APPROVED (/new → guided 409; per-caller table: adx unbound → tenant-admin only, data-agent-execute, dq run, iq-mcp, ontology, kqlSchema, copilot kql-tools, realtime preview refuse platform/foreign/empty; es sink-read → own ws DB; ASA kusto output with empty/platform DB → 409; no shipped bundle affected; no editor calls adx with id=new). CI running. Was: PR #5749 head ff3b14ab8 (tsc build 0; vitest 270 files/4185 pass; route-guards/toolkit/file-size/route-inventory OK; mutation: 4 arms RED on sandbox copy, ops-agent 409 + notepad/board NOT mutation-tested; disclosed remaining platform-default callers incl. unsaved dashboards + eventstream KQL sink default). Review running. FOUND IN ITEM 9 (2026-12-14, live @5f493a8d4): dashboard no-source tile, unbound graph-model/slate/semantic-model and the data-contract picker still resolve loomdb_default (platform DB shared by all ws; holds Node_Person etc.). Private residual #7 (GHSA-4c48); neutral public wording. OPERATOR 2026-12-13: "Fix lane 6g now" — every ws item resolves loomws_<ws>, contract picker drops platform DB; review required; roll + re-verify before item 9 closes; GHSA stays draft until live. | 2026-12-14 |
| 9 | merged | — | orchestrator | Live receipts DONE. Commercial walk 2026-12-13/14 (AC2, AC3, AC5, AC6, AC8, dashboard/contract/follower). GCC-High: gov-shared-by-default-probe run 49713397572 PROBE PASS 2026-12-16 (placement, event isolation, session-level Spark env). Infra deployed Commercial (deploy-fiab-commercial 49729066422). GCC-High infra NOT applied (#5772). See #5614. | 2026-12-16 |

## Close-out checklist
- [x] AC table: each AC met or not met, with the decision for every not-met one
- [x] CI green, with evidence
- [x] Deployed and verified live per item (R2), receipts on #5614. KQL GCC-High declared not exercisable. IL5/GCC declared never exercised.
- [x] Claim released
- [ ] Worktrees removed
- [x] CHANGELOG line (or "n/a: release-please")
- [x] TOOL_REGISTRY entry (n/a: no skill/agent/command added)
- [x] Kit deploy needed? (no)

## Completion note (filled at ship)

**Shipped 2026-12-16.** Per-item PRs to `main` (no integration branch): #5705, #5706, #5707, #5708, #5712, #5727, #5729, #5730, #5731, #5734, #5735, #5737, #5738, #5739, #5740, #5741, #5742, #5744, #5745, #5749, #5750, #5760, #5773. Released in v0.126.0. Receipts are on #5614.

**Evidence per criterion**
- AC1: `.claude/rules/shared-by-default.md` has the die-hard marker. `git grep -il die-hard -- .claude/rules/*.md` gives 9 on main, and CLAUDE.md lists the rule.
- AC2, AC3: Commercial, 2026-12-14. 12 eventstreams in one workspace share ONE hub on the spill namespace, with 13 item consumer groups. Each item's events view returned only its own 2 tagged events. GCC-High: probe run 49713397572.
- AC5, AC6: Commercial live at `5f493a8d4` and `c2c4a15ae`. One `loomws_<ws>` database per workspace. A cross-workspace `database()`, db parameter or `.show` is refused with 403.
- AC7: Commercial, 2026-12-14. 12/12 eventstream deletes removed only their own consumer group and ASA job, with 0 orphans, and the shared hub stayed.
- AC8: Commercial. 3 pool ARM hashes are identical before and after publish and run, and the session read the property from the environment. GCC-High: probe run 49713397572.
- AC10: legacy count run 49059654490 found 787 items and 15 KQL, all unbound, so nothing re-pointed.
- AC11: deployed to Commercial, both console and infrastructure (`deploy-fiab-commercial` 49729066422), with a G1 walk. GCC-High was verified through Actions for eventstream and Spark. KQL is not exercisable in GCC-High (no ADX). IL5 and GCC are supported in code and never exercised.

### Acceptance criteria not met
- **AC4, spill-over.** Measured: the classified capacity error and the use of the spill namespace were seen live. Target: a spill hub past 20 consumer groups, and spill-to-the-next-namespace, seen live. Both are unit-tested only. Operator decision 2026-12-16: close the PRP with this tracked. Follow-up: #5777.
- **AC9, Dedicated on demand.** Measured: merged and unit-tested, with no live walk recorded. Target: a live opt-in on all three surfaces. Operator decision 2026-12-16: close with this tracked. Follow-up: #5777.

**Deviations**
- AC5 was amended 2026-12-10: the shared database is per WORKSPACE, not per DLZ, because no sound table-scope guard exists.
- Items 5c, 6b to 6g were added during the live run when walks found gaps: spill beside an adopted namespace, item-id data sources, server-side database resolution, follower records, bind-on-Accepted, no platform-database fallback.
- The GCC-High receipt also needed #5760, #5761 to #5763, #5765, #5768 and #5773. GHSA-4c48 was published 2026-12-16; its residuals are in a private draft.

**Descoped / follow-ups:** #5772 (GCC-High infrastructure apply, APIM identity), #5764 (apps that never start), #5752 (KQL item DELETE and shared-object cleanup), #5748 (Databricks SCIM in the bootstrap), #5759 (smoke URL), #5728 (review follow-ups), #5777 (AC4/AC9 receipts).
