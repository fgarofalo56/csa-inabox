/**
 * #3626 — GET /api/items/azure-sql-database/[id]/adf-runs.
 *
 * The route feeds the run-receipt Dropdown. Each test names the value that would
 * break it:
 *   - foreign factory:  `?factory=other-factory` must 403 and never reach ADF
 *     (breaks if the param is ignored or the pinned name is not compared).
 *   - foreign pipeline: a run of `loom_ingest_otherdb_…` must NOT be listed for an
 *     item bound to `db` (breaks if the prefix filter is dropped).
 *   - non-owner:        404 and ADF is never queried (breaks if the owner check is
 *     removed from the wrapper).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const OID = 'oid-owner';
const GOVERNED = '11111111-1111-1111-1111-111111111111';

const getSessionMock = vi.fn(() => ({ claims: { oid: OID, upn: 'owner@loom.test', tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 }) as any);
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSessionMock() }));

const OWNED_ITEM = {
  id: 'item1', workspaceId: 'ws1', itemType: 'azure-sql-database',
  displayName: 'Mine', state: { connection: { family: 'azure-sql', server: 'srv', database: 'db' } },
} as any;
const loadOwnedItemMock = vi.fn(async () => OWNED_ITEM);
const loadOwnedItemOpts: any[] = [];
vi.mock('@/app/api/items/_lib/item-crud', () => ({
  loadOwnedItem: (...a: any[]) => { loadOwnedItemOpts.push(a[3]); return loadOwnedItemMock(...(a as [])); },
}));

vi.mock('@/lib/auth/feature-gate', () => ({ requireTenantAdmin: vi.fn(), enforceCapability: vi.fn() }));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: vi.fn() }));
vi.mock('@/lib/gates/registry', () => ({ getGate: vi.fn(), gateStatus: vi.fn() }));

const gateMock = vi.fn((): { missing: string } | null => null);
const listRunsMock = vi.fn(async (_name?: string, _days?: number): Promise<any[]> => []);
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => gateMock(),
  defaultFactoryName: () => 'loom-adf',
  listPipelineRuns: (n?: string, d?: number) => listRunsMock(n, d),
}));

const PARAMS = { params: Promise.resolve({ id: 'item1' }) } as any;
const req = (qs = '') => new NextRequest(`http://localhost/api/items/azure-sql-database/item1/adf-runs${qs}`);

const run = (runId: string, pipelineName: string, status = 'Succeeded') => ({
  runId, pipelineName, status, runStart: '2026-12-18T10:00:00Z', runEnd: '2026-12-18T10:05:00Z',
});

let savedSub: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  loadOwnedItemOpts.length = 0;
  savedSub = process.env.LOOM_SUBSCRIPTION_ID;
  process.env.LOOM_SUBSCRIPTION_ID = GOVERNED;
  gateMock.mockReturnValue(null);
  getSessionMock.mockReturnValue({ claims: { oid: OID, upn: 'owner@loom.test', tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 } as any);
  loadOwnedItemMock.mockResolvedValue(OWNED_ITEM);
});
afterEach(() => {
  if (savedSub === undefined) delete process.env.LOOM_SUBSCRIPTION_ID; else process.env.LOOM_SUBSCRIPTION_ID = savedSub;
});

describe('GET adf-runs', () => {
  it('lists only the runs of pipelines THIS database minted (positive + foreign-pipeline negative)', async () => {
    listRunsMock.mockResolvedValue([
      run('run-mine-1', 'loom_ingest_db_20261218100000'),
      run('run-other-db', 'loom_ingest_otherdb_20261218100000'),
      run('run-unrelated', 'nightly_etl'),
      run('run-mine-2', 'loom_ingest_db_20261217090000', 'Failed'),
    ]);
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.runs.map((x: any) => x.runId)).toEqual(['run-mine-1', 'run-mine-2']);
    expect(j.factoryName).toBe('loom-adf');
    // Positive pin: the real ADF client was asked, with the default window.
    expect(listRunsMock).toHaveBeenCalledWith(undefined, 7);
  });

  it('403s a foreign factory id and never queries ADF', async () => {
    const { GET } = await import('../route');
    const r = await GET(req('?factory=victim-factory'), PARAMS);
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe('factory_mismatch');
    expect(listRunsMock).not.toHaveBeenCalled();
  });

  it('accepts the pinned factory name (positive control for the 403 above)', async () => {
    const { GET } = await import('../route');
    const r = await GET(req('?factory=LOOM-ADF'), PARAMS);
    expect(r.status).toBe(200);
    expect(listRunsMock).toHaveBeenCalledTimes(1);
  });

  it('404s a caller who does not own the item and never queries ADF', async () => {
    loadOwnedItemMock.mockResolvedValue(null as any);
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(404);
    expect(listRunsMock).not.toHaveBeenCalled();
  });

  it('is read-scoped: the owner check is called with allowReadRoles', async () => {
    const { GET } = await import('../route');
    await GET(req(), PARAMS);
    expect(loadOwnedItemOpts.length).toBeGreaterThan(0);
    expect(loadOwnedItemOpts[0]).toMatchObject({ allowReadRoles: true });
  });

  it('clamps the window to ADF retention (45 days) and floors it at 1', async () => {
    const { GET } = await import('../route');
    await GET(req('?days=9999'), PARAMS);
    expect(listRunsMock).toHaveBeenLastCalledWith(undefined, 45);
    await GET(req('?days=-3'), PARAMS);
    expect(listRunsMock).toHaveBeenLastCalledWith(undefined, 1);
  });

  it('503s with the exact missing variable when ADF is not configured', async () => {
    gateMock.mockReturnValue({ missing: 'LOOM_SUBSCRIPTION_ID' });
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(503);
    expect((await r.json()).missing).toBe('LOOM_SUBSCRIPTION_ID');
  });

  it('502s with the real error when ADF fails, not an empty list', async () => {
    listRunsMock.mockRejectedValue(new Error('ARM 429 throttled'));
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe('ARM 429 throttled');
  });

  it('flags truncation when the factory-wide query hit its 50-run cap', async () => {
    listRunsMock.mockResolvedValue(Array.from({ length: 50 }, (_, i) => run(`r${i}`, 'nightly_etl')));
    const { GET } = await import('../route');
    const j = await (await GET(req(), PARAMS)).json();
    expect(j.truncated).toBe(true);
    expect(j.runs).toEqual([]);
  });
});
