/**
 * POST /api/items/[type]/[id]/shortcuts/[name]/test
 *
 * Re-validate an internal lakehouse shortcut with a **live ADLS HEAD** against
 * its target path and update its registry status. This powers the list grid's
 * status pill + the per-row "Test" action.
 *
 *   - target reachable      → status='active'  → displayStatus 'OK'   (HTTP 200)
 *   - target missing (404)  → status='error'   → displayStatus 'Broken' (HTTP 502)
 *   - access denied (403)   → status='error'   → displayStatus 'Broken' (HTTP 502)
 *
 * `[id]` is the destination lakehouse; `[name]` is the shortcut's deterministic
 * registry id (URL-encoded). Auth: caller's tenant must own the item
 * (loadOwnedItem).
 *
 * Per no-vaporware.md — testInternalShortcut runs a real getMetadata/listPaths
 * call (+ a SELECT TOP 1 on the engine object for Tables). No mock.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { testInternalShortcut, displayStatus } from '@/lib/azure/shortcut-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ type: string; id: string; name: string }>(async (_req: NextRequest, { session, params }) => {
  const { type, id, name } = params;

  const item = await loadOwnedItem(id, type, session.claims.oid);
  if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });

  const scId = decodeURIComponent(name);
  let updated: Awaited<ReturnType<typeof testInternalShortcut>>;
  try {
    updated = await testInternalShortcut(session, id, scId);
  } catch (e: any) {
    if (e?.code !== 'no_usable_warehouse') throw e;
    return NextResponse.json({ ok: false, code: e.code, error: e.message }, { status: 403 });
  }
  if (!updated) {
    return NextResponse.json({ ok: false, error: 'shortcut not found', code: 'not_found' }, { status: 404 });
  }

  const pill = displayStatus(updated.status);
  if (updated.status === 'error') {
    return NextResponse.json(
      { ok: false, code: 'broken', error: updated.statusDetail || 'Shortcut target is broken.', displayStatus: pill, data: updated },
      { status: 502 },
    );
  }
  return NextResponse.json({ ok: true, displayStatus: pill, data: updated });
});
