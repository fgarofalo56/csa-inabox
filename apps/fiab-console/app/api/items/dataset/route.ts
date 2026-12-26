/**
 * GET  /api/items/dataset?project=<name> — list data assets (project or hub)
 * POST /api/items/dataset — create asset
 *   body: { name, dataType, dataUri, version?, description?, project? }
 */
import { NextRequest, NextResponse } from 'next/server';
import { admitDataUri } from '@/lib/api/ml-data-uri';
import { mlRef, mlWorkItem, nameInUse } from '@/lib/api/ml-object-access';
import { createForItem } from '@/lib/api/recorded-object-access';
import { listDataAssets, createDataAsset, getDataAsset, getDatastore, FoundryError, NotDeployedError } from '@/lib/azure/foundry-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  if (e instanceof NotDeployedError) return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  const status = e instanceof FoundryError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const project = req.nextUrl.searchParams.get('project') || undefined;
  try {
    const assets = await listDataAssets(project);
    return NextResponse.json({ ok: true, assets, scope: project ? `project:${project}` : 'hub' });
  } catch (e: any) { return err(e); }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  try {
    const body = await req.json();
    if (!body?.name || !body?.dataType || !body?.dataUri) {
      return NextResponse.json({ ok: false, error: 'name, dataType, dataUri required' }, { status: 400 });
    }
    const name = String(body.name);
    const data = await admitDataUri(session, String(body.dataUri), { name: body.project, store: (store) => getDatastore(store, body.project), asset: (asset) => getDataAsset(asset, body.project) });
    if (data.denied) return data.denied;
    // A new name is open to everyone; a new version of an asset is for its owner.
    // The open item owns a new asset, and its editors can add versions later.
    const work = await mlWorkItem(req, session);
    const asset = await createForItem(
      session, 'item' in work ? work.item : null, mlRef('aml-data', name, body.project), 'data asset', name,
      async () => !!(await getDataAsset(name, body.project)).container,
      () => createDataAsset(name, {
        dataType: body.dataType,
        dataUri: data.uri,
        version: body.version,
        description: body.description,
        workspaceName: body.project,
      }),
    );
    return NextResponse.json({ ok: true, asset });
  } catch (e: any) { return nameInUse(e) ?? err(e); }
});
