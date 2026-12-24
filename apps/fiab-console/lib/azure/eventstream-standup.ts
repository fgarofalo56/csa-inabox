/**
 * Shared Azure-native Eventstream stand-up — the SINGLE code path that turns a
 * saved/streaming topology into REAL Azure resources, per
 * .claude/rules/no-fabric-dependency.md (Azure Event Hubs + Stream Analytics,
 * NO Microsoft Fabric required).
 *
 *   source ─▶ [Azure Event Hub]  (the transport stream)
 *               │
 *               ▼  (when transforms exist and ASA is configured)
 *          [Stream Analytics job]  (the transform)
 *               │
 *               ▼
 *          destination  (ADX/Eventhouse or a sink Event Hub)
 *
 * Extracted from app/api/items/eventstream/[id]/provision/route.ts so BOTH the
 * editor's "Provision to Azure" button (that route) AND the install-time
 * provisioner (lib/install/provisioners/eventstream.ts) call the EXACT same
 * logic — a bundle-installed eventstream stands up its live backend identically
 * to one an operator provisions by hand (no duplication, no draft-only install).
 *
 * Gates are honest Azure infra-gates (never Fabric):
 *   - Event Hubs namespace unset → throws EventstreamConfigGateError(missing).
 *   - Stream Analytics unset / DoD region → the Event Hub stream still stands up
 *     and the result is `partial:true` with a precise hint (EH side is live).
 *   - EH 401/403 → EventHubsArmError propagates for the caller to map.
 */
import {
  eventhubsConfigGate,
  ensureEventHubReport,
  createConsumerGroupIn,
  listConsumerGroupsIn,
  listNamespaceKeys,
} from './eventhubs-client';
import { allocateEventstreamHub, eventHubsConfigForItem } from './eventhubs-allocator';
import {
  readAsaConfig,
  AsaNotConfiguredError,
  createOrUpdateJob,
  createOrUpdateInput,
  createOrUpdateOutput,
  saveTransformation,
} from './stream-analytics-client';
import { clusterUri } from './kusto-client';
import { isForeignWorkspaceDatabase, isPlatformDatabase } from './kql-workspace-db';
import { asaJobNameForItem } from './asa-job-name';
import { trimEdges } from '@/lib/util/trim';
import {
  EVENT_HUB_NAME_RULES,
  sanitizeBackingName,
  resolveEventstreamHubPlacement,
  sinkHubForSharedHub,
  eventstreamAsaConsumerGroup,
  eventstreamItemConsumerGroups,
  type EventstreamHubPlacement,
} from './backing-name';
import { ensureSharedHubSlice } from './eventstream-shared-hub';
import { ensureItemHub, itemsRecording, NameInUseError, objectRef } from './created-objects';
import { saqlStringLiteral, LOOM_ITEM_ID_PROPERTY } from './eventstream-item-events';
import { assertReadsOnlyLoomScoped, loomScopedStep, LOOM_SCOPED_ALIAS } from './eventstream-saql-scope';

// ── Topology shapes (mirror the visual designer + bundle EventstreamContent) ──
export interface EsSourceNode { kind?: string; name?: string; namespace?: string; consumerGroup?: string; }
export interface EsSinkNode {
  kind?: string; name?: string; database?: string; table?: string; kustoCluster?: string;
}
export interface EsTransformNode {
  kind?: string; name?: string; expression?: string;
  columns?: string[]; groupBy?: string[]; window?: string;
}
export interface EsTopology {
  sources: EsSourceNode[];
  sinks: EsSinkNode[];
  transforms: EsTransformNode[];
}

/** Thrown when the Event Hubs namespace env isn't configured (Azure infra-gate,
 *  NOT a Fabric gate). Callers map to a 503 (route) / remediation (install). */
export class EventstreamConfigGateError extends Error {
  missing: string;
  constructor(missing: string) {
    super('Azure Event Hubs namespace is not configured for this deployment.');
    this.name = 'EventstreamConfigGateError';
    this.missing = missing;
  }
}

/**
 * #5614g: a KQL sink the eventstream may not write to (no database chosen, the shared platform
 * database, or another workspace's database). The ASA output writes as the platform identity, so
 * the destination is checked BEFORE any Azure resource is created. Callers map to 409.
 */
export class EventstreamSinkDatabaseError extends Error {
  readonly status = 409;
  readonly code = 'sink_database_refused';
  constructor(message: string) { super(message); this.name = 'EventstreamSinkDatabaseError'; }
}

