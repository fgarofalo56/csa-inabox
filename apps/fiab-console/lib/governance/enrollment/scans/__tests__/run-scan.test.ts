import { describe, expect, it } from 'vitest';
import { scanNameFor } from '../../enroll';
import { Semaphore } from '../cost-guard';
import { buildScope, runScanForBinding } from '../run-scan';
import { adxBinding, fastDeps, FakePlane, httpErr } from './fixtures';

describe('pause contract', () => {
  it('a paused-ADX binding yields skipped:paused and ZERO plane calls (one call = RED)', async () => {
    const plane = new FakePlane();
    const b = await adxBinding({ mutate: (x) => ({ ...x, observed: { ...x.observed, computePaused: true } }) });
    const out = await runScanForBinding(b, { plane, ...fastDeps });
    expect(out.status).toBe('skipped');
    expect(out.reason).toBe('paused');
    expect(plane.calls, 'a paused source must not touch Purview at all').toEqual([]);
    expect(out.binding.drift).toBe('paused');
    expect(out.binding.error?.class).toBe('paused');
  });

  it('a live power reading of paused (observed flag unset) also skips with zero calls', async () => {
    const plane = new FakePlane();
    const out = await runScanForBinding(await adxBinding(), { plane, ...fastDeps, pause: async () => 'paused' });
    expect(out.reason).toBe('paused');
    expect(plane.calls).toEqual([]);
  });

  it('positive control: the same binding NOT paused does scan (the skip is not unconditional)', async () => {
    const plane = new FakePlane();
    const out = await runScanForBinding(await adxBinding(), { plane, ...fastDeps, pause: async () => 'running' });
    expect(out.status).toBe('done');
    expect(plane.calls).toContain('startRun');
  });

  it('desired.scan=false skips with zero calls', async () => {
    const plane = new FakePlane();
    const b = await adxBinding({ mutate: (x) => ({ ...x, desired: { ...x.desired, scan: false } }) });
    const out = await runScanForBinding(b, { plane, ...fastDeps });
    expect(out.reason).toBe('not-desired');
    expect(plane.calls).toEqual([]);
  });
});

