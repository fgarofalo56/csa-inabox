/**
 * GET /api/aml/runs/[runId]/artifact?path=<file>[&download=1]
 *
 * Streams a single MLflow run artifact for preview (inline) or download
 * (attachment). Caps at 1 MiB to preview; larger files force download.
 * Real backend: getArtifactBlob → MLflow artifacts/get-artifact.
 *
 * Needs read access to the item that recorded the run, or the Scale role.
 */
import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyMlRead } from '@/lib/api/ml-object-access';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { contentDisposition } from '@/lib/api/content-disposition';
import { getArtifactBlob, MlflowNotConfiguredError, MlflowError } from '@/lib/azure/mlflow-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ runId: string }>(async (req, { session, params }) => {
  const runId = decodeURIComponent(params.runId);
  const path = req.nextUrl.searchParams.get('path');
  const download = req.nextUrl.searchParams.get('download') === '1';
  if (!path) return NextResponse.json({ ok: false, error: 'path required' }, { status: 400 });
  const denied = await denyMlRead(session, 'aml-job', runId);
  if (denied) return denied;
  try {
    const { body, contentType, truncated } = await getArtifactBlob(runId, path);
    const file = path.split('/').pop() || 'artifact';
    return new NextResponse(body, {
      status: 200,
      headers: {
        'content-type': contentType,
        'x-truncated': truncated ? '1' : '0',
        'content-disposition': contentDisposition(download ? 'attachment' : 'inline', file, 'artifact'),
      },
    });
  } catch (e: any) {
    if (e instanceof MlflowNotConfiguredError) return apiHonestGateError('svc-aml', { missing: e.missing, message: e.hint });
    const status = e instanceof MlflowError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
