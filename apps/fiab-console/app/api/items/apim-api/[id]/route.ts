/**
 * GET    /api/items/apim-api/[id]  — fetch one API
 * PUT    /api/items/apim-api/[id]  — upsert API
 * DELETE /api/items/apim-api/[id]  — delete API
 */

import { NextRequest, NextResponse } from 'next/server';
import { denyApimObjectAccess } from '@/lib/api/apim-access';
import { getApi, upsertApi, deleteApi, ApimError } from '@/lib/azure/apim-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body, status }, { status });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const api = await getApi(params.id);
    if (!api) return NextResponse.json({ ok: false, error: 'not found', status: 404 }, { status: 404 });
    return NextResponse.json({ ok: true, api });
  } catch (e: any) { return handleErr(e); }
});

export const PUT = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'api', params.id); if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  if (!body?.displayName) return NextResponse.json({ ok: false, error: 'displayName is required' }, { status: 400 });
  if (!body?.path) return NextResponse.json({ ok: false, error: 'path is required' }, { status: 400 });
  try {
    const api = await upsertApi(params.id, {
      displayName: String(body.displayName),
      path: String(body.path),
      protocols: Array.isArray(body.protocols) ? body.protocols : undefined,
      subscriptionRequired: body.subscriptionRequired,
      serviceUrl: body.serviceUrl,
      description: body.description,
      format: body.format,
      value: body.value,
    });
    return NextResponse.json({ ok: true, api });
  } catch (e: any) { return handleErr(e); }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'api', params.id); if (denied) return denied;
  try {
    await deleteApi(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return handleErr(e); }
});
