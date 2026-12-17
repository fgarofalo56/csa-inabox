/**
 * #5804: the run ledger around Spark creation. Every `it` names the input that
 * breaks it (assertion-design.md).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/azure/aca-managed-identity', () => {
  class Cred { async getToken() { return { token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { AcaManagedIdentityCredential: Cred, loomServerCredential: new Cred() };
});

interface Req { method: string; url: string; body: any }
let requests: Req[] = [];
/** POST /sessions and /batches answer this; DELETE answers 200. */
let postResponse: () => { status: number; body: unknown } = () => ({ status: 201, body: { id: 41, state: 'starting' } });

vi.mock('@/lib/azure/fetch-with-timeout', () => {
  class FetchTimeoutError extends Error {}
  return {
    FetchTimeoutError,
    DEFAULT_SERVER_FETCH_TIMEOUT_MS: 30_000,
    fetchWithTimeout: async (input: string, init?: RequestInit) => {
      const method = init?.method || 'GET';
      requests.push({ method, url: input, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (method === 'POST') {
        const r = postResponse();
        return new Response(JSON.stringify(r.body), { status: r.status });
      }
      return new Response('{}', { status: 200 });
    },
  };
});

import { runWithUatRunTag } from '../spark-run-marker';
import {
  _setSparkLedgerStoreForTests, withSparkLedger, SparkLedgerUnavailableError, type SparkLedgerEntry,
} from '../spark-run-ledger';

const TAG = 'a1b2c3d4e5f60718';

let upserts: SparkLedgerEntry[];
let calls: string[];
let failUpsertAt: number | null;
function installStore() {
  upserts = []; calls = []; failUpsertAt = null;
  _setSparkLedgerStoreForTests({
    upsert: async (e) => {
      calls.push(`upsert:${e.status}`);
      if (failUpsertAt === calls.filter((c) => c.startsWith('upsert')).length) throw new Error('cosmos down');
      upserts.push({ ...e });
    },
    listByTag: async () => { calls.push('list'); return []; },
  });
}

beforeEach(() => {
  requests = [];
  postResponse = () => ({ status: 201, body: { id: 41, state: 'starting' } });
  process.env.LOOM_SYNAPSE_WORKSPACE = 'ws1';
  installStore();
});

describe('withSparkLedger', () => {
  it('an UNTAGGED request does zero ledger calls and just runs create (a store call here would break normal user traffic)', async () => {
    const create = vi.fn(async () => ({ id: 5 }));
    const out = await withSparkLedger('p', 'session', create, async () => undefined);
    expect(out).toEqual({ id: 5 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  });

  it('a tagged request writes the intent BEFORE create, then completes it with the id', async () => {
    const order: string[] = [];
    const create = vi.fn(async () => { order.push(`create(after ${calls.length} ledger call)`); return { id: 9 }; });
    await runWithUatRunTag(TAG, () => withSparkLedger('loombatch', 'batch', create, async () => undefined));
    expect(order).toEqual(['create(after 1 ledger call)']); // intent first
    expect(calls).toEqual(['upsert:intent', 'upsert:created']);
    expect(upserts[1]).toMatchObject({ runTag: TAG, pool: 'loombatch', kind: 'batch', status: 'created', sparkId: 9 });
    expect(upserts[1].id).toBe(upserts[0].id); // same doc, completed in place
    expect(upserts[0].ttl).toBeGreaterThan(0);
  });

  it('a failed INTENT write fails the request and never calls create', async () => {
    failUpsertAt = 1;
    const create = vi.fn(async () => ({ id: 9 }));
    await expect(runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', create, async () => undefined)))
      .rejects.toBeInstanceOf(SparkLedgerUnavailableError);
    expect(create).not.toHaveBeenCalled();
  });

  it('a definite 4xx rejection resolves the intent as not-created; a 500 leaves it as an intent', async () => {
    const reject = (status: number) => async () => { throw Object.assign(new Error(`failed ${status}`), { status }); };
    await expect(runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', reject(400), async () => undefined))).rejects.toThrow('400');
    expect(calls).toEqual(['upsert:intent', 'upsert:not-created']);
    calls.length = 0;
    await expect(runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', reject(500), async () => undefined))).rejects.toThrow('500');
    expect(calls).toEqual(['upsert:intent']); // the service may have created it: not claimed as absent
    calls.length = 0;
    await expect(runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', reject(408), async () => undefined))).rejects.toThrow('408');
    expect(calls).toEqual(['upsert:intent']); // 408 is ambiguous, not a definite rejection
  });

  it('a failed COMPLETION write cancels the work just created and fails the request, saying so', async () => {
    failUpsertAt = 2;
    const cancel = vi.fn(async () => undefined);
    const p = runWithUatRunTag(TAG, () => withSparkLedger('loombatch', 'batch', async () => ({ id: 77 }), cancel));
    await expect(p).rejects.toThrow(/batch loombatch\/77 was created but its ledger entry could not be completed.*was cancelled/);
    expect(cancel).toHaveBeenCalledWith(77);
  });

  it('when that cancel ALSO fails the error says the work may still be running (no false "cancelled")', async () => {
    failUpsertAt = 2;
    const p = runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', async () => ({ id: 3 }), async () => { throw new Error('boom'); }));
    await expect(p).rejects.toThrow(/ALSO failed \(boom\); it may still be running/);
  });

  it('a create response with no numeric id leaves the entry as an intent (no invented id)', async () => {
    await runWithUatRunTag(TAG, () => withSparkLedger('p', 'session', async () => ({}) as { id: number }, async () => undefined));
    expect(calls).toEqual(['upsert:intent']);
  });
});

describe('creation sites are wired through the ledger', () => {
  it('submitSparkBatchJob: tagged = intent -> POST -> created(id); untagged = POST only', async () => {
    const { submitSparkBatchJob } = await import('../synapse-dev-client');
    await runWithUatRunTag(TAG, () => submitSparkBatchJob('loombatch', { name: 'j', file: 'f' } as any));
    expect(calls).toEqual(['upsert:intent', 'upsert:created']);
    expect(upserts[1]).toMatchObject({ kind: 'batch', pool: 'loombatch', sparkId: 41 });
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1);

    calls.length = 0;
    await submitSparkBatchJob('loombatch', { name: 'j', file: 'f' } as any);
    expect(calls).toEqual([]);
  });

  it('createLivySessionAsync (dev-client): tagged records a session, untagged records nothing', async () => {
    const { createLivySessionAsync } = await import('../synapse-dev-client');
    await runWithUatRunTag(TAG, () => createLivySessionAsync('loombatch', 'pyspark', 'n'));
    expect(calls).toEqual(['upsert:intent', 'upsert:created']);
    expect(upserts[1]).toMatchObject({ kind: 'session', sparkId: 41 });
    calls.length = 0;
    await createLivySessionAsync('loombatch', 'pyspark', 'n');
    expect(calls).toEqual([]);
  });

  it('createLivySession (livy-client): tagged records a session, untagged records nothing', async () => {
    const { createLivySession } = await import('../synapse-livy-client');
    await runWithUatRunTag(TAG, () => createLivySession('loombatch', { kind: 'pyspark' } as any));
    expect(calls).toEqual(['upsert:intent', 'upsert:created']);
    expect(upserts[1]).toMatchObject({ kind: 'session', pool: 'loombatch', sparkId: 41 });
    calls.length = 0;
    await createLivySession('loombatch', { kind: 'pyspark' } as any);
    expect(calls).toEqual([]);
  });

  it('submitLivyBatch (dev-client): its session create is ledgered even though the session then dies', async () => {
    postResponse = () => ({ status: 201, body: { id: 41, state: 'dead' } });
    const { submitLivyBatch } = await import('../synapse-dev-client');
    await expect(runWithUatRunTag(TAG, () => submitLivyBatch({ poolName: 'loombatch', code: '1' }))).rejects.toThrow(/terminal state/);
    expect(calls).toEqual(['upsert:intent', 'upsert:created']);
    expect(upserts[1]).toMatchObject({ kind: 'session', sparkId: 41 });
  });

  it('a tagged 400 from the service surfaces its error and resolves the entry as not-created', async () => {
    postResponse = () => ({ status: 400, body: { error: 'bad' } });
    const { createLivySession } = await import('../synapse-livy-client');
    await expect(runWithUatRunTag(TAG, () => createLivySession('loombatch', { kind: 'pyspark' } as any))).rejects.toThrow(/failed 400/);
    expect(calls).toEqual(['upsert:intent', 'upsert:not-created']);
  });
});

describe('wrapped client: a store that throws at the intent write', () => {
  it('the request fails and the POST is never sent (no unrecorded Spark work)', async () => {
    _setSparkLedgerStoreForTests({
      upsert: async () => { throw new Error('cosmos 503'); },
      listByTag: async () => [],
    });
    const { submitSparkBatchJob } = await import('../synapse-dev-client');
    await expect(runWithUatRunTag(TAG, () => submitSparkBatchJob('loombatch', { name: 'j', file: 'f' } as any)))
      .rejects.toThrow(/Spark run ledger unavailable.*cosmos 503/);
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});
