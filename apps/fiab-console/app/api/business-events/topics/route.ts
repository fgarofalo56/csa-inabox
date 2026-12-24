/**
 * Event Grid custom topics for business events.
 *
 *   GET    /api/business-events/topics          → { ok, topics, subscriptions }
 *   POST   /api/business-events/topics          body { name, inputSchema? } → create (idempotent PUT)
 *   DELETE /api/business-events/topics?name=…   → delete a custom topic (idempotent)
 *
 * Real ARM. Honest 503 gate when LOOM_EVENTGRID_SUB / RG is unset. The Console
 * UAMI must hold EventGrid Contributor on the resource group to create topics.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  eventgridTopicsConfigGate,
  listEventGridTopics,
  createEventGridTopic,
  deleteEventGridTopic,
  listTopicEventSubscriptions,
  EventGridTopicsError,
} from '@/lib/azure/eventgrid-topics-client';
import { withSession, withTenantAdmin } from '@/lib/api/route-toolkit';
import { BUSINESS_EVENTS_ADMIN_ONLY } from '@/lib/api/messaging-entity-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function gate() {
  const g = eventgridTopicsConfigGate();
  if (g) {
    return NextResponse.json(
      {
        ok: false,
        code: 'not_configured',
        error: `Event Grid topics not configured: set ${g.missing}.`,
        missing: g.missing,
        bicep: 'platform/fiab/bicep/modules/landing-zone/eventgrid-business.bicep',
      },
      { status: 503 },
    );
  }
  return null;
}

export const GET = withSession(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const topicForSubs = req.nextUrl.searchParams.get('subscriptionsFor')?.trim();
  try {
    if (topicForSubs) {
      const subscriptions = await listTopicEventSubscriptions(topicForSubs);
      return NextResponse.json({ ok: true, subscriptions });
    }
    const topics = await listEventGridTopics();
    return NextResponse.json({ ok: true, topics });
  } catch (e: any) {
    const status = e instanceof EventGridTopicsError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
});

export const POST = withTenantAdmin(async (req: NextRequest, { session }) => {
  const g = gate(); if (g) return g;
  const body = await req.json().catch(() => ({}));
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name) return NextResponse.json({ ok: false, error: 'name is required' }, { status: 400 });
  const inputSchema = body?.inputSchema === 'EventGridSchema' ? 'EventGridSchema' : 'CloudEventSchemaV1_0';
  try {
    const topic = await createEventGridTopic({ name, inputSchema });
    return NextResponse.json({ ok: true, topic });
  } catch (e: any) {
    const status = e instanceof EventGridTopicsError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}, BUSINESS_EVENTS_ADMIN_ONLY);

export const DELETE = withTenantAdmin(async (req: NextRequest) => {
  const g = gate(); if (g) return g;
  const name = req.nextUrl.searchParams.get('name')?.trim();
  if (!name) return NextResponse.json({ ok: false, error: 'name query parameter is required' }, { status: 400 });
  try {
    const result = await deleteEventGridTopic(name);
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    const status = e instanceof EventGridTopicsError ? e.status : 502;
    return NextResponse.json({ ok: false, error: e?.message || String(e) }, { status });
  }
}, BUSINESS_EVENTS_ADMIN_ONLY);
