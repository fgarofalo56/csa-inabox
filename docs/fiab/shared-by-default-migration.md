# Shared-by-default migration: legacy KQL items

Status: **adoption is not yet decided.** This page covers only step 1 of item 8
of the shared-by-default programme (#5614): a read-only count of the KQL items
that the shared-workspace-database change leaves behind. Nothing here moves,
renames, re-points or deletes anything.

## Background

`kql-database` and `eventhouse` items now bind to one shared ADX database per
workspace, `loomws_<workspace id>`. Auto-bind only honours a database named in
the item's **server-owned** records (the provisioning receipt and
`state.adxCreatedDatabases`). The user-writable keys `state.kqlDatabase` and
`state.database` are ignored unless a server-owned record names the same
database. Two classes of existing item are therefore affected once the change
is deployed:

| Class | Shape | What auto-bind does after the deploy |
|---|---|---|
| **L1** | No usable receipt; `state.kqlDatabase` or `state.database` names a non-`loomws_` database that no server-owned record names. | Ignores that value and re-points the item at its workspace database. The old database is left untouched. |
| **L2** | Eventhouse whose databases are recorded only in `state.databases` (the UI mirror), not in `state.adxCreatedDatabases`. | Fails closed for those databases. |

The remaining classes need no action: `shared` (receipt carries `shared: 'true'`),
`dedicated` (a server-owned record names an own database) and `unbound`
(nothing in state names an own database).

## Run the count

Cosmos is private-endpoint only, so the count runs on the in-VNet runner:

1. Actions, workflow **Shared-by-default legacy KQL count (Commercial,
   read-only)**, `workflow_dispatch`. Leave the inputs blank to use the
   repository's subscription and to resolve the Cosmos account from the deployed
   `loom-console` app.
2. Read the job summary; the full result is the `shared-by-default-legacy-kql`
   artifact (`legacy-kql.json`, `legacy-kql.md`).

The run identity needs Reader on the subscription and the Cosmos DB Built-in
Data Reader role on the `cosmos-loom-*` account. The workflow grants nothing.
Any failed read (auth, HTTP 403, network, a failing page, an empty container)
fails the job with the cause and prints no counts.

Locally, with the same access: `LOOM_SUBSCRIPTIONS=<id> node
scripts/csa-loom/shared-by-default-legacy-kql.mjs`.

This is Commercial only. Gov has no in-VNet runner (#5360), so a Gov count is a
follow-up.

## Reading the output

The summary has a count per class and, for each legacy row:

| Column | Meaning |
|---|---|
| item | The item id. |
| workspace | The workspace id the item lives in. |
| type | `kql-database` or `eventhouse`. |
| class | `legacy-L1` or `legacy-L2`. |
| database | The legacy database name taken from the item's state. |
| claimed by other items | Ids of **other** items (any type) whose state names the same database, via the receipt, `adxCreatedDatabases`, `kqlDatabase`, `database` or `databases`. Empty means only this item refers to it. |

The last column is the adoption-risk signal: a database named by exactly one
item is a candidate for adoption by that item; one named by several items is
shared today by accident, and adopting it for one item would be a decision
about the others.

## Keeping the script honest

`scripts/csa-loom/shared-by-default-legacy-kql.mjs` mirrors the TypeScript that
decides these classes (`kqlReceiptDatabase`, `kqlOwnedDatabases`,
`kqlServerState`, `workspaceDatabaseName`). The vitest
`lib/azure/__tests__/legacy-kql-classify-parity-5614.test.ts` runs shared
fixtures through both and fails when they disagree, so a change to the TS that
the script has not followed turns CI red.

## Not decided yet

How, or whether, to adopt L1 and L2 items (keep them on their database, move
them to the workspace database, or something else) is open. This count exists
to inform that decision.
