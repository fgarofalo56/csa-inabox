/**
 * GET /api/dab/[id]/preview/probe
 *   → probe the configured DAB runtime's /health. Honest-gates when
 *     LOOM_DAB_PREVIEW_URL is unset (the full builder still renders).
 *   Needs access to the item. `needsApply` tells an editor that nothing of the
 *   item has been applied to the runtime yet.
 */

import { NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { dabPreviewItem } from '../../../_lib/dab-preview-access';
import { dabRuntimeGate, dabRuntimeTarget, probeRuntime } from '../../../_lib/dab-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (_req, { session, params }) => {
  // The builder also probes from the page of a new, unsaved item.
  let needsApply = false;
  if (params.id !== 'new') {
    const found = await dabPreviewItem(session, params.id); if ('denied' in found) return found.denied;
    needsApply = found.preview.canWrite && !found.preview.applied.length;
  }
  const gate = dabRuntimeGate();
  if (gate) {
    return NextResponse.json(
      { ok: false, gate, error: `DAB runtime not provisioned. Set ${gate.missing} to the shared preview DAB Container App URL (deploys from platform/fiab/bicep/modules/admin-plane/dab-runtime.bicep).` },
      { status: 503 },
    );
  }
  const probe = await probeRuntime();
  return NextResponse.json({ ok: true, baseUrl: dabRuntimeTarget()?.baseUrl, probe, needsApply });
});
