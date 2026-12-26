/**
 * GET  /api/items/copilot-studio-knowledge?envId=&agentId=  — list knowledge sources
 * POST /api/items/copilot-studio-knowledge                  — add (body: { envId, agentId, type, name?, uri? })
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  listKnowledgeSources, addKnowledgeSource,
  type KnowledgeSourceType,
} from '@/lib/azure/copilot-studio-client';
import { copilotStudioErrorEnvelope } from '@/lib/azure/copilot-studio-error';
import { withSession } from '@/lib/api/route-toolkit';
import { withAgent } from '@/lib/api/power-platform-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function handleErr(e: any) {
  const { status, body } = copilotStudioErrorEnvelope(e);
  return NextResponse.json(body, { status });
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const { searchParams } = new URL(req.url);
  const envId = searchParams.get('envId');
  const agentId = searchParams.get('agentId');
  if (!envId || !agentId) return NextResponse.json({ ok: false, error: 'envId and agentId are required' }, { status: 400 });
  try {
    const knowledge = await withAgent(session, envId, agentId, 'read', () => listKnowledgeSources(envId, agentId));
    return NextResponse.json({ ok: true, knowledge });
  } catch (e: any) { return handleErr(e); }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const body = await req.json().catch(() => ({}));
  if (!body?.envId || !body?.agentId) return NextResponse.json({ ok: false, error: 'envId and agentId are required' }, { status: 400 });
  if (!body?.type) return NextResponse.json({ ok: false, error: 'type is required' }, { status: 400 });
  try {
    const ks = await withAgent(session, String(body.envId), String(body.agentId), 'write', () => addKnowledgeSource(String(body.envId), String(body.agentId), {
      type: body.type as KnowledgeSourceType,
      name: body.name,
      uri: body.uri,
    }));
    return NextResponse.json({ ok: true, knowledge: ks });
  } catch (e: any) { return handleErr(e); }
});
