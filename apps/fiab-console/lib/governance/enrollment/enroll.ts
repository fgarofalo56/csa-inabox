/**
 * enroll(item, op) - the GES core (DESIGN s5.1/5.3/5.4). See types.ts for the state machine.
 *
 * Callers (W4/W5a/W7a/W8a) pass a BindingDocStore (the real Cosmos container in production)
 * and, for dry-run, `dryRun: true`. No Purview calls are made here.
 */
import { trimSlashes } from '@/lib/util/trim';
import { resolveBacking } from '@/lib/governance/backing-resolver';
import { BACKING_STORE_BY_SLUG } from '@/lib/catalog/fabric-item-types';
import type { BackingStoreKind } from '@/lib/catalog/item-types/types';
import { purviewName } from './purview-name';
import { bindingId, sameDesiredState, upsertBinding, type BindingDocStore } from './binding-store';
import type {
  BindingBackingKind, EnrollItem, EnrollOp, GovernanceBinding, PlannedAction, PurviewReadPort,
} from './types';

/** Deployment-level source per store kind (ARM id or account origin), for items that store only a name. */
export type PlatformSources = Partial<Record<BackingStoreKind, string>>;

export interface Located {
  /** Dedupe key: lower-cased ARM id or account origin. */
  key: string;
  /** container / path / database the item owns on that source ('' = whole source). */
  scope: string;
  /** human label for the source (account / cluster / server name), used to derive its Purview name. */
  label: string;
}

const REAL_KINDS = new Set<BindingBackingKind>(['adls', 'synapse-sql', 'azure-sql', 'adx', 'databricks-uc', 'eventhubs']);

