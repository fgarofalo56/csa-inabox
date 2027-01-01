/**
 * Copy-in from Snowflake resolves its source linked service from the caller's
 * Loom connection; no environment variable is required (W1.4).
 *
 * Real: the copy engine, `snowflake-adf`, the connections store. Faked: Cosmos,
 * Key Vault, ADF and the ADLS account name.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startCopyIn } from '@/lib/migrate/copy-engine';
import { snowflakeLinkedServiceName } from '@/lib/azure/snowflake-adf';

const arm = vi.hoisted(() => ({
  upsertLinkedService: vi.fn(async (_n: string, _s: any) => ({} as any)),
  upsertDataset: vi.fn(async (_n: string, _s: any) => ({} as any)),
  upsertPipeline: vi.fn(async (_n: string, _s: any) => ({} as any)),
  runPipeline: vi.fn(async (_n: string) => ({ runId: 'run-1' })),
  getLinkedService: vi.fn(async (name: string) => ({
    properties: { type: name === 'loom_mirror_staging_blob' ? 'AzureBlobStorage' : 'SnowflakeV2' },
  } as any)),
  docs: new Map<string, any>(),
}));

vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => null,
  adfCdcConfigGate: () => null,
  upsertLinkedService: arm.upsertLinkedService,
  upsertDataset: arm.upsertDataset,
  upsertPipeline: arm.upsertPipeline,
  runPipeline: arm.runPipeline,
  getLinkedService: arm.getLinkedService,
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  connectionsContainer: async () => ({
    item: (id: string, pk: string) => ({ read: async () => ({ resource: arm.docs.get(`${pk}/${id}`) }) }),
  }),
}));
vi.mock('@/lib/azure/kv-secrets-client', () => ({ vaultUrl: () => 'https://kv.vault.azure.net' }));
vi.mock('@/lib/azure/adls-client', () => ({
  getAccountName: () => 'stloomtest',
  pathToHttpsUrl: (c: string, p: string) => `https://stloomtest.dfs.core.windows.net/${c}/${p}`,
}));

const CONN = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444', tenantId: 'owner-1', name: 'Sales', type: 'snowflake',
  authMethod: 'sql-password', host: 'myorg-acct1', database: 'analytics', warehouse: 'WH', username: 'loom',
  secretRef: 'loom-conn-x',
};
const MINE = { ownerOid: 'owner-1', connectionId: CONN.id };

const PLAN = {
  sourceType: 'snowflake' as const,
  objects: [{
    source: { database: 'ANALYTICS', schema: 'sales', name: 'Orders', sourceKind: 'relational-table' },
    targetKind: 'lakehouse', targetTable: 'orders', landingSegment: 'ANALYTICS.sales.Orders', columnMapping: 'by-name',
  }],
} as any;

const ENV = { ...process.env };
beforeEach(() => {
  vi.clearAllMocks();
  arm.docs.clear();
  arm.docs.set(`owner-1/${CONN.id}`, { ...CONN });
  process.env.LOOM_BRONZE_URL = 'https://stloomtest.dfs.core.windows.net/bronze';
  delete process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_ADLS_LINKED_SERVICE;
});
afterEach(() => { process.env = { ...ENV }; });

/** The linked service the source dataset was authored on. */
const sourceLs = () => arm.upsertDataset.mock.calls
  .map((c) => (c[1] as any).properties)
  .find((p) => p.type !== 'Parquet')?.linkedServiceName.referenceName;

const snowflakeUpserts = () => arm.upsertLinkedService.mock.calls.filter((c) => (c[1] as any).properties.type === 'SnowflakeV2');

async function gateOf(p: ReturnType<typeof startCopyIn>) {
  const res = await p;
  if (res.ok) throw new Error('expected a gate, the copy started');
  return res.gate;
}

