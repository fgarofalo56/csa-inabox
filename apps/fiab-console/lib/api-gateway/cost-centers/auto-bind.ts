/**
 * Auto-bind and backfill (W4-1, ADR-006 decision 2): every workspace has a cost center on day one.
 * The id is derived from the workspace id, so creating twice, or running the backfill twice,
 * finds the same document and writes nothing.
 */
import { buildApiplaneAuditRecord } from '../audit';
import { codeKey, deriveWorkspaceCode } from './code';
import { ensureGeneral } from './service';
import { workspaceCostCenterId, type CcPrincipal, type CostCenterDeps, type CostCenterDoc } from './types';

export interface WorkspaceLike {
  id: string;
  name?: string;
  domain?: string;
}

export type AutoBindOutcome =
  | { status: 'created'; id: string; code: string }
  | { status: 'exists'; id: string; code: string };

/** Creates the workspace's center, or reports the one that already exists. `owners` = the workspace admins. */
export async function ensureWorkspaceCostCenter(d: CostCenterDeps, tenantId: string, ws: WorkspaceLike, owners: CcPrincipal[], createdBy = 'system'): Promise<AutoBindOutcome> {
  const id = workspaceCostCenterId(ws.id);
  const { centers } = await ensureGeneral(d, tenantId);
  const existing = centers.find((c) => c.id === id);
  if (existing) return { status: 'exists', id, code: existing.code };
  const taken = new Set(centers.map((c) => codeKey(c.code)));
  const code = deriveWorkspaceCode(ws.name, ws.id, taken);
  const t = (d.now ? d.now() : new Date()).toISOString();
  const doc: CostCenterDoc = {
    id, tenantId, docType: 'costCenter', code, name: ws.name?.trim() || code,
    owners, members: [], keysAllowed: true, limits: { perPersonDefaults: {}, pooled: [] },
    workspaceId: ws.id, ...(ws.domain ? { domainId: ws.domain } : {}),
    recheckPending: [], createdAt: t, createdBy, updatedAt: t,
  };
  await d.store.upsert(doc);
  try {
    await d.writeAudit(buildApiplaneAuditRecord({
      tenantId, who: createdBy, actorOid: createdBy, area: 'costcenter', verb: 'autobind', target: id,
      capability: 'tenant-admin', prior: null, next: { code, workspaceId: ws.id }, now: d.now?.(),
    }));
  } catch { /* the center exists; the audit row is best-effort here */ }
  return { status: 'created', id, code };
}

export interface BackfillReport { created: number; existing: number; failed: Array<{ workspaceId: string; error: string }> }

/** One-shot: a center for each workspace that has none. A second run reports `created: 0`. */
export async function backfillCostCenters(
  d: CostCenterDeps,
  items: Array<{ tenantId: string; ws: WorkspaceLike; owners: CcPrincipal[] }>,
): Promise<BackfillReport> {
  const report: BackfillReport = { created: 0, existing: 0, failed: [] };
  // Sequential on purpose: code dedupe reads the taken set, so two parallel creates could pick one code.
  for (const it of items) {
    try {
      const r = await ensureWorkspaceCostCenter(d, it.tenantId, it.ws, it.owners, 'backfill');
      if (r.status === 'created') report.created++; else report.existing++;
    } catch (e) {
      report.failed.push({ workspaceId: it.ws.id, error: e instanceof Error ? e.message.slice(0, 200) : 'failed' });
    }
  }
  return report;
}
