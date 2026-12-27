/**
 * Who last saved a dbt or SQLMesh project, the definition (RDL) of a paginated
 * report, or the query of a report, code report or dataflow.
 *
 * A project is SQL of the person who wrote it, and a run uses the rights of the
 * person who starts it. So a run also needs the person who last saved the
 * project to be allowed to run it, as a schedule does (`schedule-access.ts`).
 * The SQL of a report, and the script of a dataflow, run with an identity of Loom
 * for everyone who can use the item, so there the person who last saved it needs
 * the right.
 *
 * The record is server-owned item state (`projectSavedBy`, `rdlSavedBy`,
 * `querySavedBy`). It holds
 * the item and a hash of what a run uses, so a project or report that was changed,
 * copied, imported or restored in another way has no record until someone saves it.
 */
import { createHash } from 'node:crypto';
import { apiError } from '@/lib/api/respond';
import { storedUserSession } from '@/lib/auth/pipeline-access';
import type { SessionPayload } from '@/lib/auth/session';
import { updateItemState } from '@/lib/azure/item-state-update';
import type { WorkspaceItem } from '@/lib/types/workspace';

interface Saved {
  /** The server-owned state key of the record. */
  key: string;
  /** The state of the item that decides what a run does. */
  runKeys: readonly string[];
  /** The part of these keys that does, when it is not all of them. */
  part?: (value: unknown) => unknown;
  /** For the messages. */
  code: string; what: string; done: string; none: string; other: string;
}

const PROJECT_CONFIRM = 'Someone who may run it (this needs the Scale role) can open it, check its SQL, and save it with a change, such as a comment in a model.';
const PROJECT: Saved = {
  key: 'projectSavedBy',
  runKeys: ['project', 'commands', 'models', 'repoUrl', 'branch', 'target', 'clusterId'],
  code: 'project_not_confirmed', what: 'project', done: 'run it on its target, so it was not run',
  none: PROJECT_CONFIRM, other: PROJECT_CONFIRM,
};
const REPORT: Saved = {
  key: 'rdlSavedBy',
  runKeys: ['rdlXml'],
  code: 'report_not_confirmed', what: 'report', done: 'run its SQL, so it was not run',
  none: 'Someone with the Scale role can check its queries and save its definition (RDL) once.',
  other: 'Someone with the Scale role can check its queries and save its definition (RDL) with a change, such as a comment.',
};

const query = (runKeys: readonly string[], what: string, where: string, part?: Saved['part']): Saved => ({
  key: 'querySavedBy', runKeys, part,
  code: 'query_not_confirmed', what, done: 'run its query, so it was not run',
  none: `Someone with the Scale role can check its query and save ${where} once.`,
  other: `Someone with the Scale role can check its query and save ${where} with a change, such as a comment.`,
});
/** The items with a query of their own that runs with an identity of Loom. */
const QUERIES: Record<string, Saved> = {
  // Loom writes the SQL of the transform steps, so they are not a part of the query.
  report: query(['dataSource'], 'report', 'its data source', (v) => {
    const { appliedSteps: _steps, transformMode: _mode, modelItemId: _model, ...source } = (v ?? {}) as Record<string, unknown>;
    return source;
  }),
  'code-report': query(['source', 'engine'], 'report', 'it'),
  dataflow: query(['definition', 'sink'], 'dataflow', 'it'),
};

interface ProjectSave { itemId: string; hash: string; oid: string; tid?: string; upn?: string; at: string }
export type ProjectItem = Pick<WorkspaceItem, 'id' | 'workspaceId' | 'itemType' | 'state'>;

