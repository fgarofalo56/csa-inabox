/**
 * #5804: the real Cosmos-backed store says plainly when its container is missing (R7).
 * The @azure/cosmos client is stubbed; the init logic in `sparkLedgerStore` is real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/azure/aca-managed-identity', () => ({ loomServerCredential: {} }));

let readErr: any = null;
let createErr: any = null;
let upsertErr: any = null;
const createCalls: unknown[] = [];

vi.mock('@azure/cosmos', () => {
  const container = {
    read: async () => { if (readErr) throw readErr; return {}; },
    items: {
      upsert: async () => { if (upsertErr) throw upsertErr; },
      query: () => ({ fetchAll: async () => ({ resources: [] }) }),
    },
  };
  const database = {
    container: () => container,
    containers: { createIfNotExists: async (d: unknown) => { createCalls.push(d); if (createErr) throw createErr; return { container }; } },
  };
  class CosmosClient {
    databases = { createIfNotExists: async () => ({ database }) };
  }
  return { CosmosClient };
});

import { sparkLedgerStore, _setSparkLedgerStoreForTests, SparkLedgerUnavailableError } from '../spark-run-ledger';

beforeEach(() => {
  readErr = createErr = upsertErr = null;
  createCalls.length = 0;
  _setSparkLedgerStoreForTests(null);
  process.env.LOOM_COSMOS_ENDPOINT = 'https://example.invalid';
});

describe('sparkLedgerStore', () => {
  it('missing container + create refused: names the container and the deploy that creates it', async () => {
    readErr = { code: 404, message: 'NotFound' };
    createErr = { code: 403, message: 'blocked by RBAC' };
    const err = await sparkLedgerStore().catch((e) => e);
    expect(err).toBeInstanceOf(SparkLedgerUnavailableError);
    expect(err.message).toContain("'spark-run-ledger' does not exist");
    expect(err.message).toContain('run_mode=full');
    expect(err.message).toContain('blocked by RBAC');
  });

  it('an existing container is used without any create call (a create would be refused under RBAC)', async () => {
    const store = await sparkLedgerStore();
    await store.upsert({ id: 'a', runTag: 'abcdefgh', pool: 'p', kind: 'batch', status: 'intent', createdAt: 1, ttl: 1 });
    expect(createCalls).toHaveLength(0);
  });

  it('a 404 at the first write is reported as the missing container, not a bare Cosmos error', async () => {
    const store = await sparkLedgerStore();
    upsertErr = { code: 404, message: 'Resource Not Found' };
    await expect(store.upsert({ id: 'a', runTag: 'abcdefgh', pool: 'p', kind: 'batch', status: 'intent', createdAt: 1, ttl: 1 }))
      .rejects.toThrow(/run_mode=full/);
  });
});
