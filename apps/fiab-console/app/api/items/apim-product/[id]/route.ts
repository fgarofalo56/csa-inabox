/** GET / PUT / DELETE for a single APIM product. */
import { NextRequest, NextResponse } from 'next/server';
import { denyApimObjectAccess } from '@/lib/api/apim-access';
import { getProduct, upsertProduct, deleteProduct, ApimError } from '@/lib/azure/apim-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const status = e instanceof ApimError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body, status }, { status });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const product = await getProduct(params.id);
    if (!product) return NextResponse.json({ ok: false, error: 'not found', status: 404 }, { status: 404 });
    return NextResponse.json({ ok: true, product });
  } catch (e: any) { return handleErr(e); }
});

export const PUT = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'product', params.id); if (denied) return denied;
  const body = await req.json().catch(() => ({}));
  if (!body?.displayName) return NextResponse.json({ ok: false, error: 'displayName is required' }, { status: 400 });
  try {
    const product = await upsertProduct(params.id, {
      displayName: String(body.displayName),
      description: body.description,
      subscriptionRequired: body.subscriptionRequired,
      approvalRequired: body.approvalRequired,
      state: body.state,
      terms: body.terms,
    });
    return NextResponse.json({ ok: true, product });
  } catch (e: any) { return handleErr(e); }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'product', params.id); if (denied) return denied;
  try {
    await deleteProduct(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return handleErr(e); }
});
