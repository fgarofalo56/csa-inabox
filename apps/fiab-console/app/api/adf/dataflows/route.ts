/**
 * Data flows (ADF Mapping Data Flows) on the SELECTED (or deployment-default)
 * Data Factory. Backs the "Data flows" group in the Factory Resources navigator.
 *
 *   GET    /api/adf/dataflows             → { ok, dataflows: [{name, type}] }
 *   POST   /api/adf/dataflows             body { name, properties? } → upsert
 *   DELETE /api/adf/dataflows?name=NAME   → delete
 *
 * When `properties` is omitted, a minimal empty MappingDataFlow is created so
 * the operator can open it and design the transformation. Factory: the editor
 * appends the selected factory's coords (factorySubscriptionId /
 * factoryResourceGroup / factoryName); absent → the env-pinned default. Honest
 * 503 gate when neither is configured. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withFactoryFromRequest } from '@/lib/azure/adf-factory-context';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { withAdfAccess } from '@/lib/api/adf-access';
import { deleteAdfObject, saveAdfObject } from '@/lib/api/adf-definition-access';
import {
  adfConfigGate, listDataFlows, upsertDataFlow, deleteDataFlow,
  type AdfDataFlow,
} from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME_RE = /^[A-Za-z0-9_]{1,260}$/;

// WS-D2: ADF config gate normalized onto the shared gate envelope (check
// unchanged). Kept inside the factory closure so it reflects the selected factory.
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
    const dataflows = (await listDataFlows()).map((d) => ({
      name: d.name,
      type: d.properties?.type || 'MappingDataFlow',
    }));
    return NextResponse.json({ ok: true, dataflows });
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
    if (!NAME_RE.test(name)) return NextResponse.json({ ok: false, error: 'name must be 1-260 chars: letters, digits, _' }, { status: 400 });
    const properties = (body?.properties as AdfDataFlow['properties']) || {
      // A minimal-but-valid empty Mapping Data Flow: no sources/sinks yet, an
      // empty script. The operator wires sources/transforms/sinks afterwards.
      type: 'MappingDataFlow',
      typeProperties: { sources: [], sinks: [], transformations: [], scriptLines: [] },
    };
    if (typeof properties.type !== 'string') properties.type = 'MappingDataFlow';
    try {
      const r = await saveAdfObject(session, await item(), 'dataflow', name, properties, () => upsertDataFlow(name, { name, properties })); if ('denied' in r) return r.denied;
      const saved = r.saved;
      return NextResponse.json({ ok: true, dataflow: { name: saved.name, type: saved.properties?.type } });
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
    const denied = await deleteAdfObject(session, 'dataflow', name, () => deleteDataFlow(name)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
