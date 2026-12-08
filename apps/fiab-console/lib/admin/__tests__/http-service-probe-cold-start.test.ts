/**
 * `probeHttpService` cold-start allowance (probe-paginated-renderer).
 *
 * Live 2026-12-08: loom-prpt-renderer is `minReplicas: 0`
 * (platform/fiab/bicep/modules/integration/prpt-renderer.bicep:126), so the first
 * GET after idle exceeds the fixed 6s budget and the probe reported "host
 * unreachable" while the real render probe passed.
 *
 * What breaks each assertion:
 *  - "8s + coldStartMs passes": fails if the option is ignored (budget stays 6s).
 *  - "8s without the option fails": fails if the default budget is ever raised
 *    past 8s — proves the option, not a loosened default, is what changes it.
 *  - "never resolves": fails if the timeout is removed (the probe would hang).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { probeHttpService, type ProbeHelpers } from '../health-probes';

const h: ProbeHelpers = {
  ctx: { app: 'loom-console', adminRg: 'rg-admin', dlzRg: 'rg-dlz', sub: 'sub-1', uamiClientId: 'uami-1', tenant: 'tid', cosmosAccount: 'cosmos' },
  envVarFix: () => ({ portalSteps: [], fixScript: '' }),
};
const ENV = 'LOOM_TEST_COLD_URL';

function run(opts?: { coldStartMs?: number }) {
  return probeHttpService('probe-test', 'builders', 'Test renderer reachable — x', ENV, 'x', 'hint', h, opts);
}
const respondAfter = (ms: number) =>
  vi.fn(() => new Promise((res) => setTimeout(() => res({ status: 404 }), ms)));

describe('probeHttpService cold-start allowance', () => {
  beforeEach(() => { vi.useFakeTimers(); process.env[ENV] = 'https://renderer.internal.example'; });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete process.env[ENV]; });

  it('passes an 8s response when coldStartMs is set, and says it was a cold start', async () => {
    vi.stubGlobal('fetch', respondAfter(8000));
    const p = run({ coldStartMs: 30000 });
    await vi.advanceTimersByTimeAsync(8000);
    const r = await p;
    expect(r.status).toBe('pass');
    expect(r.detail).toContain('reachable after cold start (8s');
  });

  it('the SAME 8s response without the option still fails at 6s', async () => {
    vi.stubGlobal('fetch', respondAfter(8000));
    const p = run();
    await vi.advanceTimersByTimeAsync(8000);
    const r = await p;
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('timed out after 6000ms');
  });

  it('a fast response passes plainly with no cold-start wording', async () => {
    vi.stubGlobal('fetch', respondAfter(100));
    const p = run({ coldStartMs: 30000 });
    await vi.advanceTimersByTimeAsync(100);
    const r = await p;
    expect(r.status).toBe('pass');
    expect(r.detail).not.toContain('cold start');
  });

  it('a fetch that never resolves fails, naming the cold-start timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
    const p = run({ coldStartMs: 30000 });
    await vi.advanceTimersByTimeAsync(30000);
    const r = await p;
    expect(r.status).toBe('warn');
    expect(r.detail).toContain('timed out after 30000ms');
  });
});
