/**
 * Service-level Aliases collection for the AI Search navigator.
 *
 *   GET    /api/ai-search/aliases               → { ok, aliases:[{name,indexes[]}] }
 *   POST   /api/ai-search/aliases
 *            body { name, index }                → PUT /aliases/{name} (maps to one index)
 *   DELETE /api/ai-search/aliases?name=N         → delete
 *
 * An alias is a stable secondary name mapped to exactly one index, so the
 * backing index can be swapped without changing query code. Honest 503 gate.
 */
import { NextRequest, NextResponse } from 'next/server';
import {
  listAliases, createAlias, deleteAlias,
  searchConfigGate, SearchNotDeployedError, SearchDataError,
} from '@/lib/azure/search-index-client';
import { withTenantAdmin } from '@/lib/api/route-toolkit';
import { AI_SEARCH_ADMIN_ONLY, internalIndexRefusal } from '@/lib/api/ai-search-access';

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
  try { return NextResponse.json({ ok: true, aliases: await listAliases() }); }
  catch (e: any) {
    // Index aliases require a newer Search API version than some (reused) services
    // expose; that surfaces as 400 "The version indicated by the api-version query
    // string parameter does not exist." Treat as an honest "not available" empty
    // state rather than breaking the navigator tab.
    if (e instanceof SearchDataError && e.status === 400 && /api-version/i.test(e?.message || '')) {
      return NextResponse.json({
        ok: true,
        aliases: [],
        note: 'Index aliases are not available on this Azure AI Search service API version.',
      });
    }
    return fail(e);
  }
}, AI_SEARCH_ADMIN_ONLY);

export const POST = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  const index = typeof body?.index === 'string' ? body.index.trim() : '';
  if (!name || !index) {
    return NextResponse.json({ ok: false, error: 'name and index are required' }, { status: 400 });
  }
  { const own = internalIndexRefusal(name); if (own) return own; }
  { const own = internalIndexRefusal(index); if (own) return own; }
  try {
    const alias = await createAlias({ name, indexes: [index] });
    return NextResponse.json({ ok: true, alias });
  } catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);

export const DELETE = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name');
  if (!name) return NextResponse.json({ ok: false, error: 'name query param required' }, { status: 400 });
  { const own = internalIndexRefusal(name); if (own) return own; }
  try { await deleteAlias(name); return NextResponse.json({ ok: true }); }
  catch (e: any) { return fail(e); }
}, AI_SEARCH_ADMIN_ONLY);
