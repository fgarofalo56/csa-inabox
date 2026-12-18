/**
 * #5818 - a PAUSING estate that can no longer finish must become PAUSE_FAILED.
 *
 * Measured 2026-12-18: a pause sent 10 resources, 5 Container Apps never reached minReplicas 0,
 * and the estate sat in PAUSING for 8+ hours with every later pause refused. Each test below
 * names the input that breaks it.
 */
import { describe, it, expect } from 'vitest';
import { applyPausePoll, pollPause, PAUSE_STALE_AFTER_MS, type EstateActuator } from '../pause-orchestrator';
import { canTransition, type EstatePauseSnapshot, type EstatePowerState, type PausedResourceSnapshot } from '../pause-state';

const NOW = Date.parse('2026-12-18T15:00:00.000Z');
const minAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const APPS = ['loom-dab-preview', 'loom-udf-runtime', 'loom-directlake', 'loom-transform-runner', 'loom-mcp-bridge'];
const idOf = (n: string) => `/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/${n}`;

function entry(name: string, type: string, over: Partial<PausedResourceSnapshot> = {}): PausedResourceSnapshot {
  return {
    resourceId: type === 'app' ? idOf(name) : `/subscriptions/s/resourceGroups/rg/providers/Microsoft.Kusto/clusters/${name}`,
    resourceType: type === 'app' ? 'microsoft.app/containerapps' : 'microsoft.kusto/clusters',
    name,
    resourceGroup: 'rg',
    subscriptionId: 's',
    prePausePowerState: 'Online',
    powerStateSource: 'arm',
    powerStateReadAt: minAgo(500),
    powerStateApiVersion: '2021-06-01',
    ownership: { verdict: 'loom-owned', source: 'ownership-tag', reason: 'tagged' },
    ...over,
  } as PausedResourceSnapshot;
}

/** 5 apps that were meant to scale to zero + 5 other resources that reached their target. */
function snapshot(over: Partial<EstatePauseSnapshot> = {}, rejected: string[] = []): EstatePauseSnapshot {
  const others = Array.from({ length: 5 }, (_, i) => entry(`other-${i}`, 'adx'));
  const apps = APPS.map((n) => entry(n, 'app', rejected.includes(n) ? { pauseFailed: `ARM PATCH failed 409: Conflict on ${n}` } : {}));
  return {
    id: 'snap', tenantId: 't', schemaVersion: 1, estateId: 'e', state: 'PAUSING',
    resources: [...others, ...apps], createdAt: minAgo(500), updatedAt: minAgo(480), ...over,
  };
}

/** Everything non-app reads Paused; the apps read `appState`. */
function world(appState: EstatePowerState, opts: { throttled?: boolean; pausedApps?: string[] } = {}): EstateActuator {
  return {
    async readPower(e: PausedResourceSnapshot) {
      const isApp = e.resourceType === 'microsoft.app/containerapps';
      if (opts.throttled && isApp) return { reading: null, error: '429 Too Many Requests', throttled: true };
      const state: EstatePowerState = isApp && !opts.pausedApps?.includes(e.name) ? appState : 'Paused';
      return { reading: { resourceId: e.resourceId, powerState: state, armApiVersion: 'v', readAt: minAgo(0) } };
    },
  } as unknown as EstateActuator;
}

