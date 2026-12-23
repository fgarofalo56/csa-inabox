/**
 * GET    /api/items/ai-search-index/[id]  — fetch the BOUND index definition + stats
 * PUT    /api/items/ai-search-index/[id]  — update the bound index definition
 * DELETE /api/items/ai-search-index/[id]  — delete the bound index
 *
 * `[id]` is the Loom Cosmos item GUID — NOT the Azure index name. The real
 * index name is resolved from the item's `state.indexName` binding via
 * resolveSearchBinding(). When the item is unbound we 412 (code:'unbound') so
 * the editor renders its bind picker instead of crashing on a 404 — this is the
 * root-cause fix for the "Error: not found" the operator hit.
 *
 * Real Azure AI Search data-plane REST via lib/azure/search-index-client.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  getIndex, updateIndex, deleteIndex, getIndexStats,
  SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import {
  resolveSearchBinding, searchBindingErrorResponse, SEARCH_ITEM_TYPE,
  UnboundSearchIndexError,
} from '@/lib/azure/search-binding';
import { loadContentBackedItem, aiSearchIndexFromContent } from '../../_lib/ai-content-fallback';
import { withSession, withTenantAdmin } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { AI_SEARCH_ADMIN_ONLY, internalIndexRefusal } from '@/lib/api/ai-search-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Fall back to the bundle's AiSearchIndexContent (schema fields + scoring
 * profiles + vector config + sample docs) stamped on the Cosmos item, so a
 * bundle-installed index item opens FULLY BUILT-OUT (full Schema / field
 * designer) before it's bound to a real index on the service. Binding,
 * search, and field-edits still target the real data-plane once bound.
 */
async function searchIndexContentFallback(id: string, tenantId: string) {
  const item = await loadContentBackedItem(id, SEARCH_ITEM_TYPE, tenantId);
  if (!item) return null;
  const built = aiSearchIndexFromContent(item);
  if (!built) return null;
  return { index: built.index, stats: built.stats, boundTo: null, sampleDocs: built.sampleDocs, source: 'bundle' };
}

function gateOr(e: any) {
  if (e instanceof SearchNotDeployedError) {
    return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  }
  const status = e instanceof SearchDataError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let indexName: string; let service: string | undefined;
  try {
    ({ indexName, service } = await resolveSearchBinding(id, SEARCH_ITEM_TYPE, session.claims.oid));
  } catch (e) {
    // Unbound bundle-installed item: open FULLY BUILT-OUT from the stamped
    // AiSearchIndexContent (the editor still surfaces a bind picker because we
    // flag source:'bundle'). Other resolution errors keep their structured body.
    if (e instanceof UnboundSearchIndexError) {
      const fb = await searchIndexContentFallback(id, session.claims.oid);
      if (fb) return NextResponse.json({ ok: true, ...fb });
    }
    const { status, body } = searchBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const denied = requireTenantAdmin(session, AI_SEARCH_ADMIN_ONLY);
  if (denied) return denied;
  { const own = internalIndexRefusal(indexName); if (own) return own; }
  try {
    const index = await getIndex(indexName, service);
    if (!index) {
      // Bound to an index that no longer exists on the service. Surface the
      // bundle definition when present (so the schema still renders) and keep
      // the precise "index gone" signal; otherwise a precise 404.
      const fb = await searchIndexContentFallback(id, session.claims.oid);
      if (fb) return NextResponse.json({ ok: true, ...fb, boundTo: indexName, indexMissing: true });
      return NextResponse.json({ ok: false, error: `Bound index '${indexName}' not found on the search service.`, boundTo: indexName }, { status: 404 });
    }
    let stats: unknown = undefined;
    try { stats = await getIndexStats(indexName, service); } catch { /* stats best-effort */ }
    return NextResponse.json({ ok: true, index, stats, boundTo: indexName });
  } catch (e: any) {
    // AI Search not provisioned / data-plane error: surface the bundle schema
    // rather than an empty editor, when available.
    if (e instanceof SearchNotDeployedError) {
      const fb = await searchIndexContentFallback(id, session.claims.oid);
      if (fb) return NextResponse.json({ ok: true, ...fb, notDeployed: true });
    }
    return gateOr(e);
  }
});

export const PUT = withTenantAdmin<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const body = await req.json().catch(() => null);
  const definition = body?.definition || body;
  if (!definition || !Array.isArray(definition?.fields)) {
    return NextResponse.json({ ok: false, error: 'body must be { definition: { fields: [...] } }' }, { status: 400 });
  }
  let indexName: string; let service: string | undefined;
  try {
    ({ indexName, service } = await resolveSearchBinding(id, SEARCH_ITEM_TYPE, session.claims.oid));
  } catch (e) {
    const { status, body: errBody } = searchBindingErrorResponse(e);
    return NextResponse.json(errBody, { status });
  }
  { const own = internalIndexRefusal(indexName); if (own) return own; }
  try {
    const index = await updateIndex(indexName, definition, service);
    return NextResponse.json({ ok: true, index, boundTo: indexName });
  } catch (e: any) { return gateOr(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const DELETE = withTenantAdmin<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let indexName: string; let service: string | undefined;
  try {
    ({ indexName, service } = await resolveSearchBinding(id, SEARCH_ITEM_TYPE, session.claims.oid));
  } catch (e) {
    const { status, body } = searchBindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  { const own = internalIndexRefusal(indexName); if (own) return own; }
  try {
    await deleteIndex(indexName, service);
    return NextResponse.json({ ok: true });
  } catch (e: any) { return gateOr(e); }
}, AI_SEARCH_ADMIN_ONLY);
