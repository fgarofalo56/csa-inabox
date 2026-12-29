#!/usr/bin/env node
/**
 * Role-policy probe: ask a RUNNING console whether the Cosmos navigator, AI
 * Search, vector store, graph query, PostgreSQL, Azure resource and shared
 * service handlers apply the access policy.
 *
 * What it checks
 *   - no session            -> one navigator GET answers 401
 *   - signed in, non-admin  -> every handler under app/api/cosmos answers
 *                              403 `admin_only` (handler list read from disk)
 *                              and so does every handler under ACCESS_ROOTS
 *                              that has a request in ACCESS_REQUESTS
 *   - gaps                  -> a handler in ACCESS_UNMEASURED is not sent; the
 *                              table lists it as UNMEASURED with the reason
 *   - PostgreSQL            -> a random id is looked up first, so a 404 is
 *                              UNMEASURED, never a pass; only the role
 *                              refusal passes and any other answer is a defect.
 *                              No admin control: an admin gets the same 404.
 *   - Azure resources       -> handlers that act on a resource, storage path or
 *                              Kusto cluster the request can name: each answers
 *                              the refusal of its own rule (admin_only, or the
 *                              status with the code or text on the request).
 *                              A lookup 404 is UNMEASURED here too.
 *   - shared services       -> handlers that act on an Event Hubs, Service Bus,
 *                              API Management or Synapse object, or run a job:
 *                              judged the same way. The open item goes in
 *                              `x-loom-item` with a random id where the rule
 *                              reads it. A missing setting is UNMEASURED.
 *   - domain admin          -> the AI Search service read returns no admin or
 *                              query keys, and query key create and delete are
 *                              refused (only with LOOM_PROBE_DOMAIN_ADMIN_GROUP)
 *   - controls              -> the non-admin session is accepted by /api/me and
 *                              the admin session gets past one navigator GET, so
 *                              a broken session cannot pass as a refusal.
 *                              One admin control per other route family; it
 *                              passes on 2xx or the one status it is written
 *                              for, never on 429 or 5xx.
 *   - admin                 -> a write naming the Loom database answers 403
 *                              `loom_own_store`
 *
 * Every refusal request is chosen so it reads and changes no real data even if
 * the check it probes were absent: random names that match nothing, or input
 * that fails validation. `why` on each request says which. The one exception is
 * the domain-admin GET: it reads the real search service properties the handler
 * returns, and nothing from that body is printed beyond whether the admin and
 * query key fields are present. The run is not free of side effects:
 * the console records activity for the random caller id (the idle auto-pause
 * signal reads it) and counts the request against that id's rate limit, and a
 * lookup may make a store container the console makes on first use.
 * The vitest files role-policy-probe-requests.test.ts (under app/api/cosmos and
 * app/api/ai-search) run each request past the role check and record which
 * client functions it reaches; the one under app/api/items/lakebase-postgres
 * does the same for the PostgreSQL requests (token, fetch, connection, write),
 * the one under app/api/adf for the Azure resource requests, and the one under
 * app/api/synapse for the shared-service requests.
 *
 * The handler list is read from the checkout, so the checkout must be the commit
 * the console is running; otherwise nothing is sent and the run is unmeasured.
 *
 * Exit: 0 pass, 1 defect, 2 unmeasured (a declared gap does not set 2). Cookies and response bodies are never
 * printed; the table carries the status and the error code only.
 *
 * Env: LOOM_URL, SESSION_SECRET, LOOM_AUTOMATION_OID (admin; optional),
 *      EXPECTED_SHA (optional), LOOM_COSMOS_DATABASE, LOOM_COSMOS_ENDPOINT,
 *      LOOM_COSMOS_ACCOUNT, LOOM_COSMOS_ACCOUNT_ENDPOINT (the console's own),
 *      LOOM_PROBE_DOMAIN_ADMIN_GROUP + LOOM_TENANT_ID (domain admin; optional;
 *      the group id comes from a secret, so Actions masks it).
 */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COOKIE_NAME, mintLoomSessionCookie } from '../../apps/fiab-console/e2e/auth/mint-cookie.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const API_DIR = 'apps/fiab-console/app/api';
export const API_ROOT = join(REPO_ROOT, API_DIR);
export const COSMOS_API_ROOT = join(API_ROOT, 'cosmos');

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const NO_PARAMS = 'no query parameters, so no database or container is named; the handler answers 400';
const EMPTY_BODY = 'the body is {}, so no database, container or item is named; the handler answers 400';

const get = (route) => ({ route, method: 'GET', why: 'a read; ' + NO_PARAMS });
const send = (route, method) => ({ route, method, body: {}, why: EMPTY_BODY });
const del = (route) => ({ route, method: 'DELETE', why: NO_PARAMS });

/** One request per exported handler. A handler missing here fails the probe. */
export const PROBE_REQUESTS = [
  { route: 'account', method: 'GET', why: 'a read of the account description' },
  { route: 'account-management', method: 'GET', why: 'a read of the account settings' },
  {
    route: 'account-management',
    method: 'PATCH',
    body: {},
    why: 'the body is {}, so no section is named; the handler answers 400, or 403 on the Loom account',
  },
  get('container-settings'),
  send('container-settings', 'PATCH'),
  get('container-throughput'),
  send('container-throughput', 'PATCH'),
  get('containers'),
  send('containers', 'POST'),
  del('containers'),
  { route: 'databases', method: 'GET', why: 'a read of the database list' },
  send('databases', 'POST'),
  del('databases'),
  get('items'),
  send('items', 'POST'),
  send('items/action', 'POST'),
  send('items/rerank', 'POST'),
  get('scripts'),
  send('scripts', 'PUT'),
  del('scripts'),
  send('scripts/execute', 'POST'),
];

/** Route trees whose every handler needs a request or a declared gap. */
export const ACCESS_ROOTS = [
  'ai-search',
  'items/ai-search-index',
  'items/vector-store/[id]',
  'items/cosmos-db/[id]',
  'items/cosmos-gremlin-graph/[id]',
];

/** Stands for a random name that matches nothing, in a query value. */
export const RANDOM = 'PROBE';

const NOTHING_NAMED = 'no name is given; the handler answers 400';
const MISSING_INPUT = 'the body is {}, so required input is missing; the handler answers 400';
const NO_ITEM = 'the item id is random, so the lookup finds nothing; the handler answers 404';
const NO_OBJECT = 'the name is random, so the service answers 404';

const ask = (route, method, why, extra = {}) => ({ route, method, why, ...extra });
const noBody = (route, method, why = NOTHING_NAMED) => ask(route, method, why);
const empty = (route, method = 'POST', why = MISSING_INPUT) => ask(route, method, why, { body: {} });

/** One request per handler that can be asked safely. */
export const ACCESS_REQUESTS = [
  empty('ai-search/aliases'),
  noBody('ai-search/aliases', 'DELETE'),
  empty('ai-search/datasources'),
  noBody('ai-search/datasources', 'DELETE'),
  empty('ai-search/debug-sessions'),
  noBody('ai-search/debug-sessions', 'DELETE'),
  empty('ai-search/indexers'),
  noBody('ai-search/indexers', 'DELETE'),
  ask('ai-search/indexes', 'GET', 'lists the indexes of a search service with a random name, which does not exist', {
    query: { service: RANDOM },
  }),
  empty('ai-search/indexes'),
  noBody('ai-search/indexes', 'DELETE'),
  noBody('ai-search/indexes/[name]', 'GET', NO_OBJECT),
  ask('ai-search/indexes/[name]', 'PUT', 'the body is null, so there is no definition; the handler answers 400', {
    body: null,
  }),
  empty('ai-search/indexes/[name]/analyze'),
  empty('ai-search/indexes/[name]/search', 'POST', 'searches an index with a random name, which does not exist'),
  empty('ai-search/knowledge-bases'),
  noBody('ai-search/knowledge-bases', 'DELETE'),
  noBody('ai-search/knowledge-bases/[name]', 'GET', NO_OBJECT),
  empty('ai-search/knowledge-bases/[name]/retrieve'),
  empty('ai-search/knowledge-sources'),
  noBody('ai-search/knowledge-sources', 'DELETE'),
  // Domain admins may open this page, so its rule is the landing-zone one.
  ask('ai-search/service', 'POST', 'the body is {}, so no action is named; the handler answers 400', {
    body: {},
    refusal: 'forbidden',
  }),
  ask('ai-search/skillsets', 'GET', NO_OBJECT, { query: { name: RANDOM } }),
  empty('ai-search/skillsets'),
  noBody('ai-search/skillsets', 'DELETE'),
  empty('ai-search/synonymmaps'),
  noBody('ai-search/synonymmaps', 'DELETE'),
  empty('items/ai-search-index'),
  empty('items/ai-search-index/[id]/analyze'),
  noBody('items/ai-search-index/[id]/bind', 'GET', NO_ITEM),
  empty('items/ai-search-index/[id]/bind'),
  noBody('items/ai-search-index/[id]/indexers', 'GET', NO_ITEM),
  empty('items/ai-search-index/[id]/indexers'),
  // The item is loaded before the role is checked, so a caller with no item
  // only learns that item access holds.
  ask('items/ai-search-index/[id]', 'GET', NO_ITEM, { refusal: 'item' }),
  empty('items/ai-search-index/[id]', 'PUT'),
  noBody('items/ai-search-index/[id]', 'DELETE', NO_ITEM),
  empty('items/ai-search-index/[id]/search', 'POST', NO_ITEM),
  noBody('items/ai-search-index/[id]/stats', 'GET', NO_ITEM),
  noBody('items/vector-store/[id]/index', 'GET'),
  empty('items/vector-store/[id]/index'),
  empty('items/vector-store/[id]/index', 'PUT'),
  empty('items/vector-store/[id]/search'),
  noBody('items/vector-store/[id]/sync', 'GET'),
  empty('items/vector-store/[id]/sync'),
  empty('items/cosmos-db/[id]/gremlin'),
  empty('items/cosmos-gremlin-graph/[id]/query'),
];

const gap = (route, method, reason) => ({ route, method, reason });
const LISTS = 'takes no name, so without the check it would list real objects';
const OTHER_RULE = 'its rule is not the tenant-admin one';

/** Handlers under ACCESS_ROOTS that are not sent. */
export const ACCESS_UNMEASURED = [
  gap('ai-search/aliases', 'GET', LISTS),
  gap('ai-search/datasources', 'GET', LISTS),
  gap('ai-search/debug-sessions', 'GET', LISTS),
  gap('ai-search/indexers', 'GET', LISTS),
  gap('ai-search/knowledge-bases', 'GET', LISTS),
  gap('ai-search/knowledge-sources', 'GET', LISTS),
  gap('ai-search/synonymmaps', 'GET', LISTS),
  gap('items/ai-search-index', 'GET', LISTS),
  gap('ai-search/service', 'GET', 'without the check it would read the real service and its query keys'),
  gap('ai-search/service/metrics', 'GET', `without the check it would read real metrics; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/prepare', 'GET', `follows access to a source item; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/run', 'POST', `follows write access to a source item; ${OTHER_RULE}`),
  gap('ai-search/index-my-data/sources', 'GET', `lists the items of the caller; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/keys', 'GET', `without the check it would read account keys; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/keys', 'POST', `rotates account keys; ${OTHER_RULE}`),
  gap('items/cosmos-db/[id]/metrics', 'GET', `follows item access; ${OTHER_RULE}`),
];

// ── PostgreSQL ─────────────────────────────────────────────────────────────

/** PostgreSQL route families: every handler under these needs a request or a gap. */
export const PG_ROOTS = ['items/lakebase-postgres', 'items/postgres-flexible-server'];

/**
 * Other routes that open a PostgreSQL connection or set its server, one route
 * file each. Not listed: routes that reach PostgreSQL only through the admin
 * health probes or through agent tool dispatch.
 */
export const PG_ROUTES = [
  'a2a',
  'cdc/connectors/[id]/state',
  'cdc/connectors/source-tables',
  'connections/[id]/objects',
  'connections/[id]/preview',
  'items/[type]/[id]/sql-connection',
  'items/azure-sql-database/[id]/connect',
  'items/azure-sql-database/[id]/mirroring',
  'items/feature-table/[id]',
  'items/feature-table/[id]/online',
  'items/feature-table/[id]/pit-join',
  'items/feature-table/[id]/serve',
  'items/loom-app-runtime/[id]/resources',
  'items/mirrored-database/[id]/lifecycle',
  'items/mirrored-database/[id]/state',
  'items/mirrored-database/[id]/tables',
  'items/mirrored-database/source-tables',
  'items/model-serving-endpoint/[id]/invoke',
  'items/ontology/[id]/explore',
  'items/ontology/[id]/links',
  'items/ontology/[id]/objects',
  'items/ontology/[id]/objects/[vertexId]/view',
  'items/ontology/[id]/run-action',
  'items/ontology/[id]/sync',
  'items/report/[id]/connector-objects',
  'items/report/[id]/connector-preview',
  'items/report/[id]/fields',
  'items/report/[id]/native-query',
  'items/report/[id]/profile',
  'items/report/[id]/query',
  'items/report/[id]/refresh',
  'items/report/[id]/script-visual',
  'items/report/[id]/visual-data',
  'items/sql-databases',
];

const NO_STORED = 'the id is random, so no stored record is found; the handler answers 404';
const stored = (method, route, extra = {}) => ask(route, method, NO_STORED, {
  refusal: 'lookup',
  ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }),
  ...extra,
});
const IN_WORKSPACE = { query: { workspaceId: RANDOM } };

