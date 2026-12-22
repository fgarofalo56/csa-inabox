/**
 * Governance autopilot W5a: the scheduled reconcile sweep (DESIGN s5.2 trigger ii).
 *
 * One call processes ONE bounded page and returns a cursor; the caller (the W5b Container App Job
 * or a manual "Reconcile now") loops until `nextCursor` is null. The cursor is opaque and resumable:
 *
 *   phase "items"    : page through EVERY item in the platform with a cross-partition service
 *                      query (never `listOwnedWorkspaces`, so no caller's visibility limits it),
 *                      mirror each workspace's Purview collection, and fold each live item into
 *                      its binding (`enroll`, idempotent: an already-enrolled item writes nothing).
 *   phase "bindings" : page through every binding of every tenant (one tenant at a time, by
 *                      workspace `tid`) and converge it: re-register a missing source, re-create a
 *                      deleted scan under the SAME name (`scanNameFor`), re-assert the schedule.
 *                      A binding with no member items is retired: stamped, kept for the retention
 *                      window (D8, default 30 days), then its source is deregistered. Never an
 *                      adopted (customer-owned) source, never one an item references again.
 */
import { enroll, upsertBinding, type BindingDocStore, type GovernanceBinding } from '@/lib/governance/enrollment';
import type { ScanDeps } from '@/lib/governance/enrollment/scans/run-scan';
import type { WorkspaceItem } from '@/lib/types/workspace';
import {
  convergeBinding, governanceCloud, toEnrollItem, type ConvergeDeps, type WorkspaceFacts,
} from './governance-triggers';

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_BUDGET_MS = 240_000;
const MAX_ITEMS_PER_PAGE = 500;
const MAX_BINDINGS_PER_PAGE = 50;

export function retentionDaysFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.LOOM_GOVERNANCE_RETENTION_DAYS);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS;
}

/** `o` = items of the page at token `t` already handled (a budget-cut page resumes there). */
interface Cursor { p: 'items' | 'bindings'; t?: string; a?: string; o?: number }

export function encodeCursor(c: Cursor): string { return Buffer.from(JSON.stringify(c), 'utf-8').toString('base64url'); }

