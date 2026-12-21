// W3-4 DICOM change-feed pager and W3-5 purge. Each test names the input that breaks it. Synthetic UIDs only.
import { describe, expect, it, vi } from 'vitest';
import { readDicomChangeFeed } from '../src/relay/dicom-change-feed.js';
import { planPurge, runPurge, type PurgeHost, type SoftDeletedInstance } from '../src/jobs/dicom-purge.js';
import type { OutboxReader } from '../src/relay/types.js';

const T = 'tenant-a';
const HASH = 'b'.repeat(64);
function row(seq: number, over: Record<string, unknown> = {}) {
  return { seq, tenant: T, kind: 'dicom', resourceType: 'instance', id: `1.2.3.${seq}`, versionId: '', op: 'create', occurredAt: '2026-12-21T00:00:00.000Z', hash: HASH, ...over };
}
function readerOf(rows: Record<string, unknown>[]): OutboxReader {
  return {
    async readAfter(_t, after, limit) { return rows.filter((r) => (r.seq as number) > after).slice(0, limit); },
    async readUnrelayed() { return []; },
    async markRelayed() {},
  };
}

describe('readDicomChangeFeed', () => {
  it('5 STOW rows give 5 events seq 1..5 (BREAKS when a row is skipped: length 4 and seq 3 missing)', async () => {
    const p = await readDicomChangeFeed(readerOf([1, 2, 3, 4, 5].map((s) => row(s))), T, 0, 100);
    expect(p.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(p.missingSeqs).toEqual([]);
    expect(p.events[0]).toMatchObject({ level: 'instance', uid: '1.2.3.1', op: 'create' });
  });

  it('reports a hole instead of hiding it (BREAKS when seq 3 is absent: missingSeqs is [3])', async () => {
    const p = await readDicomChangeFeed(readerOf([row(1), row(2), row(4), row(5)]), T, 0, 100);
    expect(p.missingSeqs).toEqual([3]);
  });

  const fhir = (seq: number) => row(seq, { kind: 'fhir', resourceType: 'Patient', id: `p${seq}` });

  it('mixed kinds with NO gap report [] (BREAKS when holes are computed over the dicom-only events: seq 2 would read as missing)', async () => {
    const p = await readDicomChangeFeed(readerOf([row(1), fhir(2), row(3)]), T, 0, 100);
    expect(p.events.map((e) => e.seq)).toEqual([1, 3]);
    expect(p.missingSeqs).toEqual([]);
  });

  it('mixed kinds with a REAL gap report it (BREAKS when computed over dicom-only events: [1 dicom, 3 fhir] would show no hole at 2)', async () => {
    expect((await readDicomChangeFeed(readerOf([row(1), fhir(3)]), T, 0, 100)).missingSeqs).toEqual([2]);
    expect((await readDicomChangeFeed(readerOf([fhir(2), row(3)]), T, 0, 100)).missingSeqs).toEqual([1]);
  });

  it('rejects a reordered read (BREAKS when seq 3 precedes seq 2)', async () => {
    await expect(readDicomChangeFeed(readerOf([row(1), row(3), row(2)]), T, 0, 100)).rejects.toThrow(/out of order/);
  });

  it('advances nextSeq past non-dicom rows so paging cannot stall (BREAKS when nextSeq stays at 0 with 3 fhir rows)', async () => {
    const p = await readDicomChangeFeed(readerOf([row(1, { kind: 'fhir', resourceType: 'Patient', id: 'p1' }), row(2, { kind: 'fhir', resourceType: 'Patient', id: 'p2' }), row(3)]), T, 0, 2);
    expect(p.events).toEqual([]);
    expect(p.nextSeq).toBe(2);
    expect(p.hasMore).toBe(true);
  });

  it('pages: limit 2 over 5 rows gives hasMore, the last page gives none', async () => {
    const r = readerOf([1, 2, 3, 4, 5].map((s) => row(s)));
    const a = await readDicomChangeFeed(r, T, 0, 2);
    expect([a.events.length, a.nextSeq, a.hasMore]).toEqual([2, 2, true]);
    const c = await readDicomChangeFeed(r, T, 4, 2);
    expect([c.events.length, c.nextSeq, c.hasMore]).toEqual([1, 5, false]);
  });

  it('refuses another tenant row and a bad level or UID', async () => {
    await expect(readDicomChangeFeed(readerOf([row(1, { tenant: 'tenant-b' })]), T, 0, 10)).rejects.toThrow(/another tenant/);
    await expect(readDicomChangeFeed(readerOf([row(1, { resourceType: 'patient' })]), T, 0, 10)).rejects.toThrow(/level/);
    await expect(readDicomChangeFeed(readerOf([row(1, { id: '1.2.x' })]), T, 0, 10)).rejects.toThrow(/UID/);
  });

  it('a payload-shaped extra field is a parse error (no PHI on the event path)', async () => {
    await expect(readDicomChangeFeed(readerOf([row(1, { patientName: 'X' })]), T, 0, 10)).rejects.toThrow();
  });
});

const NOW = new Date('2027-02-01T00:00:00.000Z');
const NO_HOLD = { legalHold: false, immutability: false };
const item = (name: string, deletedAt: string): SoftDeletedInstance => ({ blobPath: `${T}/2026/1.2.3/1.2.3.4/${name}`, deletedAt });

describe('planPurge', () => {
  it('keeps an item inside the window and takes one at the exact boundary (BREAKS when retention is ignored: the 10-day-old item would be due)', () => {
    const p = planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 30, items: [item('1.1', '2027-01-22T00:00:00.000Z'), item('1.2', '2027-01-02T00:00:00.000Z'), item('1.3', '2026-12-01T00:00:00.000Z')] });
    expect(p.due.map((d) => d.blobPath.split('/').pop())).toEqual(['1.2', '1.3']);
    expect(p.notDue).toBe(1);
  });

  it('purges nothing under a legal hold or immutability (BREAKS when the hold is ignored: a 400-day-old item would be due)', () => {
    const old = [item('1.1', '2025-12-01T00:00:00.000Z')];
    expect(planPurge({ tenant: T, hold: { legalHold: true, immutability: false }, now: NOW, retentionDays: 30, items: old })).toMatchObject({ due: [], heldBy: 'legal-hold' });
    expect(planPurge({ tenant: T, hold: { legalHold: false, immutability: true }, now: NOW, retentionDays: 30, items: old })).toMatchObject({ due: [], heldBy: 'immutability' });
  });

  it('refuses malformed paths and a malformed tenant (BREAKS when any of these is accepted)', () => {
    for (const bad of [T + '/', T + '/2026//x', T + '/2026/./x', T + '/2026/x/.', T + '/2026/x/..', T + '/2026\\x', T + '/../tenant-b/x', 'tenant-ab/2026/x']) {
      expect(() => planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 30, items: [{ blobPath: bad, deletedAt: '2026-01-01T00:00:00.000Z' }] }), bad).toThrow(/outside tenant/);
    }
    expect(() => planPurge({ tenant: '', hold: NO_HOLD, now: NOW, retentionDays: 30, items: [{ blobPath: '/2026/x', deletedAt: '2026-01-01T00:00:00.000Z' }] })).toThrow(/malformed tenant/);
  });

  it('requires strict ISO-8601 and does not purge a future deletedAt (BREAKS when "2027" is accepted or a future date is due)', () => {
    for (const bad of ['2027', '2027-01-01', 'Jan 1 2027', '2027-01-01T00:00:00']) {
      expect(() => planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 0, items: [item('1.1', bad)] }), bad).toThrow(/unparseable/);
    }
    const p = planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 0, items: [item('1.1', '2027-03-01T00:00:00.000Z')] });
    expect(p.due).toEqual([]);
    expect(p.notDue).toBe(1);
  });

  it('refuses a path outside the tenant and an unparseable age', () => {
    expect(() => planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 30, items: [{ blobPath: 'tenant-b/2026/1/2/3', deletedAt: '2026-01-01T00:00:00.000Z' }] })).toThrow(/outside tenant/);
    expect(() => planPurge({ tenant: T, hold: NO_HOLD, now: NOW, retentionDays: 30, items: [item('1.1', 'soon')] })).toThrow(/unparseable/);
  });
});

