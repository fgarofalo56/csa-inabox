/**
 * Which AI Search indexes a tenant admin has approved for agents and chat.
 *
 * Two documents per tenant in the Cosmos `tenant-settings` container
 * (partition key /tenantId): the approval list with its enforce switch, and a
 * log of unapproved use. The log is separate so that recording use never
 * contends with an admin's approval.
 *
 * Every reader and writer takes the partition from {@link approvalScopeId}, so
 * an approval written by an admin is the one a chat by another user reads.
 */
import { tenantSettingsContainer } from '@/lib/azure/cosmos-client';
import { getSession } from '@/lib/auth/session';

export interface ApprovedIndex {
  service: string;
  index: string;
  approvedBy: string;
  approvedByName?: string;
  approvedAt: string;
}

export interface ApprovalList {
  /** False until an admin clicks Enforce: unapproved use is recorded, not refused. */
  enforced: boolean;
  enforcedBy?: string;
  enforcedAt?: string;
  approved: ApprovedIndex[];
}

export interface IndexUse {
  service: string;
  index: string;
  /** Which grounding path used it. */
  via: string;
  itemId?: string;
  userOid?: string;
  lastSeenAt: string;
  /** True when the use was refused (enforced mode). */
  refused: boolean;
}

interface ApprovalDoc extends ApprovalList { id: string; tenantId: string; kind: string; updatedAt: string; _etag?: string }
interface UseDoc { id: string; tenantId: string; kind: string; entries: IndexUse[]; updatedAt: string; _etag?: string }

const MAX_USE_ENTRIES = 500;
const RECORD_EVERY_MS = 5 * 60_000;

/**
 * The one tenant scope for both documents. It is the deployment's Entra tenant,
 * never a user's object id. The session tenant is used only when the deployment
 * names none.
 */
export function approvalScopeId(): string {
  const deployment = (process.env.AZURE_TENANT_ID || process.env.LOOM_TENANT_ID || '').trim();
  if (deployment) return deployment;
  try {
    const tid = getSession()?.claims.tid;
    if (tid) return tid;
  } catch { /* no request scope */ }
  return 'deployment';
}

const listId = (scope: string) => `approved-search-indexes:${scope}`;
const useId = (scope: string) => `search-index-use:${scope}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function readDoc<T>(id: string, scope: string): Promise<T | null> {
  const c = await tenantSettingsContainer();
  try {
    const { resource } = await c.item(id, scope).read();
    return (resource as T | undefined) ?? null;
  } catch (e: any) {
    if (e?.code === 404) return null;
    throw e;
  }
}

/** Replace under the etag (or create), retrying when another writer got there first. */
async function mutate<T extends { id: string; _etag?: string }>(
  id: string,
  scope: string,
  next: (current: T | null) => T,
): Promise<T> {
  const c = await tenantSettingsContainer();
  for (let attempt = 0; ; attempt += 1) {
    const current = await readDoc<T>(id, scope);
    const doc = next(current);
    try {
      if (current?._etag) {
        await c.item(id, scope).replace(doc, { accessCondition: { type: 'IfMatch', condition: current._etag } });
      } else {
        await c.items.create(doc);
      }
      return doc;
    } catch (e: any) {
      if ((e?.code === 412 || e?.code === 409) && attempt < 4) continue;
      throw e;
    }
  }
}

function toList(doc: ApprovalDoc | null): ApprovalList {
  return {
    enforced: doc?.enforced === true,
    enforcedBy: doc?.enforcedBy,
    enforcedAt: doc?.enforcedAt,
    approved: Array.isArray(doc?.approved) ? doc.approved : [],
  };
}

/** Throws when the list cannot be read. A list that was never written is empty and report-only. */
export async function readApprovalList(): Promise<ApprovalList> {
  const scope = approvalScopeId();
  return toList(await readDoc<ApprovalDoc>(listId(scope), scope));
}

export function isApproved(list: ApprovalList, service: string, index: string): boolean {
  return list.approved.some((a) => same(a.index, index) && same(a.service, service));
}

async function updateList(change: (list: ApprovalList) => ApprovalList): Promise<ApprovalList> {
  const scope = approvalScopeId();
  const doc = await mutate<ApprovalDoc>(listId(scope), scope, (current) => ({
    id: listId(scope),
    tenantId: scope,
    kind: 'approved-search-indexes',
    updatedAt: new Date().toISOString(),
    ...change(toList(current)),
  }));
  return toList(doc);
}

export function approveIndex(entry: ApprovedIndex): Promise<ApprovalList> {
  return updateList((list) => ({
    ...list,
    approved: isApproved(list, entry.service, entry.index) ? list.approved : [...list.approved, entry],
  }));
}

export function removeApproval(service: string, index: string): Promise<ApprovalList> {
  return updateList((list) => ({
    ...list,
    approved: list.approved.filter((a) => !(same(a.index, index) && same(a.service, service))),
  }));
}

export function setEnforced(enforced: boolean, byOid: string): Promise<ApprovalList> {
  return updateList((list) => ({ ...list, enforced, enforcedBy: byOid, enforcedAt: new Date().toISOString() }));
}

const recorded = new Map<string, number>();

/** Best effort: a failure to record never changes what the caller does next. */
export async function recordIndexUse(use: Omit<IndexUse, 'lastSeenAt'>): Promise<void> {
  const scope = approvalScopeId();
  const key = [scope, use.service, use.index, use.via, use.itemId || '', use.refused].join('|').toLowerCase();
  const now = Date.now();
  if (now - (recorded.get(key) ?? 0) < RECORD_EVERY_MS) return;
  try {
    await mutate<UseDoc>(useId(scope), scope, (current) => {
      const others = (current?.entries || []).filter((e) => !(
        same(e.service, use.service) && same(e.index, use.index) && e.via === use.via && (e.itemId || '') === (use.itemId || '')
      ));
      return {
        id: useId(scope),
        tenantId: scope,
        kind: 'search-index-use',
        updatedAt: new Date(now).toISOString(),
        entries: [{ ...use, lastSeenAt: new Date(now).toISOString() }, ...others].slice(0, MAX_USE_ENTRIES),
      };
    });
    recorded.set(key, now);
  } catch (e) {
    console.warn('[search-index-approvals] could not record index use', (e as Error)?.message || e);
  }
}

export async function readIndexUse(): Promise<IndexUse[]> {
  const scope = approvalScopeId();
  const doc = await readDoc<UseDoc>(useId(scope), scope);
  return Array.isArray(doc?.entries) ? doc.entries : [];
}

/** Test seam: forget what was recently recorded. */
export function resetIndexUseThrottle(): void {
  recorded.clear();
}
