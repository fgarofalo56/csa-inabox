/**
 * Linked services on the deployment-default Synapse workspace. Backs the
 * "Linked services" group in the Workspace Resources navigator (the Synapse
 * Studio Manage hub → Linked services surface).
 *
 *   GET    /api/synapse/linkedservices            → { ok, linkedServices: [{name, type}] }
 *   POST   /api/synapse/linkedservices            body { name, properties } → upsert
 *   DELETE /api/synapse/linkedservices?name=NAME  → delete
 *
 * Workspace is the env-pinned default; honest 503 gate when LOOM_SYNAPSE_WORKSPACE
 * isn't set. Real Synapse dev-plane REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { deleteSynapseObject, denySynapseObject, saveSynapseObject } from '@/lib/api/synapse-access';
import {
  synapseConfigGate, listLinkedServices, upsertLinkedService, deleteLinkedService,
  type SynapseLinkedService,
} from '@/lib/azure/synapse-artifacts-client';
import { withSession } from '@/lib/api/route-toolkit';
import { withoutSecretsOf } from '@/lib/api/linked-service-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NAME_RE = /^[A-Za-z0-9_]{1,260}$/;

function gate() {
  const g = synapseConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Synapse workspace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  return null;
}

export const GET = withSession(async (_req, { session }) => {
  const g = gate(); if (g) return g;
  try {
    const linkedServices = (await listLinkedServices()).map((l) => ({ name: l.name, type: l.properties?.type }));
    return NextResponse.json({ ok: true, linkedServices });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  if (!NAME_RE.test(name)) return NextResponse.json({ ok: false, error: 'name must be 1-260 chars: letters, digits, _' }, { status: 400 });
  const properties = body?.properties as SynapseLinkedService['properties'] | undefined;
  if (!properties || typeof properties.type !== 'string') {
    return NextResponse.json({ ok: false, error: 'properties.type is required' }, { status: 400 });
  }
  try {
    const r = await saveSynapseObject(req, session, 'linkedservice', name, properties, () => upsertLinkedService(name, { name, properties }));
    if ('denied' in r) return r.denied;
    const { saved } = r;
    return NextResponse.json({ ok: true, linkedService: { name: saved.name, type: saved.properties?.type } });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: withoutSecretsOf(e?.message || String(e), properties) }, { status: 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'name query param is required' }, { status: 400 });
  const denied = await denySynapseObject(session, 'linkedservice', name); if (denied) return denied;
  try {
    await deleteSynapseObject('linkedservice', name, () => deleteLinkedService(name));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
