/**
 * POST /api/items/databricks-sql-warehouse/[id]/query
 * body { sql, warehouseId, catalog?, schema?, parameters?, clientQueryId? }
 *
 * `sql` may contain `:name` named parameter markers; `parameters[]` supplies
 * their values. The values are bound by the Databricks Statement Execution API,
 * never concatenated into the SQL.
 *
 * If warehouse isn't RUNNING, returns 409 { state } so UI can call /start.
 * When clientQueryId is supplied, the server-assigned statement_id is
 * registered against it so a parallel /cancel request can abort the run.
 *
 * ACCESS. The caller needs write access to the warehouse item, because a
 * statement can also change data. `admitDatabricksSql` then decides on the
 * warehouse and on every table that the statement names; a statement whose
 * tables Loom cannot tell runs for tenant admins only. A table that the
 * statement creates belongs to this item.
 *
 * `withSession` comes before the unsaved-item gate, so a request without a
 * session is a 401 there too.
 */

import { NextRequest, NextResponse } from 'next/server';
import { tenantScopeId } from '@/lib/auth/session';
import { withSession } from '@/lib/api/route-toolkit';
import { guardSynapseItemRequest, UNSAVED_ITEM_ID } from '../../../_lib/synapse-item-scope';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { executeStatement, getWarehouse, registerPendingStatement, clearPendingStatement, type DbxQueryParam } from '@/lib/azure/databricks-client';
import { recordQueryRun } from '@/lib/finops/query-run';
import { admitDatabricksSql, recordDatabricksSql } from '@/lib/api/databricks-sql-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'databricks-sql-warehouse';

/** 404 body naming BOTH causes and asserting neither (`deploy-integrity.md` R7). */
const ITEM_UNREACHABLE =
  'This SQL warehouse item is not available to you. Either it does not exist, or you have no ' +
  'role in its workspace. Ask a workspace owner to share it with you.';

/**
 * The unsaved-item honest gate — after authentication, before the guard.
 *
 * REACHABLE, checked at the call sites rather than assumed.
 * `app/items/[type]/[id]/page.tsx:164` renders the editor unconditionally, so
 * `/items/databricks-sql-warehouse/new` mounts it with `id="new"`
 * (`lib/editors/__tests__/databricks-sql-warehouse.test.tsx:23` renders exactly
 * that). `sql-warehouse-editor.tsx` contains NO `isNew` anywhere — measured,
 * `grep -c isNew` = 0, exit 1 — and its mount effect (:245) fills `warehouseId`
 * from the live `listWarehouses()` response, so `run` (:602), `dbxCountRows`
 * (:399) and `streaming-object-dialog.tsx:149` all fire on an unsaved item.
 * `guardSynapseItemRequest` FAILS CLOSED on an id naming no item — correctly —
 * so without this gate a freshly created item would 404 on its first query.
 * That is a dead end (`auto-bind-by-default.md`) and a day-one red state
 * (`ux-baseline.md`, "new-item first-open is clean").
 *
 * 200, matching the siblings fixed in #3665, and CHECKED against this route's
 * callers rather than copied: `run` branches only on `res.status === 409 &&
 * json.state` and otherwise assigns the whole payload to the tab result, which
 * renders `error` as the result-pane message; `dbxCountRows` reads `j?.ok` and
 * yields null. So a 200 gate body surfaces the actionable sentence and nothing
 * red.
 *
 * Match `UNSAVED_ITEM_ID` EXACTLY. Real ids are `crypto.randomUUID()`
 * (`_lib/item-crud.ts:467`), so special-casing the literal `new` downgrades
 * nothing; a substring or prefix test would let a real id skip the guard.
 */
