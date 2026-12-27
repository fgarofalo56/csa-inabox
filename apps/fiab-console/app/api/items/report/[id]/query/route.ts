/**
 * POST /api/items/report/[id]/query
 *
 * Executes a report visual against the data source that backs this report and
 * returns the result rows. Used by the Loom-native report renderer and the
 * Visual Designer in ReportLikeEditor / ReportEditor to populate every visual
 * — no Fabric capacity required (no-fabric-dependency.md).
 *
 * This route is a THIN DISPATCHER (rel-T64): it validates the session, resolves
 * the report's data source → backend (Azure-native default), and delegates to the
 * per-backend executor. The heavy lifting lives in reusable lib modules:
 *   • lib/report/query-projection.ts — resolved model → single-FROM wells→SQL
 *     projection (shared with the /script-visual route);
 *   • lib/report/transform-fold.ts   — Power Query "Transform data" fold + the
 *     per-table Import/Dual connection Delta-cache read;
 *   • lib/report/executors/{powerbi,loom-native,connection,aas}.ts — one executor
 *     per dispatch backend. The request/response contract, gating, and every real
 *     backend call are unchanged from the original monolithic route.
 *
 * FOUR execution backends are dispatched:
 *
 *   1. Power BI executeQueries (opt-in)
 *      Body: { workspaceId, datasetId, dax }
 *      Reached ONLY when a Power BI workspace + dataset are bound
 *      (`NEXT_PUBLIC_LOOM_BI_BACKEND=powerbi`), so it is never on the default
 *      no-Fabric path. → lib/report/executors/powerbi.ts
 *
 *   2. Azure Analysis Services (advanced / back-compat)
 *      Body: { query } | { visual } | { filters }
 *      DAX from `body.query` (raw) or `buildDaxFromVisual(body.visual)`; the
 *      structured Filters pane is appended via `wrapDaxWithFilters`
 *      (CALCULATETABLE) — the user never types DAX. → lib/report/executors/aas.ts
 *
 *   3. Loom-native SQL over Synapse (Azure-native DEFAULT — report-designer v2)
 *      Body: { visual, filters }
 *      The field wells compile into a parameterized `SELECT … GROUP BY` and the
 *      structured filters into a `WHERE`/`HAVING`; the query runs through the
 *      query-acceleration orchestrator (accel → cache → serverless Synapse). REAL
 *      aggregated rows, NO AAS / Power BI / Fabric, no mock (no-vaporware.md).
 *      Identifiers are whitelisted from the resolved model and bracket-quoted;
 *      values bind as TDS parameters (injection-safe).
 *      → lib/report/executors/loom-native.ts (projection + transform-fold libs)
 *
 *   4. Get Data (a connection / file-backed source)
 *      Body: { visual, filters }
 *      The resolver wired a REAL Azure data-plane `ConnectionExecutor`
 *      (azure-sql / synapse / databricks / postgres / cosmos / serverless
 *      OPENROWSET). → lib/report/executors/connection.ts
 *
 * When no data source is configured the resolver returns an honest 412 gate
 * naming the exact remediation ("pick a data source", or the precise AAS /
 * Synapse env var) — never a silent empty result.
 *
 * 200 OK → { ok: true, rows, sql | daxQuery }
 * 412    → { ok: false, code: 'unbound', error } (honest, actionable)
 * 4xx/5xx → { ok: false, error, status? }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { AasError, type DaxVisual } from '@/lib/azure/aas-client';
import { loadModelItem } from '@/lib/azure/model-binding';
import {
  resolveReportModel,
  type ResolvedReportModel,
} from '@/lib/azure/report-model-resolver';
import {
  type ReportFilterInput,
  type DrillState,
  type ScalarParamBinding,
  type VisualCompileOptions,
} from '@/lib/azure/wells-to-sql';
import {
  isLoomContentId,
  cosmosIdFromLoomId,
  loadContentBackedItem,
} from '../../../_lib/pbi-content-fallback';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { normalizeAccessMode } from '@/lib/azure/sql-access-mode';
import { resolveUserRead } from '@/lib/azure/user-pool-registry';
import { executePowerBiQueryPath } from '@/lib/report/executors/powerbi';
import { executeAasQueryPath } from '@/lib/report/executors/aas';
import {
  executeLoomNativeQueryPath,
  type UserExecutionContext,
} from '@/lib/report/executors/loom-native';
import { executeConnectionQueryPath } from '@/lib/report/executors/connection';
import { parseAsOf, isLive, TimeMachineError } from '@/lib/time-machine/time-machine';
import { runtimeFlag } from '@/lib/admin/runtime-flags';
import { runGovernedMetricQuery } from '@/lib/metrics/run';
import { METRIC_ENGINES, type MetricEngine, type MetricFilter } from '@/lib/metrics/metric-compiler';
import { ownStoreResponse } from '@/lib/api/loom-own-store-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface QueryRequest {
  // Path 1 — Power BI Visual Designer path (opt-in)
  workspaceId?: string;
  datasetId?: string;
  dax?: string;
  // Path 2 — AAS (legacy single-field + rich field wells from the designer)
  query?: string;
  visual?: DaxVisual & Record<string, unknown>;
  // Paths 2 + 3 — structured Filters-pane predicates (report/page/visual scope,
  // already merged by the designer). Compiled to a DAX CALCULATETABLE (AAS) or a
  // SQL WHERE/HAVING (loom-native) server-side — the user never types DAX/SQL.
  filters?: ReportFilterInput[];
  // Wave-8 interactivity (additive; undefined ⇒ byte-identical compile):
  //   • `drill` — the in-visual drill state (active hierarchy level + ancestor
  //     path) so the loom-native compiler truncates the GROUP BY + adds the path
  //     WHERE, re-querying REAL Synapse rows for the sub-level.
  //   • `whatIf` — bound numeric what-if values flowed into the value aggregates.
  // Forwarded straight to `buildSqlFromVisual`'s 4th options arg.
  drill?: DrillState;
  whatIf?: ScalarParamBinding[];
  /** WS-10.3 Time-Machine — view this visual AS OF a point in time (ISO / v:<n>). */
  asOf?: string;
  // N15 — a visual bound to a GOVERNED METRIC (headless metrics layer). When
  // `metric` is set the visual resolves through the SAME native compiler + execute
  // path as POST /api/metrics/query and the Copilot NL2SQL grounding, so a KPI
  // card / matrix returns the identical governed number ("one metric everywhere").
  metric?: string;
  metricDimensions?: string[];
  metricFilters?: MetricFilter[];
  metricGrain?: string;
  metricEngine?: string;
}

