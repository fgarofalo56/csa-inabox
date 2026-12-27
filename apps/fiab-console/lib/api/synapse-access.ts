/**
 * The access rule of everything that changes or runs an object in the shared
 * Synapse workspace, in one place. Reads are open to any signed-in user.
 *
 * An object (pipeline, dataset, data flow, linked service, trigger, integration
 * runtime, script or Spark job definition) belongs to the item that Loom
 * recorded as its creator: write access to that item is needed to overwrite,
 * run or delete it. A pipeline also belongs to the item whose provisioning
 * receipt names it. Every other object needs a tenant admin, and so do
 * integration runtime keys. A new object needs write access to the item it is
 * created from, which then owns it.
 *
 * Saving or running an object also uses the pipelines, datasets, data flows,
 * linked services, notebooks and Spark jobs it names, and what those name. For a
 * caller without the Scale role each must be one that `session` may change, or a
 * dataset or linked service that Loom's own installer made for every pipeline
 * (`lib/azure/shared-synapse-objects`). For a run each must also exist. Every part
 * of a definition must be one that `lib/api/pipeline-parts` understands, and every
 * lake folder must be in a lakehouse that `session` can open, or edit to write.
 * A running schedule uses what is stored, so a change is also checked against the
 * schedules that use the object, and one change, run or start is done at a time.
 *
 * Saving a notebook has its own rule (`lib/notebook/synapse-notebook-write`).
 */
import { createHash } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type { ItemAccess } from '@/lib/auth/item-access';
import { isTenantAdmin, requireTenantAdmin } from '@/lib/auth/feature-gate';
import type { LoomItemRef } from '@/lib/api/loom-item-header';
import { pageItemAccess, refItemAccess } from '@/lib/api/page-item-access';
import { canUseAnItem } from '@/lib/api/recorded-object-access';
import {
  createRecorded, forgetObject, itemOwnsArtifact, itemsRecording, NameInUseError, itemsWithPipelineReceipt, notebookOwners, objectRef, recordCreatedObject, type OwnerItem,
} from '@/lib/azure/created-objects';
import {
  dropInstallerMark, inTurn, refusedBySchedules, refusedDefinition, SCALE_OR_OWN, SERVICE_BUSY, type DefinitionSource,
} from '@/lib/api/pipeline-definitions';
import type { StillHeld } from '@/lib/azure/object-claims';
import { PART_KINDS, type PartKind } from '@/lib/api/pipeline-parts';
import { mayRunPoolSql } from '@/lib/api/shared-pool-access';
import type { ReferenceKind } from '@/lib/api/synapse-references';
import { forgetSharedSynapseObject, isInstallerLinkedService, isSharedSynapseObject } from '@/lib/azure/shared-synapse-objects';
import { getSynapseArtifact, listWholeCollection, synapseArtifactExists } from '@/lib/azure/synapse-artifacts-client';
import { getSynapseIntegrationRuntimeStatus } from '@/lib/azure/synapse-dev-client';

/** Each kind with its name in messages and its collection on the workspace. */
const KINDS = {
  pipeline: ['pipeline', 'pipelines'],
  dataset: ['dataset', 'datasets'],
  dataflow: ['data flow', 'dataflows'],
  linkedservice: ['linked service', 'linkedservices'],
  trigger: ['trigger', 'triggers'],
  runtime: ['integration runtime', ''],
  sqlscript: ['SQL script', 'sqlScripts'],
  kqlscript: ['KQL script', 'kqlScripts'],
  sparkjob: ['Spark job definition', 'sparkJobDefinitions'],
} as const;
export type SynapseKind = keyof typeof KINDS;

/** Items whose editors author objects in the shared Synapse workspace. */
const SYNAPSE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'synapse-pipeline', 'data-pipeline', 'adf-pipeline', 'mapping-dataflow', 'dataflow', 'copy-job',
  'linked-service', 'integration-runtime', 'synapse-notebook', 'notebook', 'spark-job-definition',
  'synapse-spark-pool',
]);

export const RUNTIME_KEYS_ADMIN_ONLY = {
  reason: 'Synapse integration runtime keys are restricted to tenant admins.',
  remediation: 'Ask a tenant admin to do this.',
};
const ITEM_WRITE_NEEDED = {
  reason: 'Creating or running objects in the shared Synapse workspace needs edit access to the item you are working in.',
  remediation: 'Open a saved item you can edit and try again, or ask a tenant admin.',
};

const refOf = (kind: SynapseKind, name: string) => objectRef(`synapse-${kind}`, name);

