/**
 * Notebook Copilot edges (F21) — inline cell code-assist for the Synapse
 * Notebook editor, powered by the SAME Loom build-assist AOAI deployment the
 * cross-item Copilot uses (resolveAoaiTarget). NO Fabric Copilot dependency:
 * the chat model is the AI Foundry project (`aifndry-loom-<location>`, `chat`
 * deployment) already provisioned by platform/fiab/bicep/modules/ai/
 * foundry-project.bicep and wired into admin-plane/main.bicep as
 * LOOM_AOAI_ENDPOINT + LOOM_AOAI_DEPLOYMENT.
 *
 * Three modes, all grounded in the T2 lakehouse schema context (bronze/silver/
 * gold ADLS containers + Synapse serverless databases) plus the current cell:
 *   - generate : NL description → runnable PySpark / Spark SQL / SparkR cell
 *   - explain  : a grounded plain-English description of the cell
 *   - fix      : a corrected cell given its error traceback
 *
 * Real backend (per no-vaporware.md): every call hits AOAI chat-completions
 * with an AAD bearer token (cognitiveservices scope) — no mocks, no canned
 * strings. When AOAI is not configured the route returns an honest 503
 * `code:'no_aoai'` gate naming the exact env vars to set; the editor surfaces
 * it in a Fluent MessageBar and stays fully functional for Livy run + save.
 *
 * Azure-native by default (per no-fabric-dependency.md): works with
 * LOOM_DEFAULT_FABRIC_WORKSPACE unset. No Fabric / Power BI host is contacted.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { getLivySession } from '@/lib/azure/synapse-dev-client';
import { mayUseNotebookSession, savedSparkSession } from '@/lib/notebook/run-ownership';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import type { SessionPayload } from '@/lib/auth/session';
import { authorizeItemWorkspace } from '@/lib/auth/workspace-guard';
import {
  resolveAoaiTarget,
  NoAoaiDeploymentError,
} from '@/lib/azure/copilot-orchestrator';
import { loadTenantCopilotConfig } from '@/lib/azure/copilot-config-store';
import { aoaiChat } from '@/lib/azure/aoai-chat-client';
import type { TenantCopilotConfig } from '@/lib/types/copilot-config';
import { serverlessTarget, executeQuery } from '@/lib/azure/synapse-sql-client';
import { buildAssistMessages, type InCellMode } from '@/lib/copilot/notebook-tools';
import { itemsContainer } from '@/lib/azure/cosmos-client';
import { getLastLivyError } from '@/lib/azure/synapse-livy-client';
import { withSession } from '@/lib/api/route-toolkit';

type AssistMode = InCellMode; // 'generate' | 'explain' | 'fix' | 'comments' | 'optimize'
const ASSIST_MODES: AssistMode[] = ['generate', 'explain', 'fix', 'comments', 'optimize'];

// ---------- T2 lakehouse schema grounding (soft-fail, never blocks) ----------
/** SQL in a serverless database by name is for a tenant admin, and so are the names. */
async function buildServerSchemaContext(session: SessionPayload): Promise<string> {
  const parts: string[] = [];
  const bronze = process.env.LOOM_BRONZE_URL;
  const silver = process.env.LOOM_SILVER_URL;
  const gold = process.env.LOOM_GOLD_URL;
  if (bronze) parts.push(`Bronze ADLS container: ${bronze}`);
  if (silver) parts.push(`Silver ADLS container: ${silver}`);
  if (gold) parts.push(`Gold ADLS container: ${gold}`);

  if (process.env.LOOM_SYNAPSE_WORKSPACE && isTenantAdmin(session)) {
    try {
      const r = await executeQuery(
        serverlessTarget('master'),
        'SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name',
      );
      const dbs = r.rows.map((row: unknown[]) => String(row[0])).filter(Boolean);
      if (dbs.length) parts.push(`Synapse Serverless databases: ${dbs.join(', ')}`);
    } catch {
      /* serverless pool cold / not granted — schema context is optional */
    }
  }
  return parts.join('\n');
}

// ---------- Per-mode messages: shared with the in-cell popover ----------
// buildAssistMessages lives in lib/copilot/notebook-tools.ts so the client and
// this route stay aligned from one canonical source (no duplicated prompts).

/**
 * Pull the real last error for this notebook's live Spark session from Livy.
 * Loads the notebook item (Cosmos) to read state.sparkSession {pool,id}, then
 * asks Livy for the most recent error statement. Soft-fails to '' so /fix can
 * return an honest "run the cell first" gate instead of throwing. Azure-native:
 * Synapse Livy is the default backend; no Fabric workspace is required.
 */
