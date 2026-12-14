/**
 * #5348 review round 1: B1 (a Databricks workspace's folded power word must not drop stopped
 * children) and B2 (only an ARM GET of the entry's OWN resource answering ResourceNotFound /
 * ResourceGroupNotFound is "absent"). Error strings are PRODUCED by the real arm-client and the
 * real Databricks client (fetch mocked), never retyped.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'TOK', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
const getToken = vi.fn(async () => ({ token: 'tok' }));
vi.mock('@/lib/azure/aca-managed-identity', () => {
  class Cred { async getToken() { return { token: 'TOK', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { AcaManagedIdentityCredential: Cred, loomServerCredential: { getToken: (...a: unknown[]) => (getToken as (...x: unknown[]) => unknown)(...a) } };
});
const fetchWithTimeout = vi.fn();
vi.mock('@/lib/azure/fetch-with-timeout', () => ({ fetchWithTimeout: (...a: unknown[]) => fetchWithTimeout(...a) }));

import { armGet } from '@/lib/azure/arm-client';
import { listUserClusters } from '@/lib/azure/databricks-estate-client';
import { isOwnResourceAbsent } from '../pause-absent';
import { classifyTagReadFailure } from '../pause-discovery-classify';
import {
  armPowerReading, confirmResume, deriveResumeState,
  type EstatePowerState, type PausedResourceSnapshot,
} from '../pause-state';
import { reconcilePreviousSnapshot } from '../pause-carry-forward';
import { planPause, pollResume, startPause, startResume, type EstateActuator, type PowerRead } from '../pause-orchestrator';
import type { DiscoveredResource } from '../pause-inventory';

const SUB = '00000000-0000-0000-0000-000000000000';
const RG = 'rg-csa-loom-admin-usgovvirginia';
const VM_ID = `/subscriptions/${SUB}/resourceGroups/${RG}/providers/Microsoft.Compute/virtualMachines/vm-loom-pbigw`;
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

/** The exact text arm-client throws for an ARM GET answered with this status and body. */
async function realArmError(path: string, status: number, body: string): Promise<string> {
  // arm-client sends through fetchWithTimeout, which this file mocks for the Databricks client too.
  fetchWithTimeout.mockImplementation(async () => new Response(body, { status }));
  try { await armGet(path); } catch (e) { return (e as Error).message; }
  throw new Error('armGet did not throw');
}
const body404 = (code: string) =>
  `{"error":{"code":"${code}","message":"The Resource was not found."}}`;
const withReading = (e: PausedResourceSnapshot) => e;

function entry(id: string, type: string, name: string, over: Partial<PausedResourceSnapshot> = {}): PausedResourceSnapshot {
  return {
    resourceId: id, resourceType: type, name, resourceGroup: RG, subscriptionId: SUB,
    prePausePowerState: 'Online', powerStateSource: 'arm', powerStateReadAt: '2026-12-14T00:00:00.000Z', powerStateApiVersion: 'x',
    ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' }, ...over,
  };
}
const vmEntry = () => entry(VM_ID, 'microsoft.compute/virtualmachines', 'vm-loom-pbigw');

