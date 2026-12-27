/**
 * GET  /api/items/adf-trigger  — list triggers in factory
 * POST /api/items/adf-trigger  — create trigger; body: { name, properties }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { saveAdfObject } from '@/lib/api/adf-definition-access';
import { listTriggers, upsertTrigger, type AdfTrigger } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withAdfAccess('read', async () => {
  try {
    const triggers = await listTriggers();
    return NextResponse.json({ ok: true, triggers });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withAdfAccess('write', async (req: NextRequest, { session, item }) => {
  const body = (await req.json().catch(() => null)) as AdfTrigger | null;
  if (!body || !body.name || !body.properties) {
    return NextResponse.json({ error: 'body must be { name, properties: {...} }' }, { status: 400 });
  }
  try {
    const r = await saveAdfObject(session, await item(), 'trigger', body.name, body.properties, () => upsertTrigger(body.name, body)); if ('denied' in r) return r.denied;
    const trigger = r.saved;
    return NextResponse.json({ ok: true, trigger });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
