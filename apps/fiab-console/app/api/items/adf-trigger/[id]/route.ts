/**
 * GET    /api/items/adf-trigger/[id]  — fetch trigger
 * PUT    /api/items/adf-trigger/[id]  — upsert trigger
 * DELETE /api/items/adf-trigger/[id]  — delete trigger
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { deleteAdfObject, saveAdfObject } from '@/lib/api/adf-definition-access';
import { getTrigger, upsertTrigger, deleteTrigger, type AdfTrigger } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withAdfAccess<{ id: string }>('read', async (_req: NextRequest, { params }) => {
  try {
    const trigger = await getTrigger(params.id);
    return NextResponse.json({ ok: true, trigger });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const PUT = withAdfAccess<{ id: string }>('write', async (req: NextRequest, { session, item, params }) => {
  const body = (await req.json().catch(() => null)) as AdfTrigger | null;
  if (!body || !body.properties) {
    return NextResponse.json({ error: 'body must be { name?, properties: {...} }' }, { status: 400 });
  }
  try {
    const r = await saveAdfObject(session, await item(), 'trigger', params.id, body.properties, () => upsertTrigger(params.id, { ...body, name: params.id })); if ('denied' in r) return r.denied;
    const trigger = r.saved;
    return NextResponse.json({ ok: true, trigger });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withAdfAccess<{ id: string }>('write', async (_req: NextRequest, { session, params }) => {
  try {
    const denied = await deleteAdfObject(session, 'trigger', params.id, () => deleteTrigger(params.id)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
