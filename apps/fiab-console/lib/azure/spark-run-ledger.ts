/**
 * SPARK RUN LEDGER (#5804) - a durable record of the Spark work a tagged test
 * run starts, so the clean-up can cancel exactly those ids without listing a
 * pool.
 *
 * WHY: the name-suffix census (`spark-run-cleanup` before this) had to walk
 * every pool's Livy session and batch history. Every Commercial roll passed UAT
 * 13/13 and then failed the clean-up with `census truncated`: a pool's history
 * is longer than any bounded walk. The ledger makes the clean-up independent of
 * history length.
 *
 * SHAPE: one Cosmos doc per creation, partition = run tag, TTL'd.
 *   1. `intent`      written BEFORE the POST (no id yet).
 *   2. `created`     the same doc, upserted AFTER the POST with the Livy id.
 *   3. `not-created` the POST was definitively rejected (HTTP 4xx).
 * An `intent` that never resolves (the response was lost, or the process died)
 * is the only case the clean-up may answer with a listing.
 *
 * Untagged requests (all normal user traffic) never reach this file's I/O:
 * `withSparkLedger` returns `create()` untouched when no run tag is in scope.
 * Cosmos is multi-replica safe by construction; nothing here is in-memory state.
 */
import { randomUUID } from 'node:crypto';
import { loomServerCredential } from '@/lib/azure/aca-managed-identity';
import { currentUatRunTag } from '@/lib/azure/spark-run-marker';

export const SPARK_LEDGER_CONTAINER = 'spark-run-ledger';
/** Entries outlive a UAT run (minutes) and its clean-up by a wide margin, then self-evict. */
export const SPARK_LEDGER_TTL_SECONDS = 24 * 60 * 60;

export type SparkLedgerKind = 'session' | 'batch';
export type SparkLedgerStatus = 'intent' | 'created' | 'not-created';

export interface SparkLedgerEntry {
  id: string;
  runTag: string;
  pool: string;
  kind: SparkLedgerKind;
  status: SparkLedgerStatus;
  /** Livy session / batch id; present only when status is `created`. */
  sparkId?: number;
  createdAt: number;
  ttl: number;
}

export interface SparkLedgerStore {
  upsert(entry: SparkLedgerEntry): Promise<void>;
  listByTag(runTag: string): Promise<SparkLedgerEntry[]>;
}

let _injected: SparkLedgerStore | null = null;
let _cosmos: SparkLedgerStore | null = null;

/** Test seam: inject a store (or null to reset). */
export function _setSparkLedgerStoreForTests(s: SparkLedgerStore | null): void {
  _injected = s;
  _cosmos = null;
}

/** Thrown when the ledger cannot be reached. Callers must fail closed on it. */
export class SparkLedgerUnavailableError extends Error {
  constructor(detail: string) {
    super(`Spark run ledger unavailable: ${detail}`);
    this.name = 'SparkLedgerUnavailableError';
  }
}

export async function sparkLedgerStore(): Promise<SparkLedgerStore> {
  if (_injected) return _injected;
  if (_cosmos) return _cosmos;
  const endpoint = process.env.LOOM_COSMOS_ENDPOINT;
  if (!endpoint) {
    throw new SparkLedgerUnavailableError("LOOM_COSMOS_ENDPOINT is not set, so there is nowhere to record the run's Spark work");
  }
  try {
    const { CosmosClient } = await import('@azure/cosmos');
    const client = new CosmosClient({ endpoint, aadCredentials: loomServerCredential as any });
    const { database } = await client.databases.createIfNotExists({ id: process.env.LOOM_COSMOS_DATABASE || 'loom' });
    const { container } = await database.containers.createIfNotExists({
      id: SPARK_LEDGER_CONTAINER,
      partitionKey: { paths: ['/runTag'] },
      defaultTtl: SPARK_LEDGER_TTL_SECONDS,
    });
    _cosmos = {
      async upsert(entry) { await container.items.upsert(entry); },
      async listByTag(runTag) {
        const { resources } = await container.items
          .query<SparkLedgerEntry>(
            { query: 'SELECT * FROM c WHERE c.runTag = @t', parameters: [{ name: '@t', value: runTag }] },
            { partitionKey: runTag },
          )
          .fetchAll();
        return resources;
      },
    };
    return _cosmos;
  } catch (e: any) {
    throw new SparkLedgerUnavailableError(e?.message || String(e));
  }
}

/** A definite rejection: the service answered 4xx, so it created nothing. 408 is ambiguous and excluded. */
function isDefiniteRejection(e: unknown): boolean {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === 'number' && s >= 400 && s < 500 && s !== 408;
}

/**
 * Run `create` (the POST that starts a session/batch) under the run ledger.
 *
 * - No tag in scope: returns `create()` and does NO ledger I/O.
 * - Intent write fails: the request fails, and `create` is NEVER called (a
 *   tagged request is a test run; work the clean-up cannot find is the defect).
 * - `create` throws a definite 4xx: the entry is resolved `not-created`.
 * - Completion write fails after `create` succeeded: the work just created is
 *   cancelled with `cancel` and the request fails, saying whether the cancel held.
 */
export async function withSparkLedger<T extends { id: number }>(
  pool: string,
  kind: SparkLedgerKind,
  create: () => Promise<T>,
  cancel: (id: number) => Promise<void>,
): Promise<T> {
  const runTag = currentUatRunTag();
  if (!runTag) return create();

  const store = await sparkLedgerStore();
  const entry: SparkLedgerEntry = {
    id: randomUUID(), runTag, pool, kind, status: 'intent', createdAt: Date.now(), ttl: SPARK_LEDGER_TTL_SECONDS,
  };
  try {
    await store.upsert(entry);
  } catch (e: any) {
    throw new SparkLedgerUnavailableError(`could not record the intent to start a ${kind} on ${pool}: ${e?.message || String(e)}`);
  }

  let created: T;
  try {
    created = await create();
  } catch (e) {
    if (isDefiniteRejection(e)) {
      // Best effort: if this write fails the entry stays `intent`, and the clean-up
      // falls back to a bounded listing for it. Nothing is claimed that was not established.
      try { await store.upsert({ ...entry, status: 'not-created' }); } catch { /* see above */ }
    }
    throw e;
  }

  // No usable id in the response: leave the entry as `intent` so the clean-up
  // resolves it with its bounded listing rather than recording an id we do not have.
  if (typeof created?.id !== 'number') return created;
  try {
    await store.upsert({ ...entry, status: 'created', sparkId: created.id });
  } catch (e: any) {
    let cancelNote: string;
    try { await cancel(created.id); cancelNote = `the ${kind} ${pool}/${created.id} was cancelled`; }
    catch (ce: any) { cancelNote = `cancelling the ${kind} ${pool}/${created.id} ALSO failed (${ce?.message || String(ce)}); it may still be running`; }
    throw new SparkLedgerUnavailableError(`${kind} ${pool}/${created.id} was created but its ledger entry could not be completed (${e?.message || String(e)}); ${cancelNote}`);
  }
  return created;
}
