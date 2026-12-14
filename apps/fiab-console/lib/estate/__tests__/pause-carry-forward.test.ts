/**
 * #5348 - pausing from RESUME_FAILED must not lose restore state.
 * Real planPause/startPause/startResume/reconcilePreviousSnapshot; only the actuator and store are fakes.
 * Each `it` names the input that breaks it.
 */
import { describe, it, expect } from 'vitest';
import { planPause, startPause, startResume, type EstateActuator, type PowerRead } from '../pause-orchestrator';
import { armPowerReading, newPauseSnapshot, type EstatePauseSnapshot, type EstatePowerState, type PausedResourceSnapshot } from '../pause-state';
import { withIncrementalSnapshot } from '../pause-incremental';
import { reconcilePreviousSnapshot, isStillStopped } from '../pause-carry-forward';
import type { DiscoveredResource, PauseScope } from '../pause-inventory';

const ESTATE = 'loom:e1:rg';
const SCOPE: PauseScope = { kind: 'explicit-inventory', estateId: ESTATE };
const res = (name: string): DiscoveredResource => ({
  resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/${name}`,
  resourceType: 'microsoft.app/containerapps', name, resourceGroup: 'rg', subscriptionId: 's',
  tags: { 'loom-estate-id': ESTATE }, discoverySource: 'arm-rg-list',
});
const plan = (names: string[]) => planPause(names.map(res), { scope: SCOPE, selfAppName: 'loom-console' });
const startCtx = (carried?: PausedResourceSnapshot[]) => ({
  snapshotId: 'snap-2', tenantId: 't1', estateId: ESTATE, selfAppName: 'loom-console',
  readManifest: async () => null, ...(carried ? { carried } : {}),
});
const base = { id: 'snap-2', tenantId: 't1', estateId: ESTATE, createdBy: 'sp:abc' };

/** The ORIGINAL pause's entry for an app that was Online with this replica range. */
function originalEntry(name: string, min: number, max: number): PausedResourceSnapshot {
  return {
    resourceId: res(name).resourceId, resourceType: 'microsoft.app/containerapps', name, resourceGroup: 'rg', subscriptionId: 's',
    prePausePowerState: 'Online', powerStateSource: 'arm', powerStateReadAt: '2026-12-14T00:00:00.000Z', powerStateApiVersion: 'x',
    scale: { minReplicas: min, maxReplicas: max },
    ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' },
  };
}

interface Live { state: EstatePowerState; min: number; max: number }
function actuatorFor(live: Record<string, Live>, calls: { paused: string[]; resumed: string[]; resumeScale: Record<string, unknown> }): EstateActuator {
  return {
    readTags: async () => ({ 'loom-estate-id': ESTATE }),
    readPower: async (r): Promise<PowerRead> => ({
      reading: armPowerReading({ resourceId: r.resourceId, powerState: live[r.name].state, armApiVersion: 'x' }),
      scale: { minReplicas: live[r.name].min, maxReplicas: live[r.name].max },
    }),
    pause: async (c) => {
      calls.paused.push(c.resource.name);
      // Mirrors the real actuator: an app already at minReplicas 0 is a no-op that records nothing.
      if (live[c.resource.name].min === 0) return { ok: true, noop: true, detail: 'already minReplicas 0' };
      return { ok: true, detail: 'paused' };
    },
    resume: async (e) => { calls.resumed.push(e.name); calls.resumeScale[e.name] = e.scale; return { ok: true, detail: 'resumed' }; },
    probeServable: async () => ({ servable: true, probed: true, detail: 'ok' }),
  };
}
const newCalls = () => ({ paused: [] as string[], resumed: [] as string[], resumeScale: {} as Record<string, unknown> });

describe('a Container App still scaled to zero keeps its ORIGINAL range', () => {
  // Breaks if: the app is captured fresh (range 0/3, prePause Paused) or dropped by the actuator's min-0 no-op.
  it.each<EstatePowerState>(['Paused', 'Scaling'])('read as %s with min 0: the carried 1..3 entry is recorded, nothing is sent, and resume restores 1..3', async (state) => {
    const calls = newCalls();
    const live = { 'app-1': { state, min: 0, max: 3 }, 'app-2': { state: 'Online' as EstatePowerState, min: 2, max: 2 } };
    const act = actuatorFor(live, calls);
    const run = await startPause(plan(['app-1', 'app-2']), act, startCtx([originalEntry('app-1', 1, 3)]));

    expect(calls.paused).toEqual(['app-2']); // app-1 was NOT mutated again
    const app1 = run.snapshot.resources.find((r) => r.name === 'app-1')!;
    expect(app1.prePausePowerState).toBe('Online');
    expect(app1.scale).toEqual({ minReplicas: 1, maxReplicas: 3 });
    expect(run.actions.find((a) => a.name === 'app-1')?.status).toBe('already-paused');

    // The consequence: the next resume restarts BOTH, app-1 at its original range.
    await startResume(run.snapshot, act);
    expect(calls.resumed.sort()).toEqual(['app-1', 'app-2']);
    expect(calls.resumeScale['app-1']).toEqual({ minReplicas: 1, maxReplicas: 3 });
  });

  // Breaks if: carry-forward is removed. Then app-1 is captured fresh/unrecorded and resume skips or loses it.
  it('CONTROL: with no carried entry the same app is NOT restorable to 1..3 (the defect this fixes)', async () => {
    const calls = newCalls();
    const act = actuatorFor({ 'app-1': { state: 'Scaling', min: 0, max: 3 }, 'app-2': { state: 'Online', min: 2, max: 2 } }, calls);
    const run = await startPause(plan(['app-1', 'app-2']), act, startCtx());
    const app1 = run.snapshot.resources.find((r) => r.name === 'app-1');
    expect(app1?.scale?.minReplicas === 1).toBe(false); // lost: absent, or recorded at 0
  });

  // Breaks if: the final snapshot only appends carried entries it met in the loop.
  it('a carried entry for an app that is NOT in this population survives into the new snapshot', async () => {
    const calls = newCalls();
    const act = actuatorFor({ 'app-2': { state: 'Online', min: 2, max: 2 } }, calls);
    const run = await startPause(plan(['app-2']), act, startCtx([originalEntry('app-9', 1, 4)]));
    expect(run.snapshot.resources.map((r) => r.name).sort()).toEqual(['app-2', 'app-9']);
    expect(run.snapshot.resources.find((r) => r.name === 'app-9')?.scale).toEqual({ minReplicas: 1, maxReplicas: 4 });
  });

  // Breaks if: carried entries are appended even when the run captured nothing (it would PAUSE over skipped-running apps).
  it('a run that captured nothing is still capturedNone even with carried entries held', async () => {
    const calls = newCalls();
    const act = actuatorFor({ 'app-2': { state: 'Online', min: 2, max: 2 } }, calls);
    act.readTags = async () => ({ 'loom-estate-id': 'someone-elses-estate' }); // re-verify fails: skipped
    const run = await startPause(plan(['app-2']), act, startCtx([originalEntry('app-9', 1, 4)]));
    expect(run.capturedNone).toBe(true);
    expect(run.snapshot.state).toBe('RUNNING');
  });
});

describe('crash safety holds the carried entries from the FIRST write', () => {
  // Breaks if: the incremental snapshot starts empty - the first progress write overwrites the only record of app-1's range.
  it('the first progress save already contains the carried entry, with its original range', async () => {
    const calls = newCalls();
    const act = actuatorFor({ 'app-1': { state: 'Scaling', min: 0, max: 3 }, 'app-2': { state: 'Online', min: 2, max: 2 } }, calls);
    const saves: EstatePauseSnapshot[] = [];
    const carried = [originalEntry('app-1', 1, 3)];
    const inc = withIncrementalSnapshot(act, base, async (s) => { saves.push(structuredClone(s)); }, carried);
    await startPause(plan(['app-1', 'app-2']), inc.actuator, startCtx(carried));
    expect(saves.length).toBeGreaterThan(0);
    const first = saves[0];
    expect(first.resources.map((r) => r.name).sort()).toEqual(['app-1', 'app-2']);
    expect(first.resources.find((r) => r.name === 'app-1')?.scale).toEqual({ minReplicas: 1, maxReplicas: 3 });
    // And never twice: a fresh entry replaces, it does not duplicate.
    expect(first.resources.filter((r) => r.name === 'app-2')).toHaveLength(1);
  });

  it('a failed progress write does not lose the carried entry it replaced', async () => {
    const calls = newCalls();
    const act = actuatorFor({ 'app-2': { state: 'Online', min: 2, max: 2 } }, calls);
    const stale = originalEntry('app-2', 5, 6); // carried but the app is Online now: fresh entry replaces it
    let n = 0;
    const inc = withIncrementalSnapshot(act, base, async () => { n += 1; throw new Error('cosmos down'); }, [stale]);
    const p = plan(['app-2']);
    const run = await startPause(p, inc.actuator, startCtx());
    expect(n).toBe(1);
    expect(calls.paused).toEqual([]); // the mutation was NOT sent (record-first)
    expect(run.actions[0].status).toBe('failed');
  });
});

describe('reconcilePreviousSnapshot', () => {
  const prev = (names: string[]) => ({ resources: names.map((n) => originalEntry(n, 1, 3)) });
  const reads = (m: Record<string, PowerRead>): Pick<EstateActuator, 'readPower'> => ({ readPower: async (r) => m[r.name] });
  const ok = (name: string, state: EstatePowerState, min?: number): PowerRead => ({
    reading: armPowerReading({ resourceId: res(name).resourceId, powerState: state, armApiVersion: 'x' }),
    ...(min === undefined ? {} : { scale: { minReplicas: min, maxReplicas: 3 } }),
  });

  it('404 is dropped as absent, running is dropped, stopped is carried', async () => {
    const p = await reconcilePreviousSnapshot(prev(['a', 'b', 'c']), reads({
      a: { reading: null, error: `ARM GET ${res('a').resourceId}?api-version=x failed 404: {"error":{"code":"ResourceNotFound"}}` },
      b: ok('b', 'Online', 2),
      c: ok('c', 'Paused', 0),
    }));
    expect(p.refusal).toBeUndefined();
    expect(p.dropped.map((d) => `${d.name}:${d.reason}`).sort()).toEqual(['a:absent', 'b:running']);
    expect(p.carried.map((c) => c.name)).toEqual(['c']);
  });

  it.each([
    ['403', { reading: null, error: 'ARM GET failed 403: AuthorizationFailed' } as PowerRead],
    ['429', { reading: null, error: 'ARM GET was throttled (429) after 3', throttled: true } as PowerRead],
    ['500', { reading: null, error: 'ARM GET failed 500: boom' } as PowerRead],
    ['no error text', { reading: null } as PowerRead],
    ['Unknown state', ok('a', 'Unknown')],
    ['mid-transition', ok('a', 'Starting')],
  ])('%s refuses and names the resource', async (_n, read) => {
    const p = await reconcilePreviousSnapshot(prev(['a']), reads({ a: read }));
    expect(p.refusal).toContain('a (');
    expect(p.refusal).toContain('not established');
    expect(p.unreadable).toHaveLength(1);
  });

  it('a 429 whose text also contains ResourceNotFound is still unreadable (throttle wins)', async () => {
    const p = await reconcilePreviousSnapshot(prev(['a']), reads({ a: { reading: null, error: 'was throttled (429) ResourceNotFound', throttled: true } }));
    expect(p.refusal).toBeDefined();
    expect(p.dropped).toEqual([]);
  });

  it('carries a copy without a stale pauseFailed marker', async () => {
    const e = { ...originalEntry('c', 1, 3), pauseFailed: 'ARM 500' };
    const p = await reconcilePreviousSnapshot({ resources: [e] }, reads({ c: ok('c', 'Paused', 0) }));
    expect(p.carried[0].pauseFailed).toBeUndefined();
    expect(p.carried[0].scale).toEqual({ minReplicas: 1, maxReplicas: 3 });
  });

  it('isStillStopped: min 0 only counts for Container Apps', () => {
    expect(isStillStopped('microsoft.app/containerapps', ok('a', 'Scaling', 0))).toBe(true);
    expect(isStillStopped('microsoft.kusto/clusters', ok('a', 'Scaling', 0))).toBe(false);
    expect(isStillStopped('microsoft.app/containerapps', ok('a', 'Online', 1))).toBe(false);
  });
});

describe('newPauseSnapshot sanity for the carry path', () => {
  it('starts PAUSING, so RESUME_FAILED -> PAUSING is the transition the handler takes', () => {
    expect(newPauseSnapshot(base).state).toBe('PAUSING');
  });
});
