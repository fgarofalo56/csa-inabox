/**
 * Triggers wired to the BOUND ADF pipeline.
 *
 *   GET  /api/items/adf-pipeline/[id]/triggers
 *        → list triggers whose properties.pipelines[] reference the bound pipeline
 *   POST /api/items/adf-pipeline/[id]/triggers
 *        body: { name, properties }          → upsert a trigger
 *        body: { name, action: 'start'|'stop'|'delete' } → lifecycle action
 *
 * `[id]` is the Loom item GUID; the Azure pipeline name is resolved from the
 * item's state.pipelineName binding. 412 when unbound. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { changeAdfObject, deleteAdfObject, saveAdfObject, startAdfTrigger } from '@/lib/api/adf-definition-access';
import {
  listTriggers, upsertTrigger, deleteTrigger, startTrigger, stopTrigger,
  type AdfTrigger,
} from '@/lib/azure/adf-client';
import { withFactoryOverride } from '@/lib/azure/adf-factory-context';
import { resolveBinding, bindingErrorResponse, bindingFactoryOverride } from '@/lib/azure/pipeline-binding';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Accept the aliased persist form ('data-pipeline') alongside the native type —
// see pipeline-binding.ts loadPipelineItem for why.
const ACCEPTED_TYPES = ['adf-pipeline', 'data-pipeline'];

export const GET = withSession<{ id: string }>(async (_req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding: Awaited<ReturnType<typeof resolveBinding>>;
  try {
    binding = await resolveBinding(id, ACCEPTED_TYPES, session.claims.oid);
  } catch (e) {
    const { status, body } = bindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const { pipelineName } = binding;
  return withFactoryOverride(bindingFactoryOverride(binding), async () => {
    try {
      const all = await listTriggers();
      const wired = all.filter((t) =>
        (t.properties?.pipelines || []).some((p) => p.pipelineReference?.referenceName === pipelineName),
      );
      return NextResponse.json({
        ok: true,
        boundTo: pipelineName,
        triggers: wired.map((t) => ({
          name: t.name,
          type: t.properties?.type,
          runtimeState: t.properties?.runtimeState,
        })),
      });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  });
});

export const POST = withSession<{ id: string }>(async (req: NextRequest, { session, params }) => {
  const { id } = params;
  let binding: Awaited<ReturnType<typeof resolveBinding>>;
  try {
    binding = await resolveBinding(id, ACCEPTED_TYPES, session.claims.oid);
  } catch (e) {
    const { status, body } = bindingErrorResponse(e);
    return NextResponse.json(body, { status });
  }
  const { pipelineName } = binding;
  const body = await req.json().catch(() => ({}));
  const name: string | undefined = body?.name;
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });

  return withFactoryOverride(bindingFactoryOverride(binding), async () => {
    try {
      if (body.action === 'start') {
        const denied = await startAdfTrigger(session, name, () => startTrigger(name)); if (denied) return denied;
        return NextResponse.json({ ok: true, action: 'start' }); }
      if (body.action === 'stop') { const denied = await changeAdfObject(session, 'trigger', name, () => stopTrigger(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'stop' }); }
      if (body.action === 'delete') { const denied = await deleteAdfObject(session, 'trigger', name, () => deleteTrigger(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'delete' }); }

      // Upsert a schedule trigger wired to the bound pipeline. Caller may pass
      // full `properties`; otherwise we build a daily ScheduleTrigger (Stopped).
      const properties: AdfTrigger['properties'] = body.properties || {
        type: 'ScheduleTrigger',
        runtimeState: 'Stopped',
        pipelines: [{ pipelineReference: { referenceName: pipelineName, type: 'PipelineReference' }, parameters: {} }],
        typeProperties: {
          recurrence: { frequency: 'Day', interval: 1, startTime: new Date().toISOString(), timeZone: 'UTC' },
        },
      };
      // Always force the pipeline reference so the trigger fires the BOUND pipeline.
      properties.pipelines = [{ pipelineReference: { referenceName: pipelineName, type: 'PipelineReference' }, parameters: (properties.pipelines?.[0]?.parameters) || {} }];
      const r = await saveAdfObject(session, binding.item, 'trigger', name, properties, () => upsertTrigger(name, { name, properties })); if ('denied' in r) return r.denied;
      const saved = r.saved;
      return NextResponse.json({ ok: true, trigger: { name: saved.name, type: saved.properties?.type, runtimeState: saved.properties?.runtimeState } });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
    }
  });
});
