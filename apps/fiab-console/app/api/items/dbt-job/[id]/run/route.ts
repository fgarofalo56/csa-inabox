/**
 * POST /api/items/dbt-job/[id]/run
 *
 * Runs a dbt project. Three real, Azure-native execution paths, chosen by the
 * persisted state:
 *
 *   A. Visual project + databricks target (DEFAULT) — generate the project
 *      files from state.project, push them into a Loom workspace folder, and
 *      run a Databricks Job dbt_task with source=WORKSPACE. Fully Azure-native;
 *      works with LOOM_DEFAULT_FABRIC_WORKSPACE unset.
 *   B. Visual project + synapse/fabric target — generate the files and POST
 *      them to the loom-dbt-runner Container App (dbt-core + dbt-synapse over
 *      ODBC). Honest gate when LOOM_DBT_RUNNER_URL is unset.
 *   C. Legacy BYO-repo (state.repoUrl, no state.project) — the original
 *      git_source dbt_task path, preserved for back-compat.
 *
 * Runs what is saved on the item. A project is SQL its author wrote and runs as
 * the Console's identity, so the caller needs edit access to the item and the
 * Scale role, as does the person who last saved it; the target follows
 * `admitDbtWork`, and hosts come from the deployment. A repository brings its own
 * profile, so path C needs a tenant admin. The commands are checked against `dbt-commands.ts`.
 *
 * Persists the resolved Databricks job id back into state.databricksJobId so
 * subsequent Databricks runs reuse the same job container.
 */

import { isEstatePausedError } from '@/lib/estate/estate-wake-guard';
import { NextResponse } from 'next/server';
import { admitDbtWork, dbtSources } from '@/lib/api/dbt-access';
import { denyProjectSaver } from '@/lib/api/project-saver';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { withWorkspaceOwner } from '@/lib/api/route-toolkit';
import {
  createJob, runJob, updateJob, type JobSpec,
} from '@/lib/azure/databricks-client';
import {
  ownDbtJobId, pushProjectToDatabricks, runDbtOnDatabricks, runDbtOnRunner, dbtRunnerConfigGate,
} from '@/lib/dbt/dbt-runner';
import { dbtCommandProblem } from '@/lib/dbt/dbt-commands';
import { generateProject, defaultDbtCommands, findDanglingRefs } from '@/lib/dbt/dbt-codegen';
import { type DbtProjectGraph, validateDbtProjectGraph } from '@/lib/dbt/dbt-project-model';
import { updateItemState } from '@/lib/azure/item-state-update';
import { jerr } from '../../../_lib/item-crud';
import { resolveAuthorizedClusterId } from '../../../databricks-notebook/_lib/notebook-exec-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'dbt-job';

const REPO_ADMIN_ONLY = {
  reason: 'A project in a Git repository brings its own connection profile, so Loom cannot check where it runs. Only a tenant admin can run one.',
  remediation: 'Build the project in the visual builder, or ask a tenant admin to run it.',
};

interface DbtState {
  // Visual builder graph (new model).
  project?: DbtProjectGraph;
  // Legacy BYO-repo fields.
  repoUrl?: string;
  branch?: string;
  target?: string;
  profilesYaml?: string;
  models?: string[];
  commands?: string[];
  clusterId?: string;
  databricksJobId?: number;
}

function legacyCommands(spec: DbtState): string[] {
  if (spec.commands && spec.commands.length > 0) return spec.commands;
  const sel = spec.models && spec.models.length > 0 ? ` --select ${spec.models.join(' ')}` : '';
  return ['dbt deps', `dbt run --target ${spec.target || 'prod'}${sel}`];
}

function buildLegacyJobSpec(itemId: string, spec: DbtState, clusterId: string, commands: string[]): JobSpec {
  return {
    name: `loom-dbt-${itemId}`,
    git_source: {
      git_url: spec.repoUrl,
      git_provider: 'gitHub',
      git_branch: spec.branch || 'main',
    },
    tasks: [
      {
        task_key: 'dbt',
        existing_cluster_id: clusterId,
        dbt_task: { commands, source: 'GIT' },
      },
    ],
    max_concurrent_runs: 1,
  };
}

/** Databricks runs the project as the service identity that owns the job, on an all-purpose cluster. */
async function runCluster(spec: DbtState): Promise<{ id: string } | { refused: NextResponse }> {
  if (!spec.clusterId) return { refused: jerr('Select a Databricks cluster to run the project against.', 400) };
  const cluster = await resolveAuthorizedClusterId(spec.clusterId);
  return cluster.ok ? { id: cluster.clusterId } : { refused: jerr(cluster.error, cluster.status) };
}

