/**
 * The one check every grounding path makes before it searches or embeds against
 * an AI Search index: resolve the name (an index, or an alias of one), refuse
 * the indexes Loom builds for itself, then apply the admin-approved list.
 *
 * Callers search the RESOLVED name that is returned, so an alias repointed
 * after the check does not change what is read.
 */
import { getSession } from '@/lib/auth/session';
import { getIndex, listAliases, resolveServiceName } from './search-index-client';
import { getKnowledgeBase, listKnowledgeSources } from './aisearch-knowledge';
import { isLoomInternalIndex, LOOM_INTERNAL_INDEX_REFUSAL } from './loom-internal-indexes';
import { isApproved, readApprovalList, recordIndexUse, type ApprovalList } from './search-index-approvals-store';
import { findReadableSourceOfIndex } from './search-index-own-source';

export type GroundingPath =
  | 'data-agent' | 'agent-schema' | 'agent-objects' | 'chat' | 'copilot-tool' | 'agent-source' | 'picker';

export type IndexApproval = 'approved' | 'own-source' | 'report-only';

export type IndexRefusalCode = 'loom_internal_index' | 'index_not_approved' | 'index_not_found' | 'approval_unavailable';

export interface IndexRefusal { ok: false; code: IndexRefusalCode; message: string }

export type IndexCheck =
  | { ok: true; index: string; definition: any; approval: IndexApproval }
  | IndexRefusal;

export interface IndexCheckRequest {
  name: string;
  via: GroundingPath;
  /** The user who is asking; the request session's user when omitted. */
  userOid?: string;
  itemId?: string;
  /** False for a status lookup that is not a use of the index. */
  record?: boolean;
}

export function indexNotApprovedMessage(name: string): string {
  return `Index ${name} is not approved for agents. Ask a tenant admin to approve it.`;
}

function refuse(code: IndexRefusalCode, message: string): IndexRefusal {
  return { ok: false, code, message };
}

const internal = () => refuse('loom_internal_index', LOOM_INTERNAL_INDEX_REFUSAL);

function askerOid(explicit?: string): string {
  if (explicit) return explicit;
  try { return getSession()?.claims.oid || ''; } catch { return ''; }
}

/** The alias's target, or null when there is no such alias. Throws when that cannot be told. */
async function aliasTarget(name: string): Promise<string | null> {
  try {
    const hit = (await listAliases()).find((a) => a.name.toLowerCase() === name.toLowerCase());
    return hit?.indexes?.[0] || null;
  } catch (e: any) {
    // A service whose API version has no aliases has none to follow.
    if (e?.status === 404 || (e?.status === 400 && /api-version/i.test(e?.message || ''))) return null;
    throw e;
  }
}

async function definitionOf(name: string): Promise<any | null> {
  try {
    return await getIndex(name);
  } catch (e: any) {
    // 400: not a name the service can hold, so it holds no such index.
    if (e?.status === 400) return null;
    throw e;
  }
}

async function resolveIndex(name: string): Promise<{ index: string; definition: any } | null> {
  const direct = await definitionOf(name);
  if (direct) return { index: String(direct.name || name), definition: direct };
  const target = await aliasTarget(name);
  if (!target) return null;
  // An internal target is reported as such whether or not it can be read.
  if (isLoomInternalIndex(target)) return { index: target, definition: null };
  const definition = await definitionOf(target);
  return definition ? { index: target, definition } : null;
}

export async function checkSearchIndex(req: IndexCheckRequest): Promise<IndexCheck> {
  const name = String(req.name || '').trim();
  if (isLoomInternalIndex(name)) return internal();

  let resolved: { index: string; definition: any } | null;
  try {
    resolved = await resolveIndex(name);
  } catch (e: any) {
    return refuse('approval_unavailable',
      `Loom could not look up index ${name} on the search service, so it was not searched: ${String(e?.message || e).slice(0, 200)}`);
  }
  if (!resolved) return refuse('index_not_found', `AI Search index "${name}" was not found on the service.`);
  if (isLoomInternalIndex(resolved.index)) return internal();

  let list: ApprovalList;
  try {
    list = await readApprovalList();
  } catch (e: any) {
    console.warn('[search-index-gate] approved list unreadable', e?.message || e);
    return refuse('approval_unavailable',
      `Loom could not read the list of approved search indexes, so index ${name} was not searched. Try again; if it continues, ask a tenant admin.`);
  }

  const { index, definition } = resolved;
  const allowed = (approval: IndexApproval): IndexCheck => ({ ok: true, index, definition, approval });
  const service = resolveServiceName();
  if (isApproved(list, service, index)) return allowed('approved');

  const userOid = askerOid(req.userOid);
  if (await findReadableSourceOfIndex(index, userOid)) return allowed('own-source');

  if (req.record !== false) {
    await recordIndexUse({
      service, index, via: req.via, itemId: req.itemId, userOid: userOid || undefined, refused: list.enforced,
    });
  }
  return list.enforced
    ? refuse('index_not_approved', indexNotApprovedMessage(name))
    : allowed('report-only');
}

/**
 * The same check for every index a knowledge base composes. A source whose
 * index cannot be named is refused once the list is enforced.
 */
export async function checkKnowledgeBase(
  name: string,
  opts: { userOid?: string },
): Promise<{ ok: true } | IndexRefusal> {
  const base = await getKnowledgeBase(name);
  if (!base) return { ok: true };
  const wanted: string[] = (base.knowledgeSources || [])
    .map((k: any) => (typeof k === 'string' ? k : k?.name))
    .filter(Boolean);
  const all = await listKnowledgeSources();
  for (const source of wanted) {
    const index = all.find((s) => s.name === source)?.searchIndexName;
    if (index) {
      const check = await checkSearchIndex({ name: index, via: 'copilot-tool', userOid: opts.userOid });
      if (!check.ok) return check;
      continue;
    }
    let enforced: boolean;
    try {
      enforced = (await readApprovalList()).enforced;
    } catch {
      return refuse('approval_unavailable',
        `Loom could not read the list of approved search indexes, so knowledge base ${name} was not searched.`);
    }
    if (enforced) {
      return refuse('index_not_approved',
        `Knowledge base ${name} uses source ${source}, which has no index a tenant admin can approve. It was not searched.`);
    }
  }
  return { ok: true };
}
