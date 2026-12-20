import { describe, expect, it, vi } from 'vitest';
import { runGovernanceScanJob } from '../job';
import type { GovernanceBinding } from '../../types';
import { FakeBindingStore } from '../../__tests__/fake-store';
import { adxBinding, fastDeps, FakePlane, T } from './fixtures';

const seeded = async (mutate?: (b: GovernanceBinding) => GovernanceBinding) => {
  const store = new FakeBindingStore();
  const b = await adxBinding({ mutate });
  const created = await store.create(b);
  return { store, b: created };
};

describe('runGovernanceScanJob', () => {
  it('persists the scan state and maps a successful run to succeeded with asset counts in exitValue', async () => {
    const { store, b } = await seeded();
    const res = await runGovernanceScanJob(T, b.id, { store, scan: { plane: new FakePlane(), ...fastDeps } });
    expect(res.status).toBe('succeeded');
    expect(res.exitValue).toContain('(7 assets)');
    const stored = (await store.read(b.id, T))!;
    expect(stored.scans[0]).toMatchObject({ state: 'scanned', lastRun: { discoveredAssets: 7 } });
  });

  it('a failed scan is a failed job carrying the class and remediation, and the binding records the error', async () => {
    const { store, b } = await seeded();
    const plane = new FakePlane();
    plane.failures.getSource = { err: Object.assign(new Error('Forbidden'), { status: 403 }), times: 9 };
    const res = await runGovernanceScanJob(T, b.id, { store, scan: { plane, ...fastDeps } });
    expect(res.status).toBe('failed');
    expect(res.error).toContain('[permission]');
    expect((await store.read(b.id, T))!.error?.class).toBe('permission');
  });

  it('a paused source is reported as a skip (succeeded + reason in exitValue), recorded on the binding, with no Purview calls', async () => {
    const { store, b } = await seeded((x) => ({ ...x, observed: { ...x.observed, computePaused: true } }));
    const plane = new FakePlane();
    const res = await runGovernanceScanJob(T, b.id, { store, scan: { plane, ...fastDeps } });
    expect(res.exitValue).toMatch(/^skipped: paused/);
    expect(plane.calls).toEqual([]);
    expect((await store.read(b.id, T))!.drift).toBe('paused');
  });

  it('an unknown binding id fails closed', async () => {
    const res = await runGovernanceScanJob(T, 'gb-doesnotexist', { store: new FakeBindingStore(), scan: { plane: new FakePlane() } });
    expect(res).toMatchObject({ status: 'failed' });
    expect(res.error).toContain('not found');
  });
});

describe('run-adapters governance-scan dispatch', () => {
  it('routes jobKind governance-scan to the job with the schedule tenant and itemRef.id, and gate reads LOOM_PURVIEW_ACCOUNT', async () => {
    const job = vi.fn(async () => ({ status: 'succeeded' as const, exitValue: 'x' }));
    vi.doMock('@/lib/governance/enrollment/scans/job', () => ({ runGovernanceScanJob: job }));
    const { triggerRun, gateFor } = await import('@/lib/scheduler/run-adapters');
    const res = await triggerRun({ jobKind: 'governance-scan', tenantId: 'tid-9', itemRef: { type: 'governance-binding', id: 'gb-1' } } as never);
    expect(res).toEqual({ status: 'succeeded', exitValue: 'x' });
    expect(job).toHaveBeenCalledWith('tid-9', 'gb-1');
    const prev = process.env.LOOM_PURVIEW_ACCOUNT;
    delete process.env.LOOM_PURVIEW_ACCOUNT;
    expect(await gateFor('governance-scan' as never)).toEqual({ missing: 'LOOM_PURVIEW_ACCOUNT' });
    process.env.LOOM_PURVIEW_ACCOUNT = 'acct';
    expect(await gateFor('governance-scan' as never)).toBeNull();
    if (prev === undefined) delete process.env.LOOM_PURVIEW_ACCOUNT; else process.env.LOOM_PURVIEW_ACCOUNT = prev;
    vi.doUnmock('@/lib/governance/enrollment/scans/job');
  });
});
