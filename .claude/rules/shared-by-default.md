# SHARED BY DEFAULT — dedicated only on explicit opt-in (die-hard rule)

**Effective: 2026-12-10. Scope: every CSA Loom item type, provisioner,
auto-bind provider, API route, teardown path and bicep module that places an
item on a backing Azure service (Event Hubs, ADX, Synapse Spark, Databricks
compute, and any service added later). All branches, all contributors (human
or agent). This rule sits ABOVE convenience: a per-item Azure resource created
because it was the easiest thing to bind is a DEFECT, not a design choice.**

## The rule

**Backing services are SHARED per admin plane / Data Landing Zone (DLZ)**, or
per a narrower boundary where that boundary is the isolation unit (the Loom
workspace, for the eventstream hub and the KQL database). An item gets a slice of the shared object: a consumer group, a folder and its
tables, a session's configuration. An item gets its OWN Azure resource only
when a user explicitly opts in to dedicated capacity.

Per-item resources do not scale and do not price. A Standard Event Hubs
namespace holds at most 10 event hubs, so a hub per eventstream stops working
at the eleventh item. A database per KQL item contradicts LD-10 (shared
cluster per admin plane, database per workspace — `docs/fiab/index.md`). A publish
that rewrites the shared Spark pool changes every other item's runtime.

The decision record is `docs/fiab/adr/0013-shared-by-default.md`.

## What "done" means

1. **Shared is the default and it is zero-touch.** Creating an item binds it
   into the shared object for its admin plane / DLZ, with no user step, per
   `auto-bind-by-default.md`. There is no "choose shared or dedicated" form in
   front of the editor.
2. **Dedicated is an explicit opt-in, off by default.** It is:
   - **recorded in the item's server-owned `provisioning` receipt** — the
     receipt the provisioning path writes after the item exists
     (`CREATE_CLEARED_STATE_KEYS` in `apps/fiab-console/lib/azure/auto-bind.ts`).
     The choice is never read from user-writable item state, and is never
     settable through a create body or a PATCH;
   - **cost-disclosed in the gate registry** via `GateProvision.costNote`
     (`apps/fiab-console/lib/gates/registry/types.ts`), so the bill is stated
     on the button, before it is pressed;
   - **never a gate.** Declining dedicated changes nothing: the item works on
     the shared object.
3. **Isolation inside the shared object ships in the SAME change as the
   sharing.** Sharing without isolation is not done:
   - **Event Hubs:** a consumer group per item (per eventstream and
     destination) plus a filter on the item-id user property, so an item only
     reads its own events.
   - **ADX:** one shared database per Loom workspace (`loomws_<workspaceId>`),
     with a folder per item and deterministic item-prefixed table names.
     Isolation is database-granular at the WORKSPACE boundary: the server-side
     database guards refuse any reference to another workspace's database.
     Items in the same workspace can see each other's tables, because KQL
     `restrict` is not a security boundary and no sound per-table guard exists
     under one principal (operator decision 2026-12-10, ADR 0013). An item
     that needs isolation from its workspace siblings opts into a dedicated
     database. Every route that runs KQL resolves the database from the item
     (`guardAdxItemRequest` + `scopeAdxDatabase`), never from a request value,
     and refuses KQL text that names any other database (`database()`,
     `cluster()`, `.alter|.show|.drop database X`, `.show databases`,
     `.show cluster`); the seed path runs only create/alter commands on the
     item's own prefixed tables.
   - **Spark:** session-level configuration (libraries, Spark properties)
     instead of mutating the shared pool.
4. **Teardown removes only the item's slice.** Deleting an item drops its
   consumer groups, its tables and folder, its session config — never the
   shared hub, the shared database or the shared pool.
5. **Names stay deterministic and inspectable.** The slice an item owns is
   derived from the item id and recorded in its receipt, so the mapping is read,
   never guessed. This departs deliberately from `auto-bind-by-default.md` §2
   (backing object named exactly like the item): display names are mutable and
   can collide, a shared object holds many items, and the receipt makes the
   mapping inspectable. See "Relationship to the other rules".

## Explicitly forbidden

- Creating an Event Hub, ADX database, Spark pool or other billable Azure
  object per item on the default path.
- Mutating a shared object (pool spec, database policy, namespace settings) to
  serve one item.
- Deleting a shared hub, shared database or shared pool because one item was
  deleted.
