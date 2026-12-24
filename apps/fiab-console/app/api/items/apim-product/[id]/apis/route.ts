/**
 * GET    /api/items/apim-product/[id]/apis            — APIs in this product + all APIs (for the picker)
 * POST   /api/items/apim-product/[id]/apis            — add an API. body: { apiId }
 * DELETE /api/items/apim-product/[id]/apis?apiId=foo  — remove an API from the product
 */
import { NextRequest, NextResponse } from 'next/server';
import { denyApimObjectAccess } from '@/lib/api/apim-access';
import {
  listProductApis, addApiToProduct, removeApiFromProduct, listApis, ApimError,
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
    const [productApis, allApis] = await Promise.all([listProductApis(id), listApis()]);
    return NextResponse.json({ ok: true, productApis, allApis });
  } catch (e: any) { return handleErr(e); }
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'product', params.id); if (denied) return denied;
  const id = params.id;
  const body = await req.json().catch(() => ({}));
  const apiId = String(body?.apiId || '').trim();
  if (!apiId) return NextResponse.json({ ok: false, error: 'apiId is required' }, { status: 400 });
  const apiDenied = await denyApimObjectAccess(req, session, 'api', apiId); if (apiDenied) return apiDenied;
  try {
    await addApiToProduct(id, apiId);
    const productApis = await listProductApis(id);
    return NextResponse.json({ ok: true, productApis });
  } catch (e: any) { return handleErr(e); }
});

export const DELETE = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denyApimObjectAccess(req, session, 'product', params.id); if (denied) return denied;
  const id = params.id;
  const apiId = req.nextUrl.searchParams.get('apiId');
  if (!apiId) return NextResponse.json({ ok: false, error: 'apiId query param is required' }, { status: 400 });
  try {
    await removeApiFromProduct(id, apiId);
    const productApis = await listProductApis(id);
    return NextResponse.json({ ok: true, productApis });
  } catch (e: any) { return handleErr(e); }
});
