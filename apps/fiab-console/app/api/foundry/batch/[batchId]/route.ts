/**
 * AIF-11 — one batch job.
 *   GET    /api/foundry/batch/<batchId>  — poll status (request counts, output file id).
 *   DELETE /api/foundry/batch/<batchId>  — cancel an in-progress batch.
 * Account is selected by the AI Foundry account picker (?account=&rg=).
 */
import { NextRequest, NextResponse } from 'next/server';
import { withDlzAccess, withSession } from '@/lib/api/route-toolkit';
import {
  getBatchJob,
  cancelBatchJob,
  CsError,
  CsNotConfiguredError,
} from '@/lib/azure/foundry-cs-client';
import { selectorFromQuery } from '../../_selector';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(e: any) {
  if (e instanceof CsNotConfiguredError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  const status = e instanceof CsError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession<{ batchId: string }>(async (req: NextRequest, { params }) => {
  const { batchId } = params;
  try {
    const job = await getBatchJob(batchId, selectorFromQuery(req));
    return NextResponse.json({ ok: true, job });
  } catch (e: any) {
    return fail(e);
  }
});

export const DELETE = withDlzAccess<{ batchId: string }>('scaling', async (req: NextRequest, { params }) => {
  const { batchId } = params;
  try {
    const job = await cancelBatchJob(batchId, selectorFromQuery(req));
    return NextResponse.json({ ok: true, job });
  } catch (e: any) {
    return fail(e);
  }
});
