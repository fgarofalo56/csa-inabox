/**
 * The search index names CSA Loom builds for itself. A leaf module, so the
 * owners and the vector surfaces read one list.
 */

export const LOOM_DOCS_INDEX = 'loom-docs';
export const LOOM_ITEMS_INDEX = 'loom-items';
export const LOOM_GOVERNANCE_ITEMS_INDEX = 'loom-governance-items';
export const LOOM_DATA_PRODUCTS_INDEX = 'loom-data-products';
export const LOOM_OBJECT_INSTANCES_INDEX = 'loom-object-instances';

export function copilotMemoryIndexName(): string {
  return process.env.LOOM_COPILOT_MEMORY_VEC_INDEX || 'copilot-memory-vec';
}

/** True when `name` is one of Loom's own, in any casing or padding. */
export function isLoomInternalIndex(name: string): boolean {
  const wanted = name.trim().toLowerCase();
  return [
    LOOM_DOCS_INDEX,
    LOOM_ITEMS_INDEX,
    LOOM_GOVERNANCE_ITEMS_INDEX,
    LOOM_DATA_PRODUCTS_INDEX,
    LOOM_OBJECT_INSTANCES_INDEX,
    copilotMemoryIndexName(),
  ].some((own) => own.toLowerCase() === wanted);
}

export const LOOM_INTERNAL_INDEX_REFUSAL =
  'That name is an index CSA Loom builds for itself. Choose another index, table or collection name.';
