// DICOM change feed (W3-4, AHDS shape): seq-paged read of the tenant outbox restricted to kind=dicom rows.
// Under ADR-007 Amendment A1 (B2) the relay runs as a sidecar in the engine pod; the control plane keeps ONLY this pager
// and the gap detector, so this file reads through the OutboxReader port and relays nothing.
// Row mapping (CONTRACT-FREEZE-W2 section 2, proposal): `resourceType` is the DICOM level, `id` the UID, no payload.
import { OutboxEventSchema, type OutboxEvent, type OutboxReader } from './types.js';

export const DICOM_LEVELS = ['study', 'series', 'instance'] as const;
export type DicomLevel = (typeof DICOM_LEVELS)[number];
export const DICOM_CHANGE_FEED_MAX_PAGE = 200;

const UID = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))*$/;

export interface DicomChangeEvent {
  seq: number;
  level: DicomLevel;
  uid: string;
  op: 'create' | 'update' | 'delete';
  occurredAt: string;
  hash: string;
}

export interface DicomChangeFeedPage {
  events: DicomChangeEvent[];
  /** Seqs absent from the window between `after` and its last row, over rows of every kind. */
  missingSeqs: number[];
  /** Pass back as `after`. Advances past rows that were read but are not DICOM events, so paging never stalls. */
  nextSeq: number;
  hasMore: boolean;
}

function toEvent(e: OutboxEvent): DicomChangeEvent {
  if (!(DICOM_LEVELS as readonly string[]).includes(e.resourceType)) {
    throw new Error(`dicom outbox row seq=${e.seq} has level "${e.resourceType}", expected study|series|instance`);
  }
  if (e.id.length > 64 || !UID.test(e.id)) throw new Error(`dicom outbox row seq=${e.seq} id is not a dotted-decimal UID`);
  return { seq: e.seq, level: e.resourceType as DicomLevel, uid: e.id, op: e.op, occurredAt: e.occurredAt, hash: e.hash };
}

/** Rows must be strictly ascending: a reordered page is a read fault, never something to paper over. */
export function assertAscending(seqs: number[], after: number): void {
  let prev = after;
  for (const s of seqs) {
    if (s <= prev) throw new Error(`change feed rows out of order: seq ${s} follows ${prev}`);
    prev = s;
  }
}

/**
 * Seqs absent from the UNFILTERED window (rows of every kind), anchored at `after`. Filtering to DICOM first would read
 * every interleaved FHIR seq as a hole and miss real ones.
 */
export function missingSeqs(windowSeqs: number[], after: number): number[] {
  const have = new Set(windowSeqs);
  const last = windowSeqs.length ? windowSeqs[windowSeqs.length - 1]! : after;
  const out: number[] = [];
  for (let s = after + 1; s < last; s++) if (!have.has(s)) out.push(s);
  return out;
}

export async function readDicomChangeFeed(reader: OutboxReader, tenant: string, after: number, limit: number): Promise<DicomChangeFeedPage> {
  if (!Number.isInteger(after) || after < 0) throw new RangeError('after must be a non-negative integer seq');
  const size = Math.min(Math.max(1, Math.trunc(limit)), DICOM_CHANGE_FEED_MAX_PAGE);
  const raw = await reader.readAfter(tenant, after, size + 1);
  const parsed = raw.map((r) => OutboxEventSchema.parse(r));
  for (const e of parsed) {
    if (e.tenant !== tenant) throw new Error(`outbox row seq=${e.seq} belongs to another tenant; refusing to serve it`);
  }
  assertAscending(parsed.map((e) => e.seq), after);
  const window = parsed.slice(0, size);
  const events = window.filter((e) => e.kind === 'dicom').map(toEvent);
  return { events, missingSeqs: missingSeqs(window.map((e) => e.seq), after), nextSeq: window.length ? window[window.length - 1]!.seq : after, hasMore: parsed.length > size };
}
