/**
 * The paused banner's ARM re-check. Each `it` names the input that breaks it.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { bannerVerdict, recheckPausedSnapshot, BANNER_CHECK_TTL_MS } from '../estate-paused-recheck';
import { clearStateCache, __setStateCacheClock } from '../estate-state-cache';
import type { PowerRead } from '../pause-actuator';
import type { EstatePauseSnapshot, EstatePowerState, PausedResourceSnapshot } from '../pause-state';

const ACA = 'microsoft.app/containerapps';
const read = (powerState: EstatePowerState, extra: Partial<PowerRead> = {}): PowerRead => ({
  reading: { resourceId: 'x', powerState } as unknown as PowerRead['reading'],
  ...extra,
});
const aca = (live: number, minReplicas = 0): PowerRead =>
  read(live > 0 ? 'Scaling' : 'Paused', { aca: { live, minReplicas, stuck: false, failedRevisions: [] } });

const entry = (name: string, over: Partial<PausedResourceSnapshot> = {}) => ({
  resourceId: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/${name}`,
  resourceType: ACA, name, prePausePowerState: 'Online', ...over,
}) as PausedResourceSnapshot;
const snap = (resources: PausedResourceSnapshot[]) => ({ id: 'snap-1', state: 'PAUSED', resources }) as EstatePauseSnapshot;

beforeEach(() => { clearStateCache(); __setStateCacheClock(null); });

describe('bannerVerdict', () => {
  // Breaks if: an app is judged by the stored failure or by minReplicas instead of its live replicas.
  it('a Container App is down at 0 live replicas and running with any', () => {
    expect(bannerVerdict(ACA, aca(0))).toBe('down');
    expect(bannerVerdict(ACA, aca(1))).toBe('running');
    expect(bannerVerdict(ACA, read('Online', { aca: { live: 0, minReplicas: 1, stuck: false, failedRevisions: [] } }))).toBe('down');
  });

  // Breaks if: a failed read is turned into 'down' or 'running'.
  it('no reading -> unconfirmed; a transitional state -> unconfirmed', () => {
    expect(bannerVerdict(ACA, { reading: null, error: 'boom' })).toBe('unconfirmed');
    expect(bannerVerdict('microsoft.kusto/clusters', read('Starting'))).toBe('unconfirmed');
  });

  // Breaks if: non-app types are not judged by their own power word (or a zeroed scale set reads unconfirmed).
  it('other types: stopped/paused is down, Online is running, a scale set at capacity 0 is down', () => {
    expect(bannerVerdict('microsoft.kusto/clusters', read('Stopped'))).toBe('down');
    expect(bannerVerdict('microsoft.synapse/workspaces/sqlpools', read('Paused'))).toBe('down');
    expect(bannerVerdict('microsoft.kusto/clusters', read('Online'))).toBe('running');
    expect(bannerVerdict('microsoft.compute/virtualmachinescalesets', read('Unknown', { replicaCount: 0 }))).toBe('down');
    expect(bannerVerdict('microsoft.compute/virtualmachinescalesets', read('Unknown', { replicaCount: 2 }))).toBe('unconfirmed');
  });
});

describe('recheckPausedSnapshot', () => {
  const resources = [
    entry('down-after-failure', { pauseFailed: 'ARM 409' }),
    entry('up-again'),
    entry('unreadable'),
    entry('throws'),
    entry('was-off', { prePausePowerState: 'Stopped' }),
  ];
  const actuator = () => {
    const readPower = vi.fn(async (r: { name: string }) => {
      if (r.name === 'throws') throw new Error('socket');
      if (r.name === 'unreadable') return { reading: null, error: '403' } as PowerRead;
      return aca(r.name === 'up-again' ? 2 : 0);
    });
    const pause = vi.fn();
    const resume = vi.fn();
    const stop = vi.fn();
    return { readPower, pause, resume, stop };
  };

  // Breaks if: a stored pauseFailed forces 'running', a read error picks a side, or a pre-stopped entry is judged.
  it('partitions every entry the pause found running, and calls no power verb', async () => {
    const a = actuator();
    const r = await recheckPausedSnapshot('t', snap(resources), async () => a);
    expect(r.down).toEqual(['down-after-failure']);
    expect(r.running).toEqual(['up-again']);
    expect(r.unconfirmed).toEqual(['unreadable', 'throws']);
    expect(a.readPower).toHaveBeenCalledTimes(4);
    expect(a.pause).not.toHaveBeenCalled();
    expect(a.resume).not.toHaveBeenCalled();
    expect(a.stop).not.toHaveBeenCalled();
  });

  // Breaks if: the cache is removed (8 reads after the second call) or never expires (still 4 after the TTL).
  it('a second read inside the TTL costs no ARM call; after the TTL it reads again', async () => {
    let t = 1_000;
    __setStateCacheClock(() => t);
    const a = actuator();
    await recheckPausedSnapshot('t', snap(resources), async () => a);
    t += BANNER_CHECK_TTL_MS - 1;
    await recheckPausedSnapshot('t', snap(resources), async () => a);
    expect(a.readPower).toHaveBeenCalledTimes(4);
    t += 2;
    await recheckPausedSnapshot('t', snap(resources), async () => a);
    expect(a.readPower).toHaveBeenCalledTimes(8);
  });

  // Breaks if: an actuator that cannot be built throws out, or reports services as down.
  it('no actuator -> everything unconfirmed', async () => {
    const r = await recheckPausedSnapshot('t', snap(resources), async () => { throw new Error('no credential'); });
    expect(r.down).toEqual([]);
    expect(r.running).toEqual([]);
    expect(r.unconfirmed).toHaveLength(4);
  });
});