- Shipping sharing without the isolation in §3, or isolation "as a follow-up".
- Recording the dedicated choice anywhere a user can write it directly.
- A dedicated opt-in with no `costNote`, or one that is on by default.
- A "dedicated or shared?" prompt that blocks the editor's first open.

## Allowed (with disclosure)

- **Dedicated on demand**: a user-chosen dedicated resource, with the choice in
  the `provisioning` receipt and its cost in the gate registry.
- **Dedicated (legacy)**: per-item resources that predate this rule. They are
  classified `dedicated (legacy)` and kept, not deleted. Migration is
  non-destructive (ADR 0013).
- **Platform-owned shared objects with a fixed name** (for example the
  workspace-monitor database `loomdb_workspace_monitor`). They are shared by
  construction and teardown must already skip them.
- **Spill capacity deployed by bicep** when a shared object fills up (a spill
  hub or spill namespace for Event Hubs) — deployed by the platform, never
  requested from the user.

## Known violations (tracked by #5614)

| Surface | Today | Where |
|---|---|---|
| eventstream | an Event Hub per item | `apps/fiab-console/lib/azure/auto-bind-providers.ts` (`ensureEventHub`), `apps/fiab-console/lib/azure/eventstream-standup.ts` (`createEventHub`) |
| kql-database | an ADX database per item, contradicting LD-10 | `apps/fiab-console/lib/install/provisioners/kql-db.ts`, `apps/fiab-console/lib/azure/auto-bind-providers.ts` (`createDatabase`) |
| spark-environment | publish rewrites the shared Synapse pool | `apps/fiab-console/app/api/spark-environment/[id]/publish/route.ts` (`upsertSparkPool`) |

Databricks compute is tracked separately by #5613 (fix PR #5620, merged).

## Relationship to the other rules

- **Refines `auto-bind-by-default.md`**: that rule says the platform binds the
  backing service for you; this rule says WHAT it binds to by default — the
  shared object, not a new one. Dedicated is opt-in and never a gate, so it
  cannot reintroduce a binding step.
- **Shared slices and `auto-bind-by-default.md` §2 (name-match)**: for a slice
  inside a shared object, §2 is satisfied by the item's server-owned receipt
  mapping — display name → item-id-derived slice (consumer-group names, table
  prefix) — with the display name used as the human-visible label (for example
  the KQL folder). The shared object itself carries the platform name. A
  dedicated (opt-in) resource still follows §2 exactly.
- Reinforces `ux-baseline.md` **G2 (zero day-one gates)**: the dedicated
  opt-in is an option on a working item, not a precondition.
- `cloud-parity.md` applies unchanged: the shared model and its isolation ship
  to every boundary, and spill capacity is deployed by the bicep for each
  boundary.
- `no-vaporware.md`: an isolation claim must be backed by the real filter,
  guard or session config — not by naming convention alone.

## How to spot a violation

```bash
# Per-item Event Hubs on the eventstream path (hits the known violation today):
grep -n "createEventHubIn(\|createEventHub(\|ensureEventHub(" \
  apps/fiab-console/lib/azure/auto-bind-providers.ts \
  apps/fiab-console/lib/azure/eventstream-standup.ts
# Per-item ADX databases (each hit must be a shared or platform-owned DB):
grep -rn "createDatabase(" apps/fiab-console/lib/install/provisioners \
  apps/fiab-console/lib/azure/auto-bind-providers.ts
# Shared Spark pool mutated from an item route (only the pool's OWN item
# type, synapse-spark-pool, may write its pool):
grep -rn "upsertSparkPool" apps/fiab-console/app/api
```

The first two greps hit per-item creation sites today; the third hits the
spark-environment publish route. The `createDatabase(` hit in
`apps/fiab-console/lib/install/provisioners/workspace-monitor.ts` is expected
and allowed: it creates the platform-owned shared database. Bicep-deployed spill
capacity is planned (#5614), not yet a named module. A hit is a candidate violation: triage it at
every PR. Once a site is fixed, its grep becomes a regression guard, and a
clean result proves only that these call names are absent — not that no
per-item resource is created by another name.

## Verification per merge

A PR touching a covered surface shows, from a clean create of TWO items of the
same type: both items bound to the SAME shared object, each with its own slice
(consumer group / folder + tables / session config); one item cannot read the
other's data; deleting one leaves the shared object and the other item
working. A dedicated opt-in additionally shows the receipt entry and the
`costNote` the user saw. Per `ux-baseline.md` G1 that receipt is a live run,
not tsc + vitest.
