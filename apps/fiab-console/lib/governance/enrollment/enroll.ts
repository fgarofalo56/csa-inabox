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
import { purviewName, sanitizePurviewName, stableSuffix, PURVIEW_NAME_MAX } from './purview-name';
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
  | { outcome: 'entity-only' | 'unresolved'; reason: string; leftBindings: string[] }
  | { outcome: 'enrolled' | 'unchanged' | 'removed' | 'dry-run'; binding: GovernanceBinding; changed: boolean; leftBindings: string[] };

export interface EnrollOptions {
  dryRun?: boolean;
  platformSources?: PlatformSources;
}

const uniq = (xs: string[]) => [...new Set(xs)].sort();

/**
 * desired.* is DERIVED from the members' treatments on every add and remove: register/scan/
 * schedule/classify iff ANY member is S (an A/E-only binding is lineage-only), lineage iff any
 * member exists. Never "set at creation, revived at empty" (that left an S item stuck at
 * register=false when an A item had created the binding first).
 */
function recomputeDesired(b: GovernanceBinding): GovernanceBinding['desired'] {
  const members = Object.values(b.itemTreatments);
  const anyS = members.includes('S');
  return {
    ...b.desired,
    register: anyS, scan: anyS, schedule: anyS, classify: anyS,
    lineage: members.length > 0,
  };
}

function finish(b: GovernanceBinding): GovernanceBinding {
  const scanScopes = b.scanScopes.filter((s) => s.itemIds.length > 0);
  return { ...b, scanScopes, workspaceIds: uniq(scanScopes.map((s) => s.workspaceId)), desired: recomputeDesired(b) };
}

function withoutItem(b: GovernanceBinding, itemId: string): GovernanceBinding {
  const { [itemId]: _gone, ...itemTreatments } = b.itemTreatments;
  return finish({
    ...b,
    itemTreatments,
    loomItemIds: b.loomItemIds.filter((i) => i !== itemId),
    scanScopes: b.scanScopes.map((s) => ({ ...s, itemIds: s.itemIds.filter((i) => i !== itemId) })),
  });
}

function withItem(b: GovernanceBinding, item: EnrollItem, scope: string, treatment: 'S' | 'A' | 'E'): GovernanceBinding {
  const stripped = withoutItem(b, item.id);
  const scanScopes = stripped.scanScopes.map((s) => ({ ...s, itemIds: [...s.itemIds] }));
  const hit = scanScopes.find((s) => s.workspaceId === item.workspaceId && s.scope === scope);
  if (hit) hit.itemIds = uniq([...hit.itemIds, item.id]);
  else scanScopes.push({ workspaceId: item.workspaceId, scope, itemIds: [item.id] });
  scanScopes.sort((x, y) => (x.workspaceId + '|' + x.scope).localeCompare(y.workspaceId + '|' + y.scope));
  return finish({
    ...stripped,
    loomItemIds: uniq([...stripped.loomItemIds, item.id]),
    itemTreatments: { ...stripped.itemTreatments, [item.id]: treatment },
    scanScopes,
  });
}

