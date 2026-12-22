/**
 * W5a sweep. Fakes: the etag-semantics binding store, the recording Purview plane, an in-memory
 * SweepData. Each assertion names the value that would break it. The live sweep against a real
 * Cosmos + Purview is owed as a receipt (see the PR).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeBindingStore } from '@/lib/governance/enrollment/__tests__/fake-store';
import { FakePlane, fastDeps } from '@/lib/governance/enrollment/scans/__tests__/fixtures';
import { enroll, scanNameFor, sessionTenantKey } from '@/lib/governance/enrollment';
import { CursorError, decodeCursor, encodeCursor, retentionDaysFromEnv, runGovernanceSweep, type SweepData } from '../governance-reconcile';
import type { WorkspaceItem } from '@/lib/types/workspace';

const T1 = 'tid-one';
const T2 = 'tid-two';
const CL1 = 'https://kc1.eastus.kusto.windows.net';
const CL2 = 'https://kc2.eastus.kusto.windows.net';
const DAY = 86_400_000;

const item = (id: string, ws: string, cluster: string): WorkspaceItem => ({
  id, workspaceId: ws, itemType: 'kql-database', displayName: id,
  state: { provisioning: { resourceId: `${cluster}/db` } }, createdBy: 'u', createdAt: 't', updatedAt: 't',
}) as unknown as WorkspaceItem;

function data(workspaces: Array<{ id: string; name: string; tid?: string }>, items: WorkspaceItem[], pageSize = 100): SweepData {
  return {
    listWorkspaces: async () => workspaces,
    pageItems: async (token, size) => {
      const start = token ? Number(token) : 0;
      const n = Math.min(size, pageSize);
      const slice = items.slice(start, start + n);
      return { items: slice, next: start + n < items.length ? String(start + n) : undefined };
    },
  };
}

const WS = [
  { id: 'wsA', name: 'A', tid: T1 },   // owned by someone else entirely: the sweep has no caller
  { id: 'wsB', name: 'B', tid: T2 },
  { id: 'wsC', name: 'C' },            // legacy workspace without a tid
];

function mk(over: Partial<Parameters<typeof runGovernanceSweep>[1]> = {}) {
  const store = new FakeBindingStore();
  const plane = new FakePlane();
  const deleted: string[] = [];
  const deps = {
    store, scan: { plane, ...fastDeps }, pickCollection: async () => 'root',
    mirrorWorkspace: async () => ({ ok: true, collection: 'c' }),
    deleteSource: async (n: string) => { deleted.push(n); return true; },
    ...over,
  };
  return { store, plane, deleted, deps };
}

/** Run the whole sweep to completion, returning every page. */
async function runAll(d: SweepData, deps: ReturnType<typeof mk>['deps']) {
  const pages = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const r = await runGovernanceSweep({ cursor }, { ...deps, data: d });
    pages.push(r);
    if (!r.nextCursor) return pages;
    cursor = r.nextCursor;
  }
  throw new Error('sweep did not terminate');
}

beforeEach(() => { process.env.LOOM_PURVIEW_AUTOSCAN = 'true'; vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); delete process.env.LOOM_PURVIEW_AUTOSCAN; });

describe('sweep enumerates every workspace, regardless of owner or caller', () => {
  it('enrolls items from two tenants and converges both, with no caller identity involved', async () => {
    const m = mk();
    const d = data(WS, [item('i1', 'wsA', CL1), item('i2', 'wsB', CL2)]);
    const pages = await runAll(d, m.deps);
    expect((await m.store.listByTenant(T1)).length, 'tenant one workspace not enumerated').toBe(1);
    expect((await m.store.listByTenant(T2)).length, 'tenant two workspace not enumerated').toBe(1);
    expect(m.plane.sources.size, 'both bindings must be registered in Purview').toBe(2);
    expect(pages[0].phase).toBe('items');
    expect(pages[pages.length - 1].nextCursor).toBeNull();
  });

  it('an item in a workspace with no tid is counted, never enrolled under an empty or guessed tenant', async () => {
    const m = mk();
    const pages = await runAll(data(WS, [item('i3', 'wsC', CL1), item('i4', 'ghost', CL1)]), m.deps);
    expect(pages[0].items!.noTenantKey, 'both items lack a tenant key').toBe(2);
    expect(m.store.docs.size, 'a doc was written for an item with no tenant key').toBe(0);
  });

  it('pages: items split across calls with a resumable cursor, nothing skipped or repeated', async () => {
    const m = mk();
    const items = ['a', 'b', 'c', 'd', 'e'].map((x, i) => item(x, 'wsA', `https://kc${i}.eastus.kusto.windows.net`));
    const pages = await runAll(data(WS, items, 2), m.deps);
    const itemPages = pages.filter((p) => p.phase === 'items');
    expect(itemPages.map((p) => p.items!.seen), 'page sizes 2,2,1').toEqual([2, 2, 1]);
    expect((await m.store.listByTenant(T1)).length, 'an item skipped across a page boundary').toBe(5);
  });
});

