/**
 * Index-my-estate wizard — SERVER-SIDE plan resolution (AIF-3).
 *
 * Shared by the `prepare` (preview) and `run` (orchestrate) routes so BOTH derive
 * the connection, embedding target, artifact names, and honest gates from the
 * SAME live-estate resolution — the client never supplies the storage ResourceId
 * or embedding endpoint (security: those are resolved server-side from the item's
 * provisioned Azure coordinates, per no-vaporware.md).
 *
 * Fabric-free: a lakehouse resolves to the internal DLZ ADLS Gen2 root (no
 * OneLake / Fabric workspace). Real backend only.
 */
import { loadOwnedItem } from '@/app/api/items/_lib/item-crud';
import { lakehouseStorageWithheldFields, resolveLakehouseStorage } from './lakehouse-abfss';
import { discoverResourceCoordsByName } from './resource-graph-coords';
import { resolveAoaiTarget } from './copilot-orchestrator';
import { getIndex, isSearchConfigured } from './search-index-client';
import {
  sourceSupport,
  deriveArtifactNames,
  uncutArtifactNames,
  itemIdFragment,
  parseAbfss,
  storageAccountResourceId,
  embeddingDimensions,
  buildFieldMappingTable,
  type IndexableSourceType,
  type SourceColumn,
  type ArtifactNames,
  type SourceSupport,
} from './index-my-data';

export interface EmbeddingTarget {
  resourceUri: string;
  deploymentId: string;
  modelName: string;
  dimensions: number;
}

export interface ResolvedConnection {
  container: string;
  account: string;
  root: string;
  abfss: string;
  storageResourceId: string;
}

export interface IndexPlan {
  ok: boolean;
  /** Set when the item can't be loaded / accessed. */
  notFound?: boolean;
  sourceType: IndexableSourceType;
  itemId: string;
  itemName: string;
  support: SourceSupport;
  names: ArtifactNames;
  /** Whether the search service holds an index under `names`; null when the lookup failed. */
  indexExists: boolean | null;
  embedding: EmbeddingTarget | null;
  embeddingGate: string | null;
  searchConfigured: boolean;
  connection: ResolvedConnection | null;
  connectionGate: string | null;
  /** A page that resolves `connectionGate`, when there is one (a lakehouse sharing its storage root). */
  connectionGateHref: string | null;
  tableChoices: string[];
  columns: SourceColumn[];
  fieldMapping: ReturnType<typeof buildFieldMappingTable>;
}

