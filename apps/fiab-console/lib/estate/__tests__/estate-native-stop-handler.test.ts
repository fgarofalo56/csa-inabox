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
vi.mock('@/lib/azure/cosmos-client', () => ({
  auditLogContainer: vi.fn(async () => ({ items: { create: vi.fn(async (d: any) => { audits.push(d); return { resource: d }; }) } })),
  maintenanceJobsContainer: vi.fn(async () => ({
    items: { upsert: vi.fn(async (d: any) => ({ resource: d })) },
    item: () => ({
      read: async () => ({ resource: { kind: 'estate-pause-snapshot', snapshot: structuredClone(stored), _etag: String(etag) } }),
      replace: async (d: any, o: any) => {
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
    savePauseSnapshot: async () => { throw new Error('the poll path must use the conditional writers, not the unconditional upsert'); },
  };
});

import { handleStateRead, type EstateCaller } from '../estate-power-handlers';
import { clearStateCache } from '../estate-state-cache';
import { armPowerReading } from '../pause-state';

const caller: EstateCaller = { tenantId: 't1', who: 'admin@x', actorOid: 'o', actorTid: 't1', auditExtra: {} };
const savedEnv = { ...process.env };

const snapshot = () => ({
  id: 's1', tenantId: 't1', schemaVersion: 1, estateId: 'loom:estate-a', state: 'PAUSING', createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z',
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
  audits.length = 0;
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
