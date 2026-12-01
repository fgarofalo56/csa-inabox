// Durable per-(exclusiveGroup, subject) lock (#5458). The in-process claim lock in runner.ts cannot see another replica; this lock
// lives in the job store, so it can. The lock document sits in the existing jobs container (no new container, no bicep) under an id
// that cannot collide with a job id ('job-...').
//
//   absent            -> create-if-not-exists; a 409 means another replica just took it
//   held, unexpired   -> not acquired (the job stays queued and is retried on the next tick / wake)
//   released/expired  -> etag-conditional replace; of two contenders exactly one wins the etag, the other gets a conflict
//
// A crashed replica never releases, so every lease carries an expiry (LOCK_LEASE_MS) and is renewed while the job reports progress.

import { createHash } from 'node:crypto';
import { StoreConflictError } from '../http/errors.js';
import type { Collection, Doc } from '../store/types.js';

export const LOCK_LEASE_MS = 10 * 60 * 1000;

export interface LockDoc extends Doc {
  kind: 'lock';
  group: string;
  subjectId: string;
  /** Job id of the holder; '' once released. */
  holder: string;
  acquiredAt: string;
  expiresAt: string;
}

export function lockIdFor(group: string, subjectId: string): string {
  return 'lock-' + createHash('sha256').update(`${group}\n${subjectId}`).digest('hex').slice(0, 32);
}

export class SubjectLease {
  constructor(
    private readonly locks: SubjectLocks,
    /** Latest known stored doc (carries the etag the next conditional write needs). */
    public doc: LockDoc,
  ) {}
  renew(): Promise<void> {
    return this.locks.renew(this);
  }
  release(): Promise<void> {
    return this.locks.release(this);
  }
}

export class SubjectLocks {
  constructor(
    private readonly store: Collection<LockDoc>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private expiry(): string {
    return new Date(this.now().getTime() + LOCK_LEASE_MS).toISOString();
  }

  /** Returns the lease, or undefined when another holder has an unexpired lease (or won the race). */
  async acquire(group: string, subjectId: string, holder: string): Promise<SubjectLease | undefined> {
    const id = lockIdFor(group, subjectId);
    const ts = this.now().toISOString();
    const fresh = { id, kind: 'lock' as const, group, subjectId, holder, acquiredAt: ts, expiresAt: this.expiry() };
    try {
      const cur = await this.store.get(id);
      if (!cur) return new SubjectLease(this, await this.store.create(fresh));
      const live = cur.holder !== '' && Date.parse(cur.expiresAt) > this.now().getTime();
      if (live) return undefined;
      return new SubjectLease(this, await this.store.replace({ ...cur, ...fresh }));
    } catch (e) {
      if (e instanceof StoreConflictError) return undefined; // lost the create / takeover race
      throw e;
    }
  }

  /** Extends the lease. A conflict means the lease was taken over: that is an error the caller must see. */
  async renew(lease: SubjectLease): Promise<void> {
    lease.doc = await this.store.replace({ ...lease.doc, expiresAt: this.expiry() });
  }

  async release(lease: SubjectLease): Promise<void> {
    lease.doc = await this.store.replace({ ...lease.doc, holder: '', expiresAt: this.now().toISOString() });
  }
}
