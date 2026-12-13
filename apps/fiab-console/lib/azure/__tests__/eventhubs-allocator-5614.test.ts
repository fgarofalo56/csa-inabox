/**
 * #5614 item 5 - the Event Hubs spill-over allocator. Every assertion names the
 * input that breaks it (assertion-design.md).
 *
 * Fixture arithmetic: workspace 'ws-1' -> base hub `loom-ws-ws-1`; the item has
 * one destination 'd1', so its slice is TWO consumer groups (ASA + to-d1).
 */
import { describe, it, expect, vi } from 'vitest';
import {
  EH_STANDARD_MAX_HUBS,
  EH_STANDARD_MAX_CONSUMER_GROUPS,
  EH_CAPACITY_EXHAUSTED,
  EH_CAPACITY_UNREADABLE,
  EH_NAMESPACE_NOT_CONFIGURED,
  EventHubsNamespaceNotConfiguredError,
  isClassifiedEventHubsPlacementError,
  EventHubsCapacityExhaustedError,
  EventHubsCapacityUnreadableError,
  allocateEventstreamHub,
  eventHubsConfigForItem,
  eventHubsNamespaceForItem,
  spillNamespacesFromEnv,
  type EventHubsAllocatorDeps,
} from '../eventhubs-allocator';
import { EventHubsArmError, EventHubConsumerGroupCapError } from '../eventhubs-client';
import {
  resolveEventstreamHubPlacement,
  sharedWorkspaceEventHubName,
  sharedWorkspaceHubOrdinal,
  sinkHubForSharedHub,
} from '../backing-name';

const WS = 'ws-1';
const BASE = sharedWorkspaceEventHubName(WS); // loom-ws-ws-1
const MAIN = { subscriptionId: 'sub', resourceGroup: 'rg', namespace: 'ns-main' };
const SPILL1 = 'ns-main-spill1';
const SPILL2 = 'ns-main-spill2';

const STATE = { sinks: [{ name: 'd1' }] };
const placement = () => resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state: STATE });

/** n unrelated hubs (legacy per-item hubs) filling a namespace. */
const filler = (n: number, tag = 'legacy') => Array.from({ length: n }, (_, i) => `${tag}-${i}`);
const cgs = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? '$Default' : `other-${i}`));

/** In-memory ARM: hubs per namespace, consumer groups per `ns/hub`. */
function fakeArm(hubs: Record<string, string[]>, groups: Record<string, string[]> = {}) {
  const listHubs = vi.fn(async (cfg: { namespace: string }) => (hubs[cfg.namespace] ?? []).map((name) => ({ name })));
  const listConsumerGroups = vi.fn(async (cfg: { namespace: string }, hub: string) =>
    (groups[`${cfg.namespace}/${hub}`] ?? ['$Default']).map((name) => ({ name })));
  const deps: EventHubsAllocatorDeps = { listHubs, listConsumerGroups };
  return { deps, listHubs, listConsumerGroups };
}

const run = (arm: ReturnType<typeof fakeArm>, extra: Record<string, unknown> = {}) =>
  allocateEventstreamHub({
    workspaceId: WS, itemId: 'it1', state: STATE, placement: placement(), main: MAIN,
    spillNamespaces: [SPILL1, SPILL2], deps: arm.deps, ...extra,
  });

describe('constants mirror the Event Hubs Standard quotas', () => {
  it('10 hubs per namespace and 20 consumer groups per hub (breaks if either drifts)', () => {
    expect(EH_STANDARD_MAX_HUBS).toBe(10);
    expect(EH_STANDARD_MAX_CONSUMER_GROUPS).toBe(20);
  });
  it('the fixture item needs exactly 2 groups (so the 18/19 boundary below means what it says)', () => {
    expect(placement().consumerGroups).toHaveLength(2);
  });
});

