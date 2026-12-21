/**
 * Cost-center service (W4-1): the entity rules of ADR-006 over ports. Routes and tests
 * both call it. Every write is audited (`apiplane.costcenter.<verb>`); an audit failure
 * is reported on the result and never turns a completed write into an error.
 */
import { randomSuffix } from '@/lib/util/random-id';
import { buildApiplaneAuditRecord } from '../audit';
import { codeKey, validateCode } from './code';
import {
  GENERAL_CODE, GENERAL_ID, SETTINGS_ID,
  type CcActor, type CcPrincipal, type CcResult, type CostCenterDeps, type CostCenterDoc,
  type CostCenterSettingsDoc, type PerPersonDefaults, type PooledQuota,
} from './types';

const fail = (status: number, code: string, error: string, reasons?: string[]): CcResult<never> => ({ ok: false, status, code, error, reasons });
const nowIso = (d: CostCenterDeps) => (d.now ? d.now() : new Date()).toISOString();

async function audit(d: CostCenterDeps, tenantId: string, a: CcActor, verb: string, target: string, prior: unknown, next: unknown): Promise<boolean> {
  try {
    await d.writeAudit(buildApiplaneAuditRecord({ tenantId, who: a.who, actorOid: a.oid, area: 'costcenter', verb, target, capability: a.capability, prior, next, now: d.now?.() }));
    return true;
  } catch {
    return false;
  }
}

export async function listCostCenters(d: CostCenterDeps, tenantId: string): Promise<CostCenterDoc[]> {
  return (await d.store.list(tenantId, 'costCenter')) as CostCenterDoc[];
}

/** Seeds the built-in `general` center and the tenant-default setting on first read. Idempotent. */
export async function ensureGeneral(d: CostCenterDeps, tenantId: string): Promise<{ centers: CostCenterDoc[]; settings: CostCenterSettingsDoc }> {
  let centers = await listCostCenters(d, tenantId);
  if (!centers.some((c) => c.id === GENERAL_ID)) {
    const t = nowIso(d);
    const general: CostCenterDoc = {
      id: GENERAL_ID, tenantId, docType: 'costCenter', code: GENERAL_CODE, name: 'General', builtIn: true,
      owners: [], members: [], keysAllowed: true, limits: { perPersonDefaults: {}, pooled: [] }, recheckPending: [],
      createdAt: t, createdBy: 'system', updatedAt: t,
    };
    await d.store.upsert(general);
    centers = [...centers, general];
  }
  let settings = (await d.store.get(tenantId, SETTINGS_ID)) as CostCenterSettingsDoc | undefined;
  if (!settings) {
    settings = { id: SETTINGS_ID, tenantId, docType: 'costCenterSettings', defaultCostCenterId: GENERAL_ID };
    await d.store.upsert(settings);
  }
  return { centers, settings };
}

export async function getCostCenter(d: CostCenterDeps, tenantId: string, id: string): Promise<CostCenterDoc | undefined> {
  const doc = await d.store.get(tenantId, id);
  return doc?.docType === 'costCenter' ? doc : undefined;
}

const isPrincipal = (p: unknown): p is CcPrincipal =>
  !!p && typeof p === 'object' && typeof (p as CcPrincipal).id === 'string' && (p as CcPrincipal).id.length > 0 && ((p as CcPrincipal).type === 'user' || (p as CcPrincipal).type === 'group');

const posInt = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n > 0;

export function validateLimits(limits: { perPersonDefaults?: PerPersonDefaults; pooled?: PooledQuota[] } | undefined): string | undefined {
  for (const [k, v] of Object.entries(limits?.perPersonDefaults ?? {})) {
    if (v !== undefined && !posInt(v)) return `perPersonDefaults.${k} must be a positive whole number`;
  }
  for (const p of limits?.pooled ?? []) {
    if (p.kind !== 'monthlyTokens' && p.kind !== 'monthlyCalls') return 'pooled quota kind must be monthlyTokens or monthlyCalls';
    if (!posInt(p.limit)) return 'pooled quota limit must be a positive whole number';
  }
  return undefined;
}

export interface CostCenterInput {
  code: string;
  name?: string;
  owners?: CcPrincipal[];
  members?: CcPrincipal[];
  keysAllowed?: boolean;
  limits?: { perPersonDefaults?: PerPersonDefaults; pooled?: PooledQuota[] };
  domainId?: string;
  workspaceId?: string;
}