describe('create, schedule, run, read back', () => {
  it('creates source + scan + trigger, runs Full, and reads the asset count back', async () => {
    const plane = new FakePlane();
    const b = await adxBinding();
    const out = await runScanForBinding(b, { plane, ...fastDeps });
    const name = scanNameFor(b, 'ws1');
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({ scanName: name, status: 'succeeded', created: true, discoveredAssets: 7, classifiedAssets: 3 });
    expect(plane.sources.get(b.purviewSourceName)?.kind).toBe('AzureDataExplorer');
    expect(plane.scans.get(`${b.purviewSourceName}/${name}`)).toMatchObject({ kind: 'AzureDataExplorerMsi', properties: { databaseName: 'dbone' } });
    expect(plane.triggers.get(`${b.purviewSourceName}/${name}`)).toMatchObject({ frequency: 'Week', interval: 1 });
    expect(out.binding.scans[0]).toMatchObject({ scanName: name, state: 'scanned', lastRun: { id: 'run-1', discoveredAssets: 7 } });
    expect(out.binding.error).toBeUndefined();
  });

  it('a Succeeded run with 0 assets is completed-empty, never a green success', async () => {
    const plane = new FakePlane();
    plane.runs = [{ status: 'Succeeded', discovered: 0 }];
    const out = await runScanForBinding(await adxBinding(), { plane, ...fastDeps });
    expect(out.results[0]!.status).toBe('completed-empty');
  });

  it('a run with no statistics writes "not measured: <why>" and never a number', async () => {
    const plane = new FakePlane();
    plane.runs = [{ status: 'Succeeded' }];
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps })).results[0]!;
    expect(r.discoveredAssets).toBeUndefined();
    expect(r.assetCountNote).toMatch(/^not measured: /);
  });

  it('a run still InProgress after the poll budget is `running` with its run id, not success', async () => {
    const plane = new FakePlane();
    plane.runs = [{ status: 'InProgress' }];
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps })).results[0]!;
    expect(r).toMatchObject({ status: 'running', runId: 'run-1' });
    expect(plane.calls.filter((c) => c === 'getRun')).toHaveLength(3);
  });

  it('a write that does not stick (read-back returns nothing) FAILS, never reports success', async () => {
    const plane = new FakePlane();
    plane.dropScanWrites = true;
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps })).results[0]!;
    expect(r.status).toBe('failed');
    expect(r.failure?.class).toBe('defect');
    expect(r.failure?.message, 'the read-back guard, not an incidental TypeError, must be what failed it').toContain('cannot be read back');
    expect(plane.calls, 'no run may start for an unverified scan').not.toContain('startRun');
  });

  it('a second pass is incremental and does not rewrite an existing, matching scan', async () => {
    const plane = new FakePlane();
    const b = await adxBinding();
    const first = await runScanForBinding(b, { plane, ...fastDeps });
    plane.calls = [];
    const second = await runScanForBinding(first.binding, { plane, ...fastDeps });
    expect(plane.calls).not.toContain('upsertScan');
    expect(plane.calls).not.toContain('upsertTrigger');
    expect(second.results[0]!.created).toBe(false);
  });

  it('a mismatched existing scan (renamed ruleset) is repaired by rewriting it', async () => {
    const plane = new FakePlane();
    const b = await adxBinding();
    await runScanForBinding(b, { plane, ...fastDeps });
    const key = `${b.purviewSourceName}/${scanNameFor(b, 'ws1')}`;
    plane.scans.set(key, { ...plane.scans.get(key)!, rulesetName: 'Wrong' });
    plane.calls = [];
    await runScanForBinding(b, { plane, ...fastDeps });
    expect(plane.calls).toContain('upsertScan');
    expect(plane.scans.get(key)!.rulesetName).toBe('AzureDataExplorer');
  });

  it('only workspaces holding an S member get a scan (A-only scope is never scanned)', async () => {
    const plane = new FakePlane();
    const b = await adxBinding({
      mutate: (x) => ({
        ...x,
        scanScopes: [...x.scanScopes, { workspaceId: 'wsA', scope: 'dbtwo', itemIds: ['artifact1'] }],
        itemTreatments: { ...x.itemTreatments, artifact1: 'A' },
      }),
    });
    const out = await runScanForBinding(b, { plane, ...fastDeps });
    expect(out.results.map((r) => r.scanName)).toEqual([scanNameFor(b, 'ws1')]);
  });

  it('two database scopes in one workspace fail closed as config instead of silently scanning one', async () => {
    expect(() => buildScope('adx', 'https://x', ['a', 'b'])).toThrowError(/2 database scopes/);
    expect(buildScope('adx', 'https://x', ['a'])).toEqual({ databaseName: 'a' });
    expect(buildScope('adls', 'https://acct.dfs.core.windows.net', ['c/p'])).toEqual({ includeUriPrefixes: ['https://acct.dfs.core.windows.net/c/p'] });
  });
});

