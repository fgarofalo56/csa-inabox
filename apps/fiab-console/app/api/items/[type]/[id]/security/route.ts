/**
 * Unity Catalog granular-security wizards — BFF route (column masks + row
 * filters). This is the Databricks-side companion to the Synapse-only
 * `sql-security/route.ts` (object/column GRANT + RLS + DDM over TDS).
 *
 *   GET  /api/items/[type]/[id]/security?warehouseId=<id>&catalog=<c>&schema=<s>
 *        → live state for the wizard pickers + state panel:
 *          { ok, backend:'databricks-uc', catalog, columnMasks[], rowFilters[],
 *            tables[], columns[] }
 *        (tables[] requires schema; columns[] requires schema + table.)
 *
 *   POST /api/items/[type]/[id]/security
 *        body { wizard:'column-mask'|'row-filter', params, preview?, warehouseId, catalog? }
 *          - preview:true  → { ok, sql } WITHOUT executing
 *          - preview:false → executes CREATE FUNCTION then ALTER TABLE and returns
 *                            { ok, sql, executionMs, executedBy }
 *        body { action:'drop-mask'|'drop-filter', params, warehouseId, catalog? }
 *        body { action:'verify', verify:{ catalog, schema, tableName }, warehouseId }
 *          - runs the sample SELECT (admin/UAMI view) + reads information_schema
 *            to prove the mask/filter binding is live, and explains how the
 *            constrained principal sees the effect at query time.
 *
 * Backends dispatched by [type] (Azure-native — NO Microsoft Fabric):
 *   - databricks-sql-warehouse → Databricks Unity Catalog via `ucSql`, the AUDITED
 *     Statement-Execution wrapper (lib/azure/uc-sql.ts). Every mask/filter CREATE,
 *     ALTER and DROP this route issues lands in the Loom Unity access trail
 *     (`_auditLog itemType:'loom-unity'` + `LoomAudit_CL`) — issue #2622.
 *
 * AUTH: the Databricks client builds every request with the Container App MI's
 * Microsoft Entra bearer token (no PAT). The client NEVER sends raw SQL — it
 * sends structured params; the SQL is built server-side by
 * lib/sql/uc-security-builders.ts (back-tick-quoted identifiers + allowlisted
 * types + escaped literals), so there is no injection path.
 *
 * BOUNDARY GATE: Unity Catalog (Entra-connected metastore) is a Commercial/GCC
 * capability. At GCC-High / IL5 / DoD the route returns an honest gate pointing
 * to the Synapse Dedicated SQL pool column-GRANT + RLS path instead.
 *
 * Access: write access to the item for both verbs, the shared warehouse or one the
 * caller can use, and for a change edit access to an item that created the table
 * (and the schema its function goes to). The lists show the tables, masks and
 * filters of tables the caller can read, and the schemas of a catalog that holds
 * a table or schema they can read. A tenant admin sees and changes all.
 * Each function's name carries a hash of its table, so two tables never share one.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { denyTables, readableTables, usableWarehouse } from '@/lib/api/databricks-access';
import type { SessionPayload } from '@/lib/auth/session';
import { guardSynapseItemRequest, UNSAVED_ITEM_ID } from '../../../_lib/synapse-item-scope';
import {
  databricksConfigGate,
  type QueryResult,
} from '@/lib/azure/databricks-client';
import { ucSql } from '@/lib/azure/uc-sql';
import { isGovCloud, cloudBoundaryLabel } from '@/lib/azure/cloud-endpoints';
import {
  buildUcColumnMask,
  buildUcDropColumnMask,
  buildUcRowFilter,
  buildUcDropRowFilter,
  ucListColumnMasks,
  ucListRowFilters,
  ucListSchemas,
  ucListTablesInSchema,
  ucListColumnsForTable,
  ucSelectSample,
  UcBuildError,
  type UcColumnMaskParams,
  type UcRowFilterParams,
  type UcSecurityDdl,
} from '@/lib/sql/uc-security-builders';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SUPPORTED_TYPES = new Set(['databricks-sql-warehouse']);

/** Honest gate object — UI renders a MessageBar with `error`. */
interface Gate { gated: true; error: string }

function rowsToObjects(r: QueryResult): Record<string, unknown>[] {
  return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
}

/** The item type alone decides this. */
function resolveTypeGate(type: string): Gate | null {
  if (!SUPPORTED_TYPES.has(type)) {
    return {
      gated: true,
      error:
        `Unity Catalog column masks and row filters apply to Databricks SQL Warehouse items. ` +
        `For Synapse / warehouse items use the SQL granular-security wizards (Column GRANT + RLS) instead.`,
    };
  }
  return null;
}

