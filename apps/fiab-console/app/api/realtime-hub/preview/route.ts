/**
 * POST /api/realtime-hub/preview
 *
 * Fabric Real-Time Hub "Explore data in motion" / "Preview data" — shows
 * the most recent events flowing through a data stream. In Fabric this
 * previews the events on a stream or KQL table; here we read the recent
 * rows from the backing Kusto (Eventhouse / KQL DB) table via the real
 * Kusto query path used everywhere else in Loom.
 * (https://learn.microsoft.com/fabric/real-time-hub/preview-data-streams)
 *
 * Body:
 *   {
 *     itemId: string,       // the KQL database / eventhouse item (Loom cluster);
 *                           //   the database is resolved FROM it, a differing
 *                           //   `database` is refused (400). Not needed with clusterUri.
 *     itemType?: string,    // 'kql-database' | 'eventhouse' (tried in that order when absent)
 *     database?: string,    // only for a discovered clusterUri
 *     table: string,        // KQL table to preview
 *     limit?: number,       // default 50, max 200
 *     clusterUri?: string   // optional: a *discovered* ADX cluster to preview
 *                           //   (RTI hub catalog); validated to a bare https
 *                           //   Kusto host. Defaults to the configured cluster.
 *   }
 *
 * The KQL is built server-side as `["table"] | take N` (identifier-quoted)
 * so the caller never injects raw KQL. Real Kusto errors (bad table, auth)
 * surface verbatim with a 502.
 */

import { ownStoreResponse } from '@/lib/api/loom-own-store-response';
import { admitCallerDatabase } from '@/app/api/items/_lib/adx-caller-databases';
import { kqlEscapeDouble } from '@/lib/azure/kql-escape';
import { NextRequest, NextResponse } from 'next/server';
import { executeQuery, defaultDatabase, normalizeClusterUri, clusterUri as configuredClusterUri, KustoError } from '@/lib/azure/kusto-client';
import { withSession } from '@/lib/api/route-toolkit';
import { guardAdxItemRequest } from '@/app/api/items/_lib/adx-item-scope';
import { scopeRequestedDatabase } from '@/app/api/items/_lib/adx-item-db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/** Quote a Kusto identifier as ["name"] and escape embedded quotes. */
function kqlIdent(name: string): string {
  return `["${kqlEscapeDouble(String(name))}"]`;
}

export const POST = withSession(async (req: NextRequest) => {

  const ct = req.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    return NextResponse.json({ ok: false, error: 'Content-Type must be application/json' }, { status: 415 });
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
  }

  const table = String(body.table || '').trim();
  if (!table) {
    return NextResponse.json({ ok: false, error: 'table is required to preview a data stream.' }, { status: 400 });
  }
  let limit = Number.isFinite(body.limit) ? Math.floor(body.limit) : DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) limit = DEFAULT_LIMIT;
  if (limit > MAX_LIMIT) limit = MAX_LIMIT;

  // Optional: target a *discovered* ADX cluster (RTI hub catalog ADX rows)
  // instead of the env-configured default. Validated to a bare https Kusto
  // host so we never query a phantom / non-ADX endpoint. Invalid overrides are
  // rejected up front rather than silently falling back to the wrong cluster.
  let clusterUri: string | undefined;
  if (body.clusterUri != null && String(body.clusterUri).trim()) {
    const norm = normalizeClusterUri(String(body.clusterUri));
    if (!norm) {
      return NextResponse.json({ ok: false, error: 'clusterUri must be a valid https Azure Data Explorer cluster URI.' }, { status: 400 });
    }
    clusterUri = norm;
  }
  // A clusterUri naming Loom's own cluster is the Loom cluster, not a discovered one.
  const discovered = !!clusterUri && clusterUri !== normalizeClusterUri(configuredClusterUri());

  let database: string;
  if (discovered) {
    // A discovered (external) cluster holds none of this workspace's data: the
    // named database is read from THAT cluster, which needs a tenant admin.
    // Workspace and platform names are not queried there.
    try {
      database = await admitCallerDatabase({ database: String(body.database || '').trim() || defaultDatabase(), clusterUri });
    } catch (e) {
      const refused = ownStoreResponse(e);
      if (refused) return refused;
      throw e;
    }
  } else {
    // #5614: on the Loom cluster the database comes from the caller's
    // authorized KQL item, never from the request. A request-supplied name
    // that is not that item's own database is refused.
    const itemId = String(body.itemId || '').trim();
    if (!itemId) {
      return NextResponse.json(
        { ok: false, error: 'itemId is required to preview a table on the Loom cluster: the database is resolved from the KQL database or eventhouse item you can open.' },
        { status: 400 },
      );
    }
    const types = body.itemType === 'eventhouse' ? ['eventhouse'] : body.itemType === 'kql-database' ? ['kql-database'] : ['kql-database', 'eventhouse'];
    let ctx: Awaited<ReturnType<typeof guardAdxItemRequest>>['ctx'];
    let refusal: NextResponse | undefined;
    for (const itemType of types) {
      const g = await guardAdxItemRequest({ itemId, itemType, notFound: 'KQL item not found', allowReadRoles: true });
      if (g.ctx) { ctx = g.ctx; break; }
      refusal = g.res;
      if (g.res && g.res.status !== 404) break;
    }
    if (!ctx) return refusal ?? NextResponse.json({ ok: false, error: 'KQL item not found' }, { status: 404 });
    const scopedDb = await scopeRequestedDatabase(ctx, body.database);
    if (scopedDb.res) return scopedDb.res;
    database = scopedDb.database;
  }

  const kql = `${kqlIdent(table)} | take ${limit}`;

  try {
    const result = await executeQuery(database, kql, clusterUri ? { clusterUri } : undefined);
    return NextResponse.json({
      ok: true,
      database,
      table,
      kql,
      clusterUri: clusterUri ?? null,
      columns: result.columns,
      columnTypes: result.columnTypes,
      rows: result.rows,
      rowCount: result.rowCount,
      executionMs: result.executionMs,
      truncated: result.truncated,
    });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});
