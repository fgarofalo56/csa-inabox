/**
 * resolveCostCenter (ADR-006 decision 4): which cost center a call is charged to.
 * Pure. Order: a key charges its own grant's center; else the `x-loom-cost-center`
 * header; else the caller's direct grant under their default center; else other direct
 * grants oldest first; else group grants most generous first; else the tenant default.
 */
import { codeKey } from './code';
import type { CostCenterDoc } from './types';

export interface CcGrant {
  id: string;
  costCenterId: string;
  principalType: 'user' | 'group';
  principalId: string;
  createdAt: string;
  /** Comparable generosity for group grants (e.g. tokens per minute); higher wins. */
  generosity: number;
}

export interface ResolveInput {
  centers: CostCenterDoc[];
  tenantDefaultId: string;
  principal: { id: string; groupIds: string[]; defaultCostCenterId?: string };
  grants: CcGrant[];
  /** Raw `x-loom-cost-center` header value. */
  headerCode?: string;
  /** Set when the call was made with a key: the center of the key's own grant. */
  keyGrantCostCenterId?: string;
}

export type ResolveResult =
  | { ok: true; costCenterId: string; via: 'key' | 'header' | 'default-direct' | 'direct' | 'group' | 'tenant-default' }
  | { ok: false; status: 403; code: 'cost-center' | 'cost-center-mismatch'; error: string };

/** Who may charge a center: tenant default (everyone), own default, a listed member, or a listed group's member. */
export function mayCharge(c: CostCenterDoc, p: ResolveInput['principal'], tenantDefaultId: string): boolean {
  if (c.id === tenantDefaultId) return true;
  if (p.defaultCostCenterId === c.id) return true;
  return c.members.some((m) => (m.type === 'user' ? m.id === p.id : p.groupIds.includes(m.id)));
}

export function resolveCostCenter(i: ResolveInput): ResolveResult {
  const byId = new Map(i.centers.map((c) => [c.id, c]));
  const header = i.headerCode?.trim();
  const headerCenter = header ? i.centers.find((c) => codeKey(c.code) === codeKey(header)) : undefined;

  if (i.keyGrantCostCenterId) {
    if (header && headerCenter?.id !== i.keyGrantCostCenterId) {
      return { ok: false, status: 403, code: 'cost-center-mismatch', error: 'The x-loom-cost-center header names a different cost center than the key charges.' };
    }
    return { ok: true, costCenterId: i.keyGrantCostCenterId, via: 'key' };
  }
  if (header) {
    if (!headerCenter || !mayCharge(headerCenter, i.principal, i.tenantDefaultId)) {
      return { ok: false, status: 403, code: 'cost-center', error: 'Unknown cost center, or you are not a member of it.' };
    }
    return { ok: true, costCenterId: headerCenter.id, via: 'header' };
  }

  const live = i.grants.filter((g) => byId.has(g.costCenterId));
  const direct = live.filter((g) => g.principalType === 'user' && g.principalId === i.principal.id);
  const own = direct.find((g) => g.costCenterId === i.principal.defaultCostCenterId);
  if (own) return { ok: true, costCenterId: own.costCenterId, via: 'default-direct' };
  const oldest = [...direct].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  if (oldest) return { ok: true, costCenterId: oldest.costCenterId, via: 'direct' };
  const group = live
    .filter((g) => g.principalType === 'group' && i.principal.groupIds.includes(g.principalId))
    .sort((a, b) => b.generosity - a.generosity || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  if (group) return { ok: true, costCenterId: group.costCenterId, via: 'group' };
  return { ok: true, costCenterId: i.tenantDefaultId, via: 'tenant-default' };
}
