/**
 * Change an item's state on its stored copy.
 *
 * `change` receives the state as it is now, so a caller that has held the item
 * for a while (a mirror or CDC run) writes only its own keys and keeps what
 * others changed meanwhile. The write carries the etag of that read; a lost race
 * is read and applied again.
 */
import { itemsContainer } from './cosmos-client';
import type { WorkspaceItem } from '@/lib/types/workspace';

const ATTEMPTS = 5;

export async function updateItemState(
  item: Pick<WorkspaceItem, 'id' | 'workspaceId'>,
  change: (state: Record<string, unknown>) => Record<string, unknown>,
): Promise<WorkspaceItem> {
  const ref = (await itemsContainer()).item(item.id, item.workspaceId);
  for (let attempt = 1; ; attempt += 1) {
    const { resource } = await ref.read<WorkspaceItem & { _etag?: string }>();
    if (!resource) throw Object.assign(new Error('The item no longer exists.'), { status: 404, code: 404 });
    const next: WorkspaceItem = {
      ...resource,
      state: change({ ...((resource.state as Record<string, unknown> | undefined) ?? {}) }),
      updatedAt: new Date().toISOString(),
    };
    const etag = resource._etag;
    try {
      await ref.replace(next, etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : undefined);
      return next;
    } catch (e: any) {
      if ((e?.code !== 412 && e?.statusCode !== 412) || attempt >= ATTEMPTS) throw e;
    }
  }
}
