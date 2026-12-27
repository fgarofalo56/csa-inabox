/**
 * Which definitions a caller may save or run in the shared Data Factory. Whether
 * the caller may change the factory at all is in `lib/api/adf-access` and
 * `lib/auth/pipeline-access`.
 *
 * An object works with the identity of the factory. For a caller without the
 * Scale role every part of it, and of the stored objects it uses, must be one
 * that `lib/api/pipeline-parts` understands, and its lake folders must be in a
 * lakehouse the caller can open, or edit to write. Any editor can use a stored
 * object by its name. To overwrite, start, stop or delete one, it must belong to
 * an item the caller can edit (`lib/api/adf-ownership`).
 *
 * Every write of a definition goes through `saveAdfObject`, every start of a
 * trigger through `startAdfTrigger`, every stop and delete through
 * `changeAdfObject` and every run through `runAdfPipeline`: a
 * schedule or run uses what is stored, so a change is checked against the running
 * schedules that use the object, and one of these is done at a time in a factory.
 *
 * Call these inside `withFactoryOverride`, so that the objects are looked up in
 * the factory that the request uses.
 */
import { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { mayRunPoolSql } from '@/lib/api/shared-pool-access';
import { isObj, read, text, UnclearDefinition, type Obj } from '@/lib/api/definition-values';
import {
  dropInstallerMark, inTurn, refusedBySchedules, refusedDefinition, SCALE_OR_OWN, SERVICE_BUSY, type DefinitionSource,
} from '@/lib/api/pipeline-definitions';
import { checkParts, type PartKind } from '@/lib/api/pipeline-parts';
import { admitAdfWrite, adfLabel, adfRef, itemOwnsAdfObject, refusedAdfChange, type AdfKind } from '@/lib/api/adf-ownership';
import { checkPowerQuery } from '@/lib/api/power-query-parts';
import { admitWorkFolder, isLakeService, namesIn, type ReferenceKind } from '@/lib/api/synapse-references';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { getAdfCdc, getDataFlow, getDataset, getIntegrationRuntime, getLinkedService, getPipeline, getTrigger, listFactoryObjects } from '@/lib/azure/adf-client';
import { currentFactoryOverride, factoryKey } from '@/lib/azure/adf-factory-context';
import type { StillHeld } from '@/lib/azure/object-claims';
import { suffixedArtifactName } from '@/lib/azure/backing-name';
import { CREATED_OBJECTS_KEY, createRecorded, forgetObject, NameInUseError, objectRef, type OwnerItem } from '@/lib/azure/created-objects';
import { nullOn404 } from '@/lib/install/provisioners/_seed-dev-pipeline';

const READ: Partial<Record<ReferenceKind, (name: string) => Promise<{ properties?: unknown }>>> = {
  pipeline: (n) => getPipeline(n), dataset: (n) => getDataset(n), dataflow: (n) => getDataFlow(n), linkedservice: (n) => getLinkedService(n), trigger: (n) => getTrigger(n),
};
const LABELS: Partial<Record<ReferenceKind, string>> = { dataflow: 'data flow', linkedservice: 'linked service', sparkjob: 'Spark job' };
const label = (kind: ReferenceKind) => `Data Factory ${LABELS[kind] ?? kind}`;

const factory: DefinitionSource = {
  label,
  get: async (kind, name) => {
    const get = READ[kind];
    return get ? nullOn404(() => get(name)) : {};
  },
  shared: async () => false,
  refuses: async (kind) => (READ[kind] ? null : `Using a ${LABELS[kind] ?? kind} from the Data Factory needs the Scale role.`),
  all: (kind) => listFactoryObjects(`${kind}s`, `Listing ${kind}s`, true),
};

async function refusedIn(session: SessionPayload | null, kind: PartKind, name: string, properties: unknown, run: boolean): Promise<string | null> {
  if (await mayRunPoolSql(session)) return null;
  return refusedDefinition({ session, source: factory, run, seen: new Set([objectRef(`synapse-${kind}`, name)]) }, kind, properties, run);
}

const refusal = (session: SessionPayload, refused: string | null) => (refused === null ? null
  : requireTenantAdmin(session, { reason: `${refused} ${SCALE_OR_OWN.who}`, remediation: SCALE_OR_OWN.remediation }));

/** The reason that `check` throws for a caller without the Scale role, or null. */
async function reasonOf(session: SessionPayload | null, check: () => Promise<void>): Promise<string | null> {
  if (await mayRunPoolSql(session)) return null;
  try {
    await check();
    return null;
  } catch (e) {
    if (e instanceof UnclearDefinition || e instanceof EndpointRefusedError) return e.message;
    throw e;
  }
}

/** A refusal, or null when `session` may use this definition, for one that is not stored. */
export async function denyAdfDefinition(session: SessionPayload, kind: PartKind, name: string, properties: unknown): Promise<NextResponse | null> {
  dropInstallerMark(properties);
  return refusal(session, await refusedIn(session, kind, name, properties, false));
}

/** Why a new definition may not be written while schedules and captures run, or null. */
async function refusedWhileRunning(session: SessionPayload | null, kind: PartKind, name: string, properties: unknown): Promise<string | null> {
  if (await mayRunPoolSql(session)) return null;
  const refused = await refusedBySchedules(session, factory, { kind, name, properties });
  return refused ?? (kind === 'linkedservice' ? refusedByCaptures(session, name, properties) : null);
}

type Saved<T> = { saved: T } | { refused: string; busy?: true };
interface WriteOptions {
  /** For a definition that Loom wrote itself: its parts are not checked, only the running schedules. */
  parts?: false;
  /** For an object that Loom keeps for every item, with the same content each time: it belongs to no item. */
  shared?: true;
  /** For an item that is stored after this write, with `adfRecord` in its state. */
  unsaved?: true;
}

/** Item state that records the pipeline of an item that is not stored yet. */
export const adfRecord = (name: string): Record<string, string[]> => ({ [CREATED_OBJECTS_KEY]: [adfRef('pipeline', name)] });

/** True when the factory of the request has the object. */
export const adfObjectExists = async (kind: AdfKind, name: string): Promise<boolean> => (
  await nullOn404<unknown>(() => (kind === 'cdc' ? getAdfCdc(name) : kind === 'runtime' ? getIntegrationRuntime(name) : READ[kind]!(name)))) !== null;

/** Write an object that `session` may write from `item`, and record a new one there. */
async function putOwned<T>(
  session: SessionPayload | null, item: OwnerItem | null, kind: AdfKind, name: string, held: StillHeld, put: () => Promise<T>, o: WriteOptions = {},
): Promise<Saved<T>> {
  const may = o.shared ? null : await admitAdfWrite(session, item, kind, name, () => adfObjectExists(kind, name));
  if (may && 'refused' in may) return may;
  if (may && !o.unsaved) return { saved: await may.write(held, put) };
  await held();
  return { saved: await put() };
}

/** `work` in the turn of the factory, for content that Loom writes for an item. Throws when it stays busy. */
export async function inFactoryTurn<T>(work: (held: StillHeld) => Promise<T>): Promise<T> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), work);
  if (!turn) throw new Error(SERVICE_BUSY);
  return turn.value;
}

