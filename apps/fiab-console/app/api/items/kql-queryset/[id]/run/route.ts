/**
 * POST /api/items/kql-queryset/[id]/run
 * Body: { queryIdx: number } OR { kql: string, database?: string }
 * Executes the indexed saved query (or an ad-hoc kql).
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { isKqlCommand } from '@/lib/azure/kql-external-sources';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import {
  executeQueryCached, executeMgmtCommand, KustoError,
  laConfigGate, parseKqlPage, KQL_MAX_ROWS, type KqlPage,
} from '@/lib/azure/kusto-client';
import { jsonWithQueryCache } from '@/lib/api/query-cache-headers';
import { guardAdxItemRequest } from '../../../_lib/adx-item-scope';
import { refuseCallerCommand, scopeRequestedDatabase, refuseOtherDatabaseKql } from '../../../_lib/adx-item-db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const limited = await enforceRateLimit(session, 'query');
  if (limited) return limited;

  const body = await req.json().catch(() => ({}));
  try {
    // #5614: authorize on the queryset item; the database comes from the item
    // (or a database bound to this workspace), never a free body value.
    const guard = await guardAdxItemRequest({ itemId: params.id, itemType: 'kql-queryset', notFound: 'not found' });
    if (guard.res) return guard.res;
    const item = guard.ctx.item;

    // Cross-service source binder — a query bound to Log Analytics / App
    // Insights executes via the ADX cluster() proxy, which requires the LA
    // workspace ARM resource ID to be configured. Gate up front so the client
    // receives a precise 503 instead of a confusing ADX 400 about an
    // unresolvable cluster() target.
    const sourceType = typeof body?.sourceType === 'string' ? body.sourceType : 'adx';
    if (sourceType !== 'adx') {
      const gate = laConfigGate();
      if (gate) {
        return NextResponse.json(
          { ok: false, error: `Cross-service queries require ${gate.missing} to be configured.` },
          { status: 503 },
        );
      }
    }

    let kql: string;
    let requested: unknown;
    const saved: Array<{ kql: string; database?: string }> = Array.isArray(item.state?.queries) ? item.state!.queries : [];
    if (typeof body?.queryIdx === 'number') {
      const q = saved[body.queryIdx];
      if (!q) return NextResponse.json({ ok: false, error: 'queryIdx out of range' }, { status: 400 });
      kql = q.kql;
      requested = q.database;
    } else if (typeof body?.kql === 'string' && body.kql.trim()) {
      kql = body.kql.trim();
      requested = body?.database;
    } else {
      return NextResponse.json({ ok: false, error: 'queryIdx or kql is required' }, { status: 400 });
    }

    if (kql.length > 65_536) return NextResponse.json({ ok: false, error: 'kql too large (>64KB)' }, { status: 413 });

    const scoped = await scopeRequestedDatabase(guard.ctx, requested);
    if (scoped.res) return scoped.res;
    const database: string = scoped.database;
    const other = refuseOtherDatabaseKql(kql, database);
    if (other) return other;
    const refusedCommand = await refuseCallerCommand(kql, session);
    if (refusedCommand) return refusedCommand;

    const isMgmt = isKqlCommand(kql);
    // PSR-6 — real row-cap paging (over-fetch take+1 → hasMore/nextPage).
    const page: KqlPage | undefined = isMgmt ? undefined : parseKqlPage((body as { page?: unknown })?.page);
    const result = isMgmt
      ? await executeMgmtCommand(database, kql)
      // PSR-6 — Loom-tier result cache (in-proc → Redis → Cosmos), default-ON.
      : await executeQueryCached(database, kql, { page });

    // Uniform "load more": an unpaged query truncated at the cap surfaces a
    // first paged window so the grid can continue past KQL_MAX_ROWS.
    let hasMore = (result as { hasMore?: boolean }).hasMore ?? false;
    let nextPage = (result as { nextPage?: KqlPage }).nextPage;
    if (!isMgmt && !page && result.truncated) {
      hasMore = true;
      nextPage = { skip: result.rows.length, take: KQL_MAX_ROWS };
    }

    return jsonWithQueryCache({
      ok: true,
      database,
      mode: isMgmt ? 'mgmt' : 'query',
      ...result,
      hasMore,
      ...(nextPage ? { nextPage } : {}),
      executedBy: session.claims.upn,
    }, { ifNoneMatch: req.headers.get('if-none-match'), maxAgeSec: isMgmt ? 0 : 60 });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
  }
});