describe('hub-count threshold: namespace room for a NEW hub', () => {
  it('9 hubs in the main namespace: the new shared hub is created on MAIN (9 + 1 <= 10)', async () => {
    const a = await run(fakeArm({ [MAIN.namespace]: filler(9) }));
    expect(a).toMatchObject({ namespace: MAIN.namespace, hub: BASE, hubIsNew: true, sticky: false });
  });
  it('10 hubs in the main namespace: it goes to the first SPILL namespace (10 + 1 > 10)', async () => {
    const a = await run(fakeArm({ [MAIN.namespace]: filler(10), [SPILL1]: [] }));
    expect(a).toMatchObject({ namespace: SPILL1, hub: BASE, hubIsNew: true });
    expect(a.cfg).toEqual({ ...MAIN, namespace: SPILL1 });
  });
  it('main and spill1 both full: spill2 is used, in configured order', async () => {
    const a = await run(fakeArm({ [MAIN.namespace]: filler(10), [SPILL1]: filler(10, 'x'), [SPILL2]: filler(3, 'y') }));
    expect(a.namespace).toBe(SPILL2);
  });
  it('an item that needs a -out sink needs TWO slots: at 9 hubs it spills, at 8 it stays on main', async () => {
    const at9 = await run(fakeArm({ [MAIN.namespace]: filler(9), [SPILL1]: [] }), { needsSinkHub: true });
    expect(at9.namespace).toBe(SPILL1);
    const at8 = await run(fakeArm({ [MAIN.namespace]: filler(8), [SPILL1]: [] }), { needsSinkHub: true });
    expect(at8.namespace).toBe(MAIN.namespace);
    expect(at8.sinkHub).toBe(`${BASE}-out`);
  });
  it("a spill hub's sink is per hub, in the hub's own namespace", async () => {
    expect(sinkHubForSharedHub(`${BASE}-2`)).toBe(`${BASE}-2-out`);
  });
});

describe('consumer-group threshold: an existing hub', () => {
  const full = (n: number) => fakeArm(
    { [MAIN.namespace]: [BASE], [SPILL1]: [] },
    { [`${MAIN.namespace}/${BASE}`]: cgs(n) },
  );
  it('a hub holding 18 groups takes an item needing 2 (18 + 2 <= 20): reused, not created', async () => {
    const a = await run(full(18));
    expect(a).toMatchObject({ namespace: MAIN.namespace, hub: BASE, hubIsNew: false });
  });
  it('a hub holding 19 groups cannot (19 + 2 > 20): the item goes to <base>-2', async () => {
    const a = await run(full(19));
    expect(a).toMatchObject({ hub: `${BASE}-2`, hubIsNew: true, namespace: MAIN.namespace });
    expect(a.sinkHub).toBe(`${BASE}-2-out`);
  });
  it('groups the item ALREADY owns on the hub are not counted twice (19 present incl. both of its own -> fits)', async () => {
    const mine = placement().consumerGroups;
    const a = await run(fakeArm(
      { [MAIN.namespace]: [BASE] },
      { [`${MAIN.namespace}/${BASE}`]: [...cgs(17), ...mine] },
    ));
    expect(a.hub).toBe(BASE);
  });
  it('<base>-2 living in a SPILL namespace is found and reused when <base> is full', async () => {
    const a = await run(fakeArm(
      { [MAIN.namespace]: [BASE, ...filler(9)], [SPILL1]: [`${BASE}-2`] },
      { [`${MAIN.namespace}/${BASE}`]: cgs(20), [`${SPILL1}/${BASE}-2`]: cgs(5) },
    ));
    expect(a).toMatchObject({ namespace: SPILL1, hub: `${BASE}-2`, hubIsNew: false });
  });
  it('all of an item\'s groups land on ONE hub: <base> at 19 never takes "just one" of the two', async () => {
    const a = await run(full(19));
    expect(a.hub).not.toBe(BASE);
  });
});

