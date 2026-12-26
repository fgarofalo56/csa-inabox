/**
 * GET    /api/items/dbt-job/[id]   → return persisted dbt spec.
 * PUT    /api/items/dbt-job/[id]   body { displayName?, description?, state? }
 * DELETE /api/items/dbt-job/[id]   → cosmos delete + best-effort Databricks
 *                                    job delete (when previously materialised).
 */

import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { deleteJob } from '@/lib/azure/databricks-client';
import { ownDbtJobId } from '@/lib/dbt/dbt-runner';
import {
  deleteOwnedItem, jerr, loadOwnedItem, updateOwnedItem,
} from '../../_lib/item-crud';
import { apiServerError } from '@/lib/api/respond';
import { recordProjectSave } from '@/lib/api/project-saver';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'dbt-job';

export const GET = withSession(async (_req, { session, params }) => {
  try {
    const item = await loadOwnedItem(params.id, ITEM_TYPE, session.claims.oid);
    if (!item) return jerr('not found', 404);
    return NextResponse.json({ ok: true, item });
  } catch (e: any) {
    return apiServerError(e);
  }
});

export const PUT = withSession(async (req, { session, params }) => {
  const body = await req.json().catch(() => ({}));
  try {
    const before = await loadOwnedItem(params.id, ITEM_TYPE, session.claims.oid);
    const updated = await updateOwnedItem(params.id, ITEM_TYPE, session.claims.oid, body);
    if (!updated) return jerr('not found', 404);
    if (body?.state) await recordProjectSave(session, updated, before);
    return NextResponse.json({ ok: true, item: updated });
  } catch (e: any) {
    return apiServerError(e);
  }
});

export const DELETE = withSession(async (_req, { session, params }) => {
  try {
    const current = await loadOwnedItem(params.id, ITEM_TYPE, session.claims.oid);
    if (!current) return jerr('not found', 404);
    const ok = await deleteOwnedItem(params.id, ITEM_TYPE, session.claims.oid);
    if (!ok) return jerr('not found', 404);
    try {
      const jobId = await ownDbtJobId(params.id, (current.state as any)?.databricksJobId);
      if (jobId) await deleteJob(jobId);
    } catch { /* ignore — job may already be gone */ }
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return apiServerError(e);
  }
});
