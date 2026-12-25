/**
 * POST /api/dab/[id]/preview/graphql
 *   body { graphqlPath?, query, variables?, role? }
 *   → server-side proxy of a real DAB GraphQL request against the runtime.
 *   Needs access to the item. Only a tenant admin can choose a role other than
 *   anonymous, because a query can name any entity of the shared runtime.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { jerr } from '../../../../items/_lib/item-crud';
import { dabPreviewItem, dabPreviewRole } from '../../../_lib/dab-preview-access';
import { dabRuntimeGate, proxyGraphql } from '../../../_lib/dab-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const found = await dabPreviewItem(session, params.id); if ('denied' in found) return found.denied;
  if (!found.preview.canWrite) {
    const denied = requireTenantAdmin(session, {
      reason: 'A GraphQL preview runs against the shared runtime, so it needs edit access to this Data API item.',
      remediation: 'Use the REST preview, or ask the owner of the item for edit access.',
    });
    if (denied) return denied;
  }
  const gate = dabRuntimeGate();
  if (gate) {
    return NextResponse.json({ ok: false, gate, error: `DAB runtime not provisioned: set ${gate.missing}.` }, { status: 503 });
  }
  const body = await req.json().catch(() => ({}));
  const query = String(body.query || '');
  if (!query.trim()) return jerr('query is required', 400);
  const as = await dabPreviewRole(session, found.preview, body.role); if ('denied' in as) return as.denied;
  try {
    const result = await proxyGraphql(
      String(body.graphqlPath || '/graphql'),
      query,
      body.variables && typeof body.variables === 'object' ? body.variables : undefined,
      as.role,
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    return jerr(e?.message || String(e), 502);
  }
});