describe('startCopyIn — source from the caller\'s Snowflake connection', () => {
  it('runs with the override UNSET, on the connection\'s own linked service', async () => {
    // Fails if the engine still demands LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE.
    const res = await startCopyIn(PLAN, 'mig1', MINE);
    expect(res.ok).toBe(true);
    expect(sourceLs()).toBe(snowflakeLinkedServiceName(CONN));
    expect(snowflakeUpserts().map((c) => c[0])).toEqual([snowflakeLinkedServiceName(CONN)]);
    expect(arm.runPipeline).toHaveBeenCalledTimes(1);
  });

  it("refuses another user's connection and writes no Snowflake binding", async () => {
    // Fails if the lookup is not partitioned by ownerOid.
    const gate = await gateOf(startCopyIn(PLAN, 'mig1', { ...MINE, ownerOid: 'owner-2' }));
    expect(gate.missing).toBe('snowflake-connection');
    expect(gate.message).toMatch(/not one of yours/);
    expect(snowflakeUpserts()).toEqual([]);
    expect(arm.runPipeline).not.toHaveBeenCalled();
  });

  it('does not let the legacy source override stand in for a refused connection', async () => {
    // Fails if the refusal falls through to LOOM_MIRROR_SOURCE_LINKED_SERVICE.
    process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE = 'some_sql_ls';
    const gate = await gateOf(startCopyIn(PLAN, 'mig1', { ...MINE, ownerOid: 'owner-2' }));
    expect(gate.missing).toBe('snowflake-connection');
    expect(arm.runPipeline).not.toHaveBeenCalled();
  });

  it('asks for a Snowflake connection, not an environment variable, when none is given', async () => {
    const gate = await gateOf(startCopyIn(PLAN, 'mig1'));
    expect(gate.missing).toBe('snowflake-connection');
    expect(gate.message).toMatch(/Pick a Snowflake connection/);
    expect(gate.message).not.toMatch(/LOOM_/);
    expect(arm.upsertPipeline).not.toHaveBeenCalled();
  });

  it('keeps the override: uses it and writes no linked service of its own', async () => {
    // Fails if the connection's binding replaces or overwrites the pinned one.
    process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE = 'hand_tuned_ls';
    const res = await startCopyIn(PLAN, 'mig1', MINE);
    expect(res.ok).toBe(true);
    expect(sourceLs()).toBe('hand_tuned_ls');
    expect(snowflakeUpserts()).toEqual([]);
  });

  it('refuses a connection for a different database than the plan reads', async () => {
    // Otherwise OTHER_DB's session would serve rows labelled ANALYTICS.
    arm.docs.set(`owner-1/${CONN.id}`, { ...CONN, database: 'OTHER_DB' });
    const gate = await gateOf(startCopyIn(PLAN, 'mig1', MINE));
    expect(gate.missing).toBe('snowflake-connection-database');
    expect(arm.runPipeline).not.toHaveBeenCalled();
  });

  it('refuses a non-Snowflake connection', async () => {
    arm.docs.set(`owner-1/${CONN.id}`, { ...CONN, type: 'generic-sql' });
    expect((await gateOf(startCopyIn(PLAN, 'mig1', MINE))).missing).toBe('snowflake-connection');
    expect(arm.runPipeline).not.toHaveBeenCalled();
  });

  it('turns a binding failure into a gate that does not repeat the raw error', async () => {
    // Fails if startCopyIn rejects, or echoes the ARM body.
    arm.upsertLinkedService.mockImplementation(async (name: string) => {
      if (name.startsWith('LS_Loom_')) throw Object.assign(new Error('400: echoed-credential-9x'), { status: 400 });
      return {} as any;
    });
    const gate = await gateOf(startCopyIn(PLAN, 'mig1', MINE));
    expect(gate.missing).toBe('snowflake-linked-service');
    expect(gate.message).toContain('HTTP 400');
    expect(gate.message).not.toContain('echoed-credential-9x');
    arm.upsertLinkedService.mockImplementation(async () => ({} as any));
  });
});
