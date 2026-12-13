/**
 * POST /api/items/kql-dashboard/[id]/run
 *
 * Execute a *transient* dashboard model (the in-editor, possibly-unsaved
 * builder state) against the real Kusto cluster. The builder posts the live
 * tiles + data sources + parameters + time range; the route resolves each
 * tile's database, substitutes parameters + the global time range into the
 * KQL, and runs it via the same `executeQuery` path the KQL Database /
 * Queryset editors use (POST {cluster}/v2/rest/query under the hood). No
 * mock data — every tile is a real Kusto query.
 *
 * This mirrors the Fabric Real-Time Dashboard "Run" action inside the tile
 * editor / "Refresh all" on the canvas, where edits run live before save.
 *
 * Body: DashboardModel-ish { tiles, dataSources?, parameters?, timeRange? }
 * Auth: session-required.
 */

import { NextRequest, NextResponse } from 'next/server';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { loadKustoItem, KustoError } from '@/lib/azure/kusto-client';
import { sanitizeModel } from '@/lib/azure/kql-dashboard-model';
import { runTiles, tileCacheMaxAgeSec } from '../route';
import {
  firstRefusedSource, refuseRawDatabaseName, resolveDashboardFallback, resolveDashboardSources,
} from '../../../_lib/kql-dashboard-scope';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const limited = await enforceRateLimit(session, 'query');
  if (limited) return limited;

  const body = await req.json().catch(() => ({}));
  const rawName = refuseRawDatabaseName(body);
  if (rawName) return rawName;
  const model = sanitizeModel(body);
  if (model.tiles.length === 0) {
    return NextResponse.json({ ok: false, error: 'no tiles to run' }, { status: 400 });
  }

  try {
    // Resolve the dashboard's fallback database. For a saved item we read the
    // bound database; for an unsaved (/new) dashboard we fall back to the
    // cluster default so the builder can still run before the first save.
    const { id } = params;
    let scopeItem: Awaited<ReturnType<typeof loadKustoItem>> = null;
    if (id && id !== 'new') {
      scopeItem = await loadKustoItem(id, 'kql-dashboard', session.claims.oid);
    }
    // Resolved server-side from the item's records; an unrecorded stored name
    // is a guided re-pick for tiles without a data source, never a database.
    const fallback = await resolveDashboardFallback(session, scopeItem);
    const fallbackDb = fallback.ok ? fallback.database : '';
    // #5614 item 6c: tiles reference data sources by ITEM id. The server
    // authorizes the caller on each referenced item and resolves its database;
    // a database name in the body is dropped by `sanitizeModel`.
    const resolvedSources = await resolveDashboardSources(session, scopeItem, model.dataSources);
    // A tile bound to an item the caller may not use (403), that does not exist
    // (404) or that lives in another workspace (403) fails the run with that
    // classified status, naming the item id; nothing is executed.
    const refusedSource = firstRefusedSource(model.tiles, resolvedSources);
    if (refusedSource) return refusedSource;

    const timeKey = model.timeRange || 'last-24h';
    const cacheMaxAgeSec = tileCacheMaxAgeSec(model.autoRefreshMs);
    const tiles = await runTiles(model.tiles, model.parameters, timeKey, fallback, model.baseQueries, { cacheMaxAgeSec, resolvedSources });

    const res = NextResponse.json({
      ok: true,
      tiles,
      database: fallbackDb,
      timeRange: timeKey,
      executedBy: session.claims.upn,
    });
    res.headers.set('Cache-Control', `private, max-age=${cacheMaxAgeSec}`);
    return res;
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
