/**
 * Which Loom item created an object on a service the deployment shares: event
 * hubs, queues, topics, published APIs, Stream Analytics jobs, streaming SQL
 * objects, alerts, model serving endpoints and the objects of the Synapse, Databricks and Fabric workspaces.
 *
 * The record is server-owned item state: one `<kind>:<name>` entry for each
 * object the item created. An item uses the objects it created. A hub or
 * pipeline from before this record existed also counts for the item whose
 * provisioning receipt names it, unless another item records creating it.
 */
import { itemsContainer } from './cosmos-client';
import { eventstreamRecordedNamespace, sharedWorkspaceHubOrdinal, suffixedArtifactName } from './backing-name';
import { ensureEventHubReport, eventhubsConfigGate, readEventHubsConfig, type CreateEventHubSpec, type EventHubsConfig } from './eventhubs-client';
import { isNameBoundToItem } from '@/lib/notebook/synapse-notebook-binding';
import { CREATED_OBJECTS_KEY } from './item-state-update';
import { saveItemState } from './kusto-client';
import type { StillHeld } from './object-claims';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** Queues and topics share one set of names, so they are one kind. */
export type ObjectKind =
  | 'hub' | 'bus' | 'api'
  | 'adf-pipeline' | 'adf-dataset' | 'adf-dataflow' | 'adf-linkedservice' | 'adf-trigger' | 'adf-cdc' | 'adf-runtime'
  | 'synapse-pipeline' | 'synapse-dataset' | 'synapse-dataflow' | 'synapse-linkedservice' | 'synapse-trigger'
  | 'synapse-notebook' | 'synapse-runtime' | 'synapse-sqlscript' | 'synapse-kqlscript' | 'synapse-sparkjob'
  | 'asa' | 'stream-source' | 'alert' | 'action-group' | 'dbx-alert' | 'aml-endpoint' | 'dbx-endpoint'
  | 'aml-job' | 'aml-model' | 'aml-data' | 'aml-env' | 'foundry-agent' | 'prompt-flow' | 'stream'
  | 'pool-table' | 'mlv-table' | 'pp-agent' | 'pp-table' | 'fabric-object'
  | 'dbx-job' | 'dbx-pipeline' | 'dbx-path' | 'dbx-experiment' | 'dbx-model' | 'dbx-schema' | 'dbx-table' | 'dbx-volume';

/** Names that differ only in case are different objects for these kinds. */
const CASE_SENSITIVE: ReadonlySet<ObjectKind> = new Set([
  'dbx-path', 'dbx-experiment', 'dbx-model', 'aml-job', 'aml-model', 'aml-data', 'aml-env', 'foundry-agent', 'prompt-flow', 'stream', 'stream-source',
]);
const nameKey = (kind: ObjectKind, name: string) => (CASE_SENSITIVE.has(kind) ? name.trim() : name.trim().toLowerCase());

/** Server-owned item state holding the record. */
export { CREATED_OBJECTS_KEY };

export type OwnerItem = Pick<WorkspaceItem, 'id' | 'workspaceId'> & { state?: Record<string, any> | null };

/** The deployment's main Event Hubs namespace, '' when none is configured. */
const mainNamespace = () => (eventhubsConfigGate() ? '' : readEventHubsConfig().namespace.toLowerCase());

/** A hub on a spill namespace is recorded with its namespace; every other object by name alone. */
export function objectRef(kind: ObjectKind, name: string, namespace?: string): string {
  const n = nameKey(kind, name);
  const spill = kind === 'hub' && namespace && namespace.toLowerCase() !== mainNamespace();
  return spill ? `${kind}:${namespace.toLowerCase()}/${n}` : `${kind}:${n}`;
}

/** The objects the item records creating. */
export function createdBy(item: OwnerItem): string[] {
  const raw = item.state?.[CREATED_OBJECTS_KEY];
  return Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : [];
}

/** True when the item itself records creating `ref`. */
export const itemRecords = (item: OwnerItem, ref: string): boolean => createdBy(item).includes(ref);

/** The items that record creating `ref`. */
export async function itemsRecording(ref: string): Promise<WorkspaceItem[]> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: `SELECT * FROM c WHERE ARRAY_CONTAINS(c.state.${CREATED_OBJECTS_KEY}, @e)`,
      parameters: [{ name: '@e', value: ref }],
    })
    .fetchAll();
  return resources;
}

/** The items that record creating one of `refs`, each with its record as its only state. */
export async function itemsRecordingAny(refs: readonly string[]): Promise<WorkspaceItem[]> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: `SELECT c.id, c.workspaceId, c.itemType, {"${CREATED_OBJECTS_KEY}": c.state.${CREATED_OBJECTS_KEY}} AS state FROM c `
        + `WHERE EXISTS(SELECT VALUE r FROM r IN c.state.${CREATED_OBJECTS_KEY} WHERE ARRAY_CONTAINS(@refs, r))`,
      parameters: [{ name: '@refs', value: [...refs] }],
    })
    .fetchAll();
  return resources;
}

