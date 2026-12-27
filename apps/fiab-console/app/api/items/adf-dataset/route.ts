/**
 * GET  /api/items/adf-dataset  — list datasets in factory
 * POST /api/items/adf-dataset  — create dataset; body: { name, properties }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { saveAdfObject } from '@/lib/api/adf-definition-access';
import { listDatasets, upsertDataset, type AdfDataset } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withAdfAccess('read', async () => {
  try {
    const datasets = await listDatasets();
    return NextResponse.json({ ok: true, datasets });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withAdfAccess('write', async (req: NextRequest, { session, item }) => {
  const body = (await req.json().catch(() => null)) as AdfDataset | null;
  if (!body || !body.name || !body.properties) {
    return NextResponse.json({ error: 'body must be { name, properties: {...} }' }, { status: 400 });
  }
  try {
    const r = await saveAdfObject(session, await item(), 'dataset', body.name, body.properties, () => upsertDataset(body.name, body)); if ('denied' in r) return r.denied;
    const dataset = r.saved;
    return NextResponse.json({ ok: true, dataset });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
