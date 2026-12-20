import { describe, expect, it } from 'vitest';
import { classifyScanError } from '../classify';
import { withRetry } from '../retry';

const ctx = (kind: 'adls' | 'adx' | 'azure-sql' | 'synapse-sql' = 'adls', origin: 'api' | 'run' = 'api') => ({
  binding: { backingResourceId: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Storage/storageAccounts/a1', backingKind: kind, purviewCollection: 'wsA' }, origin,
});
const http = (status: number, m: string) => Object.assign(new Error(m), { status });

describe('classifyScanError', () => {
  it('names the exact source role per kind for a run auth failure', () => {
    expect(classifyScanError(new Error('access denied'), ctx('adls', 'run')).remediation).toContain('Storage Blob Data Reader on /subscriptions/s/');
    expect(classifyScanError(new Error('access denied'), ctx('synapse-sql', 'run')).remediation).toContain('db_datareader');
  });
  it('401 and 403 from the API are permission with the Purview collection role', () => {
    for (const s of [401, 403]) {
      const f = classifyScanError(http(s, 'x'), ctx());
      expect(f).toMatchObject({ class: 'permission', retryable: false });
      expect(f.remediation).toContain("Data Source Administrator role on collection 'wsA'");
    }
  });
  it('5xx and network errors are retryable transient; 400 is not', () => {
    expect(classifyScanError(http(502, 'bad gateway'), ctx()).retryable).toBe(true);
    expect(classifyScanError(new Error('fetch failed'), ctx()).class).toBe('transient');
    expect(classifyScanError(http(400, 'bad'), ctx()).retryable).toBe(false);
  });
  it('LOOM_PURVIEW_ACCOUNT unset is config naming the env var', () => {
    const e = Object.assign(new Error('not provisioned'), { hint: { missingEnvVar: 'LOOM_PURVIEW_ACCOUNT' } });
    expect(classifyScanError(e, ctx()).remediation).toContain('LOOM_PURVIEW_ACCOUNT');
  });
  it('the four classes have four distinct remediations', () => {
    const r = [http(403, 'x'), http(429, 'quota exceeded'), http(503, 'x'), http(404, 'x')].map((e) => classifyScanError(e, ctx()).remediation);
    expect(new Set(r).size).toBe(4);
  });
});

describe('withRetry', () => {
  const sleeps: number[] = [];
  const o = { sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 1, baseMs: 100, maxMs: 250 };
  it('backs off exponentially, capped by maxMs, and rethrows the last error on exhaustion', async () => {
    sleeps.length = 0;
    let n = 0;
    await expect(withRetry(async () => { n++; throw http(503, `try ${n}`); }, ctx(), { ...o, attempts: 4 })).rejects.toThrow('try 4');
    expect(n).toBe(4);
    expect(sleeps).toEqual([100, 200, 250]);
  });
});
