/**
 * GET    /api/items/activation-sync/[id]   → persisted spec (owner-scoped).
 * PUT    /api/items/activation-sync/[id]   body { displayName?, description?, state? } → save.
 * DELETE /api/items/activation-sync/[id]   → cosmos delete.
 *
 * PUT coerces `state` through coerceSpec so the item can never persist freeform
 * config — only dropdown-constrained enums + sanitized mapping pairs survive. A
 * change to the source, destination, mapping or key column needs the caller's own
 * access to the source, and the save records who authorized that configuration.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { deleteOwnedItem, jerr, loadOwnedItem, updateOwnedItem } from '../../_lib/item-crud';
import { apiOk, apiServerError } from '@/lib/api/respond';
import { withWorkspaceOwner } from '@/lib/api/route-toolkit';
import { authorizeSave, saveSourceAuthorization } from '@/lib/activation/source-authorization';
import { coerceSpec } from '@/lib/activation/types';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'activation-sync';

export const GET = withWorkspaceOwner(ITEM_TYPE, (_req, { item }) => apiOk({ item }));

export async function PUT(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = getSession();
  if (!session) return jerr('unauthenticated', 401);
  const body = await req.json().catch(() => ({}));
  try {
    const patch: Record<string, unknown> = { ...body };
    const { id } = await ctx.params;
    let authorization;
    if (body?.state !== undefined) {
      const spec = coerceSpec(body.state);
      patch.state = spec;
      const current = await loadOwnedItem(id, ITEM_TYPE, session.claims.oid);
      if (!current) return jerr('not found', 404);
      authorization = await authorizeSave(session, current, spec);
    }
    const updated = await updateOwnedItem(id, ITEM_TYPE, session.claims.oid, patch);
    if (!updated) return jerr('not found', 404);
    if (authorization) await saveSourceAuthorization(updated, authorization);
    return NextResponse.json({ ok: true, item: updated });
  } catch (e: any) {
    return ownStoreResponse(e) ?? apiServerError(e);
  }
}

export async function DELETE(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const session = getSession();
  if (!session) return jerr('unauthenticated', 401);
  try {
    const ok = await deleteOwnedItem((await ctx.params).id, ITEM_TYPE, session.claims.oid);
    if (!ok) return jerr('not found', 404);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return apiServerError(e);
  }
}
