/**
 * POST /api/migrate/copy passes the caller's Snowflake connection to the engine.
 * Real: the route, copy plan, copy engine, snowflake-adf, connections store.
 * Faked: session, Cosmos (partitioned), Key Vault, ADF, ADLS account name.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const OID = 'user-oid';
const TID = 'tenant-tid';

const h = vi.hoisted(() => ({
  upsertLinkedService: vi.fn(async (_n: string, _s: any) => ({} as any)),
  upsertDataset: vi.fn(async (_n: string, _s: any) => ({} as any)),
  upsertPipeline: vi.fn(async (_n: string, _s: any) => ({} as any)),
  runPipeline: vi.fn(async (_n: string) => ({ runId: 'run-1' })),
  docs: new Map<string, any>(),
  reads: [] as string[],
  session: { current: null as any },
}));

vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSession: () => h.session.current,
}));
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: async () => true }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: () => {} }));
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => null,
  adfCdcConfigGate: () => null,
  upsertLinkedService: h.upsertLinkedService,
  upsertDataset: h.upsertDataset,
  upsertPipeline: h.upsertPipeline,
  runPipeline: h.runPipeline,
  getLinkedService: async (name: string) => ({
    properties: { type: name === 'loom_mirror_staging_blob' ? 'AzureBlobStorage' : 'SnowflakeV2' },
  }),
  listActivityRuns: async () => [],
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  auditLogContainer: async () => ({ items: { create: async () => ({}) } }),
  migrationCopyJobsContainer: async () => ({ items: { upsert: async (d: any) => ({ resource: d }) } }),
  connectionsContainer: async () => ({
    item: (id: string, pk: string) => ({
      read: async () => { h.reads.push(pk); return { resource: h.docs.get(`${pk}/${id}`) }; },
    }),
  }),
}));
vi.mock('@/lib/azure/kv-secrets-client', () => ({ vaultUrl: () => 'https://kv.vault.azure.net' }));
vi.mock('@/lib/azure/adls-client', () => ({
  getAccountName: () => 'stloomtest',
  pathToHttpsUrl: (c: string, p: string) => `https://stloomtest.dfs.core.windows.net/${c}/${p}`,
}));

const CONN = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444', tenantId: OID, name: 'Sales', type: 'snowflake',
  authMethod: 'key-pair', host: 'myorg-acct1', database: 'analytics', warehouse: 'WH', username: 'loom',
  secretRef: 'loom-conn-x',
};

const REPORT = {
  sourceType: 'snowflake',
  objects: [{
    sourceType: 'snowflake', sourceKind: 'relational-table', name: 'Orders', schema: 'SALES', database: 'ANALYTICS',
    loomItemType: 'lakehouse', effort: 'needs-review',
  }],
};

async function start(extra: Record<string, unknown> = {}) {
  const { POST } = await import('@/app/api/migrate/copy/route');
  const req = new Request('http://local/api/migrate/copy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start', report: REPORT, ...extra }),
  }) as any;
  const res = await POST(req, { params: Promise.resolve({}) } as any);
  return { status: res.status, json: (await res.json()) as any };
}

const adfWrites = () => [h.upsertLinkedService, h.upsertDataset, h.upsertPipeline, h.runPipeline]
  .reduce((n, f) => n + f.mock.calls.length, 0);

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  h.reads.length = 0;
  h.docs.clear();
  h.docs.set(`${OID}/${CONN.id}`, { ...CONN });
  h.session.current = { claims: { oid: OID, tid: TID, upn: 'admin@contoso.com' }, exp: Date.now() / 1000 + 3600 };
  process.env.LOOM_TENANT_ADMIN_OID = OID;
  process.env.LOOM_BRONZE_URL = 'https://stloomtest.dfs.core.windows.net/bronze';
  delete process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_ADLS_LINKED_SERVICE;
});
afterEach(() => { process.env = { ...ENV }; });

describe('POST /api/migrate/copy with a Snowflake connection', () => {
  it("looks the connection up under the caller's oid, not the tenant id", async () => {
    // Red if the route passes tid: the read is under `tenant-tid` and gates.
    const res = await start({ connectionId: CONN.id });
    expect(res.json.job?.adfRunId).toBe('run-1');
    expect(h.reads.length).toBeGreaterThan(0);
    expect(new Set(h.reads)).toEqual(new Set([OID]));
  });

  it('without a connection, says to pick one and writes nothing to Data Factory', async () => {
    // Red if the route invents a connection or an override: adfWrites() > 0.
    const res = await start();
    expect(res.json.gated).toBe(true);
    expect(res.json.gate.missing).toEqual(['snowflake-connection']);
    expect(res.json.gate.remediation).toContain('Pick a Snowflake connection');
    expect(res.json.gate.fixItHref).toBe('/connections');
    expect(adfWrites()).toBe(0);
  });

  it('refuses a session with no tid before any lookup or write', async () => {
    h.session.current = { claims: { oid: OID, upn: 'a@contoso.com' }, exp: Date.now() / 1000 + 3600 };
    const res = await start({ connectionId: CONN.id });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('tenant_required');
    expect(h.reads).toEqual([]);
    expect(adfWrites()).toBe(0);
  });

  it("refuses another user's connection id before any dataset, pipeline or run", async () => {
    h.docs.clear();
    h.docs.set(`someone-else/${CONN.id}`, { ...CONN, tenantId: 'someone-else' });
    const res = await start({ connectionId: CONN.id });
    expect(res.json.gate.remediation).toContain('not found among yours');
    // The engine binds the Bronze sink before it looks the source up, so that
    // one linked service is written. Nothing for the source is.
    expect(h.upsertLinkedService.mock.calls.map((c) => (c[1] as any).properties.type)).not.toContain('SnowflakeV2');
    expect(h.upsertDataset).not.toHaveBeenCalled();
    expect(h.upsertPipeline).not.toHaveBeenCalled();
    expect(h.runPipeline).not.toHaveBeenCalled();
  });

  it("returns the engine's source note", async () => {
    process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE = 'pinned_ls';
    const res = await start({ connectionId: CONN.id });
    // Red if the route drops `sourceNote`.
    expect(res.json.sourceNote).toContain('pinned_ls');
  });
});
