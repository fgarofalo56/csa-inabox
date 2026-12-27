/**
 * POST /api/items/warehouse/[id]/query
 *
 * Runs the caller's SQL on the Synapse dedicated SQL pool that backs every
 * warehouse item, as the Console identity.
 *
 * ACCESS: write access to the item (`guardSynapseItemRequest`), then the Scale
 * role, because the pool is shared (`denyPoolSql`). `body.database` must be bound to
 * an item in this item's workspace (`scopeSynapseDatabase`); blank is the item's own.
 *
 * The outer try returns a structured 500 when the deployment has no pool:
 * `enforceRateLimit` and `dedicatedTarget()` both throw there.
 */

import { NextRequest, NextResponse } from 'next/server';
import { tenantScopeId } from '@/lib/auth/session';
import { apiServerError } from '@/lib/api/respond';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { dedicatedTarget, executeQuery, type SqlCancelKey, type SynapseQueryParam } from '@/lib/azure/synapse-sql-client';
import { getPoolState } from '@/lib/azure/synapse-pool-arm';
import { denyPoolSql } from '@/lib/api/shared-pool-access';
import { recordQueryRun } from '@/lib/finops/query-run';
import {
  guardSynapseItemRequest,
  scopeSynapseDatabase,
  type SynapseScopedDatabase,
} from '../../../_lib/synapse-item-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const WAREHOUSE_NOT_FOUND = 'warehouse not found';

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'warehouse',
    notFound: WAREHOUSE_NOT_FOUND,
  });
  if (guard.res) return guard.res;
  const { session, item } = guard.ctx;

  // OUTER ENVELOPE — everything the guard does not run. `enforceRateLimit` and
  // `dedicatedTarget()` both throw on a misconfigured deployment.
  try {
    const limited = await enforceRateLimit(session, 'query');
    if (limited) return limited;

    const body = await req.json().catch(() => ({}));
    const sqlText = (body?.sql || '').toString().trim();
    const queryId = (body?.queryId || '').toString().trim() || undefined;
    // The cancel key: this family, the caller, the item and the queryId
    // (`../cancel/route.ts` builds the same key).
    const cancelKey: SqlCancelKey | undefined = queryId
      ? { family: 'warehouse', oid: session.claims.oid, itemId: item.id, queryId }
      : undefined;
    if (!sqlText) return NextResponse.json({ error: 'sql is required' }, { status: 400 });
    if (sqlText.length > 65_536) return NextResponse.json({ error: 'sql too large (>64KB)' }, { status: 413 });
    const denied = await denyPoolSql(session);
    if (denied) return denied;

    // The database is bound to the item's workspace before any TDS work.
    const scopedDb = await scopeSynapseDatabase(item, body?.database);
    if (!scopedDb.ok) {
      return NextResponse.json({ ok: false, error: scopedDb.error }, { status: scopedDb.status });
    }

    // Named parameters (`@name`) — bound via req.input(), NOT concatenated.
    const parameters: SynapseQueryParam[] = (Array.isArray(body?.parameters) ? body.parameters : [])
      .filter((p: any) => p && typeof p.name === 'string')
      .map((p: any) => ({ name: String(p.name), value: p.value == null ? null : String(p.value) }));

    const state = await getPoolState().catch(() => null);
    if (state && state.state !== 'Online') {
      return NextResponse.json(
        { ok: false, error: `Warehouse compute is ${state.state}. Resume via the Dedicated SQL pool editor.`, state: state.state, sku: state.sku },
        { status: 409 },
      );
    }

    const baseTarget = dedicatedTarget();
    // ANNOTATED WITH THE BRAND, not `string`. Annotating `string` here would
    // discard `SynapseScopedDatabase` at exactly the assignment the brand exists
    // to protect, so even the annotated re-point mutation would stop being a
    // compile error. `SynapseScopedDatabase` is assignable to `string`, so the
    // target below builds identically.
    const database: SynapseScopedDatabase = scopedDb.database;
    const target = database && database !== baseTarget.database
      ? { ...baseTarget, database, cacheKey: `dedicated:${process.env.LOOM_SYNAPSE_WORKSPACE}:${database}` }
      : baseTarget;

    try {
      const started = Date.now();
      const result = await executeQuery(target, sqlText, 60_000, parameters, cancelKey);
      // B-N19e — FOCUS cost attribution: tag this run with WHO ran it and WHICH
      // warehouse item + workspace it belongs to (best-effort, never blocks).
      void recordQueryRun({
        tenantId: tenantScopeId(session), userOid: session.claims.oid, userName: session.claims.upn,
        engine: 'synapse-sql', statement: sqlText, durationMs: Date.now() - started,
        rowCount: (result as { rowCount?: number }).rowCount,
        queryId,
        itemId: id, itemType: 'warehouse',
        resourceId: target.database,
      });
      return NextResponse.json({
        ok: true,
        ...result,
        warehouse: process.env.LOOM_SYNAPSE_DEDICATED_POOL,
        database: target.database,
        sku: state?.sku || 'unknown',
        // Receipt: the parameterized statement + bound params (values out-of-band).
        statement: sqlText,
        parameters,
        parametersCount: parameters.length,
        executedBy: session.claims.upn,
      });
    } catch (e: any) {
      const canceled = /cancel/i.test(e?.message || '') || e?.code === 'ECANCEL';
      return NextResponse.json(
        {
          ok: false,
          canceled,
          error: canceled ? 'Query canceled by user.' : (e?.message || String(e)),
          code: e?.code,
          sqlNumber: e?.number,
        },
        { status: canceled ? 200 : 502 },
      );
    }
  } catch (e) {
    return apiServerError(e);
  }
}
