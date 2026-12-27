/**
 * Workshop (PMF-44 / Atelier-T51) — run a data action (real CRUD).
 *
 * POST /api/items/workshop-app/[id]/run-action
 *   body: {
 *     entityType: string,
 *     op?: 'list' | 'get' | 'create' | 'update' | 'delete',  (default 'list')
 *     top?: number,                       // list
 *     key?: string,                       // get/update/delete — PK value
 *     keyColumn?: string,                 // PK column (or from the binding)
 *     values?: Record<string, string|null>, // create/update — column → value
 *   }
 *   → list/get: { ok, op, entityType, columns:[], rows:[][], rowCount }
 *   → create/update/delete: { ok, op, entityType, recordsAffected }
 *   → honest gate otherwise
 *
 * A Workshop (Atelier) app's operational actions read AND write the data behind
 * the bound ontology entity types — real CRUD over the Azure-native backing
 * store. This route resolves the app's bound ontology, finds the ontology's
 * entity binding for `entityType` (a warehouse source persisted on the
 * ontology's state.entityBindings), and runs REAL T-SQL against Synapse
 * dedicated SQL pool (synapse-sql-client) — the Azure-native equivalent of
 * Fabric Apps' "SQL database in Fabric". All values are bound via TDS named
 * parameters (SynapseQueryParam) — never concatenated. All identifiers
 * (table/column/key) are validated via safeSqlIdent and bracket-quoted.
 *
 * Per no-fabric-dependency.md the default is Azure-native (Synapse), no Fabric.
 * Honest infra-gate (503) when Synapse env is unset; honest 409 when no
 * warehouse source is bound to the type; honest 400 on bad/missing key/columns.
 */
import { NextRequest, NextResponse } from 'next/server';
import { loadOwnedItem } from '../../../_lib/item-crud';
import { dedicatedTarget, executeQuery, type SynapseQueryParam } from '@/lib/azure/synapse-sql-client';
import {
  safeSqlIdent, buildInsertSql, buildUpdateSql, buildDeleteSql, buildAtelierWhere,
  type OntologyEntityBinding, type AtelierColumnValue, type AtelierFilter,
} from '@/lib/editors/_family-utils';
import { admitPoolTable, poolTableRef } from '@/lib/api/shared-pool-access';
import { itemsRecording } from '@/lib/azure/created-objects';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { recordThreadEdge } from '@/lib/thread/thread-edges';
import type { WorkspaceItem } from '@/lib/types/workspace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ITEM_TYPE = 'workshop-app';
const WRITE_OPS = new Set(['create', 'update', 'delete']);
const ALL_OPS = new Set(['list', 'get', 'aggregate', 'distinct', 'create', 'update', 'delete']);
const AGG_FNS = new Set(['count', 'sum', 'avg', 'min', 'max']);

// CORS: the PUBLISHED app (Azure Static Web Apps origin) calls this route with
// its embedded read-only app token. Access is gated by that token (or a
// session), never by origin — so a permissive ACAO is safe and required.
const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-max-age': '86400',
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

function err(error: string, status: number, code?: string, gate?: Record<string, unknown>) {
  return NextResponse.json({ ok: false, error, ...(code ? { code } : {}), ...(gate ? { gate } : {}) }, { status, headers: CORS });
}

interface RunBody {
  entityType?: string;
  op?: string;
  top?: number;
  key?: string;
  keyColumn?: string;
  values?: Record<string, unknown>;
  /** Object-set-filter predicates applied (server-side WHERE) to read ops. */
  filters?: AtelierFilter[];
  /** aggregate: GROUP BY category column (omit for a single scalar value). */
  groupBy?: string;
  /** aggregate: aggregation function over the measure column. */
  aggFn?: string;
  /** aggregate: measure column (required for sum/avg/min/max; ignored by count). */
  aggColumn?: string;
  /** distinct: the column whose distinct non-null values to return. */
  column?: string;
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // PAT-aware (APP-W3 eject-to-code): an ejected loom-app-runtime container has
  // no browser session — its server proxy authenticates with a scoped API
  // token. Cookie sessions behave exactly as before (cookie wins in
  // getApiSession); a read-only PAT is rejected for this mutating verb.
  const { getApiSession, enforcePatAccess } = await import('@/lib/auth/api-session');
  const s = await getApiSession(req);
  const { id } = await ctx.params;
  if (!id || id === 'new') return err('save the workshop app first', 400, 'no_id');
  const body = (await req.json().catch(() => ({}))) as RunBody;
  const entityType = String(body?.entityType || '').trim();
  const op = String(body?.op || 'list').trim();
  const top = Math.min(Math.max(Number(body?.top) || 50, 1), 1000);
  if (!entityType) return err('entityType is required', 400, 'bad_request');
  if (!ALL_OPS.has(op)) return err(`unsupported op "${op}"`, 400, 'bad_op');

