/**
 * POST /api/marketplace/sharing/query
 *   Run a read-only SQL statement against the Databricks SQL warehouse — the
 *   in-Loom "Explore / Query" path for a SUBSCRIBED Delta Share's mounted
 *   read-only Unity Catalog catalog (and any other read against the warehouse).
 *
 *   Body: { catalog, schema?, table?, sql? }
 *     - When `sql` is provided, it is run verbatim (after a SELECT-only guard).
 *       Only a tenant admin can send it. Everyone else reads the catalogs of
 *       subscribed shares, by name.
 *     - When `sql` is omitted, a safe default preview is run:
 *         SHOW SCHEMAS IN `catalog`        (when no schema given)
 *         SHOW TABLES IN `catalog`.`schema`(when a schema is given)
 *         SELECT * FROM … LIMIT 100        (when a schema and a table are given)
 *
 *   The `catalog` / `schema` are also passed to the warehouse as the statement's
 *   default namespace so an unqualified table name resolves inside the
 *   subscribed catalog.
 *
 * Session-guarded (withSession, route-toolkit). Returns the structured { ok, data, error }
 * shape. When no Databricks workspace is bound (LOOM_DATABRICKS_HOSTNAME unset)
 * it returns 503 { ok:false, gate:true, missing }. The SQL warehouse itself is
 * produced by the Console (#3744); when that production FAILS the response
 * carries the classified cause (permission / network / quota / unknown).
 *
 * No-fabric-dependency: the Databricks SQL warehouse is an Azure Databricks /
 * Unity Catalog resource, not a Microsoft Fabric one — gating on it is a
 * legitimate Azure infra gate, not a Fabric dependency.
 */
import { NextRequest, NextResponse } from 'next/server';
import type { SessionPayload } from '@/lib/auth/session';
import {
  runWarehouseStatement,
  warehouseConfigGate,
} from '@/lib/azure/databricks-client';
import {
  WarehouseResolutionError,
  warehouseErrorBody,
  warehouseErrorStatus,
} from '@/lib/azure/databricks-sql-warehouse';
import { withSession } from '@/lib/api/route-toolkit';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { denyWarehouseUse } from '@/lib/api/databricks-access';
import { listCatalogs } from '@/lib/azure/unity-catalog-client';
import { isShareCatalog, resolveShareHost, sharingErrorResponse } from '../_lib';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * SELECT-only guard. A subscribed Delta Share catalog is read-only at the
 * Unity Catalog level (DDL/DML would be rejected by Databricks anyway), but we
 * reject obvious mutating statements up front so a typo can't even be attempted
 * and the error is a clear, friendly one. SELECT / WITH / SHOW / DESCRIBE /
 * DESC / EXPLAIN / VALUES / TABLE are allowed.
 */
const READ_ONLY_LEADING = /^(SELECT|WITH|SHOW|DESCRIBE|DESC|EXPLAIN|VALUES|TABLE)\b/i;
const MUTATING = /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|REPLACE|REFRESH|COPY|OPTIMIZE|VACUUM|ANALYZE|MSCK|SET|RESET|USE|CALL)\b/i;

/** A refusal, or null when `session` may read this catalog here, with this statement. */
async function denyShareQuery(session: SessionPayload, catalog: string, sql: string, warehouseId?: string): Promise<NextResponse | null> {
  if (!requireTenantAdmin(session)) return null;
  if (sql) {
    return requireTenantAdmin(session, {
      reason: 'Only a tenant admin can write their own SQL here.',
      remediation: 'Choose a table to preview it, or run the SQL in a Databricks SQL warehouse item.',
    });
  }
  // The workspace that runs the SQL, not the first registered one: the same name can be another catalog there.
  const host = await resolveShareHost(process.env.LOOM_DATABRICKS_HOSTNAME);
  const shared = (await listCatalogs(host)).some((c) => c.name.toLowerCase() === catalog.toLowerCase() && isShareCatalog(c));
  if (!shared) {
    return requireTenantAdmin(session, {
      reason: `The catalog "${catalog}" does not come from a subscribed share, so only a tenant admin can read it here.`,
      remediation: 'Choose a subscribed share, or ask a tenant admin.',
    });
  }
  return warehouseId ? denyWarehouseUse(session, warehouseId) : null;
}

/** Strip leading line (`--`) and block (`/* *\/`) comments so the guard reads
 *  the first real keyword rather than a comment. */