export const POST = withSession(async (req: NextRequest, { session, params }) => {
  const body = (await req.json().catch(() => ({}))) as QueryRequest;
  const filters = Array.isArray(body.filters) ? body.filters : undefined;

  // WS-10.3 Time-Machine — resolve the ONE asOf. Live ⇒ unchanged (byte-identical).
  // A non-live asOf over a report resolves through the report's Delta/lakehouse
  // source's native time-travel; until the in-report Delta-AS-OF accel path is
  // wired + E2E-verified, a non-live asOf is an HONEST gate naming the real as-of
  // path rather than silently returning LIVE rows labelled "as of T"
  // (no-vaporware.md). Malformed ⇒ 400.
  let asOf;
  try {
    asOf = parseAsOf(body.asOf ?? null);
  } catch (e) {
    if (e instanceof TimeMachineError) return NextResponse.json({ ok: false, error: e.message, code: 'bad_asof' }, { status: 400 });
    throw e;
  }
  if (!isLive(asOf)) {
    return NextResponse.json(
      {
        ok: false,
        code: 'time_travel_report',
        error:
          'Viewing a report as of a past time resolves through its Delta/lakehouse source. Query the bound ontology object or the lakehouse/warehouse source as of this time (they resolve the asOf natively), or enable the Databricks SQL accel engine (LOOM_REPORT_ACCEL_URL) for in-report Delta AS OF.',
      },
      { status: 412 },
    );
  }
  // Wave-8 interactivity compile options (drill + what-if). Structured + bounded
  // by the wells-to-sql compiler; undefined ⇒ the pre-Wave-8 compile (no change).
  const compileOpts: VisualCompileOptions | undefined =
    body.drill || (Array.isArray(body.whatIf) && body.whatIf.length)
      ? { ...(body.drill ? { drill: body.drill } : {}), ...(Array.isArray(body.whatIf) ? { whatIf: body.whatIf } : {}) }
      : undefined;

  // ------------------------------------------------------------------
  // N15 — governed metric-backed visual (headless metrics layer, CONSUMER 1).
  // Resolves through runGovernedMetricQuery — the SAME native compiler + execute
  // path POST /api/metrics/query uses — so this visual's number matches the API
  // and the Copilot. FLAG0-gated (default-on); OFF falls through to the normal
  // field-wells path below (byte-identical pre-N15 behaviour).
  // ------------------------------------------------------------------
  const metricRef = typeof body.metric === 'string' ? body.metric.trim() : '';
  if (metricRef && (await runtimeFlag('n15-metrics-layer', { default: true }))) {
    const engine: MetricEngine | undefined =
      typeof body.metricEngine === 'string' && (METRIC_ENGINES as readonly string[]).includes(body.metricEngine)
        ? (body.metricEngine as MetricEngine)
        : undefined;
    const outcome = await runGovernedMetricQuery(
      {
        oid: session.claims.oid,
        who: session.claims.upn || session.claims.oid,
        tenantId: session.claims.tid || session.claims.oid,
        tenantAdmin: isTenantAdmin(session),
      },
      {
        metric: metricRef,
        dimensions: Array.isArray(body.metricDimensions) ? body.metricDimensions : undefined,
        filters: Array.isArray(body.metricFilters) ? body.metricFilters : undefined,
        grain: typeof body.metricGrain === 'string' ? body.metricGrain : undefined,
        engine,
      },
    );
    if (!outcome.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.missing ? { missing: outcome.missing } : {}),
        },
        { status: outcome.status },
      );
    }
    return NextResponse.json({
      ok: true,
      rows: outcome.result.rows,
      columns: outcome.result.columns,
      sql: outcome.result.sql,
      metric: outcome.result.metric,
      engine: outcome.result.engine,
      cached: outcome.result.cached,
    });
  }

  // ------------------------------------------------------------------
  // Path 1 — Power BI executeQueries (opt-in Visual Designer path)
  // ------------------------------------------------------------------
  const workspaceId = body.workspaceId?.trim();
  const datasetId = body.datasetId?.trim();
  const dax = body.dax?.trim();
  if (workspaceId && datasetId && dax) {
    return executePowerBiQueryPath(workspaceId, datasetId, dax, filters);
  }

  // ------------------------------------------------------------------
  // Load the report item (loom: content id OR plain Cosmos id), owner-checked.
  // ------------------------------------------------------------------
  const id = params.id;
  const rawQuery: string = (body?.query || '').toString().trim();

  let item: WorkspaceItem | null;
  if (isLoomContentId(id)) {
    item = await loadContentBackedItem(cosmosIdFromLoomId(id), 'report', session.claims.oid);
    if (!item) {
      return NextResponse.json({ ok: false, error: 'report template not found' }, { status: 404 });
    }
  } else {
    item = await loadModelItem(id, 'report', session.claims.oid);
    if (!item) {
      return NextResponse.json({ ok: false, error: 'report item not found' }, { status: 404 });
    }
  }

  // ------------------------------------------------------------------
  // Resolve the report's DATA SOURCE → backend (Azure-native default). This is
  // the one place the sourcing logic lives; the route just dispatches.
  // ------------------------------------------------------------------
  let resolved: ResolvedReportModel;
  try {
    resolved = await resolveReportModel(item, session.claims.oid);
  } catch (e: any) {
    const own = ownStoreResponse(e); if (own) return own;
    const status = e instanceof AasError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e), status }, { status });
  }

  // Honest gate — name the exact remediation ("pick a data source", or the
  // precise AAS / Synapse env var), never a silent empty result.
  if (resolved.backend === 'unbound') {
    return NextResponse.json(
      { ok: false, code: 'unbound', error: resolved.gate.error },
      { status: 412 },
    );
  }

  // ------------------------------------------------------------------
  // EH-P1-OBO (#1800) — per-user data-access mode. Default 'service' is
  // byte-identical to before. When this report was explicitly switched to
  // "user's identity" (item.state.accessMode === 'user'), resolve the caller's
  // delegated token for the resolved backend's audience via user-pool-registry
  // and execute the visual query AS THE USER:
  //   • loom-native / connection → the Azure-SQL delegated token ('sql' kind);
  //     the connection executor further honest-gates connTypes / transforms that
  //     can't run under a delegated identity (only entra-mi Synapse can).
  //   • aas → the Azure Analysis Services delegated token ('aas' kind); the XMLA
  //     query runs under the user's identity.
  //   • no delegated token → honest 403 gate naming the missing consent (NEVER a
  //     silent downgrade to the service UAMI).
  // ------------------------------------------------------------------
  const accessMode = normalizeAccessMode((item.state as Record<string, unknown> | undefined)?.accessMode);
  let userExec: UserExecutionContext | undefined;
  if (accessMode === 'user') {
    const kind = resolved.backend === 'aas' ? 'aas' : 'sql';
    const resolution = await resolveUserRead('user', kind, { oid: session.claims.oid });
    if (resolution.mode === 'gate') {
      return NextResponse.json(resolution.body, { status: resolution.status });
    }
    if (resolution.mode === 'user') {
      userExec = { token: resolution.token, oid: session.claims.oid };
    }
  }

  // ------------------------------------------------------------------
  // Path 3 — Loom-native SQL over Synapse (Azure-native DEFAULT)
  // ------------------------------------------------------------------
  if (resolved.backend === 'loom-native') {
    return executeLoomNativeQueryPath(item, resolved, body.visual, filters, compileOpts, userExec);
  }

  // ------------------------------------------------------------------
  // Path 4 — Get Data (a connection / file-backed report source, Azure-native).
  // ------------------------------------------------------------------
  if (resolved.backend === 'connection') {
    return executeConnectionQueryPath(item, resolved, body.visual, filters, userExec);
  }

  // ------------------------------------------------------------------
  // Path 2 — Azure Analysis Services (advanced / back-compat)
  // ------------------------------------------------------------------
  return executeAasQueryPath(session, resolved, rawQuery, body.visual, filters, userExec);
});
