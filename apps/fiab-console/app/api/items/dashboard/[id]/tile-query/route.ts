/**
 * POST /api/items/dashboard/[id]/tile-query
 *
 * Executes a single dashboard tile's query on demand and returns tabular
 * { columns, rows }. Three tile kinds, each on a REAL Azure backend
 * (no-vaporware.md) — Azure-native by default (no-fabric-dependency.md):
 *
 *   kind=streaming-adx | kusto  → Azure Data Explorer (ADX) Kusto query.
 *     Pure Azure-native; works with NO Power BI / Fabric workspace. This is the
 *     default streaming-tile backend (Event Hub events land in an ADX table via
 *     a data connection; the tile queries that table).
 *
 *   kind=dax                    → DAX EVALUATE statement. Backend dispatch:
 *     - LOOM_SEMANTIC_BACKEND=analysis-services → Azure Analysis Services XMLA
 *       (`*.asazure.*` host) — Azure-native, no Power BI workspace required.
 *     - otherwise → Power BI REST executeDatasetQueries (opt-in Fabric-family
 *       path; requires a Power BI group + dataset the user explicitly selected).
 *
 *   nlPrompt set (any DAX kind) → Copilot edge: resolveAoaiTarget() → AOAI
 *     chat-completions generates the DAX first (same pattern as the KQL
 *     queryset assist edge), then the generated DAX runs on the dispatched
 *     backend. Returns `generatedQuery` so the UI can show + edit it.
 *
 * Every unconfigured backend surfaces an HONEST gate (`code` + `hint` + exact
 * env var) instead of erroring — the editor renders a Fluent MessageBar.
 *
 * AUTHORIZATION (GHSA-hf73-rp4q-66pf) — this handler consumed `[id]` and ran no
 * item-level check. It is the one route in this family that check-route-guards
 * never even ASKED about: the file matched GUARD_SIGNAL_RE on
 * `session.claims.oid` / `tenantScopeId(session)` inside `recordQueryRun` — the
 * FinOps ATTRIBUTION fields, never a check — so the handler read as guarded and
 * its allowlist entry was never consulted. That is the presence-vs-enforcement
 * weakness the checker's own header documents, hit again on a live route.
 *
 * What it cost: `[id]` is the cost-attribution key (`itemId` / `dashboardId` on
 * every recorded run), so any signed-in caller could bill their own ad-hoc ADX /
 * DAX query against another tenant's dashboard in the per-dashboard rollup.
 *
 * `authorizeItemWorkspace`, not `withWorkspaceOwner`: `[id]` is legitimately a
 * RAW Power BI dashboard GUID on the opt-in path (no Loom item behind it), and
 * `loadOwnedItem` renders "no item" as 404. `allowReadRoles` because running a
 * tile's query is what VIEWING the dashboard does.
 *
 * DATABASE (#5614): an ADX tile runs against the database resolved from the
 * dashboard item (or one bound to its workspace); the request's `database` is
 * only admitted through `scopeAdxDatabase`, and the query text may not name
 * another database. The Power BI `workspaceId`/`datasetId` still come from
 * the body on the opt-in DAX path; that is a separate surface.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { tenantScopeId } from '@/lib/auth/session';
import { withSession } from '@/lib/api/route-toolkit';
import { ownAccount } from '@/lib/auth/own-account';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import { enforceRateLimit } from '@/lib/azure/rate-limiter';
import { recordQueryRun } from '@/lib/finops/query-run';
import {
  executeDatasetQueries,
  PowerBiError,
  powerbiConfigGate,
} from '@/lib/azure/powerbi-client';
import { executeQuery, KustoError, kustoConfigGate } from '@/lib/azure/kusto-client';
import { executeDax, AasError, aasConfigGate, resolveAasTarget } from '@/lib/azure/aas-client';
import { NoAoaiDeploymentError } from '@/lib/azure/copilot-orchestrator';
import { aoaiChat } from '@/lib/azure/aoai-chat-client';
import { isGovCloud } from '@/lib/azure/cloud-endpoints';
import { denyOwnDax, denyTileDax } from '@/lib/api/own-dax';
import { readDashboardOverlay } from '@/lib/azure/dashboard-overlay-store';
import { scopeRequestedDatabase, refuseOtherDatabaseKql } from '../../../_lib/adx-item-db';
import { guardAdxItemRequest } from '../../../_lib/adx-item-scope';

type TileKind = 'dax' | 'kusto' | 'streaming-adx';
const MAX_ROWS = 1_000;

/** NL → DAX via the Loom AOAI deployment. Returns the generated DAX (no fences). */
async function generateDax(nlPrompt: string, datasetSchema: string): Promise<string> {
  const schemaSection = datasetSchema.trim()
    ? `\n\nThe semantic model exposes these tables/columns (ground your DAX in them, do not invent names):\n${datasetSchema}`
    : '';
  const messages = [
    {
      role: 'system' as const,
      content:
        'You are a DAX query expert for Power BI / Analysis Services tabular models. ' +
        'Given a natural-language question, generate a SINGLE runnable DAX query for the ' +
        'EVALUATE statement. Return ONLY the DAX — no markdown fences, no explanation, no ' +
        'leading language tag. The query MUST start with EVALUATE (you may precede it with ' +
        'DEFINE MEASURE blocks).' +
        schemaSection,
    },
    { role: 'user' as const, content: nlPrompt },
  ];
  const raw = await aoaiChat({ messages, maxCompletionTokens: 1200, temperature: 0.1 });
  return raw.replace(/^\s*```[a-zA-Z0-9_+-]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
}

/** Normalize Power BI executeQueries rows (array of objects) to columns + rows. */
function shapePbiResult(resp: Awaited<ReturnType<typeof executeDatasetQueries>>): { columns: string[]; rows: unknown[][] } {
  const table = resp?.results?.[0]?.tables?.[0];
  const objRows = table?.rows ?? [];
  if (objRows.length === 0) return { columns: [], rows: [] };
  const columns = Object.keys(objRows[0]);
  const rows = objRows.slice(0, MAX_ROWS).map((o) => columns.map((c) => o[c]));
  return { columns, rows };
}

const onAnalysisServices = (): boolean => (process.env.LOOM_SEMANTIC_BACKEND || '').toLowerCase() === 'analysis-services';

export const POST = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  const limited = await enforceRateLimit(session, 'query');
  if (limited) return limited;
  const dashboardId = params.id;

  const denied = await authorizeItemWorkspace(session, {
    workspaceId: null,
    itemId: dashboardId,
    itemType: 'dashboard',
    allowReadRoles: true,
    notFound: 'dashboard not found',
    // Power BI runs the DAX with the caller's own account; Analysis Services and
    // Azure Data Explorer run it with Loom's, for a dashboard item.
    powerBiId: !onAnalysisServices(),
  });
  if (denied) return denied;

  const body = await req.json().catch(() => ({}));
  const kind = body?.kind as TileKind | undefined;
  if (!kind || !['dax', 'kusto', 'streaming-adx'].includes(kind)) {
    return NextResponse.json({ ok: false, error: 'kind must be dax | kusto | streaming-adx' }, { status: 400 });
  }
  const nlPrompt = String(body?.nlPrompt || '').trim();
  let query = String(body?.query || '').trim();
  /** Tile the run belongs to — carried into the FOCUS per-dashboard rollup. */
  const tileId = String(body?.tileId || '').trim() || undefined;
  const started = Date.now();

  // ---- DAX (Q&A or pinned-measure) ----
  if (kind === 'dax') {
    let generatedQuery: string | undefined;
    if (onAnalysisServices()) {
      // The caller also decides what the assistant writes, so that counts as their own DAX.
      const refused = nlPrompt
        ? await denyOwnDax(session)
        : query ? await denyTileDax(session, query, await readDashboardOverlay(dashboardId)) : null;
      if (refused) return refused;
    }
    if (nlPrompt) {
      try {
        generatedQuery = await generateDax(nlPrompt, String(body?.datasetSchema || ''));
        query = generatedQuery;
      } catch (e: any) {
        const code = e instanceof NoAoaiDeploymentError ? 'no_aoai' : 'aoai_error';
        return NextResponse.json(
          {
            ok: false,
            code,
            error: e?.message || String(e),
            hint:
              'Copilot → DAX needs an Azure OpenAI deployment. Set LOOM_AOAI_ENDPOINT + ' +
              'LOOM_AOAI_DEPLOYMENT (deploy the AI Foundry project — ' +
              'platform/fiab/bicep/modules/ai/foundry-project.bicep, agentFoundryEnabled=true). ' +
              'You can still type DAX manually and Run.',
          },
          { status: 503 },
        );
      }
    }
    if (!query) return NextResponse.json({ ok: false, error: 'query (or nlPrompt) is required for dax tiles' }, { status: 400 });

    if (onAnalysisServices()) {
      // Azure-native DAX path (no Power BI workspace required).
      const gate = aasConfigGate();
      if (gate) {
        return NextResponse.json({ ok: false, code: 'aas_gate', error: `AAS not configured: ${gate.missing}`, hint: gate.reason }, { status: 503 });
      }
      try {
        const { server, model } = resolveAasTarget();
        const r = await executeDax(server, model, query);
        // B-N19e — per-DASHBOARD cost attribution (this tile's run).
        void recordQueryRun({
          tenantId: tenantScopeId(session), userOid: session.claims.oid, userName: session.claims.upn,
          engine: 'aas-dax', statement: query, durationMs: r.executionMs ?? (Date.now() - started),
          rowCount: r.rowCount, itemId: dashboardId, itemType: 'dashboard',
          dashboardId, dashboardTile: tileId, resourceId: `${server}/${model}`,
        });
        return NextResponse.json({ ok: true, columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, executionMs: r.executionMs, generatedQuery });
      } catch (e: any) {
        const status = e instanceof AasError ? e.status : 502;
        return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
      }
    }

    // Power BI REST DAX path (opt-in Fabric-family; user-selected dataset).
    const workspaceId = String(body?.workspaceId || '').trim();
    const datasetId = String(body?.datasetId || '').trim();
    const pbiGate = powerbiConfigGate();
    if (pbiGate) {
      return NextResponse.json({ ok: false, code: 'pbi_gate', error: pbiGate.detail, hint: `Set ${pbiGate.missing}, or set LOOM_SEMANTIC_BACKEND=analysis-services + LOOM_AAS_SERVER to run DAX on Azure Analysis Services instead.` }, { status: 503 });
    }
    if (isGovCloud()) {
      // Power BI US Gov has limited executeQueries parity — steer to ADX / AAS.
      return NextResponse.json(
        {
          ok: false,
          code: 'pbi_gov_unsupported',
          error: 'Power BI executeQueries (DAX) is not reliably available on Power BI US Gov.',
          hint: 'Use a Streaming (ADX/KQL) tile, or set LOOM_SEMANTIC_BACKEND=analysis-services + LOOM_AAS_SERVER to run DAX on Azure Analysis Services (asazure.usgovcloudapi.net).',
        },
        { status: 503 },
      );
    }
    if (!workspaceId || !datasetId) {
      return NextResponse.json({ ok: false, error: 'workspaceId and datasetId are required for Power BI dax tiles' }, { status: 400 });
    }
    try {
      const resp = await executeDatasetQueries(workspaceId, datasetId, query);
      const { columns, rows } = shapePbiResult(resp);
      return NextResponse.json({ ok: true, columns, rows, rowCount: rows.length, truncated: rows.length >= MAX_ROWS, executionMs: Date.now() - started, generatedQuery });
    } catch (e: any) {
      const status = e instanceof PowerBiError ? e.status : 502;
      return NextResponse.json({ ok: false, error: e?.message || String(e), generatedQuery }, { status });
    }
  }

  // ---- ADX / KQL (streaming + ad-hoc) ----
  if (!query) return NextResponse.json({ ok: false, error: 'query is required' }, { status: 400 });
  const gate = kustoConfigGate();
  if (gate) {
    return NextResponse.json(
      { ok: false, code: 'kusto_gate', error: `ADX not configured: ${gate.missing}`, hint: 'Set LOOM_KUSTO_CLUSTER_URI to the Azure Data Explorer cluster URI that ingests your Event Hub / streaming data.' },
      { status: 503 },
    );
  }
  // #5614: an ADX tile runs against the dashboard ITEM's database (or one bound
  // to its workspace), never a free body value; its text may not name another.
  const scopedGuard = await guardAdxItemRequest({
    itemId: dashboardId, itemType: 'dashboard', notFound: 'dashboard not found',
    allowReadRoles: true
  });
  if (scopedGuard.res) return scopedGuard.res;
  const scopedDb = await scopeRequestedDatabase(scopedGuard.ctx, body?.database);
  if (scopedDb.res) return scopedDb.res;
  const scoped = { ctx: scopedGuard.ctx, database: scopedDb.database };
  const database: string = scoped.database;
  const other = refuseOtherDatabaseKql(query, database);
  if (other) return other;
  try {
    const r = await executeQuery(database, query);
    // B-N19e — per-DASHBOARD cost attribution for the Azure-native (ADX) tile
    // path. The Power BI DAX branch above is the OPT-IN Fabric-family
    // alternative: its spend is billed to the Power BI capacity, not to the
    // Loom Azure subscriptions Cost Management meters, so it is deliberately
    // NOT recorded here rather than attributed against a resource type that
    // never carried it.
    void recordQueryRun({
      tenantId: tenantScopeId(session), userOid: session.claims.oid, userName: session.claims.upn,
      engine: 'adx', statement: query, durationMs: r.executionMs ?? (Date.now() - started),
      rowCount: r.rowCount, itemId: dashboardId, itemType: 'dashboard',
      dashboardId, dashboardTile: tileId, resourceId: database,
    });
    return NextResponse.json({ ok: true, columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, executionMs: r.executionMs, visualization: r.visualization });
  } catch (e: any) {
    const status = e instanceof KustoError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}));
