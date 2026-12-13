/**
 * GET  /api/items/kql-queryset/[id]  — read saved queries from Cosmos state.queries
 * POST /api/items/kql-queryset/[id]  — save queries (replaces array)
 * PUT  /api/items/kql-queryset/[id]  — alias of POST
 *
 * state.queries shape: [{ title: string, kql: string, database?: string }]
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import {
  loadKustoItem, saveItemState, defaultDatabase, KustoError,
  laConfigGate, laProxyClusterUri, laWorkspaceName,
} from '@/lib/azure/kusto-client';
import { adxDatabaseOfLoadedItem, refuseLoadedItemDatabase } from '@/app/api/items/_lib/adx-loaded-item-db';
import { declaredForeignWorkspaceDatabase, declaredUnentitledDatabase } from '@/app/api/items/_lib/adx-item-scope';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type QuerySourceType = 'adx' | 'log-analytics' | 'app-insights';
const SOURCE_TYPES: QuerySourceType[] = ['adx', 'log-analytics', 'app-insights'];

interface SavedQuery {
  title: string;
  kql: string;
  database?: string;
  /** Cross-service source binding. Absent / 'adx' → native ADX. */
  sourceType?: QuerySourceType;
}

function sanitizeQueries(input: any): SavedQuery[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((q: any) => ({
      title: String(q?.title || 'Untitled').slice(0, 200),
      kql: String(q?.kql || ''),
      database: q?.database ? String(q.database) : undefined,
      sourceType: SOURCE_TYPES.includes(q?.sourceType) && q.sourceType !== 'adx'
        ? (q.sourceType as QuerySourceType)
        : undefined,
    }))
    .filter((q) => q.kql.length > 0 && q.kql.length <= 65_536)
    .slice(0, 200);
}

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  try {
    const item = await loadKustoItem(params.id, 'kql-queryset', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    const resolvedDb = adxDatabaseOfLoadedItem(item);
    // A stored name the server has no record of (409) does not stop the editor
    // opening: the saved queries are the item's own content and no query runs
    // here. The response carries no database and `needsRepick`, so the editor
    // prompts. Any other refusal (another workspace's database, 403) stays.
    const needsRepick = !resolvedDb.ok && resolvedDb.status === 409;
    if (!resolvedDb.ok && !needsRepick) return refuseLoadedItemDatabase(resolvedDb);
    let queries: SavedQuery[] = Array.isArray(item.state?.queries) ? item.state!.queries : [];
    // Fall back to app-install starter content so a bundle-installed queryset
    // opens with its starter queries instead of empty. A KQL-DB/queryset bundle
    // stamps `state.content.starterQueries` ([{ name, kql }]) or `.queries`.
    if (queries.length === 0) {
      const content: any = item.state?.content;
      const starters = Array.isArray(content?.starterQueries)
        ? content.starterQueries
        : Array.isArray(content?.queries)
          ? content.queries
          : [];
      queries = starters
        .map((q: any) => ({
          title: String(q?.name || q?.title || 'Query'),
          kql: String(q?.kql || ''),
          database: q?.database ? String(q.database) : undefined,
          sourceType: SOURCE_TYPES.includes(q?.sourceType) && q.sourceType !== 'adx'
            ? (q.sourceType as QuerySourceType)
            : undefined,
        }))
        .filter((q: SavedQuery) => q.kql.length > 0);
    }
    return NextResponse.json({
      ok: true,
      displayName: item.displayName,
      workspaceId: item.workspaceId,
      ...(resolvedDb.ok ? { database: resolvedDb.database } : { needsRepick: true, repickReason: resolvedDb.error }),
      defaultDatabase: defaultDatabase(),
      queries,
      // Cross-service source binder — the editor uses these to render the
      // honest gate and auto-populate the cluster() proxy KQL snippet without
      // a second round-trip.
      laGate: laConfigGate(),
      laProxyUri: laProxyClusterUri(),
      laWorkspaceName: laWorkspaceName(),
    });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

async function save(req: NextRequest, ctx: { params: { id: string } }) {
  const session = getSession();
  if (!session) return NextResponse.json({ ok: false, error: 'unauthenticated' }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const queries = sanitizeQueries(body?.queries);
  try {
    const item = await loadKustoItem(ctx.params.id, 'kql-queryset', session.claims.oid);
    if (!item) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 });
    const patch: Record<string, any> = { queries };
    // A queryset has no database of its own: it runs against a database chosen
    // per query and checked server-side, so the request's `databaseName` is not
    // stored. A stored name the server has no record of (or another workspace's)
    // is cleared by this save, which is how the editor's re-pick completes.
    if (declaredUnentitledDatabase(item) || declaredForeignWorkspaceDatabase(item)) {
      for (const k of ['kqlDatabase', 'database', 'databaseName']) {
        if (typeof item.state?.[k] === 'string') patch[k] = null;
      }
    }
    const saved = await saveItemState(item, patch);
    return NextResponse.json({ ok: true, queries: saved.state?.queries || [] });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}

export const POST = save;
export const PUT = save;
