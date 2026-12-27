/**
 * Which item an object in the shared Data Factory belongs to.
 *
 * An object belongs to the item that Loom recorded as its creator. Without a
 * record it belongs to the item whose whole id is in its name, and a pipeline
 * also to the item whose provisioning receipt names it, or to the data pipeline
 * item that publishes under a name ending with its own id. Write access to that
 * item is needed to overwrite, start, stop or delete the object. Every other
 * object needs the Scale role. The names that start with `loom-` or `loom_` are
 * for the objects that Loom writes itself.
 *
 * Call these inside `withFactoryOverride`: objects of another factory have
 * records of their own.
 */
import type { SessionPayload } from '@/lib/auth/session';
import type { PartKind } from '@/lib/api/pipeline-parts';
import { canUseAnItem } from '@/lib/api/recorded-object-access';
import { mayRunPoolSql } from '@/lib/api/shared-pool-access';
import { currentFactoryOverride, factoryKey, isDeploymentFactory } from '@/lib/azure/adf-factory-context';
import { itemAdfPipelineName, suffixedArtifactName } from '@/lib/azure/backing-name';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { createRecorded, forgetObject, itemsRecording, NameInUseError, objectRef, recordCreatedObject, type OwnerItem } from '@/lib/azure/created-objects';
import type { StillHeld } from '@/lib/azure/object-claims';
import type { WorkspaceItem } from '@/lib/types/workspace';

export type AdfKind = PartKind | 'cdc' | 'runtime';

const LABELS: Partial<Record<AdfKind, string>> = { dataflow: 'data flow', linkedservice: 'linked service', cdc: 'change data capture', runtime: 'integration runtime' };
export const adfLabel = (kind: AdfKind): string => `Data Factory ${LABELS[kind] ?? kind}`;

/** The record of an object in the factory that the request uses. */
export function adfRef(kind: AdfKind, name: string): string {
  const factory = currentFactoryOverride();
  return objectRef(`adf-${kind}`, isDeploymentFactory(factory) ? name : `${factoryKey(factory)}/${name}`);
}

const same = (a: unknown, b: string) => typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
/** The end of the name that `itemAdfPipelineName` gives. */
const nameEnd = (item: { id: string }) => itemAdfPipelineName('p', item.id).slice(1).toLowerCase();
/** True for a name that Loom derives from this item's id. */
const namedAfter = (item: { id: string }, name: string) => {
  const n = name.trim().toLowerCase();
  return n.includes(item.id.toLowerCase()) || n.endsWith(nameEnd(item));
};

const LOOM_NAME = /^\s*(?:loom[-_]|LS_Loom_|DS_Loom_)/i;
const WHOLE_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function query(text: string, name: string, value: string): Promise<WorkspaceItem[]> {
  const items = await itemsContainer();
  return (await items.items.query<WorkspaceItem>({ query: text, parameters: [{ name, value }] }).fetchAll()).resources;
}

async function owners(kind: AdfKind, name: string): Promise<WorkspaceItem[]> {
  const recorded = await itemsRecording(adfRef(kind, name));
  if (recorded.length) return recorded;
  const id = WHOLE_ID.exec(name)?.[0].toLowerCase();
  if (id) return query('SELECT * FROM c WHERE c.id = @id', '@id', id);
  if (kind !== 'pipeline') return [];
  const naming = await query(
    'SELECT * FROM c WHERE LOWER(c.state.adfPipelineName) = @adf OR LOWER(c.state.provisioning.secondaryIds.pipelineName) = @adf '
    + 'OR LOWER(c.state.provisioning.secondaryIds.pipeline) = @adf',
    '@adf', name.trim().toLowerCase(),
  );
  return naming.filter((i) => {
    const state = i.state as Record<string, any> | undefined;
    if (i.itemType === 'data-pipeline' && same(state?.adfPipelineName, name) && name.trim().toLowerCase().endsWith(nameEnd(i))) return true;
    const ids = state?.provisioning?.secondaryIds;
    // The receipt of a mirrored database names its copy pipeline.
    return ((ids?.backend === 'adf' && same(ids.pipelineName, name)) || (ids?.backend === 'adf-cdc' && same(ids.pipeline, name)))
      && factoryKey({ subscriptionId: ids.factorySubscriptionId, resourceGroup: ids.factoryResourceGroup, factoryName: ids.factoryName })
        === factoryKey(currentFactoryOverride());
  });
}

