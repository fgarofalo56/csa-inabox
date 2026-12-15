/**
 * #5348 / #5691: a Container App whose only active revisions are failed cannot drain on a
 * scale-to-zero (single revision mode keeps the old revision until the replacement is ready), so
 * the estate stuck in PAUSING. These tests drive the REAL actuator (`createArmActuator`) against a
 * small fake ARM that models exactly the behaviour measured 2026-12-15 on a throwaway app
 * (api-version 2024-03-01): PATCH minReplicas 0 leaves a failed revision's replicas up; POST
 * `stop` -> runningStatus Stopped + 0 replicas; POST `start` -> Running.
 *
 * Every `it` names the input that breaks it. Mutation arms (run against a sandbox copy) are
 * recorded in the PR body, one per behaviour: power word, stuck/healthy split, persist-before-verb,
 * guard re-check, start-before-restore, operator-stopped.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

interface FakeApp {
  min: number;
  max: number;
  runningStatus: string | undefined;
  tags: Record<string, string>;
  revisions: Array<{ name: string; properties: Record<string, unknown> }>;
  /** When false, POST stop is accepted (202) but nothing changes: "stop accepted, replicas stay up". */
  stopTakesEffect: boolean;
}
const apps = new Map<string, FakeApp>();
const calls: string[] = [];

const appOf = (url: string): FakeApp => {
  const m = /containerApps\/([^/?]+)/i.exec(url);
  const a = m && apps.get(m[1].toLowerCase());
  if (!a) throw new Error(`fake ARM: no app for ${url}`);
  return a;
};

const armGet = vi.fn(async (url: unknown) => {
  const u = String(url);
  const a = appOf(u);
  if (/\/revisions\?/.test(u)) return { value: a.revisions };
  return {
    tags: a.tags,
    properties: {
      provisioningState: 'Succeeded',
      ...(a.runningStatus !== undefined ? { runningStatus: a.runningStatus } : {}),
      template: { scale: { minReplicas: a.min, maxReplicas: a.max } },
    },
  };
});
const armPost = vi.fn(async (url: unknown) => {
  const u = String(url);
  calls.push(`POST ${u.replace(/^.*containerApps\//i, '').replace(/\?.*$/, '')}`);
  const a = appOf(u);
  if (/\/stop\?/.test(u) && a.stopTakesEffect) {
    a.runningStatus = 'Stopped';
    for (const r of a.revisions) r.properties.replicas = 0;
  }
  if (/\/start\?/.test(u)) a.runningStatus = 'Running';
  return {};
});
const armPatch = vi.fn(async (url: unknown, body: any) => {
  const u = String(url);
  calls.push(`PATCH ${u.replace(/^.*containerApps\//i, '').replace(/\?.*$/, '')} ${JSON.stringify(body.properties?.template?.scale)}`);
  const a = appOf(u);
  const s = body.properties?.template?.scale;
  if (s) { a.min = s.minReplicas; a.max = s.maxReplicas; }
  return {};
});
vi.mock('@/lib/azure/arm-client', () => ({
  armGet: (...a: unknown[]) => armGet(...(a as [unknown])),
  armGetWithRetry: (p: unknown) => armGet(p),
  armPost: (...a: unknown[]) => armPost(...(a as [unknown])),
  armPatch: (...a: unknown[]) => armPatch(...(a as [unknown, any])),
  armPut: vi.fn(),
  armDelete: vi.fn(),
}));

import { createArmActuator, pollPause, startPause, startResume, pollResume } from '../pause-orchestrator';
import { settleAcaApps } from '../pause-aca-stop';
import { reconcilePreviousSnapshot } from '../pause-carry-forward';
import { newPauseSnapshot, type EstatePauseSnapshot, type PausedResourceSnapshot } from '../pause-state';
import type { PauseCandidate } from '../pause-inventory';
import type { EstatePlan } from '../pause-orchestrator';

const SUB = 'sub-x';
const idOf = (name: string) => `/subscriptions/${SUB}/resourceGroups/rg-admin/providers/Microsoft.App/containerApps/${name}`;
const T = 'microsoft.app/containerapps';
const ESTATE = 'loom:estate-a';

const failedRev = (name = 'rev-failed', replicas = 2, created = '2026-07-12T10:00:00Z') => ({
  name,
  properties: { active: true, replicas, runningState: 'ActivationFailed', createdTime: created },
});
const runningRev = (name = 'rev-ok', replicas = 2) => ({
  name,
  properties: { active: true, replicas, runningState: 'Running', healthState: 'Healthy', createdTime: '2026-12-01T00:00:00Z' },
});