/** Create the pipeline `name` of `item` with `put`, unless it is there and the item's. Throws when it is something else's. */
export async function createItemAdfPipeline(item: OwnerItem, name: string, put: (name: string) => Promise<unknown>): Promise<void> {
  const exists = () => adfObjectExists('pipeline', name);
  await inFactoryTurn(async (held) => {
    if (!(await exists())) {
      await createRecorded(item, adfRef('pipeline', name), exists, held, () => put(name));
    } else if (!(await itemOwnsAdfObject(item, 'pipeline', name))) throw new NameInUseError(adfLabel('pipeline'), name);
  });
}

/** `create` under `name`, or under the item's own suffixed name when `name` is something else's. Answers with the name. */
export async function underOwnName(item: OwnerItem, name: string, create: (name: string) => Promise<unknown>): Promise<string> {
  try {
    await create(name);
    return name;
  } catch (e) {
    if (!(e instanceof NameInUseError)) throw e;
    const own = suffixedArtifactName(name, item.id);
    await create(own);
    return own;
  }
}

/**
 * Write a definition with `put`, or say why not. `item` is the item the caller
 * works in and can edit: a new object then belongs to it.
 */
export async function writeAdfObject<T>(
  session: SessionPayload | null, item: OwnerItem | null, kind: PartKind, name: string, properties: unknown, put: () => Promise<T>, o: WriteOptions = {},
): Promise<Saved<T>> {
  dropInstallerMark(properties);
  const refused = o.parts === false ? null : await refusedIn(session, kind, name, properties, false);
  if (refused) return { refused };
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held): Promise<Saved<T>> => {
    const running = await refusedWhileRunning(session, kind, name, properties);
    return running ? { refused: running } : putOwned(session, item, kind, name, held, put, o);
  });
  return turn?.value ?? { refused: SERVICE_BUSY, busy: true };
}

