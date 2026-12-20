/**
 * Auto-bind receipt. Breaking values: no cost-center document after create, or code != the workspace slug;
 * a second backfill run reporting created > 0 (duplicates); two workspaces with the same name sharing one code.
 */
import { describe, expect, it, vi } from 'vitest';
import { backfillCostCenters, ensureWorkspaceCostCenter } from '../auto-bind';
import { listCostCenters } from '../service';
import { workspaceCostCenterId } from '../types';
import { T, makeDeps } from './fixtures';

const OWNERS = [{ id: 'oid-1', type: 'user' as const }];

describe('ensureWorkspaceCostCenter', () => {
  it('creates a center with code = slug, owners = admins, bound to the workspace', async () => {
    const d = makeDeps();
    const r = await ensureWorkspaceCostCenter(d, T, { id: 'ws-1111aaaa', name: 'Sales Analytics', domain: 'dom-1' }, OWNERS);
    expect(r).toEqual({ status: 'created', id: workspaceCostCenterId('ws-1111aaaa'), code: 'sales-analytics' });
    const doc = (await listCostCenters(d, T)).find((c) => c.id === r.id);
    expect(doc).toMatchObject({ code: 'sales-analytics', workspaceId: 'ws-1111aaaa', owners: OWNERS, domainId: 'dom-1', keysAllowed: true });
    expect(d.audits.map((a) => a.kind)).toContain('apiplane.costcenter.autobind');
  });
  it('is idempotent per workspace and dedupes the code across workspaces', async () => {
    const d = makeDeps();
    await ensureWorkspaceCostCenter(d, T, { id: 'ws-1', name: 'Sales' }, OWNERS);
    const again = await ensureWorkspaceCostCenter(d, T, { id: 'ws-1', name: 'Renamed' }, OWNERS);
    expect(again).toMatchObject({ status: 'exists', code: 'sales' }); // a rename never changes the code
    const other = await ensureWorkspaceCostCenter(d, T, { id: 'ws-2222bbbb', name: 'sales' }, OWNERS);
    expect(other).toMatchObject({ status: 'created', code: 'sales-ws2222bb' });
    expect((await listCostCenters(d, T)).filter((c) => c.workspaceId)).toHaveLength(2);
  });
  it('an audit failure does not undo the create', async () => {
    const d = makeDeps({ writeAudit: vi.fn().mockRejectedValue(new Error('audit down')) });
    const r = await ensureWorkspaceCostCenter(d, T, { id: 'ws-1', name: 'Sales' }, OWNERS);
    expect(r.status).toBe('created');
    expect((await listCostCenters(d, T)).some((c) => c.id === r.id)).toBe(true);
  });
});

describe('backfillCostCenters', () => {
  const ws = (n: number) => ({ tenantId: T, ws: { id: `ws-${n}000aaaa`, name: `Team ${n}` }, owners: OWNERS });
  it('creates one per workspace on the first run and nothing on the second', async () => {
    const d = makeDeps();
    const first = await backfillCostCenters(d, [ws(1), ws(2), ws(3)]);
    expect(first).toEqual({ created: 3, existing: 0, failed: [] });
    const second = await backfillCostCenters(d, [ws(1), ws(2), ws(3)]);
    expect(second).toEqual({ created: 0, existing: 3, failed: [] });
    expect((await listCostCenters(d, T)).filter((c) => c.workspaceId)).toHaveLength(3);
  });
  it('one failing workspace is reported and does not stop the rest', async () => {
    const d = makeDeps();
    const orig = d.store.upsert.bind(d.store);
    d.store.upsert = async (doc) => { if (doc.id === workspaceCostCenterId('ws-2000aaaa')) throw new Error('cosmos 503'); return orig(doc); };
    const r = await backfillCostCenters(d, [ws(1), ws(2), ws(3)]);
    expect(r.created).toBe(2);
    expect(r.failed).toEqual([{ workspaceId: 'ws-2000aaaa', error: 'cosmos 503' }]);
  });
});