describe('self-heal: a scan deleted out of band comes back with the SAME name', () => {
  it('recreates the deleted scan, name unchanged', async () => {
    const m = mk();
    const d = data(WS, [item('i1', 'wsA', CL1)]);
    await runAll(d, m.deps);
    const [b] = await m.store.listByTenant(T1);
    const expected = scanNameFor(b, 'wsA');
    const key = `${b.purviewSourceName}/${expected}`;
    expect([...m.plane.scans.keys()], 'precondition: scan exists under the deterministic name').toEqual([key]);
    m.plane.scans.delete(key); // out-of-band delete in the Purview portal
    expect(m.plane.scans.size).toBe(0);
    await runAll(d, m.deps);
    expect([...m.plane.scans.keys()], 'a different name, or no scan, means self-heal failed').toEqual([key]);
  });

  it('re-registers a source deleted out of band', async () => {
    const m = mk();
    const d = data(WS, [item('i1', 'wsA', CL1)]);
    await runAll(d, m.deps);
    m.plane.sources.clear();
    await runAll(d, m.deps);
    expect(m.plane.sources.size).toBe(1);
  });

  it('is idempotent: a second sweep over an in-sync estate writes no new binding versions for enrollment', async () => {
    const m = mk();
    const d = data(WS, [item('i1', 'wsA', CL1)]);
    await runAll(d, m.deps);
    const pages = await runAll(d, m.deps);
    expect(pages[0].items).toMatchObject({ enrolled: 0, unchanged: 1 });
  });
});

describe('retirement (D8): keep the source for the retention window, then deregister only if unreferenced', () => {
  async function retired(extra: { adopted?: boolean } = {}) {
    const m = mk();
    const T = sessionTenantKey(T1);
    const it1 = { id: 'i1', type: 'kql-database', name: 'i1', workspaceId: 'wsA', tenantKey: T, cloud: 'commercial' as const, values: { 'provisioning.resourceId': `${CL1}/db` } };
    await enroll(m.store, it1, 'create');
    await enroll(m.store, it1, 'delete');
    if (extra.adopted) {
      const [b] = await m.store.listByTenant(T1);
      await m.store.replace({ ...b, purviewSourceAdopted: true }, b.etag!);
    }
    return m;
  }
  const empty = data(WS, []);
  const at = (ms: number) => () => new Date(ms);
  const T0 = Date.parse('2026-12-01T00:00:00Z');

  it('first sweep only STAMPS retiredAt: an immediate deregistration would call deleteSource here', async () => {
    const m = await retired();
    const pages = await runAll(empty, { ...m.deps, now: at(T0) });
    expect(pages.flatMap((p) => p.bindings ?? []).map((r) => r.action)).toEqual(['retired-stamped']);
    expect(m.deleted, 'source deregistered immediately').toEqual([]);
    expect((await m.store.listByTenant(T1))[0].retiredAt).toBe(new Date(T0).toISOString());
  });

  it('29 days later it is retained; 30 days later it is deregistered', async () => {
    const m = await retired();
    await runAll(empty, { ...m.deps, now: at(T0) });
    const p29 = await runAll(empty, { ...m.deps, now: at(T0 + 29 * DAY) });
    expect(p29.flatMap((p) => p.bindings ?? [])[0].action).toBe('retained');
    expect(m.deleted, 'deleted one day early').toEqual([]);
    const p30 = await runAll(empty, { ...m.deps, now: at(T0 + 30 * DAY) });
    expect(p30.flatMap((p) => p.bindings ?? [])[0].action).toBe('deregistered');
    const [b] = await m.store.listByTenant(T1);
    expect(m.deleted).toEqual([b.purviewSourceName]);
    expect(b.observed.sourceExists).toBe(false);
    // and it does not delete again on the next sweep
    await runAll(empty, { ...m.deps, now: at(T0 + 31 * DAY) });
    expect(m.deleted.length, 'deleted twice').toBe(1);
  });

  it('never deregisters a customer-adopted source', async () => {
    const m = await retired({ adopted: true });
    await runAll(empty, { ...m.deps, now: at(T0) });
    const p = await runAll(empty, { ...m.deps, now: at(T0 + 90 * DAY) });
    expect(p.flatMap((x) => x.bindings ?? [])[0].action).toBe('kept-adopted');
    expect(m.deleted).toEqual([]);
  });

  it('an item that enrolls AFTER the page was listed but BEFORE the delete stops the deregistration', async () => {
    const m = await retired();
    await runAll(empty, { ...m.deps, now: at(T0) });
    // The page lists the binding as retired + past the window; by the time the sweep re-reads it,
    // a concurrent create has put an item back on the source.
    const realRead = m.store.read.bind(m.store);
    m.store.read = async (id, t) => {
      const cur = await realRead(id, t);
      return cur ? { ...cur, loomItemIds: ['late-item'], desired: { ...cur.desired, register: true } } : cur;
    };
    const p = await runAll(empty, { ...m.deps, now: at(T0 + 40 * DAY) });
    expect(p.flatMap((x) => x.bindings ?? [])[0].action).toBe('retained');
    expect(m.deleted, 'deregistered a source a concurrent item had just re-enrolled onto').toEqual([]);
  });

  it('an item that re-enrolls clears the retirement and the source is NOT deleted', async () => {
    const m = await retired();
    await runAll(empty, { ...m.deps, now: at(T0) });
    await runAll(data(WS, [item('i1', 'wsA', CL1)]), { ...m.deps, now: at(T0 + 10 * DAY) });
    const [b] = await m.store.listByTenant(T1);
    expect(b.retiredAt, 'retiredAt must be cleared when an item references the source again').toBeUndefined();
    await runAll(data(WS, [item('i1', 'wsA', CL1)]), { ...m.deps, now: at(T0 + 60 * DAY) });
    expect(m.deleted, 'a referenced source was deregistered').toEqual([]);
  });

  it('retention days come from LOOM_GOVERNANCE_RETENTION_DAYS, and a bad value falls back to 30', () => {
    expect(retentionDaysFromEnv({ LOOM_GOVERNANCE_RETENTION_DAYS: '7' })).toBe(7);
    for (const v of ['', '0', '-3', 'abc', '1.5']) expect(retentionDaysFromEnv({ LOOM_GOVERNANCE_RETENTION_DAYS: v }), v).toBe(30);
  });
});