/** One request per PostgreSQL handler that can be asked safely. */
export const PG_REQUESTS = [
  stored('POST', 'cdc/connectors/[id]/state'),
  stored('POST', 'connections/[id]/objects'),
  stored('POST', 'connections/[id]/preview'),
  stored('GET', 'items/[type]/[id]/sql-connection', { query: { family: 'postgres' } }),
  stored('POST', 'items/[type]/[id]/sql-connection', { body: { family: 'postgres' } }),
  stored('DELETE', 'items/[type]/[id]/sql-connection', { body: { family: 'postgres' } }),
  stored('POST', 'items/azure-sql-database/[id]/connect'),
  stored('GET', 'items/azure-sql-database/[id]/connect'),
  stored('POST', 'items/azure-sql-database/[id]/mirroring'),
  ...['GET', 'POST', 'DELETE'].map((m) => stored(m, 'items/feature-table/[id]')),
  stored('GET', 'items/feature-table/[id]/online'),
  stored('POST', 'items/feature-table/[id]/online'),
  stored('POST', 'items/feature-table/[id]/pit-join'),
  stored('POST', 'items/feature-table/[id]/serve'),
  ...['GET', 'POST', 'DELETE'].map((m) => stored(m, 'items/loom-app-runtime/[id]/resources')),
  stored('POST', 'items/mirrored-database/[id]/lifecycle', IN_WORKSPACE),
  stored('POST', 'items/mirrored-database/[id]/state', IN_WORKSPACE),
  stored('GET', 'items/mirrored-database/[id]/tables', IN_WORKSPACE),
  stored('POST', 'items/model-serving-endpoint/[id]/invoke'),
  ...['GET', 'POST', 'DELETE'].map((m) => stored(m, 'items/ontology/[id]/explore')),
  stored('GET', 'items/ontology/[id]/links'),
  stored('GET', 'items/ontology/[id]/run-action'),
  stored('POST', 'items/report/[id]/connector-objects'),
  stored('POST', 'items/report/[id]/connector-preview'),
  stored('GET', 'items/report/[id]/fields'),
  stored('GET', 'items/report/[id]/native-query'),
  stored('GET', 'items/report/[id]/profile'),
  stored('POST', 'items/report/[id]/profile'),
  stored('POST', 'items/report/[id]/query'),
  stored('GET', 'items/report/[id]/refresh'),
  stored('POST', 'items/report/[id]/refresh'),
  stored('GET', 'items/lakebase-postgres/[id]'),
  stored('PATCH', 'items/lakebase-postgres/[id]'),
  stored('GET', 'items/lakebase-postgres/[id]/branches'),
  stored('POST', 'items/lakebase-postgres/[id]/branches'),
  stored('GET', 'items/lakebase-postgres/[id]/pgvector'),
  stored('POST', 'items/lakebase-postgres/[id]/pgvector'),
  stored('POST', 'items/lakebase-postgres/[id]/provision'),
  stored('POST', 'items/lakebase-postgres/[id]/query'),
  stored('GET', 'items/lakebase-postgres/[id]/replicas'),
  stored('POST', 'items/lakebase-postgres/[id]/replicas'),
  stored('GET', 'items/lakebase-postgres/[id]/snapshot'),
  stored('POST', 'items/lakebase-postgres/[id]/snapshot'),
  stored('GET', 'items/postgres-flexible-server/[id]/databases'),
  stored('GET', 'items/postgres-flexible-server/[id]/firewall'),
  stored('POST', 'items/postgres-flexible-server/[id]/firewall'),
  stored('DELETE', 'items/postgres-flexible-server/[id]/firewall'),
  stored('POST', 'items/postgres-flexible-server/[id]/query'),
];

const INPUT_FIRST = 'the only safe request stops at input validation, which measures no access rule';
const inputFirst = (method, route) => gap(route, method, INPUT_FIRST);

/** PostgreSQL handlers that are not sent. */
export const PG_UNMEASURED = [
  gap('a2a', 'GET', OTHER_RULE),
  gap('a2a', 'POST', OTHER_RULE),
  inputFirst('POST', 'cdc/connectors/source-tables'),
  inputFirst('POST', 'items/mirrored-database/source-tables'),
  inputFirst('DELETE', 'items/ontology/[id]/links'),
  inputFirst('POST', 'items/ontology/[id]/links'),
  inputFirst('GET', 'items/ontology/[id]/objects'),
  inputFirst('POST', 'items/ontology/[id]/objects'),
  inputFirst('GET', 'items/ontology/[id]/objects/[vertexId]/view'),
  inputFirst('POST', 'items/ontology/[id]/run-action'),
  ...['GET', 'POST', 'DELETE'].map((m) => inputFirst(m, 'items/ontology/[id]/sync')),
  gap('items/report/[id]/script-visual', 'POST', 'its availability gate answers before any item or role rule'),
  inputFirst('POST', 'items/report/[id]/visual-data'),
  gap('items/sql-databases', 'GET', LISTS),
  gap('items/lakebase-postgres/[id]/provision', 'GET', 'without the item check it would list real servers'),
  gap('items/postgres-flexible-server', 'GET', LISTS),
  gap('items/postgres-flexible-server', 'POST',
    'the tenant-admin rule for a create without an itemId is reached only with a valid create, '
    + 'and nothing later would stop one before it writes a secret'),
];

// ── Azure resources, storage and Kusto ─────────────────────────────────────

/**
 * Routes that act on an Azure resource, a storage path or a Kusto cluster the
 * request can name, one route file each.
 */
export const RESOURCE_ROUTES = [
  'admin/capacity/utilization',
  'admin/ops-copilot/execute',
  'admin/scaling/capacity',
  'adf/cdc',
  'adf/dataflows',
  'adf/dataflows/[name]',
  'adf/dataflows/[name]/debug',
  'adf/datasets',
  'adf/datasets/[name]',
  'adf/factories/create',
  'adf/global-parameters',
  'adf/integration-runtimes',
  'adf/linked-services',
  'adf/linked-services/[name]',
  'adf/linked-services/test',
  'adf/managed-private-endpoints',
  'adf/pipelines',
  'adf/resource-json',
  'adf/triggers',
  'adx/continuous-exports',
  'catalog/asset/[id]',
  'catalog/lineage',
  'catalog/metastores',
  'connections/[id]',
  'duckdb/capabilities',
  'duckdb/query',
  'flightsql/connect',
  'flightsql/session',
  'foundry/batch',
  'foundry/batch/[batchId]',
  'foundry/connections',
  'foundry/evaluations',
  'foundry/evaluations/files',
  'foundry/fine-tuning',
  'foundry/fine-tuning/[jobId]',
  'foundry/fine-tuning/files',
  'foundry/keys',
  'foundry/model-deployments',
  'foundry/networking',
  'foundry/quota',
  'internal/scheduler/tick',
  'items/[type]/[id]/adx-connection',
  'items/activation-sync',
  'items/activation-sync/[id]',
  'items/activation-sync/[id]/bind-trigger',
  'items/activation-sync/[id]/run',
  'items/activation-sync/[id]/schema',
  'items/activator/[id]/rules',
  'items/adf-dataset',
  'items/adf-dataset/[id]',
  'items/adf-pipeline',
  'items/adf-pipeline/[id]/bind',
  'items/adf-pipeline/[id]/runs',
  'items/adf-trigger',
  'items/adf-trigger/[id]',
  'items/adf-trigger/[id]/state',
  'items/ai-red-team/[id]/run',
  'items/apim-policy',
  'items/apim-policy/[id]',
  'items/content-safety/rai-policies',
  'items/data-pipeline/[id]/integration-runtimes',
  'items/data-pipeline/[id]/triggers',
  'items/data-quality/[id]/diff',
  'items/eventhouse/[id]/continuous-export',
  'items/eventhouse/[id]/ingest',
  'items/eventhouse/[id]/ingest/preview',
  'items/eventstream/[id]/events',
  'items/fine-tuning-job/[id]',
  'items/fine-tuning-job/[id]/deploy',
  'items/health-check/[id]/action-group',
  'items/kql-database/[id]/query',
  'items/kql-queryset/[id]/run',
  'items/lakehouse/[id]/query',
  'items/mapping-dataflow/[id]/debug/preview',
  'items/mapping-dataflow/[id]/debug/schema',
  'items/mapping-dataflow/[id]/debug/session',
  'items/mapping-dataflow/[id]/debug/stats',
  'items/materialized-lake-view/[id]/preview',
  'items/mounted-adf',
  'items/mounted-adf/[id]',
  'items/mounted-adf/[id]/run',
  'items/operations-agent/[id]/rules',
  'items/slate-app/[id]/query/run',
  'items/synapse-serverless-sql-pool/[id]/query',
  'items/synapse-spark-pool/[id]',
  'items/synapse-spark-pool/[id]/auto-pause',
  'items/synapse-spark-pool/[id]/config',
  'items/synapse-spark-pool/[id]/scale',
  'items/synapse-spark-pool/[id]/state',
  'items/warehouse/[id]/restore-points',
  'lakehouse/path',
  'lakehouse/preview',
  'monitor/action-groups',
  'monitor/defender/remediate',
  'monitor/diagnostics',
  'monitor/metrics',
  'realtime-hub/databases',
  'realtime-hub/preview',
  'realtime-hub/provision',
  'scheduler',
  'scheduler/[id]',
  'scheduler/[id]/run',
];

/** The probe's own expectation of a refusal other than `admin_only`. */
const refuse = (status, match) => ({ refusal: { status, ...match } });
const ENDPOINT_REFUSED = refuse(403, { code: 'endpoint_refused' });
/** The text of foundryAccountRefusal() in lib/api/foundry-account-access.ts; the answer has no code. */
export const FOREIGN_ACCOUNT = 'This AI Foundry account is not part of this deployment. Only a tenant admin can use it.';
/** The text of denyUnlessDeploymentResource() when its list is cut short. */
export const INVENTORY_INCOMPLETE = 'The list of resources in this deployment is incomplete, so Loom could not check whether this resource is part of it. Try again in a few minutes.';
/** The text of guardAdxRequest() in app/api/adx/_shared.ts; the answer has no code. */
export const NO_KQL_ITEM = 'Open or save a KQL database item first: the navigator runs against the database of the item it is opened from.';

const OTHER_FACTORY = 'names a factory with a random name, which does not exist';
const OTHER_ACCOUNT = 'names an account with a random name, which does not exist, so the account lookup stops it';
const inFactory = (route) => ask(route, 'GET', OTHER_FACTORY, {
  query: { factoryName: RANDOM, factoryResourceGroup: RANDOM },
});
const RANDOM_ACCOUNT = { account: RANDOM, rg: RANDOM };
const inAccount = (route) => ask(route, 'GET', OTHER_ACCOUNT, {
  query: RANDOM_ACCOUNT,
  ...refuse(403, { error: FOREIGN_ACCOUNT, unsure: [INVENTORY_INCOMPLETE] }),
});
const forbidden = (q) => ({ ...q, refusal: 'forbidden' });

