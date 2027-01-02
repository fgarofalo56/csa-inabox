# loom-migrate — estate-assessment reader (M1)

The backend of the CSA Loom **inbound-migration on-ramp**. An internal-ingress
Container App the Console BFF (`/api/migrate/assess`) calls to **enumerate** a
source estate and hand back a canonical inventory the console's assessment
engine (`apps/fiab-console/lib/migrate/assessment.ts`) turns into a
**migration-readiness report** — every schema, table, model, notebook, and
report mapped to a Loom item type with a `1:1` / `needs-review` effort flag.

## Sources

| `sourceType`     | Enumerated via                                   | Connection prerequisite                     |
|------------------|--------------------------------------------------|---------------------------------------------|
| `snowflake`      | SQL REST API over `INFORMATION_SCHEMA`           | `host`, `token`, `catalog` (database)       |
| `databricks-uc`  | Unity Catalog REST (`/api/2.1/unity-catalog/*`)  | `host` (workspace URL), `token` (PAT); opt. `catalog` |
| `fabric`         | Fabric REST (`/v1/workspaces/{id}/items`)        | `workspaceId`, `token` (Fabric bearer)      |
| `powerbi`        | Power BI REST (`/v1.0/myorg/groups/{id}/*`)      | `workspaceId` (group), `token` (PBI bearer) |

Every connector makes a **real REST call** to the source — no mock data. When a
connection prerequisite is missing the connector returns an **honest gate**
naming exactly what to supply (never a fabricated count).

**No-Fabric-dependency:** the `fabric` / `powerbi` connectors reach
`api.fabric.microsoft.com` / `api.powerbi.com` (or the sovereign-cloud host you
pass as `apiBase`) **only as an inbound migration source** — an operator
explicitly picks that source type and provides credentials. Loom itself needs no
Fabric.

## Endpoints

- `GET /health` — liveness / readiness.
- `GET /capabilities` — which source connectors this build ships.
- `POST /enumerate` — `{ sourceType, connection }` → `{ ok, inventory }`, or
  `{ ok:false, gated:true, gate:{ prerequisite, message } }` when the source
  needs credentials.
