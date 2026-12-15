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
import { entryStoreFor, settleAcaApps } from '../pause-aca-stop';
import { promotePausing, saveResumeMerged, type SnapshotIO } from '../pause-snapshot-cas';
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


function memIO(initial: EstatePauseSnapshot) {
  let snap = structuredClone(initial);
  let etag = 1;
  const h = {
    writes: 0,
    onReplace: undefined as ((s: EstatePauseSnapshot) => void) | undefined,
    afterRead: undefined as (() => Promise<void>) | undefined,
    beforeRead: undefined as (() => void) | undefined,
    failReplace: undefined as Error | undefined,
    doc: () => structuredClone(snap),
    set: (s: EstatePauseSnapshot) => { snap = structuredClone(s); etag += 1; },
    io: {
      async read() {
        h.beforeRead?.();
        const out = { snapshot: structuredClone(snap), etag: String(etag) };
        await h.afterRead?.();
        return out;
      },
      async replace(s: EstatePauseSnapshot, e: string) {
        if (h.failReplace) throw h.failReplace;
        if (e !== String(etag)) return 'conflict' as const;
        h.onReplace?.(s);
        snap = structuredClone(s);
        etag += 1;
        h.writes += 1;
        return 'ok' as const;
      },
    } as SnapshotIO,
  };
  return h;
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

    const m = memIO(snap);
    const order: string[] = [];
    m.onReplace = (s) => order.push(`save(stamp=${s.resources[0].nativeStoppedAt ? 'yes' : 'NO'})`);
    const settled = await settleAcaApps(snap, factsOf(first), {
      stop: async (e) => { order.push(`stop(stamp=${e.nativeStoppedAt ? 'yes' : 'NO'})`); return act.stop!(e); },
    }, entryStoreFor(m.io, snap.id), { armed: true });
    expect(order).toEqual(['save(stamp=yes)', 'stop(stamp=yes)']); // persisted first
    expect(settled.results[0].outcome).toBe('stop-sent');
    expect(m.doc().resources[0].nativeStoppedAt).toBeTruthy();
    expect(calls).toEqual(['POST loom-mcp/stop']);
    expect(app.runningStatus).toBe('Stopped');

    const second = await pollPause(m.doc(), act);
    expect(second.state).toBe('PAUSED');
    expect(second.confirmed).toBe(1);
  });

  it('a HEALTHY app still draining slowly (running revision, replicas live, min 0) is never stopped', async () => {
    const act = await createArmActuator();
    addApp('loom-slow', { min: 0, revisions: [runningRev('r1', 3)] });
    const snap = snapshotOf('PAUSING', entry('loom-slow'));
    const poll = await pollPause(snap, act);
    expect(poll.progress[0].powerState).toBe('Scaling');
    const m = memIO(snap);
    const out = await settleAcaApps(snap, factsOf(poll), act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(calls).toEqual([]); // no POST
    expect(m.writes).toBe(0);
    expect(out.results).toEqual([]);
    // Mixed: one failed + one still provisioning is NOT "only failed" either.
    addApp('loom-mixed', { min: 0, revisions: [failedRev('f', 1), { name: 'p', properties: { active: true, replicas: 1, runningState: 'Processing' } }] });
    const snap2 = snapshotOf('PAUSING', entry('loom-mixed'));
    const m2 = memIO(snap2);
    const out2 = await settleAcaApps(snap2, factsOf(await pollPause(snap2, act)), act, entryStoreFor(m2.io, snap2.id), { armed: true });
    expect(out2.results).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('a revision whose runningState is Running is NEVER failed, even with provisioningState Failed; and a failure younger than 10 minutes is not yet stuck', async () => {
    const act = await createArmActuator();
    // Running + provisioningState Failed: the replacement failed to provision, the serving revision is fine.
    addApp('loom-a', { min: 0, revisions: [{ name: 'r', properties: { active: true, replicas: 2, runningState: 'Running', provisioningState: 'Failed', createdTime: '2026-07-12T10:00:00Z' } }] });
    // Failed 2 minutes ago: may still be starting.
    const recent = new Date(Date.now() - 2 * 60_000).toISOString();
    addApp('loom-b', { min: 0, revisions: [failedRev('r', 2, recent)] });
    for (const name of ['loom-a', 'loom-b']) {
      const snap = snapshotOf('PAUSING', entry(name));
      const m = memIO(snap);
      const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(m.io, snap.id), { armed: true });
      expect(out.results).toEqual([]);
    }
    expect(calls).toEqual([]);
    // Control: the same app, failing for 11 minutes, IS stopped (so the two refusals above are the age/Running rules, not a dead arm).
    addApp('loom-c', { min: 0, revisions: [failedRev('r', 2, new Date(Date.now() - 11 * 60_000).toISOString())] });
    const snap = snapshotOf('PAUSING', entry('loom-c'));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(memIO(snap).io, snap.id), { armed: true });
    expect(out.results[0].outcome).toBe('stop-sent');
  });

  it('stop ACCEPTED but replicas stay up is not reported paused, and is not re-sent inside the retry window', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)], stopTakesEffect: false });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const m = memIO(snap);
    const store = entryStoreFor(m.io, snap.id);
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, store, { armed: true });
    expect(out.results[0].outcome).toBe('stop-sent');
    const after = await pollPause(m.doc(), act);
    expect(after.state).toBe('PAUSING'); // still 2 replicas: NOT paused
    expect(after.confirmed).toBe(0);
    const again = await settleAcaApps(m.doc(), factsOf(after), act, store, { armed: true });
    expect(again.results).toEqual([]); // inside NATIVE_STOP_RETRY_MS
    expect(calls).toEqual(['POST loom-mcp/stop']); // exactly one
    const later = await settleAcaApps(m.doc(), factsOf(after), act, store, { armed: true, nowMs: Date.now() + 11 * 60_000 });
    expect(later.results[0].outcome).toBe('stop-sent'); // retried after the window
    expect(calls).toHaveLength(2);
  });

  it('a record that cannot be stored means NO verb', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const m = memIO(snap);
    m.failReplace = new Error('cosmos 503');
    const out = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(out.results[0].outcome).toBe('held');
    expect(calls).toEqual([]);
    expect(m.doc().resources[0].nativeStoppedAt).toBeUndefined();
  });

  it('a stop ARM REJECTED with a 4xx (definitely not sent) takes the record back off', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    armPost.mockRejectedValueOnce(new Error('ARM POST failed 403: AuthorizationFailed'));
    const m = memIO(snap);
    const stamps: boolean[] = [];
    m.onReplace = (s) => stamps.push(!!s.resources[0].nativeStoppedAt);
    const out = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(out.results[0].outcome).toBe('failed');
    expect(m.doc().resources[0].nativeStoppedAt).toBeUndefined();
    expect(stamps).toEqual([true, false]); // stamped, then un-stamped
  });

  it.each([
    ['409 from ARM', (app: FakeApp) => { void app; armPost.mockRejectedValueOnce(new Error('ARM POST failed 409: conflict')); }],
    ['429 from ARM', (app: FakeApp) => { void app; armPost.mockRejectedValueOnce(new Error('ARM POST failed 429: throttled')); }],
    ['the act-time re-read finds the app already Stopped', (app: FakeApp) => { app.runningStatus = 'Stopped'; }],
  ])('ROUND 3 (b): a RETRY over an earlier stamp whose stop WAS sent: after %s the PREVIOUS stamp survives (not deleted)', async (_label, arrange) => {
    const act = await createArmActuator();
    const app = addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const previous = new Date(Date.now() - 20 * 60_000).toISOString(); // the earlier stop, outside the 10 minute retry window
    const snap = snapshotOf('PAUSING', entry('loom-mcp', { nativeStoppedAt: previous }));
    const facts = factsOf(await pollPause(snap, act));
    arrange(app);
    const m = memIO(snap);
    const out = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(['held', 'failed']).toContain(out.results[0].outcome);
    expect(m.doc().resources[0].nativeStoppedAt, 'the earlier stamp (that stop WAS sent) was deleted by the undo').toBe(previous);
  });

  it('BLOCKER 1: a LOST RESPONSE after ARM accepted the stop keeps the record, and the app is NOT re-recorded as operator-stopped next poll; resume starts it', async () => {
    const act = await createArmActuator();
    const app = addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const m = memIO(snap);
    const store = entryStoreFor(m.io, snap.id);
    // ARM processes the stop, then the response is lost.
    armPost.mockImplementationOnce(async () => { app.runningStatus = 'Stopped'; app.revisions.forEach((r) => { r.properties.replicas = 0; }); throw new Error('fetch failed: ECONNRESET'); });
    const first = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, store, { armed: true });
    expect(first.results[0].outcome).toBe('ambiguous');
    expect(m.doc().resources[0].nativeStoppedAt).toBeTruthy(); // KEPT
    // next poll: the app reads Stopped with 0 replicas
    const poll2 = await pollPause(m.doc(), act);
    expect(poll2.state).toBe('PAUSED');
    const second = await settleAcaApps(m.doc(), factsOf(poll2), act, store, { armed: true });
    expect(second.results).toEqual([]); // not re-recorded as operator-stopped
    expect(m.doc().resources[0].prePausePowerState).toBe('Online');
    expect(m.doc().resources[0].restoreRangeOnly).toBeUndefined();
    // and resume STARTS it (stamp present)
    calls.length = 0;
    const r = await act.resume(m.doc().resources[0]);
    expect(r.ok).toBe(true);
    expect(calls[0]).toBe('POST loom-mcp/start');
  });

  it('a 5xx is ambiguous too (keeps the record); only a 4xx other than 408 proves rejection', async () => {
    const act = await createArmActuator();
    for (const [msg, kept] of [['ARM POST failed 503: busy', true], ['ARM POST failed 408: timeout', true], ['ARM POST failed 409: conflict', false]] as const) {
      apps.clear();
      calls.length = 0;
      addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
      const snap = snapshotOf('PAUSING', entry('loom-mcp'));
      armPost.mockRejectedValueOnce(new Error(msg));
      const m = memIO(snap);
      await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(m.io, snap.id), { armed: true });
      expect(!!m.doc().resources[0].nativeStoppedAt, msg).toBe(kept);
    }
  });

  it('BLOCKER 2: two interleaved readers both decide to stop; the loser of the etag race sends NO verb', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const m = memIO(snap);
    // Reader B's write lands between reader A's read and A's replace.
    let first = true;
    m.afterRead = async () => {
      if (!first) return;
      first = false;
      const b = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
      expect(b.results[0].outcome).toBe('stop-sent');
    };
    const a = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(a.results[0].outcome).toBe('held');
    expect(a.results[0].detail).toContain('conflict');
    expect(calls).toEqual(['POST loom-mcp/stop']); // exactly ONE verb across both readers
  });

  it('BLOCKER 2: a resume that landed while the poll was in flight is NOT reverted to PAUSING, and no verb is sent', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const m = memIO(snap);
    m.set({ ...snap, state: 'RESUMING' }); // the resume saved after this poll loaded `snap`
    const out = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(out.results[0].outcome).toBe('held');
    expect(m.doc().state).toBe('RESUMING');
    expect(m.doc().resources[0].nativeStoppedAt).toBeUndefined();
    expect(calls).toEqual([]);
    // and the promotion is conditional the same way
    const p = await promotePausing(m.io, snap.id);
    expect(p.ok).toBe(false);
    expect(m.doc().state).toBe('RESUMING');
  });

  it('BLOCKER 2: a resume lands BETWEEN the stamp write and the verb: the confirm read sees RESUMING and NO verb is sent', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const m = memIO(snap);
    let reads = 0;
    m.beforeRead = () => {
      reads += 1;
      if (reads === 2) m.set({ ...m.doc(), state: 'RESUMING' }); // after the stamp write, before the confirm read
    };
    const out = await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(out.results[0].outcome).toBe('held');
    expect(out.results[0].detail).toContain('changed after the record was written');
    expect(calls).toEqual([]);
  });

  it('BLOCKER 2: the stamp lands first, then a resume that loaded BEFORE it writes: the resume write keeps the stamp, and a stale resume write cannot erase it', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const facts = factsOf(await pollPause(snap, act));
    const m = memIO(snap);
    await settleAcaApps(snap, facts, act, entryStoreFor(m.io, snap.id), { armed: true });
    const stamp = m.doc().resources[0].nativeStoppedAt;
    expect(stamp).toBeTruthy();
    // The resume loaded `snap` (no stamp) before the poll and now saves RESUMING from that older copy:
    const staleResume = { ...snap, state: 'RESUMING' as const };
    const saved = await saveResumeMerged(m.io, staleResume);
    expect(saved.ok).toBe(true);
    expect(m.doc().state).toBe('RESUMING');
    expect(m.doc().resources[0].nativeStoppedAt).toBe(stamp);
    // Other order: the resume wrote first, then the poll's stamp attempt refuses.
    const m2 = memIO(snap);
    m2.set({ ...snap, state: 'RESUMING' });
    calls.length = 0;
    const late = await settleAcaApps(snap, facts, act, entryStoreFor(m2.io, snap.id), { armed: true });
    expect(late.results[0].outcome).toBe('held');
    expect(calls).toEqual([]);
  });

  it('BLOCKER 2: the resume write retries when the poll changes the document under it', async () => {
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const m = memIO(snap);
    let bumped = false;
    m.afterRead = async () => {
      if (bumped) return;
      bumped = true;
      m.set({ ...m.doc(), resources: m.doc().resources.map((r) => ({ ...r, nativeStoppedAt: '2026-12-15T02:00:00.000Z' })) });
    };
    const saved = await saveResumeMerged(m.io, { ...snap, state: 'RESUMING' });
    expect(saved.ok).toBe(true);
    expect(m.doc().resources[0].nativeStoppedAt).toBe('2026-12-15T02:00:00.000Z');
  });

  it('an app Loom did NOT find running (pre-pause Stopped/Paused) is never stopped, whatever its revisions say', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp', { prePausePowerState: 'Paused' }));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(memIO(snap).io, snap.id), { armed: true });
    expect(out.results).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('not armed (LOOM_ESTATE_PAUSE_ENABLED unset): reports what it would do and sends nothing', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, revisions: [failedRev('r1', 2)] });
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const out = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(memIO(snap).io, snap.id), { armed: false });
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
    await settleAcaApps(snap, new Map([...factsOf(await pollPause(snap, act))]), act, entryStoreFor(memIO(snap).io, snap.id), { armed: true });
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

  it('BLOCKER 1: the operator-stopped re-record needs a FRESH stored entry with no stamp; a poll holding a stale unstamped copy cannot re-record a stamped app', async () => {
    const act = await createArmActuator();
    addApp('loom-mcp', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] });
    const stale = snapshotOf('PAUSING', entry('loom-mcp')); // what this poll loaded: no stamp
    const facts = factsOf(await pollPause(stale, act));
    const m = memIO({ ...stale, resources: [entry('loom-mcp', { nativeStoppedAt: '2026-12-15T01:00:00Z' })] }); // another reader stamped it since
    const out = await settleAcaApps(stale, facts, act, entryStoreFor(m.io, stale.id), { armed: true });
    expect(out.results).toEqual([]);
    expect(m.doc().resources[0].prePausePowerState).toBe('Online');
    expect(m.doc().resources[0].restoreRangeOnly).toBeUndefined();
  });

  it('POINT 6: an operator stops an app AFTER Loom set min 0: resume restores its recorded 1/3 range WITHOUT starting it, and the text says so', async () => {
    const act = await createArmActuator();
    const app = addApp('loom-mcp', { min: 0, max: 3, runningStatus: 'Stopped', revisions: [failedRev('r1', 0)] }); // Loom PATCHed min 0, then someone stopped it
    const snap = snapshotOf('PAUSING', entry('loom-mcp'));
    const m = memIO(snap);
    const settled = await settleAcaApps(snap, factsOf(await pollPause(snap, act)), act, entryStoreFor(m.io, snap.id), { armed: true });
    expect(settled.results[0].outcome).toBe('operator-stopped');
    expect(m.doc().resources[0]).toMatchObject({ prePausePowerState: 'Stopped', restoreRangeOnly: true, scale: { minReplicas: 1, maxReplicas: 3 } });
    expect(calls).toEqual([]);
    const resumed = await startResume({ ...m.doc(), state: 'PAUSED' }, act);
    expect(calls).toEqual(['PATCH loom-mcp {"minReplicas":1,"maxReplicas":3}']); // range restored, NO start
    expect(resumed.dispatches[0].status).toBe('dispatched');
    expect(resumed.dispatches[0].detail).toContain('left Stopped (not started)');
    expect(app.runningStatus).toBe('Stopped');
    expect(app.min).toBe(1);
    const poll = await pollResume(resumed.snapshot, act);
    expect(poll.outcomes[0].confirmation).toBe('confirmed-restored-paused');
    expect(poll.state).toBe('RUNNING');
  });

  it('PAUSING poll: an app recorded Online that reads Stopped with NO Loom stamp is re-recorded as pre-pause Stopped; a stamped one is not', async () => {
    const act = await createArmActuator();
    addApp('operator', { min: 1, runningStatus: 'Stopped', revisions: [failedRev('r', 0)] });
    addApp('ours', { min: 0, runningStatus: 'Stopped', revisions: [failedRev('r', 0)] });
    const snap = snapshotOf('PAUSING', entry('operator'), entry('ours', { nativeStoppedAt: '2026-12-15T01:00:00Z' }));
    const poll = await pollPause(snap, act);
    const out = await settleAcaApps(snap, factsOf(poll), act, entryStoreFor(memIO(snap).io, snap.id), { armed: true });
    expect(out.snapshot.resources.map((r) => [r.name, r.prePausePowerState])).toEqual([['operator', 'Stopped'], ['ours', 'Online']]);
    expect(out.results.map((r) => r.outcome)).toEqual(['operator-stopped']);
    expect(calls).toEqual([]);
  });
});