/** Malformed cursor = a 400-class error for the caller, never a silent restart from zero. */
export function decodeCursor(raw: string | undefined | null): Cursor {
  if (!raw) return { p: 'items' };
  let v: unknown;
  try { v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf-8')); } catch { throw new CursorError('cursor is not valid'); }
  const c = v as Cursor;
  if (!c || (c.p !== 'items' && c.p !== 'bindings') || (c.t !== undefined && typeof c.t !== 'string') || (c.a !== undefined && typeof c.a !== 'string') || (c.o !== undefined && !(Number.isInteger(c.o) && c.o >= 0))) {
    throw new CursorError('cursor is not valid');
  }
  return { p: c.p, ...(c.t !== undefined ? { t: c.t } : {}), ...(c.a !== undefined ? { a: c.a } : {}), ...(c.o !== undefined ? { o: c.o } : {}) };
}
export class CursorError extends Error { constructor(m: string) { super(m); this.name = 'CursorError'; } }

export interface SweepData {
  listWorkspaces(): Promise<WorkspaceFacts[]>;
  pageItems(token: string | undefined, size: number): Promise<{ items: WorkspaceItem[]; next?: string }>;
}

/** The real, cross-partition service-identity reads. */
export function cosmosSweepData(): SweepData {
  return {
    async listWorkspaces() {
      const { workspacesContainer } = await import('@/lib/azure/cosmos-client');
      const c = await workspacesContainer();
      const { resources } = await c.items.query<WorkspaceFacts>('SELECT c.id, c.name, c.tid, c.domain FROM c').fetchAll();
      return resources;
    },
    async pageItems(token, size) {
      const { itemsContainer } = await import('@/lib/azure/cosmos-client');
      const c = await itemsContainer();
      const it = c.items.query<WorkspaceItem>(
        'SELECT * FROM c WHERE IS_DEFINED(c.itemType) AND NOT IS_DEFINED(c.state._recycled) ORDER BY c.id',
        { maxItemCount: size, continuationToken: token },
      );
      const page = await it.fetchNext();
      return { items: page.resources, next: page.hasMoreResults ? page.continuationToken : undefined };
    },
  };
}

export interface SweepDeps {
  data?: SweepData;
  /** Per-tenant binding store (the real one is one Cosmos container, partitioned by tenant). */
  store?: BindingDocStore;
  scan?: Partial<ScanDeps>;
  pickCollection?: ConvergeDeps['pickCollection'];
  mirrorWorkspace?: typeof import('@/lib/azure/domain-sync').mirrorWorkspaceCollection;
  deleteSource?: (name: string) => Promise<boolean>;
  now?: () => Date;
  retentionDays?: number;
  /** Wall-clock budget for ONE call (ms). Default 240 s, under the route's maxDuration of 300 s. */
  budgetMs?: number;
  /** Monotonic clock in ms; injectable for tests. */
  clockMs?: () => number;
}

export interface SweepOptions { cursor?: string; limit?: number; trigger?: 'sweep' | 'manual' }

export interface BindingSweepRow {
  bindingId: string;
  tenantKey: string;
  action: 'converged' | 'convergence-failed' | 'retired-stamped' | 'retained' | 'deregistered' | 'kept-adopted' | 'already-deregistered' | 'cleared-retirement';
  detail?: string;
}

export interface SweepResult {
  trigger: 'sweep' | 'manual';
  phase: 'items' | 'bindings';
  nextCursor: string | null;
  /** True when the time budget cut this call short: `nextCursor` resumes exactly where it stopped. */
  partial?: boolean;
  items?: { seen: number; enrolled: number; unchanged: number; notApplicable: number; entityOnly: number; unresolved: number; noTenantKey: number; errors: number; collections: { ok: number; failed: number } };
  bindings?: BindingSweepRow[];
}

export async function runGovernanceSweep(opts: SweepOptions = {}, deps: SweepDeps = {}): Promise<SweepResult> {
  const trigger = opts.trigger ?? 'sweep';
  const clock = deps.clockMs ?? Date.now;
  const deadline = clock() + (deps.budgetMs ?? DEFAULT_BUDGET_MS);
  // Always handle at least one unit per call, so a tiny budget still makes progress.
  const outOfTime = (handled: number) => handled > 0 && clock() >= deadline;
  const cursor = decodeCursor(opts.cursor);
  const data = deps.data ?? cosmosSweepData();
  const store = deps.store ?? await (await import('@/lib/governance/enrollment')).defaultBindingStore();
  const workspaces = await data.listWorkspaces();
  const wsById = new Map(workspaces.map((w) => [w.id, w]));

  if (cursor.p === 'items') {
    const size = Math.min(Math.max(opts.limit ?? 200, 1), MAX_ITEMS_PER_PAGE);
    const page = await data.pageItems(cursor.t, size);
    const stat = { seen: 0, enrolled: 0, unchanged: 0, notApplicable: 0, entityOnly: 0, unresolved: 0, noTenantKey: 0, errors: 0, collections: { ok: 0, failed: 0 } };
    const mirrored = new Set<string>();
    const mirror = deps.mirrorWorkspace ?? (await import('@/lib/azure/domain-sync')).mirrorWorkspaceCollection;
    const start = cursor.o ?? 0;
    let handled = 0;
    let cut = false;
    for (const item of page.items.slice(start)) {
      if (outOfTime(handled)) { cut = true; break; }
      handled++;
      stat.seen++;
      const ws = wsById.get(item.workspaceId) ?? null;
      const tid = (ws?.tid || '').trim();
      if (!ws || !tid) { stat.noTenantKey++; continue; }
      try {
        if (!mirrored.has(ws.id)) {
          mirrored.add(ws.id);
          const m = await mirror({ id: ws.id, name: ws.name, domain: ws.domain });
          if (m.ok && !m.skipped) stat.collections.ok++; else if (!m.ok) stat.collections.failed++;
        }
        const r = await enroll(store, toEnrollItem(item, tid, ws, governanceCloud()), 'update');
        if (r.outcome === 'enrolled') stat.enrolled++;
        else if (r.outcome === 'unchanged') stat.unchanged++;
        else if (r.outcome === 'not-applicable') stat.notApplicable++;
        else if (r.outcome === 'entity-only') stat.entityOnly++;
        else if (r.outcome === 'unresolved') stat.unresolved++;
      } catch (e) {
        stat.errors++;
        console.error(JSON.stringify({ evt: 'governance-sweep-item-failed', itemId: item.id, error: e instanceof Error ? e.message : String(e) }));
      }
    }
    if (cut) {
      return { trigger, phase: 'items', partial: true, items: stat, nextCursor: encodeCursor({ p: 'items', ...(cursor.t !== undefined ? { t: cursor.t } : {}), o: start + handled }) };
    }
    return { trigger, phase: 'items', items: stat, nextCursor: encodeCursor(page.next ? { p: 'items', t: page.next } : { p: 'bindings' }) };
  }

  // phase: bindings. Tenants come from the workspaces' tid; one tenant's bindings at a time.
  const tenants = [...new Set(workspaces.map((w) => (w.tid || '').trim()).filter(Boolean))].sort();
  const all: GovernanceBinding[] = [];
  for (const t of tenants) all.push(...(await store.listByTenant(t)));
  all.sort((a, b) => (a.tenantKey + '|' + a.id).localeCompare(b.tenantKey + '|' + b.id));
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), MAX_BINDINGS_PER_PAGE);
  const after = cursor.a ?? '';
  const todo = all.filter((b) => (b.tenantKey + '|' + b.id) > after).slice(0, limit);
  const rows: BindingSweepRow[] = [];
  const done: GovernanceBinding[] = [];
  for (const b of todo) {
    if (outOfTime(done.length)) break;
    rows.push(await sweepBinding(b, store, deps));
    done.push(b);
  }
  const partial = done.length < todo.length;
  const last = done[done.length - 1];
  const more = last && all.some((b) => (b.tenantKey + '|' + b.id) > (last.tenantKey + '|' + last.id));
  return { trigger, phase: 'bindings', ...(partial ? { partial: true } : {}), bindings: rows, nextCursor: more ? encodeCursor({ p: 'bindings', a: last.tenantKey + '|' + last.id }) : null };
}

