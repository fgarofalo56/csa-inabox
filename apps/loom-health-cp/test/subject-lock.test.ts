// #5458: the durable per-(exclusiveGroup, subject) lock. Each test names the input that breaks it.

import { describe, expect, it } from 'vitest';
import { JobRunner } from '../src/jobs/runner.js';
import { LOCK_LEASE_MS, SubjectLocks, lockIdFor, type LockDoc } from '../src/jobs/subject-lock.js';
import { JobFailure, type JobDoc } from '../src/jobs/types.js';
import { MemoryCollection } from './helpers.js';

const GROUP = 'tenant-engine';
const T0 = new Date('2026-11-30T00:00:00Z');

/** Holds the first two subject-scoped reads until both replicas have issued one, so both pass the in-process check before either claims. */
class BarrierJobs extends MemoryCollection<JobDoc> {
  private arrivals = 0;
  private open!: () => void;
  private readonly gate = new Promise<void>((r) => (this.open = r));
  override async listWhere(field: 'state' | 'subjectId', value: string, limit: number): Promise<JobDoc[]> {
    if (field === 'subjectId' && this.arrivals < 2) {
      if (++this.arrivals === 2) this.open();
      await this.gate;
    }
    return super.listWhere(field, value, limit);
  }
}

function gated() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = { active: 0, max: 0, started: 0, release, gate };
  return {
    s,
    async run() {
      s.started++;
      s.active++;
      s.max = Math.max(s.max, s.active);
      await gate;
      s.active--;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

function replica(jobs: MemoryCollection<JobDoc>, locks: MemoryCollection<LockDoc>, run: () => Promise<void>, now = () => T0) {
  const logs: string[] = [];
  const r = new JobRunner(jobs, async () => true, (e, f) => logs.push(JSON.stringify({ e, ...f })), now, new SubjectLocks(locks, now));
  r.register({ kind: 'test.engine', subjectType: 'tenant', exclusiveGroup: GROUP, run });
  return { r, logs };
}
const req = (subjectId: string, key: string) => ({
  kind: 'test.engine', subjectType: 'tenant' as const, subjectId, idempotencyKey: key, requestedBy: 'c',
});

describe('durable subject lock across replicas (#5458)', () => {
  it('two replicas, same tenant, same group: exactly one runs, the other stays queued, then runs after', async () => {
    const jobs = new BarrierJobs();
    const locks = new MemoryCollection<LockDoc>();
    const h = gated();
    const a = replica(jobs, locks, () => h.run());
    const b = replica(jobs, locks, () => h.run());
    const [ja, jb] = await Promise.all([a.r.submit(req('t1', 'ka')), b.r.submit(req('t1', 'kb'))]);
    await settle();
    // Input that breaks it: no durable lock -> both replicas pass the in-process check and BOTH run (started 2, max 2).
    expect(h.s.started).toBe(1);
    expect(h.s.max).toBe(1);
    const states = [(await jobs.get(ja.job.id))?.state, (await jobs.get(jb.job.id))?.state].sort();
    expect(states).toEqual(['queued', 'running']); // the loser is queued, NOT failed
    h.s.release();
    await Promise.all([a.r.idle(), b.r.idle()]);
    await settle();
    await Promise.all([a.r.idle(), b.r.idle()]);
    expect(h.s.max).toBe(1); // 2 would mean the waiter ran concurrently with the holder
    expect([(await jobs.get(ja.job.id))?.state, (await jobs.get(jb.job.id))?.state]).toEqual(['succeeded', 'succeeded']);
  });

  it('different tenants, same group: both run at once (the lock is per subject, not global)', async () => {
    const jobs = new MemoryCollection<JobDoc>();
    const locks = new MemoryCollection<LockDoc>();
    const h = gated();
    const a = replica(jobs, locks, () => h.run());
    const b = replica(jobs, locks, () => h.run());
    await Promise.all([a.r.submit(req('t1', 'ka')), b.r.submit(req('t2', 'kb'))]);
    await settle();
    expect(h.s.max).toBe(2); // 1 means a global lock serialised unrelated tenants
    h.s.release();
    await Promise.all([a.r.idle(), b.r.idle()]);
  });

  it('expired lease: exactly one of two contenders takes it over (etag-conditional replace)', async () => {
    const locks = new MemoryCollection<LockDoc>();
    const id = lockIdFor(GROUP, 't1');
    await locks.create({
      id, kind: 'lock', group: GROUP, subjectId: 't1', holder: 'job-dead', acquiredAt: 'x',
      expiresAt: new Date(T0.getTime() - 1).toISOString(), // 1 ms expired
    });
    const [x, y] = [new SubjectLocks(locks, () => T0), new SubjectLocks(locks, () => T0)];
    const got = await Promise.all([x.acquire(GROUP, 't1', 'job-x'), y.acquire(GROUP, 't1', 'job-y')]);
    // Input that breaks it: an unconditional takeover lets BOTH contenders succeed (2 defined leases).
    expect(got.filter((l) => l !== undefined)).toHaveLength(1);
    const winner = got[0] ? 'job-x' : 'job-y';
    expect((await locks.get(id))?.holder).toBe(winner);
  });

  it('a live lease blocks (1 ms before expiry), an expired one does not (at expiry)', async () => {
    const locks = new MemoryCollection<LockDoc>();
    const mk = (expiresAt: Date) => ({
      id: lockIdFor(GROUP, 't1'), kind: 'lock' as const, group: GROUP, subjectId: 't1', holder: 'job-other', acquiredAt: 'x', expiresAt: expiresAt.toISOString(),
    });
    await locks.create(mk(new Date(T0.getTime() + 1)));
    const l = new SubjectLocks(locks, () => T0);
    expect(await l.acquire(GROUP, 't1', 'job-me')).toBeUndefined(); // acquiring over a live lease means the lease is ignored
    await locks.upsert(mk(T0));
    expect(await l.acquire(GROUP, 't1', 'job-me')).toBeDefined();
  });

  it('releases the lock in finally when the job throws, so the next job for the subject runs', async () => {
    const jobs = new MemoryCollection<JobDoc>();
    const locks = new MemoryCollection<LockDoc>();
    let n = 0;
    const a = replica(jobs, locks, async () => {
      if (n++ === 0) throw new JobFailure('boom', 'first job fails');
    });
    const first = await a.r.submit(req('t1', 'k1'));
    await a.r.idle();
    expect((await jobs.get(first.job.id))?.state).toBe('failed');
    // Input that breaks it: a lock not released on throw leaves holder = the failed job id (and blocks for LOCK_LEASE_MS).
    expect((await locks.get(lockIdFor(GROUP, 't1')))?.holder).toBe('');
    const second = await a.r.submit(req('t1', 'k2'));
    await a.r.idle();
    expect((await jobs.get(second.job.id))?.state).toBe('succeeded');
  });

  it('a failed release is logged and leaves the lease to expire; the job outcome is still recorded', async () => {
    const jobs = new MemoryCollection<JobDoc>();
    const locks = new (class extends MemoryCollection<LockDoc> {
      override async replace(doc: LockDoc): Promise<LockDoc> {
        if (doc.holder === '') throw new Error('store down'); // only the release writes holder ''
        return super.replace(doc);
      }
    })();
    let t = T0;
    const a = replica(jobs, locks, async () => {}, () => t);
    const { job } = await a.r.submit(req('t1', 'k1'));
    await a.r.idle();
    expect((await jobs.get(job.id))?.state).toBe('succeeded');
    expect(a.logs.some((l) => l.includes('job.lock_release_failed') && l.includes(job.id))).toBe(true); // silent swallow breaks this
    expect((await locks.get(lockIdFor(GROUP, 't1')))?.holder).toBe(job.id); // still held, not silently unlocked
    const next = await a.r.submit(req('t1', 'k2'));
    await a.r.idle();
    expect((await jobs.get(next.job.id))?.state).toBe('queued'); // blocked while the lease is live
    t = new Date(T0.getTime() + LOCK_LEASE_MS + 1);
    await a.r.tick();
    await a.r.idle();
    expect((await jobs.get(next.job.id))?.state).toBe('succeeded'); // lease expired -> recovered
  });

  it('a receipt renews the lease (expiry moves forward by the elapsed time)', async () => {
    const jobs = new MemoryCollection<JobDoc>();
    const locks = new MemoryCollection<LockDoc>();
    let t = T0;
    const rr = new JobRunner(jobs, async () => true, () => {}, () => t, new SubjectLocks(locks, () => t));
    let seenExpiry = '';
    rr.register({
      kind: 'test.engine', subjectType: 'tenant', exclusiveGroup: GROUP,
      async run(ctx) {
        t = new Date(T0.getTime() + 5 * 60 * 1000);
        await ctx.receipt('s', 'd');
        seenExpiry = (await locks.get(lockIdFor(GROUP, 't1')))?.expiresAt ?? '';
      },
    });
    await rr.submit(req('t1', 'k1'));
    await rr.idle();
    // Without renewal the expiry stays T0 + LOCK_LEASE_MS.
    expect(seenExpiry).toBe(new Date(T0.getTime() + 5 * 60 * 1000 + LOCK_LEASE_MS).toISOString());
  });
});

describe('blockedByRunning is not capped at 500 records (#5458 review finding)', () => {
  it('a running job of the subject at index >500 still blocks a queued job of the same group', async () => {
    const jobs = new MemoryCollection<JobDoc>();
    const base = {
      kind: 'test.engine', subjectType: 'tenant' as const, idempotencyKey: 'k', attempts: 1, input: {}, receipts: [], requestedBy: 'c',
      createdAt: T0.toISOString(), updatedAt: T0.toISOString(),
    };
    // 600 finished jobs of other subjects sort BEFORE the running one ('job-0..' < 'job-z'), pushing it to index 600.
    for (let i = 0; i < 600; i++) {
      await jobs.create({ ...base, id: `job-${String(i).padStart(4, '0')}`, subjectId: 'other', state: 'succeeded' });
    }
    await jobs.create({ ...base, id: 'job-zzzz-running', subjectId: 't1', state: 'running' });
    expect([...jobs.docs.keys()].sort().indexOf('job-zzzz-running')).toBe(600); // fixture arithmetic: beyond the old 500 window
    await jobs.create({ ...base, id: 'job-zzzz-queued', subjectId: 't1', state: 'queued', attempts: 0 });
    let ran = 0;
    const { r } = replica(jobs, new MemoryCollection<LockDoc>(), async () => { ran++; });
    await r.tick();
    await r.idle();
    // Input that breaks it: the old jobs.list(500) never saw the running job, so the queued one ran (ran === 1).
    expect(ran).toBe(0);
    expect((await jobs.get('job-zzzz-queued'))?.state).toBe('queued');
  });
});