const busy = () => NextResponse.json({ ok: false, code: 'busy', error: SERVICE_BUSY }, { status: 409 });

/** `writeAdfObject` for a route. */
export async function saveAdfObject<T>(
  session: SessionPayload, item: OwnerItem | null, kind: PartKind, name: string, properties: unknown, put: () => Promise<T>, o: WriteOptions = {},
): Promise<{ saved: T } | { denied: NextResponse }> {
  return answer(session, await writeAdfObject(session, item, kind, name, properties, put, o));
}

const answer = <T>(session: SessionPayload, r: Saved<T>): { saved: T } | { denied: NextResponse } =>
  ('saved' in r ? r : { denied: r.busy ? busy() : refusal(session, r.refused)! });

/** Write an integration runtime, which has no parts to check. */
export async function saveAdfRuntime<T>(
  session: SessionPayload, item: OwnerItem | null, name: string, put: () => Promise<T>,
): Promise<{ saved: T } | { denied: NextResponse }> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), (held) => putOwned(session, item, 'runtime', name, held, put));
  return turn ? answer(session, turn.value) : { denied: busy() };
}

/** Stop, start or delete an object with `change`, or a refusal. A deleted object loses its record. */
export async function changeAdfObject(
  session: SessionPayload, kind: AdfKind, name: string, change: () => Promise<unknown>, o: { deletes?: true } = {},
): Promise<NextResponse | null> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held) => {
    const denied = refusal(session, await refusedAdfChange(session, kind, name));
    if (denied) return denied;
    await held();
    await change();
    if (o.deletes) await forgetObject(adfRef(kind, name));
    return null;
  });
  return turn ? turn.value : busy();
}

/** `changeAdfObject` for a delete. */
export const deleteAdfObject = (session: SessionPayload, kind: AdfKind, name: string, remove: () => Promise<unknown>): Promise<NextResponse | null> =>
  changeAdfObject(session, kind, name, remove, { deletes: true });

/** `writeAdfObject` that throws, for content that Loom writes for an item. */
export async function writeAdfObjectOrThrow(
  session: SessionPayload | null, item: OwnerItem | null, kind: PartKind, name: string, properties: unknown, put: () => Promise<unknown>, o: WriteOptions = {},
): Promise<void> {
  const r = await writeAdfObject(session, item, kind, name, properties, put, o);
  if ('refused' in r) throw new Error(`${r.refused} The ${LABELS[kind] ?? kind} was not written.`);
}

/** Start a trigger, or a refusal. */
export async function startAdfTrigger(session: SessionPayload, name: string, start: () => Promise<void>): Promise<NextResponse | null> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held) => {
    const denied = refusal(session, await refusedAdfChange(session, 'trigger', name)) ?? await denyAdfRun(session, 'trigger', name);
    if (denied) return denied;
    await held();
    await start();
    return null;
  });
  return turn ? turn.value : busy();
}

