/**
 * POST /api/items/synapse-dedicated-sql-pool/[id]/query
 * Executes T-SQL on the Dedicated SQL pool. If pool is Paused, returns
 * 409 with { state: 'Paused' } so the UI can call /resume. After resume
 * completes the UI re-issues the query.
 *
 * ACCESS: write access to the item (`guardSynapseItemRequest`). When the item's
 * state.accessMode is 'user', the query runs as the signed-in user with their own SQL
 * token and their own rights; without a token it is refused, never run as the Console.
 * Otherwise it runs as the Console identity, which needs the Scale role
 * (`denyPoolSql`). `body.database` must be bound to an item in this item's workspace.
 */
import { NextRequest, NextResponse } from 'next/server';
import { apiServerError } from '@/lib/api/respond';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { dedicatedTarget, executeQuery, executeQueryAsUser, type SqlCancelKey, type SynapseQueryParam } from '@/lib/azure/synapse-sql-client';
import { getPoolState } from '@/lib/azure/synapse-pool-arm';
import { resolveAccessMode } from '@/lib/azure/sql-access-mode';
import { denyPoolSql } from '@/lib/api/shared-pool-access';
import { getUserSqlToken } from '@/lib/azure/sql-user-token-store';
import {
  guardSynapseItemRequest,
  scopeSynapseDatabase,
  type SynapseScopedDatabase,
} from '../../../_lib/synapse-item-scope';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const POOL_NOT_FOUND = 'dedicated SQL pool not found';

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: 'synapse-dedicated-sql-pool',
    notFound: POOL_NOT_FOUND,
  });
  if (guard.res) return guard.res;
  const { session, item } = guard.ctx;

  // OUTER ENVELOPE — everything the guard does not run. `enforceRateLimit`,
  // `resolveAccessMode` and `dedicatedTarget()` all throw on a misconfigured
  // deployment; `dedicatedTarget()` in particular calls
  // `required('LOOM_SYNAPSE_DEDICATED_POOL')`.
  try {
    const limited = await enforceRateLimit(session, 'query');
    if (limited) return limited;

    const body = await req.json().catch(() => ({}));
    const sqlText = (body?.sql || '').toString().trim();
    const queryId = (body?.queryId || '').toString().trim() || undefined;
    // The cancel key: this family, the caller, the item and the queryId
    // (`../cancel/route.ts` builds the same key).
    const cancelKey: SqlCancelKey | undefined = queryId
      ? { family: 'dedicated-sql-pool', oid: session.claims.oid, itemId: item.id, queryId }
      : undefined;
    if (!sqlText) return NextResponse.json({ error: 'sql is required' }, { status: 400 });
    if (sqlText.length > 65_536) return NextResponse.json({ error: 'sql too large (>64KB)' }, { status: 413 });

    const accessMode = await resolveAccessMode(id, 'synapse-dedicated-sql-pool');
    if (accessMode !== 'user') {
      const denied = await denyPoolSql(session);
      if (denied) return denied;
    }

    // The cross-database picker is bound to this item's workspace.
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
        { ok: false, error: `The dedicated SQL pool is ${state.state}. A tenant or domain admin can resume it with Resume in the editor; run the query again when it is Online.`, state: state.state, sku: state.sku },
        { status: 409 },
      );
    }

    // Resolve the TDS target — default to the env-bound pool, or a selected
    // sibling database for cross-DB queries (keyed separately so its own pool
    // is cached).
    const baseTarget = dedicatedTarget();
    // Annotated with the BRAND, never `string` — see the note in the warehouse
    // sibling: annotating `string` discards `SynapseScopedDatabase` at exactly
    // the assignment the brand exists to protect.
    const database: SynapseScopedDatabase = scopedDb.database;
    const target = database && database !== baseTarget.database
      ? { ...baseTarget, database, cacheKey: `dedicated:${process.env.LOOM_SYNAPSE_WORKSPACE}:${database}` }
      : baseTarget;

    try {
      let result;
      if (accessMode === 'user') {
        const userToken = await getUserSqlToken(session.claims.oid);
        if (!userToken) {
          return NextResponse.json(
            {
              ok: false,
              error:
                "User's identity mode is on, but no valid SQL token is cached for you. Sign out and sign back in, then retry. If it still fails, your admin must grant admin consent for the Azure SQL delegated permission on the Loom app registration (scripts/csa-loom/grant-sql-delegated-permission.sh).",
              code: 'NO_USER_SQL_TOKEN',
            },
            { status: 403 },
          );
        }
        result = await executeQueryAsUser(target, sqlText, userToken, session.claims.oid, 60_000, parameters, cancelKey);
      } else {
        result = await executeQuery(target, sqlText, 60_000, parameters, cancelKey);
      }
      return NextResponse.json({
        ok: true,
        ...result,
        accessMode,
        pool: process.env.LOOM_SYNAPSE_DEDICATED_POOL,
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
          accessMode,
        },
        { status: canceled ? 200 : 502 },
      );
    }
  } catch (e) {
    return apiServerError(e);
  }
}
