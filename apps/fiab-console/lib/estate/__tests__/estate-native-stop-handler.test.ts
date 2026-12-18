/**
 * #5348: the state read of a PAUSING estate sends the native stop for a stuck Container App ONLY
 * when the pause is armed, persists the "Loom stopped it" stamp BEFORE the verb, and names the
 * failing app and how long it has been failing in the payload. Network edges are mocked (the
 * snapshot store, Cosmos, the actuator); the handler, the poll and `settleAcaApps` are real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const order: string[] = [];
let stored: any;
let reads = 0;
const stop = vi.fn(async (e: any) => { order.push(`stop(stamp=${e.nativeStoppedAt ? 'yes' : 'NO'})`); return { ok: true, detail: 'ARM accepted the native stop.' }; });
const ID = '/subscriptions/s/resourceGroups/rg-admin/providers/Microsoft.App/containerApps/loom-mcp';
let actuatorImpl: any;

let etag = 1;
const audits: any[] = [];
let upserts = 0;
/** Failure injection for the conditional-write io. */
const inject: { failRead?: Error; failReplace?: Error; beforeRead?: () => void } = {};
vi.mock('@/lib/azure/cosmos-client', () => ({
  auditLogContainer: vi.fn(async () => ({ items: { create: vi.fn(async (d: any) => { audits.push(d); return { resource: d }; }) } })),
  maintenanceJobsContainer: vi.fn(async () => ({
    // An unconditional upsert SUCCEEDS here (a partial outage: the conditional path fails, the plain write works).
    items: { upsert: vi.fn(async (d: any) => { upserts += 1; stored = structuredClone(d.snapshot); return { resource: d }; }) },
    item: () => ({
      read: async () => (inject.beforeRead?.(), inject.failRead ? Promise.reject(inject.failRead) : { resource: { kind: 'estate-pause-snapshot', snapshot: structuredClone(stored), _etag: String(etag) } }),
      replace: async (d: any, o: any) => {
        if (inject.failReplace) throw inject.failReplace;
        if (o?.accessCondition?.condition !== String(etag)) throw Object.assign(new Error('precondition'), { code: 412 });
        order.push(`save(stamp=${d.snapshot.resources?.[0]?.nativeStoppedAt ? 'yes' : 'NO'},state=${d.snapshot.state})`);
        stored = structuredClone(d.snapshot);
        etag += 1;
        return { resource: d };
      },
    }),
  })),
}));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: vi.fn() }));
vi.mock('@/lib/estate/pause-orchestrator', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/estate/pause-orchestrator')>();
  return {
    ...real,
    createArmActuator: async () => actuatorImpl,
    loadPauseSnapshot: async () => structuredClone(stored),
  };
});

import { handleStateRead, handleResumePost, type EstateCaller } from '../estate-power-handlers';
import { clearStateCache } from '../estate-state-cache';
import { armPowerReading } from '../pause-state';

const caller: EstateCaller = { tenantId: 't1', who: 'admin@x', actorOid: 'o', actorTid: 't1', auditExtra: {} };
const savedEnv = { ...process.env };

const snapshot = () => ({
  id: 's1', tenantId: 't1', schemaVersion: 1, estateId: 'loom:estate-a', state: 'PAUSING', createdAt: '2026-12-15T00:00:00Z', updatedAt: new Date().toISOString(),
  resources: [{
    resourceId: ID, resourceType: 'microsoft.app/containerapps', name: 'loom-mcp', resourceGroup: 'rg-admin', subscriptionId: 's',
    prePausePowerState: 'Online', powerStateSource: 'arm', powerStateReadAt: '2026-12-15T00:00:00Z', powerStateApiVersion: '2024-03-01',
    scale: { minReplicas: 1, maxReplicas: 3 }, ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' },
  }],
});

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  reads = 0;
  etag = 1;
  upserts = 0;
  audits.length = 0;
  inject.failRead = undefined;
  inject.failReplace = undefined;
  inject.beforeRead = undefined;
  clearStateCache();
  stored = snapshot();
  process.env.CONTAINER_APP_NAME = 'loom-console';
  actuatorImpl = {
    readTags: async () => ({}),
    stop,
    readPower: async () => {
      reads += 1;
      const stopped = order.some((o) => o.startsWith('stop('));
      return {
        reading: armPowerReading({ resourceId: ID, powerState: stopped ? 'Stopped' : 'Scaling', armApiVersion: '2024-03-01' }),
        scale: { minReplicas: 0, maxReplicas: 3 },
        aca: stopped
          ? { runningStatus: 'Stopped', minReplicas: 0, live: 0, stuck: false, failedRevisions: [] }
          : { runningStatus: 'Running', minReplicas: 0, live: 2, stuck: true, failedRevisions: ['rev-1'], failingSince: '2026-07-12T10:00:00Z' },
      };
    },
  };
});
afterEach(() => { process.env = { ...savedEnv }; });

const body = async (res: Response) => (await res.json()) as any;

