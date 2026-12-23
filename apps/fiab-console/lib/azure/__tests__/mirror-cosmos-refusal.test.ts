/**
 * A refused incremental read stops the mirror run. It must not be answered by
 * reading the whole container, and it must not overwrite the saved watermark.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ queryItems: vi.fn(), uploadFile: vi.fn(async () => undefined) }));

vi.mock('../cosmos-data-client', () => ({
  queryItems: h.queryItems,
  assertCosmosReadTarget: async () => undefined,
}));
vi.mock('../cosmos-account-client', () => ({ listContainers: vi.fn(async () => []) }));
vi.mock('../adls-client', () => ({
  uploadFile: h.uploadFile,
  pathToHttpsUrl: (_c: string, p: string) => `https://acct.dfs.core.windows.net/bronze/${p}`,
  getAccountName: () => 'acct',
  listPaths: vi.fn(async () => []),
  resolveAbfssRoot: vi.fn(async () => 'abfss://bronze@acct.dfs.core.windows.net'),
}));
vi.mock('@/lib/ingest/contract-enforcement', () => ({
  enforceOrPassThrough: vi.fn(async (_c: unknown, rows: unknown[]) => ({ rows, quarantined: 0 })),
}));

import { runMirrorSnapshot, type MirrorSource, type MirrorTableResult } from '../mirror-engine';
import { DatabaseListUnreadableError, LoomOwnStoreError } from '../loom-own-store';

const SRC: MirrorSource = {
  sourceType: 'CosmosDb', server: '', database: 'sales', tables: [{ schema: 'cosmos', table: 'orders' }],
};
const SAVED = [{ schema: 'cosmos', table: 'orders', watermark: '100' }] as unknown as MirrorTableResult[];
const run = (prev: MirrorTableResult[] = SAVED) => runMirrorSnapshot('m1', 'ws1', SRC, prev);

beforeEach(() => {
  h.queryItems.mockReset().mockResolvedValue({ documents: [] });
  h.uploadFile.mockClear();
  vi.stubEnv('LOOM_BRONZE_URL', 'https://acct.dfs.core.windows.net/bronze');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('Cosmos mirror, refused read', () => {
  // Breaks on: the inner catch keeping the refusal (a second read; the run resolves).
  it.each([
    ['a refusal', new LoomOwnStoreError('refused')],
    ['an unreadable database list', new DatabaseListUnreadableError('unreadable')],
  ])('rejects on %s from the incremental read, without a full read', async (_label, refusal) => {
    h.queryItems.mockRejectedValueOnce(refusal);
    await expect(run()).rejects.toBe(refusal);
    expect(h.queryItems).toHaveBeenCalledTimes(1);
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  // Breaks on: the outer catch turning a refusal into a per-table error.
  it('rejects on a refusal from a first, full read', async () => {
    h.queryItems.mockRejectedValueOnce(new LoomOwnStoreError('refused'));
    await expect(run([])).rejects.toBeInstanceOf(LoomOwnStoreError);
  });

  // Breaks on: rethrowing every error (the run rejects, one read).
  it('still falls back to a full read on any other failure', async () => {
    h.queryItems.mockRejectedValueOnce(new Error('transient'));
    const result = await run();
    expect(h.queryItems).toHaveBeenCalledTimes(2);
    expect(h.queryItems.mock.calls[1][2]).toBe('SELECT * FROM c');
    expect(result.tables[0].status).toBe('replicated');
  });
});
