/**
 * N5 — MATERIALIZE: dispatch an asset's REAL backing job.
 *
 * N5 owns no runner of its own. "Materialize" resolves the asset's materializer
 * binding and calls the client that ALREADY runs that engine for the rest of
 * the product:
 *
 *   sqlmesh / dbt     → lib/transform/transform-runner-client.runnerRun
 *                       (the loom-transform-runner Container App — the exact
 *                        call the N4 Plan/Apply wizard's Run step makes)
 *   synapse-pipeline  → lib/azure/synapse-dev-client.runPipeline
 *                       (Synapse Studio dev REST createRun)
 *   databricks-job    → lib/azure/databricks-client.runJob
 *                       (jobs/2.1 run-now, Entra token, no PAT)
 *
 * Every path is a REAL backend call (no-vaporware). An unbound or unconfigured
 * materializer returns an HONEST gate naming the exact env var / binding to set
 * — never a fabricated "queued" receipt.
 *
 * Both callers — the Materialize button and the asset-reconciler — go through
 * THIS function, so the run/failure watermarks the thrash guard depends on can
 * never diverge between the manual and automatic paths.
 *
 * Azure-native only: no Fabric / Power BI / Dagster host is reachable from any
 * branch. IL5: Synapse, Databricks and the transform runner are all in-boundary
 * services in the deployment's own VNet, so materialization runs air-gapped.
 */

import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { admitTransformProject, TRANSFORM_NAME } from '@/app/api/transform/_lib/project-context';
import { generateTransformProject, runnerEnv } from '@/lib/transform/transform-codegen';
import { runnerPlan, runnerRun, transformRunnerConfigGate } from '@/lib/transform/transform-runner-client';
import {
  resolveTransformBackend, validateTransformProject, type TransformProject,
} from '@/lib/transform/transform-project-model';
import { runPipeline, synapseConfigGate } from '@/lib/azure/synapse-dev-client';
import { runSynapsePipeline } from '@/lib/api/synapse-access';
import { mayRunTaggedJob } from '@/app/api/items/databricks-job/_lib/job-scope';
import { runJob, databricksConfigGate } from '@/lib/azure/databricks-client';
import { refusalText } from '@/lib/api/refusal-text';
import type { SessionPayload } from '@/lib/auth/session';
import type { AssetMaterializerBinding } from '@/lib/azure/asset-registry-model';

/** The outcome shape both the BFF and the reconciler record. */
export interface MaterializeResult {
  ok: boolean;
  /** Engine that actually ran. */
  engine: 'sqlmesh' | 'dbt' | 'synapse-pipeline' | 'databricks-job' | 'activation-sync' | 'none';
  /** Backend run identifier (SQLMesh log id, ADF runId, Databricks run_id). */
  runId?: string;
  /** True when the failure is an honest CONFIG gate, not an engine failure. */
  gated?: boolean;
  /** The env var / binding an operator must set to clear a gate. */
  missing?: string;
  /** The HTTP status of a refusal, when the caller may not run the job. */
  refused?: number;
  /** Human-readable outcome / engine log head. */
  detail: string;
}

function gate(engine: MaterializeResult['engine'], missing: string, detail: string): MaterializeResult {
  return { ok: false, engine, gated: true, missing, detail };
}

const notYours = (engine: MaterializeResult['engine'], detail: string): MaterializeResult => ({ ok: false, engine, refused: 403, detail });

async function refusal(engine: MaterializeResult['engine'], denied: Response): Promise<MaterializeResult> {
  return { ok: false, engine, refused: denied.status, detail: await refusalText(denied) };
}

/**
 * Run the asset's backing job. `dryRun` builds the plan WITHOUT writing (used by
 * the canvas's preview affordance and by tests) — only the transform engines
 * support a true no-write preview, so the other engines report it honestly
 * rather than pretending.
 */
export async function materializeAsset(
  session: SessionPayload,
  binding: AssetMaterializerBinding,
  opts: { assetKey: string; dryRun?: boolean } = { assetKey: '' },
): Promise<MaterializeResult> {
  switch (binding.kind) {
    case 'sqlmesh':
    case 'dbt':
      return materializeTransform(session, binding, opts);
    case 'synapse-pipeline':
      return materializeSynapsePipeline(session, binding, opts);
    case 'databricks-job':
      return materializeDatabricksJob(session, binding, opts);
    case 'activation-sync':
      return materializeActivationSync(session, binding, opts);
    default:
      return gate(
        'none',
        'materializer',
        'No materializer is bound to this asset. Open the asset inspector and bind a transformation project, a Synapse pipeline, or a Databricks job — Materialize runs that real job.',
      );
  }
}

