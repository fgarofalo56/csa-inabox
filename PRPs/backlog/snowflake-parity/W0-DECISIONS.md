# W0 decisions: Snowflake parity (D1-D5)

Status: drafted 2026-12-30 against `origin/main` `227374677`. D1-D5 were ratified by the operator on 2026-12-30. Each decision
took effect when the operator replaced its empty `- RATIFIED:` item with a line reading
`RATIFIED <date> by <operator>`. No agent writes that line. An amended decision is written under the recommendation, above the line.

Sources: REF is [`REFERENCE-2026-08-25-full-draft.md`](./REFERENCE-2026-08-25-full-draft.md). Repo evidence
was re-measured at the commit above; web evidence was fetched on 2026-12-30.

| Decision | Recommendation in one line | Unblocks |
|---|---|---|
| D1 | One serial register for new item types, one owner per slot | W3-W8 |
| D2 | Resource monitors notify on either signal and suspend on LCU; `replication-group` exists and ops owns it | W4, W5, W9 |
| D3 | One usage mart, `LOOM_USAGE`: Delta on ADLS, Synapse serverless views first | W2.3 |
| D4 | Three research lanes for ingestion, sharing and dialect; one cross-boundary refusal module | WR |
| D5 | AKS is the design at IL4 and IL5; "DoD" means US Gov regions at IL5WI | every Gov verdict |

## D1 - Owner of the shared catalog files and the item-type register

**Question.** Eleven new item types are proposed by different lanes. All of them edit the same catalog files. Who
may edit those files, and in what order?

**Options.**

- (a) One serial register. One PRP holds the slot at a time, and no two item-type PRs are open together.
- (b) Each wave edits the files itself and conflicts are resolved at merge.

**Evidence.**

- The shared files exist at this commit: `apps/fiab-console/lib/catalog/fabric-item-types.ts`,
  `apps/fiab-console/lib/catalog/item-types/types.ts`, `apps/fiab-console/lib/catalog/item-type-icon.ts` and
  `apps/fiab-console/app/api/items/_lib/item-crud.ts`.
- None of the eleven exists yet. A search of `apps/fiab-console/lib/catalog` for each quoted id returns 0 hits:
  `resource-monitor`, `compute-pool`, `replication-group`, `event-table`, `ingestion-pipe`, `connector-runtime`,
  `task-graph`, `docintel-model`, `ai-policy`, `mcp-server`, `budget-object`.
- `MATRIX-mcpagentic.md` row M1 already says of its own item type: sequence the shared-file work, never parallelize
  it. REF s9.4 lists the other ten behind it.

**RECOMMENDED - operator must ratify: (a).** The PRP that holds the register slot owns the shared catalog files
until its PR merges. Slots go in wave order: W3, W4, W5, W6, W7, W8. W1 takes no slot, because an MCP server and a
container app are not catalog item types. The operator names who keeps the register.

RATIFIED 2026-12-30 by Frank Garofalo

## D2 - One resource-monitor design, and whether `replication-group` exists

**Question.** Two lanes designed `resource-monitor` with opposite suspend rules. Which signal takes a production
warehouse offline?

**Options.**

- (a) Suspend on LCU, Loom's own real-time usage unit; dollars reconcile afterwards (`MATRIX-compute.md` row 29).
- (b) Suspend on dollars only (`MATRIX-ops.md` row 18).
- (c) Notify on either signal, suspend on LCU, and show the dollar figure beside it.

**Evidence.**

- Both rows say the two signals disagree by design. Row 29 records that Cost Management actuals lag by hours, so (b)
  suspends hours late.
- LCU never ties to an invoice, so (a) alone would suspend on a number the customer cannot check against a bill.
- Both rows propose the item type and neither names the other. Their schemas differ: `creditQuota` with
  `level` in compute, `creditQuotaLcu` in ops.
- `MATRIX-ops.md` row 18 says the capacity admission check is not wired into the engine submit paths (HYP-11). A
  suspend trigger cannot be trusted until that is done.

**RECOMMENDED - operator must ratify: (c).** Suspend-immediately fires only when the quota is exhausted, behind a
hard confirmation and a dry run. Every threshold event records which signal fired and its as-of time. There is one
schema and one owner, the W4 PRP, and `MATRIX-ops.md` row 18 defers to it.

**Replication group.** The earlier PRP said a runbook and no item type. `MATRIX-ops.md` row 29 proposes an item type
described as an orchestration plan. Both agree Loom cannot offer one atomic point in time across services.

**RECOMMENDED - operator must ratify: the `replication-group` item type exists and ops owns it.** It is a coordinated
group with consistency tracked per service, and its headline number is the oldest service's consistency point. The
text on the page says it is not atomic. This replaces the earlier runbook-only position.

RATIFIED 2026-12-30 by Frank Garofalo

## D3 - One usage mart

**Question.** Three lanes each designed a replacement for Snowflake's `ACCOUNT_USAGE`. Which one is built?

**Options.**

| Option | Name | Store | Query surface |
|---|---|---|---|
| (a) `MATRIX-compute.md` row 36 | `LOOM_USAGE` | Delta or Iceberg on ADLS | every engine Loom ships |
| (b) `MATRIX-ops.md` row 7 | `loomdb_account_usage` | ADX | KQL functions over ADX's SQL endpoint |
| (c) `MATRIX-governance.md` row 28 | `LOOM_ACCOUNT_USAGE` | Delta on ADLS | Synapse serverless views, plus ADX external tables |

