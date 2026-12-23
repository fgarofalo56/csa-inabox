<!-- parity-doc-meta
Reviewed-on: 2026-08-23
Validated-against:
  - apps/fiab-console/lib/editors/components/mirror-source-wizard.tsx
  - apps/fiab-console/lib/azure/mirror-engine.ts
-->

# mirrored-database-wizard — parity with Fabric "New mirrored database" + multi-source connectors

**Surface:** the CSA Loom **New / Edit mirrored database** wizard
(`apps/fiab-console/lib/editors/components/mirror-source-wizard.tsx`) inside the
Mirrored Database editor. The Loom analogue of the Fabric portal
**Create → Mirrored database → Choose a source → New connection → Choose
databases/tables → Connect** onboarding flow, and the Azure portal's
linked-service + table-selection experience.

Source UI (grounded in Microsoft Learn):
- **Authoritative source-type list** — the `SourceType` enum in the Fabric REST mirrored-database definition (13 values: `AzureMySql`, `AzurePostgreSql`, `AzureSqlDatabase`, `AzureSqlMI`, `CosmosDb`, `GenericMirror`, `GoogleBigQuery`, `MSSQL`, `Oracle`, `SAP`, `SharePointList`, `Snowflake`, `SqlServer2025`) — https://learn.microsoft.com/rest/api/fabric/articles/item-management/definitions/mirrored-database-definition#mirroreddatabase
- Mirroring overview + per-source tutorials — https://learn.microsoft.com/fabric/mirroring/get-started-with-mirroring#set-up-your-mirror
- Google BigQuery mirroring (project id + dataset) — https://learn.microsoft.com/fabric/mirroring/google-bigquery
- Oracle mirroring (host + service name + on-prem data gateway + sync user) — https://learn.microsoft.com/fabric/mirroring/oracle
- Oracle required sync-user permissions (LogMiner, SELECT_CATALOG_ROLE, SELECT ANY TABLE) — https://learn.microsoft.com/fabric/mirroring/oracle-limitations#required-permissions
- Create + connect + select tables (Azure SQL) — https://learn.microsoft.com/fabric/mirroring/azure-sql-database-tutorial
- Connection with Key Vault-stored credentials — https://learn.microsoft.com/fabric/data-factory/how-to-use-azure-key-vault-secrets-pipeline-activities
- ADF Change Data Capture (the no-Fabric backend) — https://learn.microsoft.com/azure/data-factory/concepts-change-data-capture-resource
- ADF Google BigQuery V2 connector (Azure-native default copy) — https://learn.microsoft.com/azure/data-factory/connector-google-bigquery
- ADF Oracle connector via self-hosted IR (Azure-native default copy) — https://learn.microsoft.com/azure/data-factory/connector-oracle

