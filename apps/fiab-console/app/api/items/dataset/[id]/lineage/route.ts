/**
 * GET /api/items/dataset/[id]/lineage?project=<name>: the Azure ML jobs that read
 * (consumers) or write (producers) the item's data asset.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { datasetAssetOf } from '../../_lib/dataset-item-scope';
import { getDataAssetLineage, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const at = await datasetAssetOf(session, params.id, req.nextUrl.searchParams.get('project') || undefined);
  if (at.denied) return at.denied;
  if (!at.asset) return NextResponse.json({ ok: true, producers: [], consumers: [], jobsScanned: 0 });
  try {
    const lineage = await getDataAssetLineage(at.asset.name, at.asset.project);
    return NextResponse.json({ ok: true, ...lineage });
  } catch (e: any) {
    if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
