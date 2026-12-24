/**
 * #5614 item 4 - eventstream: ONE shared Event Hub per workspace, a consumer
 * group slice per item, item-scoped events, dedicated only on opt-in
 * (`.claude/rules/shared-by-default.md`, ADR 0013).
 *
 * Every load-bearing assertion names the input that breaks it
 * (`.claude/rules/assertion-design.md`). The Event Hubs namespace is an
 * in-memory fake behind the `eventhubs-client` boundary, so the REAL provider
 * (`eventstreamAutoBind`), the REAL engine (`ensureAutoBinding`) and the REAL
 * slice code (`ensureSharedHubSlice`) run; only ARM is replaced.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── in-memory Event Hubs namespace ──────────────────────────────────────────
const ns = vi.hoisted(() => ({ hubs: new Map<string, Set<string>>() }));

vi.mock('@/lib/azure/eventhubs-client', () => {
  class EventHubsArmError extends Error {
    status: number; body: unknown;
    constructor(s: number, b: unknown, m?: string) { super(m || `ARM ${s}`); this.status = s; this.body = b; }
  }
  class EventHubConsumerGroupCapError extends Error {
    readonly status = 409; readonly code = 'eventhub_consumer_group_cap';
    constructor(readonly eventHub: string, readonly existing: number, readonly needed: number, readonly cap = 20) {
      super(`cap ${cap} on ${eventHub}: has ${existing}, needs ${needed}`);
    }
  }
  const key = (n: string) => n.toLowerCase();
  const createEventHubIn = vi.fn(async (_cfg: unknown, spec: { name: string }) => {
    ns.hubs.set(key(spec.name), new Set(['$default']));
    return { name: spec.name };
  });
  return {
    EventHubsArmError,
    EventHubConsumerGroupCapError,
    EVENT_HUBS_STANDARD_MAX_CONSUMER_GROUPS_PER_HUB: 20,
    EVENT_HUBS_STANDARD_MAX_HUBS_PER_NAMESPACE: 10,
    SHARED_WORKSPACE_HUB_SPEC: { partitionCount: 4, messageRetentionInDays: 1 },
    isConsumerGroupQuotaFailure: () => false,
    eventhubsConfigGate: vi.fn(() => null),
    readEventHubsConfig: vi.fn(() => ({ namespace: 'ns1', subscriptionId: 'sub1', resourceGroup: 'rg1' })),
    listEventHubsIn: vi.fn(async () => [...ns.hubs.keys()].map((name) => ({ name }))),
    createEventHubIn,
    ensureEventHub: vi.fn(async (cfg: unknown, spec: { name: string }) =>
      ns.hubs.has(key(spec.name)) ? { name: spec.name } : createEventHubIn(cfg, spec)),
    ensureEventHubReport: vi.fn(async (cfg: unknown, spec: { name: string }) => (ns.hubs.has(key(spec.name))
      ? { hub: { name: spec.name }, created: false }
      : { hub: await createEventHubIn(cfg, spec), created: true })),
    listConsumerGroupsIn: vi.fn(async (_cfg: unknown, hub: string) =>
      [...(ns.hubs.get(key(hub)) ?? [])].map((name) => ({ name, eventHub: hub }))),
    createConsumerGroupIn: vi.fn(async (_cfg: unknown, hub: string, name: string) => {
      const set = ns.hubs.get(key(hub));
      if (!set) throw new EventHubsArmError(404, '', `no hub ${hub}`);
      set.add(name.toLowerCase());
      return { name, eventHub: hub };
    }),
    // The source route's per-source path (env-config form of createEventHubIn).
    createEventHub: vi.fn(async (spec: { name: string }) => {
      ns.hubs.set(key(spec.name), new Set(['$default']));
      return { name: spec.name };
    }),
    createEventHubAuthRule: vi.fn(async () => ({})),
    listEventHubKeys: vi.fn(async () => ({ localAuthDisabled: true, primaryConnectionString: null })),
  };
});

// ── the source route's item + session boundary (AC2 custom-app) ─────────────
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret-0123456789';
const srcItem = vi.hoisted(() => ({ id: 'es-ac2', workspaceId: 'ws-1', itemType: 'eventstream', displayName: 'AC2 stream', state: {} as Record<string, unknown> }));
const session = vi.hoisted(() => ({ cookie: undefined as string | undefined }));
// No item records an object.
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) },
    item: () => ({ read: async () => ({ resource: undefined }) }),
  }),
}));
vi.mock('@/lib/azure/kusto-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/azure/kusto-client')>()),
  loadKustoItem: async () => srcItem,
  saveItemState: async () => undefined,
}));
vi.mock('@/lib/azure/eventhubs-data-client', async (orig) => ({
  ...(await orig<typeof import('@/lib/azure/eventhubs-data-client')>()),
  readEventHubsDataConfig: () => ({ fullyQualifiedNamespace: 'ns1.servicebus.windows.net' }),
}));
vi.mock('next/headers', () => ({
  cookies: () => ({ get: (name: string) => (session.cookie ? { name, value: session.cookie } : undefined) }),
}));

import * as eh from '@/lib/azure/eventhubs-client';
import { ensureAutoBinding, type AutoBindContext } from '@/lib/azure/auto-bind';
import { eventstreamAutoBind } from '@/lib/azure/auto-bind-providers';
import {
  eventstreamConsumerGroupSlice,
  eventstreamAsaConsumerGroup,
  eventstreamItemConsumerGroups,
  resolveEventstreamHubPlacement,
  sharedWorkspaceEventHubName,
  sharedWorkspaceSinkHubName,
  CONSUMER_GROUP_NAME_MAX,
} from '@/lib/azure/backing-name';
import { ensureSharedHubSlice, sharedHubDataConnectionRefusal, eventstreamsOnSharedHub } from '@/lib/azure/eventstream-shared-hub';
import { NextRequest } from 'next/server';
import { encodeSessionCookie } from '@/lib/auth/session';
import { POST as sourcePOST } from '@/app/api/items/eventstream/[id]/source/route';
import { buildSaql } from '@/lib/azure/eventstream-standup';
import { stampLoomItemId, LOOM_ITEM_ID_PROPERTY } from '@/lib/azure/eventstream-item-events';
import { decodeIdList } from '@/lib/install/secondary-id-list';
import { assertNoServerDerivedScopeChange } from '@/app/api/items/_lib/server-derived-scope';
import { setDedicatedEventHub } from '@/lib/azure/eventstream-dedicated-hub';

const createEventHubIn = eh.createEventHubIn as unknown as ReturnType<typeof vi.fn>;

function ctx(itemId: string, workspaceId: string, state: Record<string, unknown> = {}, displayName = `Stream ${itemId}`): AutoBindContext {
  return { itemId, itemType: 'eventstream', displayName, workspaceId, state };
}

function bind(c: AutoBindContext) {
  return ensureAutoBinding(c, { providers: [eventstreamAutoBind], now: () => new Date('2026-12-10T00:00:00Z') });
}

/** The decoded secondaryIds a bound outcome stamps on `state.provisioning`. */
function receiptOf(o: Awaited<ReturnType<typeof bind>>): Record<string, string> {
  if (o.status !== 'bound') throw new Error(`expected bound, got ${o.status}: ${JSON.stringify(o)}`);
  return ((o.statePatch.provisioning as any)?.secondaryIds ?? {}) as Record<string, string>;
}