/** The items that record creating something whose reference starts with `prefix`. */
export async function itemsRecordingUnder(prefix: string): Promise<WorkspaceItem[]> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: `SELECT c.id, c.workspaceId, c.itemType, {"${CREATED_OBJECTS_KEY}": c.state.${CREATED_OBJECTS_KEY}} AS state FROM c `
        + `WHERE EXISTS(SELECT VALUE r FROM r IN c.state.${CREATED_OBJECTS_KEY} WHERE STARTSWITH(r, @prefix))`,
      parameters: [{ name: '@prefix', value: prefix }],
    })
    .fetchAll();
  return resources;
}

/** The stored item, for a caller that holds only its ids. */
export async function loadOwner(id: string, workspaceId: string): Promise<OwnerItem> {
  const { resource } = await (await itemsContainer()).item(id, workspaceId).read<WorkspaceItem>();
  return resource ?? { id, workspaceId };
}

/** Drop `ref` from every item that records it, or from `only` this one. */
export async function forgetObject(ref: string, only?: Pick<OwnerItem, 'id'>): Promise<void> {
  for (const item of await itemsRecording(ref)) {
    if (only && item.id !== only.id) continue;
    await saveItemState(item as any, { [CREATED_OBJECTS_KEY]: createdBy(item).filter((e) => e !== ref) });
  }
}

/** The state change that adds `ref` to the item's record. */
export const withRecord = (item: OwnerItem, ref: string): Record<string, string[]> => ({
  [CREATED_OBJECTS_KEY]: [...new Set([...createdBy(item), ref])],
});

/** Record that `item` created the object. Older records of the name are dropped first. */
export async function recordCreatedObject(item: OwnerItem, ref: string): Promise<void> {
  await forgetObject(ref);
  const items = await itemsContainer();
  const { resource } = await items.item(item.id, item.workspaceId).read<WorkspaceItem>();
  const next = withRecord((resource ?? item) as OwnerItem, ref);
  await saveItemState(item as any, next);
  // In place: the caller may still save the state object it holds.
  Object.assign((item.state ??= {}), next);
}

/**
 * Create the object with `put` and record it for `item`. The record comes first,
 * so a new object is never without its owner. `held` renews the turn before both
 * writes, so a request that lost its turn takes no record of another item. When
 * `put` fails, the item's record goes only when `exists` says that there is no object.
 */
export async function createRecorded<T>(
  item: OwnerItem, ref: string, exists: () => Promise<boolean>, held: StillHeld, put: () => Promise<T>,
): Promise<T> {
  await held();
  await recordCreatedObject(item, ref);
  try {
    await held();
    return await put();
  } catch (e) {
    try {
      if (!(await exists())) await forgetObject(ref, item);
    } catch { /* Unknown: the record stays, and the item can create the object again. */ }
    throw e;
  }
}

/** Hub names Loom derives from the whole item id, so they can only be this item's. */
function isDerivedHubName(itemId: string, hub: string): boolean {
  const id = itemId.toLowerCase();
  if (id.length < 32) return false;
  return hub === `custom-${id}` || hub.startsWith(`loom-cdc-${id}-`) || hub.startsWith(`loom-mirrorcdf-${id}`.slice(0, 50));
}

/** True when the item may stream through `hub`: its own hub, or the hub its workspace shares. `namespace` defaults to the main one. */
export async function itemMayUseHub(item: OwnerItem, hub: string, namespace?: string): Promise<boolean> {
  const name = hub.trim().toLowerCase();
  if (!name) return false;
  if (sharedWorkspaceHubOrdinal(name.replace(/-out$/, ''), item.workspaceId) !== null) return true;
  const owners = await itemsRecording(objectRef('hub', name, namespace));
  if (owners.length) return owners.some((o) => o.id === item.id);
  if (isDerivedHubName(item.id, name)) return true;
  const ids = item.state?.provisioning?.secondaryIds;
  if (typeof ids?.eventHub !== 'string' || ids.eventHub.trim().toLowerCase() !== name) return false;
  const recorded = /\/namespaces\/([^/]+)\//i.exec(String(ids.ehId ?? ''))?.[1]
    ?? eventstreamRecordedNamespace({ provisioning: item.state?.provisioning })
    ?? mainNamespace();
  return recorded.toLowerCase() === (namespace?.toLowerCase() ?? mainNamespace());
}

/** The name is in use by an object this item did not create. */
export class NameInUseError extends Error {
  readonly status = 409;
  readonly code = 'name_in_use';
  constructor(what: string, name: string) {
    super(
      `${/^[aeiou]/i.test(what) ? 'An' : 'A'} ${what} named "${name}" already exists and Loom has no record that this item created it, so it was not used. `
      + 'Choose another name, or ask a tenant admin.',
    );
    this.name = 'NameInUseError';
  }
}

/** Another request is creating or recording the object at this moment. */
export class ObjectBusyError extends NameInUseError {
  constructor(what: string, name: string) {
    super(what, name);
    this.message = `Another request is creating or changing the owner of the ${what} "${name}" right now, so nothing was done. Try again shortly; it can take up to 10 minutes.`;
    this.name = 'ObjectBusyError';
  }
}