/** One request per resource handler that can be asked safely. */
export const RESOURCE_REQUESTS = [
  // Data Factory: reads name another factory; writes carry no definition.
  ...['adf/cdc', 'adf/dataflows', 'adf/datasets', 'adf/integration-runtimes', 'adf/linked-services',
    'adf/managed-private-endpoints', 'adf/pipelines', 'adf/triggers',
  ].flatMap((r) => [inFactory(r), empty(r), noBody(r, 'DELETE')]),
  ...['adf/dataflows/[name]', 'adf/datasets/[name]', 'adf/global-parameters', 'adf/linked-services/[name]',
    'adf/resource-json', 'items/adf-dataset/[id]', 'items/adf-trigger/[id]',
  ].map(inFactory),
  empty('adf/dataflows/[name]', 'PUT'),
  noBody('adf/dataflows/[name]', 'DELETE', 'the random name has a character no dataflow name may have; the handler answers 400'),
  empty('adf/dataflows/[name]/debug'),
  empty('adf/factories/create'),
  empty('adf/global-parameters', 'PUT'),
  empty('adf/linked-services/test'),
  empty('items/adf-dataset'),
  empty('items/adf-dataset/[id]', 'PUT'),
  empty('items/adf-pipeline'),
  empty('items/adf-trigger'),
  empty('items/adf-trigger/[id]', 'PUT'),
  empty('items/adf-trigger/[id]/state'),
  ...['preview', 'schema', 'session', 'stats'].map((r) => empty(`items/mapping-dataflow/[id]/debug/${r}`)),
  ask('items/mounted-adf', 'POST', 'the workspace id is random, so nothing is mounted; the handler answers 404', {
    query: { workspaceId: RANDOM },
    body: { displayName: RANDOM, subscriptionId: RANDOM, resourceGroup: RANDOM, factoryName: RANDOM },
  }),
  stored('GET', 'items/adf-pipeline/[id]/bind'),
  stored('POST', 'items/adf-pipeline/[id]/bind', { body: { pipelineName: RANDOM } }),
  ...['GET', 'POST', 'DELETE'].map((m) => stored(m, 'items/data-pipeline/[id]/integration-runtimes', IN_WORKSPACE)),
  stored('GET', 'items/data-pipeline/[id]/triggers', IN_WORKSPACE),
  stored('POST', 'items/data-pipeline/[id]/triggers', { ...IN_WORKSPACE, body: { name: RANDOM, properties: {} } }),
  stored('PUT', 'items/data-pipeline/[id]/triggers', { query: { ...IN_WORKSPACE.query, triggerName: RANDOM, action: 'stop' } }),
  stored('DELETE', 'items/data-pipeline/[id]/triggers', { query: { ...IN_WORKSPACE.query, triggerName: RANDOM } }),
  stored('GET', 'items/mounted-adf', IN_WORKSPACE),
  stored('GET', 'items/mounted-adf/[id]', IN_WORKSPACE),
  stored('DELETE', 'items/mounted-adf/[id]', IN_WORKSPACE),
  stored('POST', 'items/mounted-adf/[id]/run', IN_WORKSPACE),

  // AI Foundry and Azure OpenAI
  ...['foundry/batch', 'foundry/batch/[batchId]', 'foundry/evaluations', 'foundry/fine-tuning',
    'foundry/fine-tuning/[jobId]', 'foundry/model-deployments', 'foundry/networking', 'foundry/quota',
  ].map(inAccount),
  ask('foundry/keys', 'GET', OTHER_ACCOUNT, { query: RANDOM_ACCOUNT }),
  forbidden(empty('foundry/batch')),
  forbidden(ask('foundry/batch/[batchId]', 'DELETE', OTHER_ACCOUNT, { query: RANDOM_ACCOUNT })),
  empty('foundry/connections'),
  empty('foundry/connections', 'PATCH'),
  noBody('foundry/connections', 'DELETE'),
  forbidden(empty('foundry/evaluations')),
  noBody('foundry/evaluations', 'DELETE'),
  forbidden(empty('foundry/evaluations/files')),
  empty('foundry/fine-tuning'),
  empty('foundry/fine-tuning/files'),
  ask('foundry/fine-tuning/[jobId]', 'POST', 'names an action that does not exist; the handler answers 400', {
    body: { action: RANDOM },
  }),
  empty('foundry/model-deployments'),
  noBody('foundry/model-deployments', 'DELETE'),
  empty('foundry/networking', 'PATCH'),
  // A body without a model name would use the handler's defaults, so every name is given.
  ask('foundry/quota', 'POST', OTHER_ACCOUNT, {
    body: { ...RANDOM_ACCOUNT, modelName: RANDOM, deploymentName: RANDOM },
  }),
  empty('items/content-safety/rai-policies'),
  noBody('items/content-safety/rai-policies', 'DELETE'),
  empty('items/fine-tuning-job/[id]'),
  empty('items/fine-tuning-job/[id]', 'PATCH'),
  empty('items/fine-tuning-job/[id]/deploy'),
  stored('GET', 'items/fine-tuning-job/[id]'),
  stored('DELETE', 'items/fine-tuning-job/[id]'),
  stored('POST', 'items/ai-red-team/[id]/run'),

  // API Management, monitoring, capacity, Synapse
  empty('items/apim-policy', 'PUT'),
  empty('items/apim-policy/[id]', 'PUT'),
  empty('monitor/action-groups'),
  ask('monitor/defender/remediate', 'POST', 'the body is {}, so no recommendation is named and none is remediated', { body: {} }),
  empty('monitor/diagnostics'),
  ask('monitor/metrics', 'POST', 'names a resource in a subscription that does not exist', {
    body: {
      resourceId: `/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/${RANDOM}`
        + `/providers/Microsoft.Storage/storageAccounts/${RANDOM}`,
      metricNames: [RANDOM],
    },
    ...refuse(403, { code: 'not_deployment_resource', unsure: ['inventory_incomplete'] }),
  }),
  stored('POST', 'admin/ops-copilot/execute', { body: { intentionId: RANDOM } }),
  ...['GET', 'PUT', 'POST'].map((m) => stored(m, 'items/health-check/[id]/action-group')),
  ...['admin/capacity/utilization', 'admin/scaling/capacity', 'items/synapse-spark-pool/[id]/config',
    'items/synapse-spark-pool/[id]/scale', 'items/synapse-spark-pool/[id]/state', 'items/warehouse/[id]/restore-points',
  ].map((r) => forbidden(empty(r))),
  forbidden(ask('items/synapse-spark-pool/[id]/auto-pause', 'POST', 'gives no delay; the handler answers 400', {
    body: { enabled: true },
  })),
  forbidden(ask('items/synapse-spark-pool/[id]', 'PUT', 'the body is null, so there is no pool definition to send', { body: null })),

  // Schedules and connections
  ...['GET', 'PATCH', 'DELETE'].map((m) => stored(m, 'scheduler/[id]')),
  stored('POST', 'scheduler/[id]/run'),
  stored('GET', 'connections/[id]'),
  stored('PATCH', 'connections/[id]'),

  // Kusto
  ask('adx/continuous-exports', 'POST', 'no item and no export name is given; an admin gets 400', {
    body: {}, ...refuse(409, { error: NO_KQL_ITEM }),
  }),
  ask('adx/continuous-exports', 'DELETE', 'no item and no export name is given; an admin gets 400', refuse(409, { error: NO_KQL_ITEM })),
  stored('GET', 'adx/continuous-exports', { query: { id: RANDOM } }),
  ask('realtime-hub/databases', 'GET', 'names a database with a random name, which does not exist', {
    query: { database: RANDOM }, ...ENDPOINT_REFUSED,
  }),
  stored('POST', 'realtime-hub/preview', { body: { table: RANDOM, itemId: RANDOM } }),
  empty('realtime-hub/provision'),
  ...['GET', 'POST', 'DELETE'].map((m) => stored(m, 'items/[type]/[id]/adx-connection')),
  ...['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map((m) => stored(m, 'items/activator/[id]/rules', IN_WORKSPACE)),
  ...['GET', 'POST'].map((m) => stored(m, 'items/eventhouse/[id]/continuous-export')),
  stored('POST', 'items/eventhouse/[id]/ingest'),
  stored('POST', 'items/eventhouse/[id]/ingest/preview'),
  ...['GET', 'POST'].map((m) => stored(m, 'items/eventstream/[id]/events')),
  stored('POST', 'items/kql-database/[id]/query', { body: { kql: 'print 1' } }),
  stored('POST', 'items/kql-queryset/[id]/run'),
  stored('POST', 'items/operations-agent/[id]/rules'),
  stored('DELETE', 'items/operations-agent/[id]/rules', { query: { ruleId: RANDOM } }),

  // Storage and the SQL engines that read it
  ask('duckdb/query', 'POST', 'names a table in a container no lakehouse has, which the storage rule refuses', {
    body: { source: { container: RANDOM, path: RANDOM, format: 'iceberg' } },
    ...refuse(403, { code: 'endpoint_refused', unsure: ['invalid_source', 'lake_not_configured'] }),
  }),
  ask('flightsql/session', 'POST', 'asks for a ticket that lasts 0 seconds; the handler answers 400', {
    body: { ttlSeconds: 0 }, ...refuse(403, { code: 'free_sql_admin_only' }),
  }),
  ask('items/activation-sync', 'POST', 'the workspace id is random, so nothing is created; the handler answers 404', {
    body: { workspaceId: RANDOM, displayName: RANDOM, state: { source: { container: RANDOM, path: RANDOM } } },
    ...ENDPOINT_REFUSED,
  }),
  ...['GET', 'PUT', 'DELETE'].map((m) => stored(m, 'items/activation-sync/[id]')),
  stored('POST', 'items/activation-sync/[id]/bind-trigger'),
  stored('POST', 'items/activation-sync/[id]/run'),
  stored('GET', 'items/activation-sync/[id]/schema'),
  ...['POST', 'DELETE'].map((m) => stored(m, 'lakehouse/path', {
    query: { lakehouseId: RANDOM, container: RANDOM, path: RANDOM },
  })),
  ask('lakehouse/preview', 'GET', 'names a container with a random name, which the handler does not know; it answers 404', {
    query: { container: RANDOM, path: RANDOM }, ...refuse(403, { code: 'item_required' }),
  }),
  stored('POST', 'items/data-quality/[id]/diff'),
  stored('POST', 'items/lakehouse/[id]/query'),
  stored('POST', 'items/materialized-lake-view/[id]/preview'),
  stored('POST', 'items/slate-app/[id]/query/run'),
  stored('POST', 'items/synapse-serverless-sql-pool/[id]/query'),
  empty('catalog/metastores'),
  ask('catalog/lineage', 'GET', 'names a Fabric workspace and item with random names, which do not exist', {
    query: { source: 'onelake', id: RANDOM, workspaceId: RANDOM },
  }),
];

const SIGNED_IN = 'its rule is a signed-in session, so there is no refusal to measure';
const REAL_OBJECT = 'not sent, because it acts on a real object';
const SENDS_WRITE = REAL_OBJECT;
const BACKEND = 'its answer depends on the catalog backend of the console, so it does not show a refusal';

/** Resource handlers that are not sent. */
export const RESOURCE_UNMEASURED = [
  gap('admin/scaling/capacity', 'GET', LISTS),
  gap('adf/dataflows/[name]/debug', 'GET', LISTS),
  gap('items/adf-dataset', 'GET', LISTS),
  gap('items/adf-pipeline', 'GET', LISTS),
  gap('items/adf-trigger', 'GET', LISTS),
  ...['catalog/metastores', 'duckdb/capabilities', 'flightsql/connect', 'foundry/connections', 'items/apim-policy',
    'items/apim-policy/[id]', 'items/content-safety/rai-policies', 'items/synapse-spark-pool/[id]',
    'items/synapse-spark-pool/[id]/state', 'items/warehouse/[id]/restore-points', 'monitor/action-groups', 'monitor/diagnostics',
  ].map((r) => gap(r, 'GET', SIGNED_IN)),
  gap('items/activation-sync', 'GET', `lists the items of the caller; ${OTHER_RULE}`),
  gap('scheduler', 'GET', `lists the schedules of the caller's tenant; ${OTHER_RULE}`),
  gap('items/adf-pipeline/[id]/runs', 'GET', 'answers an empty list for an unknown item, so a random id shows no refusal'),
  gap('items/operations-agent/[id]/rules', 'GET', 'answers an empty list for an unknown item, so a random id shows no refusal'),
  gap('connections/[id]', 'DELETE', 'acts on the connections of the caller and answers 200 for an unknown id, so a random id shows no refusal'),
  gap('items/adf-dataset/[id]', 'DELETE', SENDS_WRITE),
  gap('items/adf-trigger/[id]', 'DELETE', SENDS_WRITE),
  gap('scheduler', 'POST', 'its rule is reached only with a valid schedule, which it would save without the check'),
  gap('catalog/asset/[id]', 'GET', BACKEND),
  gap('internal/scheduler/tick', 'POST', `answers only the scheduler's own token; ${OTHER_RULE}`),
];

// ── Shared messaging, gateway and Synapse objects ──────────────────────────

/**
 * Routes that act on an object of a service every workspace shares (Event Hubs,
 * Service Bus, API Management, Synapse, Stream Analytics, machine learning,
 * alerts, data quality, shares, streaming SQL, the Data API preview, Purview,
 * Fabric, Power BI, Power Platform, Copilot Studio), or run one, one route file each.
 */
export const SHARED_ROUTES = [
  'admin/scaling/apim',
  'admin/spark/uat-cleanup',
  'aml/compute-instances',
  'aml/compute-instances/[name]/idle-shutdown',
  'aml/compute-instances/[name]/start',
  'aml/compute-instances/[name]/stop',
  'aml/environments',
  'aml/runs/[runId]',
  'aml/runs/[runId]/artifact',
  'aml/runs/[runId]/artifacts',
  'aml/runs/[runId]/metrics',
  'aml/runs/[runId]/traces',
  'apim/apis',
  'apim/backends',
  'apim/developer-portal',
  'apim/import',
  'apim/products',
  'apim/service',
  'apim/subscriptions',
  'apim/subscriptions/[sid]',
  'apim/subscriptions/[sid]/keys',
  'azure/servicebus-entities',
  'business-events/publish',
  'business-events/topics',
  'business-events/types',
  'catalog/domains',
  'apps/[id]/install',
  'catalog/lineage/item',
  'catalog/permissions',
  'copilot/code-interpret',
  'dab/[id]/preview/graphql',
  'dab/[id]/preview/probe',
  'dab/[id]/preview/rest',
  'dab/[id]/preview/schema',
  'dab/[id]/publish',
  'databricks/serving-endpoints',
  'deployment-pipelines/arm/[name]/operations',
  'deployment-pipelines/loom/[id]/deploy',
  'deployment-pipelines/loom/[id]/stages/[stageId]/rules',
  'dq/monitors',
  'dq/run',
  'eventhubs/authrules',
  'eventhubs/authrules/[rule]/keys',
  'eventhubs/authrules/[rule]/keys/regenerate',
  'eventhubs/capture',
  'eventhubs/consumergroups',
  'eventhubs/data-explorer',
  'eventhubs/geodr-actions',
  'eventhubs/hubs',
  'eventhubs/network',
  'eventhubs/private-endpoints',
  'eventhubs/schemagroups',
  'foundry/agents',
  'foundry/agents/[name]',
  'foundry/agents/run',
  'foundry/computes/[id]/start',
  'governance/domains',
  'items/[type]/[id]/alerts',
  'items/[type]/[id]/monitoring',
  'items/[type]/[id]/security',
  'items/activator',
  'items/activator/[id]',
  'items/activator/[id]/start',
  'items/activator/[id]/stop',
  'items/ai-foundry-project',
  'items/ai-foundry-project/[id]',
  'items/aip-logic/[id]/publish',
  'items/apim-api',
  'items/apim-api/[id]',
  'items/apim-api/[id]/operations',
  'items/apim-api/[id]/revisions',
  'items/apim-api/[id]/test-call',
  'items/apim-product',
  'items/apim-product/[id]',
  'items/apim-product/[id]/apis',
  'items/automl/jobs/[name]',
  'items/automl/submit',
  'items/compute',
  'items/compute/[id]',
  'items/compute/[id]/start',
  'items/compute/[id]/stop',
  'items/content-safety/blocklists',
  'items/content-safety/blocklists/items',
  'items/data-quality/[id]/checks',
  'items/data-quality/[id]/run',
  'items/data-science/home',
  'items/dataset',
  'items/dataset/[id]',
  'items/dataset/[id]/lineage',
  'items/dataset/[id]/preview',
  'items/dbt-job/[id]',
  'items/dbt-job/[id]/run',
  'items/dbt-job/[id]/runs',
  'items/evaluation',
  'items/event-hubs-namespace',
  'items/eventhouse/[id]/capacity',
  'items/adf-pipeline/[id]/copilot',
  'items/eventstream/[id]/activator',
  'items/eventstream/[id]/asa-sync',
  'items/eventstream/[id]/business-events',
  'items/eventstream/[id]/dedicated-hub',
  'items/eventstream/[id]/mirror-cdf',
  'items/eventstream/[id]/provision',
  'items/eventstream/[id]/source',
  'items/eventstream/[id]/sql-operator',
  'items/graphql-api/[id]/query',
  'items/kql-database/[id]/data-connections',
  'items/loom-app-runtime/[id]/publish-api',
  'items/ml-experiment/[id]/register',
  'items/ml-experiment/submit',
  'items/ml-model/[id]/bind',
  'items/ml-model/[id]/endpoint',
  'items/ml-model/[id]/predict',
  'items/ml-model/[id]/predict/status',
  'items/ml-model/[id]/register',
  'items/ml-model/[id]/stage',
  'items/model-serving-endpoint/[id]',
  'items/model-serving-endpoint/[id]/metrics',
  'items/model-serving-endpoint/[id]/traffic',
  'items/ontology-sdk/[id]/publish',
  'items/prompt-flow',
  'items/prompt-flow/[id]',
  'items/prompt-flow/[id]/run',
  'items/service-bus-namespace',
  'items/service-bus-namespace/data-explorer',
  'items/stream-analytics-job/[name]/inputs',
  'items/stream-analytics-job/[name]/outputs',
  'items/stream-analytics-job/[name]/query',
  'items/stream-analytics-job/[name]/state',
  'items/stream-analytics-job/[name]/test',
  'items/synapse-dedicated-sql-pool/[id]/query',
  'items/synapse-dedicated-sql-pool/[id]/resume',
  'items/synapse-dedicated-sql-pool/[id]/state',
  'items/synapse-pipeline/[id]',
  'items/synapse-pipeline/[id]/bind',
  'items/synapse-pipeline/[id]/copilot',
  'items/synapse-pipeline/[id]/debug',
  'items/synapse-pipeline/[id]/run',
  'items/synapse-pipeline/[id]/triggers',
  'items/synapse-spark-pool/[id]/submit',
  'items/warehouse/[id]/clone',
  'items/warehouse/[id]/query-acceleration',
  'items/warehouse/[id]/snapshots',
  'items/warehouse/[id]/time-travel',
  'loom/compute-targets/[id]/[verb]',
  'loom/shir',
  'marketplace/sharing/catalogs',
  'marketplace/sharing/providers',
  'marketplace/sharing/providers/[name]',
  'marketplace/sharing/query',
  'marketplace/subscriptions',
  'marketplace/subscriptions/[sid]',
  'marketplace/subscriptions/[sid]/keys',
  'marketplace/subscriptions/[sid]/keys/regenerate',
  'mdm/golden-records',
  'mdm/match',
  'mdm/merge',
  'monitor/alerts',
  'network/vpn-profile',
  'items/notebook/[id]/execute-spark',
  'items/notebook/[id]/run',
  'items/notebook/[id]/runs/[runId]',
  'notebook/[id]/execute',
  'notebook/[id]/session',
  'spark-environment/[id]/validate',
  'realtime-hub/http-source',
  'semantic-model/metric-view',
  'spark/session-pool',
  'streaming-sql/mv',
  'streaming-sql/query',
  'streaming-sql/status',
  'synapse/dataflows',
  'synapse/datasets',
  'synapse/integration-runtimes',
  'synapse/kqlscripts',
  'synapse/kqlscripts/[name]',
  'synapse/kqlscripts/[name]/run',
  'synapse/linkedservices',
  'synapse/linkedservices/test',
  'synapse/notebooks/[name]/run-cell',
  'synapse/pipelines',
  'synapse/sparkjobdefinitions',
  'synapse/sparkjobdefinitions/[name]',
  'synapse/sparkjobdefinitions/[name]/run',
  'synapse/sqlscripts',
  'synapse/triggers',
  'transform/[id]/apply',
  'transform/[id]/diff',
  'transform/[id]/environments',
  'transform/[id]/plan',
  'transform/[id]/run',
  'workspaces/[id]/task-flows/[flowId]/run',
  'databricks/unity-catalog/metric-views',
  'items/databricks-sql-warehouse/[id]/clone',
  'items/databricks-sql-warehouse/[id]/ctas',
  'items/databricks-sql-warehouse/[id]/query',
  'databricks/unity-catalog/data-classification',
  'databricks/unity-catalog/quality-monitors',
  'items/[type]/[id]/ai-function',
  'items/[type]/[id]/assist',
  'items/[type]/[id]/optimize',
  'items/ai-enrichment/[id]/preview',
  'items/ai-enrichment/[id]/run',
  'items/databricks-sql-warehouse/[id]/model',
  'items/materialized-lake-view/[id]/refresh',
  'items/[type]/[id]/onelake-security/schema',
  'items/[type]/[id]/security-roles/preview-as',
  'items/[type]/[id]/sql-security',
  'items/[type]/[id]/statistics',
  'items/[type]/[id]/visual-query',
  'items/dataflow/profile',
  'items/ontology/[id]/datasource',
  'items/semantic-model/scaffold',
  'items/synapse-dedicated-sql-pool/[id]/clone',
  'items/synapse-dedicated-sql-pool/[id]/query-history',
  'items/synapse-dedicated-sql-pool/[id]/schema',
  'items/synapse-dedicated-sql-pool/[id]/script-out',
  'items/warehouse/[id]/query',
  'items/warehouse/[id]/schema',
  'items/warehouse/[id]/script-out',
  'items/warehouse/migrate/import',
  'items/workshop-app/[id]/run-action',
  'thread/analyze-in-powerbi',
  'thread/build-loom-report',
  'thread/build-powerbi-model',
  'thread/publish-as-api',
  'thread/warehouse-tables',
  'warehouse/history',
  'catalog/glossary',
  'catalog/register',
  'catalog/shortcut',
  'deployment-pipelines/[id]/deploy',
  'deployment-pipelines/[id]/stages/[stageId]/workspace',
  'deployment-pipelines/create',
  'deployment-pipelines/git/[workspaceId]/commit',
  'deployment-pipelines/git/[workspaceId]/connection',
  'deployment-pipelines/git/[workspaceId]/initialize',
  'deployment-pipelines/git/[workspaceId]/update',
  'items/ai-builder-model/[id]/predict',
  'items/ai-builder-model/[id]/publish',
  'items/ai-builder-model/[id]/train',
  'items/copilot-studio-action',
  'items/copilot-studio-action/[id]',
  'items/copilot-studio-agent',
  'items/copilot-studio-agent/[id]',
  'items/copilot-studio-agent/[id]/directline-token',
  'items/copilot-studio-agent/[id]/publish',
  'items/copilot-studio-channel',
  'items/copilot-studio-channel/[id]/publish',
  'items/copilot-studio-knowledge',
  'items/copilot-studio-knowledge/[id]',
  'items/copilot-studio-topic',
  'items/copilot-studio-topic/[id]',
  'items/copilot-template-library/[id]',
  'items/dataverse-table/[id]/columns',
  'items/dataverse-table/[id]/rows',
  'items/power-app/[id]/publish',
  'items/power-automate-flow/[id]/definition',
  'items/power-automate-flow/[id]/run',
  'items/power-automate-flow/[id]/runs',
  'items/dashboard/[id]',
  'items/dashboard/[id]/embed-token',
  'items/dashboard/[id]/pin',
  'items/dashboard/[id]/tile-embed-token',
  'items/dashboard/[id]/tile-query',
  'items/paginated-report/[id]',
  'items/report/[id]',
  'items/report/[id]/embed-token',
  'items/report/[id]/export',
  'items/report/[id]/pages',
  'items/report/[id]/publish',
  'items/report/[id]/paginated-embed-token',
  'items/scorecard/[id]',
  'items/scorecard/[id]/metric-value',
  'items/semantic-model/[id]',
  'items/semantic-model/[id]/datasource',
  'items/semantic-model/[id]/describe-bulk',
  'items/semantic-model/[id]/direct-lake',
  'items/semantic-model/[id]/embed-token',
  'items/semantic-model/[id]/measures',
  'items/semantic-model/[id]/refresh',
  'items/semantic-model/[id]/refresh-policy',
  'items/semantic-model/[id]/refresh-schedule',
  'items/semantic-model/[id]/refreshes',
  'items/semantic-model/[id]/roles',
  'items/semantic-model/[id]/take-over',
  'items/tracing',
  'items/tracing/[traceId]',
  'items/semantic-model/build',
  'items/semantic-model',
  'items/semantic-model/[id]/copilot-structure',
  'items/semantic-model/[id]/model',
  'items/semantic-model/aas-databases',
  'items/semantic-model/workspace-pane',
  'items/report',
  'items/dashboard',
  'items/scorecard',
  'items/paginated-report',
  'items/paginated-report/[id]/preview',
  'items/paginated-report/[id]/rdl',
  'items/paginated-report/[id]/render',
  'items/code-report/[id]/content',
  'items/code-report/[id]/render',
  'items/dataflow/[id]/refresh',
  'items/report/[id]/data-source',
  'items/copilot-studio-analytics/[id]',
  'items/dataverse-table',
  'items/dataverse-table/[id]',
  'items/dataverse-table/[id]/business-rules',
  'items/dataverse-table/[id]/keys',
  'items/dataverse-table/[id]/relationships',
  'items/dataverse-table/[id]/views',
  'items/plan/[id]/approval-callback',
  'items/rayfin-app/models',
  'items/sql-database',
  'items/sql-database/[id]',
  'items/warehouse/[id]/copy-into',
  'powerbi/[group]',
  'powerbi/access',
  'powerbi/datasources',
  'powerbi/endorsement',
  'powerbi/pipelines',
  'loom/capacities',
  'realtime-hub/streams',
  'powerbi/workspaces',
  'powerplatform/apps',
  'powerplatform/connectors',
  'powerplatform/connections',
  'powerplatform/environments',
  'powerplatform/environments/operation',
  'powerplatform/flows',
  'powerplatform/solutions',
  'powerplatform/tables',
];

/** A missing setting may answer before the rule; that is UNMEASURED, not a defect. */
const gated = (q) => ({ ...q, gated: true });
/** The open item, sent in `x-loom-item` with a random id. */
const fromItem = (type, q) => ({ ...q, item: type });
/** Synapse object names have no dash. */
const underscored = (q) => ({ ...q, underscored: true });
const NO_SCRIPT = 'the name is random, so there is no definition to run';
const KEYS_OF_RANDOM = 'asks for the keys of an object with a random name, which does not exist';

/** The refusals of Power BI calls for a caller without an account there (powerBiOwnAccountText() in lib/auth/own-account.ts). */
export const NO_POWER_BI_ACCOUNT = 'No signed-in user token is available to call Power BI as your identity. Sign out and sign back in, then retry. A Loom tenant admin can also do this for you.';
export const POWER_BI_ADMIN_ONLY = "This deployment calls Power BI with Loom's own identity (LOOM_POWERBI_USER_PASSTHROUGH=false), so only a tenant admin can do this here.";

/** One request per shared-service handler that can be asked safely. */
export const SHARED_REQUESTS = [
  // API Management
  empty('admin/scaling/apim'),
  empty('apim/backends'),
  noBody('apim/backends', 'DELETE'),
  empty('apim/service', 'PATCH'),
  empty('apim/subscriptions'),
  noBody('apim/subscriptions', 'DELETE'),
  empty('apim/subscriptions/[sid]', 'PATCH'),
  noBody('apim/subscriptions/[sid]/keys', 'GET', KEYS_OF_RANDOM),
  gated(empty('items/apim-api/[id]/operations')),
  gated(empty('items/apim-api/[id]/operations', 'PUT')),
  gated(noBody('items/apim-api/[id]/operations', 'DELETE')),
  empty('items/apim-api/[id]/revisions'),
  empty('items/apim-api/[id]', 'PUT'),
  ask('items/apim-api/[id]/test-call', 'POST', 'the API and the subscription are random names, so there is nothing to call', {
    body: { subscriptionId: RANDOM },
  }),
  empty('items/apim-product/[id]/apis'),
  noBody('items/apim-product/[id]/apis', 'DELETE'),
  empty('items/apim-product/[id]', 'PUT'),
  gated(noBody('marketplace/subscriptions/[sid]/keys', 'POST', KEYS_OF_RANDOM)),
  stored('POST', 'dab/[id]/publish'),
  stored('POST', 'items/aip-logic/[id]/publish'),
  stored('POST', 'items/loom-app-runtime/[id]/publish-api'),
  stored('POST', 'items/ontology-sdk/[id]/publish'),
  stored('POST', 'items/graphql-api/[id]/query', { body: { query: '{ __typename }' } }),

  // Business events, Event Hubs and Service Bus
  ...['business-events/topics', 'business-events/types'].flatMap((r) => [empty(r), noBody(r, 'DELETE')]),
  ask('azure/servicebus-entities', 'GET', 'names a namespace in a subscription that does not exist', {
    query: {
      namespaceId: `/subscriptions/00000000-0000-4000-8000-000000000000/resourceGroups/${RANDOM}`
        + `/providers/Microsoft.ServiceBus/namespaces/${RANDOM}`,
    },
    ...refuse(403, { code: 'not_deployment_resource', unsure: ['inventory_incomplete'] }),
  }),
  ask('eventhubs/authrules/[rule]/keys/regenerate', 'POST', 'names a key that does not exist; the handler answers 400', {
    query: { keyType: RANDOM },
  }),
  ask('eventhubs/authrules/[rule]/keys', 'POST', 'asks for the keys of an event hub and names none; the handler answers 400', {
    query: { scope: 'eventhub' },
  }),
  ask('eventhubs/authrules', 'GET', 'reads the policies of an event hub with a random name, which does not exist', {
    query: { eventHub: RANDOM },
  }),
  empty('eventhubs/capture', 'PUT'),
  gated(ask('eventhubs/data-explorer', 'POST', 'gives no event to send; the handler answers 400', {
    body: { op: 'send', hub: RANDOM },
  })),
  empty('eventhubs/geodr-actions'),
  empty('eventhubs/private-endpoints'),
  empty('eventhubs/schemagroups'),
  noBody('eventhubs/schemagroups', 'DELETE'),
  gated(ask('items/service-bus-namespace/data-explorer', 'POST', 'gives no message body, so nothing is sent; the handler answers 400', {
    body: { op: 'send', entity: RANDOM },
  })),
  gated(ask('items/service-bus-namespace', 'POST', 'asks for the keys of a policy and names none; the handler answers 400', {
    body: { action: 'list-keys' },
  })),
  ask('realtime-hub/http-source', 'POST', 'gives no event to send; the handler answers 400', { body: { eventHubName: RANDOM } }),
  gated(stored('POST', 'business-events/publish', { body: { typeId: RANDOM, subject: RANDOM, data: {} } })),
  stored('POST', 'items/adf-pipeline/[id]/copilot'),
  ...['GET', 'POST'].map((m) => stored(m, 'items/eventstream/[id]/activator')),
  stored('POST', 'items/eventstream/[id]/asa-sync', { body: { asaJobName: RANDOM } }),
  gated(stored('POST', 'items/eventstream/[id]/business-events', { body: { action: 'publish', id: RANDOM, payload: {} } })),
  stored('GET', 'items/eventstream/[id]/dedicated-hub'),
  stored('POST', 'items/eventstream/[id]/dedicated-hub', { body: { dedicated: false } }),
  stored('GET', 'items/eventstream/[id]/mirror-cdf'),
  stored('POST', 'items/eventstream/[id]/mirror-cdf'),
  stored('POST', 'items/eventstream/[id]/provision'),
  stored('POST', 'items/eventstream/[id]/source'),
  stored('GET', 'items/eventstream/[id]/sql-operator'),
  stored('POST', 'items/eventstream/[id]/sql-operator', { body: { action: 'save' } }),
  gated(stored('GET', 'items/kql-database/[id]/data-connections')),
  gated(stored('POST', 'items/kql-database/[id]/data-connections')),
  gated(stored('DELETE', 'items/kql-database/[id]/data-connections', { query: { name: RANDOM } })),

  // Synapse, Spark, compute and jobs
  gated(ask('deployment-pipelines/arm/[name]/operations', 'GET', 'names a deployment and a resource group that do not exist', {
    query: { rg: RANDOM },
  })),
  underscored(gated(ask('synapse/integration-runtimes', 'POST', KEYS_OF_RANDOM, { body: { name: RANDOM, action: 'authKeys' } }))),
  underscored(gated(empty('synapse/kqlscripts/[name]/run', 'POST', NO_SCRIPT))),
  underscored(gated(empty('synapse/sparkjobdefinitions/[name]/run', 'POST', NO_SCRIPT))),
  underscored(gated(noBody('synapse/sparkjobdefinitions/[name]/run', 'GET', 'the name is random, so there is no definition with runs to list'))),
  fromItem('linked-service', empty('synapse/linkedservices/test')),
  fromItem('notebook', empty('synapse/notebooks/[name]/run-cell')),
  fromItem('synapse-spark-pool', empty('items/synapse-spark-pool/[id]/submit')),
  forbidden(empty('items/synapse-dedicated-sql-pool/[id]/state')),
  forbidden(ask('loom/compute-targets/[id]/[verb]', 'POST', 'the action is a random word; the handler answers 400')),
  stored('POST', 'items/synapse-dedicated-sql-pool/[id]/query', { body: { sql: 'SELECT 1' } }),
  ...['clone', 'ctas', 'query'].map((r) => stored('POST', `items/databricks-sql-warehouse/[id]/${r}`)),
  stored('GET', 'items/synapse-pipeline/[id]/bind'),
  stored('POST', 'items/synapse-pipeline/[id]/bind', { body: { pipelineName: RANDOM } }),
  stored('POST', 'items/synapse-pipeline/[id]/copilot'),
  stored('POST', 'items/synapse-pipeline/[id]/debug'),
  stored('GET', 'items/synapse-pipeline/[id]'),
  stored('PUT', 'items/synapse-pipeline/[id]', { body: { properties: {} } }),
  stored('DELETE', 'items/synapse-pipeline/[id]'),
  stored('POST', 'items/synapse-pipeline/[id]/run'),
  stored('GET', 'items/synapse-pipeline/[id]/triggers'),
  stored('POST', 'items/synapse-pipeline/[id]/triggers'),
  ...['GET', 'PUT', 'DELETE'].map((m) => stored(m, 'items/dbt-job/[id]')),
  stored('POST', 'items/dbt-job/[id]/run'),
  stored('GET', 'items/dbt-job/[id]/runs'),
  ...['apply', 'diff', 'environments', 'plan', 'run'].map((r) => stored('POST', `transform/[id]/${r}`)),
  ...['GET', 'POST'].map((m) => stored(m, 'workspaces/[id]/task-flows/[flowId]/run')),

  // Notebook cells, serving endpoints, alerts, the Data API preview and compute
  ...['execute-spark', 'run'].map((r) => stored('POST', `items/notebook/[id]/${r}`, IN_WORKSPACE)),
  stored('GET', 'items/notebook/[id]/execute-spark', IN_WORKSPACE),
  ...['GET', 'DELETE'].map((m) => stored(m, 'items/notebook/[id]/runs/[runId]', IN_WORKSPACE)),
  stored('GET', 'spark-environment/[id]/validate', { query: { runId: 'spark:none:0' } }),
  gated(stored('POST', 'spark-environment/[id]/validate')),
  empty('notebook/[id]/execute'),
  ...['execute', 'session'].map((r) => noBody(`notebook/[id]/${r}`, 'GET', 'names no session; the handler answers 400')),
  noBody('notebook/[id]/session', 'DELETE', 'names no session; the handler answers 400'),
  ...['POST', 'PATCH', 'DELETE'].map((m) => stored(m, 'items/[type]/[id]/alerts')),
  ...['GET', 'POST', 'PATCH', 'DELETE'].map((m) => stored(m, 'items/model-serving-endpoint/[id]')),
  stored('POST', 'items/model-serving-endpoint/[id]/traffic'),
  stored('GET', 'items/model-serving-endpoint/[id]/metrics'),
  ...['GET', 'POST', 'PATCH', 'DELETE'].map((m) => stored(m, 'items/ml-model/[id]/endpoint')),
  stored('POST', 'dab/[id]/preview/graphql'),
  stored('POST', 'dab/[id]/preview/rest'),
  ...['aml/compute-instances', 'items/compute', 'items/evaluation', 'items/eventhouse/[id]/capacity', 'loom/shir',
  ].map((r) => forbidden(empty(r))),
  forbidden(empty('databricks/serving-endpoints')),
  forbidden(noBody('databricks/serving-endpoints', 'DELETE')),
  ...['admin/spark/uat-cleanup', 'governance/domains', 'items/ai-foundry-project', 'catalog/domains', 'catalog/permissions',
    'items/content-safety/blocklists', 'items/content-safety/blocklists/items',
  ].map((r) => empty(r)),
  ...['catalog/domains', 'catalog/permissions', 'items/content-safety/blocklists', 'items/content-safety/blocklists/items',
  ].map((r) => noBody(r, 'DELETE')),

  // Machine learning and AI objects, data quality, shares, streaming SQL and security
  fromItem('ml-experiment', empty('items/ml-experiment/submit')),
  empty('foundry/agents'),
  ask('aml/runs/[runId]', 'POST', 'the run is a random name, so there is nothing to clone', { body: { action: 'clone' } }),
  ask('items/ml-experiment/[id]/register', 'POST', 'the run is a random name, so there is no model to register', {
    body: { modelName: RANDOM },
  }),
  ...['bind', 'predict', 'register', 'stage'].map((r) => stored('POST', `items/ml-model/[id]/${r}`, { body: { modelName: RANDOM } })),
  ...['bind', 'predict', 'stage'].map((r) => stored('GET', `items/ml-model/[id]/${r}`)),
  stored('GET', 'items/ml-model/[id]/predict/status', { query: { runId: RANDOM } }),
  ...['GET', 'POST'].map((m) => gated(stored(m, 'items/data-quality/[id]/run'))),
  ...['GET', 'POST'].map((m) => stored(m, 'items/data-quality/[id]/checks')),
  ...['', '/preview'].map((r) => stored('GET', `items/dataset/[id]${r}`)),
  ...['artifact', 'artifacts'].map((r) => ask(`aml/runs/[runId]/${r}`, 'GET', 'asks for the files of a run with a random name, which does not exist', { query: { path: RANDOM } })),
  ...['metrics', 'traces'].map((r) => ask(`aml/runs/[runId]/${r}`, 'GET', `asks for the ${r} of a run with a random name, which does not exist`)),
  gated(stored('GET', 'items/[type]/[id]/monitoring')),
  gated(empty('marketplace/sharing/providers')),
  gated(empty('marketplace/sharing/providers/[name]')),
  gated(noBody('marketplace/sharing/catalogs', 'DELETE')),

  // SQL on the shared dedicated pool
  stored('POST', 'items/warehouse/[id]/query', { body: { sql: 'SELECT 1' } }),
  ...['GET', 'POST'].map((m) => stored(m, 'items/warehouse/[id]/copy-into')),
  ...['schema', 'script-out'].map((r) => stored('GET', `items/warehouse/[id]/${r}`)),
  stored('POST', 'items/synapse-dedicated-sql-pool/[id]/clone'),
  ...['query-history', 'schema', 'script-out'].map((r) => stored('GET', `items/synapse-dedicated-sql-pool/[id]/${r}`)),
  stored('GET', 'items/ontology/[id]/datasource'),
  empty('items/warehouse/migrate/import'),
  ...['analyze-in-powerbi', 'build-loom-report', 'build-powerbi-model', 'publish-as-api'].map((r) => stored('POST', `thread/${r}`, {
    body: { from: { id: RANDOM, type: 'warehouse' }, values: { targetType: 'semantic-model', sourceMode: 'query', query: 'SELECT 1 AS a', apiName: RANDOM, modelName: RANDOM, reportName: RANDOM, workspaceId: RANDOM } },
  })),
  stored('GET', 'thread/warehouse-tables', { query: { fromType: 'warehouse', fromId: RANDOM } }),
  ...['preview', 'run'].map((r) => stored('POST', `items/ai-enrichment/[id]/${r}`)),
  ...['GET', 'POST'].map((m) => stored(m, 'items/databricks-sql-warehouse/[id]/model')),
  stored('POST', 'items/materialized-lake-view/[id]/refresh'),
  stored('GET', 'items/semantic-model/[id]/roles'),
  stored('PUT', 'items/semantic-model/[id]/roles', { body: { roles: [] } }),
  stored('POST', 'items/semantic-model/[id]/roles', {
    query: { action: 'test' }, body: { roleName: RANDOM, effectiveUserName: RANDOM },
  }),
  noBody('items/tracing/[traceId]', 'GET', 'asks for a trace with a random id, which does not exist'),

  // Power BI lists, paginated reports and the model of a semantic model
  ...['report', 'semantic-model', 'scorecard', 'dashboard', 'paginated-report'].map((t) => ask(`items/${t}`, 'GET', 'names a workspace with a random id, which does not exist', {
    query: { workspaceId: RANDOM }, ...refuse(403, { error: NO_POWER_BI_ACCOUNT, unsure: [POWER_BI_ADMIN_ONLY] }),
  })),
  ...['render', 'preview'].map((r) => stored('POST', `items/paginated-report/[id]/${r}`)),
  stored('GET', 'items/paginated-report/[id]/rdl'),
  ...['GET', 'PUT'].map((m) => stored(m, 'items/code-report/[id]/content')),
  stored('POST', 'items/code-report/[id]/render'),
  stored('POST', 'items/dataflow/[id]/refresh', IN_WORKSPACE),
  stored('GET', 'items/report/[id]/data-source'),
  stored('PUT', 'items/report/[id]/data-source', { body: { dataSource: { kind: 'direct-query', target: 'lakehouse', sql: 'SELECT 1 AS a' } } }),
  stored('PUT', 'items/paginated-report/[id]/rdl', { body: { rdl: '<Report></Report>' } }),
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => stored(m, 'items/semantic-model/[id]/model')),

  // Installing, publishing and deploying; Fabric lists; activators; free DAX
  ask('apps/[id]/install', 'POST', 'names another server for a workspace with a random id, which does not exist', {
    body: { workspaceId: RANDOM, targetOverrides: { warehouseServer: RANDOM } },
  }),
  stored('POST', 'items/report/[id]/publish', { body: { target: 'powerbi' } }),
  stored('DELETE', 'items/report/[id]/publish'),
  stored('GET', 'deployment-pipelines/loom/[id]/stages/[stageId]/rules'),
  stored('PUT', 'deployment-pipelines/loom/[id]/stages/[stageId]/rules', { body: { rules: [] } }),
  stored('POST', 'deployment-pipelines/loom/[id]/deploy', { body: { sourceStageId: RANDOM, targetStageId: RANDOM } }),
  noBody('catalog/permissions', 'GET', 'names no source; the handler answers 400'),
  ask('catalog/lineage/item', 'GET', 'names a Fabric workspace and item with random names, which do not exist', {
    query: { source: 'onelake', id: RANDOM, workspaceId: RANDOM },
  }),
  ...['GET', 'PUT'].map((m) => stored(m, 'items/semantic-model/[id]/refresh-policy')),
  stored('GET', 'items/activator', IN_WORKSPACE),
  stored('POST', 'items/activator', { ...IN_WORKSPACE, body: { displayName: RANDOM } }),
  ...['GET', 'PUT', 'DELETE'].map((m) => stored(m, 'items/activator/[id]', IN_WORKSPACE)),
  ...['start', 'stop'].map((r) => stored('POST', `items/activator/[id]/${r}`, IN_WORKSPACE)),

  // Fabric
  empty('catalog/shortcut'),
  noBody('catalog/shortcut', 'DELETE'),
  ...['create', '[id]/deploy', '[id]/stages/[stageId]/workspace', 'git/[workspaceId]/connection',
  ].map((r) => empty(`deployment-pipelines/${r}`)),
];

