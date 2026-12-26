/**
 * POST /api/items/copilot-studio-agent/[id]/directline-token
 *   Mints a single-conversation Direct Line token for the agent's test chat.
 *   Returns 424 with an honest infra-gate message when no Direct Line secret
 *   is configured for this agent in this environment (LOOM_COPILOT_DIRECTLINE_SECRET_<ENV>_<AGENT>).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getAgent, getDirectLineToken } from '@/lib/azure/copilot-studio-client';
import { withSession } from '@/lib/api/route-toolkit';
import { withAgent } from '@/lib/api/power-platform-access';
import { copilotStudioErrorEnvelope } from '@/lib/azure/copilot-studio-error';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const envId = req.nextUrl.searchParams.get('envId');
  if (!envId) return NextResponse.json({ ok: false, error: 'envId is required' }, { status: 400 });
  try {
    // The token comes from the channel's own secret, so the caller must be able to read the agent first.
    await withAgent(session, envId, params.id, 'read', () => getAgent(envId, params.id));
    const tok = await getDirectLineToken(envId, params.id);
    return NextResponse.json({ ok: true, ...tok });
  } catch (e: any) {
    const { status, body: envelope } = copilotStudioErrorEnvelope(e);
    return NextResponse.json(envelope, { status });
  }
});