/** Best-effort parse of a lakehouse Delta table's columns from stored DDL/schema. */
export function parseDeltaColumns(t: any): SourceColumn[] {
  if (!t) return [];
  const sch = t.schema;
  if (Array.isArray(sch)) {
    return sch
      .map((c: any) => ({ name: String(c?.name ?? c?.column ?? ''), type: String(c?.type ?? c?.dataType ?? 'string') }))
      .filter((c) => c.name);
  }
  if (typeof sch === 'string' && sch.trim().startsWith('[')) {
    try {
      const arr = JSON.parse(sch);
      if (Array.isArray(arr)) {
        return arr
          .map((c: any) => ({ name: String(c?.name ?? ''), type: String(c?.type ?? 'string') }))
          .filter((c) => c.name);
      }
    } catch { /* fall through */ }
  }
  const ddl = typeof t.ddl === 'string' ? t.ddl : '';
  const paren = ddl.slice(ddl.indexOf('(') + 1, ddl.lastIndexOf(')'));
  if (!paren) return [];
  return paren
    .split(',')
    .map((frag: string) => frag.trim())
    .filter(Boolean)
    .map((frag: string) => {
      const m = /^[`"\[]?([A-Za-z0-9_ ]+?)[`"\]]?\s+([A-Za-z0-9_()]+)/.exec(frag);
      return m ? { name: m[1].trim(), type: m[2].trim() } : null;
    })
    .filter((c: SourceColumn | null): c is SourceColumn => !!c && !!c.name);
}

/**
 * True when `indexName` is the name index-my-data derives from a source item the
 * caller can open. Nothing else records who an index belongs to.
 */
export async function isIndexOfOwnSource(
  indexName: string,
  sourceType: unknown,
  itemId: unknown,
  tenantId: string,
): Promise<boolean> {
  if (sourceType !== 'lakehouse' && sourceType !== 'warehouse' && sourceType !== 'kql-database') return false;
  if (typeof itemId !== 'string' || !itemId) return false;
  const item = await loadOwnedItem(itemId, sourceType, tenantId, { allowReadRoles: true });
  if (!item) return false;
  return isIndexNameOfSource(indexName, sourceType, item.displayName, item.id);
}

/**
 * The name half of {@link isIndexOfOwnSource}: would this item, under its
 * current name, have `indexName`? The admin page asks this too, so that it never
 * promises an access the gate refuses.
 */
export function isIndexNameOfSource(
  indexName: string,
  sourceType: IndexableSourceType,
  displayName: string | undefined,
  itemId: string,
): boolean {
  const name = displayName || sourceType;
  if (deriveArtifactNames(sourceType, name, itemId).indexName === indexName) return true;
  return ownUncutNames(sourceType, name, itemId)?.indexName === indexName;
}

/**
 * The uncut names, or null when they have lost the id fragment: two items with
 * the same long name would share them, so neither can be shown to own them.
 */
function ownUncutNames(sourceType: IndexableSourceType, itemName: string, itemId: string): ArtifactNames | null {
  const names = uncutArtifactNames(sourceType, itemName, itemId);
  return names.indexName.endsWith(`-${itemIdFragment(itemId)}`) ? names : null;
}

/**
 * The pipeline names for an item, and whether its index exists. Looks under the
 * uncut name too, so a long-named item keeps the pipeline it has.
 */
async function locateArtifacts(
  sourceType: IndexableSourceType,
  itemName: string,
  itemId: string,
): Promise<{ names: ArtifactNames; indexExists: boolean | null }> {
  const names = deriveArtifactNames(sourceType, itemName, itemId);
  if (!isSearchConfigured()) return { names, indexExists: false };
  try {
    if (await getIndex(names.indexName)) return { names, indexExists: true };
    const uncut = ownUncutNames(sourceType, itemName, itemId);
    if (uncut && uncut.indexName !== names.indexName && await getIndex(uncut.indexName)) return { names: uncut, indexExists: true };
  } catch {
    return { names, indexExists: null };
  }
  return { names, indexExists: false };
}

/**
 * Resolve the full plan for a source item. Never throws for an expected gate —
 * it returns the gate string on `embeddingGate` / `connectionGate` so the UI can
 * surface the honest MessageBar. Throws only on an unexpected backend fault.
 */
export async function resolveIndexPlan(opts: {
  sourceType: IndexableSourceType;
  itemId: string;
  tenantId: string;
}): Promise<IndexPlan> {
  const { sourceType, itemId, tenantId } = opts;

  const item = await loadOwnedItem(itemId, sourceType, tenantId, { allowReadRoles: true });
  const support = sourceSupport(sourceType);
  const { names, indexExists } = item
    ? await locateArtifacts(sourceType, item.displayName || sourceType, item.id)
    : { names: deriveArtifactNames(sourceType, sourceType, itemId), indexExists: false };
  const base: IndexPlan = {
    ok: !!item,
    notFound: !item,
    sourceType,
    itemId,
    itemName: item?.displayName || sourceType,
    support,
    names,
    indexExists,
    embedding: null,
    embeddingGate: null,
    searchConfigured: isSearchConfigured(),
    connection: null,
    connectionGate: null,
    connectionGateHref: null,
    tableChoices: [],
    columns: [],
    fieldMapping: [],
  };
  if (!item) return base;

  // Embedding target (Foundry AOAI).
  try {
    const target = await resolveAoaiTarget(null);
    const deploymentId = process.env.LOOM_AOAI_EMBED_DEPLOYMENT || 'text-embedding-3-large';
    const modelName = deploymentId;
    base.embedding = { resourceUri: target.endpoint, deploymentId, modelName, dimensions: embeddingDimensions(modelName) };
  } catch (e: any) {
    base.embeddingGate =
      (e?.message ? String(e.message) : String(e)) ||
      'Azure OpenAI is not configured. Set LOOM_AOAI_ENDPOINT + LOOM_AOAI_EMBED_DEPLOYMENT (a text-embedding-3-* deployment on the Foundry hub).';
  }

  if (sourceType === 'lakehouse') {
    const storage = await resolveLakehouseStorage(itemId, item.workspaceId);
    const resolved = storage.ok ? storage.bound : null;
    const withheld = storage.ok ? null : lakehouseStorageWithheldFields(storage.reason);
    if (withheld) {
      // The location exists but is withheld: say why, not "not provisioned".
      base.connectionGate = withheld.error;
      base.connectionGateHref = withheld.fixHref ?? null;
    } else if (!resolved) {
      base.connectionGate =
        'No ADLS Gen2 path resolved for this lakehouse yet. It resolves once the lakehouse is provisioned and ' +
        'requires the internal Data Landing Zone storage to be configured — set LOOM_LANDING_URL (and/or ' +
        'LOOM_BRONZE_URL / LOOM_SILVER_URL / LOOM_GOLD_URL) to the DLZ ADLS Gen2 container URLs the DLZ bicep emits.';
    } else {
      const parts = parseAbfss(resolved.abfss) || { account: '', container: resolved.container, root: resolved.root };
      let sub = process.env.LOOM_SUBSCRIPTION_ID || '';
      let rg = process.env.LOOM_DLZ_RG || '';
      if (parts.account) {
        const coords = await discoverResourceCoordsByName({
          resourceType: 'Microsoft.Storage/storageAccounts',
          name: parts.account,
        }).catch(() => null);
        if (coords) { sub = coords.subscriptionId; rg = coords.resourceGroup; }
      }
      if (!sub || !rg || !parts.account) {
        base.connectionGate =
          `Could not resolve the storage account ARM coordinates for "${parts.account || 'the lakehouse'}". ` +
          'Set LOOM_SUBSCRIPTION_ID and LOOM_DLZ_RG, or grant the Console identity Reader on the DLZ subscription.';
      } else {
        base.connection = {
          container: resolved.container,
          account: parts.account,
          root: resolved.root,
          abfss: resolved.abfss,
          storageResourceId: storageAccountResourceId(sub, rg, parts.account),
        };
      }
    }
    const content = (item.state as any)?.content || {};
    const deltaTables = Array.isArray(content.deltaTables) ? content.deltaTables : [];
    base.tableChoices = deltaTables.map((t: any) => String(t?.name || '')).filter(Boolean);
    if (deltaTables.length) base.columns = parseDeltaColumns(deltaTables[0]);
    base.fieldMapping = buildFieldMappingTable(base.columns);
  }

  return base;
}
