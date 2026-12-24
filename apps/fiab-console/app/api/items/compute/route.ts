/**
 * GET  /api/items/compute — list compute instances + clusters on the hub
 * POST /api/items/compute — create { name, computeType, vmSize, minNodeCount?, maxNodeCount? }
 */
import { NextResponse, type NextRequest } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import { listComputes, createCompute, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  const status = e instanceof FoundryError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession(async (_req) => {
  try {
    const computes = await listComputes();
    return NextResponse.json({ ok: true, computes });
  } catch (e: any) { return err(e); }
});

export const POST = withDlzAccess('scaling', async (req: NextRequest) => {
  try {
    const body = await req.json();
    if (!body?.name || !body?.computeType || !body?.vmSize) {
      return NextResponse.json({ ok: false, error: 'name, computeType, vmSize required' }, { status: 400 });
    }
    const compute = await createCompute(body.name, {
      computeType: body.computeType,
      vmSize: body.vmSize,
      minNodeCount: body.minNodeCount,
      maxNodeCount: body.maxNodeCount,
    });
    return NextResponse.json({ ok: true, compute });
  } catch (e: any) { return err(e); }
});
