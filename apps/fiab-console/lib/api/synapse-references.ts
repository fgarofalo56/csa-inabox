/**
 * What the definition of a Synapse or Data Factory object refers to, and which
 * lake folder a dataset of a pipeline stands for. Which parts a definition may
 * have is in `lib/api/pipeline-parts`; the access rules are in
 * `lib/api/synapse-access` and `lib/api/adf-definition-access`.
 *
 * The service does not tell the case of a key or a type apart, so neither does
 * this. A definition that can be read in two ways throws `UnclearDefinition`.
 */
import type { SessionPayload } from '@/lib/auth/session';
import { isObj, read, settingsOf, text, UnclearDefinition, type Obj } from '@/lib/api/definition-values';
import { storageHasOwnKey } from '@/lib/api/linked-service-login';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import { dfsSuffix } from '@/lib/azure/cloud-endpoints';
import { endpointHost, EndpointRefusedError, storageAccountOf } from '@/lib/azure/endpoint-host-policy';

/** The kinds that a reference can name and that belong to an item. */
export type ReferenceKind = 'pipeline' | 'dataset' | 'dataflow' | 'linkedservice' | 'sparkjob' | 'notebook' | 'trigger';

const REFERENCE_KINDS: ReadonlyMap<string, ReferenceKind> = new Map([
  ['pipelinereference', 'pipeline'], ['datasetreference', 'dataset'], ['dataflowreference', 'dataflow'],
  ['linkedservicereference', 'linkedservice'], ['sparkjobdefinitionreference', 'sparkjob'],
  ['notebookreference', 'notebook'], ['triggerreference', 'trigger'],
]);
/** Compute that every pipeline may use by its name. */
const SHARED_COMPUTE: ReadonlySet<string> = new Set(['bigdatapoolreference', 'integrationruntimereference']);

export interface Reference {
  kind: ReferenceKind;
  name: string;
  /** For a dataset: whether files in it are written, moved or deleted, its parameters, and the settings that replace its path. */
  write: boolean;
  parameters: unknown;
  store: unknown;
}

/** False only when the setting is absent or literally false. The service evaluates an expression later. */
const isOn = (value: unknown): boolean => value !== undefined && value !== null && value !== false;

/** The objects named anywhere in a definition. */
export function referencesIn(spec: unknown, at: { write: boolean; store?: unknown } = { write: false }, found: Reference[] = []): Reference[] {
  if (Array.isArray(spec)) for (const v of spec) referencesIn(v, at, found);
  if (!isObj(spec)) return found;
  const type = text(read(spec, 'type')).toLowerCase();
  const kind = REFERENCE_KINDS.get(type);
  const names = Object.keys(spec).some((k) => k.toLowerCase() === 'referencename');
  if ((names || kind) && !SHARED_COMPUTE.has(type)) {
    if (!kind) throw new UnclearDefinition(`This has a reference of the type "${type || '(none)'}", which Loom does not know.`);
    const name = read(spec, 'referencename');
    if (typeof name !== 'string' || name.trim().startsWith('@')) {
      throw new UnclearDefinition(`This names a Synapse ${kind} with an expression, so Loom cannot check which one it uses.`);
    }
    found.push({ kind, name: name.trim(), write: at.write, parameters: read(spec, 'parameters'), store: at.store });
  }
  const own = read(spec, 'typeproperties');
  const store = own === undefined ? at.store : read(read(own, 'source'), 'storesettings') ?? read(own, 'storesettings');
  // A source that deletes the files it copied changes its folder.
  const write = at.write || type === 'delete' || (own !== undefined && isOn(read(store, 'deletefilesaftercompletion')));
  for (const [k, v] of Object.entries(spec)) {
    const target = ['outputs', 'sinks'].includes(k.toLowerCase());
    referencesIn(v, target ? { write: true } : { write, store }, found);
  }
  return found;
}

/** Like `referencesIn` for one that only looks for names: `name` is null for an expression, and other kinds of reference are left out. */
export function namesIn(spec: unknown, found: { kind: ReferenceKind; name: string | null }[] = []): { kind: ReferenceKind; name: string | null }[] {
  if (Array.isArray(spec)) for (const v of spec) namesIn(v, found);
  if (!isObj(spec)) return found;
  const kind = REFERENCE_KINDS.get(text(read(spec, 'type')).toLowerCase());
  const name = read(spec, 'referencename');
  if (kind) found.push({ kind, name: typeof name === 'string' && !name.trim().startsWith('@') ? name : null });
  else if (name !== undefined && !text(read(spec, 'type'))) throw new UnclearDefinition('a definition has a reference without a type');
  for (const v of Object.values(spec)) namesIn(v, found);
  return found;
}

/** The settings that name a folder. Without a path the service makes a container of its own in the account. */
const FOLDER_SETTINGS: ReadonlySet<string> = new Set(['stagingsettings', 'redirectincompatiblerowsettings', 'logstoragesettings', 'loglocationsettings', 'staging']);

/** Folders that a definition writes to directly: staging and logs of a copy, as a linked service and `container/folder`. */
export function foldersIn(spec: unknown, found: { linkedService: string; path: unknown }[] = [], setting = ''): { linkedService: string; path: unknown }[] {
  if (Array.isArray(spec)) for (const v of spec) foldersIn(v, found);
  if (!isObj(spec)) return found;
  // The staging of a data flow activity names the two in its own way.
  const staging = read(spec, 'linkedservice');
  const name = read(staging ?? read(spec, 'linkedservicename'), 'referencename');
  const path = staging ? read(spec, 'folderpath') : read(spec, 'path');
  const given = path !== undefined && path !== null && path !== '';
  if (typeof name === 'string' && (given || FOLDER_SETTINGS.has(setting))) found.push({ linkedService: name.trim(), path });
  for (const [k, v] of Object.entries(spec)) foldersIn(v, found, k.toLowerCase());
  return found;
}