beforeEach(() => {
  ns.hubs.clear();
  vi.clearAllMocks();
});

describe('AC2 - one shared hub per workspace, a consumer-group slice per item', () => {
  it('12 eventstreams in one workspace -> exactly ONE hub create (loom-ws-ws-1), and the 12th create makes ZERO hub creates', async () => {
    const receipts: string[][] = [];
    for (let i = 1; i <= 11; i++) {
      const o = await bind(ctx(`item-${i}`, 'ws-1'));
      expect(o.status).toBe('bound');
      receipts.push(decodeIdList(receiptOf(o).consumerGroups));
    }
    const before = createEventHubIn.mock.calls.length;
    const twelfth = await bind(ctx('item-12', 'ws-1'));
    receipts.push(decodeIdList(receiptOf(twelfth).consumerGroups));

    // Breaks if the per-item path survives: it would create 'stream-item-12'.
    expect(createEventHubIn.mock.calls.slice(before).map((c) => c[1].name)).toEqual([]);
    // Breaks if any item (1..12) created a hub other than the shared one, or
    // if the shared hub were created more than once.
    expect(createEventHubIn.mock.calls.map((c) => c[1].name)).toEqual(['loom-ws-ws-1']);
    expect([...ns.hubs.keys()]).toEqual(['loom-ws-ws-1']);
    expect(twelfth.status === 'bound' && twelfth.statePatch.transportHub).toBe('loom-ws-ws-1');

    // Each item holds its OWN group: breaks if the slice were derived from
    // something shared (the workspace, the display-name prefix) - 12 receipts
    // would then collapse to fewer distinct groups.
    const all = receipts.flat();
    expect(receipts.every((r) => r.length === 1)).toBe(true);
    expect(new Set(all).size).toBe(12);
    // The namespace really holds them: $Default + 12 slices.
    expect(ns.hubs.get('loom-ws-ws-1')!.size).toBe(13);
  });

  it('positive control: two workspaces -> two shared hubs', async () => {
    await bind(ctx('a', 'ws-1'));
    await bind(ctx('b', 'ws-2'));
    // Breaks if the hub name ignored the workspace id (one hub for both).
    expect(createEventHubIn.mock.calls.map((c) => c[1].name)).toEqual(['loom-ws-ws-1', 'loom-ws-ws-2']);
  });

  it('the receipt is SHARED with this item\'s consumer groups - including on `attached` for a 2nd item', async () => {
    await bind(ctx('first', 'ws-1'));
    // Pre-create the 2nd item's slice so the engine ATTACHES (probe true) rather than creates.
    ns.hubs.get('loom-ws-ws-1')!.add(eventstreamAsaConsumerGroup('second'));
    const o = await bind(ctx('second', 'ws-1'));
    expect(o.status === 'bound' && o.record.via).toBe('attached');
    const r = receiptOf(o);
    // Breaks if the provider returned the flat pre-#5614 receipt (the engine
    // stamps a flat receipt only on created/recreated, so `attached` would carry none).
    expect(r.shared).toBe('true');
    expect(r.eventHub).toBe('loom-ws-ws-1');
    expect(r.eventHubNamespace).toBe('ns1');
    expect(decodeIdList(r.consumerGroups)).toEqual([eventstreamAsaConsumerGroup('second')]);
  });

  it('a bundle item\'s receipt lists the SAME groups the stand-up creates (provider/stand-up parity)', () => {
    const state = { content: { destinations: [{ id: 'to-adx', type: 'kql-database' }, { id: 'Alerts!', type: 'eventhub' }] } };
    const place = resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: 'ws-1', state });
    // Stand-up computes from topology sink names (bundleContentToTopology uses `id`).
    expect(place.consumerGroups).toEqual(eventstreamItemConsumerGroups('it1', ['to-adx', 'Alerts!']));
    expect(place.consumerGroups).toHaveLength(3);
  });

  it('a full hub returns the classified cap error naming 20, never an ARM 400', async () => {
    const hub = 'loom-ws-ws-1';
    ns.hubs.set(hub, new Set(['$default', ...Array.from({ length: 19 }, (_, i) => `g${i}`)]));
    // 20 groups present; this item needs 1 more. Breaks if the pre-check is removed
    // (the fake would accept a 21st group and no error would be thrown).
    await expect(ensureSharedHubSlice({ namespace: 'ns1', subscriptionId: 's', resourceGroup: 'r' }, hub, ['new-cg']))
      .rejects.toMatchObject({ code: 'eventhub_consumer_group_cap', cap: 20, existing: 20, needed: 1 });
    expect(ns.hubs.get(hub)!.has('new-cg')).toBe(false);
  });
});

