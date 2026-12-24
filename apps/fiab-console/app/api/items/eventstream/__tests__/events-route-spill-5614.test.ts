/**
 * #5614 item 5, DOWNSTREAM: the events route must send to / peek from the
 * namespace RECORDED on the item, not the env default. An item that spilled to
 * `ns-main-spill1` and is read back through `LOOM_EVENTHUB_NAMESPACE` would 404
 * (the hub does not exist in the main namespace) - or worse, hit a same-named
 * hub of another workspace.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/api/route-toolkit', () => ({
  withSession: (h: any) => (req: any, c: any) => h(req, { session: { claims: { oid: 'o' } }, params: c.params }),
}));
vi.mock('@/lib/azure/kusto-client', () => {
  class KustoError extends Error { status = 500; }
  return { KustoError, loadKustoItem: vi.fn(), executeQuery: vi.fn(), normalizeClusterUri: vi.fn(), qName: (s: string) => s, defaultDatabase: () => 'db' };
});
vi.mock('@/lib/azure/eventhubs-data-client', () => {
  class EventHubsReceiveUnavailableError extends Error {}
  class EventHubsDataError extends Error { status = 500; }
  return {
    EventHubsReceiveUnavailableError,
    EventHubsDataError,
    sendEvents: vi.fn(async (_h: string, events: unknown[]) => ({ ok: true, sent: events.length, status: 201, batched: false })),
    peekEvents: vi.fn(async () => ({ events: [] })),
  };
});
vi.mock('@/lib/ingest/contract-enforcement', () => ({
  enforceBeforeLanding: vi.fn(async () => ({ blocked: false, enforced: false, rows: [] })),
}));

vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));

import { loadKustoItem } from '@/lib/azure/kusto-client';
import { sendEvents, peekEvents } from '@/lib/azure/eventhubs-data-client';
import { GET, POST } from '../[id]/events/route';

const SPILL = 'ns-main-spill1';
const req = (body: unknown) => ({ json: async () => body, nextUrl: new URL('http://x/api?nodeIdx=0') }) as any;

function itemWith(state: Record<string, unknown>) {
  (loadKustoItem as any).mockResolvedValue({
    id: 'item-A', workspaceId: 'ws-1', displayName: 'A',
    state: { sources: [{ kind: 'custom-app' }], ...state },
  });
}

const saved = { ns: process.env.LOOM_EVENTHUB_NAMESPACE, spill: process.env.LOOM_EVENTHUB_SPILL_NAMESPACES };
beforeEach(() => {
  vi.clearAllMocks();
  process.env.LOOM_EVENTHUB_NAMESPACE = 'ns-main';
  process.env.LOOM_EVENTHUB_SPILL_NAMESPACES = SPILL;
});
afterEach(() => {
  if (saved.ns === undefined) delete process.env.LOOM_EVENTHUB_NAMESPACE; else process.env.LOOM_EVENTHUB_NAMESPACE = saved.ns;
  if (saved.spill === undefined) delete process.env.LOOM_EVENTHUB_SPILL_NAMESPACES; else process.env.LOOM_EVENTHUB_SPILL_NAMESPACES = saved.spill;
});

describe('events route uses the item RECORDED namespace', () => {
  it(`POST sends to '${SPILL}' (the receipt namespace), NOT the env default 'ns-main'`, async () => {
    itemWith({ transportHub: 'loom-ws-ws-1-2', provisioning: { secondaryIds: { eventHubNamespace: SPILL } } });
    const res = await POST(req({ events: [{ body: { a: 1 } }] }), { params: { id: 'item-A' } });
    expect(res.status).toBe(200);
    const [hub, , opts] = (sendEvents as any).mock.calls[0];
    expect(hub).toBe('loom-ws-ws-1-2');
    // Breaks if the route ignores the recorded namespace (opts.namespace would be undefined -> env default).
    expect(opts.namespace).toBe(SPILL);
  });

  it(`GET peeks from '${SPILL}' too`, async () => {
    itemWith({ transportHub: 'loom-ws-ws-1-2', eventHubNamespace: SPILL });
    await GET(req(undefined), { params: { id: 'item-A' } });
    expect((peekEvents as any).mock.calls[0][1].namespace).toBe(SPILL);
  });

  it('a legacy item with no recorded namespace passes none (today\'s env-default behaviour is kept)', async () => {
    itemWith({ transportHub: 'orders-stream', provisioning: { secondaryIds: { eventHub: 'orders-stream' } } });
    await POST(req({ events: [{ body: 1 }] }), { params: { id: 'item-A' } });
    expect((sendEvents as any).mock.calls[0][2].namespace).toBeUndefined();
  });

  it('FAIL CLOSED (c): a recorded namespace outside {main, configured spill} is NOT trusted (it would receive the Console token) and is NOT silently sent to main: 409 eventhubs_namespace_not_configured, nothing sent', async () => {
    itemWith({ transportHub: 'orders-stream', eventHubNamespace: 'attacker-ns' });
    const res = await POST(req({ events: [{ body: 1 }] }), { params: { id: 'item-A' } });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('eventhubs_namespace_not_configured');
    expect(body.error).toContain("'attacker-ns'");
    expect(sendEvents).not.toHaveBeenCalled();
  });
});
