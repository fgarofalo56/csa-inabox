/**
 * Test (validate) a linked-service spec against the deployment-default Synapse
 * workspace BEFORE the user commits it.
 *
 *   POST /api/synapse/linkedservices/test   body { properties }  → { ok:true } | { ok:false, error }
 *
 * Calls synapse-artifacts-client.testLinkedService, which PUTs a transient
 * linked service under a temp name + deletes it — a real dev-plane round-trip
 * that surfaces a malformed `typeProperties`, an unknown connector `type`, an
 * unreachable workspace, or a rejected credential shape. No mocks
 * (per no-vaporware.md).
 *
 * Workspace is the env-pinned default; honest 503 gate when LOOM_SYNAPSE_WORKSPACE
 * isn't set.
 */

import { NextRequest, NextResponse } from 'next/server';
import { denySynapseWork } from '@/lib/api/synapse-access';
import {
  synapseConfigGate, testLinkedService, type SynapseLinkedService,
} from '@/lib/azure/synapse-artifacts-client';
import { withSession } from '@/lib/api/route-toolkit';
import { withoutSecretsOf } from '@/lib/api/linked-service-login';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withSession(async (req: NextRequest, { session }) => {
  const denied = await denySynapseWork(req, session); if (denied) return denied;
  const g = synapseConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Synapse workspace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  const body = await req.json().catch(() => ({}));
  const properties = body?.properties as SynapseLinkedService['properties'] | undefined;
  if (!properties || typeof properties.type !== 'string') {
    return NextResponse.json({ ok: false, error: 'properties.type is required' }, { status: 400 });
  }
  try {
    await testLinkedService({ name: 'test', properties });
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: withoutSecretsOf(e?.message || String(e), properties) }, { status: 502 });
  }
});