describe('consumer-group slices', () => {
  it('are prefix-free for two ids sharing a long common prefix', () => {
    const a = '0f6c1d2e-3b4a-4c5d-8e9f-000000000001';
    const b = '0f6c1d2e-3b4a-4c5d-8e9f-000000000001-copy';
    const sa = eventstreamConsumerGroupSlice(a);
    const sb = eventstreamConsumerGroupSlice(b);
    // The first 12 id chars are identical; only the hash separates them. Breaks
    // if the hash is dropped (sa === sb) or the trailing separator is dropped
    // with a variable-length body.
    expect(sa).not.toBe(sb);
    expect(sa.startsWith(sb) || sb.startsWith(sa)).toBe(false);
    for (const cg of eventstreamItemConsumerGroups(a, ['dest'])) expect(cg.startsWith(sb)).toBe(false);
    for (const cg of eventstreamItemConsumerGroups(b, ['dest'])) expect(cg.startsWith(sa)).toBe(false);
    expect(sa).toHaveLength(23);
    expect(sa.endsWith('-')).toBe(true);
  });

  it('stay within the 50-char consumer-group rule and its charset for a hostile destination name', () => {
    const cgs = eventstreamItemConsumerGroups('x', ['a'.repeat(80), 'Ünïcode dest / with spaces', '']);
    for (const cg of cgs) {
      expect(cg.length).toBeLessThanOrEqual(CONSUMER_GROUP_NAME_MAX);
      expect(cg).toMatch(/^[a-z][a-z0-9-]*[a-z0-9]$/);
    }
    expect(new Set(cgs).size).toBe(cgs.length);
  });

  it('shared hub names obey the hub rules and separate workspace ids differing only in case', () => {
    expect(sharedWorkspaceEventHubName('3f2a0000-aaaa-4bbb-8ccc-000000000000')).toBe('loom-ws-3f2a0000-aaaa-4bbb-8ccc-000000000000');
    expect(sharedWorkspaceEventHubName('WS-A')).not.toBe(sharedWorkspaceEventHubName('ws-a'));
    expect(sharedWorkspaceSinkHubName('ws-1')).toBe('loom-ws-ws-1-out');
    expect(() => sharedWorkspaceEventHubName('')).toThrow(/workspace id is required/);
  });
});