function addApp(name: string, over: Partial<FakeApp> = {}): FakeApp {
  const a: FakeApp = {
    min: 1, max: 3, runningStatus: 'Running', tags: { 'loom-estate-id': ESTATE }, revisions: [runningRev()], stopTakesEffect: true, ...over,
  };
  apps.set(name.toLowerCase(), a);
  return a;
}

function entry(name: string, over: Partial<PausedResourceSnapshot> = {}): PausedResourceSnapshot {
  return {
    resourceId: idOf(name), resourceType: T, name, resourceGroup: 'rg-admin', subscriptionId: SUB,
    prePausePowerState: 'Online', powerStateSource: 'arm', powerStateReadAt: '2026-12-15T00:00:00Z',
    powerStateApiVersion: '2024-03-01', scale: { minReplicas: 1, maxReplicas: 3 },
    ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' }, ...over,
  };
}

function candidate(name: string): PauseCandidate {
  return {
    resource: { resourceId: idOf(name), resourceType: T, name, resourceGroup: 'rg-admin', subscriptionId: SUB, tags: { 'loom-estate-id': ESTATE }, discoverySource: 'arm-rg-list' },
    spec: { resourceType: T, label: 'Container App', mechanism: 'scale-to-zero', capacityConstrained: false, armApiVersion: '2024-03-01' } as unknown as PauseCandidate['spec'],
    ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' },
  };
}

function snapshotOf(state: EstatePauseSnapshot['state'], ...entries: PausedResourceSnapshot[]): EstatePauseSnapshot {
  return { ...newPauseSnapshot({ id: 's1', tenantId: 't1', estateId: ESTATE }), state, resources: entries };
}

const factsOf = (poll: Awaited<ReturnType<typeof pollPause>>) =>
  new Map(poll.progress.flatMap((p) => (p.aca ? [[p.resourceId.toLowerCase(), p.aca] as const] : [])));

beforeEach(() => {
  apps.clear();
  calls.length = 0;
  vi.clearAllMocks();
  process.env.CONTAINER_APP_NAME = 'loom-console';
});