REF s9.3 cites the third design as governance row 35. The row is numbered 28 in the file.

**Evidence.**

- None is built. `LOOM_USAGE`, `loomdb_account_usage` and `LOOM_ACCOUNT_USAGE` have 0 hits as whole names in
  `apps/`, `platform/` and `docs/`. The only near match is `LOOM_USAGE_REPORT_KIND`, an unrelated setting.
- REF s9.3 quotes the ops lane on its own design: the SQL endpoint is query-only, and migrated `ACCOUNT_USAGE`
  queries need rewriting on day one.
- ADX is paused with the estate to save cost. A mart stored only in ADX is unreadable while it is paused.
- Row 36 records that the current cost ledger expires at 90 days, against 365 in Snowflake. Only the last 90 days
  can be backfilled, so each month of delay loses history.

**RECOMMENDED - operator must ratify: store as Delta on ADLS, under the single name `LOOM_USAGE`.** Synapse serverless
views are the main SQL surface. ADX external tables are the KQL surface, and they show an honest gate when the
cluster is paused. The ops and governance rows feed this mart and do not build their own.

RATIFIED 2026-12-30 by Frank Garofalo

## D4 - How the three unmapped domains get researched, and one cross-boundary refusal

**Question.** Ingestion, sharing and SQL dialect have no matrix. How is that research run?

**Options.**

- (a) Three parallel lanes, each starting from the existing guides, using the existing matrix row format.
- (b) One serial lane.
- (c) Start from the web and treat the guides as out of scope.

**Evidence.**

- `docs/migrations/snowflake/` holds 16 guides. They include `streams-tasks-migration.md`,
  `data-sharing-migration.md` and `warehouse-migration.md`, which cover these domains.
- The guides cannot be trusted as written. W0.C checked three of them on 2026-12-30 and found false claims in
  all three, including Snowflake's FedRAMP level and Databricks SQL in Azure Government. Option (c) would leave the
  rest uncorrected.
- The lanes write to separate new files, so they do not conflict.
- `apps/fiab-console/lib/auth/tenant-boundary.ts` compares two tenant ids and nothing else. Its header says it is kept
  that narrow on purpose, so a cloud-boundary refusal does not belong inside it.

**RECOMMENDED - operator must ratify: (a), with one refusal module.** Each lane:

1. reads its guides first and re-checks their claims;
2. fills all five boundary verdicts, with no blanks;
3. cites `file:symbol` for every row, or the search that found nothing;
4. ends with a section correcting its own input.

`MATRIX-dialect.md` is the transpiler's scope statement. The refusal of Commercial-to-Gov operations gets one program
statement and one new module next to `tenant-boundary.ts`. Sharing, listings, clean rooms, replication and reader
accounts all call it, and a row in `MATRIX-sharing.md` requires it.

RATIFIED 2026-12-30 by Frank Garofalo

## D5 - Azure Container Apps at IL4 and IL5, and what "DoD" means

**Question.** Loom's IL5 parameters run on Azure Container Apps. Is that acceptable? And which regions does "DoD" mean?

**Options for the platform.**

- (a) AKS is the design at IL4 and IL5.
- (b) Stay on Container Apps and accept the risk in writing, with a named accepting official.

**Options for "DoD".**

- (i) US Gov regions at IL5WI: Arizona, Texas, Virginia.
- (ii) US DoD Central and US DoD East.

**Evidence.** Full table with sources: [`docs/fiab/boundary-service-matrix.md`](../../../docs/fiab/boundary-service-matrix.md).

- Microsoft's audit-scope table (last updated February 2026) lists Container Apps at FedRAMP High and IL2 only. The IL4,
  IL5WI and IL6 cells are empty. AKS is listed at all five.
- `platform/fiab/bicep/params/il5.bicepparam:128` sets `containerPlatform = 'containerApps'` and gives regional
  availability as the reason. Lines 124-127 tell the deployer to confirm the IL5 authorization scope themselves.
- The repo contradicts itself. `apps/fiab-mcp-bridge/README.md:75` says Container Apps is not at IL4 or above, while
  `docs/GOV_SERVICE_MATRIX.md:76` lists it as GA at both IL4 and IL5.
- The live Government estate runs on Container Apps. That is inside FedRAMP High scope. It would be outside scope
  for an IL4 workload.
- IL5 has never been deployed, so changing its platform breaks no running estate.
- Under reading (ii) the list is 60 services. It leaves out Container Apps, AKS, Data Explorer, Azure OpenAI, AI
  Search, Container Registry and Purview, so Loom could not run there as designed. Microsoft recommends US Gov regions
  for new IL5 workloads.

**RECOMMENDED - operator must ratify: (a) and (i).** AKS is the design at IL4 and IL5 unless the operator accepts the
risk in writing. No plan assumes scale-to-zero cost there. "DoD" means US Gov regions at IL5WI. IL6 is a named gap for
the whole program. If ratified, W0.D changes the `il5.bicepparam` platform and comments.

RATIFIED 2026-12-30 by Frank Garofalo