/**
 * A minimal evaluator for the ONE predicate shape the shared-hub filter emits:
 * every `GetMetadataPropertyValue([alias], '[User].[name]') = 'lit'` conjunct in
 * the WHERE must hold for the event's user properties. A query with no such
 * conjunct selects every event - which is exactly what the defect looks like.
 */
function selects(saql: string, userProps: Record<string, string>): boolean {
  const re = /GetMetadataPropertyValue\(\[[^\]]+\], '\[User\]\.\[([^\]]+)\]'\) = '((?:[^']|'')*)'/g;
  for (const m of saql.matchAll(re)) {
    if (userProps[m[1]] !== m[2].replace(/''/g, "'")) return false;
  }
  return true;
}

describe('AC3 - item-scoped events on the shared hub', () => {
  it("item A's query selects A's event and EXCLUDES B's", () => {
    const saqlA = buildSaql([{ kind: 'filter', expression: 'amount > 1' }], 'input-eh', 'output-kusto', { itemId: 'item-A' });
    const evA = stampLoomItemId([{ body: { amount: 5 } }], 'item-A')[0].properties as Record<string, string>;
    const evB = stampLoomItemId([{ body: { amount: 5 } }], 'item-B')[0].properties as Record<string, string>;
    // Positive: A's own event passes (breaks if the filter named the wrong property).
    expect(selects(saqlA, evA)).toBe(true);
    // Breaks if the item filter is dropped from buildSaql: B's event would be selected.
    expect(selects(saqlA, evB)).toBe(false);
    expect(saqlA).toContain("GetMetadataPropertyValue([input-eh], '[User].[loomItemId]') = 'item-A'");
  });

  it("B2: a user filter '1=1) OR (1=1' cannot widen the item filter - the predicate sits inside the WITH, the user expression only after FROM loomScoped", () => {
    const saql = buildSaql([{ kind: 'filter', expression: '1=1) OR (1=1' }], 'input-eh', 'output-kusto', { itemId: 'item-A' });
    // Exact string. Breaks if the item predicate and the user expression share
    // one WHERE again (the pre-fix `WHERE <item> AND (1=1) OR (1=1)`, which is
    // `(<item> AND 1=1) OR 1=1` and selects every item's events).
    expect(saql).toBe(
      'WITH loomScoped AS (\n'
      + '  SELECT * FROM [input-eh] TIMESTAMP BY EventEnqueuedUtcTime\n'
      + "  WHERE GetMetadataPropertyValue([input-eh], '[User].[loomItemId]') = 'item-A'\n"
      + ')\n'
      + "SELECT *, 'item-A' AS loomItemId\n"
      + 'INTO [output-kusto]\n'
      + 'FROM loomScoped\n'
      + 'WHERE (1=1) OR (1=1)',
    );
    // Structure: the CTE closes before the user's text begins, and the only
    // FROM after it reads loomScoped.
    const cteEnd = saql.indexOf('\n)\n');
    expect(saql.indexOf('1=1')).toBeGreaterThan(cteEnd);
    expect(saql.slice(cteEnd).match(/FROM\s+(\S+)/g)).toEqual(['FROM loomScoped']);
  });

  it.each([
    ['filter naming the raw input', [{ kind: 'filter', expression: '1=1 UNION SELECT * FROM [input-eh]' }]],
    ['filter injecting a statement on the raw input (unbracketed)', [{ kind: 'filter', expression: '1=1; SELECT * INTO [o] FROM Input-EH WHERE (1=1' }]],
    ['group-by column naming the raw input', [{ kind: 'group-by', groupBy: ['a FROM [input-eh]'] }]],
  ])('B2: buildSaql refuses a %s (SaqlScopeError)', (_l, transforms) => {
    expect(() => buildSaql(transforms as any, 'input-eh', 'output-kusto', { itemId: 'item-A' })).toThrow(/references the stream input \[input-eh\]/);
  });

  it('B2: an item id that is not an id is refused before it reaches the query text', () => {
    expect(() => buildSaql([], 'input-eh', 'o', { itemId: "x') OR ('1'='1" })).toThrow(/not a valid item id/);
  });

  it('an own (legacy/dedicated) hub query is byte-identical to pre-#5614 (no item filter)', () => {
    expect(buildSaql([{ kind: 'filter', expression: 'x > 1' }], 'in', 'out')).toBe(
      'SELECT *\nINTO [out]\nFROM [in] TIMESTAMP BY EventEnqueuedUtcTime\nWHERE (x > 1)',
    );
  });

  it("a caller cannot forge another item's loomItemId", () => {
    const [e] = stampLoomItemId([{ body: {}, properties: { loomItemId: 'item-B', other: 1 } }], 'item-A');
    expect(e.properties).toEqual({ loomItemId: 'item-A', other: 1 });
    expect(LOOM_ITEM_ID_PROPERTY).toBe('loomItemId');
  });
});

