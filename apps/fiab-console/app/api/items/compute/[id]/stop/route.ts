/** POST /api/items/compute/[id]/stop */
import { NextResponse, type NextRequest } from 'next/server';
import { withDlzAccess } from '@/lib/api/route-toolkit';
import { stopCompute, FoundryError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withDlzAccess<{ id: string }>('scaling', async (_req: NextRequest, { params }) => {
  try {
    await stopCompute(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
