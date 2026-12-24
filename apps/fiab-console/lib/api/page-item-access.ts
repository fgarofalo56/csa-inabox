/** The caller's access to the item a request names in `x-loom-item`. */
import type { NextRequest } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import { resolveItemAccessByOid, type ItemAccess } from '@/lib/auth/item-access';
import { itemOfRequest, type LoomItemRef } from '@/lib/api/loom-item-header';

/** Catalog tiles whose items are stored as another type (`aliasOf`). */
const STORED_AS: Record<string, string> = { 'synapse-pipeline': 'data-pipeline', 'adf-pipeline': 'data-pipeline' };

/** Null when the request names no item, one of another type, or one the caller cannot open. */
export async function pageItemAccess(
  req: NextRequest, session: SessionPayload, types: ReadonlySet<string>,
): Promise<ItemAccess | null> {
  return refItemAccess(session, itemOfRequest(req.headers), types);
}

/** The same for an item named by a stored reference. */
export async function refItemAccess(
  session: SessionPayload, ref: LoomItemRef | null | undefined, types: ReadonlySet<string>,
): Promise<ItemAccess | null> {
  if (!ref?.id || !types.has(ref.type)) return null;
  return (await resolveItemAccessByOid(session, ref.id, ref.type))
    ?? (STORED_AS[ref.type] ? resolveItemAccessByOid(session, ref.id, STORED_AS[ref.type]) : null);
}