/** The refusal text for a KQL sink database, or null when this workspace's stream may write to it. */
export function kqlSinkDatabaseRefusal(database: unknown, workspaceId: string): string | null {
  const db = typeof database === 'string' ? database.trim() : '';
  if (!db) {
    return 'Choose the KQL database destination for this eventstream: a stream with no database chosen is not written to the shared platform database.';
  }
  if (isPlatformDatabase(db)) return `The destination database "${db}" is a platform database shared by every workspace, so the stream was not wired to it. Pick a KQL database item of this workspace.`;
  if (isForeignWorkspaceDatabase(db, workspaceId)) return `The destination database "${db}" belongs to a different workspace, so the stream was not wired to it.`;
  return null;
}

export interface EsStandUpResult {
  /** ARM resource id of the transport Event Hub (the stream). */
  ehId: string;
  /** Transport Event Hub entity name. */
  transportHub: string;
  /** ARM resource id of the Stream Analytics job (when transforms were wired). */
  asaJobId: string | null;
  /** Stream Analytics job name (when transforms were wired). */
  asaJobName: string | null;
  /** ISO timestamp the stand-up completed. */
  provisionedAt: string;
  /** True when the transform side could not be fully wired (ASA unset / DoD). */
  partial: boolean;
  /** Precise hint when partial (names the exact Azure prerequisite). */
  hint?: string;
  /** ADX grant hint when the sink is a Kusto/Eventhouse destination. */
  kustoHint?: string;
  /** Human-readable step log. */
  steps: string[];
  /** #5614 - where the transport lives: the shared workspace hub, a dedicated hub, or a legacy own hub. */
  placement: EventstreamHubPlacement['mode'];
  /** #5614 - the Event Hubs namespace the transport hub is in. */
  eventHubNamespace: string;
  /** #5614 - this item's consumer groups on the SHARED hub (its slice); empty for an own hub. */
  consumerGroups: string[];
}

/** #5614 - which item, in which workspace, so the stand-up can place it. */
export interface EsPlacementInput {
  workspaceId: string;
  /** The item's current state (recorded hub + the server-owned dedicated opt-in). */
  state?: Record<string, unknown> | null;
  /** A tenant admin asked: an own hub with no record of its creator is stood up again and recorded for the item. */
  allowUnrecordedHub?: boolean;
}

/**
 * Event Hub entity names: alnum, -, ., _ ; ≤ 250. Keep it portable.
 *
 * Delegates to the SHARED Loom→Azure name mapping in `./backing-name` so this
 * stand-up path and the open-time auto-bind provider
 * (`auto-bind-providers.eventstreamAutoBind`) compute the SAME hub name. When
 * they differed, auto-bind's attach-if-exists would miss the hub this function
 * created and provision a second one beside it.
 */
