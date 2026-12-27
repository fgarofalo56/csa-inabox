/**
 * GET /api/items/scorecard/[id]/metric-value?goalId=&workspaceId=
 *
 * Pulls the LIVE current value for a scorecard goal's connected metric. The
 * goal must first be bound via PUT /api/items/scorecard/[id]:
 *   - Power BI / AAS binding:  connectedMetric: { workspaceId, datasetId, daxExpression }
 *   - Loom-native (DEFAULT, no-fabric-dependency): connectedMetric: { sqlQuery, database? }
 *
 * Execution is Azure-native. The Loom-native path (no PBI/Fabric/AAS) runs a
 * single read-only scalar SELECT against Synapse serverless — the SAME engine
 * the paginated-report renderer + loom-native dax-query use. A tenant admin's
 * request runs it in the bound database; anyone else needs access to the
 * scorecard item, and the query reads the files of the lakehouses in its
 * workspace, as in the serverless SQL pool editor. The Power BI path
 * (executeQueries) is kept for when a real dataset is bound. Neither requires a
 * Fabric capacity.
 *
 * On a successful pull the goal record's connectedMetric.lastValue /
 * lastRefreshed are persisted so the grid shows the freshest value on reload.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withSession } from '@/lib/api/route-toolkit';
import { ownAccount } from '@/lib/auth/own-account';
import { denyPowerBiItem } from '../../../_lib/power-bi-item-access';
import { getScorecard } from '@/lib/azure/powerbi-client';
import { scorecardGoalsContainer, type ScorecardGoalRecord } from '@/lib/azure/cosmos-client';
import { evaluateDaxScalar, AasError } from '@/lib/azure/aas-client';
import { executeQuery, serverlessTarget } from '@/lib/azure/synapse-sql-client';
import { readOnlySelect } from '@/lib/thread/sql-guard';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { cosmosIdFromLoomId } from '@/app/api/items/_lib/loom-content-id';
import { itemSqlSurface, runOverWorkspaceLakehouses } from '@/app/api/items/synapse-serverless-sql-pool/_lib/reader-run';
import type { WorkspaceItem } from '@/lib/types/workspace';
import type { SessionPayload } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Loom-native scalar: run a single read-only SELECT on Synapse serverless and
 * return the first row's first numeric column. No Power BI / Fabric / AAS.
 * Throws an Error with an actionable message on a bad query / non-numeric result
 * (surfaced verbatim as an honest gate).
 */
async function evaluateLoomNativeScalar(sqlQuery: string, database: string | undefined, readerItem: WorkspaceItem | null, session: SessionPayload): Promise<number | null> {
  const guard = readOnlySelect(sqlQuery);
  if (!guard.ok) throw new Error(`Loom-native metric query is not a valid read-only SELECT: ${guard.error}`);
  let res: Awaited<ReturnType<typeof executeQuery>>;
  if (readerItem) {
    const run = await runOverWorkspaceLakehouses(guard.sql, readerItem, session, itemSqlSurface('this scorecard'), 30_000);
    if ('refused' in run) throw new EndpointRefusedError(run.refused.error, run.refused.status);
    res = run.result;
  } else {
    res = await executeQuery(serverlessTarget((database || 'master').trim() || 'master'), guard.sql, 30_000);
  }
  const row = res.rows?.[0];
  if (!row) return null;
  const raw = (row as unknown[])[0];
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (Number.isNaN(n)) throw new Error(`Loom-native metric query returned a non-numeric value (${String(raw)}).`);
  return n;
}

export const GET = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  const goalId = req.nextUrl.searchParams.get('goalId');
  if (!goalId) return NextResponse.json({ ok: false, error: 'goalId required' }, { status: 400 });

  const workspaceId = req.nextUrl.searchParams.get('workspaceId') || '';
  const denied = await denyPowerBiItem(session, {
    id, itemType: 'scorecard', label: 'scorecard',
    open: workspaceId ? () => getScorecard(workspaceId, id) : undefined,
  }, 'read');
  if (denied) return denied;

  // Load the goal's connected-metric binding.
  const recId = `${id}:${goalId}`;
  let rec: ScorecardGoalRecord | undefined;
  let gc;
  try {
    gc = await scorecardGoalsContainer();
    const { resource } = await gc.item(recId, id).read<ScorecardGoalRecord>();
    rec = resource || undefined;
  } catch (e: any) {
    // A 404 from Cosmos read surfaces as a thrown error in some SDK versions;
    // treat "not found" as an unbound goal below rather than a hard failure.
    if (e?.code !== 404) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  }

  if (!rec?.connectedMetric) {
    return NextResponse.json({
      ok: false,
      code: 'not_bound',
      error: 'This goal has no connected metric. Bind a Loom-native SQL metric (sqlQuery) or a Power BI / AAS DAX measure first (Bind metric).',
    }, { status: 404 });
  }

  // Loom-native default (no-fabric-dependency): when the binding carries a
  // `sqlQuery` and NO Power BI dataset binding, evaluate over Synapse serverless
  // instead of hard-requiring Power BI. A binding with workspaceId+datasetId still
  // takes the Power BI path below.
  const cm = rec.connectedMetric as typeof rec.connectedMetric & { sqlQuery?: string; database?: string };
  const isLoomNative = typeof cm.sqlQuery === 'string' && cm.sqlQuery.trim().length > 0
    && !(cm.workspaceId && cm.datasetId);

  // The scorecard item a caller who is not a tenant admin has access to.
  let readerItem: WorkspaceItem | null = null;
  if (isLoomNative && !isTenantAdmin(session)) {
    readerItem = await loadOwnedItem(cosmosIdFromLoomId(id), 'scorecard', session.claims.oid);
    if (!readerItem) return NextResponse.json({ ok: false, code: 'not_found', error: 'Scorecard not found, or you do not have edit rights on it.' }, { status: 404 });
  }

  try {
    const value = isLoomNative
      ? await evaluateLoomNativeScalar(cm.sqlQuery as string, cm.database, readerItem, session)
      : await evaluateDaxScalar(rec.connectedMetric);
    const refreshedAt = new Date().toISOString();
    // Persist the freshest value onto the goal record (best-effort).
    try {
      rec.connectedMetric = { ...rec.connectedMetric, lastValue: value ?? undefined, lastRefreshed: refreshedAt };
      rec.updatedAt = refreshedAt;
      rec.updatedBy = session.claims.oid;
      await gc!.items.upsert(rec);
    } catch { /* persistence is best-effort; the live value is still returned */ }
    return NextResponse.json({ ok: true, value, refreshedAt });
  } catch (e: any) {
    if (e instanceof EndpointRefusedError) {
      return NextResponse.json({ ok: false, error: e.message, code: e.code }, { status: e.status });
    }
    if (e instanceof AasError) {
      return NextResponse.json({
        ok: false,
        error: e.message,
        code: e.code,
        remediation: e.remediation,
      }, { status: e.status });
    }
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
