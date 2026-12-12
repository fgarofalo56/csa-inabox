/**
 * The "Dedicated KQL database" opt-in handlers, shared by
 * `/api/items/kql-database/[id]/dedicated-db` and
 * `/api/items/eventhouse/[id]/dedicated-db` (#5614).
 *
 * GET  -> `{ dedicated, mode, database, bound, tablePrefix, folder, costNote }`
 * POST -> body `{ dedicated: boolean }`. The choice is written ONLY by this
 *         route into the server-owned `state.provisioning` receipt - never via
 *         PATCH or the create body. Refused with 409 once the item has tables
 *         in the database it is on (the platform never moves data).
 *
 * AUTHORIZATION lives in each `route.ts` (`guardAdxItemRequest`: session ->
 * workspace role -> the item), which hands the authorized context to these
 * handlers. POST is write-roles only (no `allowReadRoles`). The handlers take
 * an already-authorized {@link AdxItemContext}; they never load an item
 * themselves.
 */
import { NextRequest, NextResponse } from 'next/server';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { saveItemState, listTables, KustoError, type KustoItem } from '@/lib/azure/kusto-client';
import { setDedicatedKqlDatabase, dedicatedKqlStatus, type DedicatedKqlItem } from '@/lib/azure/kql-dedicated-db';
import { DEDICATED_KQL_DATABASE_COST_NOTE } from '@/lib/gates/registry/azure-services';
import type { AdxItemContext } from './adx-item-scope';

export type DedicatedKqlFamily = 'kql-database' | 'eventhouse';

export const DEDICATED_KQL_NOT_FOUND: Record<DedicatedKqlFamily, string> = {
  'kql-database': 'KQL database not found',
  eventhouse: 'Eventhouse not found',
};

/** GET: the item's current placement and the cost note. `ctx` is already authorized. */
export function dedicatedKqlGet(ctx: AdxItemContext): NextResponse {
  const item = ctx.item as unknown as DedicatedKqlItem;
  return NextResponse.json({ ok: true, ...dedicatedKqlStatus(item), costNote: DEDICATED_KQL_DATABASE_COST_NOTE });
}

/** POST: switch the dedicated opt-in. `ctx` is already authorized for WRITE. */
export async function dedicatedKqlPost(req: NextRequest, ctx: AdxItemContext): Promise<NextResponse> {
  const limited = await enforceRateLimit(ctx.session, 'provision');
  if (limited) return limited;
  const body = await req.json().catch(() => ({}));
  if (typeof body?.dedicated !== 'boolean') {
    return NextResponse.json({ ok: false, error: 'Body must be { "dedicated": true | false }.' }, { status: 400 });
  }
  const raw = ctx.item;
  const item: DedicatedKqlItem = {
    id: raw.id,
    displayName: raw.displayName,
    workspaceId: raw.workspaceId,
    state: (raw.state || {}) as Record<string, unknown>,
  };
  try {
    const out = await setDedicatedKqlDatabase(item, body.dedicated, {
      listItemTables: async (database, prefix) =>
        (await listTables(database)).map((t) => t.name).filter((n) => typeof n === 'string' && n.startsWith(prefix)),
    });
    if (!out.ok) return NextResponse.json({ ok: false, code: out.code, error: out.error }, { status: out.status });
    if (out.patch) await saveItemState(raw as unknown as KustoItem, out.patch);
    const next = { ...item, state: { ...item.state, ...(out.patch || {}) } };
    return NextResponse.json({ ok: true, changed: out.changed, ...dedicatedKqlStatus(next), steps: out.steps });
  } catch (e: any) {
    // True message: we do not know the item's table count, so we do not switch.
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json(
      { ok: false, error: `Could not check this item's tables before switching, so nothing was changed: ${e?.message || String(e)}` },
      { status },
    );
  }
}