/** What the deployment lacks. It describes the estate, so it comes after the check of the item. */
function resolveBackendGate(): Gate | null {
  const cfg = databricksConfigGate();
  if (cfg) {
    return {
      gated: true,
      error:
        `Databricks is not configured in this deployment. Set ${cfg.missing} on the Console ` +
        `(landing-zone bicep deploys the Databricks workspace and stamps LOOM_DATABRICKS_HOSTNAME).`,
    };
  }
  if (isGovCloud()) {
    return {
      gated: true,
      error:
        `Unity Catalog column masks and row filters are not available at the ${cloudBoundaryLabel()} boundary. ` +
        `UC requires a Commercial or GCC Databricks workspace (Microsoft Entra-connected metastore). ` +
        `At this boundary, use the Synapse Dedicated SQL pool column-level GRANT ` +
        `(GRANT SELECT ON [s].[t](cols) TO [principal]) and Row-Level Security (CREATE SECURITY POLICY) ` +
        `wizards instead — open the warehouse / dedicated-pool editor's "Column & Row security" dialog.`,
    };
  }
  return null;
}

/** The route's honest-gate shape: 200 + `gated:true`, rendered by the panel as a
 *  warning MessageBar rather than a red error. */
function gate(error: string, code?: string): NextResponse {
  return NextResponse.json({ ok: false, gated: true, ...(code ? { code } : {}), error }, { status: 200 });
}

/** One text for an item that does not exist and one the caller cannot edit. */
const ITEM_UNREACHABLE =
  'This item is not available to you. Either it does not exist, or your role in its ' +
  'workspace is read-only — the Unity Catalog security wizards read the catalog’s ' +
  'protection map and execute mask/filter DDL, so they require write access. Ask a ' +
  'workspace owner for a Contributor-or-higher role if you need them.';

/** Authorized to proceed, or the response to return verbatim. */
type Authorized = { ok: true } | { ok: false; res: NextResponse };

/** The item type, the unsaved item, access to the item, then the settings of the deployment, in this order. */
async function authorizeUcSecurityRequest(type: string, id: string): Promise<Authorized> {
  const typeGate = resolveTypeGate(type);
  if (typeGate) return { ok: false, res: gate(typeGate.error) };

  if (id === UNSAVED_ITEM_ID) {
    return {
      ok: false,
      res: gate(
        'Save this item first — Unity Catalog column masks and row filters are applied ' +
          'in the name of the saved warehouse item, and an unsaved item has no owner to ' +
          'check them against yet.',
        'unsaved_item',
      ),
    };
  }

  const guard = await guardSynapseItemRequest({
    itemId: id,
    itemType: type,
    notFound: ITEM_UNREACHABLE,
    itemGrants: true,
  });
  if (guard.res) return { ok: false, res: guard.res };

  const backendGate = resolveBackendGate();
  if (backendGate) return { ok: false, res: gate(backendGate.error) };

  return { ok: true };
}

/** A refusal, or null when an item `session` can edit created the table (and the other schema a function goes to). */
function denyUcTable(
  session: SessionPayload, catalog: unknown, p: { schema?: unknown; tableName?: unknown; maskSchema?: unknown; filterSchema?: unknown },
): Promise<NextResponse | null> {
  const names = [[catalog, p.schema, p.tableName]];
  for (const other of [p.maskSchema, p.filterSchema]) {
    if (other && other !== p.schema) names.push([catalog, other, 'new_function']);
  }
  return denyTables(session, names.map((n) => n.map((v) => String(v ?? '')).join('.')), 'write');
}

/** The full name of the table in a row of an information_schema view. */
const tableOf = (catalog: string, r: Record<string, unknown>) => [catalog, r.schema_name ?? r.table_schema, r.table_name].join('.');

const NO_WAREHOUSE = 'No SQL warehouse found. Create or start a SQL warehouse in the Databricks workspace.';

// ============================================================
// GET — live UC security state for the pickers + state panel
// ============================================================

