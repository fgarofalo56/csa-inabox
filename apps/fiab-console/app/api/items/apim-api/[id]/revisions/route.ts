/**
 * GET  /api/items/apim-api/[id]/revisions      — list revisions + releases
 * POST /api/items/apim-api/[id]/revisions       — create a new revision.
 *        body: { apiRevision, sourceApiRevision?, description?, release?, notes? }
 *        When release=true, the new revision is immediately released (made current).
 */
import { NextRequest, NextResponse } from 'next/server';
import { denyApimObjectAccess } from '@/lib/api/apim-access';
import {
  listApiRevisions, createApiRevision, listApiReleases, createApiRelease, ApimError,
} from '@/lib/azure/apim-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body, status }, { status });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const id = params.id;
  try {
    const [revisions, releases] = await Promise.all([listApiRevisions(id), listApiReleases(id)]);
    return NextResponse.json({ ok: true, revisions, releases });
  } catch (e: any) { return handleErr(e); }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'api', params.id); if (denied) return denied;
  const id = params.id;
  const body = await req.json().catch(() => ({}));
  const apiRevision = String(body?.apiRevision || '').trim();
  if (!apiRevision) return NextResponse.json({ ok: false, error: 'apiRevision is required' }, { status: 400 });
  try {
    const api = await createApiRevision(id, apiRevision, {
      sourceApiRevision: body?.sourceApiRevision ? String(body.sourceApiRevision) : undefined,
      description: body?.description ? String(body.description) : undefined,
    });
    let release;
    if (body?.release) {
      release = await createApiRelease(id, apiRevision, body?.notes ? String(body.notes) : undefined);
    }
    return NextResponse.json({ ok: true, api, release });
  } catch (e: any) { return handleErr(e); }
});
