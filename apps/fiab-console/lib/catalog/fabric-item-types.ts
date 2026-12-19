/**
 * Authoritative Fabric item-type catalog, sourced from
 * docs/fiab/fabric-feature-inventory.md (which was assembled via
 * Microsoft Learn MCP — item-definition-overview,
 * item-management-overview, and per-workload product overviews).
 *
 * Used by:
 *  - the `+ New item` dialog (categorized grid)
 *  - the per-item-type editor routes at /items/[type]/[id]
 *  - the workspace inventory rollup
 *
 * Keep in sync with the inventory doc; any drift means the doc is
 * stale (re-fetch via microsoft_docs_search) or this file is.
 */

// ---------------------------------------------------------------------------
// Types live in ./item-types/types and are re-exported here so the public API
// (import { FabricItemType, WorkloadCategory, LearnContent, ... } from
// '@/lib/catalog/fabric-item-types') is unchanged for every existing importer.
// ---------------------------------------------------------------------------
export type {
  WorkloadCategory,
  LearnStep,
  LearnContent,
  CreateConfigChoice,
  CreateConfig,
  FabricItemType,
  BackingStore,
  BackingStoreKind,
  GovernanceTreatment,
} from './item-types/types';
import type { FabricItemType, WorkloadCategory, BackingStore, BackingStoreKind, GovernanceTreatment } from './item-types/types';

// Per-category item-type slices. Editing one workload no longer touches this
// merge-conflict-magnet file — add/remove items in the relevant slice module.
import { fabricAppsItems } from './item-types/fabric-apps';
import { dataEngineeringItems } from './item-types/data-engineering';
import { dataFactoryItems } from './item-types/data-factory';
import { dataWarehouseItems } from './item-types/data-warehouse';
import { databasesItems } from './item-types/databases';
import { realTimeIntelligenceItems } from './item-types/real-time-intelligence';
import { dataScienceItems } from './item-types/data-science';
import { fabricIqItems } from './item-types/fabric-iq';
import { powerBiItems } from './item-types/power-bi';
import { apisAndFunctionsItems } from './item-types/apis-and-functions';
import { synapseAnalyticsItems } from './item-types/synapse-analytics';
import { azureDatabricksItems } from './item-types/azure-databricks';
import { azureDataFactoryItems } from './item-types/azure-data-factory';
import { streamingAnalyticsItems } from './item-types/streaming-analytics';
import { csaDataProductsItems } from './item-types/csa-data-products';
import { azureAiFoundryItems } from './item-types/azure-ai-foundry';
import { copilotStudioItems } from './item-types/copilot-studio';
import { powerPlatformItems } from './item-types/power-platform';
import { azureSqlDatabaseItems } from './item-types/azure-sql-database';
import { azureGeoanalyticsItems } from './item-types/azure-geoanalytics';
import { azureGraphVectorItems } from './item-types/azure-graph-vector';
import { aiAgentsItems } from './item-types/ai-agents';
import { healthItems } from './item-types/health';

/**
 * Authoritative Fabric item-type catalog, composed from the per-category slices
 * above. Spreads run in the ORIGINAL category-appearance order and each slice
 * keeps its items in original relative order, so:
 *   • the SET of slugs is identical to the pre-split array,
 *   • itemsByCategory() / findItemType() / WORKLOAD_CATEGORIES are unchanged,
 *   • within-category order is preserved.
 * (Not frozen — matches the original mutable, readonly-typed array.)
 */
// ---------------------------------------------------------------------------
// Governance Autopilot (DESIGN s5.4): backing-store treatment of EVERY slug.
// Declared here (not in the 23 slice files) so this wave owns one file. Each group
// is explicit; a slug in no group is undefined and fails the coverage test, and a
// slug here that is not in the catalog fails it too.
// ---------------------------------------------------------------------------
function group(kind: BackingStoreKind, treatment: GovernanceTreatment, slugs: readonly string[]): [string, BackingStore][] {
  return slugs.map((s) => [s, { kind, treatment }]);
}

