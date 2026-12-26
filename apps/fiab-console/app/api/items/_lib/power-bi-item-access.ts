/**
 * Who may work with what Loom keeps about a Power BI object (`[id]` is the id of
 * a Loom item or of the Power BI object itself), and with a database on the
 * deployment's Analysis Services server.
 *
 *   - a Loom item: people who can open it (read) or edit it (write);
 *   - a Power BI object: people whose own Power BI account can open it;
 *   - tenant admins: both.
 */
import { NextResponse } from 'next/server';
import { apiError } from '@/lib/api/respond';
import { denyUnlessTenantAdmin } from '@/lib/api/scale-role';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { asCaller } from '@/lib/auth/own-account';
import type { SessionPayload } from '@/lib/auth/session';
import { cosmosIdFromLoomId, isLoomContentId } from './loom-content-id';

export interface PowerBiItemRef {
  id: string;
  itemType: 'scorecard' | 'semantic-model' | 'dashboard';
  /** For messages: "scorecard", "semantic model", "dashboard". */
  label: string;
  /** Opens the object in Power BI; left out when the request names no workspace. */
  open?: () => Promise<unknown>;
}

export async function denyPowerBiItem(
  session: SessionPayload, ref: PowerBiItemRef, mode: 'read' | 'write',
): Promise<NextResponse | null> {
  if (!requireTenantAdmin(session)) return null;
  const access = await resolveItemAccessByOid(session, cosmosIdFromLoomId(ref.id), ref.itemType);
  if (access) {
    return mode === 'read' || access.canWrite ? null
      : apiError(`You can open this ${ref.label} but not change it. Ask its owner for edit rights.`, 403, { code: 'read_only' });
  }
  if (isLoomContentId(ref.id) || !ref.open) {
    return apiError(`No ${ref.label} you can open has this id. Ask its owner for access.`, 404, { code: 'not_found' });
  }
  try {
    await asCaller(session, ref.open);
    return null;
  } catch (e: any) {
    const status = Number(e?.status) >= 400 ? Number(e.status) : 502;
    return apiError(`Loom could not open this ${ref.label} in Power BI with your own account: ${e?.message || String(e)}`, status);
  }
}

/** Loom works on the Analysis Services server with its own identity, and the request names the database. */
export const denyAnalysisServices = (session: SessionPayload): NextResponse | null => denyUnlessTenantAdmin(
  session,
  'This deployment refreshes models on its Analysis Services server with Loom\'s own identity, so only a tenant admin can do this here.',
  'Ask a tenant admin to refresh the model or to change its schedule.',
);
