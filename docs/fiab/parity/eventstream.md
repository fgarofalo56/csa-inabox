# eventstream — parity with Fabric Eventstream (Real-Time Intelligence)

Source UI: https://learn.microsoft.com/fabric/real-time-intelligence/event-streams/eventstream-rest-api
Editor: `apps/fiab-console/lib/editors/phase3-editors.tsx` → `EventstreamEditor`
Designer: `apps/fiab-console/lib/components/eventstream/visual-designer.tsx`

## Fabric feature inventory (grounded in Learn)

The Fabric Eventstream is a visual streaming topology with four component
arrays — **sources**, **operators**, **destinations**, **streams** — edited on
a node/edge canvas with a per-node config panel.

| Capability | Fabric behavior |
| --- | --- |
| Visual canvas (nodes + edges) | Drag sources → operators → destinations |
| Add source | Event Hubs, IoT Hub, Kafka/Custom endpoint, CDC, **Sample data** |
| Add operator | Filter, Aggregate, Group By, Manage-fields (project), Union, Join |
| Add destination | Eventhouse/KQL, Lakehouse, Activator (Reflex), Derived stream, Custom endpoint |
| Per-node config | Edit namespace / consumer group / table / DAX-like expression |
| Save / Publish | Persist topology; create the Eventstream item |
| Round-trip definition | `getDefinition` returns the live `eventstream.json` topology |
| Node Activate/Deactivate | Portal-only toggle (NOT in public REST) |

## Loom coverage