describe('cursor', () => {
  it('round-trips, and a malformed cursor is an error (never a silent restart from zero)', () => {
    expect(decodeCursor(encodeCursor({ p: 'bindings', a: 'x|y' }))).toEqual({ p: 'bindings', a: 'x|y' });
    expect(decodeCursor(undefined)).toEqual({ p: 'items' });
    for (const bad of ['!!!', Buffer.from('{"p":"nope"}').toString('base64url'), Buffer.from('{"p":"items","t":5}').toString('base64url')]) {
      expect(() => decodeCursor(bad), bad).toThrow(CursorError);
    }
  });
});

describe('time budget: one call never runs past its budget, and never lies about being complete', () => {
  // A clock that advances 100 ms per reading; budget 250 ms => the 4th unit is refused.
  const ticking = () => { let t = 0; return () => { const v = t; t += 100; return v; }; };
  const five = () => ['a', 'b', 'c', 'd', 'e'].map((x, i) => item(x, 'wsA', `https://kc${i}.eastus.kusto.windows.net`));

  it('items phase: cut mid-page returns partial:true and a cursor that resumes at the next item', async () => {
    const m = mk();
    const d = data(WS, five());
    const r1 = await runGovernanceSweep({}, { ...m.deps, data: d, budgetMs: 250, clockMs: ticking() });
    expect(r1.partial, 'a budget-cut call reported as complete').toBe(true);
    expect(r1.items!.seen, 'budget 250 at 100 ms/unit handles exactly 3 items').toBe(3);
    expect(r1.nextCursor, 'a cut call must hand back a cursor, not null').not.toBeNull();
    expect(decodeCursor(r1.nextCursor)).toMatchObject({ p: 'items', o: 3 });
    expect((await m.store.listByTenant(T1)).length).toBe(3);
    const r2 = await runGovernanceSweep({ cursor: r1.nextCursor! }, { ...m.deps, data: d });
    expect(r2.items!.seen, 'resume must handle the remaining 2, not redo or skip').toBe(2);
    expect(r2.partial).toBeUndefined();
    expect((await m.store.listByTenant(T1)).length).toBe(5);
  });

  it('a budget that is already spent still handles one unit (progress is guaranteed)', async () => {
    const m = mk();
    const r = await runGovernanceSweep({}, { ...m.deps, data: data(WS, five()), budgetMs: 0, clockMs: ticking() });
    expect(r.items!.seen).toBe(1);
    expect(r.partial).toBe(true);
  });

  it('bindings phase: cut after the budget, cursor resumes after the last binding handled', async () => {
    const m = mk();
    const d = data(WS, five());
    await runGovernanceSweep({ limit: 500 }, { ...m.deps, data: d });
    const seen: string[] = [];
    let cursor: string | undefined = encodeCursor({ p: 'bindings' });
    let partials = 0;
    for (let i = 0; i < 10 && cursor; i++) {
      const r: Awaited<ReturnType<typeof runGovernanceSweep>> = await runGovernanceSweep({ cursor }, { ...m.deps, data: d, budgetMs: 150, clockMs: ticking() });
      if (r.partial) partials++;
      seen.push(...r.bindings!.map((b) => b.bindingId));
      cursor = r.nextCursor ?? undefined;
    }
    expect(partials, 'budget 150 at 100 ms/unit cannot fit 5 bindings in one call').toBeGreaterThan(0);
    expect(new Set(seen).size, 'every binding handled exactly once across resumed calls').toBe(5);
    expect(seen.length).toBe(5);
  });

  it('a negative or fractional cursor offset is rejected', () => {
    for (const o of [-1, 1.5, '2']) {
      expect(() => decodeCursor(Buffer.from(JSON.stringify({ p: 'items', o })).toString('base64url'))).toThrow(CursorError);
    }
  });
});
