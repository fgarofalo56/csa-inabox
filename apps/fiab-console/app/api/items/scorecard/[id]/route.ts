/**
 * Scorecard goals + connected metrics + check-ins BFF.
 *
 * GET  /api/items/scorecard/[id]?workspaceId=...
 *        Returns scorecard metadata + goals, with each goal merged with its
 *        extended Cosmos metadata (status / owner / dueDate / connectedMetric /
 *        subGoalIds). Add `&history=<goalId>` to return that goal's check-in
 *        history instead.
 *
 * POST /api/items/scorecard/[id]?workspaceId=...
 *        Records a goal check-in: { goalId, value, status?, noteText?,
 *        goalValueDate? }. Writes the value to the live Fabric scorecard (when
 *        the scorecard is live) AND appends an immutable check-in row to Cosmos.
 *        For bundle-template scorecards the Cosmos history write still happens.
 *
 * PUT  /api/items/scorecard/[id]?workspaceId=...
 *        Upserts extended goal metadata: { goalId, status?, owner?, dueDate?,
 *        connectedMetric?, subGoalIds? } into Cosmos scorecard-goals.
 *
 * The connected-metric live value is pulled by the sibling /metric-value route
 * (aas-client → Power BI executeQueries) — Azure-native, no Fabric required.
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { getScorecard, listScorecardGoals, addScorecardGoalValue, PowerBiError } from '@/lib/azure/powerbi-client';
import {
  scorecardGoalsContainer, scorecardCheckinsContainer,
  type ScorecardGoalRecord, type ScorecardCheckIn, type ScorecardGoalStatus,
} from '@/lib/azure/cosmos-client';
import {
  isLoomContentId, cosmosIdFromLoomId, LOOM_ID_PREFIX, loadContentBackedItem,
  scorecardGoalsFromContent, scorecardMetaFromContent,
} from '../../_lib/pbi-content-fallback';
import { computeRollups } from '../rollup';
import { loadScorecardConfig, mergeConfigOntoLiveGoals } from '../config-store';
import { withSession } from '@/lib/api/route-toolkit';
import { ownAccount } from '@/lib/auth/own-account';
import type { SessionPayload } from '@/lib/auth/session';
import { denyPowerBiItem } from '../../_lib/power-bi-item-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Check-ins and goal records: people who can open (read) or edit (write) the scorecard. */
function denyScorecard(session: SessionPayload, id: string, workspaceId: string, mode: 'read' | 'write') {
  return denyPowerBiItem(session, {
    id, itemType: 'scorecard', label: 'scorecard',
    open: workspaceId ? () => getScorecard(workspaceId, id) : undefined,
  }, mode);
}

const VALID_STATUS: ScorecardGoalStatus[] = ['notStarted', 'onTrack', 'atRisk', 'behindGoal', 'aheadOfGoal', 'completed'];
function coerceStatus(v: unknown): ScorecardGoalStatus | undefined {
  return typeof v === 'string' && (VALID_STATUS as string[]).includes(v) ? (v as ScorecardGoalStatus) : undefined;
}

/** Load every extended goal record for a scorecard (single-partition query). */
async function loadGoalRecords(scorecardId: string): Promise<Map<string, ScorecardGoalRecord>> {
  const c = await scorecardGoalsContainer();
  const { resources } = await c.items
    .query<ScorecardGoalRecord>({
      query: 'SELECT * FROM c WHERE c.scorecardId = @sid',
      parameters: [{ name: '@sid', value: scorecardId }],
    }, { partitionKey: scorecardId })
    .fetchAll();
  const map = new Map<string, ScorecardGoalRecord>();
  for (const r of resources) map.set(r.goalId, r);
  return map;
}

/** Merge base goals (Fabric/bundle) with their extended Cosmos metadata. */
function mergeGoals(base: any[], records: Map<string, ScorecardGoalRecord>): any[] {
  return (base || []).map((g) => {
    const rec = g.id ? records.get(String(g.id)) : undefined;
    if (!rec) return g;
    return {
      ...g,
      status: g.status ?? rec.status,
      owner: g.owner ?? rec.owner,
      dueDate: g.dueDate ?? rec.dueDate,
      connectedMetric: rec.connectedMetric,
      subGoalIds: g.subGoalIds ?? rec.subGoalIds,
      // Surface the last live metric pull as the current value when the goal
      // has no inline current value of its own.
      currentValue: g.currentValue ?? rec.connectedMetric?.lastValue,
    };
  });
}

/**
 * Serve a Cosmos-backed scorecard.
 *
 * #2830 — null means ONLY "no such scorecard / not yours". A scorecard that has
 * been created but has no OKRs stamped into `state.content` yet is a real,
 * owned scorecard with zero goals; 404ing it was the same found-but-empty
 * conflation the report `…/pages` route had, and it put an error banner on a
 * freshly created item (`ux-baseline.md` clean-first-open). Note the metadata
 * (`id` / `displayName` / `description`) is read off the ITEM, never off the
 * content, so it is always available.
 */