/** Remove the item from every binding that lists it except `exceptId`; dry-run only reports. */
async function leaveOthers(
  store: BindingDocStore, item: EnrollItem, bindings: GovernanceBinding[], exceptId: string | null, dryRun: boolean | undefined,
): Promise<string[]> {
  const left: string[] = [];
  for (const b of bindings) {
    if (b.id === exceptId || !b.loomItemIds.includes(item.id)) continue;
    left.push(b.id);
    if (!dryRun) await upsertBinding(store, item.tenantKey, b.backingResourceId, (cur) => withoutItem(cur ?? b, item.id));
  }
  return left;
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
    if (!owner) return { outcome: 'unchanged', binding: placeholder(item), changed: false, leftBindings: [] };
    return write(store, item, owner.backingResourceId, opts, (cur) => withoutItem(cur ?? owner, item.id), 'removed', []);
  }

  const res = resolveBacking(item.type, item.values);
  if (res.resolverStatus !== 'resolved' || !res.backingResourceId || !res.backingIdKind) {
    const leftBindings = await leaveOthers(store, item, tenantBindings, null, opts.dryRun);
    return { outcome: 'unresolved', reason: res.reason ?? res.resolverStatus, leftBindings };
  }
  if (!REAL_KINDS.has(treatment.kind as BindingBackingKind)) {
    const leftBindings = await leaveOthers(store, item, tenantBindings, null, opts.dryRun);
    return { outcome: 'entity-only', reason: 'no-registrable-source', leftBindings };
  }
  const located = locateSource(res.backingIdKind, res.backingResourceId, treatment.kind, opts.platformSources ?? {});
  if (!located) {
    const leftBindings = await leaveOthers(store, item, tenantBindings, null, opts.dryRun);
    return { outcome: 'unresolved', reason: `source-not-locatable:${res.backingIdKind}`, leftBindings };
  }

  const id = bindingId(item.tenantKey, located.key);
  // An item that moved sources must leave its old binding (one item, one source).
  const leftBindings = await leaveOthers(store, item, tenantBindings, id, opts.dryRun);

  const kind = treatment.kind as BindingBackingKind;
  const t = treatment.treatment as 'S' | 'A' | 'E';
  // Built INSIDE the fold, from a fresh listing, so a lease retry recomputes name collisions.
  const fresh = async (): Promise<GovernanceBinding> => {
    const taken = new Map<string, string>();
    for (const b of await store.listByTenant(item.tenantKey)) taken.set(b.purviewSourceName, b.id);
    const sourceName = purviewName('source', located.label, id, taken);
    return {
      id, tenantKey: item.tenantKey, cloud: item.cloud,
      loomItemIds: [], itemTreatments: {}, workspaceIds: [],
      domainId: item.domainId,
      backingResourceId: located.key, backingKind: kind, scanScopes: [],
      purviewSourceName: sourceName,
      purviewCollection: item.domainName ? purviewName('collection', item.domainName, item.domainId ?? item.domainName) : '',
      purviewSourceAdopted: false,
      scans: [],
      nameMap: { [located.label]: sourceName },
      desired: { register: false, scan: false, schedule: false, classify: false, label: false, lineage: false },
      observed: { sourceExists: null, scanExists: null, permissionsOk: null, computePaused: null },
      drift: 'none', version: 0,
    };
  };
  return write(store, item, located.key, opts, async (cur) => withItem(cur ?? (await fresh()), item, located.scope, t), 'enrolled', leftBindings);
}

function placeholder(item: EnrollItem): GovernanceBinding {
  return {
    id: '', tenantKey: item.tenantKey, cloud: item.cloud, loomItemIds: [], itemTreatments: {}, workspaceIds: [], backingResourceId: '',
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
  fold: (cur: GovernanceBinding | null) => GovernanceBinding | Promise<GovernanceBinding>,
  kindOnChange: 'enrolled' | 'removed',
  leftBindings: string[],
): Promise<EnrollOutcome> {
  if (opts.dryRun) {
    const cur = await store.read(bindingId(item.tenantKey, key), item.tenantKey);
    const next = await fold(cur);
    return { outcome: 'dry-run', binding: next, changed: !cur || !sameDesiredState(cur, next), leftBindings };
  }
  const r = await upsertBinding(store, item.tenantKey, key, fold);
  return { outcome: r.changed ? kindOnChange : 'unchanged', binding: r.binding, changed: r.changed, leftBindings };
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
  // A long source name plus a GUID workspace id overflows 63 chars; a plain cut would give two
  // workspaces the SAME scan name, so when characters would be dropped reserve a hash of (binding, ws).
  const full = sanitizePurviewName(`${binding.purviewSourceName}-${workspaceId}`);
  if (full.length <= PURVIEW_NAME_MAX) return purviewName('scan', full, `${binding.id}|${workspaceId}`);
  const suffix = stableSuffix(`${binding.id}|${workspaceId}`);
  return purviewName('scan', `${full.slice(0, PURVIEW_NAME_MAX - suffix.length - 1)}-${suffix}`, `${binding.id}|${workspaceId}`);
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
  for (const s of binding.scanScopes.filter((x) => x.itemIds.some((i) => binding.itemTreatments[i] === 'S'))) wsScopes.set(s.workspaceId, [...(wsScopes.get(s.workspaceId) ?? []), s.scope]);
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
