/** Access to a shared object through the item that Loom recorded as its creator. */
import type { SessionPayload } from '@/lib/auth/session';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { itemsRecording } from '@/lib/azure/created-objects';
import type { WorkspaceItem } from '@/lib/types/workspace';

/** True when `session` can read (or write) one of `items`. */
export async function canUseAnItem(session: SessionPayload, items: readonly WorkspaceItem[], mode: 'read' | 'write'): Promise<boolean> {
  for (const item of items) {
    const access = await resolveItemAccessByOid(session, item.id, item.itemType);
    if (access && (mode === 'read' || access.canWrite)) return true;
  }
  return false;
}

/** True when `session` can read (or write) an item that records creating `ref`. */
export async function mayUseRecordedObject(session: SessionPayload, ref: string, mode: 'read' | 'write'): Promise<boolean> {
  return canUseAnItem(session, await itemsRecording(ref), mode);
}
