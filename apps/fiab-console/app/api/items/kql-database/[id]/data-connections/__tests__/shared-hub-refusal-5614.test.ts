/**
 * #5614 — an ADX data connection whose source is the SHARED workspace Event
 * Hub is refused (409, structured), because that hub carries other eventstream
 * items' events. A dedicated or legacy hub still creates the connection.
 *
 * Real session crypto, the real route and the real placement derivation
 * (`resolveEventstreamHubPlacement` via `eventstreamsOnSharedHub`); the ARM,
 * Event Hubs and Cosmos clients and the cookie store are faked.
 *
 * Breaking input for the refusal tests: remove the `sharedHubRefusal` call in
 * the route — `createOrUpdateDataConnection` is then called and the status is
 * 200, so `created` is 1 and the 409 assertions fail.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { sharedWorkspaceEventHubName } from '@/lib/azure/backing-name';

process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-0123456789';

const WS = 'ws-1';
const SHARED = sharedWorkspaceEventHubName(WS);
const LOOM_NS = 'loom-ehns';
const hubId = (hub: string, ns = LOOM_NS) =>
  `/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.EventHub/namespaces/${ns}/eventhubs/${hub}`;

let created: Array<{ name: string; spec: any }> = [];
let eventstreams: any[] = [];

vi.mock('@/lib/azure/kusto-arm-client', () => {
  class KustoArmError extends Error { status = 500; body = ''; }
  class KustoNotConfiguredError extends Error { missing: string[] = []; }
  return {
    KustoArmError,
    KustoNotConfiguredError,
    readKustoArmConfig: () => ({ subscriptionId: 'sub-1', resourceGroup: 'rg-1', clusterName: 'adx1' }),
    listDataConnections: async () => [],
    createIotHubDataConnection: async (_db: string, name: string, spec: any) => {
      created.push({ name, spec });
      return { name, properties: {} };
    },
    deleteDataConnection: async () => undefined,
    createOrUpdateDataConnection: async (_db: string, name: string, spec: any) => {
      created.push({ name, spec });
      return { name, properties: { provisioningState: 'Creating' } };
    },
  };
});
vi.mock('@/lib/azure/eventhubs-client', () => {
  class EventHubsArmError extends Error { status = 500; }
  return {
    EventHubsArmError,
    eventhubsConfigGate: () => null,
    readEventHubsConfig: () => ({ subscriptionId: 'sub-1', resourceGroup: 'rg-1', namespace: LOOM_NS }),
    listEventHubs: async () => [],
    listConsumerGroups: async () => [],
  };
});
vi.mock('@/lib/azure/kusto-client', () => {
  class KustoError extends Error { status = 500; }
  return {
    KustoError,
    loadKustoItem: async () => ({ id: 'kdb1', workspaceId: WS, itemType: 'kql-database', displayName: 'Telemetry', state: {} }),
    defaultDatabase: () => 'telemetrydb',
    listTables: async () => [],
  };
});
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    // No item records creating a hub (the ARRAY_CONTAINS lookup).
    items: { query: (q: { query: string }) => ({ fetchAll: async () => ({ resources: q.query.includes('ARRAY_CONTAINS') ? [] : eventstreams }) }) },
  }),
}));
/** The deployment inventory: a second namespace, for the hub that is not Loom's. */
vi.mock('@/lib/azure/monitor-client', () => {
  const resources = [
    { id: '/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.EventHub/namespaces/customer-ns' },
    { id: '/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.Devices/IotHubs/iot-1' },
  ];
  return { listResources: async () => resources, readResourceInventory: async () => ({ resources, complete: true }) };
});
let cookieValue: string | undefined;
vi.mock('next/headers', () => ({
  cookies: () => ({ get: (name: string) => (cookieValue ? { name, value: cookieValue } : undefined) }),
}));

import { encodeSessionCookie } from '@/lib/auth/session';
import { POST } from '../route';

const claims = { oid: 'aaaaaaaa-0000-0000-0000-0000000000e1', tid: 'bbbbbbbb-0000-0000-0000-000000000002', name: 'Eve', upn: 'eve@contoso.com' };
const ctx = { params: Promise.resolve({ id: 'kdb1' }) } as any;
const post = (body: unknown) =>
  POST(new NextRequest('https://loom.example/api/items/kql-database/kdb1/data-connections', {
    method: 'POST',
    body: JSON.stringify(body),
  }), ctx);
