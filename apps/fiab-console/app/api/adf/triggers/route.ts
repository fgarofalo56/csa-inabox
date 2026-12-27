/**
 * Triggers on the SELECTED (or deployment-default) Data Factory (factory-wide).
 * Backs the "Triggers" group in the Factory Resources navigator. Distinct from
 * /api/items/adf-pipeline/[id]/triggers which filters to a bound pipeline —
 * this lists/creates/manages every trigger in the factory.
 *
 *   GET    /api/adf/triggers              → { ok, triggers: [{name, type, runtimeState, pipelines}] }
 *   POST   /api/adf/triggers              body { name, properties }                  → upsert
 *                                         body { name, action:'start'|'stop'|'delete' } → lifecycle
 *   DELETE /api/adf/triggers?name=NAME    → delete
 *
 * Factory: the editor appends the selected factory's coords (factorySubscriptionId
 * / factoryResourceGroup / factoryName); absent → the env-pinned default. Honest
 * 503 gate when neither is configured. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withFactoryFromRequest } from '@/lib/azure/adf-factory-context';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { withAdfAccess } from '@/lib/api/adf-access';
import { changeAdfObject, deleteAdfObject, saveAdfObject, startAdfTrigger } from '@/lib/api/adf-definition-access';
import {
  adfConfigGate, listTriggers, upsertTrigger, deleteTrigger, startTrigger, stopTrigger,
  type AdfTrigger,
} from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME_RE = /^[A-Za-z0-9_-]{1,260}$/;

// WS-D2: ADF config gate normalized onto the shared gate envelope (check unchanged).
function gate() {
  const g = adfConfigGate();
  if (g) {
    return apiHonestGateError('svc-adf', {
      missing: [g.missing],
      message: `Data Factory not configured: set ${g.missing}.`,
    });
  }
  return null;
}

export const GET = withAdfAccess('read', (req: NextRequest) => withFactoryFromRequest(req, async () => {
  const g = gate(); if (g) return g;
  try {
    const triggers = (await listTriggers()).map((t) => ({
      name: t.name,
      type: t.properties?.type,
      runtimeState: t.properties?.runtimeState,
      pipelines: (t.properties?.pipelines || []).map((p) => p.pipelineReference?.referenceName).filter(Boolean),
    }));
    return NextResponse.json({ ok: true, triggers });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));

export const POST = withAdfAccess('write', async (req: NextRequest, { session, item }) => {
  const body = await req.json().catch(() => ({}));
  return withFactoryFromRequest(req, async () => {
    const g = gate(); if (g) return g;
    const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
    if (!NAME_RE.test(name)) return NextResponse.json({ ok: false, error: 'name must be 1-260 chars: letters, digits, _ or -' }, { status: 400 });
    try {
      if (body.action === 'start') {
        const denied = await startAdfTrigger(session, name, () => startTrigger(name)); if (denied) return denied;
        return NextResponse.json({ ok: true, action: 'start' }); }
      if (body.action === 'stop') { const denied = await changeAdfObject(session, 'trigger', name, () => stopTrigger(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'stop' }); }
      if (body.action === 'delete') { const denied = await deleteAdfObject(session, 'trigger', name, () => deleteTrigger(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'delete' }); }

      // Upsert. Caller may pass full `properties`; otherwise build a daily
      // ScheduleTrigger (Stopped, no pipelines wired — the operator wires a
      // pipeline reference from the pipeline editor's per-pipeline triggers UI).
      const properties: AdfTrigger['properties'] = body.properties || {
        type: 'ScheduleTrigger',
        runtimeState: 'Stopped',
        typeProperties: {
          recurrence: { frequency: 'Day', interval: 1, startTime: new Date().toISOString(), timeZone: 'UTC' },
        },
      };
      const r = await saveAdfObject(session, await item(), 'trigger', name, properties, () => upsertTrigger(name, { name, properties })); if ('denied' in r) return r.denied;
      const saved = r.saved;
      return NextResponse.json({
        ok: true,
        trigger: { name: saved.name, type: saved.properties?.type, runtimeState: saved.properties?.runtimeState },
      });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  });
});

export const DELETE = withAdfAccess('write', (req: NextRequest, { session }) => withFactoryFromRequest(req, async () => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'name query param is required' }, { status: 400 });
  try {
    const denied = await deleteAdfObject(session, 'trigger', name, () => deleteTrigger(name)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
