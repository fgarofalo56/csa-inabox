/**
 * Change Data Capture (preview) on the SELECTED (or deployment-default) Data
 * Factory. Backs the "Change Data Capture (preview)" group in the Factory
 * Resources navigator and the AdfCdcEditor detail panel.
 *
 * The CDC resource is `Microsoft.DataFactory/factories/adfcdcs` — a pure Azure
 * Data Factory ARM resource (api-version 2018-06-01). It is NOT a Fabric
 * dependency: this works with LOOM_DEFAULT_FABRIC_WORKSPACE unset, against a
 * plain ADF in Commercial or Gov. Fabric Data Factory uses Copy Jobs instead;
 * we never touch Fabric here.
 *
 *   GET    /api/adf/cdc                         → { ok, cdcs: [{name, status, mode, sourceCount, targetCount}] }
 *   GET    /api/adf/cdc?name=NAME               → { ok, cdc: {name, status, mode, recurrence, sources[], targets[]} }
 *   GET    /api/adf/cdc?name=NAME&status=1      → { ok, status: string }   (live status poll)
 *   GET    /api/adf/cdc?name=NAME&preview=1[&entity=schema.table][&rows=N] → { ok, preview: {entity, entities[], columns[], rows[][], rowCount, truncated, deltaUrl} }
 *   POST   /api/adf/cdc   body { name, action:'start'|'stop'|'delete' }    → lifecycle
 *   POST   /api/adf/cdc   body { name, spec: AdfCdcSpec }                  → upsert
 *   DELETE /api/adf/cdc?name=NAME              → delete
 *
 * The lake folders of a resource must be in a lakehouse the caller can open, or
 * edit for a target: on save, on start and on preview. The Scale role saves and
 * starts any.
 *
 * Factory: the editor appends the selected factory's coords (factorySubscriptionId
 * / factoryResourceGroup / factoryName); absent → the env-pinned default. Honest
 * 503 gate when neither is configured. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withFactoryFromRequest } from '@/lib/azure/adf-factory-context';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { denyAdfAccess, withAdfAccess } from '@/lib/api/adf-access';
import { changeAdfObject, deleteAdfObject, saveAdfCapture, startAdfCapture } from '@/lib/api/adf-definition-access';
import { admitStorageRead } from '@/app/api/lakehouse/_lib/storage-read';
import { EndpointRefusedError } from '@/lib/azure/endpoint-host-policy';
import { apiError } from '@/lib/api/respond';
import {
  adfCdcConfigGate, listAdfCdcs, getAdfCdc, upsertAdfCdc,
  startAdfCdc, stopAdfCdc, deleteAdfCdc, statusAdfCdc, previewAdfCdcTarget,
  type AdfCdc, type AdfCdcSpec,
} from '@/lib/azure/adf-client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME_RE = /^[A-Za-z0-9_-]{1,260}$/;

// WS-D2: the ADF-CDC config gate normalized onto the shared gate envelope. The
// CHECK is unchanged (`adfCdcConfigGate()`); only the response shape is
// normalized. Kept inside the factory closure so it reflects the selected factory.
function gate() {
  const g = adfCdcConfigGate();
  if (g) {
    return apiHonestGateError('svc-adf', {
      missing: [g.missing],
      message: `Data Factory not configured: set ${g.missing}.`,
    });
  }
  return null;
}

/** Map the ARM CDC resource to the navigator's compact row shape. */
function summarize(c: AdfCdc) {
  const p = c.properties;
  return {
    name: c.name,
    status: p?.status || 'Unknown',
    mode: p?.policy?.mode || 'Continuous',
    sourceCount: (p?.sourceConnectionsInfo || []).reduce((n, s) => n + (s.sourceEntities?.length || 0), 0),
    targetCount: (p?.targetConnectionsInfo || []).reduce((n, t) => n + (t.targetEntities?.length || 0), 0),
  };
}

