/**
 * Service-level Synonym maps collection for the AI Search navigator.
 *
 *   GET    /api/ai-search/synonymmaps            → { ok, synonymMaps:[{name,ruleCount,format}] }
 *   POST   /api/ai-search/synonymmaps
 *            body { name, synonyms, format? }     → PUT /synonymmaps/{name}
 *   DELETE /api/ai-search/synonymmaps?name=N      → delete
 *
 * Honest 503 gate when LOOM_AI_SEARCH_SERVICE is unset. Real AI Search REST.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listSynonymMaps, createSynonymMap, deleteSynonymMap,
  searchConfigGate, SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { AI_SEARCH_ADMIN_ONLY } from '@/lib/api/ai-search-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = searchConfigGate();
  if (g) return NextResponse.json({ ok: false, code: 'not_configured', error: `Azure AI Search not configured: set ${g.missing}.`, missing: g.missing }, { status: 503 });
  return null;
}
function fail(e: any) {
  if (e instanceof SearchNotDeployedError) {
    return NextResponse.json({ ok: false, code: 'not_configured', error: e.message, hint: e.hint, missing: 'LOOM_AI_SEARCH_SERVICE', notDeployed: true }, { status: 503 });
  }
  const status = e instanceof SearchDataError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withTenantAdmin(async () => {
  const g = gate(); if (g) return g;
  try { return NextResponse.json({ ok: true, synonymMaps: await listSynonymMaps() }); }
  catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const POST = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const synonyms = typeof body?.synonyms === 'string' ? body.synonyms : '';
  if (!name || !synonyms.trim()) {
    return NextResponse.json({ ok: false, error: 'name and synonyms (solr-format rule text) are required' }, { status: 400 });
  }
  try {
    const synonymMap = await createSynonymMap({ name, synonyms, format: body?.format });
    return NextResponse.json({ ok: true, synonymMap });
  } catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const DELETE = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name');
  if (!name) return NextResponse.json({ ok: false, error: 'name query param required' }, { status: 400 });
  try { await deleteSynonymMap(name); return NextResponse.json({ ok: true }); }
  catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);