- `POST /snowflake` — `{ op, connection, params }`, the browse contract below.
- `POST /copy` — `{ connection, source, sink, cursor }`, see
  [Table copy](#table-copy-post-copy).

## Snowflake browse contract

The Console side is `POST /api/migrate/snowflake` (tenant admin, runtime flag
`n-m1-estate-assess`). It takes a Loom connection id, never a credential:

```json
{ "connectionId": "<loom connection id>", "op": "tables", "database": "SALES", "schema": "PUBLIC" }
```

The op's params sit beside `connectionId` and `op`. The Console loads the
caller's own key-pair Snowflake connection, reads the private key from Key
Vault, signs a 10 minute `KEYPAIR_JWT` and calls this service. The private key
never leaves the Console.

This service's route is `POST /snowflake` (caller key required):

```json
{ "op": "tables",
  "connection": { "host": "https://org-acct.snowflakecomputing.com", "token": "<bearer>",
                  "tokenType": "KEYPAIR_JWT", "database": "SALES", "warehouse": "WH", "role": "R" },
  "params": { "schema": "PUBLIC" } }
```

`tokenType` is `KEYPAIR_JWT`, `OAUTH` or `PROGRAMMATIC_ACCESS_TOKEN`.
`connection.database` is the default for `params.database`.

### Responses

Success, from both layers:

```json
{ "ok": true, "data": { }, "truncated": false }
```

A bounded read has `"truncated": true` and `"cappedBy"`: `maxRows`,
`maxBytes` (32 MiB), `maxPartitions` (64), `timeBudget` (55 s per op) or
`showLimit` (Snowflake returns at most 10,000 rows from SHOW).

Every statement is submitted with `async=true` and then polled. An HTTP 429
on a status check is retried with backoff until the time budget ends.

Failure: `{ "ok": false, "error": "...", "code": "..." }`. The Console route
uses `code: "reader_error"` and keeps this service's code in `readerCode`.

| Reader code | Status | Meaning |
|---|---|---|
| `refused_statement` | 400 | `query` guard. Nothing was sent to Snowflake. |
| `invalid_op`, `invalid_params`, `invalid_host`, `invalid_token`, `invalid_token_type` | 400 | Bad request. |
| `not_found` | 404 | `describe` got no columns. |
| `snowflake_error` | 502 | `error` quotes Snowflake's HTTP status, code, SQLSTATE and message. |
| `unreachable` | 502 | The request did not complete. |
| `still_running`, `deadline` | 504 | No result was read. |
| `rate_limited` | 429 | Status checks were still answered HTTP 429 when the time budget ran out. No result was read. |

A missing connection prerequisite is a gate:
`{ "ok": false, "gated": true, "gate": { ... } }` with status 200. A password
connection is gated this way, because the SQL REST API takes no password.

### Ops

A **table** is `{ "columns": [{ "name", "type" }], "rows": [[...]] }`. Cell
values are strings or null, as Snowflake sends them. Column names are
Snowflake's: upper case from `SELECT`, lower case from `SHOW`.

| op | params | `data` |
|---|---|---|
| `databases` | none | table (`SHOW DATABASES`) |
| `schemas` | `database` | table (`SHOW SCHEMAS`) |
| `tables` | `database`, `schema?` | table plus `icebergKnown`: `TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, IS_ICEBERG, ROW_COUNT, BYTES, COMMENT`. Views are included. `IS_ICEBERG` is absent when `icebergKnown` is false. |
| `describe` | `database`, `schema`, `table` | table of columns: `COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE, COMMENT` |
| `routines` | `database` | sections `procedures`, `functions`; each row ends with `ARG_TYPES` (string array) |
| `definition` | `objectType` (`TABLE`, `VIEW`, `PROCEDURE`, `FUNCTION`, `SCHEMA`), `database`, `schema`, `name` (not for `SCHEMA`), `argTypes?` (routines) | table with one `GET_DDL` cell |
| `warehouses` | none | table (`SHOW WAREHOUSES`) |
| `roles` | none | table (`SHOW ROLES`) |
| `grants` | `role` | table (`SHOW GRANTS TO ROLE`) |
| `policies` | `database?` | sections `maskingPolicies`, `rowAccessPolicies`, `policyReferences` |
| `tags` | `database?` | sections `tags`, `tagReferences` |
| `dependencies` | `database?` | section `objectDependencies` |
| `accessHistory` | `days?` (7, max 365), `maxRows?` (1000, max 10000) | section `accessHistory` |
| `query` | `sql`, `database?`, `schema?`, `maxRows?` (1000, max 10000) | table |

Names are case-sensitive: pass them as the listing ops return them.

**Sections** are `data.sections.<name>`, each either
`{ "ok": true, "columns", "rows", "truncated", "cappedBy"? }` or
`{ "ok": false, "error" }`. A failed section has no rows. When every section
fails the response has `ok: false`. The `SNOWFLAKE.ACCOUNT_USAGE` views
(`policyReferences`, `tagReferences`, `objectDependencies`, `accessHistory`)
need a privileged role, some need Enterprise edition, and they lag real time.

### The `query` guard

One statement starting `SELECT`, `WITH`, `SHOW`, `DESCRIBE` or `DESC`.
Comments, strings, `$$` strings and quoted identifiers are masked first.
Refused before any network call:

- a second statement, or `->>`
- `SYSTEM$` functions and `NEXTVAL`
- `IDENTIFIER(...)` as code. Its argument is a string or variable, and
  Snowflake decodes escapes such as `\x24` to `$`, so the name cannot be
  checked. A column named `identifier`, or the word in a string, is fine.
- a `WITH` that contains `CALL`, `PROCEDURE`, `INSERT`, `UPDATE`, `DELETE` or
  `MERGE` as code. This also refuses a read that uses one of these words as an
  unquoted column name; quote the column (`"DELETE"`).
- text Snowflake might split differently from the guard: a carriage return with
  no line feed outside a string, `/*` inside a block comment, `$$` directly
  after a name or number, and an unquoted stage path running straight into
  `//`, `--`, `/*`, `$$` or `'`

The guard cannot see what a user-defined or external function does, so the
connection's Snowflake role is the real limit on writes.

### `/enumerate` for Snowflake

It polls a 202, reads every partition and applies the same host rule. Past
100,000 tables and views it returns an error, because a partial inventory would
be counted as the whole estate. `connection` also takes `tokenType`,
`warehouse` and `role`, as `/snowflake` does.

Each view carries `meta`, read from `INFORMATION_SCHEMA.VIEWS` in one
statement:

- `ddl`: the `VIEW_DEFINITION` text, never empty
- `ddlMissing`: why there is no text (never both). Snowflake shows a secure
  view's definition only to a role granted the role that owns it.
- `secure: true` for a secure view

Definitions are bounded: 2,000 views, 100,000 characters each, 2,000,000
characters in total. A failed or bounded read still returns the inventory, and
`inventory.notes` says what was not read. Stored procedures and functions are
not in the inventory.

## Table copy (`POST /copy`)

For private deployments, where Snowflake cannot reach the lake: this service
reads one table over the SQL REST API and writes Parquet to Blob storage. The
caller key is required.

```json
{ "connection": { "host": "...", "token": "...", "tokenType": "KEYPAIR_JWT", "warehouse": "...", "role": "..." },
  "source": { "database": "DB", "schema": "S", "table": "T" },
  "sink": { "folderUrl": "https://<account>.blob.core.windows.net/<container>/migrations/<id>/<segment>/run-<nonce>",
            "sas": "<query string, no leading ?>" },
  "cursor": null }
```

Response: `{ "ok": true, "state": "running" | "done", "cursor": {...} | null,
"rows": 123, "totalRows": 456 | null, "files": 2, "notes": ["..."] }`. Send
`cursor` back unchanged until `state` is `done`. The service keeps nothing
between calls.

- The first call checks the table and submits one `SELECT` with a 3600 s
  statement timeout. Every partition comes from that statement, so the copy is
  one snapshot. A statement still running is left running.
- A call works for at most 40 s and writes `part-00000.parquet`,
  `part-00001.parquet` and so on, one per result partition, each with one Put
  Blob. A repeated call overwrites the same file.
- Limits (also in `GET /capabilities`): 10,000,000 rows, 4 GiB uncompressed,
  and 128 MiB per result partition. One copy runs at a time per replica.
- `sink.folderUrl` must be a `migrations/` folder on `.blob.core.windows.net`
  or `.blob.core.usgovcloudapi.net`. Redirects are not followed.

| Code | Status | Meaning |
|---|---|---|
| `invalid_sink`, `invalid_cursor`, `invalid_params` | 400 | Bad request. Nothing was written. |
| `not_found` | 404 | Snowflake lists no such table for this role. |
| `table_changed` | 409 | A column or the table was gone when the `SELECT` was compiled. |
| `result_expired` | 410 | Snowflake no longer has the result. Start again. |
| `table_too_large` | 413 | Over a limit above. |
| `rate_limited` | 429 | Snowflake throttled, or another copy is running. Retry. |
| `sink_rejected` | 502 | Storage refused the write; `error` has its error code. |
| `sink_unreachable` | 502 | Timeout or 5xx from storage. Retry. |
| `row_count_mismatch` | 502 | Rows read differ from Snowflake's count. |
| `snowflake_error`, `unreachable` | 502 | As for `/snowflake`. Also a value that cannot be converted (the column is named, the value is not). |
| `deadline`, `still_running` | 504 | Retry. |

### Parquet types

| Snowflake | Parquet |
|---|---|
| `NUMBER` with scale 0 and precision up to 18 | `int64` |
| other `NUMBER` | `decimal128(p, s)` |
| `FLOAT` | `double`, including NaN and infinity |
| `BOOLEAN`, `DATE`, `BINARY` | `bool`, `date32`, `binary` |
| `TIMESTAMP_NTZ` | timestamp in microseconds, no zone |
| `TIMESTAMP_LTZ`, `TIMESTAMP_TZ` | timestamp in microseconds, UTC |
| `TIME` | string `HH:MM:SS.nnnnnnnnn` (Spark cannot read Parquet `TIME`) |
| `VARCHAR`, `VARIANT`, `OBJECT`, `ARRAY`, `GEOGRAPHY`, anything else | the string Snowflake sent |

Digits below a microsecond and `TIMESTAMP_TZ` offsets are not kept; each such
column gets an entry in `notes`.

## Security

- **Internal ingress only.** The Console BFF is the sole door and audits every
  assessment.
- The Snowflake bearer is sent only to an https host under
  `.snowflakecomputing.com`, with no user, port or path.
- The copy's storage SAS is used for the upload only. It and the bearer are
  kept out of responses and logs.
- The reader holds **no standing source credentials**. Each request carries the
  source connection (URL + a bearer the BFF resolved from Key Vault); it is used
  for that one enumeration and kept nowhere.

## Deploy

`platform/fiab/bicep/modules/data-plane/loom-migrate-aca.bicep` (out-of-band
standalone entrypoint; `admin-plane/main.bicep` is at the 256-param ceiling),
then set `LOOM_MIGRATE_URL` on the Console app. Unset → `/admin/migrate` still
renders (guided empty state) and the assess route honest-gates with a Fix-it.
