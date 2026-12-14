/**
 * POST /api/items/operations-agent/[id]/run
 *
 * Run / test an operations agent. Two backends — Azure-native by DEFAULT (no
 * Microsoft Fabric, per .claude/rules/no-fabric-dependency.md):
 *
 *  1. Published Foundry agent (when deployed / opt-in): if the agent has been
 *     deployed to the Azure AI Foundry Agent Service (state.foundryAgentId) OR
 *     the caller passes { backend: 'foundry' }, run the published agent
 *     (thread → message → run → poll) and return the real per-tool run STEPS so
 *     an operator can see HOW it answered. Any Foundry failure that means "not
 *     configured / not published" falls back to the Azure-native grounded turn —
 *     the run ALWAYS works without Fabric/Foundry.
 *
 *  2. Azure-native grounded turn (DEFAULT): grounds the question on the agent's
 *     bound eventhouse. Resolves the Eventhouse item → its Azure Data Explorer
 *     (ADX) database, then runs the shared NL→KQL→execute→re-ground loop
 *     (chatGrounded, lib/azure/data-agent-client) — the model proposes KQL, the
 *     platform RUNS it read-only against ADX via lib/azure/kusto-client, and the
 *     final answer is grounded on the real rows. Reasoning uses the same AOAI
 *     deployment as cross-item Copilot (resolveAoaiTarget). Returns the grounded
 *     answer + the tools/queries it ran (with the real rows).
 *
 * Body: { question: string, history?: {role,content}[], backend?: 'foundry' }
 *
 * Honest gates (per .claude/rules/no-vaporware.md):
 *  - No AOAI deployment → 503 { notDeployed, hint }.
 *  - When the caller explicitly opted into Foundry, a non-"not-configured"
 *    Foundry error is surfaced verbatim; otherwise we silently fall back.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { loadOwnedItem } from '../../../_lib/item-crud';
import {
  chatGrounded,
  NoAoaiDeploymentError,
  type DataAgentConfig,
  type DataAgentSource,
  type ChatTurn,
} from '@/lib/azure/data-agent-client';
import {
  runAgentAndInspect,
  FoundryAgentNotConfiguredError,
  FoundryAgentError,
} from '@/lib/azure/foundry-agent-client';
import { resolveItemDatabase } from '../../../_lib/adx-item-scope';
import { isPlatformDatabase } from '@/lib/azure/kql-workspace-db';
import { resolveDataSourceItem } from '../../../_lib/adx-data-source';
import { autoBindOnOpen } from '@/lib/azure/auto-bind';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import type { WorkspaceItem } from '@/lib/types/workspace';
import { apiServerError } from '@/lib/api/respond';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ITEM_TYPE = 'operations-agent';

/**
 * Resolve the ADX (Eventhouse) database backing the agent's `eventhouse`
 * binding, server-side. The binding is an Eventhouse / KQL database item id: the
 * item must be authorized for the caller and in the agent's own workspace, and its
 * database comes from its own records (`resolveDataSourceItem`). A bare database
 * name is refused (a platform database never binds a workspace agent); an empty binding resolves the workspace database,
 * since `state.eventhouse` is user-writable. Always Azure-native - no Microsoft Fabric.
 */
async function resolveEventhouseDb(
  session: NonNullable<ReturnType<typeof getSession>>,
  binding: string,
  workspaceId: string,
): Promise<{ ok: true; database: string } | { ok: false; status: number; error: string }> {
  const b = (binding || '').trim();
  if (!b) return { ok: true, database: resolveItemDatabase({ state: {}, workspaceId }) };
  if (isPlatformDatabase(b)) {
    return { ok: false, status: 409, error: `The eventhouse binding "${b}" is a platform database, not one of this workspace's KQL items. Pick a KQL database or eventhouse item.` };
  }
  let r = await resolveDataSourceItem(session, b, { workspaceId });
  if (!r.ok && r.unbound) {
    // The eventhouse has no database recorded (created before binding existed,
    // or its create-time bind did not finish). Binding is the platform's job
    // (auto-bind-by-default): bind it now - the same bind a create runs, which
    // records the receipt server-side - and resolve again from that record.
    // Provisioning is a write: only a caller with a write role on the eventhouse
    // may trigger it. A reader gets an honest answer instead.
    const noWrite = await authorizeItemWorkspace(session, {
      workspaceId: r.unbound.workspaceId,
      itemId: r.unbound.id,
      itemType: r.unbound.itemType,
      notFound: 'data source item not found',
    });
    if (noWrite) {
      return {
        ok: false,
        status: 409,
        error: `Data source item "${b}" has no database yet. A run by someone with edit access to it can provision one.`,
      };
    }
    const bound = await autoBindOnOpen(r.unbound);
    if (bound.outcome.status === 'bound') {
      r = await resolveDataSourceItem(session, b, { workspaceId });
    } else {
      const why = 'reason' in bound.outcome ? bound.outcome.reason : 'no backing service claims this item type';
      return {
        ok: false,
        status: 409,
        error: `Data source item "${b}" has no database recorded for it, and binding one now did not complete (${bound.outcome.status}: ${why}).`,
      };
    }
  }
  if (r.ok) return { ok: true, database: r.database };
  return { ok: false, status: r.status, error: r.error };
}

