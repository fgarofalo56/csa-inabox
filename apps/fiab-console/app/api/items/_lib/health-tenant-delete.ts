/**
 * The delete-path wrapper around `destroyHealthTenantForItem` (#5942).
 *
 * Every route that PERMANENTLY removes a single item document calls this first
 * and deletes nothing when it returns a `refusal`. A route keyed by one item
 * type is included: its delete is by id and workspace, so a health-tenant id
 * sent to it would otherwise remove the document and leave the tenant live.
 * Soft-deletes (recycle bin) do not call it: the destroy is irreversible.
 */
import type { NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { apiError } from '@/lib/api/respond';
import { destroyHealthTenantForItem } from '@/lib/install/provisioners/health-tenant';

export type HealthDeleteGate =
  | { refusal: NextResponse; destroyJobId?: undefined }
  | { refusal?: undefined; destroyJobId?: string };

export async function healthTenantDeleteGate(
  item: Pick<WorkspaceItem, 'id' | 'itemType' | 'state'> | null | undefined,
  session: SessionPayload,
): Promise<HealthDeleteGate> {
  if (!item) return {};
  const destroy = await destroyHealthTenantForItem(item, session);
  if (destroy.ok) return { destroyJobId: destroy.destroyJobId };
  if ('denied' in destroy) return { refusal: destroy.denied };
  return { refusal: apiError(destroy.message, destroy.status, { code: destroy.code }) };
}

/** For routes that delete by (id, workspaceId) without having loaded the document. */
export async function healthTenantDeleteGateById(
  items: { item: (id: string, pk: string) => { read: <T extends object>() => Promise<{ resource?: T }> } },
  itemId: string,
  workspaceId: string,
  session: SessionPayload,
): Promise<HealthDeleteGate> {
  let doc: WorkspaceItem | undefined;
  try {
    doc = (await items.item(itemId, workspaceId).read<WorkspaceItem>()).resource;
  } catch (e) {
    // A missing document has no tenant; the delete that follows reports the 404.
    // Any other read failure propagates, so nothing is deleted unexamined.
    if ((e as { code?: number })?.code !== 404) throw e;
  }
  return healthTenantDeleteGate(doc, session);
}
