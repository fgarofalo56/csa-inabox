/**
 * POST /api/items/synapse-spark-pool/[id]/submit — submit a Livy batch job
 * Needs write access to the item the request names (lib/api/synapse-access).
 * body: { name, file, className?, args?, conf?, driverMemory?, executorMemory?, numExecutors? }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denySynapseWork } from '@/lib/api/synapse-access';
import { submitSparkBatchJob, type SparkBatchRequest } from '@/lib/azure/synapse-dev-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const denied = await denySynapseWork(req, session); if (denied) return denied;
  const body = (await req.json().catch(() => ({}))) as Partial<SparkBatchRequest>;
  if (!body.name || !body.file) {
    return NextResponse.json({ error: 'name and file are required' }, { status: 400 });
  }
  try {
    const job = await submitSparkBatchJob(params.id, body as SparkBatchRequest);
    return NextResponse.json({ ok: true, job });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