class FakeBlobs implements PurgeHost {
  present = new Set<string>();
  deleted: string[] = [];
  ignoreDelete = false;
  throwOnDelete: string | null = null;
  constructor(public items: SoftDeletedInstance[]) { for (const i of items) this.present.add(i.blobPath); }
  async listSoftDeleted() { return this.items; }
  async purgeBlob(p: string) { if (this.throwOnDelete) throw new Error(this.throwOnDelete); this.deleted.push(p); if (!this.ignoreDelete) this.present.delete(p); }
  async blobExists(p: string) { return this.present.has(p); }
}

describe('runPurge', () => {
  it('after the window the blob is absent, before it the blob stays (BREAKS when the window is ignored)', async () => {
    const early = item('1.1', '2027-01-25T00:00:00.000Z');
    const late = item('1.2', '2026-12-01T00:00:00.000Z');
    const host = new FakeBlobs([early, late]);
    const r = await runPurge(host, { tenant: T, retentionDays: 30, hold: NO_HOLD, now: NOW });
    expect(r.purged).toEqual([late.blobPath]);
    expect(host.present.has(late.blobPath)).toBe(false);
    expect(host.present.has(early.blobPath)).toBe(true);
  });

  it('does not claim purged when the read-back still sees the blob', async () => {
    const host = new FakeBlobs([item('1.2', '2026-12-01T00:00:00.000Z')]);
    host.ignoreDelete = true;
    const r = await runPurge(host, { tenant: T, retentionDays: 30, hold: NO_HOLD, now: NOW });
    expect(r.purged).toEqual([]);
    expect(r.failed).toEqual([{ blobPath: host.items[0]!.blobPath, reason: 'blob still present after delete' }]);
  });

  it('fails closed on a bad row: one due item plus one unparseable row makes ZERO delete calls (BREAKS when bad rows are skipped)', async () => {
    const host = new FakeBlobs([item('1.1', '2026-12-01T00:00:00.000Z'), item('1.2', 'soon')]);
    await expect(runPurge(host, { tenant: T, retentionDays: 30, hold: NO_HOLD, now: NOW })).rejects.toThrow(/unparseable/);
    expect(host.deleted).toEqual([]);
  });

  it('a failing delete reports only the literal public message plus a ref, never the error text (BREAKS when e.message is returned)', async () => {
    const host = new FakeBlobs([item('1.2', '2026-12-01T00:00:00.000Z')]);
    host.throwOnDelete = 'https://acct.blob.example/pixel?sig=SECRETISH';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await runPurge(host, { tenant: T, retentionDays: 30, hold: NO_HOLD, now: NOW });
    spy.mockRestore();
    expect(r.purged).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.reason).toMatch(/^blob delete failed \(ref: [0-9a-f]{8}\)$/);
    expect(host.present.has(host.items[0]!.blobPath)).toBe(true);
  });

  it('a held tenant makes zero delete calls', async () => {
    const host = new FakeBlobs([item('1.2', '2026-12-01T00:00:00.000Z')]);
    await runPurge(host, { tenant: T, retentionDays: 30, hold: { legalHold: true, immutability: false }, now: NOW });
    expect(host.deleted).toEqual([]);
  });
});
