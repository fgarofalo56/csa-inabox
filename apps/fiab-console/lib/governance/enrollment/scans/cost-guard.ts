/**
 * Cost guard (DESIGN s5.5.8, D1): a global concurrent-scan cap (default 2) and a per-tenant
 * daily full-scan cap. Both come from env. Exceeding a cap QUEUES (skipped with a reason), it never errors.
 */
import type { BindingDocStore } from '../binding-store';

export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_DAILY_FULL_CAP = 20;

function posInt(raw: string | undefined, dflt: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : dflt;
}
export const concurrencyFromEnv = (env = process.env) => posInt(env.LOOM_GOV_SCAN_CONCURRENCY, DEFAULT_CONCURRENCY);
export const dailyFullCapFromEnv = (env = process.env) => posInt(env.LOOM_GOV_SCAN_DAILY_FULL_CAP, DEFAULT_DAILY_FULL_CAP);

/** FIFO counting semaphore; `run` always releases, including on throw. */
export class Semaphore {
  private free: number;
  private waiters: Array<() => void> = [];
  active = 0;
  peak = 0;
  constructor(readonly limit: number) { this.free = limit; }
  private async acquire() {
    if (this.free > 0) this.free--;
    else await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    this.peak = Math.max(this.peak, this.active);
  }
  private release() {
    this.active--;
    const next = this.waiters.shift();
    if (next) next(); else this.free++;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }
}

let shared: Semaphore | undefined;
/** Process-wide semaphore so concurrent bindings share one cap. */
export function sharedScanSemaphore(): Semaphore {
  return (shared ??= new Semaphore(concurrencyFromEnv()));
}
export function __resetSharedScanSemaphore() { shared = undefined; }

/** How many scan runs this tenant started on the given UTC day. */
export interface DailyScanLedger { startedToday(tenantKey: string, now: Date): Promise<number> }

/**
 * Derived from the stored bindings (`scans[].lastRun.startedAt`), so it survives restarts and is
 * shared across instances. It counts ANY run started today (the binding does not record the
 * level), which only ever over-counts: the cap errs toward spending less.
 */
export function bindingLedger(store: BindingDocStore): DailyScanLedger {
  return {
    async startedToday(tenantKey, now) {
      const day = now.toISOString().slice(0, 10);
      const all = await store.listByTenant(tenantKey);
      return all.reduce((n, b) => n + b.scans.filter((s) => s.lastRun?.startedAt?.slice(0, 10) === day).length, 0);
    },
  };
}
