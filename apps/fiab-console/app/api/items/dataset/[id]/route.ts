/**
 * GET /api/items/dataset/[id]?project=<name>: the item's data asset and its versions.
 * `asset` is null before it has one, and when the asset is gone; `missing` then names it.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { datasetAssetOf } from '../_lib/dataset-item-scope';
import { getDataAsset, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const at = await datasetAssetOf(session, params.id, req.nextUrl.searchParams.get('project') || undefined);
  if (at.denied) return at.denied;
  if (!at.asset) return NextResponse.json({ ok: true, asset: null, versions: [] });
  try {
    const { container, versions } = await getDataAsset(at.asset.name, at.asset.project);
    if (!container && !at.byName) return NextResponse.json({ ok: true, asset: null, versions: [], missing: at.asset });
    if (!container) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    return NextResponse.json({ ok: true, asset: container, versions, project: at.asset.project });
  } catch (e: any) {
    if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
    const status = e instanceof FoundryError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
