/**
 * #5614 B3 - the eventhouse `kind:'eventhub'` ingest must NOT create an ADX
 * data connection on a SHARED workspace Event Hub (`loom-ws-<ws>`): that hub
 * carries every eventstream's events, and an ADX data connection on it would
 * ingest all of them into one table.
 *
 * Boundaries replaced: the item guard + database scope (authorization is
 * pinned by ghsa-adx-scope.test.ts), the ARM token and the ARM PUT. The
 * refusal itself (`sharedHubDataConnectionRefusal`) runs for real.
 *
 * Breaking inputs, named per `.claude/rules/assertion-design.md`:
 *   - delete the refusal call in handleEventHub -> 'loom-ws-abc' reaches the
 *     ARM PUT (status 200, armPut called) and the first test goes red;
 *   - make the refusal unconditional -> the dedicated-hub control goes red.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const arm = vi.hoisted(() => ({
  put: vi.fn(async (_url: string, _init: any) => new Response(JSON.stringify({ id: '/dc/1', properties: { provisioningState: 'Accepted' } }), { status: 200 })),
}));
vi.mock('@/lib/util/arm-counted-raw-fetch', () => ({ armCountedRawFetch: (u: string, i: any) => arm.put(u, i) }));
vi.mock('@/lib/azure/arm-credential', () => ({ uamiArmCredential: () => ({ getToken: async () => ({ token: 'tok' }) }) }));
vi.mock('@/lib/azure/kusto-client', () => ({
  KustoError: class extends Error { status = 502; },
  executeMgmtCommand: vi.fn(),
  ingestInline: vi.fn(),
}));
const ITEM = { id: 'eh-1', itemType: 'eventhouse', workspaceId: 'ws-1', displayName: 'T', state: {} };
vi.mock('../../../_lib/adx-item-scope', () => ({
  guardAdxItemRequest: vi.fn(async () => ({ ctx: { item: ITEM, session: { claims: { oid: 'o' } } } })),
  scopeAdxDatabase: vi.fn(async (_i: unknown, db: string) => ({ ok: true, database: db })),
}));

vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));

import { POST as ingestPOST } from '../ingest/route';

const ctx = { params: Promise.resolve({ id: 'eh-1' }) } as any;
const req = (body: unknown) => ({ headers: { get: () => 'application/json' }, json: async () => body }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  process.env.LOOM_EVENTHUB_NAMESPACE_RESOURCE_ID = '/subscriptions/s/resourceGroups/r/providers/Microsoft.EventHub/namespaces/ns1';
  process.env.LOOM_SUBSCRIPTION_ID = 's';
});

describe('eventhouse ingest - data connection from a shared hub (#5614 B3)', () => {
  it("eventHubName 'loom-ws-abc' -> 409 shared_hub_data_connection_refused and the ARM PUT is never called", async () => {
    const res = await ingestPOST(req({ kind: 'eventhub', database: 'ehdb', table: 'Events', eventHubName: 'loom-ws-abc' }), ctx);
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.code).toBe('shared_hub_data_connection_refused');
    expect(arm.put).not.toHaveBeenCalled();
  });

  it("a case variant 'LOOM-WS-abc' is the same hub (Event Hub names are case-insensitive) -> 409", async () => {
    const res = await ingestPOST(req({ kind: 'eventhub', database: 'ehdb', table: 'Events', eventHubName: 'LOOM-WS-abc' }), ctx);
    expect(res.status).toBe(409);
    expect(arm.put).not.toHaveBeenCalled();
  });

  it("a hub name carrying a path ('x/../loom-ws-abc') is refused as malformed (400) before any ARM call", async () => {
    const res = await ingestPOST(req({ kind: 'eventhub', database: 'ehdb', table: 'Events', eventHubName: 'x/../loom-ws-abc' }), ctx);
    expect(res.status).toBe(400);
    expect(arm.put).not.toHaveBeenCalled();
  });

  it('refuses a hub that no item the caller can open recorded', async () => {
    // Breaking input: drop the denyItemHub call in handleEventHub.
    const res = await ingestPOST(req({ kind: 'eventhub', database: 'ehdb', table: 'Events', eventHubName: 'es-orders' }), ctx);
    expect(res.status).toBe(403);
    expect(arm.put).not.toHaveBeenCalled();
  });

  it('positive control: a tenant admin gets the ARM PUT with that hub', async () => {
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'o');
    const res = await ingestPOST(req({ kind: 'eventhub', database: 'ehdb', table: 'Events', eventHubName: 'es-orders' }), ctx);
    expect(res.status).toBe(200);
    expect(arm.put).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(arm.put.mock.calls[0][1].body);
    expect(payload.properties.eventHubResourceId).toMatch(/\/eventhubs\/es-orders$/);
  });
});
