/**
 * Capture configuration for a single event hub (the namespace navigator →
 * per-hub "Configure capture" panel). Reads and writes the captureDescription
 * inline on the Microsoft.EventHub/namespaces/{ns}/eventhubs/{eh} ARM resource.
 *
 *   GET /api/eventhubs/capture?hub=NAME         → { ok, capture: CaptureSpec | null }
 *   PUT /api/eventhubs/capture  body { hub, enabled, storageAccountResourceId?,
 *        blobContainer?, intervalInSeconds?, sizeLimitInBytes?, archiveNameFormat?,
 *        skipEmptyArchives?, destination? }      → { ok, hub: EventHubEntity }
 *
 * Avro is the only ARM-supported encoding. The Console UAMI needs Storage Blob
 * Data Contributor on the target storage account for Capture writes to succeed.
 * Honest 503 gate when the namespace env is unset. Real ARM REST. No mocks.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireTenantAdmin } from '@/lib/auth/feature-gate';
import { NAMESPACE_ADMIN_ONLY } from '@/lib/api/messaging-entity-access';
import {
  eventhubsConfigGate, getEventHubCapture, updateEventHubCapture,
  type CaptureSpec,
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

export const GET = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const hub = req.nextUrl.searchParams.get('hub')?.trim();
  if (!hub) return NextResponse.json({ ok: false, error: 'hub query param is required' }, { status: 400 });
  try {
    const capture = await getEventHubCapture(hub);
    return NextResponse.json({ ok: true, capture });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status: 502 });
  }
});

export const PUT = withSession(async (req: NextRequest, { session }) => {
  const denied = requireTenantAdmin(session, NAMESPACE_ADMIN_ONLY); if (denied) return denied;
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const hub: string = typeof body?.hub === 'string' ? body.hub.trim() : '';
  if (!hub) return NextResponse.json({ ok: false, error: 'hub is required' }, { status: 400 });
  const spec: CaptureSpec = {
    enabled: !!body?.enabled,
    storageAccountResourceId: typeof body?.storageAccountResourceId === 'string' ? body.storageAccountResourceId : undefined,
    blobContainer: typeof body?.blobContainer === 'string' ? body.blobContainer : undefined,
    intervalInSeconds: Number.isFinite(body?.intervalInSeconds) ? Number(body.intervalInSeconds) : undefined,
    sizeLimitInBytes: Number.isFinite(body?.sizeLimitInBytes) ? Number(body.sizeLimitInBytes) : undefined,
    archiveNameFormat: typeof body?.archiveNameFormat === 'string' ? body.archiveNameFormat : undefined,
    skipEmptyArchives: typeof body?.skipEmptyArchives === 'boolean' ? body.skipEmptyArchives : undefined,
    destination: body?.destination === 'DataLake' ? 'DataLake' : (body?.destination === 'BlockBlob' ? 'BlockBlob' : undefined),
  };
  try {
    const result = await updateEventHubCapture(hub, spec);
    return NextResponse.json({ ok: true, hub: result });
  } catch (e: any) {
    const status = e?.status === 400 ? 400 : 502;
    // Surface the real ARM error body (audit B6) so a deserialization / validation
    // failure shows the actual reason (e.g. "Required property 'encoding' not found").
    const armBody = typeof e?.body === 'string' ? e.body.slice(0, 800) : undefined;
    return NextResponse.json({ ok: false, error: e?.message || String(e), armError: armBody }, { status });
  }
});