describe('#5818 stale PAUSING -> PAUSE_FAILED', () => {
  it('8 hours with 5 of 10 off target becomes PAUSE_FAILED, naming every miss with its ARM error', async () => {
    // Breaks if stale PAUSING stays PAUSING (current main returns 'PAUSING' here).
    const rejected = APPS.slice(0, 3);
    const poll = await pollPause(snapshot({}, rejected), world('Online'), { nowMs: NOW });
    expect(poll.state).toBe('PAUSE_FAILED');
    expect(poll.confirmed).toBe(5);
    expect(poll.failures?.map((f) => f.name).sort()).toEqual([...APPS].sort());
    const withError = poll.failures!.filter((f) => f.error);
    expect(withError.map((f) => f.name).sort()).toEqual([...rejected].sort());
    expect(withError[0].error).toContain('409');
    // The two with no recorded error must not be given an invented one.
    expect(poll.failures!.filter((f) => !f.error)).toHaveLength(2);
    expect(poll.reason).toContain('loom-mcp-bridge');
    expect(poll.reason).toContain('FAILED');
  });

  it('persisting it records the failures and the transition is legal both ways out', async () => {
    const snap = snapshot();
    const poll = await pollPause(snap, world('Online'), { nowMs: NOW });
    const saved = applyPausePoll(snap, poll, '2026-12-18T15:00:00.000Z');
    expect(saved.state).toBe('PAUSE_FAILED');
    expect(saved.pauseFailures).toHaveLength(5);
    expect(saved.pauseFailedAt).toBe('2026-12-18T15:00:00.000Z');
    expect(canTransition('PAUSING', 'PAUSE_FAILED')).toBe(true);
    expect(canTransition('PAUSE_FAILED', 'PAUSING')).toBe(true); // a re-run of pause
    expect(canTransition('PAUSED', 'PAUSE_FAILED')).toBe(false);
  });

  it('a pause still progressing stays PAUSING: the count rose since the stored stamp, so the clock restarts', async () => {
    // updatedAt is 8 h old (a naive "old snapshot" rule would fail it), but confirmed went 5 -> 6.
    const snap = snapshot({ pauseProgress: { confirmed: 5, at: minAgo(45) } });
    const poll = await pollPause(snap, world('Online', { pausedApps: [APPS[0]] }), { nowMs: NOW });
    expect(poll.confirmed).toBe(6);
    expect(poll.state).toBe('PAUSING');
    expect(poll.failures).toBeUndefined();
    expect(poll.pauseProgress).toEqual({ confirmed: 6, at: new Date(NOW).toISOString() });
  });

  it('a pause inside the stale window with nothing rejected stays PAUSING (and one minute past it does not)', async () => {
    const edge = PAUSE_STALE_AFTER_MS / 60_000;
    const young = await pollPause(snapshot({ updatedAt: minAgo(edge - 1) }), world('Online'), { nowMs: NOW });
    expect(young.state).toBe('PAUSING');
    const old = await pollPause(snapshot({ updatedAt: minAgo(edge + 1) }), world('Online'), { nowMs: NOW });
    expect(old.state).toBe('PAUSE_FAILED');
  });

  it('when every straggler had its write REJECTED nothing can settle, so it fails at once, inside the window', async () => {
    const poll = await pollPause(snapshot({ updatedAt: minAgo(1) }, APPS), world('Online'), { nowMs: NOW });
    expect(poll.state).toBe('PAUSE_FAILED');
    expect(poll.failures!.every((f) => f.error?.includes('409'))).toBe(true);
  });

  it('one straggler NOT rejected (still in flight) keeps a young pause PAUSING even if the others were rejected', async () => {
    const poll = await pollPause(snapshot({ updatedAt: minAgo(1) }, APPS.slice(0, 4)), world('Online'), { nowMs: NOW });
    expect(poll.state).toBe('PAUSING');
  });

  it('throttled reads never age a pause into failure: a 429 says nothing about progress', async () => {
    const poll = await pollPause(snapshot(), world('Online', { throttled: true }), { nowMs: NOW });
    expect(poll.state).toBe('PAUSING');
    expect(poll.throttled).toBe(5);
  });

  it('PAUSE_FAILED heals to PAUSED when the stragglers settle, and stays PAUSE_FAILED while they do not', async () => {
    const failed = snapshot({ state: 'PAUSE_FAILED' });
    expect((await pollPause(failed, world('Online'), { nowMs: NOW })).state).toBe('PAUSE_FAILED');
    const healed = await pollPause(failed, world('Paused'), { nowMs: NOW });
    expect(healed.state).toBe('PAUSED');
  });
});