/**
 * Get or create the item's own hub. A new hub is recorded on the item; an
 * existing one keeps its settings, and is refused when it is not the item's.
 * `existing` is for a hub nothing links to the item: `keep` uses it as it is
 * when no item records creating it, and `adopt` (a tenant admin asked) also
 * records it for the item, unless another item records creating it.
 */
export async function ensureItemHub(
  item: OwnerItem, cfg: EventHubsConfig, spec: CreateEventHubSpec, existing: 'refuse' | 'keep' | 'adopt' = 'refuse',
): Promise<{ created: boolean }> {
  const ref = objectRef('hub', spec.name, cfg.namespace);
  const { created } = await ensureEventHubReport(cfg, spec);
  if (created) await recordCreatedObject(item, ref);
  else if (!(await itemMayUseHub(item, spec.name, cfg.namespace))) {
    const recorded = (await itemsRecording(ref)).length > 0;
    if (existing === 'refuse' || (existing === 'keep' && recorded)) throw new NameInUseError('event hub', spec.name);
    if (existing === 'adopt' && !recorded) await recordCreatedObject(item, ref);
  }
  return { created };
}

/** Objects that provisioning also names in its receipt: message label, receipt key and receipt backend. */
const RECEIPT_ARTIFACTS = {
  'synapse-pipeline': ['Synapse pipeline', 'pipelineName', 'synapse'],
  'synapse-notebook': ['Synapse notebook', 'synapseNotebook', 'synapse'],
  asa: ['Stream Analytics job', 'jobName', 'stream-analytics'],
} as const;
type ReceiptArtifact = keyof typeof RECEIPT_ARTIFACTS;
/** An API is only in the record, never in a receipt. */
type NamedArtifact = ReceiptArtifact | 'api';
const MAX_NAME: Partial<Record<NamedArtifact, number>> = { asa: 63, api: 80 };

/** True when the object is the item's own. */
export async function itemOwnsArtifact(item: OwnerItem, kind: NamedArtifact, name: string): Promise<boolean> {
  const owners = await itemsRecording(objectRef(kind, name));
  if (owners.length) return owners.some((o) => o.id === item.id);
  return kind !== 'api' && receiptNamesArtifact(item, kind, name);
}

/**
 * The name an item's object is authored under, and whether it is new: `name`
 * when it is free or already the item's, else the item's own suffixed name.
 */
export async function ownArtifactName(
  item: OwnerItem, kind: NamedArtifact, name: string, exists: (name: string) => Promise<boolean>,
): Promise<{ name: string; isNew: boolean }> {
  for (const candidate of [name, suffixedArtifactName(name, item.id, MAX_NAME[kind])]) {
    if (!(await exists(candidate))) return { name: candidate, isNew: true };
    if (await itemOwnsArtifact(item, kind, candidate)) return { name: candidate, isNew: false };
  }
  throw new NameInUseError(kind === 'api' ? 'API' : RECEIPT_ARTIFACTS[kind][0], name);
}

/** The items a published Synapse notebook belongs to: its record or receipt, or the item whose id its name ends with. */
export async function notebookOwners(notebook: string): Promise<WorkspaceItem[]> {
  const recorded = await itemsRecording(objectRef('synapse-notebook', notebook));
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: "SELECT * FROM c WHERE LOWER(c.state.provisioning.secondaryIds.synapseNotebook) = @nb "
        + "OR (c.itemType = 'synapse-notebook' AND ENDSWITH(@nb, CONCAT('_', REPLACE(LOWER(c.id), '-', ''))))",
      parameters: [{ name: '@nb', value: notebook.trim().toLowerCase() }],
    })
    .fetchAll();
  const named = resources.filter((i) => (i.itemType === 'synapse-notebook' && isNameBoundToItem(notebook, i.id))
    || (!recorded.length && receiptNamesArtifact(i, 'synapse-notebook', notebook)));
  return [...recorded, ...named];
}

function receiptNamesArtifact(item: OwnerItem, kind: ReceiptArtifact, name: string): boolean {
  const ids = item.state?.provisioning?.secondaryIds;
  const [, key, backend] = RECEIPT_ARTIFACTS[kind];
  // This receipt also names a job that existed before the item: `exists`.
  if (kind === 'asa' && item.state?.provisioning?.status !== 'created') return false;
  return ids?.backend === backend && typeof ids[key] === 'string' && nameKey(kind, ids[key]) === nameKey(kind, name);
}

/** Items whose provisioning receipt names the Synapse pipeline. */
export async function itemsWithPipelineReceipt(pipeline: string): Promise<WorkspaceItem[]> {
  const items = await itemsContainer();
  const { resources } = await items.items
    .query<WorkspaceItem>({
      query: "SELECT * FROM c WHERE c.state.provisioning.secondaryIds.backend = 'synapse' AND LOWER(c.state.provisioning.secondaryIds.pipelineName) = @p",
      parameters: [{ name: '@p', value: pipeline.trim().toLowerCase() }],
    })
    .fetchAll();
  return resources.filter((i) => receiptNamesArtifact(i, 'synapse-pipeline', pipeline));
}
