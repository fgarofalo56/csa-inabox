/**
 * Linked services on the SELECTED (or deployment-default) Data Factory (the
 * Manage hub).
 *
 *   GET    /api/adf/linked-services            → { ok, linkedServices }
 *   POST   /api/adf/linked-services            body { name, properties }  → upsert
 *   DELETE /api/adf/linked-services?name=NAME  → delete
 *
 * Factory: the editor appends the selected factory's coords (factorySubscriptionId
 * / factoryResourceGroup / factoryName); absent → the env-pinned default
 * (LOOM_SUBSCRIPTION_ID / LOOM_DLZ_RG / LOOM_ADF_NAME). Honest 503 gate with the
 * exact missing var when neither is configured. Real ARM REST. No mocks.
 *
 * The GET shape `{ ok, linkedServices }` is consumed by the Dataset/Copy editors
 * and must stay stable.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withFactoryFromRequest } from '@/lib/azure/adf-factory-context';
import { apiHonestGateError } from '@/lib/api/gate-envelope';
import { withAdfAccess } from '@/lib/api/adf-access';
import { deleteAdfObject, saveAdfObject } from '@/lib/api/adf-definition-access';
import { withoutLineSecrets, withoutSecretsOf } from '@/lib/api/linked-service-login';
import {
  adfConfigGate, listLinkedServices, upsertLinkedService, deleteLinkedService,
  type AdfLinkedService,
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
    const linkedServices = (await listLinkedServices()).map((s) => withoutLineSecrets(s));
    return NextResponse.json({ ok: true, linkedServices });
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
    const properties = body?.properties as AdfLinkedService['properties'] | undefined;
    if (!properties || typeof properties.type !== 'string') {
      return NextResponse.json({ ok: false, error: 'properties.type is required' }, { status: 400 });
    }
    try {
      const r = await saveAdfObject(session, await item(), 'linkedservice', name, properties, () => upsertLinkedService(name, { name, properties })); if ('denied' in r) return r.denied;
      const saved = withoutLineSecrets(r.saved);
      return NextResponse.json({ ok: true, linkedService: saved });
    } catch (e: any) {
      return NextResponse.json({ ok: false, error: withoutSecretsOf(e?.message || String(e), properties) }, { status: 502 });
    }
  });
});

export const DELETE = withAdfAccess('write', (req: NextRequest, { session }) => withFactoryFromRequest(req, async () => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'name query param is required' }, { status: 400 });
  try {
    const denied = await deleteAdfObject(session, 'linkedservice', name, () => deleteLinkedService(name)); if (denied) return denied;
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
}));
