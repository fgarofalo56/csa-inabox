/**
 * Governance autopilot W5a: the item triggers. `enrollItemGovernance(item, tenantId, op)` is the one
 * entry the item-crud hooks call (create / update / delete / soft-delete / restore). It
 *   1. resolves the tenant key (Entra tid) from the SESSION when the caller has one, else from the
 *      item's workspace document (stamped from a session at workspace create), never from a body,
 *   2. mirrors the workspace's Purview collection (domain > workspace),
 *   3. folds the item into its binding (`enroll`), and
 *   4. converges the binding: points it at a collection that exists, then registers the source,
 *      defines the scan and schedule, and reads each back (`runGovernanceScanJob`).
 *
 * FAIL-OPEN FOR THE ITEM PATH, FAIL-LOUD IN THE LOGS: it never throws and never blocks, and every
 * failure is a structured console line plus an audit row with outcome=failure. The scheduled sweep
 * (governance-reconcile.ts) picks up whatever an inline call could not finish.
 *
 * Rollback: `LOOM_GOVERNANCE_ENROLL=off` disables this path; purview-autoonboard then keeps its
 * pre-GES per-item source registration.
 */
import { detectLoomCloud } from '@/lib/azure/cloud-boundary';
import { allKeyPaths } from '@/lib/governance/backing-resolver';
import {
  defaultBindingStore, enroll, sessionTenantKey, upsertBinding,
  type BindingDocStore, type EnrollItem, type EnrollOp, type EnrollOutcome, type GovernanceBinding, type GovernanceCloud,
} from '@/lib/governance/enrollment';
import { runGovernanceScanJob, type GovernanceScanJobResult } from '@/lib/governance/enrollment/scans/job';
import type { ScanDeps } from '@/lib/governance/enrollment/scans/run-scan';
import type { Workspace, WorkspaceItem } from '@/lib/types/workspace';

export type GovernanceTrigger = 'create' | 'update' | 'delete' | 'sweep' | 'manual';

/** LOOM_GOVERNANCE_ENROLL=off disables enrollment; anything else (including unset) leaves it ON. */
export function governanceEnrollEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.LOOM_GOVERNANCE_ENROLL || '').trim().toLowerCase() !== 'off';
}

function autoscanEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.LOOM_PURVIEW_AUTOSCAN || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function governanceCloud(): GovernanceCloud {
  const raw = (process.env.LOOM_CLOUD || '').trim().toLowerCase();
  if (raw === 'il5') return 'il5';
  switch (detectLoomCloud()) {
    case 'GCC': return 'gcc';
    case 'GCC-High': return 'gcc-high';
    case 'DoD': return 'dod';
    default: return 'commercial';
  }
}

/** Dotted state paths the backing resolver reads, looked up on the item's state. */
export function backingValuesOf(state: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const path of allKeyPaths()) {
    let cur: unknown = state;
    for (const seg of path.split('.')) {
      cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined;
    }
    if (cur !== undefined) out[path] = cur;
  }
  return out;
}

export interface WorkspaceFacts { id: string; name: string; tid?: string; domain?: string }

export function toEnrollItem(item: WorkspaceItem, tid: string, ws: WorkspaceFacts | null, cloud: GovernanceCloud): EnrollItem {
  return {
    id: item.id,
    type: item.itemType,
    name: item.displayName,
    workspaceId: item.workspaceId,
    ...(ws?.name ? { workspaceName: ws.name } : {}),
    ...(ws?.domain ? { domainId: ws.domain } : {}),
    tenantKey: sessionTenantKey(tid),
    cloud,
    values: backingValuesOf(item.state),
  };
}

/** The workspace document for an item, cross-partition (the doc is keyed by its OWNER's oid). */
export async function loadWorkspaceFacts(workspaceId: string): Promise<WorkspaceFacts | null> {
  const { workspacesContainer } = await import('@/lib/azure/cosmos-client');
  const c = await workspacesContainer();
  const { resources } = await c.items
    .query<Workspace>({ query: 'SELECT c.id, c.name, c.tid, c.domain FROM c WHERE c.id = @id', parameters: [{ name: '@id', value: workspaceId }] })
    .fetchAll();
  const w = resources[0];
  return w ? { id: w.id, name: w.name, tid: w.tid, domain: w.domain } : null;
}

/**
 * The Purview collection a binding's source and scans live in: the domain's collection when it is
 * mirrored, else the root. A name that does not exist as a collection makes Purview reject the
 * source, so this reads the real collection list instead of deriving a name.
 */
export async function pickBindingCollection(
  domainId: string | undefined,
  list?: () => Promise<Array<{ name?: string; parentCollection?: string }>>,
): Promise<string> {
  const { listCollections, domainCollectionName } = await import('@/lib/azure/purview-client');
  const cols = await (list ?? listCollections)();
  if (domainId) {
    const want = domainCollectionName(domainId).toLowerCase();
    const hit = cols.find((c) => (c.name || '').toLowerCase() === want);
    if (hit?.name) return hit.name;
  }
  return cols.find((c) => !c.parentCollection)?.name ?? '';
}

export interface ConvergeDeps {
  store: BindingDocStore;
  scan?: Partial<ScanDeps>;
  pickCollection?: (domainId: string | undefined) => Promise<string>;
}