async function loomScorecard(cosmosItemId: string, tenantId: string, workspaceId: string, scorecardKey: string) {
  const item = await loadContentBackedItem(cosmosItemId, 'scorecard', tenantId);
  if (!item) return null;
  const goals = scorecardGoalsFromContent(item) ?? [];
  const scorecard = scorecardMetaFromContent(item) ?? {
    id: `${LOOM_ID_PREFIX}${item.id}`,
    displayName: item.displayName,
    description: item.description,
  };
  const records = await loadGoalRecords(scorecardKey).catch(() => new Map<string, ScorecardGoalRecord>());
  return NextResponse.json({ ok: true, workspaceId, scorecard, goals: mergeGoals(goals, records) });
}

async function goalHistory(scorecardId: string, goalId: string) {
  const c = await scorecardCheckinsContainer();
  const { resources } = await c.items
    .query<ScorecardCheckIn>({
      query: 'SELECT * FROM c WHERE c.goalId = @gid AND c.scorecardId = @sid ORDER BY c.recordedAt DESC',
      parameters: [{ name: '@gid', value: goalId }, { name: '@sid', value: scorecardId }],
    }, { partitionKey: goalId })
    .fetchAll();
  return resources;
}

export const GET = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  // Azure-native DEFAULT (rel-T03/B11): workspaceId is OPTIONAL — Cosmos-backed
  // (`loom:`) scorecards + check-in history need no Power BI workspace. Only
  // the live Power BI branch below requires one.
  const workspaceId = req.nextUrl.searchParams.get('workspaceId') || '';
  const id = params.id;

  // Check-in history for a single goal.
  const historyGoal = req.nextUrl.searchParams.get('history');
  if (historyGoal) {
    const denied = await denyScorecard(session, id, workspaceId, 'read');
    if (denied) return denied;
    try {
      const checkIns = await goalHistory(id, historyGoal);
      return NextResponse.json({ ok: true, goalId: historyGoal, checkIns });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  }

  // Bundle-installed scorecard → OKR goals come from state.content.
  if (isLoomContentId(id)) {
    const resp = await loomScorecard(cosmosIdFromLoomId(id), session.claims.oid, workspaceId, id);
    if (resp) return resp;
    return NextResponse.json({ ok: false, error: 'scorecard template not found' }, { status: 404 });
  }

  // No workspace bound (default Azure-native deploy): the only live source is
  // Cosmos — try the raw id as a Cosmos-backed scorecard before failing with a
  // precise error (never "bind a Power BI workspace" as a default gate).
  if (!workspaceId) {
    const resp = await loomScorecard(id, session.claims.oid, '', id);
    if (resp) return resp;
    return NextResponse.json({ ok: false, error: 'scorecard not found in Loom (workspaceId is required only for live Power BI scorecards)' }, { status: 404 });
  }

  try {
    const [scorecard, goals, records] = await Promise.all([
      getScorecard(workspaceId, id),
      listScorecardGoals(workspaceId, id).catch(() => []),
      loadGoalRecords(id).catch(() => new Map<string, ScorecardGoalRecord>()),
    ]);
    // Overlay the Cosmos-stored rollup + status-rule config onto the live
    // Fabric goals, then run the Azure-native rollup engine so parent goals
    // roll up + every goal carries a computed status. No Fabric dependency for
    // the rollup math — it's pure BFF compute over real Cosmos config. Finally
    // merge the extended per-goal records (owner / dueDate / connectedMetric /
    // subGoalIds / status overlay) so the editor's grid shows everything.
    const cfg = await loadScorecardConfig(id, session.claims.oid);
    const computed = computeRollups(mergeConfigOntoLiveGoals(goals, cfg));
    return NextResponse.json({ ok: true, workspaceId, scorecard, goals: mergeGoals(computed, records) });
  } catch (e: any) {
    if (e instanceof PowerBiError && e.status === 404) {
      const resp = await loomScorecard(id, session.claims.oid, workspaceId, id);
      if (resp) return resp;
    }
    const status = e instanceof PowerBiError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}));