describe('B2: the strict absent predicate', () => {
  it('the real GCC-High VM message (own-resource GET, 404 ResourceNotFound) IS absent, in confirmResume and in carry-forward', async () => {
    const err = await realArmError(`${VM_ID}?api-version=2024-03-01&$expand=instanceView`, 404, body404('ResourceNotFound'));
    expect(err).toContain('failed 404');
    expect(err).toContain('ARM GET');
    expect(isOwnResourceAbsent(err, VM_ID)).toBe(true);
    expect(confirmResume(vmEntry(), null, err).confirmation).toBe('confirmed-absent');
    const plan = await reconcilePreviousSnapshot({ resources: [vmEntry()] }, { readPower: async () => ({ reading: null, error: err }) });
    expect(plan.dropped.map((d) => d.reason)).toEqual(['absent']);
    expect(plan.refusal).toBeUndefined();
  });

  it('ResourceGroupNotFound on the resource\'s own GET is absent too', async () => {
    const err = await realArmError(`${VM_ID}?api-version=2024-03-01`, 404, body404('ResourceGroupNotFound'));
    expect(isOwnResourceAbsent(err, VM_ID)).toBe(true);
  });

  const rejected: Array<[string, () => Promise<string>]> = [
    ['SubscriptionNotFound', () => realArmError(`${VM_ID}?api-version=1`, 404, body404('SubscriptionNotFound'))],
    ['ParentResourceNotFound', () => realArmError(`${VM_ID}?api-version=1`, 404, body404('ParentResourceNotFound'))],
    ['a bare 404 with an empty body', () => realArmError(`${VM_ID}?api-version=1`, 404, '')],
    ['a 404 whose body carries no error code', () => realArmError(`${VM_ID}?api-version=1`, 404, '{"message":"nope"}')],
    ['a 404 on a DIFFERENT path (the app revisions list)', () => realArmError(`${VM_ID}/revisions?api-version=1`, 404, body404('ResourceNotFound'))],
    ['a 404 on ANOTHER resource id', () => realArmError(`${VM_ID.replace('vm-loom-pbigw', 'other')}?api-version=1`, 404, body404('ResourceNotFound'))],
    ['a 403 whose body mentions ResourceNotFound', () => realArmError(`${VM_ID}?api-version=1`, 403, body404('ResourceNotFound'))],
    ['the Databricks client\'s data-plane 404', async () => {
      fetchWithTimeout.mockImplementation(async () => new Response(body404('ResourceNotFound'), { status: 404 }));
      try { await listUserClusters('adb-1.2.azuredatabricks.net'); } catch (e) { return (e as Error).message; }
      throw new Error('databricks client did not throw');
    }],
  ];
  it.each(rejected)('%s stays unknown in confirmResume AND refuses in carry-forward', async (_n, make) => {
    const err = await make();
    // The producer really ran (a junk message would make every assertion below pass vacuously).
    expect(err).toMatch(/failed (403|404)/);
    expect(isOwnResourceAbsent(err, VM_ID)).toBe(false);
    const o = confirmResume(vmEntry(), null, err);
    expect(o.confirmation).toBe('unknown');
    const plan = await reconcilePreviousSnapshot({ resources: [vmEntry()] }, { readPower: async () => ({ reading: null, error: err }) });
    expect(plan.refusal).toContain('vm-loom-pbigw');
    expect(plan.dropped).toEqual([]);
  });

  it('CONTROL: the discovery classifier is unchanged and WOULD have called SubscriptionNotFound / a bare 404 absent (why a stricter one exists)', async () => {
    const sub = await realArmError(`${VM_ID}?api-version=1`, 404, body404('SubscriptionNotFound'));
    expect(classifyTagReadFailure(sub)).toBe('absent');
    expect(isOwnResourceAbsent(sub, VM_ID)).toBe(false);
  });

  it('a throttled read that mentions ResourceNotFound is not absent', () => {
    expect(isOwnResourceAbsent(`ARM GET ${VM_ID} was throttled (429) ResourceNotFound`, VM_ID)).toBe(false);
  });

  it('an all-absent verdict still needs the strict shape: one SubscriptionNotFound among absents is unknown, so RESUME_FAILED lists it', async () => {
    const good = await realArmError(`${VM_ID}?api-version=1`, 404, body404('ResourceNotFound'));
    const bad = await realArmError(`${VM_ID}?api-version=1`, 404, body404('SubscriptionNotFound'));
    const a = entry(VM_ID, 'microsoft.compute/virtualmachines', 'a');
    const b = entry(`${VM_ID}-2`, 'microsoft.compute/virtualmachines', 'b');
    const v = deriveResumeState({ resources: [a, b] }, [confirmResume(a, null, good), confirmResume(b, null, bad)]);
    expect(v.state).toBe('RESUME_FAILED');
    expect(v.unconfirmed.map((u) => u.confirmation)).toEqual(['unknown']);
  });
});

// ---------------------------------------------------------------------------------------------
// B1: Databricks children
// ---------------------------------------------------------------------------------------------
const DBX_ID = `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.Databricks/workspaces/dbx-one`;
const CH_A = { kind: 'cluster' as const, id: 'cl-A', name: 'cluster-A', priorState: 'RUNNING' };
const CH_B = { kind: 'sql-warehouse' as const, id: 'wh-B', name: 'warehouse-B', priorState: 'RUNNING', autoStopMins: 10 };
const dbxEntry = () => entry(DBX_ID, 'microsoft.databricks/workspaces', 'dbx-one', { children: [CH_A, CH_B] });
const ws: DiscoveredResource = {
  resourceId: DBX_ID, resourceType: 'microsoft.databricks/workspaces', name: 'dbx-one', resourceGroup: 'rg', subscriptionId: SUB,
  tags: { 'loom-estate-id': 'e1' }, discoverySource: 'arm-rg-list',
};