function unsavedItemGate(): NextResponse {
  return NextResponse.json({
    ok: false,
    code: 'unsaved_item',
    error:
      'Save this SQL warehouse item first — a query runs in the name of the saved item, and an ' +
      'unsaved item has no owner to check that against yet.',
  }, { status: 200 });
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params: routeParams }) => {
  // Rate limiting stays FIRST, deliberately. It is keyed to the CALLER'S OWN
  // session, so it discloses nothing about the route item, and it bounds the
  // cost of hammering the Cosmos read that Layer 1 performs below.
  const limited = await enforceRateLimit(session, 'query');
  if (limited) return limited;

  const itemId = routeParams.id;
  if (itemId === UNSAVED_ITEM_ID) return unsavedItemGate();

  // Write access: a statement can also change data.
  const guard = await guardSynapseItemRequest({
    itemId,
    itemType: ITEM_TYPE,
    notFound: ITEM_UNREACHABLE,
  });
  if (guard.res) return guard.res;
  const { session: authorized, item } = guard.ctx;

  const body = await req.json().catch(() => ({}));
  const sql = (body?.sql || '').toString().trim();
  const warehouseId = (body?.warehouseId || '').toString().trim();
  const catalog = body?.catalog ? String(body.catalog) : undefined;
  const schema = body?.schema ? String(body.schema) : undefined;
  const clientQueryId = (body?.clientQueryId || '').toString().trim();
  // Named parameters — bound by Databricks, NOT string-concatenated.
  const parameters: DbxQueryParam[] = (Array.isArray(body?.parameters) ? body.parameters : [])
    .filter((p: any) => p && typeof p.name === 'string')
    .map((p: any) => ({
      name: String(p.name),
      value: p.value == null ? null : String(p.value),
      type: p.type ? String(p.type) : undefined,
    }));

  if (!sql) return NextResponse.json({ error: 'sql is required' }, { status: 400 });
  if (!warehouseId) return NextResponse.json({ error: 'warehouseId is required' }, { status: 400 });
  if (sql.length > 65_536) return NextResponse.json({ error: 'sql too large (>64KB)' }, { status: 413 });

  const admitted = await admitDatabricksSql(authorized, warehouseId, sql, { catalog, schema });
  if ('denied' in admitted) return admitted.denied;

  // State pre-check — bail fast with 409 so UI can prompt Start.
  const w = await getWarehouse(warehouseId).catch(() => null);
  if (w && w.state !== 'RUNNING') {
    return NextResponse.json(
      { ok: false, error: `Warehouse is ${w.state}. Call /start first.`, state: w.state },
      { status: 409 },
    );
  }

  try {
    const started = Date.now();
    const result = await executeStatement(
      warehouseId, sql, catalog, schema, parameters,
      clientQueryId ? (sid) => registerPendingStatement(clientQueryId, sid) : undefined,
    );
    await recordDatabricksSql(item, admitted.scope);
    // B-N19e — FOCUS cost attribution for this SQL-warehouse run (best-effort).
    void recordQueryRun({
      tenantId: tenantScopeId(authorized), userOid: authorized.claims.oid, userName: authorized.claims.upn,
      engine: 'databricks-sql', statement: sql, durationMs: Date.now() - started,
      rowCount: (result as { rowCount?: number }).rowCount,
      queryId: clientQueryId || undefined,
      itemId: routeParams.id, itemType: 'databricks-sql-warehouse',
      resourceId: warehouseId,
    });
    return NextResponse.json({
      ok: true,
      ...result,
      warehouseId,
      // Receipt: the parameterized statement actually sent + the bound params,
      // proving values travelled out-of-band (not concatenated into the SQL).
      statement: sql,
      parameters: parameters.map((p) => ({ name: p.name, value: p.value, type: p.type })),
      parametersCount: parameters.length,
      executedBy: authorized.claims?.upn,
    });
  } catch (e: any) {
    // A user Cancel surfaces as a terminal CANCELED state from the poll loop.
    const canceled = /CANCELED/i.test(e?.message || '') || e?.code === 'STATEMENT_CANCELED';
    return NextResponse.json(
      {
        ok: false,
        canceled,
        error: canceled ? 'Query canceled by user.' : (e?.message || String(e)),
        code: e?.code,
      },
      { status: canceled ? 200 : 502 },
    );
  } finally {
    if (clientQueryId) clearPendingStatement(clientQueryId);
  }
});
