// The FHIR half of the outbox relay (W2-4): read unrelayed rows in seq order, publish, THEN mark relayed.
// At-least-once by construction: a crash between send and mark re-sends, and consumers upsert on
// (tenant, kind, id, versionId) with `seq` as the idempotency key (ADR-007).
import { OutboxEventSchema, type EventSink, type OutboxEvent, type OutboxReader } from './types.js';

export interface RelayResult {
  sent: number;
  /** Highest seq published in this pass (0 when nothing was sent). */
  highestSeq: number;
  /** now - occurredAt per sent event, ms. */
  lagsMs: number[];
}

export async function relayOnce(deps: {
  reader: OutboxReader;
  sink: EventSink;
  tenant: string;
  batch?: number;
  now?: () => Date;
}): Promise<RelayResult> {
  const now = deps.now ?? (() => new Date());
  const raw = await deps.reader.readUnrelayed(deps.tenant, deps.batch ?? 500);
  // Parse every row first: a row with a payload-shaped extra field aborts the pass before anything is published.
  const events: OutboxEvent[] = raw.map((r) => OutboxEventSchema.parse(r));
  for (const e of events) {
    if (e.tenant !== deps.tenant) throw new Error(`outbox row seq=${e.seq} belongs to another tenant; refusing to publish it`);
  }
  if (events.length === 0) return { sent: 0, highestSeq: 0, lagsMs: [] };
  for (let i = 1; i < events.length; i++) {
    if (events[i]!.seq <= events[i - 1]!.seq) throw new Error('outbox read was not in ascending seq order; refusing to publish');
  }
  await deps.sink.send(deps.tenant, events);
  await deps.reader.markRelayed(deps.tenant, events.map((e) => e.seq));
  const t = now().getTime();
  return { sent: events.length, highestSeq: events[events.length - 1]!.seq, lagsMs: events.map((e) => t - Date.parse(e.occurredAt)) };
}

/** Nearest-rank percentile of a non-empty sample; NaN for an empty one (so an unmeasured SLO cannot read as 0). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}