/** A workspace whose children have these raw states. Reads Online when any runs (the FOLDED word). */
function dbxWorld(states: Record<string, string>) {
  const calls = { paused: [] as string[], resumed: [] as Array<{ id: string; children?: PausedResourceSnapshot['children'] }> };
  const actuator: EstateActuator = {
    readTags: async () => ({ 'loom-estate-id': 'e1' }),
    readPower: async (r): Promise<PowerRead> => {
      const running = Object.entries(states).filter(([, s]) => s === 'RUNNING');
      const all = [CH_A, CH_B];
      return {
        reading: armPowerReading({ resourceId: r.resourceId, powerState: running.length ? 'Online' : 'Paused', armApiVersion: 'x' }),
        children: all.filter((c) => states[c.id] === 'RUNNING'),
        childStates: Object.entries(states).map(([id, state]) => ({ id, state })),
      };
    },
    pause: async (c, e) => { calls.paused.push(c.resource.name); for (const ch of e?.children ?? []) states[ch.id] = 'TERMINATED'; return { ok: true, detail: 'stopped' }; },
    resume: async (e) => { calls.resumed.push({ id: e.resourceId, children: e.children }); for (const ch of e.children ?? []) states[ch.id] = 'RUNNING'; return { ok: true, detail: 'started' }; },
    probeServable: async () => ({ servable: true, probed: true, detail: 'ok' }),
  };
  return { actuator, calls, states };
}
const dbxPlan = () => planPause([ws], { scope: { kind: 'explicit-inventory', estateId: 'e1' }, selfAppName: 'loom-console' });
const ctx = (carried?: PausedResourceSnapshot[]) => ({
  snapshotId: 's2', tenantId: 't', estateId: 'e1', selfAppName: 'loom-console', readManifest: async () => null, ...(carried ? { carried } : {}),
});

describe('B1: a workspace with children [A running, B stopped]', () => {
  it('reconcile carries ONLY the stopped child B with its original record (the folded Online word must not drop it)', async () => {
    const w = dbxWorld({ 'cl-A': 'RUNNING', 'wh-B': 'TERMINATED' });
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w.actuator);
    // Breaks if the entry is dropped as "running" because the workspace reads Online.
    expect(plan.dropped).toEqual([]);
    expect(plan.carried).toHaveLength(1);
    expect(plan.carried[0].children).toEqual([CH_B]);
  });

  it('pause then resume restarts BOTH A and B, with B\'s original autoStop record, no duplicates', async () => {
    const w = dbxWorld({ 'cl-A': 'RUNNING', 'wh-B': 'TERMINATED' });
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w.actuator);
    const run = await startPause(dbxPlan(), w.actuator, ctx(plan.carried));
    const e = run.snapshot.resources.find((r) => r.resourceId === DBX_ID)!;
    expect(e.children?.map((c) => c.id).sort()).toEqual(['cl-A', 'wh-B']);
    expect(e.children?.find((c) => c.id === 'wh-B')).toEqual(CH_B);
    expect(w.states).toEqual({ 'cl-A': 'TERMINATED', 'wh-B': 'TERMINATED' });
    await startResume(run.snapshot, w.actuator);
    expect(w.calls.resumed).toHaveLength(1);
    expect(w.states).toEqual({ 'cl-A': 'RUNNING', 'wh-B': 'RUNNING' });
  });

  it('CONTROL: without carrying, B is lost and a resume never restarts it (the defect)', async () => {
    const w = dbxWorld({ 'cl-A': 'RUNNING', 'wh-B': 'TERMINATED' });
    const run = await startPause(dbxPlan(), w.actuator, ctx());
    await startResume(run.snapshot, w.actuator);
    expect(w.states['wh-B']).toBe('TERMINATED');
  });

  it('every child stopped (workspace reads Paused): the carried entry keeps both children', async () => {
    const w = dbxWorld({ 'cl-A': 'TERMINATED', 'wh-B': 'STOPPED' });
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w.actuator);
    expect(plan.carried[0].children?.map((c) => c.id)).toEqual(['cl-A', 'wh-B']);
    const run = await startPause(dbxPlan(), w.actuator, ctx(plan.carried));
    expect(run.snapshot.resources[0].children?.map((c) => c.id)).toEqual(['cl-A', 'wh-B']);
    expect(w.calls.paused).toEqual([]);
  });

  it('a deleted child (not listed any more) is not carried; if none is left the entry is dropped', async () => {
    const w = dbxWorld({ 'cl-A': 'RUNNING' }); // wh-B gone
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w.actuator);
    expect(plan.carried).toEqual([]);
    const w2 = dbxWorld({});
    const plan2 = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w2.actuator);
    expect(plan2.carried).toEqual([]);
    expect(plan2.refusal).toBeUndefined();
  });

  it.each([
    ['a child mid-start', { 'cl-A': 'RUNNING', 'wh-B': 'STARTING' }, 'warehouse-B is STARTING'],
    ['a child in an unrecognised state', { 'cl-A': 'RUNNING', 'wh-B': 'WEIRD' }, 'warehouse-B is WEIRD'],
  ])('%s refuses the pause and names the child', async (_n, states, why) => {
    const w = dbxWorld(states);
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, w.actuator);
    expect(plan.refusal).toContain('dbx-one');
    expect(plan.refusal).toContain(why);
    expect(w.calls.paused).toEqual([]);
  });

  it('child states missing from the read refuse (not "no children")', async () => {
    const plan = await reconcilePreviousSnapshot({ resources: [dbxEntry()] }, {
      readPower: async (r) => ({ reading: armPowerReading({ resourceId: r.resourceId, powerState: 'Online', armApiVersion: 'x' }), children: [CH_A] }),
    });
    expect(plan.refusal).toContain('was not established');
  });
});