async function materializeTransform(
  session: SessionPayload,
  binding: AssetMaterializerBinding,
  opts: { assetKey: string; dryRun?: boolean },
): Promise<MaterializeResult> {
  const engine = binding.kind === 'sqlmesh' ? 'sqlmesh' : 'dbt';
  if (!binding.itemId) {
    return gate(engine, 'materializer.itemId', 'The bound transformation project is missing. Re-bind the asset to a transformation-project item.');
  }
  const runnerGate = transformRunnerConfigGate();
  if (runnerGate) {
    return gate(
      engine,
      runnerGate.missing,
      `The transformation runner is not deployed in this environment (${runnerGate.missing} unset — svc-transform-runner). Authoring, the asset graph, and every freshness policy keep working; only the engine call is gated.`,
    );
  }

  // Ownership is re-checked here because the reconciler runs OUTSIDE a user
  // request: an asset can never materialize a project the caller cannot reach.
  const item = await loadOwnedItem(binding.itemId, 'transformation-project', session.claims.oid);
  if (!item) {
    return gate(engine, 'materializer.itemId', `The bound transformation project (${binding.itemId}) is not reachable for this principal.`);
  }
  const raw: unknown = item.state?.project;
  if (!raw || validateTransformProject(raw).length) {
    return gate(engine, 'materializer.itemId', 'The bound transformation project does not currently validate — open it and resolve the model errors before materializing.');
  }
  const project = raw as TransformProject;
  const backend = resolveTransformBackend({ project });
  const environment = binding.environment || project.defaultEnvironment || 'dev';
  if (!TRANSFORM_NAME.test(environment)) {
    return gate(engine, 'materializer.environment', 'The name of an environment can have only letters, digits, "_" and "-".');
  }
  // As the transform routes: whoever materializes the asset may run the project on its target.
  const admitted = await admitTransformProject(session, item, project, backend);
  if (admitted.denied) {
    return refusal(engine, admitted.denied);
  }
  const call = {
    files: generateTransformProject(admitted.project),
    backend,
    environment,
    env: runnerEnv(admitted.project),
  };

  const unprepared = opts.dryRun ? null : await admitted.prepare();
  if (unprepared) return refusal(engine, unprepared);
  const res = opts.dryRun ? await runnerPlan(call) : await runnerRun(call);
  const log = String(res.log || res.error || '').slice(0, 2000);
  if (!res.ok) {
    return { ok: false, engine, detail: log || `${backend} ${opts.dryRun ? 'plan' : 'run'} failed (exit ${res.exitCode ?? 'unknown'}).` };
  }
  return {
    ok: true,
    engine,
    runId: `${backend}:${environment}:${new Date().toISOString()}`,
    detail: log || `${backend} ${opts.dryRun ? 'plan' : 'run'} completed against ${environment}.`,
  };
}

async function materializeSynapsePipeline(
  session: SessionPayload,
  binding: AssetMaterializerBinding,
  opts: { assetKey: string; dryRun?: boolean },
): Promise<MaterializeResult> {
  if (!binding.pipelineName) {
    return gate('synapse-pipeline', 'materializer.pipelineName', 'No Synapse pipeline is bound to this asset.');
  }
  const g = synapseConfigGate();
  if (g) {
    return gate(
      'synapse-pipeline',
      g.missing,
      `Synapse is not configured in this deployment (${g.missing} unset). Set it in Admin → Environment configuration to let this asset materialize.`,
    );
  }
  if (opts.dryRun) {
    return {
      ok: false,
      engine: 'synapse-pipeline',
      detail: 'A Synapse pipeline has no no-write preview — use the pipeline editor\'s Debug run for a dry pass. Materialize triggers the real run.',
    };
  }
  // As the pipeline run route: an item the caller can edit owns the pipeline.
  const r = await runSynapsePipeline(session, binding.pipelineName, () => runPipeline(binding.pipelineName!, {}));
  if ('denied' in r) {
    if (r.denied.status === 409) throw new Error(((await r.denied.json()) as { error: string }).error);
    return notYours(
      'synapse-pipeline',
      `The bound pipeline "${binding.pipelineName}" does not belong to an item you can edit. Bind a pipeline of your own, or ask a tenant admin to bind this one to your pipeline item.`,
    );
  }
  const { run } = r;
  return {
    ok: true,
    engine: 'synapse-pipeline',
    runId: run.runId,
    detail: `Synapse pipeline ${binding.pipelineName} started (runId ${run.runId}).`,
  };
}