const mayUse = async (session: SessionPayload | null, own: readonly WorkspaceItem[]): Promise<boolean> =>
  !!session && ((await canUseAnItem(session, own, 'write')) || (await mayRunPoolSql(session)));

/** True when the object belongs to `item`. */
export async function itemOwnsAdfObject(item: OwnerItem, kind: AdfKind, name: string): Promise<boolean> {
  return (await owners(kind, name)).some((o) => o.id === item.id);
}

/**
 * The base of the names of an item's group of objects: `base`, or the item's own
 * suffixed base when `namesOf(base)` holds an object of something else. Parts
 * without an owner go with a pipeline that is the item's.
 */
export async function ownAdfBase(
  item: OwnerItem, base: string, namesOf: (base: string) => { pipeline: string; parts: [AdfKind, string][] },
  exists: (kind: AdfKind, name: string) => Promise<boolean>,
): Promise<string> {
  for (const candidate of [base, suffixedArtifactName(base, item.id).replace(/-/g, '_')]) {
    const { pipeline, parts } = namesOf(candidate);
    const mine = await itemOwnsAdfObject(item, 'pipeline', pipeline);
    if (!mine && (await exists('pipeline', pipeline))) continue;
    let free = true;
    for (const [kind, name] of parts) {
      if (!free || !(await exists(kind, name))) continue;
      const own = await owners(kind, name);
      free = own.length ? own.some((o) => o.id === item.id) : mine;
    }
    if (free) return candidate;
  }
  throw new NameInUseError(adfLabel('pipeline'), namesOf(base).pipeline);
}

/** Why `session` may not start, stop or delete the object, or null. */
export async function refusedAdfChange(session: SessionPayload | null, kind: AdfKind, name: string): Promise<string | null> {
  if (await mayUse(session, await owners(kind, name))) return null;
  return `Loom has no record that an item you can edit created the ${adfLabel(kind)} "${name}".`;
}

export type AdfWrite = { refused: string } | { write: <T>(held: StillHeld, put: () => Promise<T>) => Promise<T> };

/**
 * May `session` write the object from `item`, which it can edit? `item` is null
 * when the request comes from no item. `write` does the write: a new object
 * then belongs to the item, and so does an object that belonged to none.
 */
export async function admitAdfWrite(
  session: SessionPayload | null, item: OwnerItem | null, kind: AdfKind, name: string, exists: () => Promise<boolean>,
): Promise<AdfWrite> {
  const own = await owners(kind, name);
  const mine = own.some((o) => o.id === item?.id) || (await mayUse(session, own));
  const taken = await exists();
  if (!mine) {
    if (!item) return { refused: `Creating a ${adfLabel(kind)} needs edit access to the item you are working in.` };
    if (LOOM_NAME.test(name) && !namedAfter(item, name)) {
      return { refused: `Loom keeps names like "${name}" for the objects that it makes itself. Choose another name.` };
    }
    if (taken) return { refused: `A ${adfLabel(kind)} named "${name}" already exists, and Loom has no record that an item you can edit created it. Choose another name.` };
  }
  const ref = adfRef(kind, name);
  return {
    write: async (held, put) => {
      if (item && !taken) return createRecorded(item, ref, exists, held, put);
      await held();
      const saved = await put();
      if (item && !own.length) await recordCreatedObject(item, ref);
      // A record that an object deleted outside Loom left behind.
      else if (!taken) await forgetObject(ref);
      return saved;
    },
  };
}