describe('STICKY: a recorded hub + namespace are returned and never re-placed', () => {
  it('recorded spill hub + spill namespace come back exactly (one hub LIST to prove it exists, ZERO consumer-group reads), even though the hub is "full"', async () => {
    const arm = fakeArm({ [MAIN.namespace]: filler(10), [SPILL1]: [`${BASE}-2`] }, { [`${SPILL1}/${BASE}-2`]: cgs(20) });
    const state = { transportHub: `${BASE}-2`, eventHubNamespace: SPILL1 };
    const a = await allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state,
      placement: resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state }),
      main: MAIN, spillNamespaces: [SPILL1], deps: arm.deps,
    });
    expect(a).toMatchObject({ hub: `${BASE}-2`, namespace: SPILL1, sticky: true, hubIsNew: false });
    // Breaks if the allocator re-places (it would list EVERY namespace and the groups).
    expect(arm.listHubs).toHaveBeenCalledTimes(1);
    expect(arm.listHubs).toHaveBeenCalledWith(expect.objectContaining({ namespace: SPILL1 }));
    expect(arm.listConsumerGroups).not.toHaveBeenCalled();
  });
  it('the server-owned receipt namespace wins over the top-level state key', async () => {
    const state = {
      transportHub: BASE,
      eventHubNamespace: MAIN.namespace,
      provisioning: { secondaryIds: { eventHubNamespace: SPILL1 } },
    };
    const a = await allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state, placement: placement(), main: MAIN, spillNamespaces: [SPILL1], deps: fakeArm({ [SPILL1]: [BASE] }).deps,
    });
    expect(a.namespace).toBe(SPILL1);
  });
  it('a recorded hub with NO recorded namespace (pre-spill item) stays on the main namespace', async () => {
    const a = await allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state: { transportHub: BASE }, placement: placement(), main: MAIN, spillNamespaces: [SPILL1], deps: fakeArm({ [MAIN.namespace]: [BASE] }).deps,
    });
    expect(a).toMatchObject({ namespace: MAIN.namespace, hub: BASE, sticky: true });
  });
  it('FAIL CLOSED (c): a recorded namespace that is not main or configured spill THROWS - never a silent fall back to main (breaking input: recorded ns-main-spill2, configured [spill1])', async () => {
    const state = { transportHub: `${BASE}-2`, eventHubNamespace: SPILL2 };
    let err: unknown;
    try { eventHubsConfigForItem(state, { main: MAIN, spillNamespaces: [SPILL1] }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EventHubsNamespaceNotConfiguredError);
    const e = err as EventHubsNamespaceNotConfiguredError;
    expect(e.code).toBe(EH_NAMESPACE_NOT_CONFIGURED);
    expect(e.status).toBe(409);
    expect(e.message).toContain(`'${SPILL2}'`);
    expect(e.message).toContain('no longer configured');
    expect(e.message).toContain('did NOT fall back to the main namespace');
    expect(isClassifiedEventHubsPlacementError(e)).toBe(true);
    // Data-plane helper fails closed too.
    expect(() => eventHubsNamespaceForItem(state, { mainNamespace: MAIN.namespace, spillNamespaces: [SPILL1] }))
      .toThrow(EventHubsNamespaceNotConfiguredError);
    // Positive control: a CONFIGURED spill namespace still resolves.
    expect(eventHubsConfigForItem({ ...state, eventHubNamespace: SPILL1 }, { main: MAIN, spillNamespaces: [SPILL1] }).namespace).toBe(SPILL1);
    expect(eventHubsNamespaceForItem({ ...state, eventHubNamespace: SPILL1 }, { mainNamespace: MAIN.namespace, spillNamespaces: [SPILL1] })).toBe(SPILL1);
  });
  it('FAIL CLOSED (c) through the allocator: sticky item on a de-configured spill namespace throws before any ARM call', async () => {
    const arm = fakeArm({ [MAIN.namespace]: [BASE] });
    const state = { transportHub: `${BASE}-2`, eventHubNamespace: SPILL2 };
    await expect(allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state,
      placement: resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state }),
      main: MAIN, spillNamespaces: [SPILL1], deps: arm.deps,
    })).rejects.toMatchObject({ code: EH_NAMESPACE_NOT_CONFIGURED });
    expect(arm.listHubs).not.toHaveBeenCalled();
  });
  it('FAIL CLOSED (b): a user-written transportHub <base>-9 that does not exist is NOT reused or created - the item is re-placed (breaking input: transportHub=<base>-9 with only <base> existing)', async () => {
    const arm = fakeArm({ [MAIN.namespace]: [BASE] });
    const state = { transportHub: `${BASE}-9`, eventHubNamespace: MAIN.namespace, sinks: [{ name: 'd1' }] };
    const a = await allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state,
      placement: resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state }),
      main: MAIN, spillNamespaces: [SPILL1], deps: arm.deps,
    });
    expect(a.hub).not.toBe(`${BASE}-9`);
    expect(a).toMatchObject({ hub: BASE, sticky: false, hubIsNew: false });
    // Positive control: when <base>-9 DOES exist it is reused.
    const b = await allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state,
      placement: resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state }),
      main: MAIN, spillNamespaces: [SPILL1], deps: fakeArm({ [MAIN.namespace]: [BASE, `${BASE}-9`] }).deps,
    });
    expect(b).toMatchObject({ hub: `${BASE}-9`, sticky: true });
  });
  it('sticky path: an ARM read failure is "could not read", never a reuse of an unverified hub', async () => {
    const deps: EventHubsAllocatorDeps = {
      listHubs: vi.fn(async () => { throw new EventHubsArmError(503, 'down', 'x'); }),
      listConsumerGroups: vi.fn(),
    };
    const state = { transportHub: BASE, eventHubNamespace: MAIN.namespace };
    await expect(allocateEventstreamHub({
      workspaceId: WS, itemId: 'it1', state, placement: placement(), main: MAIN, spillNamespaces: [], deps,
    })).rejects.toBeInstanceOf(EventHubsCapacityUnreadableError);
  });
});

