/**
 * Eventstream source — live event preview.
 *
 * GET  /api/items/eventstream/[id]/events?nodeIdx=0&maxEvents=20
 *   Peek a bounded batch of recent events from the source node's provisioned
 *   ingest endpoint. Event Hubs has no HTTPS receive path, so peekEvents()
 *   throws EventHubsReceiveUnavailableError until @azure/event-hubs is bundled
 *   + LOOM_EVENTHUB_RECEIVE_ENABLED is set. When that happens, preview stays
 *   REAL via the ADX-sink fallback: if the eventstream's topology records a
 *   KQL Database destination (state.sinks[]/state.sink kind:'kusto', or a
 *   bundle-installed state.content.destinations[] kql entry), the route reads
 *   the newest N rows from that sink table via kusto-client.executeQuery — the
 *   rows the stream actually landed in Azure Data Explorer, which also works
 *   under private networking where AMQP is blocked. Only when NEITHER AMQP
 *   receive NOR an ADX sink is available does the honest 501 dependency-gate
 *   surface (never faked events — no-vaporware.md).
 *
 * POST /api/items/eventstream/[id]/events   body: { nodeIdx, events?, partitionKey? }
 *   Send one or more test events to the source endpoint over the REAL HTTPS
 *   data-plane REST (works today, no AMQP dependency). Lets the operator drive
 *   a live preview end-to-end: POST a test event, then GET to view it once the
 *   receive dependency is enabled.
 */

import { isForeignWorkspaceDatabase, isPlatformDatabase, workspaceDatabaseName } from '@/lib/azure/kql-workspace-db';

/** The stream's own workspace database, the default for a sink that names none (never the platform default). */
function ownWorkspaceDb(workspaceId: string): string {
  try { return workspaceDatabaseName(workspaceId); } catch { return ''; }
}
import { NextResponse } from 'next/server';
import { denyItemHub } from '@/lib/api/messaging-entity-access';
import { withSession } from '@/lib/api/route-toolkit';
import type { SessionPayload } from '@/lib/auth/session';
import {
  loadKustoItem, executeQuery, normalizeClusterUri, qName,
  KustoError, type KustoItem,
} from '@/lib/azure/kusto-client';
import {
  sendEvents,
  peekEvents,
  EventHubsReceiveUnavailableError,
  EventHubsDataError,
  type SendEvent,
} from '@/lib/azure/eventhubs-data-client';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { isLoomKustoCluster } from '@/lib/azure/endpoint-host-policy';
import { isSharedWorkspaceHubName } from '@/lib/azure/backing-name';
import { eventHubsNamespaceForItem, isClassifiedEventHubsPlacementError } from '@/lib/azure/eventhubs-allocator';
import { stampLoomItemId, eventsForItem } from '@/lib/azure/eventstream-item-events';
// N6 — ODCS data contracts ENFORCED at ingestion (the eventstream hook).
import { enforceBeforeLanding } from '@/lib/ingest/contract-enforcement';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface SourceNodeState {
  kind?: string;
  consumerGroup?: string;
  provisionedEndpoint?: { entityPath?: string; fqdn?: string };
}

async function resolveSource(id: string, session: SessionPayload, nodeIdx: number, mode: 'read' | 'write'): Promise<
  | { ok: true; node: SourceNodeState; item: KustoItem; hub: string }
  | { ok: false; status: number; code?: string; error: string }
  | { ok: false; denied: NextResponse }
