/** POST /api/items/compute/[id]/start */
import { NextResponse, type NextRequest } from 'next/server';
import { withDlzAccess } from '@/lib/api/route-toolkit';
import { startCompute, FoundryError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withDlzAccess<{ id: string }>('scaling', async (_req: NextRequest, { params }) => {
  try {
    await startCompute(params.id);
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