export const BACKING_STORE_BY_SLUG: Readonly<Record<string, BackingStore>> = Object.fromEntries([
  // S: register source + scan
  ...group('adls', 'S', ['lakehouse', 'mirrored-database', 'materialized-lake-view']),
  ...group('synapse-sql', 'S', ['warehouse', 'synapse-serverless-sql-pool', 'synapse-dedicated-sql-pool', 'sql-analytics-endpoint']),
  ...group('adx', 'S', ['kql-database', 'eventhouse', 'kql-queryset', 'workspace-monitor']),
  ...group('azure-sql', 'S', ['azure-sql-database', 'azure-sql-managed-instance', 'azure-sql-server', 'sql-database']),
  ...group('databricks-uc', 'S', ['mirrored-databricks']),
  // A: Atlas entity + lineage
  ...group('adx', 'A', ['kql-dashboard']),
  ...group('databricks-uc', 'A', ['databricks-notebook', 'databricks-job', 'databricks-pipeline', 'databricks-sql-warehouse', 'ml-model', 'feature-table']),
  ...group('eventhubs', 'A', ['eventstream', 'event-hubs-namespace']),
  ...group('pipeline', 'A', [
    'data-pipeline', 'adf-pipeline', 'synapse-pipeline', 'copy-job', 'mapping-dataflow', 'dataflow',
    'airflow-job', 'dbt-job', 'geo-pipeline', 'transformation-project', 'mounted-adf',
  ]),
  ...group('spark', 'A', ['notebook', 'synapse-notebook', 'spark-job-definition', 'spark-environment']),
  ...group('loom-native', 'A', ['semantic-model', 'report', 'paginated-report', 'dashboard', 'dataset', 'code-report', 'analysis-board', 'datamart']),
  // E: Atlas entity + tags only
  ...group('purview-uc', 'E', ['data-product', 'data-product-instance', 'data-product-template', 'data-contract', 'data-quality']),
  ...group('azure-service', 'E', [
    'event-schema-set', 'ai-search-index', 'prompt-flow', 'evaluation', 'logic-app', 'stream-analytics-job', 'streaming-sql', 'activator',
    'vector-store', 'model-serving-endpoint', 'event-grid-topic', 'service-bus-namespace', 'azure-cosmos-account',
    'cosmos-gremlin-graph', 'postgres-flexible-server', 'lakebase-postgres',
    'sql-server-2025-vector-index', 'ducklake-catalog', 'ai-foundry-hub', 'ai-foundry-project',
  ]),
  // N: no governable store (surface, UI shell, compute with no data of its own, or a pointer)
  ...group('none', 'N', [
    'activation-sync', 'adf-dataset', 'adf-trigger', 'agent-flow', 'ai-builder-model', 'ai-enrichment', 'ai-red-team',
    'aip-logic', 'apim-api', 'apim-policy', 'apim-product', 'automl', 'batch-pool', 'compute', 'content-safety',
    'copilot-studio-action', 'copilot-studio-agent', 'copilot-studio-analytics', 'copilot-studio-channel',
    'copilot-studio-knowledge', 'copilot-studio-topic', 'copilot-template-library', 'cross-item-copilot',
    'cypher-graph', 'data-agent', 'data-api-builder', 'data-marketplace', 'databricks-cluster', 'digital-twin',
    'environment', 'fine-tuning-job', 'fusion-sheet', 'geo-dataset', 'geo-map', 'geo-query', 'gql-graph',
    'graph-model', 'graphql-api', 'health-check', 'health-tenant', 'integration-runtime', 'lakehouse-shortcut',
    'linked-service', 'loom-app', 'loom-app-runtime', 'map', 'ml-experiment', 'notepad', 'ontology', 'ontology-sdk',
    'operations-agent', 'plan', 'power-app', 'power-automate-flow', 'power-page', 'powerplatform-environment',
    'rayfin-app', 'release-environment', 's3-gateway', 'scorecard', 'slate-app', 'sql-lab', 'synapse-spark-pool',
    'synthetic-data', 'tapestry', 'tracing', 'user-data-function', 'variable-library', 'workshop-app',
    'dataverse-table',
  ]),
]);

const RAW_ITEM_TYPES: readonly FabricItemType[] = [
  ...fabricAppsItems,
  ...dataEngineeringItems,
  ...dataFactoryItems,
  ...dataWarehouseItems,
  ...databasesItems,
  ...realTimeIntelligenceItems,
  ...dataScienceItems,
  ...fabricIqItems,
  ...powerBiItems,
  ...apisAndFunctionsItems,
  ...synapseAnalyticsItems,
  ...azureDatabricksItems,
  ...azureDataFactoryItems,
  ...streamingAnalyticsItems,
  ...csaDataProductsItems,
  ...azureAiFoundryItems,
  ...copilotStudioItems,
  ...powerPlatformItems,
  ...azureSqlDatabaseItems,
  ...azureGeoanalyticsItems,
  ...azureGraphVectorItems,
  ...aiAgentsItems,
  ...healthItems,
];

/**
 * The catalog with `backingStore` stamped from BACKING_STORE_BY_SLUG. A slug absent from the map
 * stays `undefined` and fails lib/catalog/__tests__/backing-store-coverage.test.ts.
 */
export const FABRIC_ITEM_TYPES: readonly FabricItemType[] = RAW_ITEM_TYPES.map((t) => {
  const backingStore = BACKING_STORE_BY_SLUG[t.slug];
  return backingStore ? { ...t, backingStore } : t;
});


export const WORKLOAD_CATEGORIES: readonly WorkloadCategory[] = [
  'Data Engineering',
  'Data Factory',
  'Data Warehouse',
  'Databases',
  'Real-Time Intelligence',
  'Data Science',
  'Loom IQ',
  'Power BI',
  'APIs and functions',
  'Synapse Analytics',
  'Azure Databricks',
  'Azure Data Factory',
  'Streaming analytics',
  'Azure AI Foundry',
  'Azure SQL Database',
  'Azure Geoanalytics',
  'Azure Graph + Vector',
  'CSA Data Products',
  'Copilot Studio',
  'Power Platform',
  'AI & Agents',
  'Loom Apps',
  'Health data',
];

export function itemsByCategory(category: WorkloadCategory): FabricItemType[] {
  return FABRIC_ITEM_TYPES.filter((i) => i.category === category);
}

export function findItemType(slug: string): FabricItemType | undefined {
  return FABRIC_ITEM_TYPES.find((i) => i.slug === slug);
}