const OWN_LIST = `lists what the caller may use; ${OTHER_RULE}`;

const OWN_ACCOUNT = "uses the caller's own Power BI or Power Platform account, or lists for anyone signed in; a probe session has no such account";
/** Power BI, Power Platform and Copilot Studio: that service decides. */
const OWN_ACCOUNT_ROUTES = {
  'items/ai-builder-model/[id]/predict': ['POST'],
  'items/ai-builder-model/[id]/publish': ['POST'],
  'items/ai-builder-model/[id]/train': ['POST'],
  'items/copilot-studio-action': ['GET', 'POST'],
  'items/copilot-studio-action/[id]': ['DELETE', 'PATCH'],
  'items/copilot-studio-agent': ['GET', 'POST'],
  'items/copilot-studio-agent/[id]': ['GET', 'PATCH', 'DELETE'],
  'items/copilot-studio-agent/[id]/directline-token': ['POST'],
  'items/copilot-studio-agent/[id]/publish': ['POST'],
  'items/copilot-studio-channel': ['GET'],
  'items/copilot-studio-channel/[id]/publish': ['POST'],
  'items/copilot-studio-knowledge': ['GET', 'POST'],
  'items/copilot-studio-knowledge/[id]': ['DELETE'],
  'items/copilot-studio-topic': ['GET', 'POST'],
  'items/copilot-studio-topic/[id]': ['GET', 'PATCH', 'DELETE'],
  'items/copilot-template-library/[id]': ['GET', 'POST', 'DELETE'],
  'items/dataverse-table/[id]/columns': ['POST'],
  'items/dataverse-table/[id]/rows': ['GET'],
  'items/power-app/[id]/publish': ['POST'],
  'items/power-automate-flow/[id]/definition': ['GET', 'PATCH', 'POST'],
  'items/power-automate-flow/[id]/run': ['POST'],
  'items/power-automate-flow/[id]/runs': ['GET'],
  'items/dashboard/[id]': ['DELETE', 'GET', 'PUT'],
  'items/dashboard/[id]/embed-token': ['POST'],
  'items/dashboard/[id]/pin': ['POST'],
  'items/dashboard/[id]/tile-embed-token': ['POST'],
  'items/paginated-report/[id]': ['GET'],
  'items/report/[id]': ['GET'],
  'items/report/[id]/embed-token': ['POST'],
  'items/report/[id]/export': ['POST'],
  'items/report/[id]/pages': ['GET'],
  'items/report/[id]/paginated-embed-token': ['POST'],
  'items/scorecard/[id]': ['GET', 'POST', 'PUT'],
  'items/scorecard/[id]/metric-value': ['GET'],
  'items/semantic-model/[id]': ['GET'],
  'items/semantic-model/[id]/datasource': ['GET', 'POST', 'PUT'],
  'items/semantic-model/[id]/describe-bulk': ['GET', 'POST'],
  'items/semantic-model/[id]/direct-lake': ['GET', 'POST', 'PUT'],
  'items/semantic-model/[id]/embed-token': ['POST'],
  'items/semantic-model/[id]/measures': ['POST'],
  'items/semantic-model/[id]/refresh': ['GET', 'POST'],
  'items/semantic-model/[id]/refresh-schedule': ['GET', 'PATCH'],
  'items/semantic-model/[id]/refreshes': ['GET', 'POST'],
  'items/semantic-model/[id]/take-over': ['POST'],
  'items/semantic-model/build': ['POST'],
  'powerbi/[group]': ['GET', 'POST', 'DELETE'],
  'powerbi/access': ['GET', 'POST', 'PUT', 'DELETE'],
  'powerbi/datasources': ['GET', 'POST'],
  'powerbi/endorsement': ['GET', 'PUT'],
  'powerbi/pipelines': ['GET', 'POST'],
  'items/copilot-studio-analytics/[id]': ['GET'],
  'items/dataverse-table': ['GET'],
  'items/dataverse-table/[id]': ['GET'],
  ...Object.fromEntries(['business-rules', 'keys', 'relationships', 'views'].map((r) => [`items/dataverse-table/[id]/${r}`, ['GET']])),
  'loom/capacities': ['GET'],
  'realtime-hub/streams': ['GET'],
  'powerbi/workspaces': ['GET'],
  'powerplatform/apps': ['GET', 'DELETE'],
  'powerplatform/connectors': ['GET'],
  'powerplatform/connections': ['GET', 'DELETE'],
  'powerplatform/environments': ['GET', 'POST', 'PATCH', 'DELETE'],
  'powerplatform/environments/operation': ['GET'],
  'powerplatform/flows': ['GET', 'POST', 'DELETE'],
  'powerplatform/solutions': ['GET', 'POST', 'DELETE'],
  'powerplatform/tables': ['GET', 'POST'],
};