/** Run a stored pipeline with `run`, or a refusal. `check` replaces the check of what is stored under this name. */
export async function runAdfPipeline<T>(
  session: SessionPayload, name: string, run: () => Promise<T>, check = () => denyAdfRun(session, 'pipeline', name),
): Promise<{ run: T } | { denied: NextResponse }> {
  // This role may use every part, whatever someone else saves meanwhile.
  if (await mayRunPoolSql(session)) return { run: await run() };
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held) => {
    const denied = await check();
    if (denied) return { denied };
    await held();
    return { run: await run() };
  });
  return turn?.value ?? { denied: busy() };
}

/** Nothing ran, because other changes in the factory did not end in time. */
export class FactoryBusyError extends Error {}

/** `runAdfPipeline` that throws the reason, for a run without a route. */
export async function runAdfPipelineOrThrow<T>(session: SessionPayload, name: string, run: () => Promise<T>): Promise<T> {
  const r = await runAdfPipeline(session, name, run);
  if ('run' in r) return r.run;
  const { reason, error } = (await r.denied.json()) as { reason?: string; error?: string };
  if (r.denied.status === 409) throw new FactoryBusyError(error);
  throw new Error(reason ?? error ?? `You may not run pipeline "${name}".`);
}

/** A refusal, or null when `session` may run or start what is stored under this name. */
export async function denyAdfRun(session: SessionPayload, kind: PartKind, name: string): Promise<NextResponse | null> {
  if (await mayRunPoolSql(session)) return null;
  const stored = await factory.get(kind, name);
  // The service answers for an object that does not exist.
  return stored && refusal(session, await refusedIn(session, kind, name, stored.properties, true));
}

/** Why `session` may not have Loom copy between these stored datasets, or null. */
export async function refusedCopy(session: SessionPayload, from: string | null, to: string): Promise<string | null> {
  const side = (name: string | null) => (name ? [{ referenceName: name, type: 'DatasetReference' }] : []);
  return refusedIn(session, 'pipeline', '', { activities: [{ name: 'Copy', type: 'Copy', inputs: side(from), outputs: side(to) }] }, true);
}

/** Why `session` may not run this Power Query script in the factory, or null. For null: why the script needs the Scale role. */
export const refusedPowerQuery = (session: SessionPayload | null, script: string): Promise<string | null> => (
  reasonOf(session, async () => checkPowerQuery(script)));

const list = (v: unknown): unknown[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new UnclearDefinition('This change data capture has a part that is not a list, so Loom cannot check it.');
  return v;
};
const CDC = new Set(['description', 'folder', 'policy', 'sourceconnectionsinfo', 'targetconnectionsinfo', 'allowvnetoverride', 'status']);
const CDC_SIDE = new Set(['sourceentities', 'targetentities', 'connection', 'datamappermappings', 'relationships']);
const CDC_CONNECTION = new Set(['linkedservice', 'linkedservicetype', 'type', 'isinlinedataset', 'commondslconnectorproperties']);
/** What an entity in the lake may set. The first two are its place, which is checked. */
const CDC_FILES = new Set(['filesystem', 'folderpath', 'format', 'allowschemadrift', 'inferdriftedcolumntypes', 'columnnamesasheader', 'columndelimiter', 'quotechar', 'escapechar']);

function only(value: unknown, allowed: ReadonlySet<string>): void {
  for (const key of isObj(value) ? Object.keys(value) : ['(no settings)']) {
    if (!allowed.has(key.toLowerCase())) throw new UnclearDefinition(`This change data capture sets "${key}", which needs the Scale role.`);
  }
}

const storedService = (name: string): Promise<unknown> => nullOn404(() => getLinkedService(name)).then((s) => s?.properties);