export async function createCostCenter(d: CostCenterDeps, tenantId: string, actor: CcActor, input: CostCenterInput): Promise<CcResult<{ costCenter: CostCenterDoc; audited: boolean }>> {
  const bad = validateCode(input.code);
  if (bad) return fail(400, 'invalid_code', bad);
  const lim = validateLimits(input.limits);
  if (lim) return fail(400, 'invalid_limits', lim);
  if ([...(input.owners ?? []), ...(input.members ?? [])].some((p) => !isPrincipal(p))) {
    return fail(400, 'invalid_principal', 'owners and members need an id and a type of user or group');
  }
  const { centers } = await ensureGeneral(d, tenantId);
  if (centers.some((c) => codeKey(c.code) === codeKey(input.code))) {
    return fail(409, 'duplicate_code', `The code "${input.code}" is already used (codes are unique per tenant, ignoring case).`);
  }
  const t = nowIso(d);
  const doc: CostCenterDoc = {
    id: `cc-${randomSuffix(12)}`, tenantId, docType: 'costCenter', code: input.code, name: input.name?.trim() || input.code,
    owners: input.owners ?? [], members: input.members ?? [], keysAllowed: input.keysAllowed ?? true,
    limits: { perPersonDefaults: input.limits?.perPersonDefaults ?? {}, pooled: input.limits?.pooled ?? [] },
    ...(input.domainId ? { domainId: input.domainId } : {}), ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    recheckPending: [], createdAt: t, createdBy: actor.who, updatedAt: t,
  };
  await d.store.upsert(doc);
  const audited = await audit(d, tenantId, actor, 'create', doc.id, null, { code: doc.code, name: doc.name });
  return { ok: true, data: { costCenter: doc, audited } };
}

export interface CostCenterPatch {
  name?: string;
  owners?: CcPrincipal[];
  keysAllowed?: boolean;
  limits?: { perPersonDefaults?: PerPersonDefaults; pooled?: PooledQuota[] };
  domainId?: string | null;
}

/** `code` is immutable: a workspace rename must not change it (ADR-006 decision 2). `general` may be renamed. */
export async function updateCostCenter(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string, patch: CostCenterPatch): Promise<CcResult<{ costCenter: CostCenterDoc; audited: boolean }>> {
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  if (patch.name !== undefined && !patch.name.trim()) return fail(400, 'invalid_name', 'name cannot be empty');
  const lim = validateLimits(patch.limits);
  if (lim) return fail(400, 'invalid_limits', lim);
  if (patch.owners && patch.owners.some((p) => !isPrincipal(p))) return fail(400, 'invalid_principal', 'owners need an id and a type of user or group');
  const next: CostCenterDoc = {
    ...cur,
    name: patch.name?.trim() ?? cur.name,
    owners: patch.owners ?? cur.owners,
    keysAllowed: patch.keysAllowed ?? cur.keysAllowed,
    limits: patch.limits ? { perPersonDefaults: patch.limits.perPersonDefaults ?? cur.limits.perPersonDefaults, pooled: patch.limits.pooled ?? cur.limits.pooled } : cur.limits,
    domainId: patch.domainId === null ? undefined : (patch.domainId ?? cur.domainId),
    updatedAt: nowIso(d),
  };
  await d.store.upsert(next);
  const audited = await audit(d, tenantId, actor, 'update', id, { name: cur.name, keysAllowed: cur.keysAllowed }, { name: next.name, keysAllowed: next.keysAllowed });
  return { ok: true, data: { costCenter: next, audited } };
}

export async function setTenantDefault(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string): Promise<CcResult<{ defaultCostCenterId: string }>> {
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  const { settings } = await ensureGeneral(d, tenantId);
  await d.store.upsert({ ...settings, defaultCostCenterId: id });
  await audit(d, tenantId, actor, 'setdefault', id, settings.defaultCostCenterId, id);
  return { ok: true, data: { defaultCostCenterId: id } };
}

/**
 * Deletion blockers answer 409 with a machine reason: `builtIn` (the built-in `general`),
 * `tenantDefault`, `hasGrants`, `workspaceBound` (its workspace still exists).
 */
