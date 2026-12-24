/**
 * GET /api/items/synapse-spark-pool/[id]   — return pool config
 * PUT /api/items/synapse-spark-pool/[id]   — update pool config (autoscale, node size, version)
 *
 * The `id` segment is the pool name in the workspace.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import { getSparkPool, upsertSparkPool } from '@/lib/azure/synapse-dev-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { params }) => {
  try {
    const pool = await getSparkPool(params.id);
    return NextResponse.json({ ok: true, pool });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const PUT = withDlzAccess<{ id: string }>('scaling', async (req: NextRequest, { params }) => {
  const body = await req.json().catch(() => ({}));
  try {
    const pool = await upsertSparkPool(params.id, body);
    return NextResponse.json({ ok: true, pool });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