| Inventory row | State | Notes |
| --- | --- | --- |
| Visual canvas (sources → transforms → destinations) | ✅ built | `VisualDesigner` columns + selectable node cards + inspector |
| Add source (Event Hubs / IoT Hub / Kafka / CDC / Sample) | ✅ built | ribbon + palette; per-kind inspector fields |
| Add operator (Filter / Aggregate / Group By / Project / Union / Join) | ✅ built | ribbon + palette |
| Add destination (Kusto / Lakehouse / Event Hubs / Reflex / Derived) | ✅ built | inspector fields per sink kind |
| **Destination wizards → real ASA outputs** | ✅ built (NEW) | KQL DB/Lakehouse/Event Hub/Activator destination forms create real ASA outputs (Azure-native, no Fabric). See `## Destination → Azure Stream Analytics output`. |
| Per-node config edit | ✅ built | inline inspector forms (no raw JSON required) |
| JSON view (advanced) | ✅ built | Monaco JSON editor, two-way synced with the canvas |
| Save topology (Cosmos) | ✅ built | `PUT /api/items/eventstream/[id]` → Cosmos state (now persists multi `sources`/`sinks` arrays too) |
| **Create on /new** | ✅ built (NEW) | `NewItemCreateGate` mints the Cosmos item so Save works (previously 404'd) |
| **Provision to Azure (canvas → real EH + ASA)** | ✅ built (NEW) | `POST /api/items/eventstream/[id]/provision` — Azure-native DEFAULT, no Fabric. source→transform→destination maps to a real Event Hub (transport) + Stream Analytics job (transform). Receipt = ARM resource IDs for both. |
| Publish to Fabric (create/update real item) | ✅ built | `POST /api/items/eventstream/[id]/publish` → `publishEventstream` (definition REST) — opt-in Fabric backend |
| **Pull live topology from Fabric** | ✅ built (NEW) | `GET /api/items/eventstream/[id]/definition` → `getEventstreamDefinition`, decodes Base64 → designer |
| Node Activate/Deactivate | ⚠️ honest-gate | ASA path: start/stop in the Stream Analytics editor. Fabric path: portal-only toggle, not in public Fabric REST |

## Backend per control

| Control | Backend |
| --- | --- |
| Create (/new) | `POST /api/cosmos-items/eventstream` (Cosmos) |
| Save | `PUT /api/items/eventstream/[id]` → `saveItemState` (Cosmos) |
| **Provision to Azure** | `POST /api/items/eventstream/[id]/provision` → `eventhubs-client` (shared workspace hub + this item's consumer groups via `ensureSharedHubSlice`; an own hub via `createEventHub`/`createConsumerGroup` only for a dedicated or legacy item — see `## Shared workspace Event Hub`; `listNamespaceKeys`) + `stream-analytics-client` (`createOrUpdateJob`, `createOrUpdateInput`, `createOrUpdateOutput`, `saveTransformation`). SAQL is compiled from the canvas transform nodes (filter → WHERE; aggregate/group-by → windowed GROUP BY). |
| Publish to Fabric (opt-in) | `publishEventstream` → `POST /v1/workspaces/{ws}/eventstreams` or `.../updateDefinition` |
| Pull from Fabric | `getEventstreamDefinition` → `POST /v1/workspaces/{ws}/eventstreams/{id}/getDefinition` |

Azure-native default (no Fabric required): the "Provision to Azure" action is
the DEFAULT realization path per `.claude/rules/no-fabric-dependency.md`. Honest
Azure infra-gates: Event Hubs namespace unset → 503 naming `LOOM_EVENTHUB_NAMESPACE`;
Stream Analytics unset → `partial:true` with the Event Hub still provisioned and
a hint naming `LOOM_ASA_RG`; DoD/IL5 regions (no ASA) → `partial:true` disclosing
the transform must run on an alternative processor. Bicep:
`platform/fiab/bicep/modules/landing-zone/eventhubs.bicep` (namespace + UAMI
Contributor/Data Owner) and `stream-analytics.bicep` (UAMI Stream Analytics
Contributor on the RG); new env `LOOM_ASA_LOCATION` wired in `admin-plane/main.bicep`.

Honest infra-gate (Fabric path): when the Console UAMI is not authorized in
Fabric, the publish/pull route surfaces the verbatim 401/403 + remediation hint
("enable Service principals can use Fabric APIs"; add UAMI to the workspace).

## Shared workspace Event Hub (#5614, shared by default)

Rule: `.claude/rules/shared-by-default.md`; decision: `docs/fiab/adr/0013-shared-by-default.md`.
A Standard Event Hubs namespace holds 10 hubs, so a hub per eventstream stopped
working at the eleventh item. Placement is now decided by ONE pure function,
`resolveEventstreamHubPlacement` in `apps/fiab-console/lib/azure/backing-name.ts`,
which both the auto-bind provider (`eventstreamAutoBind`) and the stand-up
(`standUpEventstreamAzure`) call.

| Item state | Hub | Consumer groups | Teardown receipt |
| --- | --- | --- | --- |
| New item (default) | `loom-ws-<workspace id>` — one per workspace, created once | `<slice>asa` + `<slice>to-<dest>` | `shared: true` + this item's groups; delete drops only them |
| Dedicated opt-in | the item's own hub, named from its display name (pre-#5614 mapping) | historical names (`asa-input`, `<dest>`) | `shared: false`; delete removes the hub |
| Legacy (already on its own hub) | unchanged, never migrated | unchanged | unchanged |

- **Slice** (`eventstreamConsumerGroupSlice`): `es` + the first 12 `[a-z0-9]`
  characters of the ITEM ID (zero-padded) + an 8-hex FNV-1a hash of the full
  id + `-`. Always 23 characters; the body contains no `-`, so slices are
  prefix-free. Consumer-group names stay inside 50 characters and `[a-z0-9-]`.
- **Shared hub name** (`sharedWorkspaceEventHubName`): lower-cased workspace id,
  runs outside `[a-z0-9]` become `-`; an id the sanitiser changed (or longer
  than 64) gets `-<hash>` so ids differing only in case never share a hub.
- **Item-scoped events.** `POST /api/items/eventstream/[id]/events` stamps the
  user property `loomItemId=<item id>` on every event (a caller-supplied value
  is overwritten) and passes the caller's `partitionKey` through unchanged.
  Every send that carries properties uses the batch envelope
  (`application/vnd.microsoft.servicebus.json`), even for one event, because
  `UserProperties` only reaches the service inside that body. The item's Stream
  Analytics query on a shared hub opens with a server-built step,
  `WITH loomScoped AS (SELECT * FROM [input-eh] TIMESTAMP BY EventEnqueuedUtcTime
  WHERE GetMetadataPropertyValue([input-eh], '[User].[loomItemId]') = '<id>')`,
  and every user filter, group-by and window applies to `loomScoped`, so no user
  expression can reach the item predicate. Its output rows carry
  `'<id>' AS loomItemId`. The editor preview on a shared hub lists only this
  item's events.
- **The SQL operator is scoped the same way**
  (`POST /api/items/eventstream/[id]/sql-operator`, `lib/azure/eventstream-asa-query.ts`).
  The job is always the item's own (`asaJobNameForItem`); an `asaJobName` in the
  body is ignored. When the item's placement is shared, or the job's live inputs
  read a `loom-ws-` hub, the pushed text is the `loomScoped` step followed by the
  user's query. A query or canvas fragment that names a stream input (`input-eh`
  or any other stream alias the job lists, bracketed or not, any case) or defines
  `loomScoped` is refused with 400 (`saql_scope_violation`) before anything is
  written. The check runs on the raw text as well as with comments and literals
  stripped, so a literal that merely mentions `input-eh` is refused too. If the
  job's inputs cannot be read, the query is saved to the item but not pushed,
  and the response says so. Test Query feeds the caller's sample events through
  an unfiltered `loomScoped`, because typed samples carry no `loomItemId` and no
  hub data is read.
- **Other routes that could read a shared hub refuse it (409):** the generic
  `PUT /api/items/stream-analytics-job/[name]/query` (`shared_hub_query_refused`)
  for a job whose input reads a `loom-ws-` hub, and fails closed (502) when the
  inputs can't be read; `PUT /api/items/stream-analytics-job/[name]/inputs`
  (`shared_hub_input_refused`); and the eventhouse
  `POST /api/items/eventhouse/[id]/ingest` `kind:'eventhub'` data connection
  (`shared_hub_data_connection_refused`).
- **Trust boundary: the workspace.** A custom-app sender holds a Send SAS on the
  shared hub, so a producer in one workspace can send events labelled with a
  sibling item's `loomItemId`. Item scoping isolates what an item READS; it does
  not authenticate who wrote an event. Use **Dedicated Event Hub** when producers
  need isolating from each other.
- **Preview can be starved.** The events preview peeks a bounded batch from the
  shared hub and then keeps this item's events, so a busy sibling can fill the
  batch and leave the preview empty even when this item has events.
- **Event Hub destinations** write to ONE shared workspace sink hub
  `loom-ws-<workspace id>-out`; each row carries `loomItemId` in its payload.
  (ASA `propertyColumns` would carry it as a user property instead; the
  output client does not expose that field yet.)
- **Capacity and spill-over** (`lib/azure/eventhubs-allocator.ts`). A Standard
  hub holds 20 consumer groups (`$Default` included) and a Standard namespace
  10 hubs. A new item is placed by `allocateEventstreamHub`: it tries the
  workspace hub `loom-ws-<ws>`, then `loom-ws-<ws>-2`, `-3`, ... and takes the
  first that has room for ALL of the item's consumer groups (existing groups +
  the item's missing groups <= 20). A hub that does not exist yet is created in
  the first namespace with a free hub slot: the main namespace, then each name in
  `LOOM_EVENTHUB_SPILL_NAMESPACES` in order. Sinks are per shared hub
  (`<hub>-out`, same namespace as the hub); an item that needs its sink hub
  reserves two slots (hub + sink), otherwise one.
  - **Sticky.** The chosen hub and namespace are recorded (`state.transportHub`,
    `state.eventHubNamespace`, and the shared receipt's `eventHubNamespace`) and
    reused exactly on every later open, send, preview and stand-up. An item is
    never re-placed, even if its hub later fills. Every reader resolves the
    namespace through `eventHubsConfigForItem` / `eventHubsNamespaceForItem`; a
    recorded namespace that is not the main or a configured spill namespace is
    ignored (item state is user-writable and the Console token would follow it).
    Legacy and dedicated items keep their own hub in the main namespace.
  - **Spill namespaces** are deployed by `platform/fiab/bicep/modules/landing-zone/eventhubs.bicep`
    (`spillNamespaceCount`, default 1; root param `eventHubSpillNamespaceCount`):
    Standard, named `<main>-spill<N>`, public access Disabled, private endpoint +
    DNS zone group, diagnostics, and the same Console UAMI grants (Data Owner,
    Contributor, Data Receiver). Their names reach the Console as
    `LOOM_EVENTHUB_SPILL_NAMESPACES` (single-sub: `admin-plane/main.bicep`; DLZ
    attach: `hub-console-dlz-env.bicep`). For an ADOPTED namespace that Loom
    owns (resource group `rg-csa-loom-*`, or adopt `eventhubs.extra.spill` =
    `"true"`; `"false"` opts out) the admin plane deploys them via
    `modules/admin-plane/eventhubs-spill-adopted.bicep` (#5614 5c); a
    customer-owned adopted namespace gets none. See ADR 0013.
  - **Exhaustion** returns a classified 409 `eventhubs_capacity_exhausted` (a
    subclass of `EventHubConsumerGroupCapError`) naming the cap that was hit
    (10 hubs per namespace, with each namespace's count; and 20 groups per hub
    when the workspace hub was also full) and the remedy: with spill namespaces
    configured, raise `eventHubSpillNamespaceCount` and redeploy; with none
    configured, the message says so and states the ownership rule above (raising
    the count does nothing for a customer-owned adopted namespace); or delete unused hubs (legacy per-item
    hubs count against the cap). **Dedicated Event Hub** also needs a free hub
    slot, so it helps only after one is freed. An item whose own groups cannot
    fit one hub (> 19 destinations) is told that spill-over does not help.
  - **Could not read is not "full".** If any namespace cannot be listed the
    allocator fails closed with 503 `eventhubs_capacity_unreadable` ("capacity
    was NOT determined ... not a capacity failure") and creates nothing.
  - A direct per-hub overflow (a race past the allocator's read) still returns
    `EventHubConsumerGroupCapError` (409, `eventhub_consumer_group_cap`).
  - **Cloud status.** Supported-in-code in every boundary (the params are
    cloud-neutral and no boundary param file overrides the default of 1);
    verified by `az bicep build` + `build-params` for Commercial, GCC-High, IL5,
    DoD and GCC. No boundary has deployed it yet (merged, not deployed). In the
    `tenant` topology the spill namespaces ride the DLZ deploy.
- **ADX data connections from a shared hub are refused, not filtered.** An ADX
  Event Hubs data connection reads the whole hub through one consumer group, and
  the connector maps event SYSTEM properties to columns, not custom application
  properties, so an update policy has no `loomItemId` to filter on: it would
  ingest every item's events. `POST /api/items/kql-database/[id]/data-connections`
  returns 409 `{ ok:false, code:'shared_hub_data_connection_refused' }` for a
  source hub in Loom's namespace that is a shared hub — found from the
  workspace's eventstream items' stored placement (`eventstreamsOnSharedHub`,
  which names them in the message) or the reserved `loom-ws-` prefix — and points
  at the eventstream's "Dedicated Event Hub" checkbox. A dedicated or legacy hub
  still connects. The KQL database wizard shows the message; it has no one-click
  switch (the switch lives on the eventstream). An eventstream's own KQL
  destination is unaffected: its ASA job already filters on the item.
- **Custom-app sources** (`POST /api/items/eventstream/[id]/source`, kind
  `custom-app`) on a shared item use the workspace hub plus the item's consumer
  groups — no per-source hub — and the endpoint returns
  `userProperties: { loomItemId: <item id> }`, which every event an external app
  sends must carry. A dedicated or legacy item keeps its per-source hub.
- **Dedicated Event Hub** (opt-in, off by default):
  `GET|POST /api/items/eventstream/[id]/dedicated-hub` writes
  `state.provisioning.dedicatedEventHub` (server-owned; the generic PATCH cannot
  set it). Turning it on for a shared-bound item stands the item up on its own
  hub and deletes its groups from the shared hub. Turning it off on a live own
  hub is refused (409): moving back is a migration, not a setting. Cost note:
  the `opt-in-dedicated-event-hub` entry of `AZURE_SERVICES_DEDICATED_OPT_INS`
  in `lib/gates/registry/azure-services.ts`. Toggle component:
  `lib/editors/eventstream/dedicated-hub-toggle.tsx`, mounted in
  `lib/editors/phase3/eventstream-editor.tsx` above the designer tabs.

Clouds: the same code path runs in every boundary; no boundary was exercised
live by this change (unit tests only).

## Destination → Azure Stream Analytics output (Azure-native, no Fabric)

Per `no-fabric-dependency.md`, every Eventstream destination is materialized on
an **Azure-native** backend by default. The editor's "Push destinations to ASA"
control (and the per-kind Destination ribbon actions) map each saved sink node
to a real Azure Stream Analytics **output** via ARM PUT. After the ASA job is
started, transformed events land in the destination (rows in ADX, files in
ADLS, events in the Event Hub).

| Loom sink kind | ASA datasource type | Azure-native target | Auth (default) |
| --- | --- | --- | --- |
| `kusto` (KQL Database) | `Microsoft.Kusto/clusters/databases` | Azure Data Explorer cluster + table | MSI — ASA MI needs `AllDatabasesIngestor` on the cluster |
| `lakehouse` | `Microsoft.Storage/Blob` | ADLS Gen2 account + container + path pattern | MSI — ASA MI needs `Storage Blob Data Contributor` |
| `eventhub` | `Microsoft.EventHub/EventHub` | Azure Event Hubs namespace + hub | MSI (or SAS key) |
| `reflex` (Activator) | `Microsoft.EventHub/EventHub` | Event Hub that Activator/an Azure Monitor alert consumes | MSI (or SAS key) |
| `derivedStream` | — | In-stream fan-out only; no external output | n/a |

| Control | Backend |
| --- | --- |
| Push destinations to ASA | `POST /api/items/eventstream/[id]/asa-sync` → `createOrUpdateOutput` (ARM PUT `.../streamingjobs/{job}/outputs/{alias}`); persists `state.asaJobName` |
| Add output (ASA editor) | `PUT /api/items/stream-analytics-job/[name]/outputs` → `createOrUpdateOutput`; Delete via `DELETE …?outputName=` |
| ASA job name pre-fill | `NEXT_PUBLIC_LOOM_ASA_JOB_NAME` (admin-plane bicep) + `state.asaJobName` |

Bicep sync: `platform/fiab/bicep/modules/landing-zone/stream-analytics.bicep`
(API `2021-10-01-preview` for MSI outputs; grants the ASA MI Storage Blob Data
Contributor on the DLZ ADLS account; documents the ADX ingestor Kusto-plane
grant for the bootstrap). Env var `NEXT_PUBLIC_LOOM_ASA_JOB_NAME` added to
`admin-plane/main.bicep`.

Honest infra-gate: when ASA env vars are unset, `asa-sync` returns 501 with the
bicep module + `LOOM_ASA_RG` hint (no mock writes). Missing destination fields
(table, storage account, namespace) return a precise 400 naming the field.
