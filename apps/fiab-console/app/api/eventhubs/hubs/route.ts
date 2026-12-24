/**
 * Event hubs (entities) on the deployment-default Event Hubs namespace
 * (the namespace navigator → Event hubs group). Lists/creates/deletes event
 * hubs via the real Microsoft.EventHub/namespaces/{ns}/eventhubs ARM REST.
 *
 *   GET    /api/eventhubs/hubs                 → { ok, hubs: [{name, partitionCount, messageRetentionInDays, status, …}] }
 *   POST   /api/eventhubs/hubs                 body { name, partitionCount?, messageRetentionInDays? } → create
 *   DELETE /api/eventhubs/hubs?name=NAME       → delete the event hub
 *
 * Honest 503 gate when LOOM_EVENTHUB_NAMESPACE (or sub/RG) is unset. Real ARM
 * REST. No mocks. The Loom UAMI must hold Contributor on the namespace.
 */

import { NextRequest, NextResponse } from 'next/server';
import { createEntityForItem, deleteEntityAndRecord, denyEntityAccess } from '@/lib/api/messaging-entity-access';
import { isTenantAdmin } from '@/lib/auth/feature-gate';
import { listCallerScopedHubNames } from '@/lib/azure/eventstream-hub-scope';
import {
  eventhubsConfigGate, listEventHubs, createEventHub, deleteEventHub, eventHubExists,
} from '@/lib/azure/eventhubs-client';
import { withSession } from '@/lib/api/route-toolkit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = eventhubsConfigGate();
  if (g) {
    return NextResponse.json(
      { ok: false, code: 'not_configured', error: `Event Hubs namespace not configured: set ${g.missing}.`, missing: g.missing },
      { status: 503 },
    );
  }
  return null;
}

/**
 * GET — least-privilege by DEFAULT: returns only the hubs referenced by
 * eventstream items in workspaces the caller can access (owned + shared).
 * Tenant admins may pass ?scope=all for the full namespace listing (the tree's
 * admin-only "Show all hubs" toggle). Non-admin ?scope=all is ignored.
 */
export const GET = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const admin = isTenantAdmin(session);
  const showAll = admin && req.nextUrl.searchParams.get('scope') === 'all';
  try {
    const hubs = await listEventHubs();
    if (showAll) {
      return NextResponse.json({ ok: true, hubs, scoped: false, isAdmin: admin });
    }
    const allowed = await listCallerScopedHubNames(session.claims.oid, session.claims.tid);
    const scopedHubs = hubs.filter((h: any) => typeof h?.name === 'string' && allowed.has(h.name.toLowerCase()));
    return NextResponse.json({
      ok: true,
      hubs: scopedHubs,
      scoped: true,
      isAdmin: admin,
      totalInNamespace: hubs.length,
    });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const POST = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const name: string = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  const partitionCount = Number.isFinite(body?.partitionCount) ? Number(body.partitionCount) : undefined;
  const messageRetentionInDays = Number.isFinite(body?.messageRetentionInDays) ? Number(body.messageRetentionInDays) : undefined;
  try {
    const made = await createEntityForItem(req, session, 'hub', name, () => eventHubExists(name), () => createEventHub({ name, partitionCount, messageRetentionInDays }));
    return 'denied' in made ? made.denied : NextResponse.json({ ok: true, hub: made.created });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const DELETE = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'name query param is required' }, { status: 400 });
  const denied = await denyEntityAccess(req, session, 'hub', name, 'write'); if (denied) return denied;
  try {
    await deleteEntityAndRecord('hub', name, () => deleteEventHub(name));
    return NextResponse.json({ ok: true });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});
