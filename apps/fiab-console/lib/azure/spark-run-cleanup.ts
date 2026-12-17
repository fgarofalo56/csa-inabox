/**
 * Cancel the Spark work a tagged test run started (#5691, rebuilt in #5804).
 *
 * Selector = the run's own LEDGER (`spark-run-ledger`): the exact pool/kind/id of
 * every session and batch the run created. No pool is listed on the normal path,
 * so the clean-up no longer depends on how long a pool's history is - the census
 * it replaced failed every Commercial roll with `census truncated`.
 *
 * The one case that still lists is an INTENT with no id (the create response was
 * lost). That listing is bounded to the intent's own pool and kind, matches by the
 * run's name suffix, and the result stays `incomplete` when the listing is cut
 * short before every such intent is accounted for.
 *
 * Never cancels work that is not in this run's ledger or carrying this run's tag.
 * A ledger that cannot be read is an error, never "nothing to cancel".
 */
import { cancelSparkBatchJob, getSparkBatchJob, listRecentSparkBatchJobs } from '@/lib/azure/synapse-dev-client';
import { listLivySessionsResult, killLivySession, getLivySession } from '@/lib/azure/synapse-livy-client';
import { sparkNameBelongsToRun } from '@/lib/azure/spark-run-marker';
import { pagesForRecentWindow } from '@/lib/azure/livy-batch-paging';
import { sparkLedgerStore, type SparkLedgerEntry, type SparkLedgerKind } from '@/lib/azure/spark-run-ledger';

/**
 * How many of a pool's newest batches the intent fallback inspects. Only reached
 * for an intent that never got an id, so it is a backstop and not the clean-up.
 */
const RECENT_BATCH_WINDOW = 200;

const TERMINAL = new Set(['dead', 'killed', 'error', 'success', 'failed', 'cancelled', 'succeeded']);

export interface UatSparkCleanup {
  pools: number;
  sessionsCancelled: number;
  batchesCancelled: number;
  /** Ledgered work already finished: counted, not touched. */
  alreadyTerminal: number;
  /** Ledgered work the service no longer has (404): counted, not an error. */
  alreadyGone: number;
  /** Cancels that threw, and a ledger/listing that could not be read. Non-empty = NOT fully cleaned. */
  errors: string[];
  /** True when an unresolved intent could not be accounted for, so work may remain. */
  incomplete: boolean;
  /** Which pool and which listing was cut short, with scanned/total. Empty unless `incomplete` came from a listing. */
  truncations: string[];
  /** Ledger rows read for this run, by status. */
  ledger: { created: number; notCreated: number; unresolved: number };
}

function statusOf(e: unknown): number | undefined {
  const s = (e as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}
const msg = (e: unknown): string => (e as any)?.message || String(e);

export async function cancelUatRunSparkWork(tag: string): Promise<UatSparkCleanup> {
  const out: UatSparkCleanup = {
    pools: 0, sessionsCancelled: 0, batchesCancelled: 0, alreadyTerminal: 0, alreadyGone: 0,
    errors: [], incomplete: false, truncations: [], ledger: { created: 0, notCreated: 0, unresolved: 0 },
  };

  let entries: SparkLedgerEntry[];
  try {
    entries = (await (await sparkLedgerStore()).listByTag(tag)).filter((e) => e.runTag === tag);
  } catch (e) {
    out.errors.push(`ledger read failed, so nothing was cancelled: ${msg(e)}`);
    return out;
  }

  const pools = new Set<string>();
  const handled = new Set<string>();
  const key = (pool: string, kind: SparkLedgerKind, id: number) => `${pool}/${kind}/${id}`;

  /** Look up, skip terminal, cancel. 404 on either step = already gone. */
  const cancelOne = async (pool: string, kind: SparkLedgerKind, id: number): Promise<void> => {
    const k = key(pool, kind, id);
    if (handled.has(k)) return;
    handled.add(k);
    const label = `${kind} ${pool}/${id}`;
    try {
      const cur = kind === 'session' ? await getLivySession(pool, id) : await getSparkBatchJob(pool, id);
      if (TERMINAL.has(String(cur?.state).toLowerCase())) { out.alreadyTerminal += 1; return; }
    } catch (e) {
      if (statusOf(e) === 404) { out.alreadyGone += 1; return; }
      out.errors.push(`${label} state lookup: ${msg(e)}`);
      return;
    }
    try {
      if (kind === 'session') { await killLivySession(pool, id); out.sessionsCancelled += 1; }
      else { await cancelSparkBatchJob(pool, id); out.batchesCancelled += 1; }
    } catch (e) {
      if (statusOf(e) === 404) { out.alreadyGone += 1; return; }
      out.errors.push(`${label}: ${msg(e)}`);
    }
  };

  const unresolved = new Map<string, { pool: string; kind: SparkLedgerKind; count: number }>();
  for (const e of entries) {
    pools.add(e.pool);
    if (e.status === 'not-created') { out.ledger.notCreated += 1; continue; }
    if (e.status === 'created' && typeof e.sparkId === 'number') {
      out.ledger.created += 1;
      await cancelOne(e.pool, e.kind, e.sparkId);
      continue;
    }
    out.ledger.unresolved += 1;
    const g = `${e.pool}|${e.kind}`;
    const cur = unresolved.get(g);
    if (cur) cur.count += 1; else unresolved.set(g, { pool: e.pool, kind: e.kind, count: 1 });
  }

  // Intents with no id: the only listing, bounded to that pool and kind.
  for (const { pool, kind, count } of unresolved.values()) {
    let found = 0;
    let truncation: string | null = null;
    try {
      if (kind === 'session') {
        const c = await listLivySessionsResult(pool);
        for (const s of c.sessions) {
          if (!sparkNameBelongsToRun(s.name, tag)) continue;
          if (handled.has(key(pool, 'session', s.id))) continue; // already accounted for by its ledger id
          found += 1;
          await cancelOne(pool, 'session', s.id);
        }
        if (c.truncatedBy) truncation = `${pool} sessions listing cut short by ${c.truncatedBy} (scanned ${c.scanned} of ${c.total})`;
      } else {
        const r = await listRecentSparkBatchJobs(pool, RECENT_BATCH_WINDOW, { maxPages: pagesForRecentWindow(RECENT_BATCH_WINDOW) });
        for (const b of r.sessions) {
          if (!sparkNameBelongsToRun(b.name, tag)) continue;
          if (handled.has(key(pool, 'batch', b.id))) continue; // already accounted for by its ledger id
          found += 1;
          await cancelOne(pool, 'batch', b.id);
        }
        if (r.truncatedBy) truncation = `${pool} batches listing cut short by ${r.truncatedBy} (scanned ${r.scanned} of ${r.total})`;
      }
    } catch (e) {
      out.errors.push(`${kind}s listing ${pool}: ${msg(e)}`);
      continue;
    }
    if (truncation && found < count) {
      out.incomplete = true;
      out.truncations.push(`${truncation}; ${count} ${kind} creation(s) had no id and ${found} matched`);
    }
  }

  out.pools = pools.size;
  return out;
}
