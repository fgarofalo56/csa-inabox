/**
 * Rollback (ADR-002 decision 6): delete ONLY resources whose step result is `created` by THIS run.
 * Ownership is the run's own result list, never a name match: a pre-existing product with the same
 * name has outcome `found` and is untouched. Failures are reported with what remains; nothing
 * reconciles orphans automatically.
 *
 * Rolling back a FINISHED run later (rollbackRun) is stricter: it takes the gateway write lease, and a
 * name is deleted only if (a) it is still in the owner's CURRENT ownership list and (b) the latest run
 * that touched it is this run. A later run that updated or re-created it owns it now.
 */
import type { ApiplaneRepo, RollbackReport, RunDoc, StepResult } from '../types';
import type { ApimClientLike, StepRegistry } from './registry';
import { boundError } from './registry';
import { acquireWriteLock, releaseWriteLock, type LockRepo } from './lease';

export interface RollbackDeps {
  client: ApimClientLike;
  registry: StepRegistry;
}

/** Reverse-order deletion of this run's creations. `allow` may veto a resource (reported as skipped). Never throws for one failed delete. */
export async function rollback(
  deps: RollbackDeps,
  run: { id: string; results: StepResult[] },
  allow?: (r: StepResult) => string | undefined,
): Promise<RollbackReport> {
  const report: RollbackReport = { deleted: [], failed: [], remaining: [] };
  const mine = run.results.filter((r) => r.outcome === 'created' && r.runId === run.id);
  for (const r of [...mine].reverse()) {
    const veto = allow?.(r);
    if (veto) {
      (report.skipped ??= []).push({ resourceId: r.resourceId, reason: veto });
      continue;
    }
    try {
      const h = deps.registry.stepType(r.resourceType).handler;
      await h.remove(deps.client, r.name);
      const after = await h.read(deps.client, r.name);
      if (after.exists) {
        report.failed.push({ resourceId: r.resourceId, error: 'The delete was accepted but the resource is still readable.' });
        report.remaining.push(r.resourceId);
      } else {
        report.deleted.push(r.resourceId);
      }
    } catch (e) {
      report.failed.push({ resourceId: r.resourceId, error: boundError(e) });
      report.remaining.push(r.resourceId);
    }
  }
  return report;
}

const TOUCHED = new Set(['created', 'updated', 'deleted']);
const newer = (a: RunDoc, b: RunDoc) => (a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt));

/** Operator-triggered rollback of a finished run; takes the write lease, records the report and trims ownership. */
export async function rollbackRun(
  deps: RollbackDeps & { repo: ApiplaneRepo<RunDoc>; locks: LockRepo; now: () => number; actor?: string; leaseTtlMs?: number },
  tenantId: string,
  runId: string,
): Promise<{ ok: true; run: RunDoc } | { ok: false; status: number; message: string }> {
  const run = await deps.repo.get(tenantId, runId);
  if (!run) return { ok: false, status: 404, message: `Run ${runId} was not found.` };
  if (run.state === 'running') return { ok: false, status: 409, message: 'The run is still in progress; recover or wait for it before rolling back.' };
  if (run.rollback && run.rollback.remaining.length === 0) return { ok: false, status: 409, message: 'This run was already rolled back.' };

  const lease = { tenantId, gatewayId: run.gatewayId, runId: `rollback-${run.id}`, holder: deps.actor ?? 'operator', ttlMs: deps.leaseTtlMs ?? 10 * 60_000, now: deps.now };
  const got = await acquireWriteLock(deps.locks, lease);
  if (!got.ok) return { ok: false, status: 409, message: `Another run (${got.lock.runId}) holds the write lock on this gateway${got.reason === 'interrupted' ? ' and was interrupted; recover it first' : ''}.` };
  try {
    // Re-read AFTER taking the lock: ownership and later runs are judged on current state.
    const all = (await deps.repo.list(tenantId)).filter((d) => d.docType === 'publishRun' || d.docType === 'deploymentRun') as RunDoc[];
    const sameGateway = all.filter((r) => r.gatewayId === run.gatewayId);
    const latestOwnerRun = sameGateway.filter((r) => r.ownerKey === run.ownerKey).sort(newer).at(-1) ?? run;
    const allow = (r: StepResult): string | undefined => {
      const latest = sameGateway
        .filter((x) => x.results.some((y) => y.resourceId === r.resourceId && TOUCHED.has(y.outcome)))
        .sort(newer).at(-1);
      if (latest && latest.id !== run.id) return `run ${latest.id} changed it after this run; it belongs to that run now`;
      if (!latestOwnerRun.ownership.includes(r.resourceId)) return 'no longer in the owner\'s current ownership list';
      return undefined;
    };
    const report = await rollback(deps, run, allow);
    const gone = new Set(report.deleted);
    const next: RunDoc = {
      ...run,
      rollback: report,
      ownership: run.ownership.filter((id) => !gone.has(id)),
      state: report.remaining.length === 0 ? 'rolledBack' : 'rollbackPartial',
      finishedAt: new Date(deps.now()).toISOString(),
    };
    await deps.repo.upsert(next);
    return { ok: true, run: next };
  } finally {
    await releaseWriteLock(deps.locks, tenantId, run.gatewayId, lease.runId);
  }
}