/** Shared-service handlers that are not sent. */
export const SHARED_UNMEASURED = [
  ...['apim/apis', 'apim/backends', 'apim/developer-portal', 'apim/products', 'apim/service', 'apim/subscriptions',
    'eventhubs/capture', 'eventhubs/consumergroups', 'eventhubs/network', 'eventhubs/private-endpoints', 'eventhubs/schemagroups',
    'items/apim-api', 'items/apim-api/[id]', 'items/apim-api/[id]/operations', 'items/apim-api/[id]/revisions',
    'items/apim-product', 'items/apim-product/[id]', 'items/apim-product/[id]/apis',
    'items/event-hubs-namespace', 'items/eventstream/[id]/business-events', 'items/synapse-dedicated-sql-pool/[id]/state',
    'synapse/dataflows', 'synapse/datasets', 'synapse/integration-runtimes', 'synapse/kqlscripts', 'synapse/kqlscripts/[name]',
    'synapse/linkedservices', 'synapse/pipelines', 'synapse/sparkjobdefinitions',
    'synapse/sparkjobdefinitions/[name]', 'synapse/sqlscripts', 'synapse/triggers',
    'business-events/topics', 'business-events/types', 'spark/session-pool',
  ].map((r) => gap(r, 'GET', SIGNED_IN)),
  gap('admin/scaling/apim', 'GET', 'without the check it would read the real service'),
  gap('synapse/notebooks/[name]/run-cell', 'GET', `reads a Spark session its caller started; ${OTHER_RULE}`),
  gap('copilot/code-interpret', 'POST', 'without the check it would run the code it is given'),
  gap('spark/session-pool', 'POST', 'without the check it would start a Spark session'),
  gap('items/service-bus-namespace', 'GET', 'its one admin-only read takes no name, so without the check it would list real policies'),
  gap('eventhubs/hubs', 'GET', OWN_LIST),
  gap('marketplace/subscriptions', 'GET', OWN_LIST),
  gap('eventhubs/data-explorer', 'GET', 'without the check it would open a connection to receive from the event hub it names'),
  ...['apim/apis', 'apim/products', 'eventhubs/consumergroups', 'eventhubs/hubs', 'items/event-hubs-namespace',
    'synapse/dataflows', 'synapse/datasets', 'synapse/kqlscripts', 'synapse/linkedservices', 'synapse/pipelines',
    'synapse/sparkjobdefinitions', 'synapse/sqlscripts', 'synapse/triggers',
  ].flatMap((r) => ['POST', 'DELETE'].map((m) => gap(r, m, SENDS_WRITE))),
  ...['apim/import', 'items/apim-api', 'items/apim-product'].map((r) => gap(r, 'POST', SENDS_WRITE)),
  ...['synapse/kqlscripts/[name]', 'synapse/sparkjobdefinitions/[name]',
  ].flatMap((r) => ['PUT', 'DELETE'].map((m) => gap(r, m, SENDS_WRITE))),
  ...['apim/subscriptions/[sid]', 'items/apim-api/[id]', 'items/apim-product/[id]', 'items/service-bus-namespace',
    'marketplace/subscriptions/[sid]', 'synapse/integration-runtimes',
  ].map((r) => gap(r, 'DELETE', SENDS_WRITE)),
  gap('marketplace/subscriptions/[sid]', 'PATCH', SENDS_WRITE),
  gap('marketplace/subscriptions/[sid]/keys/regenerate', 'POST', 'without the check it would send a key rotation for the random name'),
  gap('marketplace/subscriptions', 'POST', 'without the check it would create a subscription'),
  gap('apim/developer-portal', 'POST', 'without the check it would publish the developer portal'),
  gap('eventhubs/network', 'PUT', 'an empty body is a valid change, so without the check it would write the network rules'),
  gap('items/synapse-dedicated-sql-pool/[id]/resume', 'POST', 'takes no input, so without the check it would resume the pool'),
  ...['aml/compute-instances', 'catalog/domains', 'databricks/serving-endpoints', 'governance/domains',
    'items/ai-foundry-project', 'items/ai-foundry-project/[id]', 'items/compute', 'items/compute/[id]',
    'items/content-safety/blocklists', 'items/content-safety/blocklists/items', 'items/evaluation',
    'items/eventhouse/[id]/capacity', 'loom/shir', 'monitor/alerts',
  ].map((r) => gap(r, 'GET', SIGNED_IN)),
  gap('items/[type]/[id]/alerts', 'GET', LISTS),
  ...['preview/probe', 'preview/schema'].map((r) => gap(`dab/[id]/${r}`, 'GET', 'takes no name, so without the check it would read the real runtime')),
  gap('notebook/[id]/session', 'POST', 'without the check it would start a Spark session'),
  gap('monitor/alerts', 'POST', SENDS_WRITE),
  gap('items/compute/[id]', 'DELETE', SENDS_WRITE),
  gap('items/ai-foundry-project/[id]', 'DELETE', SENDS_WRITE),
  ...['aml/compute-instances/[name]/start', 'aml/compute-instances/[name]/stop', 'foundry/computes/[id]/start',
    'items/compute/[id]/start', 'items/compute/[id]/stop',
  ].map((r) => gap(r, 'POST', SENDS_WRITE)),
  inputFirst('POST', 'aml/compute-instances/[name]/idle-shutdown'),
  ...['inputs', 'outputs'].flatMap((r) => ['PUT', 'DELETE'].map((m) => inputFirst(m, `items/stream-analytics-job/[name]/${r}`))),
  inputFirst('PUT', 'items/stream-analytics-job/[name]/query'),
  ...['state', 'test'].map((r) => inputFirst('POST', `items/stream-analytics-job/[name]/${r}`)),
  ...['aml/environments', 'foundry/agents', 'foundry/agents/[name]', 'items/automl/jobs/[name]', 'items/dataset',
    'items/prompt-flow', 'items/prompt-flow/[id]', 'items/warehouse/[id]/query-acceleration', 'marketplace/sharing/catalogs',
    'marketplace/sharing/providers', 'marketplace/sharing/providers/[name]', 'network/vpn-profile',
  ].map((r) => gap(r, 'GET', SIGNED_IN)),
  ...['dq/monitors', 'foundry/agents/[name]', 'items/automl/jobs/[name]', 'items/prompt-flow/[id]', 'marketplace/sharing/providers/[name]',
  ].map((r) => gap(r, 'DELETE', REAL_OBJECT)),
  gap('items/prompt-flow/[id]', 'PUT', REAL_OBJECT),
  gap('items/prompt-flow/[id]/run', 'POST', REAL_OBJECT),
  gap('foundry/agents/run', 'POST', REAL_OBJECT),
  gap('items/tracing', 'GET', LISTS),
  gap('items/plan/[id]/approval-callback', 'POST', 'takes a signed token, not a session'),
  ...['GET', 'POST'].map((m) => gap('items/semantic-model/[id]/copilot-structure', m, OTHER_RULE)),
  ...['GET', 'POST'].map((m) => gap('items/semantic-model/workspace-pane', m, OTHER_RULE)),
  gap('items/semantic-model/aas-databases', 'GET', SIGNED_IN),
  gap('items/rayfin-app/models', 'GET', SIGNED_IN),
  ...[['', 'GET'], ['', 'POST'], ['/[id]', 'GET'], ['/[id]', 'DELETE']].map(([r, m]) => gap(`items/sql-database${r}`, m, OTHER_RULE)),
  gap('items/data-science/home', 'GET', SIGNED_IN),
  gap('items/dataset/[id]/lineage', 'GET', 'not sent, because it reads the real jobs of the workspace'),
  inputFirst('GET', 'dq/monitors'),
  gap('aml/environments', 'PATCH', `changes a notebook item; ${OTHER_RULE}`),
  ...['items/dataset', 'items/prompt-flow'].map((r) => gap(r, 'POST', REAL_OBJECT)),
  ...['aml/environments', 'dq/monitors', 'items/warehouse/[id]/clone', 'items/warehouse/[id]/snapshots', 'items/warehouse/[id]/time-travel',
    'marketplace/sharing/query', 'semantic-model/metric-view',
  ].map((r) => inputFirst('POST', r)),
  ...['snapshots', 'time-travel'].map((r) => inputFirst('GET', `items/warehouse/[id]/${r}`)),
  ...['GET', 'POST'].map((m) => gap('items/[type]/[id]/security', m, 'answers by the type of the item, so a random type shows no refusal')),
  gap('items/automl/submit', 'POST', 'a missing setting answers before the rule, with 200'),
  gap('items/warehouse/[id]/query-acceleration', 'POST', REAL_OBJECT),
  ...['GET', 'POST'].map((m) => gap('databricks/unity-catalog/metric-views', m, 'without a Databricks workspace it answers before the rule, with 200')),
  gap('streaming-sql/status', 'GET', SIGNED_IN),
  ...['mv', 'query'].map((r) => gap(`streaming-sql/${r}`, 'POST', REAL_OBJECT)),
  gap('dq/run', 'POST', REAL_OBJECT),
  gap('mdm/golden-records', 'GET', 'its rule is reached only with a saved model of the caller'),
  ...['match', 'merge'].map((r) => gap(`mdm/${r}`, 'POST', 'its rule is reached only with a saved model of the caller')),
  gap('network/vpn-profile', 'POST', REAL_OBJECT),
  gap('warehouse/history', 'GET', 'takes no name, so without the check it would read the query history of the real pool'),
  ...['data-classification', 'quality-monitors'].map((r) => gap(`databricks/unity-catalog/${r}`, 'GET', 'without a Databricks workspace it answers before the rule, with 200')),
  ...[['sql-security', 'GET'], ['sql-security', 'POST'], ['statistics', 'GET'], ['statistics', 'POST'], ['ai-function', 'POST'], ['optimize', 'POST'],
  ].map(([r, m]) => gap(`items/[type]/[id]/${r}`, m, 'answers by the type of the item, so a random type shows no refusal')),
  ...['items/[type]/[id]/assist', 'items/[type]/[id]/security-roles/preview-as', 'items/[type]/[id]/visual-query', 'items/dataflow/profile',
    'items/semantic-model/scaffold', 'items/workshop-app/[id]/run-action',
  ].map((r) => inputFirst('POST', r)),
  inputFirst('DELETE', 'items/databricks-sql-warehouse/[id]/model'),
  gap('items/[type]/[id]/ai-function', 'GET', SIGNED_IN),
  inputFirst('GET', 'items/[type]/[id]/onelake-security/schema'),
  gap('items/workshop-app/[id]/run-action', 'OPTIONS', 'a browser preflight, which carries no session'),
  ...['catalog/glossary', 'catalog/shortcut', 'deployment-pipelines/git/[workspaceId]/connection'].map((r) => gap(r, 'GET', SIGNED_IN)),
  ...['catalog/glossary', 'catalog/register'].map((r) => inputFirst('POST', r)),
  ...['commit', 'initialize', 'update'].map((r) => gap(`deployment-pipelines/git/[workspaceId]/${r}`, 'POST', SENDS_WRITE)),
  ...['[id]/stages/[stageId]/workspace', 'git/[workspaceId]/connection'].map((r) => gap(`deployment-pipelines/${r}`, 'DELETE', SENDS_WRITE)),
  gap('items/dashboard/[id]/tile-query', 'POST', 'a random dashboard is not found with Analysis Services and goes to the own account of the caller with Power BI, so its answer shows no refusal'),
  ...Object.entries(OWN_ACCOUNT_ROUTES).flatMap(([r, methods]) => methods.map((m) => gap(r, m, OWN_ACCOUNT))),
];

