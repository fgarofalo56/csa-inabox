/**
 * #5691: while the estate is paused, a materialize / reconcile dispatch is refused by the wake guard.
 *  - POST /api/assets/materialize returns 409 estatePaused and records NOTHING (a refusal is not a failed run).
 *  - the reconciler counts it as deferred, writes no `failed` outcome, and failures stays 0.
 * Value that breaks each: remove the isEstatePausedError branch and materialize returns 500 / the reconciler
 * returns failures=1 plus a recordMaterialization('failed') call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { EstatePausedError } from '@/lib/estate/estate-wake-guard';

const MSG = 'The estate is PAUSED; resume it at Admin > Scale by SKU > Estate power.';
const paused = () => new EstatePausedError(MSG, 'PAUSED', 'op', '2026-12-14T00:00:00Z');

const materializeAsset = vi.fn(async (..._a: unknown[]) => { throw paused(); });
const recordMaterialization = vi.fn(async (..._a: unknown[]) => undefined);
vi.mock('@/lib/assets/materialize', () => ({ materializeAsset: (...a: unknown[]) => materializeAsset(...a) }));
vi.mock('@/lib/assets/asset-store', () => ({
  recordMaterialization: (...a: unknown[]) => recordMaterialization(...a),
  saveAssetPolicy: vi.fn(async () => undefined),
  recordObservedVersion: vi.fn(async () => undefined),
  recordAssetAlert: vi.fn(async () => undefined),
  listAllAssetDocs: vi.fn(async () => [{ tenantId: 't1', assetKey: 'a.b' }]),
}));
const asset = {
  key: 'a.b', name: 'B', kind: 'table', group: 'g', upstream: [],
  policy: { mode: 'eager', cadence: 'daily', alertSeverity: 'P3' },
  materializer: { kind: 'databricks-job', jobId: 7 },
  freshness: { status: 'fresh', overdueByMinutes: 0, cadenceMinutes: 1440, graceMinutes: 60 },
};
vi.mock('@/lib/assets/asset-registry', () => ({
  getAssetRegistry: vi.fn(async () => ({ assets: [asset], sources: [] })),
  findAsset: (snap: { assets: Array<{ key: string }> }, k: string) => snap.assets.find((a) => a.key === k),
  invalidateAssetRegistry: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(() => ({ claims: { oid: 't1', upn: 'u@t.com' }, exp: Date.now() / 1000 + 3600 })),
}));
vi.mock('@/lib/auth/internal-token', () => ({ isValidInternalToken: () => true, INTERNAL_TOKEN_HEADER: 'x-loom-internal-token' }));
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: vi.fn(async () => true) }));
vi.mock('@/lib/azure/alert-dispatch', () => ({ dispatchAlert: vi.fn(async () => undefined) }));
vi.mock('@/lib/assets/asset-signals', () => ({ observeAssetSignals: vi.fn(async () => new Map()) }));
vi.mock('@/lib/assets/reconciler-core', () => ({
  DEFAULT_MAX_TRIGGERS: 5,
  planReconcile: vi.fn(() => ({ decisions: [], deferred: [], triggers: [{ assetKey: 'a.b', reason: 'stale', detail: 'd' }] })),
}));

beforeEach(() => { materializeAsset.mockClear(); recordMaterialization.mockClear(); });

describe('asset materialize while the estate is paused', () => {
  it('returns 409 with estatePaused and the refusal text, and records no outcome', async () => {
    const { POST } = await import('@/app/api/assets/materialize/route');
    const r = await POST(new NextRequest('https://loom.test/api/assets/materialize', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assetKey: 'a.b' }),
    }), { params: Promise.resolve({}) } as never);
    const body = await r.json();
    expect(r.status).toBe(409);
    expect(body).toMatchObject({ ok: false, estatePaused: true, code: 'estate_paused', error: MSG });
    expect(recordMaterialization).not.toHaveBeenCalled();
  });
});

describe('the identity of a reconciler pass', () => {
  it('is the owner of the assets in the deployment\'s Entra tenant', async () => {
    // Value that breaks it: a session with only the oid (no tid), which no tenant-bound access check confirms.
    vi.stubEnv('LOOM_TENANT_ID', 'entra-tenant');
    vi.stubEnv('LOOM_TENANT_ADMIN_GROUP_ID', '');
    const { POST } = await import('@/app/api/internal/assets/reconcile/route');
    await POST(new NextRequest('https://loom.test/api/internal/assets/reconcile', {
      method: 'POST', headers: { 'x-loom-internal-token': 't' }, body: '{}',
    }));
    vi.unstubAllEnvs();
    expect(materializeAsset.mock.calls.map((c) => (c[0] as { claims: object }).claims)).toEqual([
      { oid: 't1', tid: 'entra-tenant', upn: 't1', name: 'asset-reconciler' },
    ]);
  });
});

describe('asset reconciler while the estate is paused', () => {
  it('counts the refusal as deferred, not a failure, and never writes a failed outcome', async () => {
    const { POST } = await import('@/app/api/internal/assets/reconcile/route');
    const r = await POST(new NextRequest('https://loom.test/api/internal/assets/reconcile', {
      method: 'POST', headers: { 'x-loom-internal-token': 't' }, body: '{}',
    }));
    const body = await r.json();
    const receipt = body.receipts[0];
    expect(receipt.failures).toBe(0);
    expect(receipt.deferred).toBe(1);
    expect(receipt.notes.join(' ')).toMatch(/deferred, estate paused/);
    expect(recordMaterialization).not.toHaveBeenCalled();
  });
});