describe('failure classes and bounded retry', () => {
  it('transient 503 retries then succeeds', async () => {
    const plane = new FakePlane();
    plane.failures.getSource = { err: httpErr(503, 'unavailable'), times: 2 };
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps })).results[0]!;
    expect(r.status).toBe('succeeded');
    // 2 failed + 1 ok (source absent) + 1 read-back after register = 4; a 3 would mean no read-back.
    expect(plane.calls.filter((c) => c === 'getSource')).toHaveLength(4);
  });

  it('retry EXHAUSTION ends in failed after exactly 3 attempts, never forever', async () => {
    const plane = new FakePlane();
    plane.failures.getSource = { err: httpErr(503, 'unavailable'), times: 999 };
    const out = await runScanForBinding(await adxBinding(), { plane, ...fastDeps });
    expect(out.results[0]).toMatchObject({ status: 'failed', failure: { class: 'transient' } });
    expect(plane.calls.filter((c) => c === 'getSource'), 'a 4th attempt means the loop is unbounded').toHaveLength(3);
    expect(out.binding.error?.class).toBe('transient');
  });

  it('a non-retryable permission failure is NOT retried (1 attempt) and names role + scope', async () => {
    const plane = new FakePlane();
    plane.failures.getSource = { err: httpErr(403, 'Forbidden'), times: 999 };
    const b = await adxBinding();
    const out = await runScanForBinding(b, { plane, ...fastDeps });
    expect(plane.calls.filter((c) => c === 'getSource')).toHaveLength(1);
    const f = out.results[0]!.failure!;
    expect(f.class).toBe('permission');
    expect(f.remediation).toContain('Data Source Administrator');
    expect(f.remediation).toContain(`collection '${b.purviewCollection}'`);
  });

  it('a run that Failed with an auth error is permission on the SOURCE: exact role and resource id', async () => {
    const plane = new FakePlane();
    plane.runs = [{ status: 'Failed', errorMessage: 'Login failed for user; permission denied' }];
    const b = await adxBinding();
    const f = (await runScanForBinding(b, { plane, ...fastDeps })).results[0]!.failure!;
    expect(f.class).toBe('permission');
    expect(f.remediation).toContain('AllDatabasesViewer');
    expect(f.remediation).toContain(b.backingResourceId);
  });

  it('quota (message names a limit) is NOT retried; plain 429 throttling IS', async () => {
    const q = new FakePlane();
    q.failures.getSource = { err: httpErr(429, 'Scan quota exceeded for this account'), times: 99 };
    const qr = (await runScanForBinding(await adxBinding(), { plane: q, ...fastDeps })).results[0]!;
    expect(qr.failure?.class).toBe('quota');
    expect(q.calls.filter((c) => c === 'getSource')).toHaveLength(1);
    const t = new FakePlane();
    t.failures.getSource = { err: httpErr(429, 'Too Many Requests'), times: 99 };
    const tr = (await runScanForBinding(await adxBinding(), { plane: t, ...fastDeps })).results[0]!;
    expect(tr.failure?.class).toBe('transient');
    expect(t.calls.filter((c) => c === 'getSource')).toHaveLength(3);
  });

  it('config (404 on scan write) and defect (unclassified) carry distinct remediation strings', async () => {
    const c = new FakePlane();
    c.failures.upsertScan = { err: httpErr(404, 'ResourceNotFound: collection'), times: 1 };
    const cf = (await runScanForBinding(await adxBinding(), { plane: c, ...fastDeps })).results[0]!.failure!;
    const d = new FakePlane();
    d.failures.upsertScan = { err: new Error('weird'), times: 1 };
    const df = (await runScanForBinding(await adxBinding(), { plane: d, ...fastDeps })).results[0]!.failure!;
    expect([cf.class, df.class]).toEqual(['config', 'defect']);
    expect(cf.remediation).not.toBe(df.remediation);
    expect(df.message).toBe('weird');
  });

  it('a transient RUN failure is retried with a fresh run, and exhaustion is failed', async () => {
    const plane = new FakePlane();
    plane.runs = [{ status: 'TransientFailure', errorMessage: 'temporarily unavailable' }];
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps })).results[0]!;
    expect(r.failure?.class).toBe('transient');
    expect(plane.calls.filter((c) => c === 'startRun')).toHaveLength(3);
  });
});

describe('cost guard', () => {
  it('at the daily cap a Full run is queued (skipped:daily-cap) with no run started', async () => {
    const plane = new FakePlane();
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps, ledger: { startedToday: async () => 5 }, dailyFullCap: 5 })).results[0]!;
    expect(r).toMatchObject({ status: 'skipped', skipReason: 'daily-cap' });
    expect(plane.calls).not.toContain('startRun');
  });

  it('one under the cap still runs', async () => {
    const plane = new FakePlane();
    const r = (await runScanForBinding(await adxBinding(), { plane, ...fastDeps, ledger: { startedToday: async () => 4 }, dailyFullCap: 5 })).results[0]!;
    expect(r.status).toBe('succeeded');
  });

  it('the semaphore never exceeds its limit and releases on throw', async () => {
    const s = new Semaphore(2);
    let hold!: () => void;
    const gate = new Promise<void>((r) => { hold = r; });
    const jobs = Array.from({ length: 5 }, () => s.run(async () => { await gate; }));
    await Promise.resolve(); await Promise.resolve();
    expect(s.active).toBe(2);
    hold();
    await Promise.all(jobs);
    expect(s.peak, 'peak 3+ means the cap is not enforced').toBe(2);
    await expect(s.run(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(s.active).toBe(0);
  });
});