> {
  const item = await loadKustoItem(id, 'eventstream', session.claims.oid);
  if (!item) return { ok: false, status: 404, error: 'not found' };
  const sources: any[] = Array.isArray(item.state?.sources)
    ? (item.state!.sources as any[])
    : (item.state?.source ? [item.state.source] : []);
  const node = (nodeIdx >= 0 ? sources[nodeIdx] : sources[0]) as SourceNodeState | undefined;
  if (!node) {
    // A brand-new / not-yet-saved topology has no source node. This is a
    // configure-me state, not a failure — the dock renders it as a friendly
    // "configure a source to preview" empty state via the code.
    return {
      ok: false, status: 404, code: 'source_not_found',
      error: 'This stream has no source node yet — add and configure a source on the canvas first.',
    };
  }
  // Hub resolution: the node's own provisioned endpoint, else the stream's
  // provisioned transport Event Hub (bundle-installed streams record
  // state.transportHub without per-node endpoints).
  const hub = node.provisionedEndpoint?.entityPath
    || (typeof item.state?.transportHub === 'string' && item.state.transportHub.trim() ? item.state.transportHub.trim() : undefined);
  if (!hub) {
    return {
      ok: false, status: 409, code: 'source_unconfigured',
      error: 'Source has no provisioned ingest endpoint yet. Configure the source, then click "Provision endpoint".',
    };
  }
  // The saved topology names the hub, so its ownership is checked on every use.
  const denied = await denyItemHub(session, item, hub, mode, eventHubsNamespaceForItem(item.state));
  return denied ? { ok: false, denied } : { ok: true, node, item, hub };
}

/**
 * Resolve the eventstream's ADX ingestion sink from its persisted topology —
 * the SAME bindings the asa-sync route materializes as the real ASA → ADX
 * output: `state.sinks[]` / `state.sink` with kind 'kusto' (designer-saved),
 * falling back to a bundle-installed `state.content.destinations[]` entry
 * ({ type:'kql-database', config:{ database, table } }). Returns null when the
 * stream has no ADX destination.
 */
function resolveAdxSink(state: Record<string, any> | undefined, workspaceId: string): { database: string; table: string; clusterUri?: string } | null {
  const sinks: any[] = Array.isArray(state?.sinks)
    ? state!.sinks
    : (state?.sink && typeof state.sink === 'object' ? [state.sink] : []);
  for (const s of sinks) {
    if (String(s?.kind || '').toLowerCase() === 'kusto' && typeof s?.table === 'string' && s.table.trim()) {
      return {
        database: (typeof s.database === 'string' && s.database.trim()) || ownWorkspaceDb(workspaceId),
        table: s.table.trim(),
        clusterUri: typeof s.kustoClusterUrl === 'string' ? s.kustoClusterUrl : undefined,
      };
    }
  }
  const dests: any[] = Array.isArray(state?.content?.destinations) ? state!.content.destinations : [];
  for (const d of dests) {
    const kind = String(d?.type || d?.kind || '').toLowerCase();
    const cfg = d?.config || {};
    if (['kql-database', 'kusto', 'eventhouse', 'kql'].includes(kind) && typeof cfg.table === 'string' && cfg.table.trim()) {
      return {
        database: (typeof cfg.database === 'string' && cfg.database.trim()) || ownWorkspaceDb(workspaceId),
        table: cfg.table.trim(),
      };
    }
  }
  return null;
}

/**
 * ADX-sink preview fallback: read the newest `maxEvents` rows the stream
 * ingested into its KQL Database destination (real /v1/rest/query via
 * kusto-client — no mocks). Rows are shaped like peeked events so the
 * RTI-hub drawer renders them with the same card list: the row's columns
 * become the event body; ingestion_time() (when the table's IngestionTime
 * policy is on) becomes enqueuedTime.
 */
async function peekFromAdxSink(
  sink: { database: string; table: string; clusterUri?: string },
  maxEvents: number,
  item: Pick<KustoItem, 'workspaceId' | 'state'>,
): Promise<Array<{ body: unknown; enqueuedTime?: string }>> {
  // #5614: the sink's database is eventstream state (user-writable); another
  // workspace's database or a platform database is never read.
  if (!sink.database) throw new Error('The sink database could not be resolved, so it was not read.');
  if (isForeignWorkspaceDatabase(sink.database, item.workspaceId) || isPlatformDatabase(sink.database)) {
    throw new Error(`The sink database "${sink.database}" belongs to another workspace or is a platform database, so it was not read.`);
  }
  const kql = `${qName(sink.table)}\n| extend _ingestedAt = ingestion_time()\n| top ${maxEvents} by _ingestedAt desc`;
  const clusterUri = normalizeClusterUri(sink.clusterUri) || undefined;
  if (clusterUri && !isLoomKustoCluster(clusterUri)) await admitCallerDatabase({ database: sink.database, clusterUri, item });
  const res = await executeQuery(sink.database, kql, clusterUri ? { clusterUri } : undefined);
  const tsIdx = res.columns.indexOf('_ingestedAt');
  return res.rows.map((row) => {
    const body: Record<string, unknown> = {};
    res.columns.forEach((c, i) => { if (i !== tsIdx) body[c] = row[i]; });
    const ts = tsIdx >= 0 ? row[tsIdx] : undefined;
    return { body, ...(ts ? { enqueuedTime: String(ts) } : {}) };
  });
}

