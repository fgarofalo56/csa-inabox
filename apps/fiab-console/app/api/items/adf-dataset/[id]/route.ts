/**
 * GET    /api/items/adf-dataset/[id]  — fetch dataset
 * PUT    /api/items/adf-dataset/[id]  — upsert dataset
 * DELETE /api/items/adf-dataset/[id]  — delete dataset
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { deleteAdfObject, saveAdfObject } from '@/lib/api/adf-definition-access';
import { getDataset, upsertDataset, deleteDataset, type AdfDataset } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withAdfAccess<{ id: string }>('read', async (_req: NextRequest, { params }) => {
  try {
    const dataset = await getDataset(params.id);
    return NextResponse.json({ ok: true, dataset });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const PUT = withAdfAccess<{ id: string }>('write', async (req: NextRequest, { session, item, params }) => {
  const body = (await req.json().catch(() => null)) as AdfDataset | null;
  if (!body || !body.properties) {
    return NextResponse.json({ error: 'body must be { name?, properties: {...} }' }, { status: 400 });
  }
  try {
    const r = await saveAdfObject(session, await item(), 'dataset', params.id, body.properties, () => upsertDataset(params.id, { ...body, name: params.id })); if ('denied' in r) return r.denied;
    const dataset = r.saved;
    return NextResponse.json({ ok: true, dataset });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withAdfAccess<{ id: string }>('write', async (_req: NextRequest, { session, params }) => {
  try {
    const denied = await deleteAdfObject(session, 'dataset', params.id, () => deleteDataset(params.id)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