export const POST = withWorkspaceOwner(ITEM_TYPE, async (_req, { session, item }) => {
  try {
    const id = item.id;
    // What runs is what is saved on the item.
    const spec = (item.state ?? {}) as DbtState;

    // ── A/B: visual-builder project present ───────────────────────────────
    // Validate the graph BEFORE codegen. A malformed graph (missing sources[], a
    // model with no layer, etc.) previously threw an unguarded TypeError in
    // generateProject → raw 502 (audit B10). Validate first and answer 400 with
    // field-level errors. A project with no usable models falls through to the
    // legacy BYO-repo path (which 400s honestly on its own).
    if (spec.project && typeof spec.project === 'object' &&
        Array.isArray(spec.project.models) && spec.project.models.length > 0) {
      const validation = validateDbtProjectGraph(spec.project);
      if (validation.length) {
        return NextResponse.json(
          {
            ok: false,
            code: 'invalid_project_graph',
            error: `Invalid dbt project graph: ${validation.map((v) => `${v.field}: ${v.message}`).join('; ')}`,
            errors: validation,
          },
          { status: 400 },
        );
      }
      const dangling = findDanglingRefs(spec.project);
      if (dangling.length) {
        return jerr(
          `Model graph has unresolved refs: ${dangling.map((d) => `${d.model}→${d.ref}`).join(', ')}. Fix or add the referenced models.`,
          400,
        );
      }
      const commands = (spec.commands && spec.commands.length)
        ? spec.commands
        : defaultDbtCommands(spec.models);
      const problem = commands.map(dbtCommandProblem).find(Boolean);
      if (problem) return jerr(problem, 400);
      const adapter = spec.project.target.adapter;
      const read = dbtSources(spec.project.sources);
      if (read.problem !== undefined) return jerr(read.problem, 400);
      const { sources } = read;
      const at = await admitDbtWork(session, item, {
        engine: adapter,
        projectName: spec.project.projectName,
        profileName: spec.project.profileName,
        target: spec.project.target,
        sources,
        models: spec.project.models.map((m) => m.name),
      });
      if (at.denied) return at.denied;
      const files = generateProject({ ...spec.project, sources, target: { adapter, ...at.target } });

      if (adapter === 'databricks') {
        const cluster = await runCluster(spec);
        if ('refused' in cluster) return cluster.refused;
        const unprepared = await at.prepare();
        if (unprepared) return unprepared;
        const { projectDir, written } = await pushProjectToDatabricks(id, files);
        const { jobId, runId } = await runDbtOnDatabricks({
          itemId: id, projectDir, clusterId: cluster.id, commands,
          existingJobId: spec.databricksJobId,
        });
        if (jobId !== spec.databricksJobId) {
          await updateItemState(item, (state) => ({ ...state, databricksJobId: jobId }));
        }
        return NextResponse.json({
          ok: true, backend: 'databricks', databricksJobId: jobId, run_id: runId,
          projectDir, filesWritten: written.length,
        });
      }

      // synapse / fabric → loom-dbt-runner Container App
      const gate = dbtRunnerConfigGate();
      if (gate) {
        return NextResponse.json({
          ok: false,
          code: 'not_configured',
          backend: adapter,
          error: `The ${adapter} dbt runtime is not deployed in this environment.`,
          hint: `Synapse/Fabric have no native dbt task. Deploy the loom-dbt-runner Container App and set ${gate.missing}. See platform/fiab/bicep/modules/integration/dbt-runner.bicep. The Databricks target runs today with no extra infra.`,
        }, { status: 503 });
      }
      const result = await runDbtOnRunner({
        files, commands, adapter,
        env: {
          DBT_SYNAPSE_SERVER: at.target.synapseServer || '',
          DBT_SYNAPSE_DATABASE: at.target.database || '',
          DBT_FABRIC_ENDPOINT: at.target.fabricEndpoint || '',
          DBT_FABRIC_DATABASE: at.target.database || '',
        },
      });
      return NextResponse.json({
        ok: result.ok, backend: adapter, log: result.log,
        results: result.results, exitCode: result.exitCode,
      }, { status: result.ok ? 200 : 502 });
    }

    // ── C: legacy BYO-repo path ───────────────────────────────────────────
    if (!spec.repoUrl) {
      return jerr('Build a model graph in the visual builder, or set a git repo URL for the BYO-repo path.', 400);
    }
    const commands = legacyCommands(spec);
    const problem = commands.map(dbtCommandProblem).find(Boolean);
    if (problem) return jerr(problem, 400);
    const denied = requireTenantAdmin(session, REPO_ADMIN_ONLY);
    if (denied) return denied;
    const unconfirmed = await denyProjectSaver(session, item, async (saver) => {
      const notAdmin = requireTenantAdmin(saver, REPO_ADMIN_ONLY);
      return notAdmin;
    });
    if (unconfirmed) return unconfirmed;
    const cluster = await runCluster(spec);
    if ('refused' in cluster) return cluster.refused;
    const jobSpec = buildLegacyJobSpec(id, spec, cluster.id, commands);
    let jobId = await ownDbtJobId(id, spec.databricksJobId);
    if (jobId) {
      await updateJob(jobId, jobSpec);
    } else {
      jobId = (await createJob(jobSpec)).job_id;
      const created = jobId;
      await updateItemState(item, (state) => ({ ...state, databricksJobId: created }));
    }
    const run = await runJob(jobId);
    return NextResponse.json({ ok: true, backend: 'databricks', databricksJobId: jobId, ...run });
  } catch (e: any) {
    if (isEstatePausedError(e)) return jerr(e.message, 409);
    return jerr(e?.message || String(e), 502);
  }
});
