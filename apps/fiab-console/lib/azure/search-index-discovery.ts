/**
 * What the "AI Search indexes" admin page shows: the live indexes (minus the
 * ones Loom builds for itself), which are approved, and which are in use
 * without an approval, with the items and owners using them.
 *
 * Every read is reported on its own. A part that failed lands in `incomplete`,
 * so the page never turns a failed scan into "nothing is in use".
 */
import { copilotConfigContainer, itemsContainer } from './cosmos-client';
import { listAliases, listIndexes, resolveServiceName, searchConfigGate } from './search-index-client';
import { listKnowledgeBases, listKnowledgeSources } from './aisearch-knowledge';
import { isLoomInternalIndex } from './loom-internal-indexes';
import { readApprovalList, readIndexUse, type ApprovedIndex } from './search-index-approvals-store';
import { sourceCandidatesOfIndex } from './search-index-own-source';

export interface IndexUser {
  /** 'data-agent', 'agent-flow', 'knowledge-base', 'copilot-settings', or a recorded path. */
  kind: string;
  name: string;
  itemId?: string;
  owner?: string;
  lastSeenAt?: string;
}

export interface IndexRow {
  name: string;
  /** False when something names it but the service does not list it. */
  live: boolean;
  approval: ApprovedIndex | null;
  users: IndexUser[];
  /** The item index-my-data built it from; its readers may use it without an approval. */
  builtFrom?: { id: string; name: string; itemType: string };
  /** An item whose id the index name carries, but not under its current name (renamed). */
  formerSource?: { id: string; name: string; itemType: string };
}

/** An agent that searches with its own configuration: the list does not govern it. */
export interface OutsideAgent {
  how: 'hosted agent app' | 'published to Azure AI Foundry' | 'published to Microsoft 365 Copilot';
  name: string;
  itemId: string;
  itemType: string;
  owner?: string;
}

export interface IndexInventory {
  service: string;
  enforced: boolean;
  enforcedBy?: string;
  enforcedAt?: string;
  indexes: IndexRow[];
  /** Hosted and published agents found. */
  outside: OutsideAgent[];
  /** What could not be read. Empty means the scan is complete. */
  incomplete: string[];
  missing?: string;
}

interface Reference extends IndexUser { index: string }

const ITEM_QUERY = 'SELECT c.id, c.itemType, c.displayName, c.createdBy, c.state.sources AS sources, '
  + 'c.state.publishedSnapshot.sources AS published, c.state.tools AS tools FROM c '
  + "WHERE EXISTS(SELECT VALUE s FROM s IN c.state.sources WHERE s.type = 'ai-search') "
  + "OR EXISTS(SELECT VALUE p FROM p IN c.state.publishedSnapshot.sources WHERE p.type = 'ai-search') "
  + "OR EXISTS(SELECT VALUE t FROM t IN c.state.tools WHERE t.kind IN ('search-index', 'knowledge-base'))";

/** The index names one item grounds on, read the way the runtime reads them. */
export function indexNamesOfItem(row: { sources?: unknown; published?: unknown; tools?: unknown }): string[] {
  const names: string[] = [];
  for (const list of [row.sources, row.published]) {
    for (const s of Array.isArray(list) ? (list as any[]) : []) {
      if (s?.type !== 'ai-search') continue;
      const name = String(s.name || String(s.tables || '').split(',')[0] || '').trim();
      if (name) names.push(name);
    }
  }
  for (const t of Array.isArray(row.tools) ? (row.tools as any[]) : []) {
    if (t?.kind !== 'search-index' && t?.kind !== 'knowledge-base') continue;
    const name = String(t.itemName || t.itemId || '').trim();
    if (name) names.push(name);
  }
  return [...new Set(names)];
}

async function itemReferences(): Promise<Reference[]> {
  const items = await itemsContainer();
  const { resources } = await items.items.query<any>({ query: ITEM_QUERY }).fetchAll();
  return (resources || []).flatMap((row: any) => indexNamesOfItem(row).map((index) => ({
    index, kind: row.itemType, name: row.displayName || row.id, itemId: row.id, owner: row.createdBy,
  })));
}

const OUTSIDE_QUERY = 'SELECT c.id, c.itemType, c.displayName, c.createdBy, c.state.sources AS sources, '
  + 'c.state.publishedSnapshot.sources AS published, c.state.foundryAgentId AS foundryAgentId, '
  + 'IS_DEFINED(c.state.m365Copilot) AS m365 FROM c '
  + "WHERE EXISTS(SELECT VALUE s FROM s IN c.state.sources WHERE s.type = 'agent') "
  + "OR EXISTS(SELECT VALUE p FROM p IN c.state.publishedSnapshot.sources WHERE p.type = 'agent') "
  + 'OR IS_DEFINED(c.state.foundryAgentId) OR IS_DEFINED(c.state.m365Copilot)';

async function outsideAgents(): Promise<OutsideAgent[]> {
  const items = await itemsContainer();
  const { resources } = await items.items.query<any>({ query: OUTSIDE_QUERY }).fetchAll();
  return (resources || []).flatMap((row: any) => {
    const hosted = [row.sources, row.published]
      .some((l) => Array.isArray(l) && l.some((s: any) => s?.type === 'agent'));
    const how: OutsideAgent['how'][] = [
      ...(hosted ? ['hosted agent app' as const] : []),
      ...(row.foundryAgentId ? ['published to Azure AI Foundry' as const] : []),
      ...(row.m365 ? ['published to Microsoft 365 Copilot' as const] : []),
    ];
    return how.map((h) => ({
      how: h, name: row.displayName || row.id, itemId: row.id, itemType: row.itemType, owner: row.createdBy,
    }));
  });
}