export async function deleteCostCenter(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string): Promise<CcResult<{ id: string }>> {
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  const reasons: string[] = [];
  if (cur.builtIn) reasons.push('builtIn');
  const { settings } = await ensureGeneral(d, tenantId);
  if (settings.defaultCostCenterId === id) reasons.push('tenantDefault');
  if ((await d.grants?.countForCostCenter(tenantId, id)) ?? 0) reasons.push('hasGrants');
  if (cur.workspaceId && d.workspaceExists && (await d.workspaceExists(cur.workspaceId))) reasons.push('workspaceBound');
  if (reasons.length > 0) {
    const text: Record<string, string> = {
      builtIn: 'The built-in General cost center cannot be deleted (it can be renamed).',
      tenantDefault: 'This is the tenant default cost center. Choose another default first.',
      hasGrants: 'Grants still charge this cost center. Move or revoke them first.',
      workspaceBound: 'This cost center belongs to a workspace that still exists. Delete the workspace instead.',
    };
    return fail(409, reasons[0]!, reasons.map((r) => text[r]).join(' '), reasons);
  }
  await d.store.remove(tenantId, id);
  await audit(d, tenantId, actor, 'delete', id, { code: cur.code }, null);
  return { ok: true, data: { id } };
}

export async function addMember(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string, member: CcPrincipal): Promise<CcResult<{ costCenter: CostCenterDoc }>> {
  if (!isPrincipal(member)) return fail(400, 'invalid_principal', 'A member needs an id and a type of user or group.');
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  if (cur.members.some((m) => m.id === member.id)) return { ok: true, data: { costCenter: cur } };
  const next = { ...cur, members: [...cur.members, member], recheckPending: cur.recheckPending.filter((r) => r.principalId !== member.id), updatedAt: nowIso(d) };
  await d.store.upsert(next);
  await audit(d, tenantId, actor, 'memberadd', id, null, { principalId: member.id });
  return { ok: true, data: { costCenter: next } };
}

export interface RevokeOutcome { revoked: number; pending: number; grantsAvailable: boolean }

async function revokeFor(d: CostCenterDeps, tenantId: string, ccId: string, principalId: string, reason: string): Promise<{ revoked: number; locked: number; available: boolean }> {
  if (!d.grants) return { revoked: 0, locked: 0, available: false };
  try {
    const r = await d.grants.revokeForMember(tenantId, ccId, principalId, reason);
    return { ...r, available: true };
  } catch {
    // A revoke that cannot run is NOT a revoke that succeeded: it stays pending until rechecked.
    return { revoked: 0, locked: 1, available: true };
  }
}

/** Removing a member revokes the grants that relied on it; a revoke waiting on a lock shows Recheck pending. */
export async function removeMember(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string, principalId: string): Promise<CcResult<{ costCenter: CostCenterDoc; revoke: RevokeOutcome }>> {
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  if (!cur.members.some((m) => m.id === principalId)) return fail(404, 'not_a_member', 'That principal is not a member.');
  const r = await revokeFor(d, tenantId, id, principalId, `Removed from cost center ${cur.code}`);
  const pending = r.locked > 0
    ? [...cur.recheckPending.filter((e) => e.principalId !== principalId), { principalId, since: nowIso(d), reason: `${r.locked} grant(s) wait on a lock; use Check grants again.` }]
    : cur.recheckPending.filter((e) => e.principalId !== principalId);
  const next = { ...cur, members: cur.members.filter((m) => m.id !== principalId), recheckPending: pending, updatedAt: nowIso(d) };
  await d.store.upsert(next);
  await audit(d, tenantId, actor, 'memberremove', id, { principalId }, { revoked: r.revoked, pending: r.locked });
  return { ok: true, data: { costCenter: next, revoke: { revoked: r.revoked, pending: r.locked, grantsAvailable: r.available } } };
}

/** "Check grants again": retries every pending revoke; entries clear only when nothing is locked any more. */
export async function recheckGrants(d: CostCenterDeps, tenantId: string, actor: CcActor, id: string): Promise<CcResult<{ costCenter: CostCenterDoc; stillPending: number }>> {
  const cur = await getCostCenter(d, tenantId, id);
  if (!cur) return fail(404, 'not_found', 'Cost center not found.');
  const still: typeof cur.recheckPending = [];
  for (const e of cur.recheckPending) {
    const r = await revokeFor(d, tenantId, id, e.principalId, `Recheck after removal from cost center ${cur.code}`);
    if (r.locked > 0) still.push(e);
  }
  const next = { ...cur, recheckPending: still, updatedAt: nowIso(d) };
  await d.store.upsert(next);
  await audit(d, tenantId, actor, 'recheck', id, { pending: cur.recheckPending.length }, { pending: still.length });
  return { ok: true, data: { costCenter: next, stillPending: still.length } };
}