// ===========================================================================
// 1. The power read
// ===========================================================================
describe('Container App power word uses runningStatus', () => {
  it('an operator-STOPPED app with minReplicas 1 and 0 replicas reads Stopped, not Online (min-only reads called it running)', async () => {
    addApp('loom-mcp', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r', 0)] });
    const p = await (await createArmActuator()).readPower({ resourceId: idOf('loom-mcp'), resourceType: T, name: 'loom-mcp' });
    expect(p.reading?.powerState).toBe('Stopped');
    expect(p.scale).toEqual({ minReplicas: 1, maxReplicas: 3 }); // the range is untouched
  });

  it('Stopped with 2 live replicas is NOT paused: min 1 reads Online, min 0 reads Scaling (stop accepted, replicas stay up)', async () => {
    const act = await createArmActuator();
    addApp('a1', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r', 2)] });
    addApp('a0', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r', 2)] });
    expect((await act.readPower({ resourceId: idOf('a1'), resourceType: T, name: 'a1' })).reading?.powerState).toBe('Online');
    expect((await act.readPower({ resourceId: idOf('a0'), resourceType: T, name: 'a0' })).reading?.powerState).toBe('Scaling');
  });

  it('an UNREADABLE runningStatus (absent) leaves the old meaning: min 1 Online, min 0 + 0 replicas Paused, missing min Unknown', async () => {
    const act = await createArmActuator();
    addApp('b1', { min: 1, runningStatus: undefined, revisions: [runningRev('r', 1)] });
    addApp('b0', { min: 0, runningStatus: undefined, revisions: [] });
    expect((await act.readPower({ resourceId: idOf('b1'), resourceType: T, name: 'b1' })).reading?.powerState).toBe('Online');
    expect((await act.readPower({ resourceId: idOf('b0'), resourceType: T, name: 'b0' })).reading?.powerState).toBe('Paused');
    (armGet as any).mockImplementationOnce(async () => ({ tags: {}, properties: {} })).mockImplementationOnce(async () => ({ value: [] }));
    expect((await act.readPower({ resourceId: idOf('b1'), resourceType: T, name: 'b1' })).reading?.powerState).toBe('Unknown');
  });
});

// ===========================================================================
// 2. Pause -> PAUSING -> PAUSED for a failed-revision app, and the slow healthy drain
// ===========================================================================
describe('the native stop in the PAUSING poll', () => {
  it('a single-mode app with only failed revisions goes PAUSING -> (stop) -> PAUSED, recorded BEFORE the verb', async () => {
    const act = await createArmActuator();
    const app = addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] }); // scale-to-zero was applied; replicas stay
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const first = await pollPause(snap, act);
    expect(first.state).toBe('PAUSING');
    expect(first.progress[0].powerState).toBe('Scaling');
    expect(first.progress[0].detail).toContain('FAILING'); // names the app's failed revision and since when
    expect(first.progress[0].detail).toContain('r1');
    expect(first.progress[0].detail).toContain('2026-07-12T10:00:00Z');

    const order: string[] = [];
    const settled = await settleAcaApps(snap, factsOf(first), {
      stop: async (e) => { order.push(`stop(stamp=${e.nativeStoppedAt ? 'yes' : 'NO'})`); return act.stop!(e); },
    }, async (s) => { order.push(`save(stamp=${s.resources[0].nativeStoppedAt ? 'yes' : 'NO'})`); }, { armed: true });
    expect(order).toEqual(['save(stamp=yes)', 'stop(stamp=yes)']); // persisted first
    expect(settled.results[0].outcome).toBe('stop-sent');
    expect(settled.snapshot.resources[0].nativeStoppedAt).toBeTruthy();
    expect(calls).toEqual(['POST loom-mcp/stop']);
    expect(app.runningStatus).toBe('Stopped');

    const second = await pollPause(settled.snapshot, act);
    expect(second.state).toBe('PAUSED');
    expect(second.confirmed).toBe(1);
  });

  it('a HEALTHY app still draining slowly (running revision, replicas live, min 0) is never stopped', async () => {
    const act = await createArmActuator();
    addApp('loom-slow', { min: 0, revisions: [runningRev('r1', 3)] });
    const snap = snapshotOf('PAUSING', entry('loom-slow'));
    const poll = await pollPause(snap, act);
    expect(poll.progress[0].powerState).toBe('Scaling');
    const save = vi.fn(async () => {});
    const out = await settleAcaApps(snap, factsOf(poll), act, save, { armed: true });
    expect(calls).toEqual([]); // no POST
    expect(save).not.toHaveBeenCalled();
    expect(out.results).toEqual([]);
    // Mixed: one failed + one still provisioning is NOT "only failed" either.
    addApp('loom-mixed', { min: 0, revisions: [failedRev('f', 1), { name: 'p', properties: { active: true, replicas: 1, runningState: 'Processing' } }] });
    const snap2 = snapshotOf('PAUSING', entry('loom-mixed'));
    const out2 = await settleAcaApps(snap2, factsOf(await pollPause(snap2, act)), act, save, { armed: true });
    expect(out2.results).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('stop ACCEPTED but replicas stay up is not reported paused, and is not re-sent inside the retry window', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)], stopTakesEffect: false });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, async () => {}, { armed: true });
    expect(out.results[0].outcome).toBe('stop-sent');
    const after = await pollPause(out.snapshot, act);
    expect(after.state).toBe('PAUSING'); // still 2 replicas: NOT paused
    expect(after.confirmed).toBe(0);
    const again = await settleAcaApps(out.snapshot, factsOf(after), act, async () => {}, { armed: true });
    expect(again.results).toEqual([]); // inside NATIVE_STOP_RETRY_MS
    expect(calls).toEqual(['POST loom-mcp/stop']); // exactly one
    const later = await settleAcaApps(out.snapshot, factsOf(after), act, async () => {}, { armed: true, nowMs: Date.now() + 11 * 60_000 });
    expect(later.results[0].outcome).toBe('stop-sent'); // retried after the window
    expect(calls).toHaveLength(2);
  });

  it('a stamp that cannot be persisted means NO verb; a verb that fails takes the stamp back off', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const noSave = await settleAcaApps(snap, facts, act, async () => { throw new Error('cosmos 503'); }, { armed: true });
    expect(noSave.results[0].outcome).toBe('held');
    expect(calls).toEqual([]);
    expect(noSave.snapshot.resources[0].nativeStoppedAt).toBeUndefined();

    armPost.mockRejectedValueOnce(new Error('ARM 403 AuthorizationFailed'));
    const saves: Array<string | undefined> = [];
    const failed = await settleAcaApps(snap, facts, act, async (s) => { saves.push(s.resources[0].nativeStoppedAt); }, { armed: true });
    expect(failed.results[0].outcome).toBe('failed');
    expect(failed.snapshot.resources[0].nativeStoppedAt).toBeUndefined();
    expect(saves.map((s) => !!s)).toEqual([true, false]); // stamped, then un-stamped
  });

  it('an app Loom did NOT find running (pre-pause Stopped/Paused) is never stopped, whatever its revisions say', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp', { prePausePowerState: 'Paused' }));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, async () => {}, { armed: true });
    expect(out.results).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('not armed (LOOM_ESTATE_PAUSE_ENABLED unset): reports what it would do and sends nothing', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, async () => {}, { armed: false });
    expect(out.results[0].outcome).toBe('held');
    expect(calls).toEqual([]);
  });
});