> **Which sources exist is tracked in ONE place:** the source-type matrix in
> [`mirrored-database.md`](./mirrored-database.md#mirrored-source-types). This doc
> grades the *wizard flow*; that one grades *coverage*. Splitting the two is
> deliberate — the previous arrangement had a partial source list in three docs
> and they drifted apart, which is how #3762 (BigQuery) and #3763 (Oracle) came
> to be filed for capabilities that had shipped in #1109 on 2026-06-10.

## Azure/Fabric feature inventory → Loom coverage

| Capability (Fabric/Azure)                                    | Loom coverage | Backend per control |
|--------------------------------------------------------------|---------------|---------------------|
| Pick a source type from a gallery of connectors              | ✅ built (**11** source cards — `MIRROR_SOURCES:49-63`, incl. Google BigQuery + Oracle; the 11th is the `DatabricksUC` card, which carries `external:` and routes to the dedicated `mirrored-databricks` editor) | client state |
| Create/select a connection (no plaintext creds)              | ✅ built (ConnectionBuilder + dropdown) | `/api/connections` → Key Vault secretRef |
| Server / database coordinates                                | ✅ built (fields, prefilled from connection) | item state (Cosmos) |
| **BigQuery project id + dataset fields**                     | ✅ built (source-aware step 2) | `state.projectId` + `state.database` (Cosmos) |
| **Oracle host + service name + on-prem gateway (SHIR) + sync user fields** | ✅ built (source-aware step 2) | `state.{server,serviceName,gateway,syncUser}` (Cosmos) |
| Test connectivity before create                              | ✅ built (Verify) | `/api/items/mirrored-database/verify` (real TDS probe for SQL family; source-specific honest note for BigQuery/Oracle). Uses the connection's own login; without one, a tenant admin or a recorded database, see "Access" in [azure-sql-database](azure-sql-database.md) |
| Enumerate source tables                                      | ✅ built (Load tables) | `/[id]/tables` (credential-aware, KV secretRef) + `/source-tables` (pre-create). A PostgreSQL source needs a connection with its own login, a server connected to the mirror, or a tenant admin, see [postgres-flexible-server](postgres-flexible-server.md) |
| Include/exclude a subset of tables                           | ✅ built (checkbox grid + All/None) | persisted to `state.tables` |
| **Include Iceberg tables** (Snowflake only, Fabric Build 2026)| ✅ built (Snowflake-only checkbox in step 3) | persisted to `state.includeIcebergTables` + `mirroring.json` source.typeProperties.includeIcebergTables; threaded into the engine `MirrorSource` on Start |
| Name + review before create                                  | ✅ built (step 4 summary) | POST/PATCH `/api/items/mirrored-database[/id]` |
| Edit an existing mirror's source/tables                      | ✅ built (Edit → same wizard) | PATCH `/[id]` |
| Multi-source binding surface                                 | ✅ built (GET/POST `/[id]/sources`) | item state |
| Start replication → initial load + CDC                       | ✅ built (Start) | ADF CDC → Bronze **Delta** (opt-in) or built-in CSV snapshot engine — both Azure-native |
| Monitor per-table replication (rows/bytes/last sync)         | ✅ built (replication grid) | `state.tablesStatus` |
| Snowflake / Open-mirroring continuous CDC                    | ⚠️ honest-gate | engine returns a disclosed follow-up gate (`no-vaporware.md`) |
| BigQuery / Oracle replication (Azure-native default)         | ⚠️ honest-gate | Start dispatches to ADF copy (Google BigQuery V2 / Oracle connector → ADLS Bronze); gate names the exact linked-service env vars + source grants until configured (`no-vaporware.md`) |

## Backend wiring

- **Credentials** are stored only as a Key Vault `secretRef` on a Loom Connection
  (`connections-store.ts`); the per-item `tables` route resolves the secret server-side
  via `getKeyVaultSecretValue` and never returns/stores it in plaintext.
- **Start** dispatches to **ADF ChangeDataCapture** (`adfcdcs` ARM resource) landing
  Delta in ADLS Bronze when `LOOM_ADF_NAME` + `LOOM_MIRROR_SOURCE_LINKED_SERVICE`
  are set; otherwise the built-in TDS/PG/Cosmos → CSV-in-Bronze engine runs. The
  **ADLS Bronze sink linked service is auto-bound** (`loom_mirror_sink_adls`,
  created from `LOOM_BRONZE_URL` with factory-MI auth by
  `lib/azure/mirror-adf-shared.ts`) and is NOT a prerequisite;
  `LOOM_MIRROR_ADLS_LINKED_SERVICE` only pins a brownfield replacement. **No
  Microsoft Fabric** on either path (`no-fabric-dependency.md`).
- **Bicep:** Console UAMI granted Storage Blob Data Contributor on the lakehouse SA
  (`synapse-storage-rbac.bicep`, default-on for the CSV engine writes); ADF system MI
  already has Storage Blob Data Contributor (`adf.bicep`) for the Delta writes; Key
  Vault Secrets Officer already granted (`keyvault.bicep`). New opt-in env vars wired
  in `admin-plane/main.bicep`.

## Verification

`pnpm tsc --noEmit` clean on all touched files. Vitest
`lib/azure/__tests__/mirror-adf-cdc.test.ts` (5 tests, **green**) locks the CDC spec
shape (source entities = selected tables, AzureBlobFS Delta sink, per-table Bronze
folder) and the honest gates. The test mocks every Azure-SDK-importing module of
mirror-engine, so it runs even though the worktree's shared pnpm store is currently
missing `@adobe/css-tools` / `@azure/abort-controller` (documented store corruption
from parallel agents) that breaks the global jest-dom setup file used by render
suites. Live E2E receipt (ADF run id + ABFS Delta listing) to be attached by the
operator against a real Azure SQL source.

## Ongoing CDC + Snowflake copy runtime (audit-t105)

Ongoing change capture is now built for every directly-readable source, and
Snowflake replicates via a real ADF Copy runtime — all Azure-native, no Fabric:

| Source | Ongoing engine | Backend |
|---|---|---|
| Azure SQL DB / MI / SQL Server | SQL Change Tracking delta, or ADF CDC resource (opt-in) | `azure-sql-client` CHANGETABLE / `adfcdcs` |
| PostgreSQL | watermark-incremental on an auto-detected monotonic column (updated-at / serial) | `postgres-flex-client` pg-wire. **Not** `adfcdcs` — PG is not a valid CDC-resource source (corrected latent wiring). |
| Cosmos DB | `_ts`-watermark incremental (changed docs since last sync) | `cosmos-data-client` `queryItems` with `c._ts > @since` |
| Snowflake | ADF **Copy** pipeline (Delete→Copy full refresh → Bronze **Parquet**) + schedule trigger | `adf-client` `upsertDataset`/`upsertPipeline`/`runPipeline`/`upsertTrigger`; `runMirrorAdfCopy` |

The wizard's **Sync mode** dropdown (snapshot / incremental / continuous) is a
fixed allowlist carried into `mirroring.json` + item state and consumed by Start.
Insert/update fidelity for PG/Cosmos matches the SQL Change-Tracking engine;
physical-delete propagation is a disclosed follow-up across all watermark engines.

Env vars (default-empty / `1h`, threaded root `main.bicep` → `admin-plane`):
`LOOM_MIRROR_COPY_CADENCE` is the operator knob.
`LOOM_MIRROR_SOURCE_LINKED_SERVICE` is a real prerequisite for the ADF CDC engine.
`LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE` and `LOOM_MIRROR_ADLS_LINKED_SERVICE` are
**brownfield overrides** — empty is the supported default and both bindings are
created by Loom (`snowflake-adf.ts` / `mirror-adf-shared.ts`).

`lib/azure/__tests__/mirror-adf-copy.test.ts` locks the Copy spec (Delete→Copy
delete-then-copy, SnowflakeSource → ParquetSink, schedule trigger, the auto-bound
ADLS sink, the pinned-override path, and the lake-level honest gate) and asserts
PostgreSQL never reaches `upsertAdfCdc`.
`scripts/ci/__tests__/adf-keyvault-grant-reachable.test.mjs` locks that the
factory's Key Vault Secrets User grant exists in the SHIPPED compiled ARM and that
its condition is one the checked-in param files can take.
