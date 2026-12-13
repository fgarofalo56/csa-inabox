# Shared-by-default migration: legacy KQL items

Status: **adoption is not yet decided.** This page covers item 8 of the
shared-by-default programme (#5614): a read-only count of the KQL items that the
shared-workspace-database change leaves behind, the "Dedicated (legacy)" badge,
and a read-only report of per-item Azure objects that are deletion candidates.
Nothing here moves, renames, re-points or deletes anything, and no code path in
the product deletes a legacy resource.

Last count: the 2026-12-13 count found **0 legacy KQL items** (15 KQL items, all
unbound; run 49059654490).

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
| kql-dashboards in workspace | Count of non-recycled `kql-dashboard` items in the item's workspace. A dashboard has no database of its own; its tiles run on the database of an authorized same-workspace KQL database item (data sources, or `resolveDashboardFallback` when none is picked), so a legacy database named by this item is also reachable through those dashboards. |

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

## Legacy classification: what the badge means

An eventstream, KQL database or eventhouse editor shows a badge next to its
header when the item's backing is not the shared default. The classification
(`apps/fiab-console/lib/azure/backing-classification.ts`) reads only the
server-owned `state.provisioning` receipt. It never reads `state.transportHub`,
`state.ehId`, `state.kqlDatabase` or `state.database`, which a user can write.

| Class | Receipt | Badge |
|---|---|---|
| `shared` | `shared: 'true'`, or the receipt names the workspace hub / `loomws_` database | none |
| `dedicated` | `shared: 'false'` or the dedicated opt-in flag, with its own hub or database | **Dedicated** |
| `dedicated-legacy` | a flat receipt from before #5614 (a hub or database, no `shared` key) | **Dedicated (legacy)** with an info popover |
| `unbound` | no receipt names a hub or database | none |

"Dedicated (legacy)" means the item predates shared backing. It keeps its own Event
Hub or ADX database, and it keeps working unchanged: its binding still resolves
that hub or database. Nothing is moved or deleted automatically.

This is a different cut from the count above. The count's `legacy-L1` / `L2` /
`route` classes look at user-writable state to find items whose recorded database
auto-bind now ignores; the badge looks only at the receipt, so an item with no
receipt shows no badge however its state reads.

## Report per-item objects: `--report-legacy`

```bash
scripts/csa-loom/shared-by-default-inventory.sh --subscription <name-or-id> --report-legacy
```

Read-only ARM, like the rest of that script (GET only; the script's own self-check
greps prove no write verb). It adds a section titled "PER-ITEM backing (legacy or
dedicated opt-in)", listing:

- per-item eventstream hubs in Loom's Event Hubs namespaces, split into transport
  hubs and `-out` sink hubs (platform hubs, LHDS hubs and `loom-ws-*` shared hubs
  are excluded);
- ADX databases that are neither platform databases (`loomdb_*`) nor shared
  workspace databases (`loomws_*`), on **Loom clusters only**: a cluster named
  `adx-csa-loom-*` (the `admin-plane/adx-cluster.bicep` default), or one named
  with `--loom-adx-cluster <name>` (repeatable). Any other cluster is counted as
  "not Loom, skipped" and its databases are never listed, so a customer's own ADX
  databases in a brownfield subscription cannot appear.

It prints the counts, the subscription and a UTC timestamp. Matching is on name
shape only, because the script reads ARM and not the item receipts: a name is
not proof that a Loom item owns it, and a post-#5614 **Dedicated** opt-in has the
same shape as a legacy item. Both are listed; telling them apart takes the item
receipt, which is part of the operator's review. If an ADX cluster is Stopped, ARM
refuses the database list; that cluster is reported **unread** with the reason,
never as zero. If the subscription-level namespace or cluster list itself fails,
the matching counts print **UNREAD** (null in `--json`), never 0. The script never
starts a cluster.

The same run's summary now counts `loomws_*` databases separately
(`workspace`) instead of as per-item.

## Deletion mechanism

There is none in the product yet, by design. The route is:

1. An operator runs `--report-legacy` and reviews the candidates against the items
   (the item receipts, and the Cosmos count above).
2. The operator approves a list: exact hub and database names, reviewed per name.
3. A separate, later, explicit action deletes only the approved names. It is not
   part of this change and carries its own review.

An item flagged **Dedicated (legacy)** keeps its backing until step 3 names it.
Removing a hub or database an item still points at breaks that item, so approval
checks that no live item's receipt names the object.

## Not decided yet

How, or whether, to adopt L1, L2 and route items (keep them on their database,
move them to the workspace database, or something else) is open. This count
exists to inform that decision.
