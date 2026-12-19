/**
 * Per-gateway write lock (ADR-002 decision 2 / 8). One run at a time per gateway, held for the whole
 * run and renewed per step. A lock is NEVER taken over automatically: when its lease has expired while
 * the run was still `running` the worker may only have stalled, so the lock reports `interrupted` and
 * only recovery.ts (explicit operator confirmation) clears it.
 *
 * Fails closed: the lock repository MUST provide an atomic `create` and a holder-conditional
 * `replaceIfHolder` (Cosmos: create -> 409, replace with IfMatch etag). There is no read-then-write
 * fallback; a repository without them cannot be passed to the engine (type error).
 */
import type { ApiplaneRepo, WriteLockDoc } from '../types';

export interface LockRepo extends ApiplaneRepo<WriteLockDoc> {
  /** Insert only if absent; false when the id already exists. Must be atomic. */
  create(doc: WriteLockDoc): Promise<boolean>;
  /** Replace the lock only while `holderRunId` still holds it (etag / IfMatch); false otherwise. */
  replaceIfHolder(doc: WriteLockDoc, holderRunId: string): Promise<boolean>;
}

export const lockId = (gatewayId: string): string => `writeLock-${gatewayId}`;

export type AcquireResult =
  | { ok: true; lock: WriteLockDoc }
  | { ok: false; reason: 'held' | 'interrupted'; lock: WriteLockDoc };

export interface LeaseRequest {
  tenantId: string;
  gatewayId: string;
  runId: string;
  holder: string;
  ttlMs: number;
  now: () => number;
}

export async function acquireWriteLock(repo: LockRepo, req: LeaseRequest): Promise<AcquireResult> {
  const id = lockId(req.gatewayId);
  const t = req.now();
  const doc: WriteLockDoc = {
    id,
    tenantId: req.tenantId,
    docType: 'writeLock',
    gatewayId: req.gatewayId,
    runId: req.runId,
    holder: req.holder,
    acquiredAt: new Date(t).toISOString(),
    expiresAt: new Date(t + req.ttlMs).toISOString(),
  };
  const existing = await repo.get(req.tenantId, id);
  if (existing) return refusal(existing, t);
  if (await repo.create(doc)) return { ok: true, lock: doc };
  const winner = await repo.get(req.tenantId, id);
  return winner ? refusal(winner, t) : { ok: false, reason: 'held', lock: doc };
}

function refusal(lock: WriteLockDoc, nowMs: number): AcquireResult {
  return { ok: false, reason: Date.parse(lock.expiresAt) <= nowMs ? 'interrupted' : 'held', lock };
}

/** Extend the lease; false when this run no longer holds the lock. The write is conditional on the holder, never a blind upsert. */
export async function renewWriteLock(repo: LockRepo, req: LeaseRequest): Promise<boolean> {
  const cur = await repo.get(req.tenantId, lockId(req.gatewayId));
  if (!cur || cur.runId !== req.runId) return false;
  return repo.replaceIfHolder({ ...cur, expiresAt: new Date(req.now() + req.ttlMs).toISOString() }, req.runId);
}

/** Release only if `runId` still holds it (a stale worker must not free another run's lock). */
export async function releaseWriteLock(repo: LockRepo, tenantId: string, gatewayId: string, runId: string): Promise<boolean> {
  const cur = await repo.get(tenantId, lockId(gatewayId));
  if (!cur || cur.runId !== runId) return false;
  return repo.remove(tenantId, lockId(gatewayId));
}
