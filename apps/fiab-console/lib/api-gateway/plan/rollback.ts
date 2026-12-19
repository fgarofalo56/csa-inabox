/**
 * Rollback (ADR-002 decision 6): delete ONLY resources whose step result is `created` by THIS run.
 * Ownership is the run's own result list, never a name match: a pre-existing product with the same
 * name has outcome `found` and is untouched. Failures are reported with what remains; nothing
 * reconciles orphans automatically.
 */
import type { ApiplaneRepo, RollbackReport, RunDoc, StepResult } from '../types';
import type { ApimClientLike, StepRegistry } from './registry';
import { boundError } from './registry';

export interface RollbackDeps {
  client: ApimClientLike;
  registry: StepRegistry;
}

/** Reverse-order deletion of this run's creations. Never throws for a single failed delete. */
export async function rollback(deps: RollbackDeps, run: { id: string; results: StepResult[] }): Promise<RollbackReport> {
  const report: RollbackReport = { deleted: [], failed: [], remaining: [] };
  const mine = run.results.filter((r) => r.outcome === 'created' && r.runId === run.id);
  for (const r of [...mine].reverse()) {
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

/** Operator-triggered rollback of a finished run; records the report and trims ownership. */
export async function rollbackRun(
  deps: RollbackDeps & { repo: ApiplaneRepo<RunDoc>; now: () => number },
  tenantId: string,
  runId: string,
): Promise<{ ok: true; run: RunDoc } | { ok: false; status: number; message: string }> {
  const run = await deps.repo.get(tenantId, runId);
  if (!run) return { ok: false, status: 404, message: `Run ${runId} was not found.` };
  if (run.state === 'running') return { ok: false, status: 409, message: 'The run is still in progress; recover or wait for it before rolling back.' };
  if (run.rollback && run.rollback.remaining.length === 0) return { ok: false, status: 409, message: 'This run was already rolled back.' };
  const report = await rollback(deps, run);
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
}
