import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import type { ApiplaneAuditRecord } from '../../types';
import type { CcActor, CcDoc, CostCenterDeps, GrantsPort } from '../types';

export const T = 'tenant-1';
export const ACTOR: CcActor = { who: 'admin@contoso.com', oid: 'oid-admin', capability: 'tenant-admin' };

export function makeDeps(over: Partial<CostCenterDeps> = {}): CostCenterDeps & { audits: ApiplaneAuditRecord[]; store: InMemoryApiplaneRepo<CcDoc> } {
  const audits: ApiplaneAuditRecord[] = [];
  const store = new InMemoryApiplaneRepo<CcDoc>();
  return { store, writeAudit: async (r) => { audits.push(r); }, now: () => new Date('2026-12-20T10:00:00Z'), ...over, audits } as CostCenterDeps & { audits: ApiplaneAuditRecord[]; store: InMemoryApiplaneRepo<CcDoc> };
}

/** A grants port whose answers the test chooses. */
export function fakeGrants(o: { count?: number; revoked?: number; locked?: number; throws?: boolean } = {}): GrantsPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async countForCostCenter() { return o.count ?? 0; },
    async revokeForMember(_t, _c, principalId) {
      calls.push(principalId);
      if (o.throws) throw new Error('lock held');
      return { revoked: o.revoked ?? 0, locked: o.locked ?? 0 };
    },
  };
}
