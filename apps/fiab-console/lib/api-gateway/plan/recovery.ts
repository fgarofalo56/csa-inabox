/**
 * Interrupted-run recovery (ADR-002 decision 8). A run whose worker died keeps its write lock; nothing
 * takes it over. Recovery requires (1) explicit confirmation that the worker has stopped, (2) an expired
 * lease, then re-establishes deny through registered hooks, marks the run failed (its created resources
 * stay in ownership as orphans for the operator or a later unpublish), and releases the lock.
 */
import type { ApiplaneRepo, PlanDoc, RunDoc, WriteLockDoc } from '../types';
import { lockId } from './lease';
import { boundError } from './registry';
import type { EngineDeps } from './apply';

export type RecoveryOutcome =
  | { ok: true; run: RunDoc | undefined; orphans: string[] }
  | { ok: false; status: number; code: 'confirmationRequired' | 'noLock' | 'leaseLive' | 'gatewayNotFound' | 'denyFailed'; message: string };

export async function recoverInterruptedRun(
  deps: EngineDeps,
  req: { tenantId: string; gatewayId: string; confirmWorkerStopped: boolean; actor: string },
): Promise<RecoveryOutcome> {
  if (req.confirmWorkerStopped !== true) {
    return { ok: false, status: 400, code: 'confirmationRequired', message: 'Recovery needs explicit confirmation that the worker that held the lock has stopped.' };
  }
  const locks = deps.repo as ApiplaneRepo<WriteLockDoc>;
  const lock = await locks.get(req.tenantId, lockId(req.gatewayId));
  if (!lock) return { ok: false, status: 404, code: 'noLock', message: 'This gateway has no write lock to recover.' };
  if (Date.parse(lock.expiresAt) > deps.now()) {
    return { ok: false, status: 409, code: 'leaseLive', message: `The run's lease is still current until ${lock.expiresAt}; a live worker may still be writing. Wait for it to expire.` };
  }
  const gateway = await deps.gateways.get(req.tenantId, req.gatewayId);
  if (!gateway) return { ok: false, status: 404, code: 'gatewayNotFound', message: `Gateway ${req.gatewayId} is not registered.` };

  const runs = deps.repo as ApiplaneRepo<RunDoc>;
  const run = await runs.get(req.tenantId, lock.runId);
  if (run) {
    const client = deps.clientFor(gateway);
    try {
      for (const hook of deps.registry.recoveryHooks()) await hook({ run, client });
    } catch (e) {
      // Deny could not be re-established: keep the lock so the gateway stays closed to new writes.
      return { ok: false, status: 502, code: 'denyFailed', message: `Could not re-establish deny; the lock is kept. ${boundError(e)}` };
    }
    const failed: RunDoc = {
      ...run,
      state: 'failed',
      error: 'Interrupted: the worker stopped before the run finished. Recovered by an operator.',
      finishedAt: new Date(deps.now()).toISOString(),
      recovered: { by: req.actor, at: new Date(deps.now()).toISOString() },
    };
    await runs.upsert(failed);
    const plans = deps.repo as ApiplaneRepo<PlanDoc>;
    const plan = await plans.get(req.tenantId, run.planId);
    if (plan) await plans.upsert({ ...plan, status: 'failed' });
  }
  await locks.remove(req.tenantId, lockId(req.gatewayId));
  const orphans = run ? run.results.filter((r) => r.outcome === 'created').map((r) => r.resourceId) : [];
  return { ok: true, run, orphans };
}
