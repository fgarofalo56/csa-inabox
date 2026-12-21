/**
 * Breaking values: deriveWorkspaceCode returning the bare slug when it is taken (dup code); a case-sensitive
 * taken check ("Sales" vs "sales"); resolveCostCenter picking by array order instead of the ADR-006 order.
 */
import { describe, expect, it } from 'vitest';
import { deriveWorkspaceCode, validateCode, workspaceSlug } from '../code';
import { resolveCostCenter, type CcGrant, type ResolveInput } from '../resolve';
import type { CostCenterDoc } from '../types';

describe('code rules', () => {
  it('accepts 1-64 of letters digits . - _ and rejects the rest', () => {
    expect(validateCode('team-a_1.x')).toBeUndefined();
    expect(validateCode('a'.repeat(64))).toBeUndefined();
    expect(validateCode('a'.repeat(65))).toBeDefined();
    expect(validateCode('has space')).toBeDefined();
    expect(validateCode('')).toBeDefined();
  });
  it('derives the slug from the name and never returns an empty code', () => {
    expect(workspaceSlug('Sales & Marketing (EMEA)', 'ws-1')).toBe('sales-marketing-emea');
    expect(workspaceSlug('!!!', 'abcdef1234')).toBe('workspace-abcdef12');
  });
  it('dedupes deterministically and case-insensitively', () => {
    expect(deriveWorkspaceCode('Sales', 'aaaa1111-x', new Set())).toBe('sales');
    const taken = new Set(['sales']);
    const a = deriveWorkspaceCode('Sales', 'aaaa1111-x', taken);
    expect(a).toBe('sales-aaaa1111');
    expect(deriveWorkspaceCode('Sales', 'aaaa1111-x', taken)).toBe(a); // same inputs, same code
    expect(deriveWorkspaceCode('Sales', 'aaaa1111-x', new Set(['sales', 'sales-aaaa1111']))).toBe('sales-aaaa1111-2');
  });
});

const cc = (id: string, code: string, members: CostCenterDoc['members'] = []): CostCenterDoc => ({
  id, tenantId: 't', docType: 'costCenter', code, name: code, owners: [], members, keysAllowed: true,
  limits: { perPersonDefaults: {}, pooled: [] }, recheckPending: [], createdAt: '2026-01-01', createdBy: 'x', updatedAt: '2026-01-01',
});
const centers = [cc('cc-general', 'general'), cc('cc-a', 'Alpha', [{ id: 'u1', type: 'user' }]), cc('cc-b', 'beta'), cc('cc-g', 'gamma', [{ id: 'grp1', type: 'group' }])];
const g = (id: string, costCenterId: string, over: Partial<CcGrant> = {}): CcGrant => ({ id, costCenterId, principalType: 'user', principalId: 'u1', createdAt: '2026-01-01', generosity: 1, ...over });
const base = (o: Partial<ResolveInput> = {}): ResolveInput => ({ centers, tenantDefaultId: 'cc-general', principal: { id: 'u1', groupIds: ['grp1'] }, grants: [], ...o });

describe('resolveCostCenter', () => {
  it('header matches the code case-insensitively', () => {
    const r = resolveCostCenter(base({ headerCode: 'ALPHA' }));
    expect(r).toMatchObject({ ok: true, costCenterId: 'cc-a', via: 'header' });
  });
  it('unknown code and a center the caller does not hold are both 403 cost-center', () => {
    expect(resolveCostCenter(base({ headerCode: 'nope' }))).toMatchObject({ ok: false, status: 403, code: 'cost-center' });
    expect(resolveCostCenter(base({ headerCode: 'beta' }))).toMatchObject({ ok: false, code: 'cost-center' });
  });
  it('a key charges its own grant center; a different header is cost-center-mismatch, the same header is fine', () => {
    expect(resolveCostCenter(base({ keyGrantCostCenterId: 'cc-b', headerCode: 'alpha' }))).toMatchObject({ ok: false, code: 'cost-center-mismatch' });
    expect(resolveCostCenter(base({ keyGrantCostCenterId: 'cc-b', headerCode: 'BETA' }))).toMatchObject({ ok: true, costCenterId: 'cc-b', via: 'key' });
    expect(resolveCostCenter(base({ keyGrantCostCenterId: 'cc-b' }))).toMatchObject({ ok: true, costCenterId: 'cc-b' });
  });
  it('direct grant under the principal default beats an older direct grant', () => {
    const r = resolveCostCenter(base({
      principal: { id: 'u1', groupIds: [], defaultCostCenterId: 'cc-b' },
      grants: [g('g1', 'cc-a', { createdAt: '2025-01-01' }), g('g2', 'cc-b', { createdAt: '2026-06-01' })],
    }));
    expect(r).toMatchObject({ costCenterId: 'cc-b', via: 'default-direct' });
  });
  it('other direct grants: oldest first', () => {
    const r = resolveCostCenter(base({ grants: [g('g2', 'cc-b', { createdAt: '2026-06-01' }), g('g1', 'cc-a', { createdAt: '2025-01-01' })] }));
    expect(r).toMatchObject({ costCenterId: 'cc-a', via: 'direct' });
  });
  it('direct beats group; among groups the most generous wins', () => {
    const groupOnly = resolveCostCenter(base({
      principal: { id: 'u1', groupIds: ['grp1', 'grp2'] },
      grants: [g('g1', 'cc-a', { principalType: 'group', principalId: 'grp1', generosity: 10 }), g('g2', 'cc-b', { principalType: 'group', principalId: 'grp2', generosity: 500 })],
    }));
    expect(groupOnly).toMatchObject({ costCenterId: 'cc-b', via: 'group' });
    const withDirect = resolveCostCenter(base({
      principal: { id: 'u1', groupIds: ['grp1'] },
      grants: [g('g1', 'cc-a', { principalType: 'group', principalId: 'grp1', generosity: 999 }), g('g3', 'cc-b')],
    }));
    expect(withDirect).toMatchObject({ costCenterId: 'cc-b', via: 'direct' });
  });
  it('no grants resolves to the tenant default, and a grant to a deleted center is ignored', () => {
    expect(resolveCostCenter(base())).toMatchObject({ costCenterId: 'cc-general', via: 'tenant-default' });
    expect(resolveCostCenter(base({ grants: [g('g1', 'cc-gone')] }))).toMatchObject({ costCenterId: 'cc-general' });
  });
});