function stripLeadingComments(sql: string): string {
  let s = sql;
  let prev: string;
  do {
    prev = s;
    s = s.trimStart();
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl === -1 ? '' : s.slice(nl + 1);
    } else if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end === -1 ? '' : s.slice(end + 2);
    }
  } while (s !== prev);
  return s.trimStart();
}

function isReadOnly(sql: string): boolean {
  const body = stripLeadingComments(sql);
  if (!READ_ONLY_LEADING.test(body)) return false;
  // A leading SELECT/WITH/SHOW is necessary but not sufficient — also reject a
  // statement that smuggles a mutating verb (e.g. a multi-statement batch).
  if (MUTATING.test(body)) return false;
  return true;
}

export const POST = withSession(async (req: NextRequest, { session }) => {

  // Honest gate FIRST — before we touch the body. Only the Databricks WORKSPACE
  // can be missing: the SQL warehouse is produced by the Console (#3744).
  const gate = warehouseConfigGate(req.nextUrl.searchParams.get('warehouseId'));
  if (gate) {
    return NextResponse.json(
      {
        ok: false,
        gate: true,
        code: 'not_configured',
        missing: gate.missing,
        error:
          `Databricks workspace not configured. Set ${gate.missing} on the Loom ` +
          `Console; the Console then creates or adopts the 'loom-default' SQL warehouse ` +
          `used to query subscribed Delta Share catalogs.`,
      },
      { status: 503 },
    );
  }

  let body: { catalog?: string; schema?: string; table?: string; sql?: string; warehouseId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 });
  }

  const catalog = String(body?.catalog || '').trim();
  const schema = String(body?.schema || '').trim();
  const table = String(body?.table || '').trim();
  const rawSql = typeof body?.sql === 'string' ? body.sql.trim() : '';
  const warehouseId = (body?.warehouseId || req.nextUrl.searchParams.get('warehouseId') || '').trim() || undefined;

  if (!catalog) {
    return NextResponse.json({ ok: false, error: 'catalog is required' }, { status: 400 });
  }
  try {
    const denied = await denyShareQuery(session, catalog, rawSql, warehouseId);
    if (denied) return denied;
  } catch (e) {
    return sharingErrorResponse(e);
  }

  // Resolve the statement: explicit SQL (read-only-guarded) OR a safe default
  // catalog/schema browse. Identifiers are backtick-escaped (doubled internal
  // backticks) so a catalog/schema name with special characters can't break out.
  const bt = (id: string) => `\`${id.replace(/`/g, '``')}\``;
  let sql: string;
  if (rawSql) {
    if (!isReadOnly(rawSql)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'Only read-only statements are allowed here (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN). ' +
            'A subscribed Delta Share catalog is read-only.',
        },
        { status: 400 },
      );
    }
    sql = rawSql;
  } else if (schema && table) {
    sql = `SELECT * FROM ${bt(catalog)}.${bt(schema)}.${bt(table)} LIMIT 100`;
  } else if (schema) {
    sql = `SHOW TABLES IN ${bt(catalog)}.${bt(schema)}`;
  } else {
    sql = `SHOW SCHEMAS IN ${bt(catalog)}`;
  }

  try {
    const result = await runWarehouseStatement(sql, {
      warehouseId,
      // Default namespace so an unqualified `SELECT * FROM tbl` resolves inside
      // the subscribed catalog/schema. Only set when this is a user SELECT —
      // SHOW … IN already fully-qualifies.
      ...(rawSql && catalog ? { catalog } : {}),
      ...(rawSql && schema ? { schema } : {}),
    });
    return NextResponse.json({
      ok: true,
      data: {
        sql,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        executionMs: result.executionMs,
      },
    });
  } catch (e: any) {
    // #3744 — the platform warehouse could not be produced. Classified, never
    // reported as "not configured" unless no workspace is bound at all.
    if (e instanceof WarehouseResolutionError) {
      return NextResponse.json(
        { ...warehouseErrorBody(e), gate: true },
        { status: warehouseErrorStatus(e) },
      );
    }
    // A Databricks statement error (FAILED / syntax / permission) — surface its
    // message + error_code verbatim so the analyst can fix the query.
    return NextResponse.json(
      { ok: false, error: String(e?.message || e), code: e?.code },
      { status: typeof e?.status === 'number' ? e.status : 400 },
    );
  }
});