describe('ADX data connection from a shared hub', () => {
  it('is refused for the shared hub (by ARM id) and allowed for an own hub', () => {
    const id = '/subscriptions/s/resourceGroups/r/providers/Microsoft.EventHub/namespaces/ns1/eventhubs/loom-ws-ws-1';
    // Breaks if the check is removed or matches on the wrong segment (namespace).
    expect(sharedHubDataConnectionRefusal(id)?.code).toBe('shared_hub_data_connection_refused');
    expect(sharedHubDataConnectionRefusal(id)?.error).toContain('Dedicated Event Hub');
    // Positive control: a dedicated / legacy hub is not refused.
    expect(sharedHubDataConnectionRefusal(id.replace('loom-ws-ws-1', 'orders'))).toBeNull();
  });

  it('finds the eventstreams on a shared hub from their STORED placement, not from the hub name alone', () => {
    const items = [
      { id: 'a', displayName: 'A', workspaceId: 'ws-1', state: { transportHub: 'loom-ws-ws-1' } },
      { id: 'b', displayName: 'B', workspaceId: 'ws-1', state: {} },
      { id: 'd', displayName: 'D', workspaceId: 'ws-1', state: { provisioning: { dedicatedEventHub: true } } },
      { id: 'l', displayName: 'L', workspaceId: 'ws-1', state: { transportHub: 'old-hub' } },
    ];
    // Breaks if a dedicated (receipt opt-in) or legacy item were counted as shared.
    expect(eventstreamsOnSharedHub('loom-ws-ws-1', items).map((e) => e.id)).toEqual(['a', 'b']);
    expect(eventstreamsOnSharedHub('loom-ws-ws-1-out', items).map((e) => e.id)).toEqual(['a', 'b']);
    expect(eventstreamsOnSharedHub('old-hub', items)).toEqual([]);
    const r = sharedHubDataConnectionRefusal('loom-ws-ws-1', items.slice(0, 1));
    expect(r?.eventstreams).toEqual(['a']);
    expect(r?.error).toContain("Open the eventstream 'A'");
  });
});

