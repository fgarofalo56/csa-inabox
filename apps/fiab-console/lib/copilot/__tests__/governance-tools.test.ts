/**
 * governance-tools (W7a): read tools over governance bindings. Mocks sit at the
 * auth + audit boundary only; the binding store is the real-semantics FakeBindingStore,
 * the paginator and the rate limiter are the real ones. Each test names the input
 * that breaks it.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const h = vi.hoisted(() => ({
  checkCapability: vi.fn(),
  ambientAccessOptsFor: vi.fn(),
  listAccessibleWorkspaces: vi.fn(),
  resolveWorkspaceAccessByOid: vi.fn(),
  emitAuditEvent: vi.fn(),
}));

vi.mock('@/lib/auth/feature-gate', () => ({ checkCapability: (...a: any[]) => h.checkCapability(...a) }));
vi.mock('@/lib/auth/workspace-access', () => ({
  ambientAccessOptsFor: (...a: any[]) => h.ambientAccessOptsFor(...a),
  listAccessibleWorkspaces: (...a: any[]) => h.listAccessibleWorkspaces(...a),
  resolveWorkspaceAccessByOid: (...a: any[]) => h.resolveWorkspaceAccessByOid(...a),
}));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: (...a: any[]) => h.emitAuditEvent(...a) }));

import {
  governanceCoverageTool,
  governanceScanResultsTool,
  governanceStatusTool,
  registerGovernanceReadTools,
  RATE_BURST,
} from '../governance-tools';
import { FakeBindingStore } from '@/lib/governance/enrollment/__tests__/fake-store';
import { __resetRateLimiter } from '@/lib/azure/rate-limiter';
import type { GovernanceBinding } from '@/lib/governance/enrollment/types';

const ME = 'oid-me';
const TID = 'tid-1';
const OTHER_TID = 'tid-2';
const ctx = { userOid: ME, session: { claims: { oid: ME, upn: 'me@example.test' } } };

function binding(over: Partial<GovernanceBinding> & { id: string }): GovernanceBinding {
  return {
    tenantKey: TID,
    cloud: 'commercial',
    loomItemIds: ['i-' + over.id],
    itemTreatments: {},
    workspaceIds: ['ws-mine'],
    backingResourceId: `/subscriptions/s/res/${over.id}`,
    backingKind: 'adls',
    scanScopes: [{ workspaceId: 'ws-mine', scope: 'c1', itemIds: ['i-' + over.id] }],
    purviewSourceName: 'src-' + over.id,
    purviewCollection: 'col',
    purviewSourceAdopted: false,
    scans: [],
    nameMap: {},
    desired: { register: true, scan: true, schedule: false, classify: true, label: false, lineage: false },
    observed: { sourceExists: true, scanExists: null, permissionsOk: null, computePaused: null },
    drift: 'none',
    version: 1,
    ...over,
  };
}

// vitest.setup.ts defaults the limiter OFF for the whole suite; these tests exercise it, so turn it ON.
const PRIOR_LIMIT_ENV = process.env.LOOM_RATE_LIMIT;
process.env.LOOM_RATE_LIMIT = 'on';
afterAll(() => {
  if (PRIOR_LIMIT_ENV === undefined) delete process.env.LOOM_RATE_LIMIT;
  else process.env.LOOM_RATE_LIMIT = PRIOR_LIMIT_ENV;
});

let store: FakeBindingStore;
const seed = async (...bs: GovernanceBinding[]) => { for (const b of bs) await store.create(b); };

beforeEach(() => {
  vi.clearAllMocks();
  h.emitAuditEvent.mockReset();
  __resetRateLimiter();
  store = new FakeBindingStore();
  h.checkCapability.mockResolvedValue({ allow: false });
  h.ambientAccessOptsFor.mockResolvedValue({ callerTid: TID, tenantAdmin: false });
  h.listAccessibleWorkspaces.mockResolvedValue([{ id: 'ws-mine' }]);
  h.resolveWorkspaceAccessByOid.mockResolvedValue(null);
});

const asAdmin = () => h.checkCapability.mockResolvedValue({ allow: true });

describe('tenant scope authorization', () => {
  it('a non-admin asking scope:"tenant" is REFUSED with no rows, on every tool, and the refusal is audited', async () => {
    await seed(binding({ id: 'a' }));
    for (const tool of [governanceStatusTool, governanceCoverageTool, governanceScanResultsTool]) {
      const r: any = await tool(ctx, { scope: 'tenant' }, { store });
      // Break value: a handler that downgrades to mine (or ignores scope) returns ok:true.
      expect(r).toMatchObject({ ok: false, code: 'admin_only' });
      expect(r.bindings ?? r.scans).toBeUndefined();
    }
    expect(h.emitAuditEvent).toHaveBeenCalledTimes(3);
    expect(h.emitAuditEvent.mock.calls[0][0]).toMatchObject({ actorOid: ME, outcome: 'denied', action: 'copilot.governance_status.tenant' });
    expect(h.emitAuditEvent.mock.calls[1][0].action).toBe('copilot.governance_coverage.tenant');
    expect(h.emitAuditEvent.mock.calls[2][0].action).toBe('copilot.governance_scan_results.tenant');
  });

  it('an admin is allowed, sees bindings in workspaces they cannot otherwise access, and exactly one audit row is written', async () => {
    asAdmin();
    await seed(
      binding({ id: 'a' }),
      binding({ id: 'b', workspaceIds: ['ws-other'], scanScopes: [{ workspaceId: 'ws-other', scope: '', itemIds: ['i-b'] }] }),
    );
    const r: any = await governanceCoverageTool(ctx, { scope: 'tenant' }, { store });
    expect(r).toMatchObject({ ok: true, scope: 'tenant', total: 2 });
    expect(h.checkCapability).toHaveBeenCalledWith(ctx.session, 'admin.workspaces', 'Admin');
    expect(h.emitAuditEvent).toHaveBeenCalledTimes(1);
    const [evt, opts] = h.emitAuditEvent.mock.calls[0];
    expect(evt).toMatchObject({ actorOid: ME, outcome: 'success', tenantId: TID, detail: { scope: 'tenant', total: 2, returned: 2 } });
    expect(opts).toEqual({ webhook: false });
  });

  it('the default scope is not audited and does not widen for an admin who did not ask for tenant', async () => {
    asAdmin();
    await seed(
      binding({ id: 'a' }),
      binding({ id: 'b', workspaceIds: ['ws-other'], scanScopes: [{ workspaceId: 'ws-other', scope: '', itemIds: ['i-b'] }] }),
    );
    const r: any = await governanceCoverageTool(ctx, {}, { store });
    expect(r.scope).toBe('mine');
    expect(r.bindings.map((b: any) => b.bindingId)).toEqual(['a']);
    expect(r.total).toBe(1);
    expect(h.emitAuditEvent).not.toHaveBeenCalled();
  });

  it('a session with no tid fails closed for both scopes: nothing read, tenant attempt audited', async () => {
    asAdmin();
    h.ambientAccessOptsFor.mockResolvedValue({ callerTid: undefined, tenantAdmin: true });
    await seed(binding({ id: 'a' }));
    const spy = vi.spyOn(store, 'listByTenant');
    const t: any = await governanceStatusTool(ctx, { scope: 'tenant' }, { store });
    const m: any = await governanceStatusTool(ctx, {}, { store });
    expect(t.code).toBe('tenant_unconfirmed');
    expect(m.code).toBe('tenant_unconfirmed');
    expect(spy).not.toHaveBeenCalled();
    expect(h.emitAuditEvent).toHaveBeenCalledTimes(1);
  });
});

describe('scope is derived from the session, never from arguments', () => {
  it('a model-supplied tenantKey/tid argument is ignored: another tenant\'s bindings never appear', async () => {
    await seed(binding({ id: 'mine' }), binding({ id: 'theirs', tenantKey: OTHER_TID }));
    const r: any = await governanceCoverageTool(ctx, { tenantKey: OTHER_TID, tid: OTHER_TID } as any, { store });
    // Break value: reading tenantKey from args would return the OTHER_TID binding.
    expect(r.total).toBe(1);
    expect(r.bindings[0].backingResourceId).toBe('/subscriptions/s/res/mine');
  });

  it('a workspaceId the caller cannot access answers like a nonexistent one (no oracle)', async () => {
    await seed(binding({ id: 'a', workspaceIds: ['ws-secret'], scanScopes: [{ workspaceId: 'ws-secret', scope: '', itemIds: ['x'] }] }));
    const secret: any = await governanceCoverageTool(ctx, { workspaceId: 'ws-secret' }, { store });
    const ghost: any = await governanceCoverageTool(ctx, { workspaceId: 'ws-does-not-exist' }, { store });
    expect(secret.total).toBe(0);
    expect(secret.bindings).toEqual([]);
    expect({ ...secret, scopeNote: 0 }).toEqual({ ...ghost, scopeNote: 0 });
    expect(secret.scopeNote).toBe(ghost.scopeNote);
  });

  it('a binding shared with a workspace the caller cannot see shows only the caller\'s workspace and withholds asset counts', async () => {
    const b = binding({
      id: 'shared',
      workspaceIds: ['ws-mine', 'ws-secret'],
      scanScopes: [
        { workspaceId: 'ws-mine', scope: 'c1', itemIds: ['i1'] },
        { workspaceId: 'ws-secret', scope: 'c2', itemIds: ['i2', 'i3'] },
      ],
      scans: [{ scanName: 's1', scopes: ['c1', 'c2'], state: 'scanned', lastRun: { id: 'r1', status: 'Succeeded', discoveredAssets: 40, classifiedAssets: 7 } }],
    });
    await seed(b);
    const cov: any = await governanceCoverageTool(ctx, {}, { store });
    // Break value: unprojected rows would list ws-secret and itemCount 3.
    expect(cov.bindings[0]).toMatchObject({ workspaceIds: ['ws-mine'], itemCount: 1, sharedBeyondScope: true });
    const scans: any = await governanceScanResultsTool(ctx, {}, { store });
    expect(scans.scans[0].countsWithheld).toBe(true);
    expect(scans.scans[0].lastRun.discoveredAssets).toBeUndefined();
    expect(scans.scans[0].lastRun.status).toBe('Succeeded');
    expect(JSON.stringify([cov, scans])).not.toContain('ws-secret');
    // An admin on tenant scope DOES get the counts.
    asAdmin();
    const adm: any = await governanceScanResultsTool(ctx, { scope: 'tenant' }, { store });
    expect(adm.scans[0]).toMatchObject({ countsWithheld: false });
    expect(adm.scans[0].lastRun.discoveredAssets).toBe(40);
  });

  it('a shared source whose OUT-OF-SCOPE workspace drives drift:"scope" withholds registered/drift/error from a non-admin, on every tool, and the drift filter cannot probe it', async () => {
    await seed(binding({
      id: 'sh',
      workspaceIds: ['ws-mine', 'ws-secret'],
      scanScopes: [
        { workspaceId: 'ws-mine', scope: 'c1', itemIds: ['i1'] },
        { workspaceId: 'ws-secret', scope: 'c2', itemIds: ['i2'] },
      ],
      drift: 'scope',
      observed: { sourceExists: false, scanExists: null, permissionsOk: null, computePaused: null },
      error: { class: 'permission', detail: 'd', remediation: 'grant role on ws-secret scope', since: 't' },
    }));
    const cov: any = await governanceCoverageTool(ctx, {}, { store });
    // Break value: returning b.drift / b.observed.sourceExists / b.error for a shared row.
    expect(cov.bindings[0]).toMatchObject({ drift: null, registered: null, fieldsWithheld: ['registered', 'drift', 'error'] });
    expect(cov.bindings[0].error).toBeUndefined();
    expect(JSON.stringify(cov)).not.toContain('grant role');
    // Probing with drift:"scope" must not find the row (that would reveal the hidden value).
    const probe: any = await governanceCoverageTool(ctx, { drift: 'scope' }, { store });
    expect(probe.total).toBe(0);
    const st: any = await governanceStatusTool(ctx, {}, { store });
    expect(st.byDrift).toEqual({ withheld: 1 });
    expect(st.bindings).toMatchObject({ withheld: 1, registered: 0, notObserved: 0 });
    // A tenant admin sees the real values.
    asAdmin();
    const adm: any = await governanceCoverageTool(ctx, { scope: 'tenant' }, { store });
    expect(adm.bindings[0]).toMatchObject({ drift: 'scope', registered: false });
    expect(adm.bindings[0].fieldsWithheld).toBeUndefined();
  });

  it('a denied tenant call is audited with the session tid as tenantId', async () => {
    const withTid = { userOid: ME, session: { claims: { oid: ME, upn: 'me@example.test', tid: TID } } };
    await governanceStatusTool(withTid, { scope: 'tenant' }, { store });
    expect(h.emitAuditEvent.mock.calls[0][0]).toMatchObject({ outcome: 'denied', tenantId: TID });
  });

  it('error.detail is withheld from workspace-scoped callers, remediation kept', async () => {
    await seed(binding({ id: 'e', drift: 'rbac', error: { class: 'permission', detail: 'secret-detail-xyz', remediation: 'grant role', since: 't' } }));
    const r: any = await governanceCoverageTool(ctx, {}, { store });
    expect(r.bindings[0].error).toEqual({ class: 'permission', remediation: 'grant role' });
  });
});

describe('rate limit', () => {
  it('the 10th call passes and the 11th is refused with rate_limited; a different caller is unaffected', async () => {
    await seed(binding({ id: 'a' }));
    for (let i = 1; i <= RATE_BURST; i++) {
      const r: any = await governanceStatusTool(ctx, {}, { store });
      expect(r.ok, `call ${i} must pass`).toBe(true);
    }
    const eleventh: any = await governanceStatusTool(ctx, {}, { store });
    // Break value: no limiter (or a limit above 10) makes this ok:true.
    expect(eleventh).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(eleventh.retryAfter).toBeGreaterThan(0);
    // The budget is shared across the three tools.
    const cov: any = await governanceCoverageTool(ctx, {}, { store });
    expect(cov.code).toBe('rate_limited');
    const other = { userOid: 'oid-other', session: { claims: { oid: 'oid-other' } } };
    h.ambientAccessOptsFor.mockResolvedValue({ callerTid: TID, tenantAdmin: false });
    expect(((await governanceStatusTool(other, {}, { store })) as any).ok).toBe(true);
  });
});

describe('paging', () => {
  it('600 bindings: total=600, returned<=pageSize, truncated:true, and cursors walk every row exactly once', async () => {
    for (let i = 0; i < 600; i++) {
      const id = 'b' + String(i).padStart(4, '0');
      await store.create(binding({ id }));
    }
    const first: any = await governanceCoverageTool(ctx, { pageSize: 100 }, { store });
    expect(first).toMatchObject({ ok: true, total: 600, truncated: true });
    expect(first.returned).toBeLessThanOrEqual(100);
    expect(first.nextCursor).toEqual(expect.any(String));
    const seen = new Set<string>(first.bindings.map((b: any) => b.bindingId));
    let cursor: string | null = first.nextCursor;
    let guard = 0;
    while (cursor && guard++ < 100) {
      // Rate limit is a separate concern here; reset so the walk is not capped at 10 calls.
      __resetRateLimiter();
      const page: any = await governanceCoverageTool(ctx, { pageSize: 100, cursor }, { store });
      expect(page.total).toBe(600);
      for (const b of page.bindings) {
        expect(seen.has(b.bindingId), `duplicate ${b.bindingId}`).toBe(false);
        seen.add(b.bindingId);
      }
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(600);
  });

  it('a garbage cursor is an honest error, not an empty page', async () => {
    const r: any = await governanceCoverageTool(ctx, { cursor: 'not-a-cursor' }, { store });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invalid cursor/);
  });
});

describe('content', () => {
  it('status counts: 2 bindings (1 drifted, 1 scanned) give byDrift and byScanState that sum to the rows', async () => {
    await seed(
      binding({ id: 'a', drift: 'missing-scan' }),
      binding({ id: 'b', scans: [{ scanName: 's', scopes: ['c1'], state: 'scanned' }], observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null } }),
    );
    const r: any = await governanceStatusTool(ctx, {}, { store });
    expect(r.bindings).toEqual({ total: 2, registered: 1, notObserved: 1, withheld: 0, withScan: 1, withError: 0 });
    expect(r.byDrift).toEqual({ 'missing-scan': 1, none: 1 });
    expect(r.byScanState).toEqual({ scanned: 1 });
    expect(r.itemsEnrolled).toBe(2);
  });

  it('coverage: scanned is false with no scans and null registered is NOT reported as false', async () => {
    await seed(binding({ id: 'a', observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null } }));
    const r: any = await governanceCoverageTool(ctx, {}, { store });
    expect(r.bindings[0]).toMatchObject({ registered: null, scanned: false, scanCount: 0 });
  });

  it('filters validate their enum: a bad drift or scanState is refused, not treated as no filter', async () => {
    expect(((await governanceCoverageTool(ctx, { drift: 'bogus' }, { store })) as any).ok).toBe(false);
    expect(((await governanceScanResultsTool(ctx, { scanState: 'bogus' }, { store })) as any).ok).toBe(false);
    await seed(binding({ id: 'a', scans: [{ scanName: 's1', scopes: [], state: 'failed' }, { scanName: 's2', scopes: [], state: 'scanned' }] }));
    const r: any = await governanceScanResultsTool(ctx, { scanState: 'failed' }, { store });
    expect(r.scans.map((s: any) => s.scanName)).toEqual(['s1']);
  });

  it('a store failure is an honest error that says it is not "nothing enrolled"', async () => {
    const bad = { ...store, listByTenant: async () => { throw new Error('cosmos 503'); } } as any;
    const r: any = await governanceStatusTool(ctx, {}, { store: bad });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/cosmos 503/);
    expect(r.error).toMatch(/NOT "nothing enrolled"/);
  });
});

describe('registration and read-only contract', () => {
  it('registers exactly the three tools, none of which takes a tenant or confirm argument', () => {
    const reg: any[] = [];
    registerGovernanceReadTools({ register: (t: any) => reg.push(t) } as any);
    expect(reg.map((t) => t.name).sort()).toEqual(['governance_coverage', 'governance_scan_results', 'governance_status']);
    for (const t of reg) {
      const props = Object.keys(t.parameters.properties);
      expect(props).toContain('scope');
      expect(props).not.toContain('tenantKey');
      expect(props).not.toContain('tid');
      expect(props).not.toContain('confirm');
      expect(t.parameters.additionalProperties).toBe(false);
    }
  });

  it('never writes: a store whose write methods throw still serves every tool', async () => {
    await seed(binding({ id: 'a' }));
    const ro = {
      listByTenant: store.listByTenant.bind(store),
      read: store.read.bind(store),
      create: async () => { throw new Error('WRITE'); },
      replace: async () => { throw new Error('WRITE'); },
    } as any;
    for (const tool of [governanceStatusTool, governanceCoverageTool, governanceScanResultsTool]) {
      __resetRateLimiter();
      expect(((await tool(ctx, {}, { store: ro })) as any).ok).toBe(true);
    }
  });
});
