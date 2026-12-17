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
    // The account sets disableLocalAuth=true, so the console holds Entra DATA-plane RBAC only and
    // that does not authorise creating a container. The container is declared in bicep
    // (admin-plane/loom-console-cosmos.bicep + landing-zone/cosmos.bicep); this create is only the
    // fallback for an account whose own role can create one. Read first, create only on 404.
    const existing = database.container(SPARK_LEDGER_CONTAINER);
    try {
      await existing.read();
    } catch (readErr: any) {
      if (cosmosStatus(readErr) !== 404) throw readErr;
      try {
        await database.containers.createIfNotExists({
          id: SPARK_LEDGER_CONTAINER,
          partitionKey: { paths: ['/runTag'] },
          defaultTtl: SPARK_LEDGER_TTL_SECONDS,
        });
      } catch (createErr: any) {
        throw new Error(missingContainerMessage(createErr?.message || String(createErr)));
      }
    }
    const container = existing;
    _cosmos = {
      async upsert(entry) {
        try { await container.items.upsert(entry); }
        catch (e: any) { throw rethrowCosmos(e); }
      },
      // Read-your-writes assumption: the clean-up runs on a different replica than the writers, so
      // it relies on the account's default consistency (Session or stronger) plus the UAT run's own
      // seconds-long gap between the last create and the clean-up. A ledger read that lags would
      // under-report; it is NOT retried here because an empty result is indistinguishable from "no work".
      async listByTag(runTag) {
        try {
          const { resources } = await container.items
            .query<SparkLedgerEntry>(
              { query: 'SELECT * FROM c WHERE c.runTag = @t', parameters: [{ name: '@t', value: runTag }] },
              { partitionKey: runTag },
            )
            .fetchAll();
          return resources;
        } catch (e: any) { throw rethrowCosmos(e); }
      },
    };
    return _cosmos;
  } catch (e: any) {
    if (e instanceof SparkLedgerUnavailableError) throw e;
    throw new SparkLedgerUnavailableError(e?.message || String(e));
  }
}

function cosmosStatus(e: unknown): number | undefined {
  const x = e as { code?: unknown; statusCode?: unknown } | null;
  const s = typeof x?.code === 'number' ? x.code : x?.statusCode;
  return typeof s === 'number' ? s : undefined;
}

/** What is true when the container is absent: only the infra deploy creates it. */
export function missingContainerMessage(detail: string): string {
  return `Cosmos container '${SPARK_LEDGER_CONTAINER}' does not exist and could not be created with the console's identity (${detail}). `
    + 'It is created by the infra deploy (platform/fiab/bicep, workflow deploy-fiab-commercial with run_mode=full, or the Gov equivalent); '
    + 'an image roll does not apply bicep and will not create it.';
}

function rethrowCosmos(e: any): Error {
  if (cosmosStatus(e) === 404) return new Error(missingContainerMessage(e?.message || String(e)));
  return e instanceof Error ? e : new Error(String(e));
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

/** An Error carrying the HTTP status, so callers can tell a 404 (already gone) from a failure. */
export function statusError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

/** Undo for a just-created Livy session: the DELETE response must be OK or 404 (already gone), else throw. */
export async function ensureSessionDeleted(r: Response): Promise<void> {
  if (!r.ok && r.status !== 404) throw statusError(`deleteLivySession failed ${r.status}: ${await r.text()}`, r.status);
}