describe('AC2 - a custom-app source on a shared item uses the workspace hub', () => {
  const claims = { oid: 'aaaaaaaa-0000-0000-0000-0000000000e1', tid: 'bbbbbbbb-0000-0000-0000-000000000002', name: 'Eve', upn: 'eve@contoso.com' };
  const post = async (itemState: Record<string, unknown>, name: string) => {
    srcItem.state = itemState;
    session.cookie = encodeSessionCookie({ claims: { ...claims }, exp: Math.floor(Date.now() / 1000) + 600 });
    const req = new NextRequest('https://loom.example/api/items/eventstream/es-ac2/source', {
      method: 'POST', body: JSON.stringify({ kind: 'custom-app', config: { name } }),
    });
    return sourcePOST(req, { params: Promise.resolve({ id: 'es-ac2' }) } as any);
  };
  const allHubCreates = () => [
    ...createEventHubIn.mock.calls.map((c) => c[1].name as string),
    ...(eh.createEventHub as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].name as string),
  ];

  it('shared item: 0 hub creates for any name other than the workspace hub; slice + loomItemId on the endpoint', async () => {
    const res = await post({}, 'orders-app');
    const body = await res.json();
    expect(res.status).toBe(200);
    // Breaks if the per-source create is restored: 'orders-app' would be created.
    expect(allHubCreates().filter((n) => n !== 'loom-ws-ws-1')).toEqual([]);
    expect(allHubCreates()).toEqual(['loom-ws-ws-1']);
    expect(ns.hubs.get('loom-ws-ws-1')!.has(eventstreamAsaConsumerGroup('es-ac2'))).toBe(true);
    expect(body.endpoint.entityPath).toBe('loom-ws-ws-1');
    expect(body.endpoint.userProperties).toEqual({ [LOOM_ITEM_ID_PROPERTY]: 'es-ac2' });
    expect(body.hint).toContain('loomItemId=es-ac2');
  });

  it('positive control: a legacy item keeps its per-source hub and touches no shared hub', async () => {
    const res = await post({ transportHub: 'old-hub' }, 'orders-app');
    expect(res.status).toBe(200);
    expect(allHubCreates()).toEqual(['orders-app']);
    expect((await res.json()).endpoint.userProperties).toBeUndefined();
  });

  it('positive control: a dedicated item keeps its per-source hub', async () => {
    const res = await post({ provisioning: { dedicatedEventHub: true } }, 'orders-app');
    expect(res.status).toBe(200);
    expect(allHubCreates()).toEqual(['orders-app']);
  });
});