async function liveLivyErrorText(session: SessionPayload, notebookId: string, workspaceId: string): Promise<string> {
  if (!workspaceId) return '';
  try {
    const items = await itemsContainer();
    const { resource } = await items.item(notebookId, workspaceId).read<any>();
    const state = resource?.state || {};
    const spark = savedSparkSession(session, state);
    const pool = typeof spark?.pool === 'string' ? spark.pool : '';
    const sid = typeof spark?.id === 'number' ? spark.id : Number(spark?.id);
    if (!pool || !Number.isFinite(sid) || sid <= 0) return '';
    // An error message quotes data, so only the user's own session is read.
    if (!mayUseNotebookSession(session, state, pool, sid, await getLivySession(pool, sid))) return '';
    const e = await getLastLivyError(pool, sid);
    if (!e) return '';
    return [e.ename, e.evalue, ...(e.traceback ?? [])].filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {

  const body = await req.json().catch(() => ({}));
  const mode = body?.mode as AssistMode | undefined;
  if (!mode || !ASSIST_MODES.includes(mode)) {
    return NextResponse.json(
      { ok: false, error: `mode must be one of: ${ASSIST_MODES.join(' | ')}` },
      { status: 400 },
    );
  }
  const lang = String(body?.lang || 'pyspark');
  const source = String(body?.source || '');
  const prompt = String(body?.prompt || '');
  let errorText = String(body?.errorText || '');
  const workspaceId = String(body?.workspaceId || '');
  // #2941 — was `workspaceId && assertOwner(...)`: owner-only (404'd a tenant
  // admin / shared member) AND skippable by omitting the body field. Now the
  // canonical ladder, with the workspace resolved from the notebook item when
  // the field is absent. Write-scoped: this assist can read the live Livy
  // session's last error for the notebook, so it is not a public read surface.
  {
    const denied = await authorizeItemWorkspace(session, {
      workspaceId, itemId: params.id, itemType: 'notebook',
      notFound: 'notebook not found',
    });
    if (denied) return denied;
  }
  const runtime = String(body?.runtime || '');

  if (mode === 'generate' && !prompt.trim() && !source.trim()) {
    return NextResponse.json(
      { ok: false, error: 'prompt or source is required for generate mode' },
      { status: 400 },
    );
  }
  // explain/fix/comments/optimize all operate on the current cell's source.
  if (mode !== 'generate' && !source.trim()) {
    return NextResponse.json(
      { ok: false, error: `source is required for ${mode} mode` },
      { status: 400 },
    );
  }
  if (mode === 'fix' && !errorText.trim()) {
    // The client passes the cell's cached error when present; when it's empty
    // (cold-loaded notebook), pull the REAL last error from the live Livy
    // session for this notebook (Azure-native Synapse Spark, no Fabric needed).
    const notebookId = params.id;
    errorText = await liveLivyErrorText(session, notebookId, workspaceId);
    if (!errorText.trim()) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'No error to fix — run the cell first so the Spark (Livy) session has a recent error, ' +
            'or include the error text.',
        },
        { status: 400 },
      );
    }
  }

  // Resolve AOAI target — same resolution order as the cross-item Copilot.
  // Honor the admin-picked tenant Copilot deployment (Admin → Tenant settings →
  // Copilot & Agents) so the in-cell Copilot works in tenant-config-only
  // deployments where LOOM_AOAI_ENDPOINT is unset.
  let tenantConfig: TenantCopilotConfig | null = null;
  let aoaiTarget;
  try {
    tenantConfig = await loadTenantCopilotConfig(session.claims.oid).catch(() => null);
    // Pre-resolve to surface the honest 503 no_aoai gate before we build the
    // request; the resolved target is passed to aoaiChat below so it does NOT
    // re-resolve (one Foundry lookup per call).
    aoaiTarget = await resolveAoaiTarget(tenantConfig);
  } catch (e: any) {
    const hint =
      e instanceof NoAoaiDeploymentError
        ? e.message
        : 'AOAI not configured: set LOOM_AOAI_ENDPOINT and LOOM_AOAI_DEPLOYMENT ' +
          '(deploy the AI Foundry project — platform/fiab/bicep/modules/ai/foundry-project.bicep, ' +
          'agentFoundryEnabled=true — which wires them into admin-plane/main.bicep).';
    return NextResponse.json(
      { ok: false, code: 'no_aoai', error: e?.message || String(e), hint },
      { status: 503 },
    );
  }

  // Build schema context: client hint (open notebook / attached pool) + server
  // T2 grounding (bronze/silver/gold + serverless databases). Both soft-fail.
  const clientSchema = String(body?.schemaContext || '');
  const serverSchema = await buildServerSchemaContext(session).catch(() => '');
  const schema = [clientSchema, serverSchema].filter(Boolean).join('\n');

  const messages = buildAssistMessages(mode, lang, source, prompt, errorText, schema, runtime);

  try {
    // Unified AOAI client: same target resolution (tenant cfg → LOOM_AOAI_*
    // env → Foundry discovery), same max_completion_tokens cap (2048), same
    // temperature (0.2) with the temperature-only retry for reasoning models,
    // and a cogScope bearer token that is Commercial- AND Gov-correct.
    const raw = await aoaiChat({
      messages,
      maxCompletionTokens: 2048,
      temperature: 0.2,
      cfg: tenantConfig,
      target: aoaiTarget,
    });
    // Strip any stray ```lang fences the model may add despite instructions.
    const result = raw
      .replace(/^\s*```[a-zA-Z0-9_+-]*\s*\n?/, '')
      .replace(/\n?```\s*$/, '')
      .trim();
    return NextResponse.json({ ok: true, result, mode });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