describe('exhaustion is classified and TRUE', () => {
  it('every namespace at 10 hubs: eventhubs_capacity_exhausted naming the hub cap, the counts and the bicep remedy', async () => {
    let err: unknown;
    try {
      await run(fakeArm({ [MAIN.namespace]: filler(10), [SPILL1]: filler(10, 'a'), [SPILL2]: filler(10, 'b') }));
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EventHubsCapacityExhaustedError);
    // The existing handlers (routes, installer) map this class too.
    expect(err).toBeInstanceOf(EventHubConsumerGroupCapError);
    const e = err as EventHubsCapacityExhaustedError;
    expect(e.code).toBe(EH_CAPACITY_EXHAUSTED);
    expect(e.capKind).toBe('hubs_per_namespace');
    expect(e.cap).toBe(10);
    expect(e.message).toContain('10 hubs per namespace');
    expect(e.message).toContain(`'${MAIN.namespace}' 10/10 hubs`);
    expect(e.message).toContain(`'${SPILL2}' 10/10 hubs`);
    // R7: the remedy names the ROOT param main.bicep actually passes (editing the
    // module default `spillNamespaceCount` does nothing). Breaking input: the old text.
    expect(e.message).toContain('`eventHubSpillNamespaceCount`');
    expect(e.message).toContain('platform/fiab/bicep/main.bicep');
    expect(e.message).toContain('params/commercial-full.bicepparam');
    expect(e.message).not.toContain('eventhubs.bicep');
    expect(e.message).not.toMatch(/(?<!eventHub)spillNamespaceCount/);
    expect(e.message).toContain('Dedicated Event Hub');
  });
  it('5c: with NO spill namespace configured (the live adopted estate) the remedy does NOT tell the operator to raise a count that changes nothing', async () => {
    // Breaking input: the pre-5c text said "0 spill namespace(s) are configured now; raise the ROOT
    // parameter `eventHubSpillNamespaceCount` ... (default 1 ...)" - false on an adopted namespace.
    let err: unknown;
    try {
      await run(fakeArm({ [MAIN.namespace]: filler(10) }), { spillNamespaces: [] });
    } catch (e) { err = e; }
    const e = err as EventHubsCapacityExhaustedError;
    expect(e.code).toBe(EH_CAPACITY_EXHAUSTED);
    expect(e.message).toContain(`'${MAIN.namespace}' 10/10 hubs`);
    expect(e.message).toContain('NO spill namespace is configured');
    expect(e.message).toContain('rg-csa-loom-*');
    expect(e.message).toContain('customer-owned adopted namespace gets no spill namespace');
    expect(e.message).toContain('delete unused Event Hubs');
    expect(e.message).not.toContain('0 spill namespace(s) are configured now');
    expect(e.message).not.toContain('raise the ROOT parameter');
  });
  it('5c: with spill namespaces configured the raise-the-count remedy is still given (it is true there)', async () => {
    let err: unknown;
    try {
      await run(fakeArm({ [MAIN.namespace]: filler(10), [SPILL1]: filler(10, 'a'), [SPILL2]: filler(10, 'b') }));
    } catch (e) { err = e; }
    const m = (err as EventHubsCapacityExhaustedError).message;
    expect(m).toContain('2 spill namespace(s) are configured now');
    expect(m).toContain('raise the ROOT parameter');
    expect(m).not.toContain('NO spill namespace is configured');
  });
  it('when the workspace hub is ALSO full of consumer groups the message names that cap too (and the hub that tripped it)', async () => {
    let err: unknown;
    try {
      await run(fakeArm(
        { [MAIN.namespace]: [BASE, ...filler(9)], [SPILL1]: filler(10, 'a'), [SPILL2]: filler(10, 'b') },
        { [`${MAIN.namespace}/${BASE}`]: cgs(20) },
      ));
    } catch (e) { err = e; }
    const e = err as EventHubsCapacityExhaustedError;
    expect(e.code).toBe(EH_CAPACITY_EXHAUSTED);
    expect(e.message).toContain('cap 20 per hub');
    expect(e.message).toContain(`'${BASE}' holds 20`);
  });
  it('an item whose own groups exceed a single hub (needs 20, +$Default = 21) is a consumer-group-cap error, and says spill does not help', async () => {
    const dests = Array.from({ length: 19 }, (_, i) => ({ name: `d${i}` })); // 1 asa + 19 = 20 groups
    const state = { sinks: dests };
    const p = resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state });
    expect(p.consumerGroups).toHaveLength(20);
    let err: unknown;
    try {
      await allocateEventstreamHub({ workspaceId: WS, itemId: 'it1', state, placement: p, main: MAIN, spillNamespaces: [SPILL1], deps: fakeArm({}).deps });
    } catch (e) { err = e; }
    const e = err as EventHubsCapacityExhaustedError;
    expect(e.capKind).toBe('consumer_groups_per_hub');
    expect(e.message).toContain('20 consumer groups per event hub');
    expect(e.message).toContain('does not help');
  });
});