function labelOf(key: string): string {
  if (/^\/subscriptions\//i.test(key)) return key.split('/').filter(Boolean).pop() ?? key;
  try { return new URL(key).hostname.split('.')[0] ?? key; } catch { return key; }
}

/** Pure: where does this resolved backing id live? null = cannot be placed on a source (fail closed). */
export function locateSource(
  idKind: 'arm-id' | 'url' | 'name-or-path',
  value: string,
  storeKind: BackingStoreKind,
  platform: PlatformSources,
): Located | null {
  if (idKind === 'arm-id') {
    const key = value.toLowerCase();
    return { key, scope: '', label: labelOf(key) };
  }
  if (idKind === 'url') {
    let u: URL;
    try { u = new URL(value); } catch { return null; }
    const host = u.host.toLowerCase();
    const isAbfs = u.protocol === 'abfss:' || u.protocol === 'abfs:';
    const origin = `${isAbfs ? 'https:' : u.protocol}//${host}`;
    const path = trimSlashes(u.pathname);
    const scope = isAbfs ? [u.username, path].filter(Boolean).join('/') : path;
    return { key: origin, scope, label: labelOf(origin) };
  }
  const base = platform[storeKind];
  if (!base) return null;
  const key = base.toLowerCase();
  return { key, scope: trimSlashes(value), label: labelOf(key) };
}

export type EnrollOutcome =
  | { outcome: 'not-applicable'; reason: 'no-governable-store' }
  | { outcome: 'entity-only'; reason: 'no-registrable-source'; storeKind: BackingStoreKind }
  | { outcome: 'unresolved'; reason: string }
  | { outcome: 'enrolled' | 'unchanged' | 'removed' | 'dry-run'; binding: GovernanceBinding; changed: boolean };

export interface EnrollOptions {
  dryRun?: boolean;
  platformSources?: PlatformSources;
}

const uniq = (xs: string[]) => [...new Set(xs)].sort();

function withoutItem(b: GovernanceBinding, itemId: string): GovernanceBinding {
  const scanScopes = b.scanScopes
    .map((s) => ({ ...s, itemIds: s.itemIds.filter((i) => i !== itemId) }))
    .filter((s) => s.itemIds.length > 0);
  const loomItemIds = b.loomItemIds.filter((i) => i !== itemId);
  const none = loomItemIds.length === 0;
  return {
    ...b,
    loomItemIds,
    scanScopes,
    workspaceIds: uniq(scanScopes.map((s) => s.workspaceId)),
    desired: none ? { ...b.desired, register: false, scan: false, schedule: false } : b.desired,
  };
}

function withItem(b: GovernanceBinding, item: EnrollItem, scope: string, revive: GovernanceBinding["desired"]): GovernanceBinding {
  // Re-adding must not inherit withoutItem's "last item left, retire registration" rule.
  const stripped = { ...withoutItem(b, item.id), desired: b.loomItemIds.length === 0 ? revive : b.desired };
  const scanScopes = stripped.scanScopes.map((s) => ({ ...s, itemIds: [...s.itemIds] }));
  const hit = scanScopes.find((s) => s.workspaceId === item.workspaceId && s.scope === scope);
  if (hit) hit.itemIds = uniq([...hit.itemIds, item.id]);
  else scanScopes.push({ workspaceId: item.workspaceId, scope, itemIds: [item.id] });
  scanScopes.sort((x, y) => (x.workspaceId + '|' + x.scope).localeCompare(y.workspaceId + '|' + y.scope));
  return {
    ...stripped,
    loomItemIds: uniq([...stripped.loomItemIds, item.id]),
    workspaceIds: uniq(scanScopes.map((s) => s.workspaceId)),
    scanScopes,
  };
}

export async function enroll(
  store: BindingDocStore,
  item: EnrollItem,
  op: EnrollOp,
  opts: EnrollOptions = {},
): Promise<EnrollOutcome> {
  const treatment = BACKING_STORE_BY_SLUG[item.type];
  if (!treatment || treatment.treatment === 'N') return { outcome: 'not-applicable', reason: 'no-governable-store' };

  const tenantBindings = await store.listByTenant(item.tenantKey);

  if (op === 'delete') {
    // The item doc may already be gone, so find it by membership, not by re-resolving its source.
    const owner = tenantBindings.find((b) => b.loomItemIds.includes(item.id));
    if (!owner) return { outcome: 'unchanged', binding: placeholder(item), changed: false };
    return write(store, item, owner.backingResourceId, opts, (cur) => withoutItem(cur ?? owner, item.id), 'removed');
  }

  const res = resolveBacking(item.type, item.values);
  if (res.resolverStatus !== 'resolved' || !res.backingResourceId || !res.backingIdKind) {
    return { outcome: 'unresolved', reason: res.reason ?? res.resolverStatus };
  }
  if (!REAL_KINDS.has(treatment.kind as BindingBackingKind)) {
    return { outcome: 'entity-only', reason: 'no-registrable-source', storeKind: treatment.kind };
  }
  const located = locateSource(res.backingIdKind, res.backingResourceId, treatment.kind, opts.platformSources ?? {});
  if (!located) return { outcome: 'unresolved', reason: `source-not-locatable:${res.backingIdKind}` };

  const id = bindingId(item.tenantKey, located.key);
  const taken = new Map<string, string>();
  for (const b of tenantBindings) taken.set(b.purviewSourceName, b.id);

  // An item that moved sources must leave its old binding (one item, one source).
  if (!opts.dryRun) {
    for (const b of tenantBindings) {
      if (b.id !== id && b.loomItemIds.includes(item.id)) {
        await upsertBinding(store, item.tenantKey, b.backingResourceId, (cur) => withoutItem(cur ?? b, item.id));
      }
    }
  }

  const kind = treatment.kind as BindingBackingKind;
  const isScan = treatment.treatment === 'S';
  const desiredFor = { register: isScan, scan: isScan, schedule: isScan, classify: isScan, label: false, lineage: true };
  const fresh = (): GovernanceBinding => {
    const sourceName = purviewName('source', located.label, id, taken);
    return {
      id, tenantKey: item.tenantKey, cloud: item.cloud,
      loomItemIds: [], workspaceIds: [],
      domainId: item.domainId,
      backingResourceId: located.key, backingKind: kind, scanScopes: [],
      purviewSourceName: sourceName,
      purviewCollection: item.domainName ? purviewName('collection', item.domainName, item.domainId ?? item.domainName) : '',
      purviewSourceAdopted: false,
      scans: [],
      nameMap: { [located.label]: sourceName },
      desired: desiredFor,
      observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null },
      drift: 'none', version: 0,
    };
  };
  return write(store, item, located.key, opts, (cur) => withItem(cur ?? fresh(), item, located.scope, desiredFor), 'enrolled');
}