const explicit = (eventHubResourceId: string) => ({ kind: 'eventhub', eventHubResourceId, consumerGroup: '$Default', dataFormat: 'JSON', tableName: 'raw' });

const sharedEs = { id: 'es-orders-1', workspaceId: WS, itemType: 'eventstream', displayName: 'Orders stream', state: { transportHub: SHARED } };
const dedicatedEs = { id: 'es-mine-2', workspaceId: WS, itemType: 'eventstream', displayName: 'Mine', state: { transportHub: 'mine', provisioning: { dedicatedEventHub: true } } };
const legacyEs = { id: 'es-old-3', workspaceId: WS, itemType: 'eventstream', displayName: 'Old', state: { transportHub: 'old-hub' } };

beforeEach(() => {
  vi.unstubAllEnvs();
  created = [];
  eventstreams = [sharedEs, dedicatedEs, legacyEs];
  cookieValue = encodeSessionCookie({ claims: { ...claims }, exp: Math.floor(Date.now() / 1000) + 600 });
});

describe('#5614 ADX data connection from a shared eventstream hub', () => {
  it('refuses the shared workspace hub with a structured 409 that names the eventstream and the Dedicated switch', async () => {
    expect(SHARED).toBe('loom-ws-ws-1');
    const res = await post(explicit(hubId(SHARED)));
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.ok).toBe(false);
    expect(body.code).toBe('shared_hub_data_connection_refused');
    expect(body.error).toContain("carries other eventstream items' events");
    expect(body.error).toContain('"Dedicated Event Hub"');
    // Read from the eventstream's STORED placement: breaks if the route stops
    // loading eventstream items (only the bare name would remain).
    expect(body.error).toContain("'Orders stream'");
    expect(body.eventstreams).toEqual(['es-orders-1']);
    expect(created).toHaveLength(0);
  });

  it('refuses the shared "-out" sink hub and the env-pinned wizard shape too', async () => {
    const out = await post(explicit(hubId(`${SHARED}-out`)));
    expect(out.status).toBe(409);
    const pinned = await post({ eventHubName: SHARED, consumerGroup: '$Default', tableName: 'raw' });
    expect(pinned.status).toBe(409);
    expect((await pinned.json()).code).toBe('shared_hub_data_connection_refused');
    expect(created).toHaveLength(0);
  });

  it('refuses a reserved loom-ws- hub even when no eventstream records it (another workspace\'s shared hub)', async () => {
    eventstreams = [];
    const res = await post(explicit(hubId('loom-ws-other')));
    expect(res.status).toBe(409);
    expect(created).toHaveLength(0);
  });

  it('refuses a hub that no item the caller can open recorded', async () => {
    // Breaking input: drop the denyItemHub call in the route.
    const res = await post(explicit(hubId('mine')));
    expect(res.status).toBe(403);
    expect(created).toHaveLength(0);
  });

  it('positive control: a tenant admin still connects a dedicated hub and a legacy hub', async () => {
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', claims.oid);
    const d = await post(explicit(hubId('mine')));
    expect(d.status).toBe(200);
    expect((await d.json()).ok).toBe(true);
    const l = await post(explicit(hubId('old-hub')));
    expect(l.status).toBe(200);
    expect(created.map((c) => c.spec.eventHubResourceId)).toEqual([hubId('mine'), hubId('old-hub')]);
  });

  it('a hub in a namespace that is not Loom\'s is not judged as Loom\'s shared hub', async () => {
    vi.stubEnv('LOOM_TENANT_ADMIN_OID', claims.oid);
    const res = await post(explicit(hubId('loom-ws-ws-1', 'customer-ns')));
    expect(res.status).toBe(200);
    expect(created).toHaveLength(1);
  });
});

/** Breaking input: remove either `denyForeignResource` call in the route. */
describe('the source must be a resource of this deployment', () => {
  const iot = (name: string) => ({
    kind: 'iothub', iotHubResourceId: `/subscriptions/sub-1/resourceGroups/rg-1/providers/Microsoft.Devices/IotHubs/${name}`,
    sharedAccessPolicyName: 'service', dataFormat: 'JSON', tableName: 'raw',
  });
  it('refuses an Event Hub and an IoT hub outside the inventory, and accepts an IoT hub in it', async () => {
    for (const body of [explicit(hubId('h', 'other-ns')), iot('iot-2')]) {
      const res = await post(body);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('not_deployment_resource');
    }
    expect(created).toHaveLength(0);
    expect((await post(iot('iot-1'))).status).toBe(200);
    expect(created).toHaveLength(1);
  });
});
