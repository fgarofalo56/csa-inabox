/**
 * GET  /api/items/dbt-job       — list dbt-job items owned by tenant.
 * POST /api/items/dbt-job       body { workspaceId, displayName,
 *                                       description?, state? } → create.
 *
 * `state` shape:
 *   {
 *     repoUrl: string,
 *     branch: string,            // default "main"
 *     target: string,            // default "prod"
 *     profilesYaml: string,
 *     models: string[],          // optional --select list
 *     commands?: string[],       // defaults to ["dbt deps", "dbt run"]
 *     clusterId?: string,        // existing Databricks cluster id
 *     databricksJobId?: number,  // persisted on first run
 *   }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { recordProjectSave } from '@/lib/api/project-saver';
import { createOwnedItem, jerr, listOwnedItems } from '../_lib/item-crud';
import { apiServerError } from '@/lib/api/respond';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'dbt-job';

export const GET = withSession(async (_req: NextRequest, { session }) => {
  try {
    const items = await listOwnedItems(ITEM_TYPE, session.claims.oid);
    return NextResponse.json({ ok: true, items });
  } catch (e: any) {
    return apiServerError(e);
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const body = await req.json().catch(() => ({}));
  try {
    const r = await createOwnedItem(session, ITEM_TYPE, body);
    if (!r.ok) return jerr(r.error, r.status);
    if (body?.state) await recordProjectSave(session, r.item);
    return NextResponse.json({ ok: true, item: r.item }, { status: 201 });
  } catch (e: any) {
    return apiServerError(e);
  }
});