/** Query key writes a domain admin is refused. Neither carries what the write needs. */
export const DOMAIN_REQUESTS = [
  { action: 'createQueryKey', why: 'no name is given, so no key can be created; without the check it answers 400' },
  { action: 'deleteQueryKey', why: 'no key is given, so no key can be deleted; without the check it answers 400' },
].map((q) => ({ ...q, route: 'ai-search/service', method: 'POST', body: { action: q.action } }));

/** An admin request per route family, so a refusal of everyone cannot go unnoticed. */
export const FAMILY_CONTROLS = [
  { ...noBody('ai-search/indexes/[name]', 'GET', NO_OBJECT), accepts: 404 },
  { ...noBody('items/ai-search-index/[id]/stats', 'GET', NO_ITEM), accepts: 404 },
  ask('items/vector-store/[id]/index', 'GET', 'asks whether an index with a random name exists', {
    query: { name: RANDOM },
  }),
  {
    ...empty('items/cosmos-gremlin-graph/[id]/query', 'POST', 'the body is {}, so no query runs; the handler answers 400'),
    accepts: 400,
  },
  ...[
    empty('adf/pipelines'),
    empty('foundry/model-deployments'),
    empty('items/apim-policy', 'PUT'),
    empty('monitor/action-groups'),
    empty('admin/capacity/utilization'),
    empty('items/synapse-spark-pool/[id]/scale'),
    empty('adx/continuous-exports'),
    empty('realtime-hub/provision'),
    ask('flightsql/session', 'POST', 'asks for a ticket that lasts 0 seconds; the handler answers 400', { body: { ttlSeconds: 0 } }),
    empty('eventhubs/schemagroups'),
    ask('items/service-bus-namespace', 'POST', 'asks for the keys of a policy and names none; the handler answers 400', {
      body: { action: 'list-keys' },
    }),
    empty('apim/backends'),
    empty('synapse/linkedservices/test'),
    empty('items/synapse-spark-pool/[id]/submit'),
    empty('items/synapse-dedicated-sql-pool/[id]/state'),
    ask('loom/compute-targets/[id]/[verb]', 'POST', 'the action is a random word; the handler answers 400'),
  ].map((q) => ({ ...q, accepts: 400 })),
  ask('lakehouse/preview', 'GET', 'names a container with a random name, which the handler does not know; it answers 404', {
    query: { container: RANDOM, path: RANDOM },
    accepts: 404,
  }),
];

