/**
 * GET /api/dab/[id]/preview/schema?restBasePath=/api
 *   → fetch the permission-aware OpenAPI v3 document the runtime generates
 *     (this exact doc is what the APIM publish step imports).
 *   Needs access to the item. The document is the one the anonymous role gets.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { jerr } from '../../../../items/_lib/item-crud';
import { dabPreviewItem } from '../../../_lib/dab-preview-access';
import { dabRuntimeGate, fetchOpenApi } from '../../../_lib/dab-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const found = await dabPreviewItem(session, params.id); if ('denied' in found) return found.denied;
  const gate = dabRuntimeGate();
  if (gate) {
    return NextResponse.json({ ok: false, gate, error: `DAB runtime not provisioned: set ${gate.missing}.` }, { status: 503 });
  }
  const restBasePath = req.nextUrl.searchParams.get('restBasePath') || '/api';
  try {
    const result = await fetchOpenApi(restBasePath);
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    return jerr(e?.message || String(e), 502);
  }
});