function placeholder(item: EnrollItem): GovernanceBinding {
  return {
    id: '', tenantKey: item.tenantKey, cloud: item.cloud, loomItemIds: [], workspaceIds: [], backingResourceId: '',
    backingKind: 'none', scanScopes: [], purviewSourceName: '', purviewCollection: '', purviewSourceAdopted: false,
    scans: [], nameMap: {},
    desired: { register: false, scan: false, schedule: false, classify: false, label: false, lineage: false },
    observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null }, drift: 'none', version: 0,
  };
}

async function write(
  store: BindingDocStore,
  item: EnrollItem,
  key: string,
  opts: EnrollOptions,
  fold: (cur: GovernanceBinding | null) => GovernanceBinding,
  kindOnChange: 'enrolled' | 'removed',
): Promise<EnrollOutcome> {
  if (opts.dryRun) {
    const cur = await store.read(bindingId(item.tenantKey, key), item.tenantKey);
    const next = fold(cur);
    return { outcome: 'dry-run', binding: next, changed: !cur || !sameDesiredState(cur, next) };
  }
  const r = await upsertBinding(store, item.tenantKey, key, fold);
  return { outcome: r.changed ? kindOnChange : 'unchanged', binding: r.binding, changed: r.changed };
}

// ---- reconcile (read-only port; plans, never writes to Purview) ---------------------------

export type BindingPhase = 'pending' | 'in-sync' | 'drifted' | 'unknown' | 'retired';

export interface ReconcilePlan {
  phase: BindingPhase;
  observed: GovernanceBinding['observed'];
  drift: GovernanceBinding['drift'];
  error?: GovernanceBinding['error'];
  actions: PlannedAction[];
}

export function scanNameFor(binding: GovernanceBinding, workspaceId: string): string {
  return purviewName('scan', `${binding.purviewSourceName}-${workspaceId}`, `${binding.id}|${workspaceId}`);
}

export async function reconcileBinding(
  binding: GovernanceBinding,
  port: PurviewReadPort,
  now: () => string = () => new Date().toISOString(),
): Promise<ReconcilePlan> {
  if (!binding.desired.register) {
    return { phase: 'retired', observed: binding.observed, drift: 'none', actions: [] };
  }
  const obs = await port.observeSource(binding.purviewSourceName);
  if (!obs.reachable) {
    // Fail closed: unreachable is `unknown` with a reason, never `in-sync`; no actions are planned.
    return {
      phase: 'unknown',
      observed: { ...binding.observed, sourceExists: null, scanExists: null, lastReconciled: now() },
      drift: binding.drift,
      error: {
        class: 'network', detail: obs.reason,
        remediation: 'Check that the Purview account is reachable from the console (private endpoint / DNS) and retry the reconcile.',
        since: binding.error?.since ?? now(),
      },
      actions: [],
    };
  }
  const actions: PlannedAction[] = [];
  if (!obs.sourceExists) {
    actions.push({ kind: 'register-source', sourceName: binding.purviewSourceName, collection: binding.purviewCollection });
  }
  const wsScopes = new Map<string, string[]>();
  for (const s of binding.scanScopes) wsScopes.set(s.workspaceId, [...(wsScopes.get(s.workspaceId) ?? []), s.scope]);
  let missingScan = false;
  if (binding.desired.scan) {
    for (const [ws, scopes] of [...wsScopes].sort(([a], [b]) => a.localeCompare(b))) {
      const scanName = scanNameFor(binding, ws);
      if (!obs.scanNames.includes(scanName)) {
        missingScan = true;
        actions.push({ kind: 'create-scan', sourceName: binding.purviewSourceName, scanName, scopes: scopes.sort() });
      }
    }
  }
  const drift = !obs.sourceExists ? 'missing-source' : missingScan ? 'missing-scan' : 'none';
  // A source that was never observed is `pending` (first registration), not drift.
  const neverSeen = binding.observed.sourceExists === null || binding.observed.sourceExists === undefined;
  const phase: BindingPhase = actions.length === 0 ? 'in-sync' : neverSeen && !obs.sourceExists ? 'pending' : 'drifted';
  return {
    phase,
    observed: { ...binding.observed, sourceExists: obs.sourceExists, scanExists: !missingScan, lastReconciled: now() },
    drift: phase === 'pending' ? 'none' : drift,
    actions,
  };
}