export function safeHubName(s: string): string {
  return sanitizeBackingName(s || '', EVENT_HUB_NAME_RULES).name;
}
export function safeCgName(s: string, i: number): string {
  const c = trimEdges((s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-'), '-').slice(0, 50);
  return c || `dest${i}`;
}

/**
 * Build a SAQL query from the canvas transform nodes. Filters become a WHERE
 * clause; a single aggregate/group-by node becomes a windowed GROUP BY with a
 * COUNT. Default windowing is a 30-second tumbling window — operators refine
 * the query in the Stream Analytics editor.
 */
export interface BuildSaqlOptions {
  /**
   * #5614 - the item whose events this query may read. Set on a SHARED hub:
   * the query opens with the server-built `WITH loomScoped AS (...)` step that
   * keeps only events whose user property `loomItemId` equals this id, and
   * every user filter / group-by / window applies to `loomScoped`, never to
   * the raw input (a fragment naming the raw input throws `SaqlScopeError`).
   * Unset (own hub) -> the query is byte-identical to before #5614.
   */
  itemId?: string;
}

export function buildSaql(
  transforms: EsTransformNode[],
  inputAlias: string,
  outputAlias: string,
  opts: BuildSaqlOptions = {},
): string {
  const filters = transforms.filter((t) => (t.kind === 'filter') && !!t.expression);
  const groups = transforms.filter((t) => t.kind === 'aggregate' || t.kind === 'group-by');
  const g = groups[0];
  const cols = g && Array.isArray(g.groupBy) && g.groupBy.length ? g.groupBy.join(', ') : null;
  const win = g ? (g.window || 'TumblingWindow(second, 30)') : '';

  // #5614 - on a SHARED hub the item filter lives ONLY inside the server-built
  // `loomScoped` step, a closed CTE emitted before any user text; the user's
  // filters, group-by columns and window then apply to `loomScoped`. A user
  // expression therefore cannot reach the item predicate whatever parentheses
  // it carries (`1=1) OR (1=1` only ORs within the outer WHERE over
  // `loomScoped`). What it COULD do is name the raw input in an injected second
  // statement, so every user fragment that references it is refused.
  let prefix = '';
  let from = `[${inputAlias}] TIMESTAMP BY EventEnqueuedUtcTime`;
  if (opts.itemId) {
    const fragments: Array<[string, string]> = [
      ...filters.map((f): [string, string] => [String(f.expression), `The filter expression on '${f.name || 'filter'}'`]),
      ...(cols ? [[cols, 'The group-by columns'] as [string, string]] : []),
      ...(g ? [[win, 'The window'] as [string, string]] : []),
    ];
    for (const [text, what] of fragments) assertReadsOnlyLoomScoped(text, [inputAlias], what);
    prefix = `WITH ${loomScopedStep(opts.itemId, { inputAlias })}\n`;
    from = LOOM_SCOPED_ALIAS;
  }
  const where = filters.length > 0 ? `\nWHERE ${filters.map((f) => `(${f.expression})`).join('\n  AND ')}` : '';
  // On a shared hub the output carries the item id too, so a shared sink hub's
  // readers can tell the items apart.
  const tag = opts.itemId ? `${saqlStringLiteral(opts.itemId)} AS ${LOOM_ITEM_ID_PROPERTY}, ` : '';

  if (g) {
    const groupCols = cols ? `${cols}, ${win}` : win;
    const selectCols = cols ? `${cols}, ` : '';
    return `${prefix}SELECT ${tag}${selectCols}System.Timestamp() AS windowEnd, COUNT(*) AS eventCount\nINTO [${outputAlias}]\nFROM ${from}${where}\nGROUP BY ${groupCols}`;
  }

  const starTag = opts.itemId ? `, ${saqlStringLiteral(opts.itemId)} AS ${LOOM_ITEM_ID_PROPERTY}` : '';
  return `${prefix}SELECT *${starTag}\nINTO [${outputAlias}]\nFROM ${from}${where}`;
}

// ── Bundle EventstreamContent → designer topology ───────────────────────────
// App-install stamps a rich `EventstreamContent` ({ sources, destinations,
// transforms } of { id, type, config }) onto state.content. The stand-up path
// reads the designer shape ({ sources, sinks, transforms } of { kind, name }).
// Map bundle node types onto the recognized kinds so a bundle-installed
// Eventstream stands up its FULL topology (this mirrors configFromContent in
// the [id] route's GET so the editor and the install path agree on the mapping).
function mapSourceKind(t: string): string {
  const k = (t || '').toLowerCase();
  if (k.includes('iot')) return 'iothub';
  if (k.includes('kafka')) return 'kafka';
  if (k.includes('sample')) return 'sample';
  if (k.includes('cdc') || k.includes('mirror')) return 'cdc-mirror';
  if (k.includes('custom')) return 'custom-app';
  return 'eventhub';
}
function mapSinkKind(t: string): string {
  const k = (t || '').toLowerCase();
  if (k.includes('kql') || k.includes('kusto') || k.includes('eventhouse') || k.includes('adx')) return 'kusto';
  if (k.includes('lakehouse')) return 'lakehouse';
  if (k.includes('reflex') || k.includes('activator')) return 'reflex';
  if (k.includes('derived') || k.includes('stream')) return 'derivedStream';
  return 'eventhub';
}
function mapTransformKind(t: string): string {
  const k = (t || '').toLowerCase();
  if (k.includes('filter')) return 'filter';
  if (k.includes('aggregate')) return 'aggregate';
  if (k.includes('group')) return 'group-by';
  if (k.includes('project') || k.includes('enrich')) return 'project';
  if (k.includes('union')) return 'union';
  if (k.includes('join')) return 'join';
  return 'filter';
}

/** Normalize a bundle EventstreamContent (or an already-designer topology) into
 *  the EsTopology the stand-up path consumes. */
export function bundleContentToTopology(content: any): EsTopology {
  const sources: EsSourceNode[] = Array.isArray(content?.sources)
    ? content.sources.map((n: any) => ({
        kind: mapSourceKind(n?.type ?? n?.kind),
        name: String(n?.id || n?.name || n?.type || 'source'),
        ...(n?.config && typeof n.config === 'object' ? n.config : {}),
      }))
    : [];
  const sinks: EsSinkNode[] = Array.isArray(content?.destinations)
    ? content.destinations.map((n: any) => ({
        kind: mapSinkKind(n?.type ?? n?.kind),
        name: String(n?.id || n?.name || n?.type || 'destination'),
        ...(n?.config && typeof n.config === 'object' ? n.config : {}),
      }))
    : Array.isArray(content?.sinks)
      ? content.sinks
      : [];
  const transforms: EsTransformNode[] = Array.isArray(content?.transforms)
    ? content.transforms.map((n: any) => ({
        kind: mapTransformKind(n?.type ?? n?.kind),
        name: String(n?.id || n?.name || n?.type || 'transform'),
        ...(n?.config && typeof n.config === 'object' ? n.config : {}),
      }))
    : [];
  return { sources, sinks, transforms };
}


/**
 * Stand up the Azure-native Eventstream backend for `topology`.
 *
 * #5614 - SHARED BY DEFAULT. The transport is the workspace's shared hub
 * (`loom-ws-<workspace>`), created once; the item gets its own consumer groups
 * (`<slice>asa` + `<slice>to-<dest>`), its ASA input reads through its own
 * group and its query keeps only events carrying `loomItemId=<id>`. An EH
 * destination writes to the ONE shared workspace sink hub (`<shared>-out`),
 * tagging each output row with `loomItemId`. No per-item hub is created.
 * A dedicated opt-in (server-owned receipt) or a legacy own hub keeps the
 * pre-#5614 path exactly: own hub, historical consumer-group names, own
 * `-out` sink hub, unfiltered query.
 *
 * Idempotent: reuses an existing transport hub / consumer groups / ASA job.
 * Throws EventstreamConfigGateError (EH namespace unset), EventHubsArmError
 * (401/403) and EventHubConsumerGroupCapError (shared hub full) for the caller
 * to map; returns `partial:true` when only the ASA transform side is
 * un-provisionable (EH stream is always stood up first).
 *
 * @param displayName item display name (→ a dedicated hub's name)
 * @param id          Cosmos item id (→ consumer-group slice + ASA job name)
 * @param topology    normalized { sources, sinks, transforms }
 * @param steps       running step log (appended to; also returned)
 * @param placement   the item's workspace + current state
 */
export async function standUpEventstreamAzure(
  displayName: string,
  id: string,
  topology: EsTopology,
  steps: string[] | undefined,
  placement: EsPlacementInput,
): Promise<EsStandUpResult> {
  const log = steps ?? [];
  // ── Event Hubs gate (Azure infra, not Fabric) ──────────────────────────
  const ehGate = eventhubsConfigGate();
  if (ehGate) throw new EventstreamConfigGateError(ehGate.missing);

  const { sinks, transforms } = topology;
  for (const s of sinks) {
    const k = (s?.kind || '').toLowerCase();
    if (k === 'kusto' || k === 'eventhouse' || k === 'adx') {
      const refusal = kqlSinkDatabaseRefusal(s.database, placement.workspaceId);
      if (refusal) throw new EventstreamSinkDatabaseError(refusal);
    }
  }
  const place = resolveEventstreamHubPlacement({
    itemId: id,
    displayName,
    workspaceId: placement.workspaceId,
    state: placement.state,
  });
  const shared = place.mode === 'shared';
  // #5614 item 5 - the shared hub's concrete {namespace, hub} comes from the
  // spill allocator (sticky when the item already records one); an own hub
  // stays in the item's recorded namespace, else the configured main one.
  // The item needs a `-out` sink hub only for a transform that does NOT sink to ADX.
  const needsSinkHub = transforms.length > 0 && !['kusto', 'eventhouse', 'adx'].includes((sinks[0]?.kind || '').toLowerCase());
  const alloc = shared
    ? await allocateEventstreamHub({
      workspaceId: placement.workspaceId, itemId: id, state: placement.state, placement: place, needsSinkHub,
    })
    : null;
  const ehCfg = alloc ? alloc.cfg : eventHubsConfigForItem(placement.state);
  const ehResId = (hub: string) =>
    `/subscriptions/${ehCfg.subscriptionId}/resourceGroups/${ehCfg.resourceGroup}/providers/Microsoft.EventHub/namespaces/${ehCfg.namespace}/eventhubs/${hub}`;
  const transportHub = alloc ? alloc.hub : place.hub;
  // The slice is computed from the TOPOLOGY being stood up (authoritative here).
  const consumerGroups = shared ? eventstreamItemConsumerGroups(id, sinks.map((s) => s?.name || '')) : [];

  const ownItem = { id, workspaceId: placement.workspaceId, state: placement.state };
  let existingCgs = new Set<string>();
  if (shared) {
    // ── Shared workspace hub: create once, then this item's slice ───────
    await ensureSharedHubSlice(ehCfg, transportHub, consumerGroups, log);
    existingCgs = new Set(consumerGroups.map((c) => c.toLowerCase()));
  } else {
    // ── Own hub (dedicated opt-in or legacy). A hub that is not this item's is refused. ──
    const { created } = await ensureItemHub(
      ownItem, ehCfg, { name: transportHub, partitionCount: 4, messageRetentionInDays: 1 }, placement.allowUnrecordedHub ? 'adopt' : 'refuse',
    );
    log.push(created
      ? `Created Event Hub '${transportHub}' (4 partitions, 1-day retention).`
      : `Event Hub '${transportHub}' already exists; reusing.`);

    // One consumer group per destination (each downstream reads independently).
    try {
      const cgs = await listConsumerGroupsIn(ehCfg, transportHub);
      existingCgs = new Set(cgs.map((c) => (c.name || '').toLowerCase()));
    } catch { /* fine */ }
    for (let i = 0; i < sinks.length; i++) {
      const cg = safeCgName(sinks[i]?.name || '', i);
      if (cg === '$default' || existingCgs.has(cg.toLowerCase())) continue;
      try {
        await createConsumerGroupIn(ehCfg, transportHub, cg, `Loom eventstream destination ${sinks[i]?.name || i}`);
        existingCgs.add(cg.toLowerCase());
        log.push(`Created consumer group '${cg}'.`);
      } catch (e: any) {
        log.push(`Could not create consumer group '${cg}': ${e?.message || e}`);
      }
    }
  }

  const ehId = ehResId(transportHub);
  const provisionedAt = new Date().toISOString();
  const base = {
    ehId, transportHub, provisionedAt, steps: log,
    placement: place.mode, eventHubNamespace: ehCfg.namespace, consumerGroups,
  };

  // ── Transforms? If none, we're done — EH-only stream. ──────────────────
  if (transforms.length === 0) {
    log.push('No transforms in the topology — Stream Analytics job skipped.');
    return { ...base, asaJobId: null, asaJobName: null, partial: false };
  }

  // ── Stream Analytics not available in DoD regions ──────────────────────
  const cloud = (process.env.AZURE_CLOUD || 'AzureCloud').toLowerCase();
  if (cloud === 'azuredod') {
    return {
      ...base, asaJobId: null, asaJobName: null, partial: true,
      hint: 'Azure Stream Analytics is not available in DoD (IL5) regions. The Event Hub transport stream + consumer groups are provisioned; run the transform on an alternative Kafka-compatible processor (e.g. AKS + Kafka Streams).',
    };
  }

  // ── Stream Analytics gate (Azure infra, not Fabric) ────────────────────
  let asaCfgOk = true;
  try { readAsaConfig(); } catch (e) {
    if (e instanceof AsaNotConfiguredError) asaCfgOk = false; else throw e;
  }
  if (!asaCfgOk) {
    return {
      ...base, asaJobId: null, asaJobName: null, partial: true,
      hint: 'Stream Analytics is not configured (set LOOM_ASA_RG and LOOM_ASA_SUB, or LOOM_DLZ_RG / LOOM_SUBSCRIPTION_ID). Deployed by platform/fiab/bicep/modules/landing-zone/stream-analytics.bicep (enableStreamAnalytics=true). The Event Hub transport stream is live.',
    };
  }

  // ── Provision the ASA job from the topology ────────────────────────────
  const jobName = asaJobNameForItem(id);
  const location = process.env.LOOM_ASA_LOCATION || process.env.LOOM_LOCATION || 'eastus';
  const job = await createOrUpdateJob({ name: jobName, location, tags: { loomItemId: id } });
  log.push(`Created Stream Analytics job '${jobName}' (${location}).`);

  // ASA needs its own consumer group on the transport hub to read from. On the
  // shared hub that is the item's `<slice>asa`, created above with the slice.
  const asaInputCg = shared ? eventstreamAsaConsumerGroup(id) : 'asa-input';
  if (!existingCgs.has(asaInputCg.toLowerCase())) {
    try {
      await createConsumerGroupIn(ehCfg, transportHub, asaInputCg, `Stream Analytics input for ${jobName}`);
      log.push(`Created consumer group '${asaInputCg}' for the ASA input.`);
    } catch { /* may already exist */ }
  }

  // SAS key for the namespace (Console UAMI Contributor grant on the ns).
  const keys = await listNamespaceKeys(undefined, ehCfg);

  // Input: the transport Event Hub.
  await createOrUpdateInput(jobName, {
    name: 'input-eh',
    inputType: 'Stream',
    datasourceType: 'Microsoft.EventHub/EventHub',
    eventHubName: transportHub,
    serviceBusNamespace: ehCfg.namespace,
    sharedAccessPolicyName: keys.keyName,
    sharedAccessPolicyKey: keys.primaryKey,
    consumerGroupName: asaInputCg,
    serialization: 'Json',
  });
  log.push(`Wired ASA input 'input-eh' ← Event Hub '${transportHub}' (consumer group '${asaInputCg}').`);
  // On the shared hub the query keeps ONLY this item's events.
  const saqlOpts = shared ? { itemId: id } : {};
  if (shared) log.push(`The query keeps only events whose user property ${LOOM_ITEM_ID_PROPERTY} is '${id}'.`);

  // Output: Kusto/ADX when the destination is a kusto sink, else a sink EH.
  const sink = sinks[0];
  const sinkKind = (sink?.kind || '').toLowerCase();
  let kustoHint: string | undefined;
  if (sinkKind === 'kusto' || sinkKind === 'eventhouse' || sinkKind === 'adx') {
    const db = String(sink?.database ?? '').trim(); // validated non-empty above
    const table = (sink?.table && sink.table.trim()) || 'EventstreamOutput';
    await createOrUpdateOutput(jobName, {
      name: 'output-kusto',
      datasourceType: 'Microsoft.Kusto/clusters/databases',
      kustoClusterUrl: sink?.kustoCluster || clusterUri(),
      kustoDatabase: db,
      kustoTable: table,
    });
    log.push(`Wired ASA output 'output-kusto' → ADX ${db}/${table}.`);
    kustoHint = `Grant the ASA job '${jobName}' managed identity 'Database Ingestor' (or 'Database Admin') on ADX database '${db}' so it can write the transformed stream.`;
    await saveTransformation(jobName, buildSaql(transforms, 'input-eh', 'output-kusto', saqlOpts));
  } else {
    // Sink Event Hub entity (idempotent), then ASA EH output. Shared: the ONE
    // workspace sink hub (never per item); own hub: its historical `-out` hub.
    const sinkHub = shared ? sinkHubForSharedHub(transportHub) : safeHubName(`${transportHub}-out`);
    // An own hub from before Loom recorded its creator keeps the sink it already has.
    const keepExisting = !shared && !(await itemsRecording(objectRef('hub', transportHub, ehCfg.namespace))).length;
    try {
      const sinkSpec = { name: sinkHub, partitionCount: 2, messageRetentionInDays: 1 };
      const { created } = shared
        ? await ensureEventHubReport(ehCfg, sinkSpec)
        : await ensureItemHub(ownItem, ehCfg, sinkSpec, placement.allowUnrecordedHub ? 'adopt' : keepExisting ? 'keep' : 'refuse');
      if (created) log.push(`Created sink Event Hub '${sinkHub}'.`);
    } catch (e: any) {
      if (e instanceof NameInUseError) throw e;
      log.push(`Could not create sink hub '${sinkHub}': ${e?.message || e}`);
    }
    await createOrUpdateOutput(jobName, {
      name: 'output-eh',
      datasourceType: 'Microsoft.EventHub/EventHub',
      eventHubName: sinkHub,
      namespace: ehCfg.namespace,
      sharedAccessPolicyName: keys.keyName,
      sharedAccessPolicyKey: keys.primaryKey,
      serialization: 'Json',
    });
    log.push(`Wired ASA output 'output-eh' → Event Hub '${sinkHub}'.`);
    await saveTransformation(jobName, buildSaql(transforms, 'input-eh', 'output-eh', saqlOpts));
  }
  log.push('Saved the SAQL transformation. Start the job from the Stream Analytics editor.');

  const asaCfg = readAsaConfig();
  const asaJobId = job.id ||
    `/subscriptions/${asaCfg.subscriptionId}/resourceGroups/${asaCfg.resourceGroup}/providers/Microsoft.StreamAnalytics/streamingjobs/${jobName}`;

  return {
    ...base, asaJobId, asaJobName: jobName,
    partial: false, ...(kustoHint ? { kustoHint } : {}),
  };
}