/** Full detail shape for the editor panel. */
function detail(c: AdfCdc) {
  const p = c.properties;
  return {
    name: c.name,
    status: p?.status || 'Unknown',
    description: p?.description || '',
    mode: p?.policy?.mode || 'Continuous',
    recurrence: p?.policy?.recurrence || null,
    folder: p?.folder?.name || '',
    sources: (p?.sourceConnectionsInfo || []).map((s) => ({
      linkedService: s.connection?.linkedService?.referenceName || '(inline)',
      connectorType: s.connection?.linkedServiceType || '—',
      entities: (s.sourceEntities || []).map((e) => e.name),
    })),
    targets: (p?.targetConnectionsInfo || []).map((t) => ({
      linkedService: t.connection?.linkedService?.referenceName || '(inline)',
      connectorType: t.connection?.linkedServiceType || '—',
      entities: (t.targetEntities || []).map((e) => e.name),
    })),
  };
}

// WS-D1: session-only routes adopted onto `withSession`. The factory scope +
// the (normalized) gate stay inside the wrapped body exactly as before.
export const GET = withAdfAccess('read', (req: NextRequest, { session }) => withFactoryFromRequest(req, async () => {
  const g = gate(); if (g) return g;

  const name = req.nextUrl.searchParams.get('name')?.trim();
  const wantStatus = req.nextUrl.searchParams.get('status');
  const wantPreview = req.nextUrl.searchParams.get('preview');

  try {
    if (name) {
      if (!NAME_RE.test(name)) return NextResponse.json({ ok: false, error: 'invalid name' }, { status: 400 });
      // Lightweight live-status poll (used by the editor while Running).
      if (wantStatus) {
        const status = await statusAdfCdc(name);
        return NextResponse.json({ ok: true, status });
      }
      // Change-data preview — read the rows the CDC resource landed in its
      // Delta target via Synapse Serverless OPENROWSET FORMAT='DELTA'.
      if (wantPreview) {
        const denied = await denyAdfAccess(req, session, 'write'); // rows, not metadata
        if (denied) return denied;
        const entity = req.nextUrl.searchParams.get('entity')?.trim() || undefined;
        if (entity && entity.length > 260) {
          return NextResponse.json({ ok: false, error: 'invalid entity' }, { status: 400 });
        }
        const rowsParam = Number(req.nextUrl.searchParams.get('rows'));
        const rowLimit = Number.isFinite(rowsParam) && rowsParam > 0 ? rowsParam : 100;
        const preview = await previewAdfCdcTarget(name, async (folder) => (await admitStorageRead(folder, session, { write: true })).bulkUrl, entity, rowLimit);
        return NextResponse.json({ ok: true, preview });
      }
      const c = await getAdfCdc(name);
      return NextResponse.json({ ok: true, cdc: detail(c) });
    }
    const cdcs = (await listAdfCdcs()).map(summarize);
    return NextResponse.json({ ok: true, cdcs });
  } catch (e: any) {
    if (e instanceof EndpointRefusedError) return apiError(e.message, e.status, { code: e.code });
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
        const denied = await startAdfCapture(session, name, () => startAdfCdc(name)); if (denied) return denied;
        return NextResponse.json({ ok: true, action: 'start' });
      }
      if (body.action === 'stop') { const denied = await changeAdfObject(session, 'cdc', name, () => stopAdfCdc(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'stop' }); }
      if (body.action === 'delete') { const denied = await deleteAdfObject(session, 'cdc', name, () => deleteAdfCdc(name)); if (denied) return denied; return NextResponse.json({ ok: true, action: 'delete' }); }

      // Upsert path — caller supplies a full AdfCdcSpec (built by the mirror
      // wizard / mirror-engine). The CDC resource is created Stopped; the
      // operator clicks Start once they've inspected source/target mapping.
      if (body.spec && typeof body.spec === 'object') {
        const r = await saveAdfCapture(session, await item(), name, body.spec, () => upsertAdfCdc(name, body.spec as AdfCdcSpec)); if ('denied' in r) return r.denied;
        return NextResponse.json({ ok: true, cdc: summarize(r.saved) });
      }

      return NextResponse.json({ ok: false, error: 'provide action (start|stop|delete) or spec' }, { status: 400 });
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
    const denied = await deleteAdfObject(session, 'cdc', name, () => deleteAdfCdc(name)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