/** Point the binding at a real collection, then register + scan it. Persists via the etag lease. */
export async function convergeBinding(tid: string, binding: GovernanceBinding, deps: ConvergeDeps): Promise<GovernanceScanJobResult> {
  const collection = await (deps.pickCollection ?? ((d) => pickBindingCollection(d)))(binding.domainId);
  if (collection && collection !== binding.purviewCollection) {
    await upsertBinding(deps.store, tid, binding.backingResourceId, (cur) => ({ ...(cur ?? binding), purviewCollection: collection }));
  }
  return runGovernanceScanJob(tid, binding.id, {
    store: deps.store,
    // LOOM_PURVIEW_AUTOSCAN stays the opt-in for an IMMEDIATE run: cap 0 registers the source,
    // defines the scan and its schedule, and queues the first run instead of starting it.
    scan: { ...(autoscanEnabled() ? {} : { dailyFullCap: 0 }), ...deps.scan },
  });
}

export interface GovernanceTriggerResult {
  outcome: 'disabled' | 'skipped' | 'error' | EnrollOutcome['outcome'];
  reason?: string;
  bindingId?: string;
  scan?: GovernanceScanJobResult;
}

export interface TriggerCtx {
  /** The session's Entra tid when the caller has a session. */
  tid?: string;
  actorOid?: string;
  actorUpn?: string;
  store?: BindingDocStore;
  scan?: Partial<ScanDeps>;
  workspace?: WorkspaceFacts | null;
  pickCollection?: ConvergeDeps['pickCollection'];
  mirrorWorkspace?: typeof import('@/lib/azure/domain-sync').mirrorWorkspaceCollection;
}

function audit(action: string, tid: string, targetId: string, outcome: 'success' | 'failure', ctx: TriggerCtx, detail: Record<string, unknown>): void {
  try {
    void import('@/lib/admin/audit-stream').then(({ emitAuditEvent }) => emitAuditEvent({
      actorOid: ctx.actorOid || 'loom-governance-service', actorUpn: ctx.actorUpn || 'loom-governance-service',
      action, targetType: 'governance-binding', targetId, outcome, detail, tenantId: tid,
    })).catch(() => { /* audit is best-effort */ });
  } catch { /* audit is best-effort */ }
}

function logFailure(evt: string, fields: Record<string, unknown>, e: unknown): void {
  console.error(JSON.stringify({ evt, ...fields, error: e instanceof Error ? e.message : String(e) }));
}

/** Never throws, never blocks the caller beyond its own await. */
export async function enrollItemGovernance(
  item: WorkspaceItem,
  _tenantId: string,
  op: EnrollOp,
  ctx: TriggerCtx = {},
): Promise<GovernanceTriggerResult> {
  if (!governanceEnrollEnabled() || !process.env.LOOM_PURVIEW_ACCOUNT) return { outcome: 'disabled' };
  const trigger: GovernanceTrigger = op;
  try {
    const ws = ctx.workspace !== undefined ? ctx.workspace : await loadWorkspaceFacts(item.workspaceId);
    const tid = (ctx.tid || ws?.tid || '').trim();
    if (!tid) {
      logFailure('governance-enroll-skipped', { itemId: item.id, workspaceId: item.workspaceId, reason: 'no-tenant-key' }, 'neither the session nor the workspace document carries an Entra tid');
      return { outcome: 'skipped', reason: 'no-tenant-key' };
    }
    const store = ctx.store ?? await defaultBindingStore();
    if (op !== 'delete' && ws) {
      const mirror = ctx.mirrorWorkspace ?? (await import('@/lib/azure/domain-sync')).mirrorWorkspaceCollection;
      const m = await mirror({ id: ws.id, name: ws.name, domain: ws.domain });
      if (!m.ok) logFailure('governance-workspace-collection-failed', { workspaceId: ws.id }, m.error);
    }
    const r = await enroll(store, toEnrollItem(item, tid, ws, governanceCloud()), op);
    const binding = 'binding' in r ? r.binding : undefined;
    let scan: GovernanceScanJobResult | undefined;
    if (op !== 'delete' && binding && binding.id && (r.outcome === 'enrolled' || r.outcome === 'unchanged') && binding.desired.register) {
      scan = await convergeBinding(tid, binding, { store, scan: ctx.scan, pickCollection: ctx.pickCollection });
      if (scan.status === 'failed') logFailure('governance-scan-failed', { itemId: item.id, bindingId: binding.id }, scan.error);
    }
    audit(`governance.enroll.${trigger}`, tid, binding?.id || item.id, scan?.status === 'failed' ? 'failure' : 'success',
      ctx, { itemId: item.id, itemType: item.itemType, outcome: r.outcome, scan: scan?.status });
    return { outcome: r.outcome, bindingId: binding?.id || undefined, scan };
  } catch (e) {
    logFailure('governance-enroll-failed', { itemId: item.id, workspaceId: item.workspaceId, op }, e);
    if (ctx.tid) audit(`governance.enroll.${trigger}`, ctx.tid, item.id, 'failure', ctx, { itemId: item.id, error: e instanceof Error ? e.message : String(e) });
    return { outcome: 'error', reason: e instanceof Error ? e.message : String(e) };
  }
}