export const GET = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params }) => {
  const { type, id } = params;
  const auth = await authorizeUcSecurityRequest(type, id);
  if (!auth.ok) return auth.res;

  const catalog = req.nextUrl.searchParams.get('catalog') || undefined;
  const schema = req.nextUrl.searchParams.get('schema') || undefined;
  const table = req.nextUrl.searchParams.get('table') || undefined;
  const warehouseIdParam = req.nextUrl.searchParams.get('warehouseId') || undefined;

  if (!catalog) {
    // Without a catalog there is no information_schema to read. The panel asks
    // the user to pick a catalog first; return an empty-but-ok shell.
    return NextResponse.json({
      ok: true, backend: 'databricks-uc', catalog: null,
      columnMasks: [], rowFilters: [], tables: [], columns: [],
      needsCatalog: true,
    });
  }

  let warehouseId: string;
  try {
    const warehouse = await usableWarehouse(session, warehouseIdParam);
    if (!warehouse) throw new Error(NO_WAREHOUSE);
    if (warehouse.denied) return warehouse.denied;
    warehouseId = warehouse.id;
    const denied = schema && table ? await denyTables(session, [`${catalog}.${schema}.${table}`], 'read') : null;
    if (denied) return denied;
  } catch (e: any) {
    return NextResponse.json({ ok: false, gated: true, error: e?.message || String(e) }, { status: 200 });
  }

  async function safe(label: string, sql: string): Promise<{ rows: Record<string, unknown>[]; error?: string }> {
    try {
      const r = await ucSql(warehouseId, sql, { target: catalog });
      return { rows: rowsToObjects(r) };
    } catch (e: any) {
      return { rows: [], error: `${label}: ${e?.message || String(e)}` };
    }
  }

  try {
    const reads: Promise<{ rows: Record<string, unknown>[]; error?: string }>[] = [
      safe('columnMasks', ucListColumnMasks(catalog)),
      safe('rowFilters', ucListRowFilters(catalog)),
      safe('schemas', ucListSchemas(catalog)),
      schema ? safe('tables', ucListTablesInSchema(catalog, schema)) : Promise.resolve({ rows: [] }),
      schema && table
        ? safe('columns', ucListColumnsForTable(catalog, schema, table))
        : Promise.resolve({ rows: [] }),
    ];
    const [masks, filters, schemas, tables, columns] = await Promise.all(reads);
    // The last names stand for the schemas: a schema of the caller's makes its catalog one they can read.
    const shown = await readableTables(session, [
      ...[...masks.rows, ...filters.rows, ...tables.rows].map((r) => tableOf(catalog, r)),
      ...schemas.rows.map((r) => `${catalog}.${r.schema_name}.`),
    ]);
    const readable = (rows: Record<string, unknown>[]) => rows.filter((r) => shown.has(tableOf(catalog, r)));

    const warnings = [masks.error, filters.error, schemas.error, tables.error, columns.error].filter(Boolean) as string[];

    return NextResponse.json({
      ok: true,
      backend: 'databricks-uc',
      catalog,
      schema: schema || null,
      table: table || null,
      columnMasks: readable(masks.rows),
      rowFilters: readable(filters.rows),
      schemas: shown.size ? schemas.rows : [],
      tables: readable(tables.rows),
      columns: columns.rows,
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

// ============================================================
// POST — preview / execute a wizard, drop a binding, or verify
// ============================================================

// NOTE the destructured route params are named `routeParams`, not `params`:
// this handler already has a local `params` (the WIZARD params off the body,
// `:533`). tsc caught the collision; renaming here keeps the wizard code and its
// `params.catalog` / `params.schema` reads untouched.
export const POST = withSession<{ type: string; id: string }>(async (req: NextRequest, { session, params: routeParams }) => {
  const { type, id } = routeParams;
  const auth = await authorizeUcSecurityRequest(type, id);
  if (!auth.ok) return auth.res;

  const body = await req.json().catch(() => ({}));
  const action = String(body?.action || 'wizard');
  const catalog = body?.catalog ? String(body.catalog) : undefined;

  let warehouseId: string;
  try {
    const warehouse = await usableWarehouse(session, body?.warehouseId ? String(body.warehouseId) : undefined);
    if (!warehouse) throw new Error(NO_WAREHOUSE);
    if (warehouse.denied) return warehouse.denied;
    warehouseId = warehouse.id;
  } catch (e: any) {
    return NextResponse.json({ ok: false, gated: true, error: e?.message || String(e) }, { status: 200 });
  }

  // ---- Verify: prove the mask/filter binding is live + show the admin view ----
  if (action === 'verify') {
    const v = body?.verify || {};
    const vCatalog = String(v.catalog || catalog || '');
    const vSchema = String(v.schema || '');
    const vTable = String(v.tableName || v.table || '');
    if (!vCatalog || !vSchema || !vTable) {
      return NextResponse.json({ ok: false, error: 'verify requires catalog, schema and tableName' }, { status: 400 });
    }
    const denied = await denyUcTable(session, vCatalog, { schema: vSchema, tableName: vTable });
    if (denied) return denied;
    let sampleSql: string;
    let masksSql: string;
    let filtersSql: string;
    try {
      sampleSql = ucSelectSample(vCatalog, vSchema, vTable, Number(v.limit) || 10);
      masksSql = ucListColumnMasks(vCatalog);
      filtersSql = ucListRowFilters(vCatalog);
    } catch (e: any) {
      const status = e instanceof UcBuildError ? 400 : 500;
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
    }
    try {
      const target = [vCatalog, vSchema, vTable].filter(Boolean).join('.');
      const sample = await ucSql(warehouseId, sampleSql, { target });
      const masks = rowsToObjects(await ucSql(warehouseId, masksSql, { target }))
        .filter((m) => String(m.table_name) === vTable && String(m.schema_name) === vSchema);
      const filters = rowsToObjects(await ucSql(warehouseId, filtersSql, { target }))
        .filter((f) => String(f.table_name) === vTable && String(f.schema_name) === vSchema);
      return NextResponse.json({
        ok: true,
        sql: sampleSql,
        adminView: { columns: sample.columns, rows: sample.rows, rowCount: sample.rowCount },
        masksApplied: masks,
        rowFiltersApplied: filters,
        executedBy: session.claims.upn,
        note:
          'The sample SELECT runs as the Console managed identity (an admin view — unmasked values, ' +
          'all rows). The bound column masks / row filter above are evaluated at query time via ' +
          'CURRENT_USER() / IS_ACCOUNT_GROUP_MEMBER(): a constrained principal running the same ' +
          'SELECT sees masked column values and only the rows the row filter permits.',
      });
    } catch (e: any) {
      return NextResponse.json({ ok: false, sql: sampleSql, error: e?.message || String(e), code: e?.code }, { status: 502 });
    }
  }

  // ---- Drop a binding (single statement) ----
  if (action === 'drop-mask' || action === 'drop-filter') {
    const params = body?.params ?? {};
    let sql: string;
    try {
      sql = action === 'drop-mask'
        ? buildUcDropColumnMask({
            catalog: String(params.catalog || catalog || ''),
            schema: String(params.schema || ''),
            tableName: String(params.tableName || ''),
            columnName: String(params.columnName || ''),
          })
        : buildUcDropRowFilter({
            catalog: String(params.catalog || catalog || ''),
            schema: String(params.schema || ''),
            tableName: String(params.tableName || ''),
          });
    } catch (e: any) {
      const status = e instanceof UcBuildError ? 400 : 500;
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
    }
    if (body?.preview === true) return NextResponse.json({ ok: true, preview: true, sql });
    const denied = await denyUcTable(session, params.catalog || catalog, params);
    if (denied) return denied;
    try {
      const r = await ucSql(warehouseId, sql, {
        target: [params.catalog || catalog, params.schema, params.tableName, params.columnName]
          .filter(Boolean).map(String).join('.'),
      });
      return NextResponse.json({ ok: true, sql, executionMs: r.executionMs, executedBy: session.claims.upn });
    } catch (e: any) {
      return NextResponse.json({ ok: false, sql, error: e?.message || String(e), code: e?.code }, { status: 502 });
    }
  }

  // ---- Wizard: build the two-statement DDL from structured params ----
  const wizard = String(body?.wizard || '');
  const preview = body?.preview === true;
  const params = body?.params ?? {};

  let ddl: UcSecurityDdl;
  try {
    if (wizard === 'column-mask') {
      ddl = buildUcColumnMask({ ...params, catalog: params.catalog || catalog } as UcColumnMaskParams);
    } else if (wizard === 'row-filter') {
      ddl = buildUcRowFilter({ ...params, catalog: params.catalog || catalog } as UcRowFilterParams);
    } else {
      return NextResponse.json({ ok: false, error: `unknown wizard: ${wizard}` }, { status: 400 });
    }
  } catch (e: any) {
    const status = e instanceof UcBuildError ? 400 : 500;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }

  // Preview pane: return the generated SQL without touching the warehouse.
  if (preview) {
    return NextResponse.json({ ok: true, preview: true, sql: ddl.combined, functionName: ddl.functionName });
  }

  // Execute: CREATE OR REPLACE FUNCTION first, then ALTER TABLE … SET MASK/FILTER.
  const denied = await denyUcTable(session, params.catalog || catalog, params);
  if (denied) return denied;

  const started = Date.now();
  try {
    await ucSql(warehouseId, ddl.functionSql, { target: ddl.functionName });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, sql: ddl.combined, stage: 'create-function', error: e?.message || String(e), code: e?.code },
      { status: 502 },
    );
  }
  try {
    await ucSql(warehouseId, ddl.alterSql, {
      target: [params.catalog || catalog, params.schema, params.tableName, params.columnName]
        .filter(Boolean).map(String).join('.'),
    });
  } catch (e: any) {
    return NextResponse.json(
      { ok: false, sql: ddl.combined, stage: 'alter-table', error: e?.message || String(e), code: e?.code },
      { status: 502 },
    );
  }
  return NextResponse.json({
    ok: true,
    sql: ddl.combined,
    functionName: ddl.functionName,
    executionMs: Date.now() - started,
    executedBy: session.claims.upn,
  });
});