describe('GET state of a PAUSING estate with a stuck Container App', () => {
  it('ARMED: stamps (persisted) then stops, and names the failing app in the payload', async () => {
    process.env.LOOM_ESTATE_PAUSE_ENABLED = 'true';
    const out = await body(await handleStateRead(caller));
    expect(order).toEqual(['save(stamp=yes,state=PAUSING)', 'stop(stamp=yes)']);
    expect(out.nativeStops).toEqual([expect.objectContaining({ name: 'loom-mcp', outcome: 'stop-sent' })]);
    expect(audits.map((a) => a.kind)).toEqual(['estate-pause.native-stop.stop-sent']); // an audit event is written when a stop is sent
    expect(out.progress[0].detail).toContain('FAILING');
    expect(out.progress[0].detail).toContain('rev-1');
    expect(out.progress[0].detail).toContain('2026-07-12T10:00:00Z');
    expect(out.state).toBe('PAUSING'); // not PAUSED until a read says Stopped with 0 replicas
    // the next read (replicas gone) promotes it
    clearStateCache();
    const next = await body(await handleStateRead(caller));
    expect(next.state).toBe('PAUSED');
    expect(stored.state).toBe('PAUSED');
    expect(stored.resources[0].nativeStoppedAt).toBeTruthy(); // resume will start it
  });

  it('NOT ARMED (LOOM_ESTATE_PAUSE_ENABLED unset): nothing is stopped and nothing is persisted', async () => {
    delete process.env.LOOM_ESTATE_PAUSE_ENABLED;
    const out = await body(await handleStateRead(caller));
    expect(stop).not.toHaveBeenCalled();
    expect(order).toEqual([]);
    expect(out.nativeStops[0].outcome).toBe('held');
  });

  it('a PAUSED estate is never touched by a read, even with a stuck app in it', async () => {
    process.env.LOOM_ESTATE_PAUSE_ENABLED = 'true';
    stored.state = 'PAUSED';
    await handleStateRead(caller);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('ROUND 3 (a): a PAUSED verdict that could not be stored is never upserted over a newer document', () => {
  const stopped = () => ({
    reading: armPowerReading({ resourceId: ID, powerState: 'Stopped', armApiVersion: '2024-03-01' }),
    scale: { minReplicas: 0, maxReplicas: 3 },
    aca: { runningStatus: 'Stopped', minReplicas: 0, live: 0, stuck: false, failedRevisions: [] },
  });
  beforeEach(() => { actuatorImpl = { readTags: async () => ({}), stop, readPower: async () => stopped() }; });

  it('read OK + conditional replace throws 503 + upsert would succeed: NOTHING is written, the response stays PAUSING', async () => {
    inject.failReplace = new Error('cosmos 503');
    const out = await body(await handleStateRead(caller));
    expect(upserts, "an unconditional upsert of this poll's older copy was issued").toBe(0);
    expect(stored.state).toBe('PAUSING');
    expect(out.state, 'the response claimed a stored PAUSED it did not store').toBe('PAUSING');
    expect(out.reason).toContain('NOT stored');
  });

  it('read fails (503) after a resume landed + upsert would succeed: the RESUMING document survives', async () => {
    inject.failRead = new Error('cosmos 503');
    await body(await handleStateRead(caller));
    stored.state = 'RESUMING'; // the resume saved after this poll loaded PAUSING
    clearStateCache();
    stored.state = 'PAUSING';
    let first = true;
    inject.failRead = undefined;
    inject.beforeRead = () => { if (first) { first = false; stored.state = 'RESUMING'; etag += 1; } };
    const out = await body(await handleStateRead(caller));
    expect(upserts, 'a stale PAUSING/PAUSED copy was upserted over RESUMING').toBe(0);
    expect(stored.state).toBe('RESUMING');
    expect(out.state).toBe('PAUSING');
  });

  it('another reader stamped (etag moved) while this poll promoted: nothing is overwritten, the stamp survives', async () => {
    inject.beforeRead = () => { stored.resources[0].nativeStoppedAt = '2026-12-15T02:00:00.000Z'; etag += 1; inject.beforeRead = undefined; };
    inject.failReplace = Object.assign(new Error('precondition'), { code: 412 });
    await handleStateRead(caller);
    expect(upserts).toBe(0);
    expect(stored.resources[0].nativeStoppedAt, "the other reader's stamp was lost").toBe('2026-12-15T02:00:00.000Z');
  });
});

describe('ROUND 3 (c): a resume whose merged write cannot be stored never upserts, says so, and can be retried', () => {
  const resumeCalls: any[] = [];
  beforeEach(() => {
    resumeCalls.length = 0;
    stored.state = 'PAUSED';
    stored.resources[0].nativeStoppedAt = '2026-12-15T01:00:00.000Z';
    actuatorImpl = {
      readTags: async () => ({}),
      resume: async (e: any) => { resumeCalls.push(e); return { ok: true, detail: 'ARM accepted the start.' }; },
      readPower: async () => ({ reading: armPowerReading({ resourceId: ID, powerState: 'Stopped', armApiVersion: '2024-03-01' }) }),
    };
  });

  it.each([
    ['io.read fails', () => { inject.failRead = new Error('cosmos 503'); }],
    ['retries exhausted (every conditional replace loses the race with 412)', () => { inject.failReplace = Object.assign(new Error('precondition'), { code: 412 }); }],
  ])('%s: no write, an error that says the requests were sent, the stored state is unchanged, and a following resume starts the app', async (_name, arm) => {
    arm();
    const res = await handleResumePost(caller);
    const out = await body(res);
    expect(res.status).toBe(503);
    expect(out.error).toContain('requests WERE sent');
    expect(out.error).toContain('Retry the resume');
    expect(upserts, 'an unmerged snapshot was upserted').toBe(0);
    expect(stored.state).toBe('PAUSED');
    expect(stored.resources[0].nativeStoppedAt, 'the stamp was lost').toBe('2026-12-15T01:00:00.000Z');
    expect(resumeCalls).toHaveLength(1);
    inject.failRead = undefined;
    inject.beforeRead = undefined;
    inject.failReplace = undefined;
    const retry = await handleResumePost(caller);
    expect(retry.status).toBe(202);
    expect(resumeCalls).toHaveLength(2);
    expect(resumeCalls[1].nativeStoppedAt).toBe('2026-12-15T01:00:00.000Z');
    expect(stored.state).toBe('RESUMING');
    expect(stored.resources[0].nativeStoppedAt).toBe('2026-12-15T01:00:00.000Z');
  });
});
