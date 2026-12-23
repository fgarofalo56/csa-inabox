/**
 * #3626 — GET /api/items/azure-sql-database/[id]/adf-runs.
 *
 * The route feeds the run-receipt Dropdown. Each test names the value that would
 * break it:
 *   - prefix collision: database `db` must NOT see `loom_ingest_db_x_<ts>`
 *     (breaks if the match is a bare startsWith instead of prefix + 14 digits).
 *   - foreign factory:  `?factory=other-factory` must 403 and never reach ADF.
 *   - foreign pipeline: `loom_ingest_otherdb_<ts>` and `nightly_etl` are never
 *     queried (asserted on the exact PipelineName filters ADF was asked for).
 *   - non-owner:        404 and ADF is never queried.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const OID = 'oid-owner';
const GOVERNED = '11111111-1111-1111-1111-111111111111';

const getSessionMock = vi.fn(() => ({ claims: { oid: OID, upn: 'owner@loom.test', tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 }) as any);
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSessionMock() }));

const OWNED_ITEM = {
  id: 'item1', workspaceId: 'ws1', itemType: 'azure-sql-database',
  displayName: 'Mine', state: { connection: { family: 'azure-sql', server: 'srv', database: 'db' }, sqlBinding: { connected: [{ host: 'srv.database.windows.net', database: 'db' }] } },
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
const listPipelinesMock = vi.fn(async (): Promise<any[]> => []);
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => gateMock(),
  defaultFactoryName: () => 'loom-adf',
  listPipelineRuns: (n?: string, d?: number) => listRunsMock(n, d),
  listPipelines: () => listPipelinesMock(),
}));

/** Seed the factory: pipelines, each with the runs ADF returns for that exact PipelineName. */
function seed(byPipeline: Record<string, any[]>) {
  listPipelinesMock.mockResolvedValue(Object.keys(byPipeline).map((name) => ({ name })));
  listRunsMock.mockImplementation(async (n?: string) => (n ? byPipeline[n] ?? [] : []));
}

const PARAMS = { params: Promise.resolve({ id: 'item1' }) } as any;
const req = (qs = '') => new NextRequest(`http://localhost/api/items/azure-sql-database/item1/adf-runs${qs}`);

const run = (runId: string, pipelineName: string, status = 'Succeeded') => ({
  runId, pipelineName, status, runStart: '2026-12-18T10:00:00Z', runEnd: '2026-12-18T10:05:00Z',
});

let savedSub: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  listRunsMock.mockReset();
  listPipelinesMock.mockReset();
  listRunsMock.mockResolvedValue([]);
  listPipelinesMock.mockResolvedValue([]);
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
    seed({
      loom_ingest_db_20261218100000: [run('run-mine-1', 'loom_ingest_db_20261218100000')],
      loom_ingest_otherdb_20261218100000: [run('run-other-db', 'loom_ingest_otherdb_20261218100000')],
      nightly_etl: [run('run-unrelated', 'nightly_etl')],
      loom_ingest_db_20261217090000: [run('run-mine-2', 'loom_ingest_db_20261217090000', 'Failed')],
    });
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.runs.map((x: any) => x.runId).sort()).toEqual(['run-mine-1', 'run-mine-2']);
    expect(j.factoryName).toBe('loom-adf');
    // Positive pin: ADF was asked per exact pipeline name, never for other pipelines.
    expect(listRunsMock.mock.calls.map((c) => c[0]).sort()).toEqual([
      'loom_ingest_db_20261217090000', 'loom_ingest_db_20261218100000',
    ]);
    expect(listRunsMock).toHaveBeenCalledWith('loom_ingest_db_20261218100000', 7);
  });

  it('a database named `db` does NOT see the pipelines of database `db_x` (prefix collision)', async () => {
    // Value that breaks it: a bare startsWith(`loom_ingest_db_`) also matches
    // `loom_ingest_db_x_20261218100000`, leaking another item's run ids.
    seed({
      loom_ingest_db_x_20261218100000: [run('run-db-x', 'loom_ingest_db_x_20261218100000')],
      loom_ingest_db_20261218100000: [run('run-db', 'loom_ingest_db_20261218100000')],
    });
    const { GET } = await import('../route');
    const j = await (await GET(req(), PARAMS)).json();
    expect(j.runs.map((x: any) => x.runId)).toEqual(['run-db']);
    expect(listRunsMock).not.toHaveBeenCalledWith('loom_ingest_db_x_20261218100000', expect.anything());
  });

  it('403s a foreign factory id and never queries ADF', async () => {
    const { GET } = await import('../route');
    const r = await GET(req('?factory=victim-factory'), PARAMS);
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe('factory_mismatch');
    expect(listPipelinesMock).not.toHaveBeenCalled();
    expect(listRunsMock).not.toHaveBeenCalled();
  });

  it('accepts the pinned factory name (positive control for the 403 above)', async () => {
    seed({ loom_ingest_db_20261218100000: [] });
    const { GET } = await import('../route');
    const r = await GET(req('?factory=LOOM-ADF'), PARAMS);
    expect(r.status).toBe(200);
    expect(listPipelinesMock).toHaveBeenCalledTimes(1);
  });

  it('404s a caller who does not own the item and never queries ADF', async () => {
    loadOwnedItemMock.mockResolvedValue(null as any);
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(404);
    expect(listPipelinesMock).not.toHaveBeenCalled();
  });

  it('is read-scoped: the owner check is called with allowReadRoles', async () => {
    const { GET } = await import('../route');
    await GET(req(), PARAMS);
    expect(loadOwnedItemOpts.length).toBeGreaterThan(0);
    expect(loadOwnedItemOpts[0]).toMatchObject({ allowReadRoles: true });
  });

  it('clamps the window to ADF retention (45 days) and floors it at 1', async () => {
    seed({ loom_ingest_db_20261218100000: [] });
    const { GET } = await import('../route');
    await GET(req('?days=9999'), PARAMS);
    expect(listRunsMock).toHaveBeenLastCalledWith('loom_ingest_db_20261218100000', 45);
    await GET(req('?days=-3'), PARAMS);
    expect(listRunsMock).toHaveBeenLastCalledWith('loom_ingest_db_20261218100000', 1);
  });

  it('503s with the exact missing variable when ADF is not configured', async () => {
    gateMock.mockReturnValue({ missing: 'LOOM_SUBSCRIPTION_ID' });
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(503);
    expect((await r.json()).missing).toBe('LOOM_SUBSCRIPTION_ID');
  });

  it('502s with the real error when ADF fails, not an empty list', async () => {
    listPipelinesMock.mockRejectedValue(new Error('ARM 429 throttled'));
    const { GET } = await import('../route');
    const r = await GET(req(), PARAMS);
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe('ARM 429 throttled');
  });

  it('flags truncation when more pipelines exist than the per-request cap (10)', async () => {
    const m: Record<string, any[]> = {};
    for (let i = 0; i < 12; i++) m[`loom_ingest_db_2026121810${String(i).padStart(4, '0')}`] = [];
    seed(m);
    const { GET } = await import('../route');
    const j = await (await GET(req(), PARAMS)).json();
    expect(j.truncated).toBe(true);
    expect(listRunsMock).toHaveBeenCalledTimes(10);
  });

  it('does not flag truncation for a small, complete result', async () => {
    seed({ loom_ingest_db_20261218100000: [run('r1', 'loom_ingest_db_20261218100000')] });
    const { GET } = await import('../route');
    expect((await (await GET(req(), PARAMS)).json()).truncated).toBe(false);
  });
});
