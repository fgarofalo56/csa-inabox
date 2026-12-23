/**
 * Objects on the search service that lead to an index by another name: an
 * indexer's target, a skillset's projections, a knowledge base's sources.
 * A lookup that fails throws, so the caller does not go on.
 */
import { isLoomInternalIndex } from './loom-internal-indexes';
import { getIndexer } from './search-index-client';
import { getKnowledgeBase, listKnowledgeSources } from './aisearch-knowledge';

export async function indexerReachesInternalIndex(indexer: string, service?: string): Promise<boolean> {
  const def = await getIndexer(indexer, service);
  return isLoomInternalIndex(String(def?.targetIndexName || ''));
}

export function skillsetReachesInternalIndex(definition: any): boolean {
  const selectors = definition?.indexProjections?.selectors;
  return Array.isArray(selectors)
    && selectors.some((s: any) => isLoomInternalIndex(String(s?.targetIndexName || '')));
}

export async function sourcesReachInternalIndex(sourceNames: string[]): Promise<boolean> {
  const wanted = new Set(sourceNames);
  const all = await listKnowledgeSources();
  return all.some((s) => wanted.has(s.name) && isLoomInternalIndex(s.searchIndexName || ''));
}

export async function knowledgeBaseReachesInternalIndex(name: string): Promise<boolean> {
  const base = await getKnowledgeBase(name);
  if (!base) return false;
  const sources: string[] = (base.knowledgeSources || [])
    .map((k: any) => (typeof k === 'string' ? k : k?.name))
    .filter(Boolean);
  return sourcesReachInternalIndex(sources);
}