async function owners(kind: SynapseKind, name: string) {
  const recorded = await itemsRecording(refOf(kind, name));
  return recorded.length || kind !== 'pipeline' ? recorded : itemsWithPipelineReceipt(name);
}

/** Any answer but found or 404 throws. */
async function exists(kind: SynapseKind, name: string): Promise<boolean> {
  if (kind !== 'runtime') return synapseArtifactExists(KINDS[kind][1], name);
  return getSynapseIntegrationRuntimeStatus(name).then(() => true, (e) => {
    if ((e as { status?: number })?.status === 404) return false;
    throw e;
  });
}

/** A refusal, or null when the request comes from an item `session` can edit (for a new object, or a run that names none). */
export async function denySynapseWork(req: NextRequest, session: SessionPayload): Promise<NextResponse | null> {
  if (isTenantAdmin(session)) return null;
  return (await pageItemAccess(req, session, SYNAPSE_ITEM_TYPES))?.canWrite ? null : requireTenantAdmin(session, ITEM_WRITE_NEEDED);
}

/** Items whose cells run through `/api/notebook/[id]`. */
const CELL_ITEM_TYPES: readonly string[] = ['notebook', 'synapse-notebook'];

/** The notebook a cell runs in: write access to it, or a tenant admin (who may have none, `item: null`). */
export async function notebookForRun(
  session: SessionPayload, id: string,
): Promise<{ item: ItemAccess['item'] | null } | { denied: NextResponse }> {
  for (const type of CELL_ITEM_TYPES) {
    const access = await refItemAccess(session, { type, id }, new Set([type]));
    if (access?.canWrite) return { item: access.item };
  }
  const denied = requireTenantAdmin(session, {
    reason: 'Running cells needs edit access to a saved notebook.',
    remediation: 'Save the notebook first, or ask its owner for edit access.',
  });
  return denied ? { denied } : { item: null };
}

/** The start of the name of every interactive Spark session that runs the user's cells. */
export const ownSparkSessionName = (session: SessionPayload): string =>
  `loom-cell-${createHash('sha256').update(session.claims.oid.trim().toLowerCase()).digest('hex').slice(0, 24)}-`;

/** A Spark session belongs to the user who started it. May this user use the one with this name? */
export const mayUseSparkSession = (session: SessionPayload, livy: { name?: string | null } | null): boolean =>
  isTenantAdmin(session) || !!livy?.name?.startsWith(ownSparkSessionName(session));

export const NOT_YOUR_SPARK_SESSION = {
  ok: false,
  code: 'not_your_session',
  error: 'This Spark session was started by another user. Run the cell again to start your own.',
} as const;

/** The same rule for a job that names its item in stored configuration. */
export async function maySendSynapseWork(session: SessionPayload, ref: LoomItemRef | null | undefined): Promise<boolean> {
  if (isTenantAdmin(session)) return true;
  return !!(await refItemAccess(session, ref, SYNAPSE_ITEM_TYPES))?.canWrite;
}

/** True for a tenant admin, and for write access to an item that owns the object. */
async function mayChange(session: SessionPayload, kind: SynapseKind, name: string): Promise<boolean> {
  if (isTenantAdmin(session)) return true;
  return canUseAnItem(session, await owners(kind, name), 'write');
}

/** A refusal, or null when `session` may overwrite, run or delete the object. */
export async function denySynapseObject(session: SessionPayload, kind: SynapseKind, name: string): Promise<NextResponse | null> {
  if (await mayChange(session, kind, name)) return null;
  return requireTenantAdmin(session, {
    reason: `Loom has no record that an item you can edit created the Synapse ${KINDS[kind][0]} "${name}", so only a tenant admin can change or run it.`,
    remediation: kind === 'pipeline'
      ? 'Ask a tenant admin to bind this pipeline to your item, which gives the item\'s editors access to it.'
      : `Create your own ${KINDS[kind][0]} under another name, or ask a tenant admin.`,
  });
}

const label = (kind: ReferenceKind) => `Synapse ${kind === 'notebook' ? 'notebook' : KINDS[kind][0]}`;
const collection = (kind: ReferenceKind) => (kind === 'notebook' ? 'notebooks' : KINDS[kind][1]);

/** The shared workspace, for a caller and, for content that Loom writes for it, the item whose own objects count. */
const workspaceFor = (session: SessionPayload | null, item: OwnerItem | null): DefinitionSource => ({
  label,
  get: (kind, name) => getSynapseArtifact(collection(kind), name),
  shared: async (kind, name) => (kind === 'dataset' || kind === 'linkedservice') && isSharedSynapseObject(kind, name),
  refuses: async (kind, name) => {
    const own = kind === 'notebook' ? await notebookOwners(name) : await owners(kind, name);
    if (own.some((o) => o.id === item?.id) || (session && (await canUseAnItem(session, own, 'write')))) return null;
    return `This uses the ${label(kind)} "${name}", and Loom has no record that an item you can edit created it.`;
  },
  all: (kind) => listWholeCollection(collection(kind)),
});

