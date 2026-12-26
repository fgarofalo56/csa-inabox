/**
 * POST /api/items/paginated-report/[id]/render
 *
 * Renders a Loom-native paginated report (RDL) — the Azure-native DEFAULT
 * backend (no Microsoft Fabric / Power BI workspace required).
 *
 * Body:
 *   {
 *     rdl?: string,                     // changed definition (needs edit access)
 *     params?: Record<string,string[]>, // { State: ['WA'] }
 *     page?: number,                    // 1-based page, default 1
 *     run?: boolean,                    // false → return param schema only
 *     workspaceId?: string,             // opt-in Power BI backend only
 *     reportId?: string, datasetId?: string,
 *   }
 *
 * `[id]` is a saved item that the caller can open. Who may run which data source of
 * the report is in `lib/api/paginated-report-access`.
 *
 * RDL source precedence: body.rdl → item.state.rdlXml (Cosmos) → opt-in Power BI
 * (LOOM_PAGINATED_REPORT_BACKEND=powerbi|fabric + workspace/report). Datasets
 * execute against Synapse Serverless SQL by default, Azure Analysis Services for
 * `asazure://` sources, or Power BI executeQueries on the opt-in path.
 *
 * Returns RdlRenderResult JSON, or a structured honest gate ({ ok:false, error,
 * hint }) when no definition exists or the Azure backend isn't provisioned.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { apiError } from '@/lib/api/respond';
import { denyReportSource } from '@/lib/api/paginated-report-access';
import { resolveItemAccessByOid } from '@/lib/auth/item-access';
import { renderPaginatedReport, RdlRenderError, RdlSourceRefused } from '@/lib/azure/paginated-report-renderer';
import { PowerBiError } from '@/lib/azure/powerbi-client';
import { AasError } from '@/lib/azure/aas-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const bodyRdl = typeof body?.rdl === 'string' ? body.rdl.trim() : '';
  const userParams = (body?.params && typeof body.params === 'object') ? (body.params as Record<string, string[]>) : {};
  const page = parseInt(String(body?.page ?? '1'), 10) || 1;
  const run = body?.run !== false;
  const workspaceId = typeof body?.workspaceId === 'string' ? body.workspaceId.trim() : '';
  const reportId = typeof body?.reportId === 'string' ? body.reportId.trim() : '';
  const datasetId = typeof body?.datasetId === 'string' ? body.datasetId.trim() : '';

  try {
    const access = await resolveItemAccessByOid(session, params.id, 'paginated-report');
    if (!access) return apiError('No saved paginated report you can open has this id. Save the report first, or ask its owner for access.', 404, { code: 'not_found' });
    // Default Azure-native source: the Loom item's stored RDL definition.
    const { item } = access;
    const storedRdl = typeof item.state?.rdlXml === 'string' ? item.state.rdlXml.trim() : '';
    const reportName = item.displayName || '';
    const ownRdl = !!bodyRdl && bodyRdl !== storedRdl;
    if (ownRdl && !access.canWrite) {
      return apiError('You can open this report but not change it, so only its saved definition can be rendered. Ask its owner for edit rights.', 403, { code: 'read_only' });
    }

    const result = await renderPaginatedReport({
      rdlXml: bodyRdl || storedRdl || undefined,
      source: bodyRdl ? 'import' : 'item',
      reportName,
      userParams,
      page,
      run,
      pbiWorkspaceId: workspaceId || undefined,
      pbiReportId: reportId || undefined,
      pbiDatasetId: datasetId || undefined,
      denySource: denyReportSource(session, ownRdl || !storedRdl ? null : item),
    });
    return NextResponse.json(result);
  } catch (e: any) {
    if (e instanceof RdlSourceRefused) return e.response as NextResponse;
    if (e instanceof RdlRenderError) {
      return NextResponse.json({ ok: false, error: e.message, hint: e.hint }, { status: e.status });
    }
    if (e instanceof PowerBiError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status });
    }
    if (e instanceof AasError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status ?? 502 });
    }
    // Honest Azure infra gate (e.g. "Missing env var: LOOM_SYNAPSE_WORKSPACE").
    const msg = e?.message || String(e);
    if (/Missing env var/i.test(msg)) {
      return NextResponse.json({
        ok: false,
        error: msg,
        hint: 'The Azure-native renderer executes RDL datasets against Synapse Serverless SQL. '
          + 'Set LOOM_SYNAPSE_WORKSPACE (and deploy the Synapse workspace) to enable rendering.',
      }, { status: 409 });
    }
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
});
