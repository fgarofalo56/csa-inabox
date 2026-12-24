/**
 * #5614 AC3 at the ROUTE: POST /api/items/eventstream/[id]/events stamps
 * `loomItemId=<item id>` on every event and passes the caller's partitionKey
 * through UNCHANGED (the item id must never become the partition key); the
 * GET preview on a shared workspace hub shows only this item's events.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/lib/api/route-toolkit', () => ({
  withSession: (h: any) => (req: any, c: any) => h(req, { session: { claims: { oid: 'o' } }, params: c.params }),
}));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<any>()), getSession: () => null }));
vi.mock('@/lib/azure/kusto-client', () => {
  class KustoError extends Error { status = 500; }
  return {
    KustoError,
    loadKustoItem: vi.fn(),
    executeQuery: vi.fn(),
    normalizeClusterUri: vi.fn(),
    qName: (s: string) => s,
    defaultDatabase: () => 'db',
  };
});
vi.mock('@/lib/azure/eventhubs-data-client', () => {
  class EventHubsReceiveUnavailableError extends Error {}
  class EventHubsDataError extends Error { status = 500; }
  return {
    EventHubsReceiveUnavailableError,
    EventHubsDataError,
    sendEvents: vi.fn(async (_hub: string, events: unknown[]) => ({ ok: true, sent: events.length, status: 201, batched: events.length > 1 })),
    peekEvents: vi.fn(),
  };
});
vi.mock('@/lib/ingest/contract-enforcement', () => ({
  enforceBeforeLanding: vi.fn(async () => ({ blocked: false, enforced: false, rows: [] })),
}));

import { executeQuery, loadKustoItem, normalizeClusterUri } from '@/lib/azure/kusto-client';
import { EventHubsReceiveUnavailableError, sendEvents, peekEvents } from '@/lib/azure/eventhubs-data-client';
import { GET, POST } from '../[id]/events/route';

const ITEM = 'item-A';
function req(body: unknown) {
  return { json: async () => body, nextUrl: new URL('http://x/api?nodeIdx=0') } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  (loadKustoItem as any).mockResolvedValue({
    id: ITEM, workspaceId: 'ws-1', displayName: 'A',
    state: { transportHub: 'loom-ws-ws-1', sources: [{ kind: 'custom-app' }] },
  });
});

describe('events route - item-scoped events (#5614)', () => {
  it("stamps loomItemId on every event and keeps the caller's partitionKey 'p1' exactly", async () => {
    const res = await POST(req({ partitionKey: 'p1', events: [{ body: { a: 1 } }, { body: { a: 2 }, properties: { loomItemId: 'item-B' } }] }), { params: { id: ITEM } });
    expect(res.status).toBe(200);
    const [hub, events, opts] = (sendEvents as any).mock.calls[0];
    expect(hub).toBe('loom-ws-ws-1');
    // Breaks if the route stops stamping (property absent) or lets the caller's
    // forged 'item-B' through on the second event.
    expect(events.map((e: any) => e.properties?.loomItemId)).toEqual([ITEM, ITEM]);
    // Breaks if the item id were used as the partition key, or the key dropped.
    expect(opts).toEqual({ partitionKey: 'p1' });
  });

  it("the preview on a shared hub shows only this item's events", async () => {
    (peekEvents as any).mockResolvedValue({
      events: [
        { body: 'mine', properties: { loomItemId: ITEM } },
        { body: 'theirs', properties: { loomItemId: 'item-B' } },
      ],
    });
    const res = await GET(req(undefined), { params: { id: ITEM } });
    const j = await res.json();
    // Breaks if the filter is dropped ('theirs' would be listed).
    expect(j.events.map((e: any) => e.body)).toEqual(['mine']);
  });

  // Breaks if the item is not passed to the check: the connected database would be refused too.
  it('previews a sink on another cluster only when it is connected to this eventstream', async () => {
    const CLUSTER = 'https://two.eastus2.kusto.windows.net';
    (peekEvents as any).mockRejectedValue(new (EventHubsReceiveUnavailableError as any)('off'));
    (normalizeClusterUri as any).mockImplementation((u?: string) => u || null);
    (executeQuery as any).mockResolvedValue({ columns: ['a'], rows: [[1]] });
    const load = (adxBinding?: unknown) => (loadKustoItem as any).mockResolvedValue({
      id: ITEM, workspaceId: 'ws-1', displayName: 'A',
      state: {
        transportHub: 'loom-ws-ws-1', sources: [{ kind: 'custom-app' }], adxBinding,
        sinks: [{ kind: 'kusto', table: 'T', database: 'Sales', kustoClusterUrl: CLUSTER }],
      },
    });
    load();
    const refused = await GET(req(undefined), { params: { id: ITEM } });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe('endpoint_refused');
    expect(executeQuery).not.toHaveBeenCalled();
    load({ connected: [{ host: 'two.eastus2.kusto.windows.net', database: 'Sales' }] });
    expect((await (await GET(req(undefined), { params: { id: ITEM } })).json()).source).toBe('adx-sink');
    expect(executeQuery).toHaveBeenCalledWith('Sales', expect.any(String), { clusterUri: CLUSTER });
  });
});