export const GET = withSession(async (req, { session, params }) => {
  const nodeIdx = Number(req.nextUrl.searchParams.get('nodeIdx') ?? '0') || 0;
  const maxEvents = Math.min(100, Math.max(1, Number(req.nextUrl.searchParams.get('maxEvents') ?? '20') || 20));
  try {
    const id = params.id;
    const r = await resolveSource(id, session, nodeIdx, 'read');
    if ('denied' in r) return r.denied;
    if (!r.ok) return NextResponse.json({ ok: false, code: r.code, error: r.error }, { status: r.status });
    try {
      const hub = r.hub;
      // Peek within the requested enqueued-time window across ALL partitions.
      // A tail-open (fromLatest) single-partition receiver only ever saw events
      // that arrived on one partition DURING the ~3s listen window — real,
      // already-enqueued events never rendered.
      const sinceMs = Math.min(
        24 * 3600 * 1000,
        Math.max(60_000, Number(req.nextUrl.searchParams.get('sinceMs') ?? '3600000') || 3_600_000),
      );
      const result = await peekEvents(hub, {
        // #5614 item 5: the item's RECORDED namespace (a spilled item is not on the env default).
        namespace: eventHubsNamespaceForItem(r.item.state),
        maxEvents,
        sinceMs,
        consumerGroup: r.node.consumerGroup || '$Default',
      });
      // #5614 - a shared workspace hub carries every item's events; the preview
      // shows only this item's (`loomItemId`). An own hub is shown unfiltered.
      const events = isSharedWorkspaceHubName(hub) ? eventsForItem(result.events, id) : result.events;
      return NextResponse.json({ ok: true, events, source: 'eventhub' });
    } catch (e: any) {
      if (e instanceof EventHubsReceiveUnavailableError) {
        // AMQP receive unavailable → ALWAYS-REAL fallback: read the newest rows
        // the stream ingested into its ADX sink table (works under private
        // networking too). Only when no ADX sink exists does the honest 501
        // dependency-gate remain.
        const sink = resolveAdxSink(r.item.state, r.item.workspaceId);
        if (!sink) {
          return NextResponse.json(
            {
              ok: false, code: e.code, dependency: e.dependency, envVar: e.envVar,
              hint: `${e.hint ? `${e.hint} ` : ''}Alternatively, add a KQL Database destination to this eventstream (and push it to ASA) — the preview then reads the newest ingested rows straight from Azure Data Explorer, no AMQP needed.`,
              error: e.message,
            },
            { status: 501 },
          );
        }
        try {
          const events = await peekFromAdxSink(sink, maxEvents, r.item);
          return NextResponse.json({
            ok: true,
            events,
            source: 'adx-sink',
            sink: { database: sink.database, table: sink.table },
            note:
              `Live AMQP receive is not enabled in this runtime${e.envVar ? ` (${e.envVar} unset)` : ''}; ` +
              `showing the newest ${events.length} row${events.length === 1 ? '' : 's'} ingested into this stream's ` +
              `ADX sink table '${sink.table}' (database '${sink.database}') — real Azure Data Explorer data.`,
          });
        } catch (ke: any) {
          const refused = ownStoreResponse(ke);
          if (refused) return refused;
          const status = ke instanceof KustoError && ke.status >= 400 ? ke.status : 502;
          return NextResponse.json({
            ok: false,
            error:
              `Live AMQP receive is not enabled and the ADX-sink preview fallback failed against ` +
              `table '${sink.table}' (database '${sink.database}'): ${ke?.message || String(ke)}. ` +
              `Verify LOOM_KUSTO_CLUSTER_URI and that the Console UAMI has Database Viewer on the cluster, ` +
              `or start the stream's ASA job so rows land in the sink. No Microsoft Fabric required.`,
          }, { status });
        }
      }
      throw e;
    }
  } catch (e: any) {
    // #5614 item 5: classified Event Hubs placement errors (capacity exhausted /
    // recorded namespace no longer configured / capacity unreadable) keep their
    // stable code and TRUE message instead of a bare 500.
    if (isClassifiedEventHubsPlacementError(e)) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    }
    if (e instanceof EventHubsDataError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status });
    }
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const POST = withSession(async (req, { session, params }) => {
  const body = await req.json().catch(() => ({} as any));
  const nodeIdx = Number.isInteger(body?.nodeIdx) ? body.nodeIdx : 0;
  const partitionKey: string | undefined = typeof body?.partitionKey === 'string' ? body.partitionKey : undefined;
  const events: SendEvent[] = Array.isArray(body?.events) && body.events.length
    ? body.events
    : [{ body: { hello: 'loom', ts: new Date().toISOString(), test: true } }];
  try {
    const id = params.id;
    const r = await resolveSource(id, session, nodeIdx, 'write');
    if ('denied' in r) return r.denied;
    if (!r.ok) return NextResponse.json({ ok: false, code: r.code, error: r.error }, { status: r.status });

    // ── N6 — ODCS data contracts ENFORCED at ingestion (eventstream path) ──
    // Every event body is evaluated against the contracts bound to this
    // eventstream + hub BEFORE anything reaches Event Hubs. Default mode is
    // warn-quarantine: violating events are written to the Bronze `_rejected`
    // dead-letter path and an alert fires, while the conforming remainder is
    // still sent — a bad contract can never silently stop a live stream.
    // `hard-reject` (per-contract opt-in) blocks the whole send with a 409.
    const payloads: Record<string, unknown>[] = events.map((e) => {
      const b = e?.body;
      return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : { value: b };
    });
    const guard = await enforceBeforeLanding({
      tenantId: session.claims.oid,
      source: 'eventstream',
      targetItemId: id,
      dataset: r.hub,
      basePath: `eventstreams/${id}`,
      rows: payloads,
    });
    if (guard.blocked) {
      return NextResponse.json({
        ok: false,
        error: guard.note || 'The events violate the bound data contract and the contract is in hard-reject mode.',
        contract: { itemId: guard.contractItemId, mode: guard.mode, decision: guard.decision, rejected: guard.rejected, deadLetterPath: guard.deadLetterPath },
      }, { status: 409 });
    }
    const conforming = guard.enforced
      ? events.filter((_e, i) => guard.rows.includes(payloads[i]))
      : events;
    if (guard.enforced && !conforming.length) {
      return NextResponse.json({
        ok: true, sent: 0, status: 0, batched: false,
        contract: { itemId: guard.contractItemId, mode: guard.mode, decision: guard.decision, rejected: guard.rejected, deadLetterPath: guard.deadLetterPath, note: guard.note },
      });
    }

    // #5614 - every event carries `loomItemId=<this item>` so the item's own
    // consumers (its ASA query) can keep only its events on a shared workspace
    // hub. The caller's partitionKey is passed through UNCHANGED: the item id
    // is a property, never the partition key.
    const out = await sendEvents(r.hub, stampLoomItemId(conforming, id), {
      partitionKey,
      // #5614 item 5: the item's RECORDED namespace (a spilled item is not on the env default).
      namespace: eventHubsNamespaceForItem(r.item.state),
    });
    return NextResponse.json({
      ok: true, sent: out.sent, status: out.status, batched: out.batched,
      ...(guard.enforced
        ? { contract: { itemId: guard.contractItemId, mode: guard.mode, decision: guard.decision, rejected: guard.rejected, deadLetterPath: guard.deadLetterPath, note: guard.note } }
        : {}),
    });
  } catch (e: any) {
    // #5614 item 5: classified Event Hubs placement errors (capacity exhausted /
    // recorded namespace no longer configured / capacity unreadable) keep their
    // stable code and TRUE message instead of a bare 500.
    if (isClassifiedEventHubsPlacementError(e)) {
      return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: e.status });
    }
    if (e instanceof EventHubsDataError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status });
    }
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
