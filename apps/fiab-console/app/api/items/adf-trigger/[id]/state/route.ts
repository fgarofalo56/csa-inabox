/**
 * POST /api/items/adf-trigger/[id]/state
 *   body: { action: 'start' | 'stop' }
 *   — start or stop the trigger.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withAdfAccess } from '@/lib/api/adf-access';
import { changeAdfObject, startAdfTrigger } from '@/lib/api/adf-definition-access';
import { startTrigger, stopTrigger } from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withAdfAccess<{ id: string }>('write', async (req: NextRequest, { session, params }) => {
  const body = await req.json().catch(() => ({}));
  const action = body?.action;
  if (action !== 'start' && action !== 'stop') {
    return NextResponse.json({ error: 'action must be "start" or "stop"' }, { status: 400 });
  }
  try {
    if (action === 'start') {
      const denied = await startAdfTrigger(session, params.id, () => startTrigger(params.id)); if (denied) return denied;
    } else {
      const denied = await changeAdfObject(session, 'trigger', params.id, () => stopTrigger(params.id)); if (denied) return denied;
    }
    return NextResponse.json({ ok: true, action });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
