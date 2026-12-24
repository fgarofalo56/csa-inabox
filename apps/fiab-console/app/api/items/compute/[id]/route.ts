/**
 * GET    /api/items/compute/[id] — compute detail
 * DELETE /api/items/compute/[id] — delete compute
 */
import { NextResponse, type NextRequest } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import { getCompute, deleteCompute, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  const status = e instanceof FoundryError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { params }) => {
  try {
    const compute = await getCompute(params.id);
    if (!compute) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    return NextResponse.json({ ok: true, compute });
  } catch (e: any) { return err(e); }
});

export const DELETE = withDlzAccess<{ id: string }>('scaling', async (_req: NextRequest, { params }) => {
  try {
    await deleteCompute(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return err(e); }
});
