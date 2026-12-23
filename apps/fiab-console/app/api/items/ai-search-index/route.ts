/**
 * GET  /api/items/ai-search-index — list every index on the bound search service.
 * POST /api/items/ai-search-index — create a new index from a full definition
 *                                   { definition: { name, fields, ... } }.
 *
 * Both honest-gate (503 + notDeployed) when LOOM_AI_SEARCH_SERVICE is unset.
 * Real Azure AI Search data-plane REST via lib/azure/search-index-client.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listIndexes, createIndex, SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { AI_SEARCH_ADMIN_ONLY, internalIndexRefusal } from '@/lib/api/ai-search-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function err(e: any) {
  if (e instanceof SearchNotDeployedError) {
    return NextResponse.json({ ok: false, error: e.message, hint: e.hint, notDeployed: true }, { status: 503 });
  }
  const status = e instanceof SearchDataError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withTenantAdmin(async () => {
  try {
    const indexes = await listIndexes();
    return NextResponse.json({ ok: true, indexes });
  } catch (e: any) { return err(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const POST = withTenantAdmin(async (req: NextRequest) => {
  try {
    const body = await req.json().catch(() => ({}));
    const definition = body?.definition || body;
    if (!definition?.name || !Array.isArray(definition?.fields)) {
      return NextResponse.json({ ok: false, error: 'definition.name + definition.fields[] required' }, { status: 400 });
    }
    { const own = internalIndexRefusal(String(definition.name)); if (own) return own; }
    const index = await createIndex(definition);
    return NextResponse.json({ ok: true, index });
  } catch (e: any) { return err(e); }
}, AI_SEARCH_ADMIN_ONLY);