async function knowledgeReferences(): Promise<Reference[]> {
  const [bases, sources] = await Promise.all([listKnowledgeBases(), listKnowledgeSources()]);
  const indexOf = new Map(sources.map((s) => [s.name, s.searchIndexName || '']));
  return bases.flatMap((b: any) => (b.knowledgeSources || []).flatMap((k: any) => {
    const index = indexOf.get(typeof k === 'string' ? k : k?.name);
    return index ? [{ index, kind: 'knowledge-base', name: b.name }] : [];
  }));
}

/** Every saved "grounding index" setting; the documents are not keyed by one tenant id. */
async function settingsReferences(): Promise<Reference[]> {
  const c = await copilotConfigContainer();
  const { resources } = await c.items
    .query<{ groundingIndex?: string; owner?: string }>({
      query: 'SELECT c.groundingSearchIndex AS groundingIndex, c.updatedBy AS owner FROM c WHERE IS_DEFINED(c.groundingSearchIndex)',
    })
    .fetchAll();
  return (resources || [])
    .filter((r) => !!r.groundingIndex)
    .map((r) => ({ index: r.groundingIndex!, kind: 'copilot-settings', name: 'Copilot & Agents settings', owner: r.owner }));
}

export async function searchIndexInventory(): Promise<IndexInventory> {
  const incomplete: string[] = [];
  const attempt = async <T>(what: string, read: () => Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await read();
    } catch (e: any) {
      console.warn(`[search-index-discovery] ${what} failed`, e?.message || e);
      incomplete.push(what);
      return otherwise;
    }
  };

  // The approvals themselves are not optional: without them every row would lie.
  const list = await readApprovalList();
  const gate = searchConfigGate();
  const service = gate ? '' : resolveServiceName();

  const [live, aliases, fromItems, fromKnowledge, settings, used, outside] = await Promise.all([
    gate ? Promise.resolve([]) : attempt('the list of indexes on the search service', () => listIndexes(), []),
    gate ? Promise.resolve([]) : attempt('index aliases', () => listAliases().catch((e: any) => {
      if (e?.status === 404 || (e?.status === 400 && /api-version/i.test(e?.message || ''))) return [];
      throw e;
    }), []),
    attempt('data agents and agent flows', itemReferences, [] as Reference[]),
    gate ? Promise.resolve([] as Reference[]) : attempt('knowledge bases', knowledgeReferences, [] as Reference[]),
    attempt('Copilot & Agents settings', settingsReferences, [] as Reference[]),
    attempt('recorded use', readIndexUse, []),
    attempt('hosted and published agents', outsideAgents, [] as OutsideAgent[]),
  ]);

  const target = new Map(aliases.map((a) => [a.name.toLowerCase(), a.indexes[0] || a.name]));
  const resolve = (name: string) => target.get(name.toLowerCase()) || name;

  const rows = new Map<string, IndexRow>();
  const row = (name: string): IndexRow | null => {
    const index = resolve(name);
    if (isLoomInternalIndex(index)) return null;
    const key = index.toLowerCase();
    let r = rows.get(key);
    if (!r) {
      r = { name: index, live: false, approval: null, users: [] };
      rows.set(key, r);
    }
    return r;
  };

  for (const i of live) { const r = row(i.name); if (r) r.live = true; }
  for (const a of list.approved) {
    if (a.service.toLowerCase() !== service.toLowerCase()) continue;
    const r = row(a.index);
    if (r) r.approval = a;
  }
  const references: Reference[] = [
    ...fromItems,
    ...fromKnowledge,
    ...settings,
  ];
  for (const { index, ...user } of references) row(index)?.users.push(user);
  for (const u of used) {
    if (u.service.toLowerCase() !== service.toLowerCase()) continue;
    const r = row(u.index);
    if (!r) continue;
    const known = u.itemId && r.users.find((x) => x.itemId === u.itemId);
    if (known) known.lastSeenAt = u.lastSeenAt;
    else r.users.push({ kind: u.via, name: u.itemId || 'Recorded use', itemId: u.itemId, owner: u.userOid, lastSeenAt: u.lastSeenAt });
  }

  await Promise.all([...rows.values()].map(async (r) => {
    if (!r.live || r.approval) return;
    const found = await attempt(`the source item of ${r.name}`, () => sourceCandidatesOfIndex(r.name), []);
    if (!found.length) return;
    const { isIndexNameOfSource } = await import('./index-my-data-plan');
    // The gate's own rule: an id fragment alone gives nobody access.
    const own = found.find((i) => isIndexNameOfSource(r.name, i.itemType as any, i.displayName, i.id));
    const item = own ?? found[0];
    const ref = { id: item.id, name: item.displayName, itemType: item.itemType };
    if (own) r.builtFrom = ref;
    else r.formerSource = ref;
  }));

  return {
    service,
    enforced: list.enforced,
    enforcedBy: list.enforcedBy,
    enforcedAt: list.enforcedAt,
    indexes: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)),
    outside,
    incomplete,
    ...(gate ? { missing: gate.missing } : {}),
  };
}
