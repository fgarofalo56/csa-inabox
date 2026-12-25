/**
 * AI Foundry Agents — get + delete a single agent by name.
 *
 *   GET    /api/foundry/agents/{name}  → { ok, agent }  (404 → { ok:false } 404)
 *   DELETE /api/foundry/agents/{name}  → { ok: true }
 *
 * Real Foundry Agent Service REST (lib/azure/foundry-agent-client). Honest gate
 * (HTTP 501, code:'not_configured') when LOOM_FOUNDRY_PROJECT_ENDPOINT isn't set.
 * See .claude/rules/no-vaporware.md.
 */
import { NextRequest, NextResponse } from 'next/server';
import { denyMlObject, mlRef } from '@/lib/api/ml-object-access';
import { forgetObject } from '@/lib/azure/created-objects';
import {
  getAgent,
  deleteAgent,
  getProjectId,
  FoundryAgentNotConfiguredError,
  FoundryAgentError,
} from '@/lib/azure/foundry-agent-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(e: any): NextResponse {
  if (e instanceof FoundryAgentNotConfiguredError) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: e.message, hint: e.hint, missing: 'LOOM_FOUNDRY_PROJECT_ENDPOINT' },
      { status: 501 },
    );
  }
  const status = e instanceof FoundryAgentError ? e.status : 502;
  return NextResponse.json({ ok: false, error: e?.message || String(e), body: e?.body }, { status });
}

export const GET = withSession<{ name: string }>(async (_req: NextRequest, { session, params }) => {
  const { name } = params;
  if (!name) return NextResponse.json({ ok: false, error: 'agent name required' }, { status: 400 });
  try {
    const projectId = getProjectId();
    const agent = await getAgent(projectId, name);
    if (!agent) return NextResponse.json({ ok: false, error: `agent "${name}" not found` }, { status: 404 });
    return NextResponse.json({ ok: true, agent });
  } catch (e: any) {
    return errorResponse(e);
  }
});

export const DELETE = withSession<{ name: string }>(async (_req: NextRequest, { session, params }) => {
  const { name } = params;
  if (!name) return NextResponse.json({ ok: false, error: 'agent name required' }, { status: 400 });
  try {
    const projectId = getProjectId();
    const denied = await denyMlObject(session, 'foundry-agent', name);
    if (denied) return denied;
    await deleteAgent(projectId, name);
    await forgetObject(mlRef('foundry-agent', name));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return errorResponse(e);
  }
});