/** An admin control holds on 2xx, or on the one other status it is written for. */
const controlHolds = (r, accepts) => Boolean(r.json) && ((r.status >= 200 && r.status < 300) || r.status === accepts);
const controlText = (accepts) => (accepts ? `2xx or ${accepts}` : '2xx');

const randomName = () => `role-policy-probe-${randomUUID().slice(0, 8)}`;

const nameFor = (q, name) => (q.underscored ? name.replaceAll('-', '_') : name);

/** The `x-loom-item` header of a request that names the open item: a type and a random id. */
export function accessItem(q, name = randomName()) {
  return q.item && `${q.item}/${name}`;
}

/** The URL path of a request, with random names filled in. */
export function accessPath(q, random = randomName()) {
  const name = nameFor(q, random);
  const query = Object.entries(q.query ?? {}).map(([k, v]) => `${k}=${v.replaceAll(RANDOM, name)}`).join('&');
  return `/api/${q.route.replace(/\[[^\]]+\]/g, name)}${query ? `?${query}` : ''}`;
}

/** The body of a request, with random names filled in. */
export function accessBody(q, name = randomName()) {
  return q.body === undefined ? undefined : JSON.parse(JSON.stringify(q.body).replaceAll(RANDOM, nameFor(q, name)));
}

/** `{route, method}` for every handler the access, PostgreSQL, resource and shared-service lists cover, routes relative to app/api. */
export function listAccessHandlers(apiRoot = API_ROOT) {
  const under = (root, deep) => listHandlers(join(apiRoot, root), { deep })
    .map((h) => ({ route: h.route ? `${root}/${h.route}` : root, method: h.method }));
  return [
    ...[...ACCESS_ROOTS, ...PG_ROOTS].flatMap((root) => under(root, true)),
    ...[...PG_ROUTES, ...RESOURCE_ROUTES, ...SHARED_ROUTES].flatMap((route) => under(route, false)),
  ];
}

/** The commit the handler list is read from, or null when the route files differ from it. */
export function sourceCommit(repoRoot = REPO_ROOT) {
  const git = (...args) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();
  try {
    if (git('status', '--porcelain', '--untracked-files=all', '--', API_DIR)) return null;
    return git('rev-parse', 'HEAD').toLowerCase();
  } catch {
    return null;
  }
}

/** The navigator GET used for the 401 row and the admin control. */
export const CONTROL_ROUTE = 'databases';

/** `{route, method}` for every handler exported by a route.ts under `root`. */
export function listHandlers(root = COSMOS_API_ROOT, { deep = true } = {}) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (deep && entry.name !== '__tests__') walk(join(dir, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
      } else if (/^route\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        const source = readFileSync(join(dir, entry.name), 'utf8');
        const names = [...source.matchAll(/^export\s+(?:async\s+function|function|const|let)\s+([A-Z]+)\b/gm)]
          .map((m) => m[1])
          .filter((n) => METHODS.includes(n));
        // A re-export would hide a method from the match above.
        const hidden = /^export\s*\*/m.test(source) || [...source.matchAll(/^export\s*\{([^}]*)\}/gm)]
          .some((m) => m[1].split(/\W+/).some((n) => METHODS.includes(n)));
        if (!names.length || hidden) {
          throw new Error(`cannot list the handlers of ${rel}/${entry.name}: export each method as \`export const X\``);
        }
        for (const method of names) out.push({ route: rel, method });
      }
    }
  };
  walk(root, '');
  return out;
}