// ---------------------------------------------------------------------------------------------
// Two failed-resume cycles over a mixed set
// ---------------------------------------------------------------------------------------------
describe('two pause / failed-resume cycles keep every original restore entry', () => {
  const E = 'e1';
  const id = (t: string, n: string) => `/subscriptions/${SUB}/resourceGroups/rg/providers/${t}/${n}`;
  const POOL = id('Microsoft.Synapse', 'workspaces/syn/sqlPools/loompool');
  const VM = id('Microsoft.Compute', 'virtualMachines/vm-up');
  const VM_GONE = id('Microsoft.Compute', 'virtualMachines/vm-gone');
  const APP = id('Microsoft.App', 'containerApps/app-x');
  const PG = id('Microsoft.DBforPostgreSQL', 'flexibleServers/pg-one');
  const TYPE: Record<string, string> = {
    [POOL]: 'microsoft.synapse/workspaces/sqlpools', [VM]: 'microsoft.compute/virtualmachines', [VM_GONE]: 'microsoft.compute/virtualmachines',
    [APP]: 'microsoft.app/containerapps', [PG]: 'microsoft.dbforpostgresql/flexibleservers',
  };
  const NAME = (i: string) => i.split('/').pop()!;
  interface W { state: EstatePowerState; min?: number; max?: number }
  const resources = (ids: string[]): DiscoveredResource[] => ids.map((rid) => ({
    resourceId: rid, resourceType: TYPE[rid], name: NAME(rid), resourceGroup: 'rg', subscriptionId: SUB, discoverySource: 'arm-rg-list',
    tags: { 'loom-estate-id': E, ...(rid === PG ? { 'loom-estate-pause-consumers': 'app-x' } : {}) },
  }));
  function actuatorFor(world: Map<string, W>, log: string[]): EstateActuator {
    return {
      readTags: async (rid) => resources([rid])[0].tags ?? null,
      readPower: async (r): Promise<PowerRead> => {
        const w = world.get(r.resourceId);
        if (!w) return { reading: null, error: `ARM GET ${r.resourceId}?api-version=x failed 404: ${body404('ResourceNotFound')}` };
        return {
          reading: armPowerReading({ resourceId: r.resourceId, powerState: w.state, armApiVersion: 'x' }),
          sku: { name: r.resourceId === POOL ? 'DW200c' : 'Standard_D2', capacity: 200 },
          ...(w.min === undefined ? {} : { scale: { minReplicas: w.min, maxReplicas: w.max } }),
        };
      },
      pause: async (c) => {
        const w = world.get(c.resource.resourceId)!;
        log.push(`pause:${c.resource.name}`);
        if (c.resource.resourceType === 'microsoft.app/containerapps') { w.min = 0; w.state = 'Paused'; } else w.state = 'Paused';
        return { ok: true, detail: 'paused' };
      },
      resume: async (e) => {
        const w = world.get(e.resourceId)!;
        log.push(`resume:${e.name}`);
        w.state = 'Online';
        if (e.scale) { w.min = e.scale.minReplicas; w.max = e.scale.maxReplicas; }
        return { ok: true, detail: 'resumed' };
      },
      probeServable: async () => ({ servable: true, probed: true, detail: 'ok' }),
    };
  }
  const pick = (e: PausedResourceSnapshot) => ({ id: e.resourceId, pre: e.prePausePowerState, sku: e.sku, scale: e.scale, children: e.children, consumers: e.consumers });
  const drain = { attempts: 1, delayMs: 0, budgetMs: 1000 };

  async function pauseOnce(world: Map<string, W>, prev: { resources: PausedResourceSnapshot[] } | null, log: string[], inPop: string[]) {
    const act = actuatorFor(world, log);
    const carry = prev ? await reconcilePreviousSnapshot(prev, act) : null;
    expect(carry?.refusal).toBeUndefined();
    const p = planPause(resources(inPop), { scope: { kind: 'explicit-inventory', estateId: E }, selfAppName: 'loom-console' });
    const run = await startPause(p, act, {
      snapshotId: 'sx', tenantId: 't', estateId: E, selfAppName: 'loom-console', readManifest: async () => null,
      consumerDrain: drain, ...(carry && carry.carried.length ? { carried: carry.carried } : {}),
    });
    return { run, carry };
  }

  it('final restore entries equal the originals (the absent VM aside), and a resume restarts them all', async () => {
    const world = new Map<string, W>([
      [POOL, { state: 'Online' }], [VM, { state: 'Online' }], [VM_GONE, { state: 'Online' }],
      [APP, { state: 'Online', min: 1, max: 3 }], [PG, { state: 'Online' }],
    ]);
    const log: string[] = [];
    // Cycle 0: the original pause of the whole set.
    const s0 = (await pauseOnce(world, null, log, [POOL, VM, VM_GONE, APP, PG])).run.snapshot;
    expect(s0.resources.map((r) => NAME(r.resourceId)).sort()).toEqual(['app-x', 'loompool', 'pg-one', 'vm-gone', 'vm-up']);
    const originals = new Map(s0.resources.map((r) => [r.resourceId, pick(r)]));
    expect(originals.get(PG)?.consumers).toEqual(['app-x']);
    expect(originals.get(APP)?.scale).toEqual({ minReplicas: 1, maxReplicas: 3 });

    // Failed resume #1: only the VM came back; the pool login failed, the app and server stayed down, the other VM was deleted.
    world.get(VM)!.state = 'Online'; world.delete(VM_GONE);
    const c1 = await pauseOnce(world, s0, log, [POOL, VM, APP, PG]);
    expect(c1.carry!.dropped.map((d) => `${NAME(d.resourceId)}:${d.reason}`).sort()).toEqual(['vm-gone:absent', 'vm-up:running']);
    const s1 = c1.run.snapshot;

    // Failed resume #2: the VM came back again; everything else is still down.
    world.get(VM)!.state = 'Online';
    const c2 = await pauseOnce(world, s1, log, [POOL, VM, APP, PG]);
    const s2 = c2.run.snapshot;

    const final = new Map(s2.resources.map((r) => [r.resourceId, pick(r)]));
    // Breaks if any cycle captured a still-stopped resource fresh: pre would read Paused / scale min 0.
    for (const rid of [POOL, VM, APP, PG]) expect(final.get(rid)).toEqual(originals.get(rid));
    expect(final.has(VM_GONE)).toBe(false);
    expect(s2.resources).toHaveLength(4);

    // The resume of the last snapshot restarts all four (nothing is left off for good).
    log.length = 0;
    const act = actuatorFor(world, log);
    const resumed = await startResume(s2, act);
    // The app is HELD until its database reads Online (phase C); the next poll releases it.
    expect(resumed.snapshot.resumeHeld?.map((h) => NAME(h.resourceId))).toEqual(['app-x']);
    await pollResume(resumed.snapshot, act);
    expect(log.filter((l) => l.startsWith('resume:')).sort()).toEqual(['resume:app-x', 'resume:loompool', 'resume:pg-one', 'resume:vm-up']);
    expect(world.get(APP)).toMatchObject({ state: 'Online', min: 1, max: 3 });
    expect(world.get(POOL)?.state).toBe('Online');
    void withReading;
  });
});
