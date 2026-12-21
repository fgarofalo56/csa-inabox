// W2-4 relay, change feed, gap detector; W2-6 reindex handler. Each test names the input that breaks it.
import { describe, expect, it } from 'vitest';
import { readChangeFeed, CHANGE_FEED_MAX_PAGE } from '../src/relay/change-feed.js';
import { relayOnce, percentile } from '../src/relay/fhir-relay.js';
import { GapDetector } from '../src/relay/gap-detector.js';
import type { EventSink, OutboxEvent, OutboxReader } from '../src/relay/types.js';
import { fhirReindexHandler } from '../src/jobs/reindex-fhir.js';
import { JobFailure, type JobContext } from '../src/jobs/types.js';

const T = 'tenant-a';
const HASH = 'a'.repeat(64);
function row(seq: number, over: Record<string, unknown> = {}) {
  return { seq, tenant: T, kind: 'fhir', resourceType: 'Patient', id: `p${seq}`, versionId: '1', op: 'create', occurredAt: '2026-12-21T00:00:00.000Z', hash: HASH, ...over };
}

class FakeOutbox implements OutboxReader {
  relayed = new Set<number>();
  constructor(public rows: Record<string, unknown>[]) {}
  async readAfter(_t: string, after: number, limit: number) { return this.rows.filter((r) => (r.seq as number) > after).slice(0, limit); }
  async readUnrelayed(_t: string, limit: number) { return this.rows.filter((r) => !this.relayed.has(r.seq as number)).slice(0, limit); }
  async markRelayed(_t: string, seqs: number[]) { for (const s of seqs) this.relayed.add(s); }
}
class Sink implements EventSink {
  sent: OutboxEvent[] = [];
  fail = false;
  async send(_t: string, e: OutboxEvent[]) { if (this.fail) throw new Error('hub down'); this.sent.push(...e); }
}