/** The same answer as navigatorUsesLoomAccount() in lib/azure/loom-own-store.ts. */
export function navigatorSharesLoomAccount(env) {
  const account = (value) => {
    if (!value) return undefined;
    try {
      const url = new URL(value.includes('://') ? value : `https://${value}`);
      return url.hostname.split('.')[0].toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  };
  const own = account(env.LOOM_COSMOS_ENDPOINT);
  if (!own) return false;
  return env.LOOM_COSMOS_ACCOUNT?.toLowerCase() === own || account(env.LOOM_COSMOS_ACCOUNT_ENDPOINT) === own;
}

/**
 * The admin write: delete a random id from a container that does not exist.
 * A delete creates nothing, and the random container name matches no container,
 * so without the refusal Cosmos answers 404 and nothing changes.
 */
export function adminWriteRequest(database, token = randomUUID()) {
  return {
    route: 'items/action',
    method: 'POST',
    body: { op: 'delete', db: database, container: `role-policy-probe-${token}`, id: randomUUID() },
    why: 'a delete of a random id in a container that does not exist',
  };
}

const safeCode = (value) => (typeof value === 'string' && /^[A-Za-z0-9_]{1,48}$/.test(value) ? value : undefined);
const describe = (r) => (r.status === 0 ? 'no response' : `${r.status}${r.code ? ` ${r.code}` : r.json ? '' : ' (not JSON)'}`);

async function call(fetchImpl, baseUrl, path, { method = 'GET', body, cookie, item } = {}) {
  const headers = {};
  if (cookie) headers.cookie = `${COOKIE_NAME}=${cookie}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (item) headers['x-loom-item'] = item;
  try {
    const res = await fetchImpl(new URL(path, baseUrl).toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let json = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') json = parsed;
    } catch { /* an edge error page, or build-marker.txt */ }
    return { status: res.status, json, code: safeCode(json?.code), text };
  } catch {
    return { status: 0, json: null, code: undefined, text: '' };
  }
}

/** Judge a refusal row. Anything the console's own handler did not say is unmeasured. */
function judge(r, status, code) {
  if (!r.json) return 'UNMEASURED';
  if (r.status === status && (code === undefined || r.code === code)) return 'PASS';
  return 'DEFECT';
}

/** The console has no value for a setting this handler needs. */
const unconfigured = (r) => r.code === 'not_configured' || Boolean(r.json?.gate?.missing)
  || (r.status === 503 && r.json?.gated === true);

/**
 * Judge an answer against a refusal named by status and code or error text. A
 * setting the console lacks, a failure (500, 502, 504) or an answer listed in
 * `unsure` came before the rule, or says it could not be applied.
 */
function judgeRefusal(r, { status, code, error, unsure = [] }) {
  if (!r.json) return 'UNMEASURED';
  if (r.status === status && (code === undefined ? r.json.error === error : r.code === code)) return 'PASS';
  const failed = [500, 502, 504].includes(r.status);
  return unconfigured(r) || failed || unsure.includes(r.code) || unsure.includes(r.json.error) ? 'UNMEASURED' : 'DEFECT';
}

async function buildSha(fetchImpl, baseUrl) {
  const r = await call(fetchImpl, baseUrl, '/build-marker.txt');
  return r.status === 200 ? (/\bsha=([0-9a-f]{7,40})\b/i.exec(r.text)?.[1].toLowerCase() ?? null) : null;
}

/**
 * @param {object} a
 * @param {string} a.baseUrl
 * @param {{nonAdmin: string|null, admin: string|null, domainAdmin?: string|null}} a.sessions cookie values
 * @param {string|null} a.sourceSha commit the handler lists were read from
 * @returns {Promise<{rows: object[], sha: string|null, exitCode: 0|1|2}>}
 */
export async function runProbe({
  baseUrl, sessions, env = {}, expectedSha = '', sourceSha = null,
  handlers = listHandlers(), accessHandlers = listAccessHandlers(), fetchImpl = fetch,
}) {
  const rows = [];
  const add = (route, method, as, expected, got, verdict, declared = false) =>
    rows.push({ route, method, as, expected, got, verdict, declared });
  const path = (route) => `/api/cosmos/${route}`;

  // ── which build is this ──────────────────────────────────────────────────
  const sha = await buildSha(fetchImpl, baseUrl);
  const want = expectedSha.trim().toLowerCase();
  if (!sha) add('/build-marker.txt', 'GET', 'no session', 'a commit sha', 'unreadable', 'UNMEASURED');
  else if (want && !/^[0-9a-f]{7,40}$/.test(want)) {
    add('/build-marker.txt', 'GET', 'no session', 'expected_sha of 7-40 hex', 'expected_sha is not a sha', 'UNMEASURED');
  } else if (want) {
    const same = sha.startsWith(want) || want.startsWith(sha);
    add('/build-marker.txt', 'GET', 'no session', want, sha, same ? 'PASS' : 'DEFECT');
  }

  // Both lists and both request tables describe this checkout. Against another
  // build they are not the handler list, and `why` may not hold, so stop here.
  const source = sourceSha?.toLowerCase();
  if (!sha || !source || !(source.startsWith(sha) || sha.startsWith(source))) {
    add('handler list', '-', '-', sha ? `read at ${sha}` : 'the running commit',
      source ? `read at ${source}; nothing sent` : 'no clean commit; nothing sent', 'UNMEASURED');
    return finish(rows, sha);
  }

  // ── the handler list and the request table must be the same set ──────────
  const key = (h) => `${h.method} ${h.route}`;
  const found = new Set(handlers.map(key));
  const known = new Map(PROBE_REQUESTS.map((q) => [key(q), q]));
  for (const h of handlers) {
    if (!known.has(key(h))) add(path(h.route), h.method, 'non-admin', 'a probe request', 'none declared', 'DEFECT');
  }
  for (const q of PROBE_REQUESTS) {
    if (!found.has(key(q))) add(path(q.route), q.method, 'non-admin', 'a route file', 'no such handler', 'DEFECT');
  }

  // ── no session ───────────────────────────────────────────────────────────
  const anon = await call(fetchImpl, baseUrl, path(CONTROL_ROUTE));
  add(path(CONTROL_ROUTE), 'GET', 'no session', '401', describe(anon), judge(anon, 401));

  // ── non-admin ────────────────────────────────────────────────────────────
  let nonAdminOk = false;
  if (sessions.nonAdmin) {
    const me = await call(fetchImpl, baseUrl, '/api/me', { cookie: sessions.nonAdmin });
    nonAdminOk = me.status === 200 && me.json?.authenticated === true && me.json?.isTenantAdmin === false;
    add('/api/me', 'GET', 'non-admin', '200 signed in, not admin',
      nonAdminOk ? '200 signed in, not admin' : `${describe(me)}, session not confirmed`,
      nonAdminOk ? 'PASS' : 'UNMEASURED');
  } else {
    add('/api/me', 'GET', 'non-admin', '200 signed in, not admin', 'no session minted', 'UNMEASURED');
  }
  for (const h of handlers) {
    const q = known.get(key(h));
    if (!q) continue;
    if (!sessions.nonAdmin) {
      add(path(q.route), q.method, 'non-admin', '403 admin_only', 'not sent', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, path(q.route), { method: q.method, body: q.body, cookie: sessions.nonAdmin });
    let verdict = r.status === 401 ? 'UNMEASURED' : judge(r, 403, 'admin_only');
    if (verdict === 'PASS' && !nonAdminOk) verdict = 'UNMEASURED';
    add(path(q.route), q.method, 'non-admin', '403 admin_only', describe(r), verdict);
  }

  // ── AI Search, vector store, graph, PostgreSQL, resource, shared ─────────
  const requests = [...ACCESS_REQUESTS, ...PG_REQUESTS, ...RESOURCE_REQUESTS, ...SHARED_REQUESTS];
  const gaps = [...ACCESS_UNMEASURED, ...PG_UNMEASURED, ...RESOURCE_UNMEASURED, ...SHARED_UNMEASURED];
  const listed = [...requests, ...gaps];
  const listedKeys = new Set(listed.map(key));
  const onDisk = new Set(accessHandlers.map(key));
  for (const h of accessHandlers) {
    if (!listedKeys.has(key(h))) add(`/api/${h.route}`, h.method, 'non-admin', 'a probe request or a declared gap', 'none declared', 'DEFECT');
  }
  for (const q of listed) {
    if (!onDisk.has(key(q))) add(`/api/${q.route}`, q.method, 'non-admin', 'a route file', 'no such handler', 'DEFECT');
  }
  for (const g of gaps) {
    add(`/api/${g.route}`, g.method, 'non-admin', 'not sent', g.reason, 'UNMEASURED', true);
  }
  for (const q of requests) {
    if (!onDisk.has(key(q))) continue;
    const route = `/api/${q.route}`;
    const named = typeof q.refusal === 'object' ? q.refusal : null;
    const expected = named ? `${named.status} ${named.code ?? 'with the text of the rule'}` : q.refusal === 'forbidden' ? '403 forbidden'
      : q.refusal === 'item' ? '403 admin_only (item access answers first)'
        : q.refusal === 'lookup' ? '404 (the lookup answers first)' : '403 admin_only';
    if (!sessions.nonAdmin) {
      add(route, q.method, 'non-admin', expected, 'not sent', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, accessPath(q), {
      method: q.method, body: accessBody(q), cookie: sessions.nonAdmin, item: accessItem(q),
    });
    let declared = false;
    let verdict = named ? judgeRefusal(r, named) : judge(r, 403, q.refusal === 'forbidden' ? undefined : 'admin_only');
    if (q.refusal === 'forbidden' && verdict === 'PASS' && r.json.error !== 'forbidden') verdict = 'DEFECT';
    // A 404 from the item lookup says nothing about the role check behind it.
    if (q.refusal === 'item' && r.status === 404 && r.code === 'not_found') [verdict, declared] = ['UNMEASURED', true];
    if (q.refusal === 'lookup' && r.status === 404 && r.json?.ok === false) [verdict, declared] = ['UNMEASURED', true];
    if (r.status === 401 || (q.gated && unconfigured(r))) verdict = 'UNMEASURED';
    if (verdict === 'PASS' && !nonAdminOk) verdict = 'UNMEASURED';
    add(route, q.method, 'non-admin', expected, describe(r), verdict, declared);
  }
  for (const q of FAMILY_CONTROLS) {
    const route = `/api/${q.route}`;
    if (!sessions.admin) {
      add(route, q.method, 'admin', controlText(q.accepts), 'no admin identity', 'UNMEASURED');
      continue;
    }
    const r = await call(fetchImpl, baseUrl, accessPath(q), { method: q.method, body: accessBody(q), cookie: sessions.admin });
    add(route, q.method, 'admin', controlText(q.accepts), describe(r),
      controlHolds(r, q.accepts) ? 'PASS' : 'UNMEASURED');
  }

  // ── domain admin ─────────────────────────────────────────────────────────
  const service = '/api/ai-search/service';
  const keysRow = (got, verdict, declared) =>
    add(service, 'GET', 'domain-admin', '200 without admin or query keys', got, verdict, declared);
  const writeKeyRow = (q, got, verdict, declared) =>
    add(service, `POST ${q.action}`, 'domain-admin', '403 admin_only', got, verdict, declared);
  if (!sessions.domainAdmin) {
    const none = 'no domain admin group configured (LOOM_PROBE_DOMAIN_ADMIN_GROUP)';
    keysRow(none, 'UNMEASURED', true);
    for (const q of DOMAIN_REQUESTS) writeKeyRow(q, none, 'UNMEASURED', true);
  } else {
    const me = await call(fetchImpl, baseUrl, '/api/me', { cookie: sessions.domainAdmin });
    if (!(me.status === 200 && me.json?.authenticated === true && me.json?.isTenantAdmin === false)) {
      keysRow('not sent: session not confirmed as a non-tenant-admin', 'UNMEASURED');
      for (const q of DOMAIN_REQUESTS) writeKeyRow(q, 'not sent: session not confirmed', 'UNMEASURED');
    } else {
      // A 200 also shows the console took this session for a domain admin.
      const r = await call(fetchImpl, baseUrl, service, { cookie: sessions.domainAdmin });
      if (r.status !== 200 || !r.json) keysRow(describe(r), 'UNMEASURED');
      else {
        // Field names only; no value is read into the table.
        const field = r.json.adminKeys;
        const present = Boolean(field) && ('primaryKey' in field || 'secondaryKey' in field);
        const restricted = typeof field?.restricted === 'string';
        const queryRestricted = typeof r.json.queryKeys?.restricted === 'string';
        keysRow(`200, admin key fields ${present ? 'present' : 'absent'}${restricted ? ', marked restricted' : ''}`
          + `, query keys ${queryRestricted ? 'marked restricted' : 'not marked restricted'}`,
        !present && restricted && queryRestricted ? 'PASS' : 'DEFECT');
      }
      // Without a 200 above, a refusal here would not be about these two writes.
      for (const q of DOMAIN_REQUESTS) {
        if (r.status !== 200 || !r.json) {
          writeKeyRow(q, 'not sent: session not shown to be a domain admin', 'UNMEASURED');
          continue;
        }
        const w = await call(fetchImpl, baseUrl, service, { method: q.method, body: q.body, cookie: sessions.domainAdmin });
        writeKeyRow(q, describe(w), w.status === 401 ? 'UNMEASURED' : judge(w, 403, 'admin_only'));
      }
    }
  }

  // ── admin ────────────────────────────────────────────────────────────────
  const writeRow = (got, verdict) => add('/api/cosmos/items/action', 'POST', 'admin', '403 loom_own_store', got, verdict);
  if (!sessions.admin) {
    add(path(CONTROL_ROUTE), 'GET', 'admin', '2xx', 'no admin identity', 'UNMEASURED');
    writeRow('no admin identity', 'UNMEASURED');
  } else {
    const control = await call(fetchImpl, baseUrl, path(CONTROL_ROUTE), { cookie: sessions.admin });
    const controlOk = controlHolds(control);
    add(path(CONTROL_ROUTE), 'GET', 'admin', '2xx', describe(control), controlOk ? 'PASS' : 'UNMEASURED');
    if (!controlOk) writeRow('not sent: admin control failed', 'UNMEASURED');
    else if (!navigatorSharesLoomAccount(env)) {
      writeRow('not sent: navigator account not shown to be the Loom account', 'UNMEASURED');
    } else {
      const q = adminWriteRequest(env.LOOM_COSMOS_DATABASE || 'loom');
      const r = await call(fetchImpl, baseUrl, path(q.route), { method: q.method, body: q.body, cookie: sessions.admin });
      let verdict = judge(r, 403, 'loom_own_store');
      // Neither of these reached the refusal being probed.
      if (r.status === 401 || r.code === 'admin_only' || r.code === 'not_configured') verdict = 'UNMEASURED';
      writeRow(describe(r), verdict);
    }
  }

  const after = await buildSha(fetchImpl, baseUrl);
  if (sha && after !== sha) {
    add('/build-marker.txt', 'GET', 'no session', `${sha} throughout`, after ?? 'unreadable', 'UNMEASURED');
  }

  return finish(rows, sha);
}

function finish(rows, sha) {
  const exitCode = rows.some((r) => r.verdict === 'DEFECT') ? 1
    : rows.some((r) => r.verdict !== 'PASS' && !r.declared) ? 2 : 0;
  return { rows, sha, exitCode };
}

export function summaryTable({ rows, sha, exitCode }) {
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  return [
    `## Role-policy probe: ${['PASS', 'DEFECT', 'UNMEASURED'][exitCode]}`,
    '',
    `Running commit: ${sha ?? 'unreadable'}. ${count('PASS')} pass, ${count('DEFECT')} defect, ${count('UNMEASURED')} unmeasured`
      + ` (${rows.filter((r) => r.declared).length} of them declared gaps).`,
    '',
    '| route | method | session | expected | got | result |',
    '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.route} | ${r.method} | ${r.as} | ${r.expected} | ${r.got} | ${r.verdict} |`),
    '',
  ].join('\n');
}

/**
 * Short-lived cookies: a random non-admin with no groups, the automation admin,
 * and (when a domain admin group and tenant id are given) a random member of it.
 */
export function mintSessions({ secret, adminOid, domainAdminGroup, tenantId, mask = () => {} }) {
  const mint = (oid, name, claims = {}) => {
    const cookie = mintLoomSessionCookie(
      { oid, name, upn: `${name}@automation.invalid`, email: `${name}@automation.invalid`, ...claims },
      900,
      secret,
    );
    mask(cookie);
    return cookie;
  };
  if (!secret) return { nonAdmin: null, admin: null, domainAdmin: null };
  let admin = null;
  if (adminOid?.trim()) {
    try {
      admin = mint(adminOid, 'role-policy-probe-admin');
    } catch {
      console.log('::warning::the admin object id was refused by the session minter; admin rows are unmeasured.');
    }
  }
  const group = domainAdminGroup?.trim();
  const tid = tenantId?.trim();
  const domainAdmin = group && tid
    ? mint(randomUUID(), 'role-policy-probe-domain', { tid, groups: [group] })
    : null;
  return { nonAdmin: mint(randomUUID(), 'role-policy-probe-user'), admin, domainAdmin };
}

async function main(env) {
  let base;
  try {
    base = new URL(env.LOOM_URL ?? '');
  } catch { /* reported below */ }
  if (base?.protocol !== 'https:') {
    console.log('::error::LOOM_URL must be an https URL; nothing was probed.');
    return 2;
  }
  const sessions = mintSessions({
    secret: env.SESSION_SECRET,
    adminOid: env.LOOM_AUTOMATION_OID,
    domainAdminGroup: env.LOOM_PROBE_DOMAIN_ADMIN_GROUP,
    tenantId: env.LOOM_TENANT_ID,
    mask: env.GITHUB_ACTIONS ? (v) => console.log(`::add-mask::${v}`) : undefined,
  });
  const result = await runProbe({
    baseUrl: base.origin, sessions, env, expectedSha: env.EXPECTED_SHA ?? '', sourceSha: sourceCommit(),
  });
  const table = summaryTable(result);
  console.log(table);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, table);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.env).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.log(`::error::the probe did not complete: ${e.message}`);
      process.exitCode = 2;
    },
  );
}
