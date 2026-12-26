/**
 * GET /api/items/dbt-job/[id]/runs
 *
 * Lists the runs of the Databricks job that Loom created for this item.
 * Returns empty list if the job has never been materialised.
 */

import { NextResponse } from 'next/server';
import { withWorkspaceOwner } from '@/lib/api/route-toolkit';
import { listJobRuns } from '@/lib/azure/databricks-client';
import { ownDbtJobId } from '@/lib/dbt/dbt-runner';
import { jerr } from '../../../_lib/item-crud';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withWorkspaceOwner('dbt-job', async (_req, { item }) => {
  try {
    const jobId = await ownDbtJobId(item.id, (item.state as { databricksJobId?: unknown } | undefined)?.databricksJobId);
    if (!jobId) return NextResponse.json({ ok: true, runs: [], databricksJobId: null });
    const runs = await listJobRuns(jobId, 25);
    return NextResponse.json({ ok: true, databricksJobId: jobId, runs });
  } catch (e: any) {
    return jerr(e?.message || String(e), 502);
  }
});