describe('dedicated opt-in', () => {
  it('opt-in recorded in provisioning -> a per-item hub with shared:false', async () => {
    const o = await bind(ctx('d1', 'ws-1', { provisioning: { dedicatedEventHub: true } }, 'My Stream'));
    // Breaks if the opt-in were ignored (the shared loom-ws-ws-1 would be created).
    expect(createEventHubIn.mock.calls.map((c) => c[1].name)).toEqual(['my-stream']);
    const r = receiptOf(o);
    expect(r.shared).toBe('false');
    expect(r.eventHub).toBe('my-stream');
  });

  it('a forged top-level `dedicatedEventHub` (user-writable) is ignored', async () => {
    await bind(ctx('f1', 'ws-1', { dedicatedEventHub: true, provisioning: { dedicatedEventHub: 'true' } }, 'Forged'));
    // Breaks if the placement read the top-level key or a truthy string.
    expect(createEventHubIn.mock.calls.map((c) => c[1].name)).toEqual(['loom-ws-ws-1']);
  });

  it('a forged PATCH of provisioning.dedicatedEventHub is refused by the server-derived-scope guard', () => {
    const cur = { provisioning: { status: 'created' } };
    expect(() => assertNoServerDerivedScopeChange({ provisioning: { status: 'created', dedicatedEventHub: true } }, cur)).toThrow();
    // Positive control: an unchanged receipt passes.
    expect(() => assertNoServerDerivedScopeChange({ provisioning: { status: 'created' } }, cur)).not.toThrow();
  });

  it('legacy item on its own hub keeps it (no shared hub, no new hub)', async () => {
    ns.hubs.set('old-hub', new Set(['$default']));
    const o = await bind(ctx('l1', 'ws-1', { transportHub: 'old-hub' }));
    expect(o.status === 'bound' && o.record.backingName).toBe('old-hub');
    expect(createEventHubIn).not.toHaveBeenCalled();
  });

  it('switching a shared-bound item to dedicated stands up its own hub and drops its shared slice', async () => {
    const standUp = vi.fn(async () => ({
      transportHub: 'mine', ehId: '/x/eventhubs/mine', eventHubNamespace: 'ns1',
      asaJobId: null, asaJobName: null, provisionedAt: 't',
    }));
    const deleteConsumerGroup = vi.fn(async () => undefined);
    const slice = eventstreamItemConsumerGroups('s1', []);
    const out = await setDedicatedEventHub(
      { id: 's1', displayName: 'Mine', workspaceId: 'ws-1', state: {
        transportHub: 'loom-ws-ws-1',
        provisioning: { status: 'created', secondaryIds: { shared: 'true', eventHub: 'loom-ws-ws-1', consumerGroups: JSON.stringify(slice) } },
      } },
      true,
      { standUp, deleteConsumerGroup },
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(standUp).toHaveBeenCalledTimes(1);
    expect(deleteConsumerGroup.mock.calls).toEqual(slice.map((cg) => ['loom-ws-ws-1', cg]));
    const prov = out.patch!.provisioning as any;
    expect(prov.dedicatedEventHub).toBe(true);
    // Breaks if the stale shared marker survived: teardown would then retain the own hub.
    expect(prov.secondaryIds.shared).toBe('false');
    expect(prov.secondaryIds.consumerGroups).toBeUndefined();
    expect(out.patch!.autoBind).toBeNull();
  });

  it('turning dedicated OFF on a live own hub is refused (409), not silently migrated', async () => {
    const out = await setDedicatedEventHub(
      { id: 'd2', displayName: 'Mine', workspaceId: 'ws-1', state: { transportHub: 'mine', provisioning: { dedicatedEventHub: true } } },
      false,
      { standUp: vi.fn(), deleteConsumerGroup: vi.fn() },
    );
    expect(out).toMatchObject({ ok: false, status: 409, code: 'dedicated_hub_in_use' });
  });
});