/**
 * Build the grounded-run config from the ops-agent state. The bound eventhouse
 * becomes a live, executable KQL source (ADX) so answers are grounded on real
 * telemetry rows. The system prompt is the agent's instructions.
 */
function buildConfig(state: Record<string, unknown>, eventhouseDb: string, eventhouseBinding: string): DataAgentConfig {
  const sources: DataAgentSource[] = [];
  if (eventhouseBinding) {
    sources.push({
      id: `eventhouse:${eventhouseBinding}`,
      type: 'kql',
      name: eventhouseDb,
      description: 'Real-time operational telemetry (Eventhouse / Azure Data Explorer) this agent monitors — query recent signals, thresholds, and anomalies here.',
      instructions: '## When asked about\nQuery the most recent operational signals. Alert-worthy thresholds and anomalies live in this Eventhouse.',
    });
  }
  const instructions =
    (typeof state.systemPrompt === 'string' && state.systemPrompt.trim())
      ? state.systemPrompt.trim()
      : 'You monitor real-time operational signals and trigger actions when thresholds are breached.';
  return { instructions, description: 'CSA Loom operations agent', sources };
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const { id } = params;
  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: 'invalid JSON body' }, { status: 400 }); }
  const question = String(body?.question || '').trim();
  if (!question) return NextResponse.json({ ok: false, error: 'question required' }, { status: 400 });
  const history: ChatTurn[] = Array.isArray(body?.history)
    ? body.history.filter((h: any) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string').slice(-10)
    : [];

  let item: WorkspaceItem | null;
  try {
    item = await loadOwnedItem(id, ITEM_TYPE, session.claims.oid);
  } catch (e: any) {
    return apiServerError(e, 'cosmos error');
  }
  if (!item) return NextResponse.json({ ok: false, error: 'operations-agent item not found' }, { status: 404 });

  const state = (item.state || {}) as Record<string, unknown>;
  const deployedAgent = typeof state.foundryAgentId === 'string' ? state.foundryAgentId.trim() : '';
  const explicitFoundry = body?.backend === 'foundry';

  // ── 1) Published Foundry agent (when deployed / opt-in) ──
  if (deployedAgent) {
    try {
      const insp = await runAgentAndInspect(deployedAgent, question);
      return NextResponse.json({
        ok: true,
        backend: 'foundry-published',
        answer: insp.answer,
        steps: insp.steps,
        runId: insp.runId,
        threadId: insp.threadId,
        status: insp.status,
        usage: insp.usage,
        lastError: insp.lastError,
      });
    } catch (e: any) {
      const notPublished =
        e instanceof FoundryAgentNotConfiguredError ||
        (e instanceof FoundryAgentError && e.status === 404);
      if (!notPublished && explicitFoundry) {
        // Caller explicitly asked for Foundry — surface the real error.
        const status = e instanceof FoundryAgentError ? (e.status || 502) : 502;
        return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
      }
      // Otherwise fall through to the Azure-native grounded turn (no Fabric dep).
    }
  }

  // ── 2) Azure-native grounded turn (DEFAULT) ──
  const eventhouse = typeof state.eventhouse === 'string' ? state.eventhouse.trim() : '';
  const bound = eventhouse ? await resolveEventhouseDb(session, eventhouse, item.workspaceId) : { ok: true as const, database: resolveItemDatabase(item) as string };
  if (!bound.ok) return NextResponse.json({ ok: false, error: bound.error, needsRepick: bound.status === 409 ? true : undefined }, { status: bound.status });
  const db = bound.database;
  const cfg = buildConfig(state, db, eventhouse);
  try {
    const ans = await chatGrounded(cfg, history, question);
    return NextResponse.json({ ok: true, backend: 'azure-native-grounded', boundEventhouseDb: eventhouse ? db : undefined, ...ans });
  } catch (e: any) {
    if (e instanceof NoAoaiDeploymentError) {
      return NextResponse.json({
        ok: false,
        notDeployed: true,
        error: e.message,
        hint: 'Open the AI Foundry hub editor → "Quota + usage" → Deploy gpt-4o-mini (or set LOOM_AOAI_ENDPOINT + LOOM_AOAI_DEPLOYMENT). The operations-agent run loop reuses the same AOAI deployment as cross-item Copilot. No Microsoft Fabric required.',
      }, { status: 503 });
    }
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
