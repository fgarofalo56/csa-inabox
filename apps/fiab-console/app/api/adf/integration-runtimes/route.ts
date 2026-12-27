/**
 * Integration runtimes on the SELECTED (or deployment-default) Data Factory (the
 * Manage hub).
 *
 *   GET    /api/adf/integration-runtimes            → { ok, runtimes: [{...ir, state}] }
 *          (each IR enriched with its live state via getStatus)
 *   POST   /api/adf/integration-runtimes
 *          body { name, properties }                → upsert (Managed | SelfHosted)
 *          body { name, action: 'start'|'stop' }    → lifecycle (SelfHosted node set)
 *          body { name, action: 'authKeys' }        → Self-Hosted install (auth) keys
 *   DELETE /api/adf/integration-runtimes?name=NAME → delete
 *
 * Factory: the editor appends the selected factory's coords (factorySubscriptionId
 * / factoryResourceGroup / factoryName); absent → the env-pinned default. Honest
 * 503 gate when neither is configured. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withFactoryFromRequest } from '@/lib/azure/adf-factory-context';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { denyAdfAccess, withAdfAccess } from '@/lib/api/adf-access';
import { changeAdfObject, deleteAdfObject, saveAdfRuntime } from '@/lib/api/adf-definition-access';
import {
  adfConfigGate,
  listIntegrationRuntimes, getIntegrationRuntimeStatus, upsertIntegrationRuntime,
  startIntegrationRuntime, stopIntegrationRuntime, deleteIntegrationRuntime,
  listIntegrationRuntimeAuthKeys,
  type AdfIntegrationRuntime,
} from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME_RE = /^[A-Za-z0-9_]{1,260}$/;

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
    const irs = await listIntegrationRuntimes();
    // Enrich with live state. getStatus per IR is best-effort — a failing
    // status probe must not blank the whole list.
    const runtimes = await Promise.all(
      irs.map(async (ir) => {
        let state: string | undefined;
        try {
          const st = await getIntegrationRuntimeStatus(ir.name);
          state = st.properties?.state;
        } catch { /* leave state undefined */ }
        return {
          name: ir.name,
          type: ir.properties?.type,
          description: ir.properties?.description,
          state,
        };
      }),
    );
    return NextResponse.json({ ok: true, runtimes });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));

export const POST = withAdfAccess('write', async (req: NextRequest, { session, item }) => {
  const body = await req.json().catch(() => ({}));
  if (body?.action === 'authKeys') {
    const denied = await denyAdfAccess(req, session, 'admin');
    if (denied) return denied;
  }
  return withFactoryFromRequest(req, async () => {
    const g = gate(); if (g) return g;
    const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
    if (!NAME_RE.test(name)) return NextResponse.json({ ok: false, error: 'name must be 1-260 chars: letters, digits, _' }, { status: 400 });

    try {
      if (body.action === 'start') { const denied = await changeAdfObject(session, 'runtime', name, () => startIntegrationRuntime(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'start' }); }
      if (body.action === 'stop') { const denied = await changeAdfObject(session, 'runtime', name, () => stopIntegrationRuntime(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'stop' }); }
      if (body.action === 'authKeys') {
        const authKeys = await listIntegrationRuntimeAuthKeys(name);
        return NextResponse.json({ ok: true, authKeys });
      }

      const properties = body?.properties as AdfIntegrationRuntime['properties'] | undefined;
      if (!properties || (properties.type !== 'Managed' && properties.type !== 'SelfHosted')) {
        return NextResponse.json({ ok: false, error: "properties.type must be 'Managed' or 'SelfHosted'" }, { status: 400 });
      }
      const r = await saveAdfRuntime(session, await item(), name, () => upsertIntegrationRuntime(name, { name, properties })); if ('denied' in r) return r.denied;
      const { saved } = r;
      return NextResponse.json({ ok: true, runtime: { name: saved.name, type: saved.properties?.type, description: saved.properties?.description } });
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
    const denied = await deleteAdfObject(session, 'runtime', name, () => deleteIntegrationRuntime(name)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
