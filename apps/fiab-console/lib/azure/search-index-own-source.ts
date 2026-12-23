/**
 * Finds the item an index-my-data index was built from. index-my-data names the
 * index after its source item, ending in a fragment of the item id; that name is
 * the only record of who the index belongs to.
 */
// Loaded on use: the gate is imported by every grounding path, and the item
// store behind these pulls in far more than a grounding path needs.
const itemStore = () => import('./cosmos-client');
const indexPlan = () => import('./index-my-data-plan');

export interface IndexSourceItem { id: string; itemType: string; displayName: string; createdBy?: string; workspaceId?: string }

const SOURCE_TYPES = ['lakehouse', 'warehouse', 'kql-database'];

/** Items whose id could have produced `index`. */
export async function sourceCandidatesOfIndex(index: string): Promise<IndexSourceItem[]> {
  const fragment = /^idx-.+-([a-z0-9]{6})$/.exec(index)?.[1];
  if (!fragment) return [];
  const items = await (await itemStore()).itemsContainer();
  const { resources } = await items.items
    .query<IndexSourceItem>({
      query: 'SELECT c.id, c.itemType, c.displayName, c.createdBy, c.workspaceId FROM c '
        + 'WHERE ARRAY_CONTAINS(@types, c.itemType) AND STARTSWITH(c.id, @fragment, true)',
      parameters: [{ name: '@types', value: SOURCE_TYPES }, { name: '@fragment', value: fragment }],
    })
    .fetchAll();
  return resources || [];
}

/**
 * The source item of `index` that `userOid` can read, or null. Asked on every
 * request, so losing access to the item ends the access to its index. A lookup
 * that fails answers null: the index then needs an approval like any other.
 */
export async function findReadableSourceOfIndex(index: string, userOid: string): Promise<IndexSourceItem | null> {
  if (!userOid) return null;
  try {
    const found = await sourceCandidatesOfIndex(index);
    if (!found.length) return null;
    const { isIndexOfOwnSource } = await indexPlan();
    for (const item of found) {
      if (await isIndexOfOwnSource(index, item.itemType, item.id, userOid)) return item;
    }
  } catch (e) {
    console.warn('[search-index-own-source] lookup failed', (e as Error)?.message || e);
  }
  return null;
}