describe('an ARM READ failure is "could not read", never "full"', () => {
  it('listing hubs fails with 403: unreadable code, says capacity was NOT determined, is NOT an exhaustion', async () => {
    const arm = fakeArm({});
    arm.listHubs.mockRejectedValueOnce(new EventHubsArmError(403, 'denied', 'forbidden'));
    let err: unknown;
    try { await run(arm); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(EventHubsCapacityUnreadableError);
    expect(err).not.toBeInstanceOf(EventHubsCapacityExhaustedError);
    const e = err as EventHubsCapacityUnreadableError;
    expect(e.code).toBe(EH_CAPACITY_UNREADABLE);
    expect(e.code).not.toBe(EH_CAPACITY_EXHAUSTED);
    expect(e.message).toContain("Could not read Event Hubs namespace 'ns-main' (ARM 403)");
    expect(e.message).toContain('not a capacity failure');
    // No capacity claim in the text.
    expect(e.message).not.toMatch(/10 hubs|20 consumer groups|SpillNamespaceCount/);
  });
  it('a SPILL namespace that cannot be read fails closed too (a partial read is never treated as room)', async () => {
    const arm = fakeArm({ [MAIN.namespace]: filler(3) });
    arm.listHubs.mockImplementation(async (cfg: { namespace: string }) => {
      if (cfg.namespace === SPILL1) throw new Error('timeout');
      return filler(3).map((name) => ({ name }));
    });
    await expect(run(arm)).rejects.toMatchObject({ code: EH_CAPACITY_UNREADABLE, namespace: SPILL1 });
  });
  it('listing consumer groups fails: unreadable, not "the hub is full"', async () => {
    const arm = fakeArm({ [MAIN.namespace]: [BASE] });
    arm.listConsumerGroups.mockRejectedValueOnce(new EventHubsArmError(500, '', 'boom'));
    await expect(run(arm)).rejects.toMatchObject({ code: EH_CAPACITY_UNREADABLE });
  });
});

describe('name helpers the allocator relies on', () => {
  it('ordinal: base=1, -2=2, -10=10; -out, -1, -0, -02 and another workspace are NOT workspace hubs', () => {
    expect(sharedWorkspaceHubOrdinal(BASE, WS)).toBe(1);
    expect(sharedWorkspaceHubOrdinal(`${BASE}-2`, WS)).toBe(2);
    expect(sharedWorkspaceHubOrdinal(`${BASE}-10`, WS)).toBe(10);
    expect(sharedWorkspaceHubOrdinal(`${BASE}-out`, WS)).toBeNull();
    expect(sharedWorkspaceHubOrdinal(`${BASE}-2-out`, WS)).toBeNull();
    expect(sharedWorkspaceHubOrdinal(`${BASE}-1`, WS)).toBeNull();
    expect(sharedWorkspaceHubOrdinal(`${BASE}-0`, WS)).toBeNull();
    expect(sharedWorkspaceHubOrdinal(`${BASE}-02`, WS)).toBeNull();
    expect(sharedWorkspaceHubOrdinal(sharedWorkspaceEventHubName('ws-2'), WS)).toBeNull();
  });
  it('placement keeps an item that is recorded on <base>-3 there (sync half of stickiness)', () => {
    const p = resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state: { transportHub: `${BASE}-3` } });
    expect(p).toMatchObject({ mode: 'shared', hub: `${BASE}-3` });
    // ...but a recorded hub of ANOTHER workspace is not adopted.
    const q = resolveEventstreamHubPlacement({ itemId: 'it1', displayName: 'x', workspaceId: WS, state: { transportHub: sharedWorkspaceEventHubName('ws-2') } });
    expect(q.hub).toBe(BASE);
  });
  it('LOOM_EVENTHUB_SPILL_NAMESPACES: comma list, trimmed, de-duplicated (case-insensitive), order kept', () => {
    expect(spillNamespacesFromEnv({ LOOM_EVENTHUB_SPILL_NAMESPACES: ' a , b,A,, c ' } as any)).toEqual(['a', 'b', 'c']);
    expect(spillNamespacesFromEnv({} as any)).toEqual([]);
  });
});