// ===========================================================================
// 3. The console and the never-pause apps are never stopped
// ===========================================================================
describe('no path can stop the console or a never-pause app', () => {
  it.each([
    ['loom-console', 'a name containing "console"'],
    ['loom-self', 'this process app name (CONTAINER_APP_NAME=loom-self)'],
    ['loom-airflow', 'the never-pause list'],
    ['loom-duckdb', 'the never-pause list'],
    ['loom-exempt', 'a loom-estate-pause=exempt tag'],
  ])('actuator.stop refuses %s (%s) even for a stuck, stamped, snapshot entry: no POST', async (name) => {
    process.env.CONTAINER_APP_NAME = 'loom-self';
    const act = await createArmActuator();
    addApp(name, { min: 0, revisions: [failedRev('r1', 2)], tags: name === 'loom-exempt' ? { 'loom-estate-pause': 'exempt' } : { 'loom-estate-id': ESTATE } });
    const r = await act.stop!(entry(name, { nativeStoppedAt: new Date().toISOString() }));
    expect(r.ok).toBe(false);
    expect(r.held).toBe(true);
    expect(calls).toEqual([]);
  });

  it('with CONTAINER_APP_NAME unset nothing can be stopped (the console cannot be ruled out)', async () => {
    delete process.env.CONTAINER_APP_NAME;
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const r = await act.stop!(entry('loom-mcp'));
    expect(r.held).toBe(true);
    expect(calls).toEqual([]);
  });

  it('an app that is NOT in the snapshot is never stopped by the poll step (it only walks snapshot entries)', async () => {
    const act = await createArmActuator();
    addApp('loom-stuck-but-unrecorded', { min: 0, revisions: [failedRev('r1', 2)] });
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    await settleAcaApps(snap, new Map([...factsOf(await pollPause(snap, act))]), act, async () => {}, { armed: true });
    expect(calls).toEqual(['POST loom-mcp/stop']);
  });

  it('act-time re-decision: a healthy revision that appeared since the poll means the actuator sends nothing', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [runningRev('r2', 2)] });
    const r = await act.stop!(entry('loom-mcp'));
    expect(r.held).toBe(true);
    expect(calls).toEqual([]);
  });
});