const hasParts = (kind: SynapseKind): kind is PartKind => (PART_KINDS as readonly string[]).includes(kind);
const turnKey = () => `synapse/${(process.env.LOOM_SYNAPSE_WORKSPACE || '').trim().toLowerCase()}`;
const busy = () => NextResponse.json({ ok: false, code: 'busy', error: SERVICE_BUSY }, { status: 409 });

/** Why a running schedule does not allow this definition, or null. `item`: content that Loom writes for it. */
async function refusedWhileRunning(session: SessionPayload | null, item: OwnerItem | null, kind: SynapseKind, name: string, spec: unknown): Promise<string | null> {
  if (!hasParts(kind) || (await mayRunPoolSql(session))) return null;
  return refusedBySchedules(session, workspaceFor(session, item), { kind, name, properties: spec });
}

/** A refusal, or null when `session` may use every part of the definition of the object. */
async function denyReferences(session: SessionPayload, kind: SynapseKind, name: string, spec: unknown, run = false): Promise<NextResponse | null> {
  if (await mayRunPoolSql(session)) return null;
  const refused = await refusedDefinition({ session, source: workspaceFor(session, null), run, seen: new Set([refOf(kind, name)]) }, kind, spec, run);
  return refused === null ? null : requireTenantAdmin(session, { reason: `${refused} ${SCALE_OR_OWN.who}`, remediation: SCALE_OR_OWN.remediation });
}

/** Write an item's own content into its pipeline. Throws when it has a part that neither the item nor the signed-in user may use. */
export async function writeItemPipeline(session: SessionPayload | null, item: OwnerItem, name: string, spec: unknown, put: () => Promise<unknown>): Promise<void> {
  const refused = await mayRunPoolSql(session) ? null
    : await refusedDefinition({ session, source: workspaceFor(session, item), run: false, seen: new Set([refOf('pipeline', name)]) }, 'pipeline', spec, false);
  if (refused) throw new Error(`${refused} The activities were not written.`);
  const turn = await inTurn(turnKey(), async (held) => {
    const running = await refusedWhileRunning(session, item, 'pipeline', name, spec);
    if (running) return running;
    await held();
    await put();
    return null;
  });
  if (!turn || turn.value) throw new Error(`${turn?.value ?? SERVICE_BUSY} The activities were not written.`);
}

/** `denySynapseObject` for a run of the object, which also uses everything its definition names. */
export async function denySynapseRun(session: SessionPayload, kind: 'pipeline' | 'trigger', name: string): Promise<NextResponse | null> {
  const denied = await denySynapseObject(session, kind, name);
  if (denied || isTenantAdmin(session)) return denied;
  return denyReferences(session, kind, name, (await getSynapseArtifact(KINDS[kind][1], name))?.properties, true);
}

/** Run a stored pipeline with `run`, or a refusal. */
export async function runSynapsePipeline<T>(session: SessionPayload, name: string, run: () => Promise<T>): Promise<{ run: T } | { denied: NextResponse }> {
  const checked = async (held?: StillHeld) => {
    const denied = await denySynapseRun(session, 'pipeline', name);
    if (denied) return { denied };
    await held?.();
    return { run: await run() };
  };
  // This role may use every part, whatever someone else saves meanwhile.
  if (await mayRunPoolSql(session)) return checked();
  const turn = await inTurn(turnKey(), checked);
  return turn?.value ?? { denied: busy() };
}

/** Start a trigger, or a refusal. */
export async function startSynapseTrigger(session: SessionPayload, name: string, start: () => Promise<void>): Promise<NextResponse | null> {
  const turn = await inTurn(turnKey(), async (held) => {
    const denied = await denySynapseRun(session, 'trigger', name);
    if (denied) return denied;
    await held();
    await start();
    return null;
  });
  return turn ? turn.value : busy();
}

/** Create the pipeline `name` of `item` with `put`, unless it is there and the item's. Throws when it is something else's. */
export async function createItemSynapsePipeline(item: OwnerItem, name: string, put: (name: string) => Promise<unknown>): Promise<void> {
  const there = () => exists('pipeline', name);
  const turn = await inTurn(turnKey(), async (held) => {
    if (!(await there())) {
      await createRecorded(item, refOf('pipeline', name), there, held, () => put(name));
    } else if (!(await itemOwnsArtifact(item, 'synapse-pipeline', name))) throw new NameInUseError('Synapse pipeline', name);
  });
  if (!turn) throw new Error(SERVICE_BUSY);
}