async function materializeDatabricksJob(
  session: SessionPayload,
  binding: AssetMaterializerBinding,
  opts: { assetKey: string; dryRun?: boolean },
): Promise<MaterializeResult> {
  if (!binding.jobId) {
    return gate('databricks-job', 'materializer.jobId', 'No Databricks job is bound to this asset.');
  }
  const g = databricksConfigGate();
  if (g) {
    return gate(
      'databricks-job',
      g.missing,
      `Databricks is not configured in this deployment (${g.missing} unset). Set it in Admin → Environment configuration to let this asset materialize.`,
    );
  }
  if (opts.dryRun) {
    return {
      ok: false,
      engine: 'databricks-job',
      detail: 'A Databricks job has no no-write preview. Materialize triggers the real run-now.',
    };
  }
  // As the job run route: the item named in the job's owner tag decides.
  if (!(await mayRunTaggedJob(session, binding.jobId))) {
    return notYours(
      'databricks-job',
      `Databricks job ${binding.jobId} does not belong to a job item you can edit. Bind the job of your own item (save that item once if its job has no owner tag yet), or ask a tenant admin to materialize this asset.`,
    );
  }
  const run = await runJob(binding.jobId, {
    // Idempotency token bounds a retry storm at the Databricks side too: the
    // SAME asset + minute can never enqueue two runs (thrash guard, defence 2).
    idempotency_token: `loom-asset-${opts.assetKey}-${new Date().toISOString().slice(0, 16)}`.slice(0, 64),
  });
  return {
    ok: true,
    engine: 'databricks-job',
    runId: String(run.run_id),
    detail: `Databricks job ${binding.jobId} started (run_id ${run.run_id}).`,
  };
}

/**
 * N7c — an asset bound to an activation-sync item runs the reverse-ETL sync when
 * its source data changes. The N5 reconciler observes the source Delta table's
 * commit version (asset-signals) and dispatches THIS on a real change, so the
 * activation rides the existing data-change trigger — no parallel scheduler. A
 * data-change trigger implies an INCREMENTAL run (Delta CDF); the shared run
 * service persists the run, advances the watermark, and alerts on failure.
 */
async function materializeActivationSync(
  session: SessionPayload,
  binding: AssetMaterializerBinding,
  opts: { assetKey: string; dryRun?: boolean },
): Promise<MaterializeResult> {
  if (!binding.itemId) {
    return gate('activation-sync', 'materializer.itemId', 'No activation-sync item is bound to this asset. Open the asset inspector and bind an Activation sync — a data-change on the source then runs the reverse-ETL sync.');
  }
  if (opts.dryRun) {
    return {
      ok: false,
      engine: 'activation-sync',
      detail: 'An activation sync has no no-write preview — it pushes rows to the destination. Materialize runs the real incremental sync.',
    };
  }
  // Lazy import: run-service pulls in Cosmos + destination clients that must not
  // load into the reconciler's hot path unless an activation asset is dispatched.
  const { executeActivationRun } = await import('@/lib/activation/run-service');
  const res = await executeActivationRun(session, binding.itemId, 'incremental');
  if (!res.ok && !res.run) {
    return { ok: false, engine: 'activation-sync', gated: res.status === 503, missing: res.missing, ...(res.status === 403 ? { refused: 403 } : {}), detail: res.error || 'Activation sync failed to start.' };
  }
  const run = res.run!;
  return {
    ok: run.status === 'succeeded',
    engine: 'activation-sync',
    runId: run.runId,
    detail:
      `Activation sync ${run.mode} ${run.status} — ${run.upserts} upsert, ${run.deletes} delete, ${run.errors} error`
      + (run.detail ? ` (${run.detail.slice(0, 160)})` : '') + '.',
  };
}