/** The same text for the same value, whatever the order of its keys. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v ?? null;
  return { of: Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]) };
}

const stateOf = (item: Pick<ProjectItem, 'state'>) => (item.state ?? {}) as Record<string, unknown>;
const hashOf = (of: Saved, item: Pick<ProjectItem, 'state'>): string =>
  createHash('sha256').update(JSON.stringify(of.runKeys.map((k) => canonical(of.part ? of.part(stateOf(item)[k]) : stateOf(item)[k])))).digest('hex');

/** The record, when it is about the project or report as it is now. */
function currentSave(of: Saved, item: Pick<ProjectItem, 'id' | 'state'>): ProjectSave | null {
  const r = stateOf(item)[of.key] as ProjectSave | undefined;
  return r?.oid && r.itemId === item.id && r.hash === hashOf(of, item) ? r : null;
}

async function record(of: Saved, session: SessionPayload, item: ProjectItem): Promise<void> {
  const { oid, tid, upn } = session.claims;
  const save: ProjectSave = {
    itemId: item.id, hash: hashOf(of, item), oid, ...(tid ? { tid } : {}), ...(upn ? { upn } : {}), at: new Date().toISOString(),
  };
  const next = await updateItemState(item, (state) => ({ ...state, [of.key]: save }));
  item.state = next.state;
}

/**
 * Record that `session` saved the project as `item` holds it. `before` is the item
 * as it was; a save that leaves the project as it was changes no record.
 */
export async function recordProjectSave(session: SessionPayload, item: ProjectItem, before?: Pick<ProjectItem, 'state'> | null): Promise<void> {
  if (before && hashOf(PROJECT, before) === hashOf(PROJECT, item)) return;
  await record(PROJECT, session, item);
}

/**
 * Record that `session` saved the definition of the report as `item` holds it. A
 * save with no change counts only when there is no record: the request holds the
 * whole definition and nothing else.
 */
export const recordReportSave = (session: SessionPayload, item: ProjectItem, before: ProjectItem): Promise<void> =>
  recordWhole(REPORT, session, item, before);

/** The same for the query of a report, code report or dataflow. `before` is null for a new item. */
export const recordQuerySave = (session: SessionPayload, item: ProjectItem, before: ProjectItem | null): Promise<void> =>
  recordWhole(QUERIES[item.itemType], session, item, before);

async function recordWhole(of: Saved, session: SessionPayload, item: ProjectItem, before: ProjectItem | null): Promise<void> {
  if (before && hashOf(of, before) === hashOf(of, item) && currentSave(of, before)) return;
  await record(of, session, item);
}

/**
 * A refusal, or null when the person who last saved the project passes `check`
 * too. `session` starts the run and has passed it.
 */
export const denyProjectSaver = (session: SessionPayload, item: ProjectItem, check: Check) =>
  denySaver(PROJECT, item, async (save) => save.oid === session.claims.oid ? null : check(await storedUserSession(save.oid, save.tid ?? '')));

/** A refusal, or null when the person who last saved the report's definition passes `check`. `session` renders it. */
export const denyReportSaver = (session: SessionPayload, item: ProjectItem, check: Check) =>
  denySaver(REPORT, item, async (save) => check(save.oid === session.claims.oid ? session : await storedUserSession(save.oid, save.tid ?? '')));

/** A refusal, or null when the person who last saved the query of a report, code report or dataflow passes `check`. */
export const denyQuerySaver = (session: SessionPayload | null, item: ProjectItem, check: Check) =>
  denySaver(QUERIES[item.itemType], item, async (save) => check(save.oid === session?.claims.oid ? session : await storedUserSession(save.oid, save.tid ?? '')));

type Check = (saver: SessionPayload) => Promise<Response | null>;

async function denySaver(of: Saved, item: ProjectItem, check: (save: ProjectSave) => Promise<Response | null>): Promise<ReturnType<typeof apiError> | null> {
  const save = currentSave(of, item);
  if (!save) {
    return apiError(`Loom has no record of who last saved this ${of.what} as it is now, so it was not run. ${of.none}`, 403, { code: of.code });
  }
  if (!(await check(save))) return null;
  return apiError(
    `Loom could not confirm that ${save.upn || save.oid}, who last saved this ${of.what}, may ${of.done}. ${of.other}`, 403, { code: of.code },
  );
}