/**
 * Create or overwrite an object. A new one is recorded on `item`; an existing
 * one follows `denySynapseObject`. The PUT replaces what it finds, so the name
 * is looked up first, and nothing is written when that fails. All of it is one turn.
 */
export async function saveSynapseObjectFor<T>(
  session: SessionPayload, item: OwnerItem | null, kind: SynapseKind, name: string, spec: unknown, put: () => Promise<T>,
): Promise<{ saved: T } | { denied: NextResponse }> {
  dropInstallerMark(spec);
  const turn = await inTurn(turnKey(), (held) => saveInTurn(session, item, kind, name, spec, held, put));
  return turn?.value ?? { denied: busy() };
}

async function saveInTurn<T>(
  session: SessionPayload, item: OwnerItem | null, kind: SynapseKind, name: string, spec: unknown, held: StillHeld, put: () => Promise<T>,
): Promise<{ saved: T } | { denied: NextResponse }> {
  const mine = await mayChange(session, kind, name);
  if (!mine && !item) return { denied: requireTenantAdmin(session, ITEM_WRITE_NEEDED)! };
  if (!mine && kind === 'linkedservice' && isInstallerLinkedService(name)) {
    return { denied: requireTenantAdmin(session, { reason: `Loom keeps the linked service name "${name}" for its own installer.`, remediation: 'Choose another name.' })! };
  }
  const denied = await denyReferences(session, kind, name, spec);
  if (denied) return { denied };
  const taken = await exists(kind, name);
  if (taken && !mine) {
    return {
      denied: NextResponse.json({
        ok: false,
        code: 'already_exists',
        error: `A Synapse ${KINDS[kind][0]} named "${name}" already exists and Loom has no record that an item you can edit created it. Choose another name, or ask a tenant admin.`,
      }, { status: 409 }),
    };
  }
  const refused = await refusedWhileRunning(session, null, kind, name, spec);
  if (refused) return { denied: requireTenantAdmin(session, { reason: `${refused} ${SCALE_OR_OWN.who}`, remediation: SCALE_OR_OWN.remediation })! };
  if (taken || !item) await held();
  const saved = await (!taken && item ? createRecorded(item, refOf(kind, name), () => exists(kind, name), held, put) : put());
  if (!taken && (kind === 'dataset' || kind === 'linkedservice')) await forgetSharedSynapseObject(kind, name);
  // A record left by an object that was deleted outside Loom does not cover a tenant admin's new one.
  // For anyone else that record is what allowed the save, so it stays.
  if (!taken && !item && isTenantAdmin(session)) await forgetObject(refOf(kind, name));
  return { saved };
}

/** `saveSynapseObjectFor` with the item the request names. */
export async function saveSynapseObject<T>(
  req: NextRequest, session: SessionPayload, kind: SynapseKind, name: string, spec: unknown, put: () => Promise<T>,
): Promise<{ saved: T } | { denied: NextResponse }> {
  const access = await pageItemAccess(req, session, SYNAPSE_ITEM_TYPES);
  return saveSynapseObjectFor(session, access?.canWrite ? access.item : null, kind, name, spec, put);
}

/** Start, stop or delete an object with `change`, or a refusal. */
export async function changeSynapseObject(
  session: SessionPayload, kind: SynapseKind, name: string, change: () => Promise<unknown>, o: { deletes?: true } = {},
): Promise<NextResponse | null> {
  const turn = await inTurn(turnKey(), async (held) => {
    const denied = await denySynapseObject(session, kind, name);
    if (denied) return denied;
    await held();
    await change();
    if (o.deletes) {
      await forgetObject(refOf(kind, name));
      if (kind === 'dataset' || kind === 'linkedservice') await forgetSharedSynapseObject(kind, name);
    }
    return null;
  });
  return turn ? turn.value : busy();
}

/** `changeSynapseObject` for a delete, which also drops the records. */
export const deleteSynapseObject = (session: SessionPayload, kind: SynapseKind, name: string, remove: () => Promise<unknown>): Promise<NextResponse | null> =>
  changeSynapseObject(session, kind, name, remove, { deletes: true });

/** Give a pipeline that no item owns to `item`. For a tenant admin who binds it there. */
export async function assignUnownedPipeline(item: OwnerItem, name: string): Promise<void> {
  if (!(await owners('pipeline', name)).length) await recordCreatedObject(item, refOf('pipeline', name));
}
