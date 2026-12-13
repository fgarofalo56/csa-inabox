# fiab-0013: Shared by default, dedicated on demand

**Status:** Accepted
**Implementation:** pending #5614
**Date:** 2026-12-10
**Locked decision ref:** LD-10

## Context

`auto-bind-by-default.md` made every Loom item bind its own backing service
with no user step. Several provisioners met that rule by creating a NEW Azure
object for every item, which does not scale and does not price:

1. **Eventstream** creates an Event Hub per item
   (`apps/fiab-console/lib/azure/auto-bind-providers.ts`,
   `apps/fiab-console/lib/azure/eventstream-standup.ts`). A Standard Event Hubs
   namespace holds at most 10 event hubs, so the eleventh eventstream in a
   namespace cannot bind.
2. **KQL database** creates an ADX database per item
   (`apps/fiab-console/lib/install/provisioners/kql-db.ts`). That contradicts
   LD-10, which locks the ADX model as a shared cluster per Admin Plane and a
   shared database (since amended: a database per WORKSPACE, see the KQL section
   below).
3. **Spark environment** publish rewrites the shared Synapse Spark pool's spec
   (`apps/fiab-console/app/api/spark-environment/[id]/publish/route.ts`), so
   one item's libraries and settings change every other item's runtime.

Databricks compute had the same shape and is tracked separately by #5613
(fix PR #5620, merged). The three surfaces above are tracked by #5614.

## Decision

**Backing services are shared per Admin Plane / DLZ, or per a narrower
boundary where that boundary is the isolation unit (the Loom workspace, for
the eventstream hub). A dedicated per-item
resource exists only when a user explicitly opts in.** The binding rule is
`.claude/rules/shared-by-default.md`.

- **Shared binding stays zero-touch** (`auto-bind-by-default.md`): creating an
  item binds it into the shared object with no form and no gate.
- **Dedicated is an opt-in, off by default.** The choice is recorded in the
  item's server-owned `provisioning` receipt, never in user-writable state, and
  its cost is disclosed in the gate registry through `GateProvision.costNote`
  (`apps/fiab-console/lib/gates/registry/types.ts`).
- **Isolation inside the shared object ships in the same change as the
  sharing.**
- **Teardown removes only the item's slice**, never the shared object.

### Per-surface models

**Eventstream (Event Hubs).**

- One shared hub per Loom workspace (the workspace is the isolation unit).
- A consumer group per eventstream and destination.
- Every event carries the item id as the user property `loomItemId`; readers
  filter on it, so an item only consumes its own events.
- When a hub nears its consumer-group ceiling (a Standard hub allows 20), new
  eventstreams go to a spill hub at 20 consumer groups.
- When the namespace runs out of hubs, spill namespaces are deployed by bicep,
  not requested from the user. Default: 1 extra Standard namespace, about
  1 throughput unit — the only added cost of this model.
  - **Adopted namespaces (#5614 5c).** A tenant-topology deploy adopts its
    namespace, so the landing-zone module never runs. The admin plane
    (`modules/admin-plane/eventhubs-spill-adopted.bicep`) deploys the spill
    namespaces beside the adopted one (same subscription and resource group;
    region = the adopted namespace's, which discovery records as
    `eventhubs.extra.location`, falling back to the hub region when it was not
    measured). Standard, Entra-only, public access Disabled, private endpoint in
    the hub PE subnet with the servicebus DNS zone group, Console UAMI, ADX and
    adopted-ADF (Data Sender, resolved cross-subscription from `adopt.adf`)
    grants; fixed 1 TU, auto-inflate off. Decision, "Loom-owned": the adopted
    namespace's resource group matches `rg-csa-loom-*`, or the adopt entry sets
    `eventhubs.extra.spill` to `"true"`; `"false"` opts out even in an
    `rg-csa-loom-*` group. A customer-owned namespace gets no spill namespace
    (`deploy-integrity.md` R5: no silent resources beside a customer's
    namespace) and `LOOM_EVENTHUB_SPILL_NAMESPACES` stays empty; the exhaustion
    error then says so. With no adopted factory the ADF grant is skipped.
- Dedicated opt-in: a hub of the item's own.

**KQL database (ADX).**

- **One database per Loom WORKSPACE**, `loomws_<sanitised workspaceId>`
  (sanitised only through `ADX_DATABASE_NAME_RULES`, with a hash suffix when the
  id would be truncated). The first KQL item in a workspace creates it
  idempotently; every later item creates no database. A database deleted out of
  band is re-created on the next open.
- Deterministic table names `<prefix><name>`, where the prefix is
  `t<12 hex of sha256(item id)>_` (derived from the item ID, not the display
  name, so a rename orphans nothing; fixed length, so no item's prefix is a
  prefix of another's), in a folder named with the item's display name. The
  mapping is recorded in the item's `provisioning` receipt
  `{shared:true, database, tablePrefix, folder}`.
- Retention and caching are set as table-level policies, so each item keeps its
  own policy without changing the database's. A bundle's database-level policy is
  never applied to the shared database.
- **Isolation stays database-granular, at the workspace boundary.** (Amended
  2026-12-10, operator decision.) An earlier draft of this ADR specified a
  server-side table-scope guard (`restrict access to`) so items could share one
  DLZ database. That guard was dropped: `restrict` is not a security boundary
  (it is not documented as one, it cannot cover management commands, and it has
  documented escape hatches), and a sound table-scope guard does not exist for
  items that share one database under one principal. So the shared scope is the
  workspace, the same boundary as the eventstream hub: items in one workspace
  share one database and can see each other's tables, which is disclosed in the
  editor; an item in workspace A can never reach workspace B's database
  (`resolveItemDatabase`, `scopeAdxDatabase`, `crossDatabaseReference` and the
  `loomws_*` reference guard, GHSA-v2g8).
- On every KQL item route the database is the item's OWN resolved database. A
  request-supplied database that differs is refused (400, "this item queries its
  own database ...") - a same-workspace sibling's database is never selectable,
  so a sibling's dedicated database stays isolated. Without a provisioning
  receipt, a declared database name is honoured only when it is one the server
  derives for the item (the workspace database, or the deterministic per-item
  name); any other recorded name is refused with a true message. The realtime-hub
  preview, slate-app KQL queries and the semantic-model DirectQuery ADX probe
  resolve the database from the caller's authorized KQL item the same way. The
  Real-Time Dashboard is the one surface whose tiles span the workspace's
  databases (data sources); that reach is unchanged and tracked separately.
- The workspace database is deleted only when its WORKSPACE is deleted, never by
  an item delete (item delete drops only the item's prefixed tables).
- Dedicated opt-in ("Dedicated KQL database"): a database of the item's own, for
  an item that needs isolation from its workspace siblings. Server-owned
  (`provisioning.dedicatedKqlDatabase`, set only by
  `POST /api/items/{kql-database,eventhouse}/[id]/dedicated-db`). Switching after
  the item has tables returns 409 ("move data first"); the platform never moves
  or deletes data automatically.

**Spark environment (Synapse Spark).**

- Environment settings (libraries, Spark properties) apply at session level
  when a notebook or job attached to the environment starts.
- Publish never mutates the shared pool.
- Dedicated opt-in: a dedicated pool named `envp<short-id>`, which publish may
  then configure because the item owns it.

### Migration

Non-destructive. Existing per-item hubs, databases and pools are classified
`dedicated (legacy)` and keep working; nothing is deleted or moved. New items
bind shared. Moving a legacy item onto the shared object is a separate,
user-initiated action.

## Consequences

### Positive

- Eventstream scales past the 10-hubs-per-namespace ceiling.
- KQL matches LD-10 (as amended: a database per workspace) again.
- Publishing one Spark environment no longer changes other items' runtime.
- Idle per-item resources stop accruing cost.

### Negative

- Isolation becomes Loom's job: the consumer-group filter, the table-scope
  guard and the session config are load-bearing code that needs tests and
  mutation runs (`assertion-design.md`).
- Noisy-neighbour risk on shared capacity. Dedicated on demand is the escape
  hatch.
- Two code paths per surface (shared and dedicated) plus the legacy
  classification.

### Neutral

- Spill hubs and spill namespaces add a placement step to binding.
- Per-cloud parity is unchanged: the same model ships to every boundary
  (`cloud-parity.md`).

## Cost

Shared is the cheaper default. The only standing addition is the bicep-deployed
spill capacity for Event Hubs: by default one extra Standard namespace at about
1 throughput unit. ADX and Spark add no resources. Every dedicated opt-in
states its cost through `GateProvision.costNote` before the user confirms it.

## Alternatives considered

| Alternative | Why not chosen |
|---|---|
| Keep per-item resources | Hits the 10-hub namespace ceiling, contradicts LD-10, and bills per item. |
| Dedicated by default, shared on opt-in | Same scaling and cost problems for every user who does not opt out. |
| Ask the user on create | A binding step in front of the editor, forbidden by `auto-bind-by-default.md` and `ux-baseline.md` G2. |
| Delete legacy per-item resources | Destructive and hard to reverse; users may depend on them. |

## References

- Rule: `.claude/rules/shared-by-default.md`
- Related rule: `.claude/rules/auto-bind-by-default.md`
- Issues: #5614 (this decision's work), #5613 (Databricks compute, fix PR #5620)
- Locked decisions: LD-10 in [`docs/fiab/index.md`](../index.md)
- Tenancy: [fiab-0011](0011-tenancy-model.md)
