/**
 * N4 — shared project resolver for the `/api/transform/[id]/**` BFF routes.
 *
 * Ownership is enforced by the route itself via `withWorkspaceOwner` (the
 * route-toolkit wrapper that runs the exact `loadOwnedItem` owner/workspace-ACL
 * check), so this helper receives the ALREADY-OWNED item. It works on the project
 * saved on the item: validate the graph, reject dangling refs, check that the
 * caller may run it on its target (`admitDbtWork`), and generate the files for
 * its engine.
 */

import { admitDbtWork, dbtSources, type DbtAdmission } from '@/lib/api/dbt-access';
import { apiError } from '@/lib/api/respond';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  generateTransformProject, runnerEnv, type GeneratedFile,
} from '@/lib/transform/transform-codegen';
import {
  findDanglingRefs, resolveTransformBackend, validateTransformProject,
  type TransformBackend, type TransformProject,
} from '@/lib/transform/transform-project-model';

export const TRANSFORM_ITEM_TYPE = 'transformation-project';

export interface TransformContext {
  itemId: string;
  project: TransformProject;
  backend: TransformBackend;
  files: GeneratedFile[];
  env: Record<string, string>;
  /** Creates the schema of the target when it does not exist. Call it right before a run that writes. */
  prepare: DbtAdmission['prepare'];
  /** The environment the caller asked for, defaulted from the project. */
  environment: string;
}

/** An environment and a model are arguments of the engine's command line. */
export const TRANSFORM_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;

/** The project with the target `session` may run it on, or the refusal. */
export async function admitTransformProject(
  session: SessionPayload, item: WorkspaceItem, project: TransformProject, backend: TransformBackend,
): Promise<{ project: TransformProject; prepare: DbtAdmission['prepare']; denied?: undefined } | { denied: Response }> {
  // SQLMesh reads the name of a source group as its schema.
  const read = backend === 'sqlmesh' ? { sources: project.sources, problem: undefined } : dbtSources(project.sources);
  if (read.problem !== undefined) return { denied: apiError(read.problem, 400, { code: 'invalid_project' }) };
  const { sources } = read;
  const at = await admitDbtWork(session, item, {
    engine: project.target.engine,
    projectName: project.projectName,
    profileName: project.profileName,
    target: project.target,
    sources: sources.map((s) => ({ schema: backend === 'sqlmesh' ? s.name : s.schema, table: s.table })),
    models: project.models.map((m) => m.name),
  });
  if (at.denied) return at;
  return { project: { ...project, backend, sources, target: { engine: project.target.engine, ...at.target } }, prepare: at.prepare };
}

/**
 * Resolve the owned item + request body into a ready-to-run context, or a
 * Response describing the exact problem (400 field-level validation, 400
 * dangling refs, 403 target) — never an unguarded throw (the dbt-job B10 lesson).
 */
export async function resolveTransformContext(
  session: SessionPayload,
  item: WorkspaceItem,
  body: unknown,
): Promise<TransformContext | Response> {
  const asked = (body as { environment?: unknown } | null)?.environment;
  const raw = (item.state as { project?: unknown } | undefined)?.project;

  const errors = validateTransformProject(raw);
  if (errors.length) {
    return apiError(
      `Invalid transformation project: ${errors.map((e) => `${e.field}: ${e.message}`).join('; ')}`,
      400,
      { code: 'invalid_project', errors },
    );
  }
  const project = raw as TransformProject;
  const dangling = findDanglingRefs(project);
  if (dangling.length) {
    return apiError(
      `Model graph has unresolved refs: ${dangling.map((d) => `${d.model}→${d.ref}`).join(', ')}. Add the referenced models or remove the ref.`,
      400,
      { code: 'dangling_refs', dangling },
    );
  }

  const backend = resolveTransformBackend({ project });
  const environment = typeof asked === 'string' && asked.trim()
    ? asked.trim()
    : (project.defaultEnvironment || 'dev');
  if (!TRANSFORM_NAME.test(environment)) {
    return apiError('The name of an environment can have only letters, digits, "_" and "-".', 400, { code: 'invalid_name' });
  }

  const admitted = await admitTransformProject(session, item, project, backend);
  if (admitted.denied) return admitted.denied;

  return {
    itemId: item.id,
    project: admitted.project,
    backend,
    files: generateTransformProject(admitted.project),
    env: runnerEnv(admitted.project),
    environment,
    prepare: admitted.prepare,
  };
}

/** Narrowing helper — `resolveTransformContext` returns either shape. */
export function isResponse(v: TransformContext | Response): v is Response {
  return v instanceof Response;
}