export const POST = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  // workspaceId is OPTIONAL (rel-T03/B11): the Cosmos check-in write below is
  // the source of truth and needs no Power BI workspace; the live Power BI
  // goal push only runs when a workspace is bound.
  const workspaceId = req.nextUrl.searchParams.get('workspaceId') || '';
  const body = await req.json().catch(() => ({}));
  const id = params.id;
  const goalId = String(body?.goalId || '');
  const value = Number(body?.value);
  if (!goalId || !Number.isFinite(value)) {
    return NextResponse.json({ ok: false, error: 'goalId and numeric value required' }, { status: 400 });
  }
  const denied = await denyScorecard(session, id, workspaceId, 'write');
  if (denied) return denied;
  const status = coerceStatus(body?.status);
  const note = body?.noteText ? String(body.noteText) : undefined;
  const checkInDate = body?.goalValueDate ? String(body.goalValueDate) : undefined;

  // A live Power BI scorecard takes the value first, with the caller's own
  // account: when Power BI refuses the caller, nothing is recorded in Loom either.
  let fabric: Record<string, unknown> = isLoomContentId(id)
    ? { recorded: false, reason: 'scorecard_template_not_live' }
    : { recorded: false, reason: 'no_powerbi_workspace_bound' };
  if (workspaceId && !isLoomContentId(id)) {
    try {
      const result = await addScorecardGoalValue(workspaceId, id, goalId, {
        value,
        targetValue: typeof body?.targetValue === 'number' ? body.targetValue : undefined,
        noteText: note,
        goalValueDate: checkInDate,
      });
      fabric = { recorded: true, result };
    } catch (e: any) {
      const fabricStatus = e instanceof PowerBiError ? e.status : 502;
      if (fabricStatus === 401 || fabricStatus === 403) {
        return NextResponse.json({ ok: false, error: `Power BI did not accept this check-in from your account: ${e?.message || String(e)}` }, { status: fabricStatus });
      }
      // The scorecard REST API is a preview: the check-in still goes into Loom's history.
      fabric = { recorded: false, error: e?.message || String(e), status: fabricStatus };
    }
  }

  // Record the check-in to Cosmos history (the source of truth for the
  // editor's history view — works for live Fabric scorecards AND bundle
  // templates, with no Fabric dependency).
  const checkIn: ScorecardCheckIn = {
    id: crypto.randomUUID(),
    goalId,
    scorecardId: id,
    value,
    status,
    note,
    checkInDate: checkInDate || new Date().toISOString().slice(0, 10),
    source: body?.source === 'metric' ? 'metric' : 'manual',
    recordedAt: new Date().toISOString(),
    recordedBy: session.claims.oid,
  };
  try {
    const c = await scorecardCheckinsContainer();
    await c.items.create(checkIn);
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: `failed to record check-in: ${e?.message || String(e)}` }, { status: 502 });
  }

  // If the new check-in carries a status, fold it into the goal record so the
  // grid reflects the latest band immediately.
  if (status) {
    try {
      const gc = await scorecardGoalsContainer();
      const recId = `${id}:${goalId}`;
      let rec: ScorecardGoalRecord;
      try {
        const { resource } = await gc.item(recId, id).read<ScorecardGoalRecord>();
        rec = resource || { id: recId, scorecardId: id, goalId, updatedAt: '', updatedBy: '' };
      } catch {
        rec = { id: recId, scorecardId: id, goalId, updatedAt: '', updatedBy: '' };
      }
      rec.status = status;
      rec.updatedAt = new Date().toISOString();
      rec.updatedBy = session.claims.oid;
      await gc.items.upsert(rec);
    } catch { /* status fold is best-effort; history write already succeeded */ }
  }

  return NextResponse.json({ ok: true, checkIn, fabric });
}));

export const PUT = withSession<{ id: string }>(ownAccount(async (req: NextRequest, { session, params }) => {
  const body = await req.json().catch(() => ({}));
  const id = params.id;
  const goalId = String(body?.goalId || '');
  if (!goalId) return NextResponse.json({ ok: false, error: 'goalId required' }, { status: 400 });
  const denied = await denyScorecard(session, id, req.nextUrl.searchParams.get('workspaceId') || '', 'write');
  if (denied) return denied;

  // Validate an inbound connected-metric binding (all three fields required).
  let connectedMetric: ScorecardGoalRecord['connectedMetric'];
  if (body?.connectedMetric) {
    const m = body.connectedMetric;
    if (!m.workspaceId || !m.datasetId || !m.daxExpression) {
      return NextResponse.json({ ok: false, error: 'connectedMetric requires workspaceId, datasetId, and daxExpression' }, { status: 400 });
    }
    connectedMetric = {
      workspaceId: String(m.workspaceId),
      datasetId: String(m.datasetId),
      daxExpression: String(m.daxExpression),
    };
  }

  const recId = `${id}:${goalId}`;
  try {
    const gc = await scorecardGoalsContainer();
    let rec: ScorecardGoalRecord;
    try {
      const { resource } = await gc.item(recId, id).read<ScorecardGoalRecord>();
      rec = resource || { id: recId, scorecardId: id, goalId, updatedAt: '', updatedBy: '' };
    } catch {
      rec = { id: recId, scorecardId: id, goalId, updatedAt: '', updatedBy: '' };
    }
    if (connectedMetric) rec.connectedMetric = { ...rec.connectedMetric, ...connectedMetric };
    if (body?.clearMetric === true) rec.connectedMetric = undefined;
    const status = coerceStatus(body?.status);
    if (status) rec.status = status;
    if (body?.owner !== undefined) rec.owner = body.owner ? String(body.owner) : undefined;
    if (body?.dueDate !== undefined) rec.dueDate = body.dueDate ? String(body.dueDate) : undefined;
    if (Array.isArray(body?.subGoalIds)) rec.subGoalIds = body.subGoalIds.map(String);
    rec.updatedAt = new Date().toISOString();
    rec.updatedBy = session.claims.oid;
    const { resource } = await gc.items.upsert(rec);
    return NextResponse.json({ ok: true, goal: resource });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