/** The text of a path part. A parameter of the dataset is replaced; any other expression is unclear. */
function literal(value: unknown, parameters: unknown, defaults: unknown): string {
  const raw = isObj(value) && text(read(value, 'type')).toLowerCase() === 'expression' ? read(value, 'value') : value;
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new UnclearDefinition('The path of this dataset is not text, so Loom cannot check it.');
  const parameter = /^@\{?\s*dataset\(\)\.(\w+)\s*\}?$/i.exec(raw.trim())?.[1]?.toLowerCase();
  if (parameter) {
    const given = read(parameters, parameter) ?? read(read(defaults, parameter), 'defaultvalue');
    if (typeof given === 'string' && !given.includes('@')) return given;
  } else if (!raw.includes('@')) return raw;
  throw new UnclearDefinition('The folder of this pipeline is an expression, so Loom cannot check it. Name a folder of a lakehouse you can open.');
}

const LAKE_TYPES: ReadonlySet<string> = new Set(['azureblobfs', 'azureblobstorage']);
export const isLakeService = (linkedService: unknown): boolean => LAKE_TYPES.has(text(read(linkedService, 'type')).toLowerCase());

/**
 * The account a linked service reaches with the identity of the workspace, or
 * null when it is not storage or signs in with a key of its own.
 */
function lakeAccount(linkedService: Obj | undefined): string | null {
  if (!isLakeService(linkedService) || storageHasOwnKey(linkedService)) return null;
  const p = read(linkedService, 'typeproperties');
  const account = storageAccountOf(endpointHost(read(p, 'url') ?? read(p, 'serviceendpoint')));
  if (!account) throw new UnclearDefinition('Loom cannot tell which storage account this linked service opens.');
  return account;
}

/** Throws when `session` may not read, or for a write not edit, a folder of a lakehouse. */
async function admitFolder(session: SessionPayload | null, account: string, path: string, write: boolean): Promise<void> {
  // A pattern stays inside the folder in front of it.
  const parts = path.split(/[\\/]/);
  const pattern = parts.findIndex((s) => /[*?{}[\]^]/.test(s));
  const [container, ...folder] = pattern < 0 ? parts : parts.slice(0, pattern);
  if (!container) throw new EndpointRefusedError('This names no container of the lake. Name a folder of a lakehouse.');
  await admitStorageRead(`abfss://${container}@${account}.${dfsSuffix()}/${folder.join('/')}`, session, { write });
}

/** Check the folder of a dataset that a pipeline reads or writes with the identity of the workspace. */
export async function admitDatasetFolder(session: SessionPayload | null, ref: Reference, dataset: Obj | undefined, linkedService: Obj | undefined): Promise<void> {
  const account = lakeAccount(linkedService);
  if (!account) return;
  const p = read(dataset, 'typeproperties');
  const at = read(p, 'location') ?? p;
  const both = (o: unknown, ...keys: string[]) => keys.every((k) => settingsOf(o).includes(k));
  if (both(at, 'filesystem', 'container') || both(p, 'location', 'folderpath') || both(p, 'location', 'filename')
    || both(ref.store, 'prefix', 'wildcardfolderpath') || both(ref.store, 'prefix', 'wildcardfilename')) {
    throw new UnclearDefinition('This gives its folder in two ways, so Loom cannot check which one it uses.');
  }
  const value = (v: unknown) => literal(v, ref.parameters, read(dataset, 'parameters'));
  if (read(ref.store, 'filelistpath')) throw new UnclearDefinition('This reads the files that another file lists, so Loom cannot check them. Name a folder instead.');
  const [folder, file] = [read(ref.store, 'wildcardfolderpath') ?? read(at, 'folderpath'), read(ref.store, 'wildcardfilename') ?? read(at, 'filename')];
  const prefix = value(read(ref.store, 'prefix'));
  const container = value(read(at, 'filesystem') ?? read(at, 'container'));
  const path = prefix ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : [value(folder), value(file)].filter(Boolean).join('/');
  await admitFolder(session, account, [container, path].filter(Boolean).join('/'), ref.write);
  const partitions = value(read(ref.store, 'partitionrootpath'));
  if (partitions) await admitFolder(session, account, [container, partitions].filter(Boolean).join('/'), ref.write);
}

/** Check a folder, `container/path`, that an object names directly. */
export async function admitWorkFolder(session: SessionPayload | null, path: unknown, linkedService: Obj | undefined, write = true): Promise<void> {
  const account = lakeAccount(linkedService);
  if (account) await admitFolder(session, account, literal(path, undefined, undefined), write);
}

/** The files of a storage event trigger must be in a folder that `session` can open: `/container/blobs/folder/`. */
export async function admitEventFolder(session: SessionPayload | null, scope: unknown, begins: unknown): Promise<void> {
  const account = /\/storageAccounts\/([a-z0-9]{3,24})$/i.exec(text(scope))?.[1]?.toLowerCase();
  const [, container, folder] = /^\/?([^/]+)\/blobs\/(.*)$/i.exec(text(begins)) ?? [];
  if (!account || !container || !folder?.includes('/')) {
    throw new UnclearDefinition('A storage event trigger needs a "Blob path begins with" of the form /container/blobs/folder/, in a lakehouse you can open.');
  }
  await admitFolder(session, account, literal(`${container}/${folder.slice(0, folder.lastIndexOf('/'))}`, undefined, undefined), false);
}