  // Auth: browser session / PAT (full access, ownership-scoped) — OR the
  // published app's embedded READ token (public-viewer path: reads only,
  // scoped to this one item, revocable via state.pubTokenVersion).
  let app: WorkspaceItem | null = null;
  let onto: WorkspaceItem | null = null;
  if (s) {
    const patBlock = enforcePatAccess(s, req.method);
    if (patBlock) return patBlock;
    app = await loadOwnedItem(id, ITEM_TYPE, s.claims.oid);
    if (!app) return err('workshop app not found', 404, 'not_found');
  } else {
    const bearer = (req.headers?.get?.('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!bearer) return err('unauthenticated', 401, 'unauthenticated');
    if (WRITE_OPS.has(op)) {
      return err('Write-back requires signing in to Loom — the published app token is read-only.', 403, 'pub_token_readonly');
    }
    const { verifyAppReadToken } = await import('@/lib/azure/swa-publish');
    const { loadItemRaw } = await import('../../../_lib/item-crud');
    const candidate = await loadItemRaw(id, ITEM_TYPE);
    const ver = Number(((candidate?.state || {}) as Record<string, unknown>).pubTokenVersion) || 1;
    if (!candidate || !verifyAppReadToken(id, ver, bearer)) return err('unauthenticated', 401, 'unauthenticated');
    app = candidate;
  }
  const boundOntologyId = String(((app.state || {}) as Record<string, unknown>).boundOntologyId || '');
  if (!boundOntologyId) return err('Bind an ontology to this Workshop app first.', 409, 'no_ontology');

  if (s) {
    onto = await loadOwnedItem(boundOntologyId, 'ontology', s.claims.oid);
  } else {
    const { loadItemRaw } = await import('../../../_lib/item-crud');
    onto = await loadItemRaw(boundOntologyId, 'ontology');
  }
  if (!onto) return err('bound ontology not found', 404, 'ontology_not_found');
  const bindings = (((onto.state || {}) as Record<string, unknown>).entityBindings as OntologyEntityBinding[]) || [];
  const binding = bindings.find((b) => (b.entityTypes || []).includes(entityType) && b.sourceKind === 'warehouse');
  if (!binding) {
    return err(
      `No warehouse data source is bound to entity type "${entityType}" on the ontology.`,
      409, 'no_binding',
      { reason: 'A Workshop action reads/writes the warehouse table behind the ontology entity type.', remediation: `Open the bound ontology and use "Bind to data source" to map a Warehouse table to ${entityType}.` },
    );
  }

  const table = safeSqlIdent(entityType);
  if (!table) return err('entity type is not a safe SQL identifier', 400, 'bad_ident');

  // Resolve the key column for keyed ops (get/update/delete): explicit body
  // override, else the binding's declared per-entity key column.
  const declaredKey = binding.keyColumns?.[entityType];
  const keyColumnRaw = String(body?.keyColumn || declaredKey || '').trim();
  const keyValueRaw = body?.key === undefined || body?.key === null ? null : String(body.key);

  // Allowed writable columns from the binding (when declared) — constrains
  // create/update to the ontology-declared shape (no freeform columns).
  const allowed = binding.writableColumns?.[entityType];
  const allowedSet = Array.isArray(allowed) && allowed.length ? new Set(allowed) : null;

  let target;
  try {
    target = dedicatedTarget();
  } catch (e: unknown) {
    return err(
      'Azure Synapse dedicated SQL pool not configured.',
      503, 'synapse_not_configured',
      { reason: 'The Azure-native Workshop backend reads/writes entity rows in the bound Synapse warehouse.', remediation: 'Set LOOM_SYNAPSE_WORKSPACE / LOOM_SYNAPSE_DEDICATED_POOL on the Console. No Microsoft Fabric required.', detail: e instanceof Error ? e.message : String(e) },
    );
  }

  // The pool is shared: the caller needs an item that recorded the table. A published
  // app has no caller, so the table must be recorded in the app's own workspace.
  try {
    if (s) await admitPoolTable(s, target.database, 'dbo', table, WRITE_OPS.has(op) ? 'write' : 'read');
    else if (!(await itemsRecording(poolTableRef(target.database, 'dbo', table))).some((i) => i.workspaceId === app.workspaceId)) {
      return err(`Loom has no record that an item in the workspace of this app created the table "${table}", so the published app cannot read it.`, 403, 'forbidden');
    }
  } catch (e: unknown) {
    if (e instanceof EndpointRefusedError) return err(e.message, e.status, 'forbidden');
    throw e;
  }

  // ── READ ops ────────────────────────────────────────────────────────────
  // Object-set-filter predicates (from Workshop filter widgets / row-select
  // events) are compiled into a parameterised, injection-safe WHERE clause —
  // each column validated via safeSqlIdent, each value bound via TDS (@f0…).
  const filters = Array.isArray(body?.filters) ? body.filters : [];

  if (op === 'list') {
    const where = buildAtelierWhere(filters);
    try {
      const result = await executeQuery(target, `SELECT TOP (${top}) * FROM [${table}]${where.clause}`, 60_000, where.params.length ? where.params : undefined);
      return NextResponse.json({ ok: true, op, entityType, columns: result.columns, rows: result.rows, rowCount: result.rows.length }, { headers: CORS });
    } catch (e: unknown) {
      return err(`Query failed: ${e instanceof Error ? e.message : String(e)}`, 502, 'query_failed');
    }
  }

  if (op === 'get') {
    const keyColumn = safeSqlIdent(keyColumnRaw);
    if (!keyColumn) return err('a valid keyColumn is required for get (set keyColumns on the ontology binding or pass keyColumn)', 400, 'no_key_column');
    if (keyValueRaw === null) return err('key is required for get', 400, 'no_key');
    try {
      const params: SynapseQueryParam[] = [{ name: 'k', value: keyValueRaw }];
      const result = await executeQuery(target, `SELECT TOP (1) * FROM [${table}] WHERE [${keyColumn}] = @k`, 60_000, params);
      return NextResponse.json({ ok: true, op, entityType, columns: result.columns, rows: result.rows, rowCount: result.rows.length }, { headers: CORS });
    } catch (e: unknown) {
      return err(`Query failed: ${e instanceof Error ? e.message : String(e)}`, 502, 'query_failed');
    }
  }

  // aggregate: powers Workshop chart + metric/KPI widgets. With a groupBy it
  // returns [category, value] rows (GROUP BY); without one it returns a single
  // scalar `value` row. count ⇒ COUNT(*); sum/avg/min/max require a measure
  // column. All identifiers validated; filter values bound.
  if (op === 'aggregate') {
    const aggFn = String(body?.aggFn || 'count').toLowerCase();
    if (!AGG_FNS.has(aggFn)) return err(`unsupported aggFn "${aggFn}"`, 400, 'bad_agg_fn');
    let measureExpr: string;
    if (aggFn === 'count') {
      measureExpr = 'COUNT(*)';
    } else {
      const aggCol = safeSqlIdent(String(body?.aggColumn || '').trim());
      if (!aggCol) return err(`aggregate "${aggFn}" requires a valid aggColumn`, 400, 'no_agg_column');
      measureExpr = `${aggFn.toUpperCase()}([${aggCol}])`;
    }
    const where = buildAtelierWhere(filters);
    const groupByRaw = String(body?.groupBy || '').trim();
    let sql: string;
    if (groupByRaw) {
      const groupBy = safeSqlIdent(groupByRaw);
      if (!groupBy) return err('groupBy is not a safe SQL identifier', 400, 'bad_group_by');
      sql = `SELECT TOP (${top}) [${groupBy}] AS [${groupBy}], ${measureExpr} AS [value] FROM [${table}]${where.clause} GROUP BY [${groupBy}] ORDER BY ${measureExpr} DESC`;
    } else {
      sql = `SELECT ${measureExpr} AS [value] FROM [${table}]${where.clause}`;
    }
    try {
      const result = await executeQuery(target, sql, 60_000, where.params.length ? where.params : undefined);
      return NextResponse.json({ ok: true, op, entityType, columns: result.columns, rows: result.rows, rowCount: result.rows.length }, { headers: CORS });
    } catch (e: unknown) {
      return err(`Aggregate failed: ${e instanceof Error ? e.message : String(e)}`, 502, 'query_failed');
    }
  }

  // distinct: populates a Workshop filter control's value list (the distinct,
  // non-null values of one column). Filter predicates narrow the candidate set.
  if (op === 'distinct') {
    const col = safeSqlIdent(String(body?.column || '').trim());
    if (!col) return err('distinct requires a valid column', 400, 'no_column');
    const where = buildAtelierWhere(filters);
    const nullPredicate = where.clause ? `${where.clause} AND [${col}] IS NOT NULL` : ` WHERE [${col}] IS NOT NULL`;
    const sql = `SELECT DISTINCT TOP (${top}) [${col}] AS [value] FROM [${table}]${nullPredicate} ORDER BY [${col}]`;
    try {
      const result = await executeQuery(target, sql, 60_000, where.params.length ? where.params : undefined);
      return NextResponse.json({ ok: true, op, entityType, column: col, columns: result.columns, rows: result.rows, rowCount: result.rows.length }, { headers: CORS });
    } catch (e: unknown) {
      return err(`Distinct failed: ${e instanceof Error ? e.message : String(e)}`, 502, 'query_failed');
    }
  }

  // ── WRITE ops (the core of "real CRUD") ───────────────────────────────────
  if (WRITE_OPS.has(op)) {
    // Token-auth callers were rejected above; this narrows `s` for the
    // lineage record below and hard-stops any future bypass.
    if (!s) return err('unauthenticated', 401, 'unauthenticated');
    // Validate + collect column/value pairs for create/update.
    const cols: AtelierColumnValue[] = [];
    if (op === 'create' || op === 'update') {
      const values = (body?.values && typeof body.values === 'object') ? body.values : {};
      const names = Object.keys(values);
      if (names.length === 0) return err(`${op} requires at least one column value`, 400, 'no_values');
      for (const name of names) {
        const col = safeSqlIdent(name);
        if (!col) return err(`column "${name}" is not a safe SQL identifier`, 400, 'bad_column');
        if (allowedSet && !allowedSet.has(name)) {
          return err(`column "${name}" is not a declared writable column for ${entityType}`, 400, 'column_not_allowed',
            { reason: 'Atelier writes are constrained to the ontology-declared writable columns.', remediation: `Add "${name}" to writableColumns for ${entityType} on the ontology binding, or omit it.` });
        }
        const raw = (values as Record<string, unknown>)[name];
        cols.push({ column: col, value: raw === null || raw === undefined ? null : String(raw) });
      }
    }

    let built: { sql: string; params: Array<{ name: string; value: string | null }> };
    try {
      if (op === 'create') {
        built = buildInsertSql(table, cols);
      } else {
        const keyColumn = safeSqlIdent(keyColumnRaw);
        if (!keyColumn) return err(`a valid keyColumn is required for ${op} (set keyColumns on the ontology binding or pass keyColumn)`, 400, 'no_key_column');
        if (keyValueRaw === null) return err(`key is required for ${op}`, 400, 'no_key');
        built = op === 'update'
          ? buildUpdateSql(table, cols, keyColumn, keyValueRaw)
          : buildDeleteSql(table, keyColumn, keyValueRaw);
      }
    } catch (e: unknown) {
      return err(e instanceof Error ? e.message : String(e), 400, 'bad_request');
    }

    try {
      const result = await executeQuery(target, built.sql, 60_000, built.params);
      // Record lineage: the Workshop app wrote back through the bound ontology.
      try {
        await recordThreadEdge(s, {
          fromItemId: id, fromType: ITEM_TYPE, fromName: app.displayName,
          toItemId: boundOntologyId, toType: 'ontology', toName: onto.displayName,
          action: `atelier-${op}`,
        });
      } catch { /* lineage is best-effort; never fail the write on edge-record error */ }
      return NextResponse.json({ ok: true, op, entityType, recordsAffected: result.recordsAffected }, { headers: CORS });
    } catch (e: unknown) {
      return err(`Write failed: ${e instanceof Error ? e.message : String(e)}`, 502, 'write_failed');
    }
  }

  return err(`unsupported op "${op}"`, 400, 'bad_op');
}