// ===========================================================================
// 4. Resume: Loom-stopped apps are started; operator-stopped apps stay stopped
// ===========================================================================
describe('resume', () => {
  it('a Loom-stopped app is STARTED first, then its recorded range restored, then read back', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, max: 3, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    const r = await act.resume(entry('loom-mcp', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['POST loom-mcp/start', 'PATCH loom-mcp {"minReplicas":1,"maxReplicas":3}']);
    expect(apps.get('loom-mcp')!.min).toBe(1);
  });

  it('start accepted but the app still reads Stopped: the resume FAILS and the range is not patched', async () => {
    vi.useFakeTimers();
    try {
      const act = await createArmActuator();
      const app = addApp('loom-mcp', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
      armPost.mockImplementationOnce(async () => { calls.push('POST start (ignored)'); return {}; }); // status stays Stopped
      const pending = act.resume(entry('loom-mcp', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
      await vi.advanceTimersByTimeAsync(60_000);
      const r = await pending;
      expect(r.ok).toBe(false);
      expect(r.error).toBe('aca-start-not-confirmed');
      expect(calls).toEqual(['POST start (ignored)']);
      expect(app.min).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an app that reads Stopped with NO record that Loom stopped it is never started', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    const r = await act.resume(entry('loom-mcp')); // no nativeStoppedAt
    expect(r.ok).toBe(false);
    expect(r.error).toBe('aca-stopped-not-by-loom');
    expect(calls).toEqual([]);
  });

  it('an app whose stamp is stale (it reads Running) is not started, only its range is checked', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, runningStatus: 'Running', revisions: [runningRev('r', 1)] });
    await act.resume(entry('loom-mcp', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
    expect(calls).toEqual(['PATCH loom-mcp {"minReplicas":1,"maxReplicas":3}']);
  });
});

describe('an app stopped by the operator BEFORE the pause (minReplicas 1, Stopped)', () => {
  const plan = (names: string[]): EstatePlan => ({ inventory: { pausable: names.map(candidate) } } as unknown as EstatePlan);
  const ctx = { snapshotId: 's1', tenantId: 't1', estateId: ESTATE, selfAppName: 'loom-console', readManifest: async () => null };

  it('survives pause (no verb, recorded Paused), resume (skipped, no verb, no failure) and is judged restored-paused', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp-bridge', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    const run = await startPause(plan(['loom-mcp-bridge']), act, ctx);
    expect(run.actions[0].status).toBe('already-paused');
    expect(run.snapshot.resources[0].prePausePowerState).toBe('Stopped');
    expect(run.snapshot.resources[0].scale).toEqual({ minReplicas: 1, maxReplicas: 3 });
    expect(calls).toEqual([]); // untouched by pause

    const paused = { ...run.snapshot, state: 'PAUSED' as const };
    const resumed = await startResume(paused, act);
    expect(resumed.dispatches[0].status).toBe('skipped');
    expect(calls).toEqual([]); // untouched by resume
    const poll = await pollResume(resumed.snapshot, act);
    expect(poll.state).toBe('RUNNING'); // does not make the resume fail
    expect(poll.outcomes[0].confirmation).toBe('confirmed-restored-paused');
    expect(apps.get('loom-mcp-bridge')!.runningStatus).toBe('Stopped');
  });

  it('survives a failed-resume-then-pause cycle: carried (not dropped as "running"), and the second pause keeps its entry untouched', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp-bridge', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    addApp('loom-other', { min: 1, revisions: [runningRev('r', 1)] });
    const prev = snapshotOf('RESUME_FAILED', entry('loom-mcp-bridge', { prePausePowerState: 'Stopped' }));
    const carry = await reconcilePreviousSnapshot(prev, act);
    expect(carry.refusal).toBeUndefined();
    expect(carry.carried.map((e) => e.name)).toEqual(['loom-mcp-bridge']);
    expect(carry.dropped).toEqual([]);

    const run = await startPause(plan(['loom-mcp-bridge', 'loom-other']), act, { ...ctx, carried: carry.carried });
    const bridge = run.snapshot.resources.find((r) => r.name === 'loom-mcp-bridge')!;
    expect(bridge.prePausePowerState).toBe('Stopped');
    expect(calls.filter((c) => c.includes('loom-mcp-bridge'))).toEqual([]);
    expect(calls.filter((c) => c.includes('loom-other'))).toEqual(['PATCH loom-other {"minReplicas":0,"maxReplicas":3}']);
  });

  it('a Loom-stopped entry is carried through a failed resume and a second pause WITH its stamp', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    const prev = snapshotOf('RESUME_FAILED', entry('loom-mcp', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
    const carry = await reconcilePreviousSnapshot(prev, act);
    expect(carry.carried[0].nativeStoppedAt).toBe('2026-12-15T01:00:00Z');
    const run = await startPause(plan(['loom-mcp']), act, { ...ctx, carried: carry.carried });
    expect(run.snapshot.resources[0].nativeStoppedAt).toBe('2026-12-15T01:00:00Z');
    expect(run.snapshot.resources[0].prePausePowerState).toBe('Online'); // resume will start it
  });

  it('PAUSING poll: an app recorded Online that reads Stopped with NO Loom stamp is re-recorded as pre-pause Stopped; a stamped one is not', async () => {
    const act = await createArmActuator();
    addApp('operator', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r', 0)] });
    addApp('ours', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r', 0)] });
    const snap = snapshotOf('PAUSING', entry('operator'), entry('ours', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
    const poll = await pollPause(snap, act);
    const out = await settleAcaApps(snap, factsOf(poll), act, async () => {}, { armed: true });
    expect(out.snapshot.resources.map((r) => [r.name, r.prePausePowerState])).toEqual([['operator', 'Stopped'], ['ours', 'Online']]);
    expect(out.results.map((r) => r.outcome)).toEqual(['operator-stopped']);
    expect(calls).toEqual([]);
  });
});
