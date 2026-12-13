# Shared-by-default migration: legacy KQL items

Status: **adoption is not yet decided.** This page covers only step 1 of item 8
of the shared-by-default programme (#5614): a read-only count of the KQL items
that the shared-workspace-database change leaves behind. Nothing here moves,
renames, re-points or deletes anything.

## Background

`kql-database` and `eventhouse` items now bind to one shared ADX database per
workspace, `loomws_<workspace id>`. Two code paths now honour only what the
item's **server-owned** records name (the provisioning receipt, the workspace
database, and `state.adxCreatedDatabases`, which exists only since #5730):

- **Auto-bind** ignores the user-writable `state.kqlDatabase` / `state.database`
  unless a server-owned record names the same database, and binds the receipt's
  database when a receipt exists.
- **The item routes** (`declaredDatabases`, `scopeAdxDatabase`,
  `declaredUnentitledDatabase` in `adx-item-scope.ts`) admit a database from
  `state.databases` only when it is entitled, and answer HTTP 409 when a
  receipt-less item declares a database (`kqlDatabase`, `database` or
  `databaseName`) the server does not record. Before #5730 these admitted the
  declared names.

The item routes, not auto-bind, are what refuse an unentitled `state.databases`
entry (L2). An eventhouse that created extra databases before #5730 has them only
in `state.databases`, **whether or not it has a receipt**.

## Primary class and flags

Each non-recycled item gets one **primary class**:

| Primary class | Meaning |
|---|---|
| `shared` | Receipt carries `shared: 'true'` (or names the item's workspace database). |
| `dedicated` | A server-owned record names an own database (receipt, or `adxCreatedDatabases`). |
| `legacy-L1` | No usable receipt; `state.kqlDatabase` / `state.database` names a non-`loomws_` database no server-owned record names. Auto-bind ignores it and re-points the item to the workspace database; the old database is untouched. |
| `legacy-route` | No usable receipt; only `state.databaseName` (or another declared key) names an unentitled database. The item routes now refuse it (409). |
| `legacy-L2` | None of the above, but `state.databases` names an unentitled database. |
| `unbound` | Nothing in state names an own database. |

Independently of the primary class, four **flags** are computed on every item,
under any receipt (a `dedicated` or `shared` item can carry any of them):

| Flag | Meaning |
|---|---|
| L1 | Auto-bind drops `kqlDatabase` / `database` (no receipt, unowned, non-`loomws_`). |
| L2 | `state.databases` entries (strings **or** `{name}` objects) the item routes no longer admit. |
| route | A receipt-less item declares an unentitled database in `kqlDatabase`, `database` or `databaseName` (the routes refuse it, 409). |
| re-point | A receipt exists but `state.kqlDatabase` names another, unowned database: before #5730 auto-bind bound that one, now it binds the receipt's. |

Items in the recycle bin (`state._recycled` defined and not null) are not
classified; their count is reported separately.

## Run the count

Cosmos is private-endpoint only, so the count runs on the in-VNet runner:

1. Actions, workflow **Shared-by-default legacy KQL count (Commercial,
   read-only)**, `workflow_dispatch`. Leave the inputs blank to use the
   repository's subscription and to resolve the Cosmos account from the deployed
   `loom-console` app.
2. Read the job summary; the result is also the `shared-by-default-legacy-kql`
   artifact (`legacy-kql.json`, `legacy-kql.md`).

The run identity needs Reader on the subscription and the Cosmos DB Built-in
Data Reader role on the `cosmos-loom-*` account. The workflow grants nothing.
Any failed read (auth, HTTP 403, network, a failing page, an empty container)
fails the job with the cause and prints no counts. Every GUID is redacted from
error text.

Locally, with the same access: `LOOM_SUBSCRIPTIONS=<id> node
scripts/csa-loom/shared-by-default-legacy-kql.mjs`. Commercial only; Gov has no
in-VNet runner (#5360), so a Gov count is a follow-up.

## What the output contains, and what it deliberately omits

This repository is public, and step summaries and artifacts are readable by any
signed-in GitHub user (the artifact is kept for 7 days). The output carries no
subscription id, no account name and no database name in clear: counts per
class and flag, and per row the item id, workspace id, type, class, flags, and
each database as a 12-hex sha256 prefix of its name.

**The hash is not a secret.** It is unsalted, so anyone can compute the hash of
a guessable name (for example `loomdb_default` or a display-name-derived name)
and compare; a guessable name can be recovered. It is a correlation handle that
keeps names out of plain text, not protection against a guessing attacker. The
in-VNet adoption step, which can read Cosmos, resolves a hash by hashing the
names it reads. Error text redacts every GUID and the Cosmos account name, and
caps the Cosmos error body at 200 characters after redaction.

| Column | Meaning |
|---|---|
| item / workspace / type | Item id, workspace id, `kql-database` or `eventhouse`. |
| class | The primary class above. |
| database (hash) | sha256 prefix of one legacy name. A row has one line per distinct name. |
| flags | Why the name is reported: any of L1, L2, route, re-point. |
| claimed by N other items | How many **other** items (any type, recycled ones included, since a restore revives them) name the same database in any state key: receipt, `adxCreatedDatabases`, `kqlDatabase`, `database`, `databaseName`, or `databases` (string or `{name}` entries). 0 means only this item refers to it. |
| kql-dashboards in workspace | Count of non-recycled `kql-dashboard` items in the item's workspace. A dashboard has no database of its own; its tiles reach the databases of its workspace's ADX-backed siblings (`siblingAdxDatabases`), so a legacy database named by this item is also reachable through those dashboards. |

A database claimed by 0 other items is a candidate for adoption by its one
item; one claimed by several is shared today by accident, and adopting it for
one item is a decision about the others.

## Keeping the script honest

`scripts/csa-loom/shared-by-default-legacy-kql.mjs` mirrors the TypeScript that
decides these classes (`kqlReceiptDatabase`, `kqlOwnedDatabases`,
`kqlServerState`, `workspaceDatabaseName`, `declaredUnentitledDatabase`,
`declaredDatabases`, `namesOf`). The vitest
`lib/azure/__tests__/legacy-kql-classify-parity-5614.test.ts` runs shared
fixtures through both and fails when they disagree, so a change to the TS that
the script has not followed turns CI red.

## Not decided yet

How, or whether, to adopt L1, L2 and route items (keep them on their database,
move them to the workspace database, or something else) is open. This count
exists to inform that decision.
