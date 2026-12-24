/**
 * GET    /api/items/adf-trigger/[id]  — fetch trigger
 * PUT    /api/items/adf-trigger/[id]  — upsert trigger
 * DELETE /api/items/adf-trigger/[id]  — delete trigger
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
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

export const PUT = withAdfAccess<{ id: string }>('write', async (req: NextRequest, { params }) => {
  const body = (await req.json().catch(() => null)) as AdfTrigger | null;
  if (!body || !body.properties) {
    return NextResponse.json({ error: 'body must be { name?, properties: {...} }' }, { status: 400 });
  }
  try {
    const trigger = await upsertTrigger(params.id, { ...body, name: params.id });
    return NextResponse.json({ ok: true, trigger });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withAdfAccess<{ id: string }>('write', async (_req: NextRequest, { params }) => {
  try {
    await deleteTrigger(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
