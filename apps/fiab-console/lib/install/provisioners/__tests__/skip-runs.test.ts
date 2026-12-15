/**
 * #5691: an automated per-roll install check must not start paid Databricks runs.
 *
 * Every `it` names the input that breaks it (assertion-design.md):
 *  - databricks-job with skipRuns:true must make ZERO run-now calls. Breaks if the early return
 *    is deleted: runJob is then called once and the `not.toHaveBeenCalled` assertion fails.
 *  - the same input WITHOUT skipRuns must still run-now (the user path is unchanged). Breaks if the
 *    skip became the default: runJob would be called 0 times.
 *  - the step text must say the run was skipped on request and must not claim a proven run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const runJob = vi.fn(async () => ({ run_id: 77 }));
const getJobRun = vi.fn(async () => ({ state: { life_cycle_state: 'TERMINATED', result_state: 'SUCCESS' } }));
vi.mock('@/lib/azure/databricks-client', () => ({
  databricksConfigGate: () => null,
  listJobs: async () => [],
  createJob: async () => ({ job_id: 42 }),
  updateJob: async () => undefined,
  runJob: (...a: unknown[]) => (runJob as unknown as (...x: unknown[]) => unknown)(...a),
  getJobRun: (...a: unknown[]) => (getJobRun as unknown as (...x: unknown[]) => unknown)(...a),
  mkdirsWorkspace: async () => undefined,
  importNotebook: async () => undefined,
}));

import { databricksJobProvisioner } from '../databricks-job';
import { databricksNotebookProvisioner } from '../databricks-notebook';
import { mlModelProvisioner } from '../ml-model';
import type { ProvisionerInput } from '../types';

function input(over: Partial<ProvisionerInput> = {}): ProvisionerInput {
  return {
    session: { claims: { oid: 'oid-1' } } as ProvisionerInput['session'],
    target: {} as ProvisionerInput['target'],
    cosmosItemId: 'item-1',
    workspaceId: 'ws-1',
    displayName: 'Medallion',
    appId: 'app-x',
    content: { tasks: [{ name: 'bronze', notebookPath: '/x/bronze' }] },
    ...over,
  } as ProvisionerInput;
}

beforeEach(() => { runJob.mockClear(); getJobRun.mockClear(); });

describe('databricks-job provisioner and skipRuns', () => {
  it('skipRuns:true creates the job, starts NO run, and says so plainly', async () => {
    const r = await databricksJobProvisioner(input({ skipRuns: true }));
    expect(runJob).not.toHaveBeenCalled();
    expect(r.status).toBe('created');
    expect(r.resourceId).toBe('42');
    expect(r.secondaryIds?.runSkipped).toBe('on-request');
    // No run id and no settled run state may appear: a skipped run must not read as a proven one.
    expect(r.secondaryIds?.lastRunId).toBeUndefined();
    expect(r.secondaryIds?.resultState).toBeUndefined();
    const text = (r.steps || []).join(' | ');
    expect(text).toMatch(/Run-now SKIPPED on request/);
    expect(text).toMatch(/NOT proven by a run/);
  });

  it('without skipRuns the default is unchanged: one run-now and a settled result', async () => {
    const r = await databricksJobProvisioner(input());
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(r.secondaryIds?.lastRunId).toBe('77');
    expect(r.secondaryIds?.runSkipped).toBeUndefined();
  });
});

describe('notebook and ml-model provisioners and skipRuns', () => {
  it('databricks-notebook skipRuns:true returns skipped (not created) with the reason', async () => {
    const r = await databricksNotebookProvisioner(input({ skipRuns: true, content: { cells: [] } }));
    expect(r.status).toBe('skipped');
    expect((r.steps || []).join(' ')).toMatch(/SKIPPED on request.*NOT proven by a run/);
  });

  it('ml-model skipRuns:true returns skipped and says the model is NOT trained', async () => {
    const r = await mlModelProvisioner(input({ skipRuns: true, content: { framework: 'sklearn', features: [], trainingCode: 'import mlflow' } }));
    expect(r.status).toBe('skipped');
    expect((r.steps || []).join(' ')).toMatch(/NOT trained or registered/);
  });
});
