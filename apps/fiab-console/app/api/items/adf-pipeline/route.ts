/**
 * GET  /api/items/adf-pipeline      — list pipelines in the loom factory
 * POST /api/items/adf-pipeline      — create a new pipeline; body: { name, properties }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { saveAdfObject } from '@/lib/api/adf-definition-access';
import { listPipelines, upsertPipeline, type AdfPipeline } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withAdfAccess('read', async () => {
  try {
    const pipelines = await listPipelines();
    return NextResponse.json({ ok: true, pipelines });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withAdfAccess('write', async (req: NextRequest, { session, item }) => {
  const body = (await req.json().catch(() => null)) as AdfPipeline | null;
  if (!body || !body.name || !body.properties) {
    return NextResponse.json({ error: 'body must be { name, properties: {...} }' }, { status: 400 });
  }
  try {
    const r = await saveAdfObject(session, await item(), 'pipeline', body.name, body.properties, () => upsertPipeline(body.name, body)); if ('denied' in r) return r.denied;
    const pipeline = r.saved;
    return NextResponse.json({ ok: true, pipeline });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