async function sweepBinding(b: GovernanceBinding, store: BindingDocStore, deps: SweepDeps): Promise<BindingSweepRow> {
  const now = (deps.now ?? (() => new Date()))();
  const base = { bindingId: b.id, tenantKey: b.tenantKey };
  try {
    if (b.loomItemIds.length > 0 && !b.desired.register) return { ...base, action: 'retained', detail: 'lineage-only binding: no member is scanned' };
    if (b.loomItemIds.length > 0) {
      if (b.retiredAt) {
        await upsertBinding(store, b.tenantKey, b.backingResourceId, (cur) => {
          if (!cur) return b;
          const { retiredAt: _r, ...rest } = cur;
          return rest;
        });
      }
      const res = await convergeBinding(b.tenantKey, b, { store, scan: deps.scan, pickCollection: deps.pickCollection });
      return { ...base, action: res.status === 'failed' ? 'convergence-failed' : 'converged', detail: res.error ?? res.exitValue };
    }
    // No member items: retire (D8), then deregister only after the retention window.
    if (!b.retiredAt) {
      await upsertBinding(store, b.tenantKey, b.backingResourceId, (cur) => ({ ...(cur ?? b), retiredAt: cur?.retiredAt ?? now.toISOString() }));
      return { ...base, action: 'retired-stamped' };
    }
    const days = deps.retentionDays ?? retentionDaysFromEnv();
    const ageMs = now.getTime() - Date.parse(b.retiredAt);
    if (!(ageMs >= days * 86_400_000)) return { ...base, action: 'retained', detail: `retired ${b.retiredAt}; deregisters after ${days} days` };
    if (b.purviewSourceAdopted) return { ...base, action: 'kept-adopted', detail: 'customer-owned source is never deregistered by Loom' };
    if (b.observed.sourceExists === false) return { ...base, action: 'already-deregistered' };
    // Re-read: an item may have re-enrolled since this page was listed.
    const fresh = await store.read(b.id, b.tenantKey);
    if (!fresh || fresh.loomItemIds.length > 0 || fresh.desired.register) return { ...base, action: 'retained', detail: 'an item references this source again' };
    const del = deps.deleteSource ?? (await import('@/lib/azure/purview-client')).deleteDataSource;
    await del(fresh.purviewSourceName);
    await upsertBinding(store, b.tenantKey, b.backingResourceId, (cur) => (cur
      ? { ...cur, scans: [], observed: { ...cur.observed, sourceExists: false, scanExists: false, lastReconciled: now.toISOString() } }
      : b));
    return { ...base, action: 'deregistered', detail: `source ${fresh.purviewSourceName} removed after ${days} days with no member items` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(JSON.stringify({ evt: 'governance-sweep-binding-failed', bindingId: b.id, error: msg }));
    return { ...base, action: 'convergence-failed', detail: msg };
  }
}
