/**
 * R30 fragment — the 'azure-services' domain slice of GATE_META (formerly part of the
 * lib/gates/registry.ts monolith; entries sit in the same domain as their
 * ENV_CHECKS spec in lib/admin/env-checks/azure-services.ts). ./index.ts merges every
 * fragment into the same exported GATE_META shape (public API unchanged).
 * Import ONLY from './types' here — never './index' (barrel-cycle rule).
 */
import { L, type GateMeta, type GateProvision } from './types';

export const AZURE_SERVICES_GATE_META: Record<string, GateMeta> = {
  // ── azure services ──
  'svc-synapse': {
    surfaces: [
      { path: '/items/warehouse', label: 'Warehouse editor' },
      { path: '/items/notebook', label: 'Notebooks (Synapse Spark)' },
      { path: '/items/data-pipeline', label: 'Pipelines' },
      { path: '/api/items/warehouse/*', label: 'Warehouse BFF routes' },
      { path: '/admin/health?tab=spark', label: 'Spark pool health (Health hub, A10)' },
      { path: '/api/apps/[id]/install', label: 'App install — warehouse / synapse-pipeline provisioners' },
      // #4183 — the mirrored-databricks create route emits this gate id for its
      // NO_SYNAPSE pairing failure (app/api/items/mirrored-databricks/route.ts
      // PAIRING_GATE_ID), and the editor now MOUNTS it. A registry row is a
      // claim about where a gate fires; without these the Admin gate page
      // under-reported the surfaces this one blocks (ux-baseline G2(c)).
      { path: '/items/mirrored-databricks', label: 'Mirrored Databricks catalog — SQL endpoint pairing' },
      { path: '/api/items/mirrored-databricks', label: 'Mirrored Databricks create (NO_SYNAPSE)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_SYNAPSE_WORKSPACE: L.synapse },
    // `synapse_pipeline_seed_incomplete` (#3549) — the Synapse twin of the ADF
    // code below; this gate's role ("Synapse Administrator (UAMI) on the
    // workspace") is the remediation for a refused pipeline-definition write.
    legacyCodes: [
      'synapse_not_configured',
      'not_configured:LOOM_SYNAPSE_WORKSPACE',
      'synapse_pipeline_seed_incomplete',
    ],
  },
  'svc-synapse-dedicated-pool': {
    // #3513 — split out of svc-synapse. warehouse.ts refuses on a missing
    // dedicated pool, but notebooks and pipelines run fine against a
    // serverless-only workspace, so folding the pool into svc-synapse would
    // have made every serverless estate newly report that gate unmet.
    surfaces: [
      { path: '/items/warehouse', label: 'Warehouse editor — dedicated-pool backend' },
      { path: '/api/items/warehouse/*', label: 'Warehouse BFF routes (dedicated pool)' },
      { path: '/api/apps/[id]/install', label: 'App install — warehouse provisioner (dedicated pool)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_SYNAPSE_WORKSPACE: L.synapse },
    legacyCodes: ['not_configured:LOOM_SYNAPSE_DEDICATED_POOL'],
  },
  'svc-adx': {
    surfaces: [
      { path: '/items/kql-database', label: 'KQL database editor' },
      { path: '/items/eventhouse', label: 'Eventhouse editor' },
      { path: '/items/kql-dashboard', label: 'Real-Time dashboards' },
      { path: '/items/graph', label: 'Graph (ADX Kusto graph)' },
      { path: '/api/apps/[id]/install', label: 'App install — kql-database / kql-dashboard / workspace-monitor provisioners' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_KUSTO_CLUSTER_URI: L.adxUri },
    legacyCodes: ['kusto_not_configured', 'adx_not_configured'],
  },
  'svc-eventhubs': {
    surfaces: [
      { path: '/items/eventstream', label: 'Eventstream editor' },
      { path: '/api/items/eventstream/*', label: 'Eventstream BFF routes' },
      { path: '/api/apps/[id]/install', label: 'App install — eventstream provisioner' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_EVENTHUB_NAMESPACE: L.eventhubs },
    legacyCodes: ['eventhubs_not_configured'],
  },
  'svc-adls': {
    surfaces: [
      { path: '/items/lakehouse', label: 'Lakehouse editor' },
      { path: '/onelake', label: 'OneLake catalog' },
      { path: '/api/onelake/*', label: 'OneLake storage routes' },
      { path: '/api/apps/[id]/install', label: 'App install — mirrored-database Bronze sink' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_ADLS_ACCOUNT: L.storage },
    legacyCodes: ['adls_not_configured'],
  },
  'svc-aisearch': {
    surfaces: [
      { path: '/items/ai-search-index', label: 'AI Search index editor' },
      { path: '/api/search/*', label: 'RAG index routes' },
      { path: '/api/apps/[id]/install', label: 'App install — ai-search provisioner' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AI_SEARCH_SERVICE: L.aisearch },
    legacyCodes: ['ai_search_not_configured', 'search_not_configured'],
  },
  'svc-aoai': {
    surfaces: [
      { path: '/copilot', label: 'Copilot console' },
      { path: '/learn', label: 'Learning Hub help agent' },
      { path: '/api/copilot/*', label: 'Copilot orchestrate/complete routes' },
      { path: '/items/report', label: 'Report Copilot' },
      { path: '/items/notebook', label: 'Notebook assist' },
      { path: '/items/ai-search-index', label: 'AI Search — integrated-vectorization endpoint' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AOAI_ENDPOINT: L.aoaiEndpoint, LOOM_AOAI_DEPLOYMENT: L.aoaiDeployment },
    legacyCodes: ['no_aoai', 'aoai_not_configured'],
  },
  'svc-ai-enrich': {
    surfaces: [
      { path: '/items/data-pipeline', label: 'AI enrichment pipeline activities' },
      { path: '/api/enrich/*', label: 'AI enrich preview routes' },
    ],
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'Falls back to the shared multi-service Azure AI Services (Foundry) account — fully functional with zero per-service endpoints set.',
  },
  'svc-monitor-alerts': {
    surfaces: [
      { path: '/items/activator', label: 'Activator (alert rules)' },
      { path: '/monitor', label: 'Monitor hub — Alerts' },
      { path: '/api/apps/[id]/install', label: 'App install — activator provisioner (alert scope + rule creation)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_LOG_ANALYTICS_RESOURCE_ID: L.law },
    legacyCodes: ['monitor_not_configured'],
  },
  'svc-adf': {
    surfaces: [
      { path: '/items/mirrored-database', label: 'Mirrored database (ADF CDC)' },
      { path: '/api/adf/*', label: 'ADF CDC routes' },
      { path: '/api/apps/[id]/install', label: 'App install — adf-pipeline / mirrored-database provisioners' },
      // auto-bind-by-default: the pipeline editors PROVISION their backing ADF
      // pipeline on open (lib/azure/auto-bind-providers.adfPipelineAutoBind).
      // That provider only reports this gate after Resource Graph discovery
      // finds NO factory the Loom identity can read anywhere — i.e. the one
      // case the platform genuinely cannot self-serve. Listed here so the Fix-it
      // is reachable from /admin/gates and discoverable by Copilot (G2).
      { path: '/items/data-pipeline', label: 'Data pipeline editor (auto-bound ADF pipeline)' },
      { path: '/items/adf-pipeline', label: 'ADF pipeline editor (auto-bound ADF pipeline)' },
    ],
    fixit: { kind: 'resource-picker' },
    // WRITES THE CANONICAL KEY. `L.adf` discovers
    // `Microsoft.DataFactory/factories` with `valueFrom: 'name'` — i.e. exactly
    // the value `adfName()` wants — so the picker must deposit it in
    // LOOM_ADF_NAME, the spelling adf-client resolves FIRST. It previously wrote
    // LOOM_ADF_FACTORY, which at the time nothing consumed: the operator picked
    // their factory, the gate flipped to `configured`, and `adfConfigGate()`
    // still returned `{missing:'LOOM_ADF_NAME'}` with the install still gated —
    // a Fix-it button that cannot fix. The alias is now honoured by the client
    // as well (for the bicep- and gov-discover-written estates), so either
    // spelling works at runtime; this one writes the canonical.
    loaders: { LOOM_ADF_NAME: L.adf },
    // `adf_pipeline_seed_incomplete` (#3549): auto-bind CREATED the pipeline but
    // the estate refused the write that authors its activity graph, so the item
    // is bound to a real-but-EMPTY pipeline. This gate is the right home for it
    // because its declared `role` — "Data Factory Contributor (UAMI) on the
    // factory" — IS the remediation. Registered so the code resolves for
    // /admin/gates and the Copilot gate tool instead of naming nothing (the
    // #2624 failure mode). The editor additionally self-heals: `isEmpty` +
    // re-seed repairs the binding on the next open once the role is granted.
    legacyCodes: ['adf_not_configured', 'not_configured:LOOM_ADF_FACTORY', 'adf_pipeline_seed_incomplete'],
  },
  'svc-posture-refresh': {
    surfaces: [{ path: '/governance', label: 'Govern tab (posture pre-warm)' }],
    fixit: { kind: 'env-picker' },
  },
  purview: {
    surfaces: [
      { path: '/governance/catalog', label: 'Unified catalog (Purview mirror)' },
      { path: '/governance/scans', label: 'Scans & sources' },
      { path: '/catalog/unity', label: 'Loom Unity → Governance (overlay fold-in)' },
      { path: '/admin/security', label: 'Security & governance' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_PURVIEW_ACCOUNT: L.purview },
    legacyCodes: ['purview_not_configured'],
  },
  'usage-embed': {
    surfaces: [{ path: '/admin/usage', label: 'Usage analytics — embedded report' }],
    fixit: { kind: 'wizard' },
    loaders: { LOOM_GRAFANA_ENDPOINT: L.grafana },
  },
  'govern-embed': {
    surfaces: [{ path: '/governance', label: 'Governance analytics — embedded report' }],
    fixit: { kind: 'wizard' },
  },
  'org-visuals': {
    surfaces: [{ path: '/admin/org-visuals', label: 'Organizational visuals' }, { path: '/admin/embed-codes', label: 'Embed codes' }],
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'Auto-derived by bicep from the DLZ storage account on a push-button deploy.',
  },
  'audit-la-workspace': {
    surfaces: [{ path: '/admin/audit-logs', label: 'Audit logs — Log Analytics source' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_LOG_ANALYTICS_WORKSPACE_ID: L.lawCustomerId },
    autoResolveNote: 'Auto-derived from the monitoring module (LAW customerId) on a push-button deploy.',
  },
  'svc-databricks': {
    surfaces: [
      { path: '/items/notebook', label: 'Notebooks (Databricks backend)' },
      { path: '/items/sql-warehouse', label: 'Databricks SQL' },
      { path: '/admin/domains', label: 'Unity Catalog mirror' },
      { path: '/api/apps/[id]/install', label: 'App install — databricks-job / ml-model provisioners' },
      // #4183 — same as svc-synapse above: the mirrored-databricks create route
      // emits this id for NO_DATABRICKS and the editor mounts the Fix-it, so the
      // Admin gate page must list the surface (ux-baseline G2(c)).
      { path: '/items/mirrored-databricks', label: 'Mirrored Databricks catalog — UC source validation' },
      { path: '/api/items/mirrored-databricks', label: 'Mirrored Databricks create (NO_DATABRICKS)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_DATABRICKS_HOSTNAME: L.databricks },
    legacyCodes: ['databricks_not_configured', 'not_configured:LOOM_DATABRICKS_HOSTNAME'],
  },
  'svc-activator-adx-scope': {
    surfaces: [{ path: '/items/activator', label: 'Activator — ADX continuous evaluation' }],
    fixit: { kind: 'env-picker' },
  },
  'svc-lcu-autopilot': {
    surfaces: [{ path: '/admin/autopilot', label: 'LCU-Autopilot (self-driving FinOps)' }],
    fixit: { kind: 'env-picker' },
    autoResolveNote: "Unset → the autopilot runs in 'propose' mode and the LCU ceiling auto-derives from peak; both are fully-functional defaults, not a gap.",
  },
  // C1 — the FinOps cost-pull stack. The role is the real gap (env is
  // auto-wired): Fix-it 'role-grant' with the bicep-granted Cost Management
  // Reader; LOOM_BILLING_SCOPE stays a free-text setting (billing-account /
  // enrollment scopes are tenant-level Microsoft.Billing paths, NOT
  // subscription-ARM enumerable, so no resource loader exists for it).
  'svc-cost-management': {
    surfaces: [
      { path: '/monitor', label: 'Monitor hub — Cost tab' },
      { path: '/admin/finops?tab=capacity', label: 'FinOps & chargeback — Capacity & LCU tab' },
      { path: '/admin/capacity', label: 'Capacity — $/mo cost column' },
      // B-N19e — the FOCUS cost-per-query / per-dashboard mart degrades to
      // recorded consumption (LCU) without this role; it never disappears.
      { path: '/admin/finops', label: 'FOCUS cost per query / per dashboard' },
    ],
    fixit: {
      kind: 'role-grant',
      grantNote: 'Grant the Console UAMI "Cost Management Reader" at subscription scope. The push-button deploy grants it automatically (main.bicep console-cost-management-reader → modules/admin-plane/cost-management-reader-rbac.bicep); on an existing estate re-run the deploy with skipRoleGrants=false or run the pre-filled az script. For a billing-account / EA-enrollment rollup, set LOOM_BILLING_SCOPE to the Microsoft.Billing scope path (free-text — billing scopes are not subscription-ARM enumerable).',
    },
    legacyCodes: ['cost_query_failed'],
    autoResolveNote: 'A push-button deploy auto-wires LOOM_SUBSCRIPTION_ID AND bicep-grants Cost Management Reader — cost/chargeback is default-ON with zero operator input; LOOM_BILLING_SCOPE only widens the rollup scope.',
  },
  // C2 — the FinOps forecast tuning knobs (horizon + method). Fully-functional
  // defaults (30-day horizon, method 'auto': real Forecast API → computed
  // linear/seasonal fallback); env-picker Fix-it for forcing a method (Gov
  // FailedDependency → seasonal; IL5 CSV-ingest → linear/seasonal).
  'svc-cost-forecast': {
    surfaces: [
      { path: '/monitor', label: 'Monitor hub — Cost tab (period-end forecast)' },
      { path: '/admin/finops?tab=cockpit', label: 'FinOps & chargeback — forecast KPI (Cockpit tab)' },
      { path: '/api/admin/finops/forecast', label: 'FinOps forecast feed (admin cost surfaces)' },
    ],
    fixit: { kind: 'env-picker' },
    autoResolveNote: "Unset → fully-functional defaults: 30-day horizon, method 'auto' — the real Cost Management Forecast API first, computed linear/seasonal projection on any failure, honestly labeled either way.",
  },
  'svc-azure-maps': {
    surfaces: [
      { path: '/items/report', label: 'Report Map visual' },
      { path: '/items/graph', label: 'Geo map canvases' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AZURE_MAPS_CLIENT_ID: L.maps },
    legacyCodes: ['maps_not_configured'],
  },
  // C4 — REAL Azure Budgets CRUD on /admin/finops. Read works with the C1
  // reader grant; write needs Cost Management Contributor → Fix-it 'role-grant'.
  'svc-budgets-write': {
    surfaces: [
      { path: '/admin/finops', label: 'FinOps hub — Budgets (create/update/delete)' },
    ],
    fixit: {
      kind: 'role-grant',
      grantNote: 'Grant the Console UAMI "Cost Management Contributor" at subscription scope (role id 434105ed-43f6-45c7-a02f-909b2ba83430). The push-button deploy grants it via modules/admin-plane/cost-management-reader-rbac.bicep; on an existing estate re-run the deploy with skipRoleGrants=false. Budget READ works without it (Cost Management Reader); only create/update/delete require Contributor.',
    },
    legacyCodes: ['budgets_write_forbidden'],
    autoResolveNote: 'A push-button deploy bicep-grants Cost Management Contributor alongside the C1 reader role — budget CRUD works with zero operator input.',
  },
  // C3 — the scheduled cost-anomaly monitor (default-ON; the ACA Job + the
  // shared Cost Management Reader grant + the shared action group). Fix-it
  // 'wizard' (deploy/enable the monitor job) — the anomaly-rule thresholds +
  // recipients are edited on /admin/finops.
  'svc-cost-anomaly-monitor': {
    surfaces: [
      { path: '/admin/finops', label: 'FinOps hub — Anomaly feed + rules' },
      { path: '/monitor', label: 'Monitor hub — Cost tab (anomalies)' },
    ],
    fixit: {
      kind: 'wizard',
      grantNote: 'The cost-anomaly monitor is default-ON: a push-button deploy provisions the loom-cost-anomaly-monitor Container App Job (modules/admin-plane/cost-anomaly-monitor-job.bicep), which reuses the C1 Cost Management Reader grant + the shared loom-default-alerts action group. On an existing estate, redeploy the admin plane (observabilityConfig.costAnomalyEnabled=true) to add the job; edit thresholds/recipients on /admin/finops. Opt out with LOOM_COST_ANOMALY_ENABLED=false.',
    },
    autoResolveNote: 'Unset LOOM_COST_ANOMALY_ENABLED = default-ON: the bicep-provisioned monitor job seeds a whole-estate 3σ watch and alerts via the shared action group + in-product notifications with zero operator input.',
  },
  'svc-loom-capacity-broker': {
    surfaces: [{ path: '/admin/finops?tab=capacity', label: 'LCU admission control (scale-out)' }],
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'Unset → job submission proceeds unthrottled (the broker constrains, it never blocks the platform).',
  },
  // ── wave-3 (G2): the promoted bespoke gates ──
  'svc-aas': {
    surfaces: [
      { path: '/items/semantic-model', label: 'Semantic model — AAS fast path' },
      { path: '/items/report', label: 'Report DAX (AAS)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AAS_SERVER: L.aas },
    autoResolveNote: 'The Loom-native tabular layer (LOOM_SEMANTIC_BACKEND=loom-native, always emitted) is the default engine and satisfies this gate — semantic models / reports work with zero config. Azure Analysis Services is an OPT-IN fast path (Commercial/GCC only; unavailable in GCC-High / IL5). Fix-it only applies where AAS exists.',
    legacyCodes: ['aas_not_configured', 'AAS_NOT_IN_GOV', 'xmla_not_configured'],
  },
  'svc-aml': {
    surfaces: [
      { path: '/items/automl', label: 'AutoML editor' },
      { path: '/items/ml-model', label: 'ML model train/deploy' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AML_WORKSPACE: L.aml },
    legacyCodes: ['aml_not_configured', 'automl_not_configured'],
  },
  'svc-model-serving': {
    surfaces: [
      { path: '/items/model-serving-endpoint', label: 'Model serving endpoint editor' },
      { path: '/api/items/model-serving-endpoint/*', label: 'Model serving BFF routes' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AML_WORKSPACE: L.aml, LOOM_DATABRICKS_HOSTNAME: L.databricks },
    autoResolveNote: 'A push-button deploy wires the Azure ML / Foundry workspace (LOOM_AML_WORKSPACE), so serving works day-one on the Azure-native path. Databricks Mosaic serving is opt-in via LOOM_MODEL_SERVING_BACKEND=databricks + LOOM_DATABRICKS_HOSTNAME.',
    legacyCodes: ['model_serving_not_configured'],
  },
  'svc-fine-tuning': {
    surfaces: [
      { path: '/items/fine-tuning-job', label: 'Fine-tuning job editor' },
      { path: '/api/items/fine-tuning-job/*', label: 'Fine-tuning BFF routes' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AOAI_ACCOUNT: L.aoaiAccount, LOOM_AOAI_ENDPOINT: L.aoaiEndpoint },
    autoResolveNote: 'A push-button deploy provisions the AI Foundry AIServices/OpenAI account (LOOM_AOAI_ACCOUNT / LOOM_FOUNDRY_NAME), so Azure OpenAI fine-tuning works day-one on the Azure-native path. Databricks Mosaic AI fine-tuning is opt-in via LOOM_FINETUNE_BACKEND=databricks + LOOM_DATABRICKS_HOSTNAME.',
    legacyCodes: ['fine_tuning_not_configured'],
  },
  'svc-feature-store': {
    surfaces: [
      { path: '/items/feature-table', label: 'Feature table editor' },
      { path: '/api/items/feature-table/*', label: 'Feature Store BFF routes' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_DATABRICKS_HOSTNAME: L.databricks, LOOM_PGVECTOR_HOST: L.pgFqdn },
    autoResolveNote: 'Feature tables author on the Azure-native offline backend by DEFAULT — Unity Catalog (LOOM_DATABRICKS_HOSTNAME) on Commercial, or set LOOM_FEATURE_STORE_BACKEND=postgres for the sovereign OSS-UC + Azure Database for PostgreSQL path (Gov). Online serving (feature-lookup-at-inference) uses Lakebase/pgvector (LOOM_PGVECTOR_HOST + LOOM_POSTGRES_AAD_USER). No Microsoft Fabric required.',
    legacyCodes: ['feature_store_not_configured'],
  },
  'svc-databricks-sql': {
    // Databricks SQL Warehouses do NOT exist in Azure Government (MS Learn:
    // "Databricks SQL is not available in Azure Government regions"). This is an
    // opt-in backend only — the DQ monitor + MDM surfaces run on a multi-backend
    // engine (kusto default / synapse), so the capability is fully present in
    // Gov without it. In GCC-High this gate stays optional + unmet by design.
    surfaces: [
      { path: '/governance/data-quality', label: 'DQ monitor' },
      { path: '/governance/mdm', label: 'MDM match-merge' },
    ],
    // env-picker stays the declared Fix-it (pin a specific warehouse id). When
    // the Console's own ensure-create is REFUSED for permission, the registry
    // overlay (index.ts withRuntimeProducedOverlay) swaps this to `role-grant`
    // naming the exact entitlement — #3744.
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'The Console produces LOOM_DATABRICKS_SQL_WAREHOUSE_ID itself once LOOM_DATABRICKS_HOSTNAME is bound: it adopts the existing \'loom-default\' SQL warehouse or creates it (serverless PRO, 2X-Small, auto-stop 10 min — the bootstrap\'s spec) over the workspace private endpoint, and persists the id. A pinned env value overrides it.',
    // `warehouse_*` are the classified resolver failures (lib/azure/databricks-sql-warehouse.ts warehouseErrorBody).
    legacyCodes: ['warehouse_not_configured', 'dq_monitor_not_configured', 'mdm_not_configured', 'warehouse_authentication', 'warehouse_permission', 'warehouse_network', 'warehouse_quota', 'warehouse_unknown'],
  },
  // issue #2624 (G2) — the gate that finally OWNS the two orphan codes the
  // Unity Catalog system-tables route emits. Before this they resolved to
  // nothing: HonestGate looks a code up with getGate() and fell through to its
  // "not in the registry" bar with NO Fix-it, and /admin/gates never listed
  // them, so Copilot could not discover or resolve either one.
  //
  // The Fix-it is 'role-grant' on purpose. The prerequisite is a metastore-admin
  // enablement + UAMI grants, so an env picker would be a button that cannot
  // fix anything. The one action Loom CAN take itself — PUT systemschemas — is
  // already wired as the inline "Attempt to enable system.<schema>" button in
  // the Audit & system tables dialog, and the grantNote names the rest.
  'svc-databricks-system-tables': {
    surfaces: [
      { path: '/items/sql-warehouse', label: 'SQL warehouse editor — Audit & system tables' },
      { path: '/api/databricks/unity-catalog/system-tables', label: 'System tables BFF route' },
    ],
    fixit: {
      kind: 'role-grant',
      grantNote: 'A Databricks metastore or account admin enables the schema — `databricks system-schemas enable <metastore_id> system.<schema>` (the Audit & system tables dialog offers this inline) — then grants the Console UAMI USE CATALOG on `system`, USE SCHEMA, and SELECT on that schema. Neither step is an env write. In GCC-High / IL5 there is nothing to grant: Databricks Unity Catalog has no Azure Government endpoint, so this gate reports cloud-unavailable and the surface names the Log Analytics / unityAuditKql() equivalent instead.',
    },
    legacyCodes: ['uc_system_tables_boundary', 'uc_system_schema_grant'],
  },
  // #3342 — `role-grant` because the account admin role can only be granted by
  // an existing Databricks account admin (Databricks reserves the first one to
  // an Entra Global Administrator, interactively). The Console cannot hold a
  // credential that may grant it, so the Fix-it hands over the exact values and
  // the live probe (probe-databricks-account-admin) re-measures on Re-check —
  // the gate clears when the account API answers, not on an acknowledgement.
  'svc-databricks-account-admin': {
    surfaces: [
      { path: '/setup', label: 'Deploy wizard — brownfield Databricks adopt (metastore assignment check)' },
      { path: '/catalog/metastores', label: 'Unity Catalog metastores — attach to workspace' },
      { path: '/api/catalog/metastores', label: 'Metastores BFF route' },
    ],
    fixit: {
      kind: 'role-grant',
      grantNote: 'An existing Databricks account admin, in the account console: User management → Service principals → Add service principal → Microsoft Entra ID managed → paste the Console UAMI application (client) id → Add; then open it → Roles → turn on Account admin. The exact client id, object id, account id and account console link for THIS deployment are in the live check result (Re-check refreshes it). A scripted equivalent — account SCIM find-or-create plus PATCH roles account_admin, run as that admin — is in the check\'s fix script. In GCC-High / IL5 there is no Databricks account console, so this gate reports cloud-unavailable.',
    },
  },
  'svc-synapse-spark-pool': {
    surfaces: [
      { path: '/items/ml-model', label: 'ML model predict' },
      { path: '/scheduler', label: 'Scheduled job run adapters' },
    ],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['synapse_spark_pool_not_configured', 'spark_not_configured', 'run_adapters_not_configured'],
  },
  'svc-cosmos-vcore': {
    surfaces: [{ path: '/items/ai-search-index', label: 'Mongo vCore vector search' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['cosmos_vcore_not_configured'],
  },
  'svc-eventgrid-topics': {
    surfaces: [{ path: '/items/event-grid-topic', label: 'Event Grid topic editor' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['eventgrid_not_configured'],
  },
  'svc-webhooks-eventgrid': {
    surfaces: [{ path: '/admin/webhooks', label: 'Event subscriptions (EG transport)' }],
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'Webhooks deliver via HMAC-signed direct HTTPS by default — Event Grid is an optional alternative transport.',
  },
  'svc-report-subscriptions': {
    // WS-C2: scheduled report-subscription delivery. The Subscriptions panel
    // saves to Cosmos regardless; actual scheduled delivery needs the timer
    // Function + Logic App. Registered here so the honest delivery gate is
    // discoverable on the Admin gate page with a Fix-it (G2).
    surfaces: [
      { path: '/items/report', label: 'Report → Subscriptions (scheduled delivery)' },
      // B-N19d rides the SAME timer Function + delivery Logic App, so it shares
      // this gate rather than introducing a second one.
      { path: '/governance/insights', label: 'Insights → Scheduled digests (delivery)' },
    ],
    fixit: { kind: 'env-picker' },
    autoResolveNote: 'Subscriptions you save are stored in Cosmos and begin delivering automatically once the report-subscriptions Function + Logic App are deployed (reportSubscriptionsEnabled=true). No Fabric required.',
    legacyCodes: ['report_subscription_delivery_not_configured', 'subscription_delivery_not_configured'],
  },
  'svc-servicebus': {
    surfaces: [{ path: '/items/service-bus-namespace', label: 'Service Bus namespace editor' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_SERVICEBUS_NAMESPACE: L.servicebus },
    legacyCodes: ['servicebus_not_configured'],
  },
  'svc-iothub': {
    surfaces: [{ path: '/items/iot-hub', label: 'IoT Hub editor' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['iothub_not_configured'],
  },
  'svc-digital-twins': {
    surfaces: [
      { path: '/items/digital-twin', label: 'Digital Twin Builder (ADX graph-twin)' },
      { path: '/api/items/digital-twin/*', label: 'Twin materialize / graph query / time-series (ADX)' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_KUSTO_CLUSTER_URI: L.adxUri, LOOM_ADT_ENDPOINT: L.adt },
    autoResolveNote: 'Digital twins run on the ADX graph-twin (make-graph / graph-match) by default — LOOM_KUSTO_CLUSTER_URI is emitted whenever ADX is deployed (adxEnabled=true), so the gate is satisfied with zero Azure Digital Twins dependency. ADT (unavailable in GCC-High) is a Commercial-only opt-in alternate.',
    legacyCodes: ['adt_not_configured'],
  },
  'svc-batch': {
    surfaces: [{ path: '/items/batch-pool', label: 'Batch pool editor' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_BATCH_ACCOUNT: L.batch },
    legacyCodes: ['batch_not_configured'],
  },
  'svc-postgres-flex': {
    surfaces: [{ path: '/items/postgres-flexible-server', label: 'Postgres Flexible Server editor' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['postgres_flex_not_configured'],
  },
  'svc-pgvector': {
    surfaces: [{ path: '/items/ai-search-index', label: 'pgvector backend' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_PGVECTOR_HOST: L.pgFqdn },
    legacyCodes: ['pgvector_not_configured'],
  },
  'svc-shir': {
    surfaces: [{ path: '/admin/scaling', label: 'SHIR scale-to-0 controls' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['shir_not_configured', 'purview_shir_not_configured'],
  },
  'svc-rti-export': {
    surfaces: [{ path: '/items/eventhouse', label: 'Eventhouse continuous export' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_RTI_EXPORT_ADLS: L.storage },
    legacyCodes: ['rti_export_not_configured'],
  },
  'svc-eh-schema-registry': {
    surfaces: [{ path: '/items/event-schema-set', label: 'Event schema set editor' }],
    fixit: { kind: 'env-picker' },
    legacyCodes: ['schema_registry_not_configured'],
  },
  'svc-dataverse': {
    surfaces: [
      { path: '/items/power-app', label: 'Power Platform / Dataverse tables' },
      // #3688 — the Dataverse Application User refusal is the ONE blocker for
      // the whole family, and it now RENDERS this gate on every one of these:
      // `ErrorBar` (lib/editors/powerplatform-editors.tsx) and the explorer tree
      // (lib/components/powerplatform/powerplatform-tree.tsx) both classify the
      // admission prose with `isPowerPlatformAdmissionError` and return
      // <HonestGate gateId="svc-dataverse">. Before that, this entry listed
      // surfaces the gate was never mounted on — a registry row is a claim about
      // where a gate fires, and that claim was false.
      { path: '/items/dataverse-table', label: 'Dataverse table editor' },
      { path: '/items/power-automate-flow', label: 'Power Automate flow editor' },
      { path: '/items/power-page', label: 'Power Pages editor' },
      { path: '/items/ai-builder-model', label: 'AI Builder model editor' },
      { path: '/items/powerplatform-environment', label: 'Power Platform environment editor' },
      // #3544 — Copilot Studio agents, knowledge, topics and templates are
      // Dataverse rows. The "Use template" action that surfaced the admission
      // refusal live on 2026-08-15 writes one.
      { path: '/items/copilot-studio-agent', label: 'Copilot Studio agents (Dataverse rows)' },
      { path: '/items/copilot-template-library', label: 'Copilot Studio template library' },
      { path: '/api/items/copilot-studio-*', label: 'Copilot Studio BFF routes' },
    ],
    // R7 — THE SCRIPT NAMED HERE IS THE ONE THAT PERFORMS THIS GRANT.
    // This used to name `grant-powerplatform-sp.sh`, which registers the BAP
    // MANAGEMENT APP — a different one-time action, and the remediation for
    // `svc-powerplatform`, not this gate. An operator following it would have
    // run the wrong script and still been refused by Dataverse. The Application
    // User grant is `dataverse-add-appuser.sh`.
    //
    // WHAT THIS FIX-IT DOES NOT YET DO, stated rather than implied: it is still
    // PROSE. The platform CAN perform this action — the post-deploy bootstrap
    // runs exactly that script — so under auto-bind-by-default.md a prose gate
    // here remains a defect, and closing it needs an apply route the Fix-it
    // dialog can POST to. That route is outside this change's file ownership
    // and is tracked in #3688; the honest half that landed is that the bootstrap
    // no longer reports the grant as done when the API refused it.
    fixit: {
      kind: 'wizard',
      grantNote: 'Requires the per-environment Dataverse APPLICATION USER grant: the Loom MSAL app registration must be added as an application user with the System Administrator role in each environment. The platform performs this on every post-deploy bootstrap run (scripts/csa-loom/dataverse-add-appuser.sh, invoked by .github/workflows/csa-loom-post-deploy-bootstrap.yml). If it is still refused, re-run that workflow and read the step output: as of #3688 the script exits 3 and FAILS the job when the BAP admin API refuses environment discovery, instead of reporting an empty tenant. The usual cause is the one-time "Promote To Admin" click on an environment where Dataverse was added after creation (docs/fiab/dataverse-app-user.md Step 1). NOTE: this is NOT the same action as svc-powerplatform\'s management-app registration (grant-powerplatform-sp.sh).',
    },
    legacyCodes: ['dataverse_not_configured', 'powerplatform_not_configured'],
  },
  'svc-lakebase': {
    surfaces: [{ path: '/items/lakebase-postgres', label: 'Lakebase Postgres editor' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_DATABRICKS_HOSTNAME: L.databricks },
    legacyCodes: ['lakebase_not_configured'],
  },
  // ── health-coverage convergence (#2093) — the audit-added backend specs ──
  'svc-powerplatform': {
    surfaces: [
      { path: '/items/power-app', label: 'Power Platform control plane (power-* items)' },
      // #3544 — the SEVEN Copilot Studio item editors share one error surface
      // (`ErrorBar` in lib/editors/copilot-studio-editors.tsx). An admission
      // refusal there NOW renders this gate: `isPowerPlatformAdmissionError`
      // classifies the prose and `ErrorBar` returns <HonestGate
      // gateId="svc-powerplatform">, so the role-grant Fix-it below reaches the
      // UI on every one of these paths.
      { path: '/items/copilot-studio-agent', label: 'Copilot Studio agent editor' },
      { path: '/items/copilot-knowledge', label: 'Copilot Studio knowledge editor' },
      { path: '/items/copilot-topic', label: 'Copilot Studio topic editor' },
      { path: '/items/copilot-action', label: 'Copilot Studio action editor' },
      { path: '/items/copilot-channel', label: 'Copilot Studio channel editor' },
      { path: '/items/copilot-analytics', label: 'Copilot Studio analytics' },
      { path: '/items/copilot-template-library', label: 'Copilot Studio template library' },
    ],
    fixit: { kind: 'role-grant', grantNote: 'A Power Platform admin must register the Console UAMI as a management app (scripts/csa-loom/grant-powerplatform-sp.sh, or New-PowerAppManagementApp in PowerShell) — a one-time tenant action, not an env write. Where the failure names Dataverse ("not a member of the organization", "tenant isolation", "principal not found"), the SAME grant script also adds the identity as a Dataverse application user with a maker role in the target environment.' },
    // NO legacyCodes here on purpose. Power Platform / Dataverse do not return a
    // Loom error CODE for the admission refusals — they return prose ("The user
    // is not a member of the organization"). `legacyCodes` is the code→gate
    // lookup `gateForCode` uses and its entries must be unique across gates, so
    // putting prose (or re-claiming `powerplatform_not_configured`, which
    // `svc-dataverse` above already owns) would break that map rather than help.
    // The prose is classified where it ARRIVES instead:
    // `isPowerPlatformAdmissionError` in lib/editors/copilot-studio-editors.tsx
    // matches the three phrases named in the grantNote above (case-insensitively)
    // and renders THIS gate. That classifier is asserted by
    // lib/editors/__tests__/copilot-studio-admission-gate-3544.test.tsx, which
    // also asserts a NON-admission error still renders the plain error bar — a
    // role-grant Fix-it over a 400 would be a remediation the code never
    // established (deploy-integrity R7).
  },
  'svc-stream-analytics': {
    // #3573 — `stream-analytics-job` is a first-class item type with its own
    // editor and BFF routes, and this gate listed only the eventstream surface,
    // so the ASA config gate was invisible on the Admin gate page for the item
    // type that gates on it hardest (`ux-baseline.md` G2).
    surfaces: [
      { path: '/items/eventstream', label: 'Eventstream processing (ASA jobs)' },
      { path: '/items/stream-analytics-job', label: 'Stream Analytics job editor' },
      { path: '/api/items/stream-analytics-job/*', label: 'Stream Analytics BFF routes' },
      { path: '/api/apps/[id]/install', label: 'App install — stream-analytics-job provisioner' },
    ],
    fixit: { kind: 'env-picker' },
    // DELIBERATELY NOT registered here: `asa-job-not-provisioned`, the 404 the
    // detail route returns when ASA is configured and the item's backing job
    // does not exist. Every entry in `legacyCodes` resolves to THIS gate's
    // env-picker Fix-it — i.e. "set LOOM_ASA_RG / LOOM_ASA_SUB" — and that is
    // precisely the false remediation #3573 removed: the deployment IS
    // configured, and no env var the operator could set would create the job.
    // Its Fix-it is `POST …?provision=1`, which the PLATFORM performs, so under
    // `auto-bind-by-default.md` §Explicitly-forbidden it is not a gate at all —
    // a remediation Loom can execute itself must not be modelled as one the
    // operator has to satisfy.
  },
  'svc-azure-sql': {
    surfaces: [
      { path: '/items/sql-database', label: 'SQL database items' },
      { path: '/items/mirrored-database', label: 'Mirroring source ops' },
    ],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_AZURE_SQL_DEFAULT_SERVER: L.sqlServer },
    legacyCodes: ['sql_default_server_not_configured'],
  },
  'svc-postgres': {
    surfaces: [{ path: '/items/lakebase-postgres', label: 'Lakebase / pgvector Postgres host' }],
    fixit: { kind: 'resource-picker' },
    loaders: { LOOM_POSTGRES_HOST: L.pgFqdn },
  },
  'bi-powerbi-backend': {
    surfaces: [
      { path: '/items/semantic-model', label: 'Semantic model editor — Power BI workspace navigator' },
      { path: '/items/report', label: 'Report editor — Power BI embed renderer' },
      { path: '/workspaces', label: 'Workspace settings — mapped Power BI content' },
      { path: '/api/powerbi/*', label: 'Power BI navigator BFF (datasets / reports / dashboards / dataflows)' },
    ],
    // The real switch is the RUNTIME admin setting (Admin → Runtime config →
    // Power BI backend, PowerBiBackendCard → PUT /api/admin/platform-settings),
    // which needs no redeploy — so this is a wizard Fix-it, not a plain env
    // write. The guided card the surfaces render links straight to it.
    fixit: {
      kind: 'wizard',
      grantNote: 'Enable at Admin → Runtime config → Power BI backend (/admin/env-config). A Power BI admin must also enable "Service principals can use Fabric APIs" in the tenant settings and add the Console identity as Member/Contributor on each target workspace, then map each Loom workspace to a Power BI workspace in Workspace settings.',
    },
    autoResolveNote: 'Unset → the Azure-native BI path (AAS / Synapse / Cosmos tabular layer + the Loom-native report renderer) serves every BI surface with zero loss of function, and the console makes NO Power BI requests at all (no-fabric-dependency.md).',
    legacyCodes: [],
  },
  'svc-eventgrid': {
    surfaces: [{ path: '/admin/webhooks', label: 'Business-event topics' }],
    fixit: { kind: 'env-picker' },
  },
};

// ── #5614 dedicated opt-ins (shared-by-default.md §2) ───────────────────────
//
// A dedicated per-item resource is an OPT-IN on a working item, never a gate,
// so these are NOT entries in AZURE_SERVICES_GATE_META: that map is 1:1 with
// the ENV_CHECKS specs (lib/gates/__tests__/registry.test.ts fails on an
// orphan), and a `provision` fix-it must name a real deploy-workflow input
// (provision-check.ts), which a per-item toggle does not have. They carry the
// `GateProvision.costNote` field so the bill is stated on the toggle before it
// is pressed, and the toggle surfaces import the note from here (one string).

/** One dedicated opt-in and the cost it adds. */
export interface DedicatedOptInCost extends Pick<GateProvision, 'costNote'> {
  id: string;
  title: string;
  surfaces: GateMeta['surfaces'];
  /** The receipt key in `state.provisioning` that records the opt-in. */
  receiptKey: string;
  /** How the opt-in reads inside that receipt (the key alone may not be the flag). */
  receiptMarker: string;
}

export const DEDICATED_EVENT_HUB_COST_NOTE =
  'Dedicated Event Hub: opting in creates an Event Hub of this eventstream\'s own in the Event Hubs namespace '
  + '(4 partitions, plus a second "-out" hub for an Event Hub destination) instead of a consumer group on the shared '
  + 'workspace hub. It uses one of the namespace\'s 10 Standard-tier hub slots and shares the namespace\'s throughput '
  + 'units; if the namespace is at its throughput ceiling, more throughput units bill hourly. Off by default.';

export const DEDICATED_SPARK_POOL_COST_NOTE =
  'Dedicated Spark environment pool: opting in creates a separate Synapse Spark pool (envp…) for one environment. '
  + 'It bills its own vCore-hours whenever it runs, and each session after auto-pause pays a 2–4 min cold start. '
  + 'The session-level default adds no pool.';

export const DEDICATED_KQL_DATABASE_COST_NOTE =
  'Dedicated KQL database: opting in creates an Azure Data Explorer database of this item\'s own on the shared cluster, '
  + 'instead of a prefixed set of tables in the workspace\'s shared database. The cluster\'s compute bills the same either '
  + 'way; the dedicated database adds its own hot-cache and retention footprint (storage bills per GB stored) and counts '
  + 'toward the cluster\'s database limit. It is isolated from the items that share the workspace database, and they '
  + 'from it. Off by default.';

export const AZURE_SERVICES_DEDICATED_OPT_INS: readonly DedicatedOptInCost[] = [
  {
    id: 'opt-in-dedicated-event-hub',
    title: 'Dedicated Event Hub (eventstream)',
    surfaces: [
      { path: '/items/eventstream', label: 'Eventstream editor — Dedicated Event Hub' },
      { path: '/api/items/eventstream/[id]/dedicated-hub', label: 'Eventstream dedicated-hub opt-in' },
    ],
    receiptKey: 'dedicatedEventHub',
    receiptMarker: 'provisioning.dedicatedEventHub === true (POST /api/items/eventstream/[id]/dedicated-hub)',
    costNote: DEDICATED_EVENT_HUB_COST_NOTE,
  },
  {
    id: 'opt-in-dedicated-kql-database',
    title: 'Dedicated KQL database (kql-database / eventhouse)',
    surfaces: [
      { path: '/items/kql-database', label: 'KQL database editor — Dedicated KQL database' },
      { path: '/items/eventhouse', label: 'Eventhouse editor — Dedicated KQL database' },
      { path: '/api/items/kql-database/[id]/dedicated-db', label: 'KQL database dedicated-db opt-in' },
      { path: '/api/items/eventhouse/[id]/dedicated-db', label: 'Eventhouse dedicated-db opt-in' },
    ],
    receiptKey: 'dedicatedKqlDatabase',
    receiptMarker: 'provisioning.dedicatedKqlDatabase === true (POST /api/items/{kql-database,eventhouse}/[id]/dedicated-db)',
    costNote: DEDICATED_KQL_DATABASE_COST_NOTE,
  },
  {
    id: 'opt-in-dedicated-spark-pool',
    title: 'Dedicated Spark environment pool',
    surfaces: [{ path: '/items/spark-environment', label: 'Spark environment — Dedicated pool' }],
    // The receipt `POST /api/spark-environment/[id]/publish` writes
    // (PUBLISHED_ENVIRONMENT_RECEIPT_KEY in lib/spark/spark-environment-session.ts).
    receiptKey: 'sparkEnvironment',
    receiptMarker: "provisioning.sparkEnvironment.target === 'dedicated' (POST /api/spark-environment/[id]/publish)",
    costNote: DEDICATED_SPARK_POOL_COST_NOTE,
  },
];

/**
 * The cost note a dedicated toggle renders, looked up by opt-in id so every
 * surface shows the registry entry's text (one string, no drift). Throws on an
 * unknown id: a toggle wired to a missing entry is a defect, not a blank note.
 */
export function dedicatedOptInCostNote(id: string): string {
  const entry = AZURE_SERVICES_DEDICATED_OPT_INS.find((o) => o.id === id);
  if (!entry) throw new Error(`No dedicated opt-in '${id}' in AZURE_SERVICES_DEDICATED_OPT_INS.`);
  return entry.costNote;
}