/** Every linked service of a change data capture must be one that a pipeline may use, and every lake folder in a lakehouse of the caller. */
async function checkCapture(session: SessionPayload | null, spec: unknown, serviceOf = storedService): Promise<void> {
  only(spec, CDC);
  for (const [side, entities, write] of [['sourceconnectionsinfo', 'sourceentities', false], ['targetconnectionsinfo', 'targetentities', true]] as const) {
    for (const part of list(read(spec, side))) {
      only(part, CDC_SIDE);
      const connection = read(part, 'connection');
      only(connection, CDC_CONNECTION);
      const name = text(read(read(connection, 'linkedservice'), 'referencename'));
      const service = name && !name.startsWith('@') ? await serviceOf(name) : undefined;
      if (!service) throw new UnclearDefinition(`This change data capture uses the linked service "${name}", which Loom cannot find.`);
      checkParts('linkedservice', service, true);
      const common = list(read(connection, 'commondslconnectorproperties'));
      for (const entity of list(read(part, entities))) {
        if (!isLakeService(service)) continue;
        const settings = new Map<string, unknown>();
        for (const p of [...common, ...list(read(entity, 'dslconnectorproperties'))]) {
          const key = text(read(p, 'name')).toLowerCase();
          only({ [key]: true }, CDC_FILES);
          if (settings.has(key)) throw new UnclearDefinition(`This change data capture sets "${key}" twice, so Loom cannot check it.`);
          settings.set(key, read(p, 'value'));
        }
        const [container, folder] = [settings.get('filesystem'), settings.get('folderpath')];
        if (typeof container !== 'string' || typeof folder !== 'string' || !container || !folder) {
          throw new UnclearDefinition('This change data capture has no folder that Loom can check.');
        }
        await admitWorkFolder(session, `${container}/${folder}`, service as unknown as Obj, write);
      }
    }
  }
}

/** Why a running change data capture may not go on with this new linked service, or null. */
async function refusedByCaptures(session: SessionPayload | null, name: string, properties: unknown): Promise<string | null> {
  const same = (n: string) => n.trim().toLowerCase() === name.trim().toLowerCase();
  let captures: { name: string; properties?: unknown }[];
  try {
    captures = await listFactoryObjects('adfcdcs', 'Listing change data captures', true);
  } catch (e) {
    // A cloud without this feature has none.
    if ([400, 404].includes((e as { status?: number })?.status ?? 0)) return null;
    return 'Loom could not read the running change data captures, so it cannot tell which use this linked service. Stop them first, or try again.';
  }
  for (const c of captures) {
    if (text(read(c.properties, 'status')).toLowerCase() === 'stopped') continue;
    if (!namesIn(c.properties).some((r) => r.kind === 'linkedservice' && (r.name === null || same(r.name)))) continue;
    const refused = await reasonOf(session, () => checkCapture(session, c.properties, async (n) => (same(n) ? properties : storedService(n))));
    if (refused) return `The change data capture "${c.name}" is running and uses this linked service. ${refused} Stop it first.`;
  }
  return null;
}

/** Save a change data capture with `put`, or a refusal. */
export async function saveAdfCapture<T>(
  session: SessionPayload, item: OwnerItem | null, name: string, spec: unknown, put: () => Promise<T>,
): Promise<{ saved: T } | { denied: NextResponse }> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held): Promise<Saved<T>> => {
    const refused = await reasonOf(session, () => checkCapture(session, spec));
    return refused ? { refused } : putOwned(session, item, 'cdc', name, held, put);
  });
  return turn ? answer(session, turn.value) : { denied: busy() };
}

/** Start a stored change data capture, or a refusal. */
export async function startAdfCapture(session: SessionPayload, name: string, start: () => Promise<void>): Promise<NextResponse | null> {
  const turn = await inTurn(factoryKey(currentFactoryOverride()), async (held) => {
    const denied = refusal(session, await refusedAdfChange(session, 'cdc', name)
      ?? await reasonOf(session, async () => checkCapture(session, (await getAdfCdc(name)).properties)));
    if (denied) return denied;
    await held();
    await start();
    return null;
  });
  return turn ? turn.value : busy();
}
