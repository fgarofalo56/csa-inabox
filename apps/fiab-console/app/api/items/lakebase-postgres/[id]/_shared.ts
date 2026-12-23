/**
 * Shared helpers for the lakebase-postgres BFF routes (DBX-4).
 *
 * Every route authenticates the session (getSession) then resolves per-ITEM
 * access via resolveItemAccessByOid (workspace ACL + item-level grants). Writes
 * require canWrite. The bound Flexible Server comes from state.lakebase.server,
 * which only the provision and bind routes write, and is verified against ARM
 * before use.
 */
import { NextResponse } from 'next/server';
import { getSession, type SessionPayload } from '@/lib/auth/session';
import { apiUnauthorized, apiError, apiHonestError, apiServerError } from '@/lib/api/respond';
import { PostgresError, type PostgresFlexServer } from '@/lib/azure/postgres-flex-client';
import { admitItemPostgresServer } from '@/lib/azure/postgres-server-binding';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { LAKEBASE_ITEM_TYPE, readLakebase, type LakebaseState } from '@/lib/lakebase/lakebase-store';
import type { WorkspaceItem } from '@/lib/types/workspace';

export interface AuthedItem {
  session: SessionPayload;
  item: WorkspaceItem;
  canWrite: boolean;
  state: LakebaseState;
}

/**
 * Authenticate + authorize an item request. Returns either an early
 * NextResponse (401/403/404) or the resolved item + persisted lakebase state.
 * Pass `{ write: true }` to require write access.
 */
export async function authItem(
  id: string,
  opts: { write?: boolean } = {},
): Promise<{ error: NextResponse } | AuthedItem> {
  const session = getSession();
  if (!session) return { error: apiUnauthorized() };
  const access = await resolveItemAccessByOid(session, id, LAKEBASE_ITEM_TYPE);
  if (!access) return { error: apiError('Item not found', 404, { code: 'not_found' }) };
  if (opts.write && !access.canWrite) return { error: apiError('Read-only access', 403, { code: 'forbidden' }) };
  return { session, item: access.item, canWrite: access.canWrite, state: readLakebase(access.item) };
}

/** Narrow the union returned by authItem. */
export function isError(r: { error: NextResponse } | AuthedItem): r is { error: NextResponse } {
  return (r as { error: NextResponse }).error !== undefined;
}

/** A server refusal or ARM failure, with its reason. */
export function serverError(e: unknown): NextResponse {
  if (e instanceof PostgresError) return apiHonestError(e.message, e.status >= 400 && e.status < 600 ? e.status : 502);
  return apiServerError(e, 'failed to verify the bound server');
}

/**
 * The bound Flexible Server, re-verified against ARM on every use (the FQDN is
 * ARM's, not the stored one), or an honest 409 if none is bound yet.
 */
export async function requireBoundServer(state: LakebaseState): Promise<{ server: PostgresFlexServer } | { error: NextResponse }> {
  if (!state.server?.name) {
    return {
      error: apiError(
        'No Flexible Server is bound to this item yet. Provision or bind one first.',
        409,
        { code: 'not_bound' },
      ),
    };
  }
  try {
    return { server: await admitItemPostgresServer(state.server.id || state.server.name) };
  } catch (e) {
    return { error: serverError(e) };
  }
}