describe('relayOnce', () => {
  it('N outbox rows produce N events in seq order (BREAKS when a row is dropped or reordered)', async () => {
    const reader = new FakeOutbox([1, 2, 3, 4, 5].map((s) => row(s)));
    const sink = new Sink();
    const r = await relayOnce({ reader, sink, tenant: T });
    expect(sink.sent.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(r.sent).toBe(5);
    expect([...reader.relayed]).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not mark rows relayed when the send fails (BREAKS when mark precedes send: the change would be lost)', async () => {
    const reader = new FakeOutbox([row(1), row(2)]);
    const sink = new Sink();
    sink.fail = true;
    await expect(relayOnce({ reader, sink, tenant: T })).rejects.toThrow('hub down');
    expect(reader.relayed.size).toBe(0);
    sink.fail = false;
    await relayOnce({ reader, sink, tenant: T });
    expect(sink.sent.map((e) => e.seq)).toEqual([1, 2]);
  });

  it('refuses a row carrying a payload-shaped field and publishes nothing (BREAKS when the schema is not strict)', async () => {
    const reader = new FakeOutbox([row(1), row(2, { resource: { name: [{ family: 'Zzsynthetic-Surname-Marker' }] } })]);
    const sink = new Sink();
    await expect(relayOnce({ reader, sink, tenant: T })).rejects.toThrow();
    expect(sink.sent).toEqual([]);
    expect(reader.relayed.size).toBe(0);
  });

  it('what is published never contains a surname placed in an unknown field (BREAKS when extra fields pass through)', async () => {
    const reader = new FakeOutbox([row(1)]);
    const sink = new Sink();
    await relayOnce({ reader, sink, tenant: T });
    expect(JSON.stringify(sink.sent)).not.toContain('Zzsynthetic-Surname-Marker');
    expect(Object.keys(sink.sent[0]!).sort()).toEqual(['hash', 'id', 'kind', 'occurredAt', 'op', 'resourceType', 'seq', 'tenant', 'versionId']);
  });

  it('refuses another tenant\'s row (BREAKS when the tenant check is removed)', async () => {
    const reader = new FakeOutbox([row(1, { tenant: 'tenant-b' })]);
    const sink = new Sink();
    await expect(relayOnce({ reader, sink, tenant: T })).rejects.toThrow('another tenant');
    expect(sink.sent).toEqual([]);
  });

  it('refuses a non-ascending read (BREAKS when order is trusted blindly)', async () => {
    const reader = new FakeOutbox([row(2), row(1)]);
    await expect(relayOnce({ reader, sink: new Sink(), tenant: T })).rejects.toThrow('ascending');
  });

  it('measures lag per event: 3 s old events read as 3000 ms, p95 3000 (BREAKS when lag is not computed from occurredAt)', async () => {
    const reader = new FakeOutbox([row(1), row(2)]);
    const r = await relayOnce({ reader, sink: new Sink(), tenant: T, now: () => new Date('2026-12-21T00:00:03.000Z') });
    expect(r.lagsMs).toEqual([3000, 3000]);
    expect(percentile(r.lagsMs, 95)).toBe(3000);
    expect(percentile([], 95)).toBeNaN();
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
  });
});

describe('GapDetector', () => {
  it('deleting one row raises an alert only after 60 s (BREAKS when the grace is ignored in either direction)', () => {
    const g = new GapDetector(60_000);
    g.observe([1, 2, 4, 5], 0); // seq 3 is the deleted row
    expect(g.highestContiguousSeq).toBe(2);
    expect(g.check(60_000)).toBeUndefined(); // exactly at grace: not yet
    const a = g.check(60_001);
    expect(a).toEqual({ missingFrom: 3, seenUpTo: 5, openForMs: 60_001 });
  });

  it('a late-arriving row closes the hole and no alert fires (BREAKS when the contiguous mark does not advance)', () => {
    const g = new GapDetector(60_000);
    g.observe([1, 3], 0);
    g.observe([2], 10_000);
    expect(g.highestContiguousSeq).toBe(3);
    expect(g.check(500_000)).toBeUndefined();
  });

  it('a gap-free stream never alerts', () => {
    const g = new GapDetector(60_000);
    g.observe([1, 2, 3], 0);
    expect(g.check(1_000_000)).toBeUndefined();
  });
});

describe('readChangeFeed', () => {
  it('pages by seq and reports hasMore from a measured extra row (BREAKS when the page overlaps or hasMore is guessed)', async () => {
    const reader = new FakeOutbox([1, 2, 3, 4, 5].map((s) => row(s)));
    const p1 = await readChangeFeed(reader, T, 0, 2);
    expect(p1.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(p1.nextSeq).toBe(2);
    expect(p1.hasMore).toBe(true);
    const p3 = await readChangeFeed(reader, T, 4, 2);
    expect(p3.events.map((e) => e.seq)).toEqual([5]);
    expect(p3.hasMore).toBe(false);
    const empty = await readChangeFeed(reader, T, 5, 2);
    expect(empty).toEqual({ events: [], nextSeq: 5, hasMore: false });
  });

  it('clamps the page size and rejects a bad cursor (BREAKS when limit is unbounded)', async () => {
    const reader = new FakeOutbox(Array.from({ length: 300 }, (_, i) => row(i + 1)));
    const p = await readChangeFeed(reader, T, 0, 10_000);
    expect(p.events.length).toBe(CHANGE_FEED_MAX_PAGE);
    expect(p.hasMore).toBe(true);
    await expect(readChangeFeed(reader, T, -1, 5)).rejects.toThrow(RangeError);
  });

  it('never serves a DICOM-kind row on the FHIR feed (BREAKS when the kind filter is removed)', async () => {
    const reader = new FakeOutbox([row(1), row(2, { kind: 'dicom', resourceType: 'study' }), row(3)]);
    const p = await readChangeFeed(reader, T, 0, 10);
    expect(p.events.map((e) => e.seq)).toEqual([1, 3]);
  });
});

describe('fhir-tenant.reindex', () => {
  const ctx = (receipts: string[]): JobContext => ({ job: { subjectId: T } as never, input: {}, receipt: async (s, d) => { receipts.push(`${s} ${d}`); } });
  it('records the measured duration (BREAKS when the receipt is dropped)', async () => {
    const receipts: string[] = [];
    const h = fhirReindexHandler({ host: { reindex: async () => ({ resourcesIndexed: 42, durationMs: 1234 }) }, tenantExists: async () => true });
    await h.run(ctx(receipts));
    expect(receipts).toEqual(['reindex.done resources=42 durationMs=1234']);
  });
  it('fails with a stated code for an unknown tenant and for a host failure, never succeeding silently', async () => {
    const missing = fhirReindexHandler({ host: { reindex: async () => ({ resourcesIndexed: 0, durationMs: 0 }) }, tenantExists: async () => false });
    await expect(missing.run(ctx([]))).rejects.toMatchObject({ code: 'tenant_not_found' });
    const broken = fhirReindexHandler({ host: { reindex: async () => { throw new Error('boom'); } }, tenantExists: async () => true });
    const err = await broken.run(ctx([])).catch((e) => e);
    expect(err).toBeInstanceOf(JobFailure);
    expect((err as JobFailure).code).toBe('reindex_failed');
    expect((err as JobFailure).message).not.toContain('boom');
  });
});
