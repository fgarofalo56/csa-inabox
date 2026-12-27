/**
 * Every route handler that reaches a mutating function of the shared Event
 * Hubs, Service Bus, API Management, Synapse, IoT Hub, Data Explorer,
 * Databricks and Stream Analytics
 * management clients applies an approved access check. The census reads ALL
 * route files and follows their imports through `lib` and `app`, so a new route
 * is covered the day it is added, and a new client function counts as mutating
 * unless its name is on the read list. `shared-service-access.test.ts` covers
 * the order: the check runs before the call.
 *
 * Databricks job functions are counted in every route. The other Databricks,
 * Stream Analytics and Livy functions are counted only in the routes that PAGES
 * names, which include `api/databricks/*`.
 *
 * What it cannot see: the strongest check in a handler counts for everything
 * that handler does. One admin check covers all its actions, also when the
 * check runs for one of them only.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import ts from 'typescript';

const ROOT = join(__dirname, '../../..');

const READS = '(get|list|read|parse|query|shape|resolve|empty)\\w*|\\w+(ConfigGate|ResourceId|Enabled|Failure|Base|Scope|Uri|Target)|with\\w+|slugSid|pagedGet|apimBase|devBase|iso8601Duration|waitForOnline'
  + '|isAllPurposeCluster|(register|clear)PendingStatement|cancelStatement|cancelByClientId|asaDefaultLocation|compileQuery|livyErrorDetail|normalizeLivyOutput|defaultSparkPool';
/** Functions named like a read that return a secret or stored messages. */
const NOT_A_READ = /^(get\w*Keys|list\w*Keys|get\w*Secret\w*|get\w*Token)$/;
const CLIENTS = new Set([
  'eventhubs-client', 'eventhubs-data-client', 'servicebus-client', 'servicebus-data-client', 'synapse-artifacts-client',
  'synapse-dev-client', 'synapse-pool-arm', 'apim-client', 'iothub-client', 'kusto-arm-client', 'databricks-client',
  'stream-analytics-client', 'synapse-livy-client',
]);
/**
 * Running, changing or deleting a Databricks job needs a check of that very job:
 * its id is often kept in editable state, where access to the item is not enough.
 */
const JOBS = new Set(['createJob', 'runJob', 'updateJob', 'deleteJob']);
const OWN_JOB_CHECK = /^(resolveAuthorizedJobId|mayRunTaggedJob|ownDbtJobId|loadScopedJob|jobOwnerMarker)\(|^denyDatabricksObject\([^,]*, 'job'/;
/**
 * Apart from the job functions, these clients are counted in the routes of their
 * own services and items. A GET runs only SQL that the route itself writes.
 */
const PAGE_CLIENTS = new Set(['databricks-client', 'stream-analytics-client', 'synapse-livy-client']);
const PAGES = /^app\/api\/(new|databricks|synapse|spark|copilot\/code-interpret|items\/(databricks-[\w-]+|stream-analytics-job|eventstream|semantic-model))\//;
const SQL = new Set(['executeStatement', 'runWarehouseStatement']);
const isMutating = (name: string) => !/^[A-Z]/.test(name) && (NOT_A_READ.test(name) || !new RegExp(`^(${READS})$`).test(name));

/** The pages of the shared services themselves, for the population check. */
const SERVICE_ROUTES = /^app\/api\/(eventhubs|apim|synapse|loom\/compute-targets\/\[id\]|items\/(event-hubs-namespace|service-bus-namespace|apim-product|synapse-dedicated-sql-pool)|items\/apim-api\/(route|\[id\]\/(route|operations|revisions)))(\/|\.|$)/;
/** Functions that return stored messages and change nothing: read access is enough. */
const READ_ENOUGH = new Set(['peekEvents', 'peekMessages']);

/** Settings of a whole service: a tenant admin, whatever the item role. */
const ADMIN_ONLY = new Set([
  'updateNetworkRuleSet', 'approvePrivateEndpointConnection', 'rejectPrivateEndpointConnection', 'createDisasterRecoveryConfig',
  'deleteDisasterRecoveryConfig', 'initiateGeoDrFailover', 'createSchemaGroup', 'deleteSchemaGroup', 'updateEventHubCapture',
  'upsertBackend', 'deleteBackend', 'publishPortalRevision',
  'createNamespaceAuthRule', 'deleteNamespaceAuthRule', 'listNamespaceKeys', 'regenerateNamespaceKeys',
]);
/** Compute state and size: at least the Scale role. */
const SCALE_ONLY = new Set([
  'updateApimSku',
  'resumePool', 'pausePool', 'scalePool', 'resumeDedicatedPool', 'pauseDedicatedPool', 'updateDedicatedPoolSku', 'updateKustoClusterSku',
  'startKustoCluster', 'stopKustoCluster', 'deleteKustoCluster',
  'createCluster', 'editCluster', 'startCluster', 'restartCluster', 'terminateCluster', 'permanentDeleteCluster',
  'installClusterLibraries', 'uninstallClusterLibraries',
]);
const ADMIN_CHECK = /^(withTenantAdmin|requireTenantAdmin)\(/;
const SCALE_CHECK = /^(withDlzAccess|denyIfNoDlzAccess)\(|^enforceCapability\([^]*'Admin'/;
/** Checks that need write access to an item (each defaults to write). */
const WRITE_CHECK = /^(authorizeDatabricksJobItem|authorizeNotebookItem|denyApimObjectAccess|createEntityForItem|withWorkspaceOwner|loadOwnedItem|loadKustoItem|readModelState|authorizeDatabricksPipelineItem|authorizeItemWorkspace|authorizeNotebookWrite|deleteOwnedItem|resolveBinding|persistBinding|guardAdxItemRequest|guardSynapseItemRequest)\((?![^]*allowReadRoles: *true)|^authorize(AndBind)?Item\([^]*write: true|^(denySynapse(Work|Object|Run)|changeSynapseObject|deleteSynapseObject|saveSynapseObject(For)?|denyApimObject|denyItemHub|denySubscriptionAccess|denyDatabricks(Work|Object)|createDatabricksObject|denyWarehouseChange|denyAsaJob|refItemAccess|runSynapsePipeline)\(|^denyEntityAccess\([^]*'(write|addReader)'/;
const READ_CHECK = /^denyEntityAccess\(/;

/** The object is new, or recorded by the server as the item's own. */
const OWN_OBJECT_CHECK = /^(createItemSynapsePipeline|publishItemApi|ensureItemHub|itemMayUseHub|ownArtifactName|itemOwnsArtifact|adxDatabaseOfLoadedItem|readFollowerAttach)\(/;
/**
 * Library functions that take no name or key from the request, each with what
 * bounds it: `file#declaration: function`. A new entry needs the same.
 */
const BOUNDED = new Map<string, string>([
  // Bringing the paused pool online for work that was authorized before it.
  ['lib/install/provisioning-engine.ts#prewarmDedicatedPool: resumePool', 'an install'],
  ['lib/install/provisioners/warehouse.ts#ensurePoolOnline: resumePool', 'an install'],
  ['lib/azure/access-policy-client.ts#enforceAccessGrant: resumePool', 'an approved access grant'],
  // The deployment's own housekeeping.
  ['lib/azure/spark-pool-recovery.ts#defaultRecoverDeps: deleteSparkPool', 'the internal token of the keep-warm job'],
  ['lib/azure/spark-pool-recovery.ts#defaultRecoverDeps: upsertSparkPool', 'the internal token of the keep-warm job'],
  ['lib/azure/spark-run-cleanup.ts#cancelUatRunSparkWork: cancelSparkBatchJob', 'the ledger of one test run'],
  ['lib/azure/shared-kql-db-teardown.ts#defaultDeps: deleteKustoDatabase', 'the database named after the deleted workspace'],
  ['lib/azure/resource-teardown.ts#teardownItemBackend: deleteJob', 'the server-owned receipt of the item being deleted'],
  ['lib/azure/resource-teardown.ts#teardownItemBackend: permanentDeleteCluster', 'the server-owned receipt of the item being deleted'],
  // The cluster Loom made for itself, or the one the deployment names.
  ['lib/azure/databricks-default-cluster.ts#createDefaultOnce: createCluster', 'the default cluster'],
  ['lib/azure/databricks-default-cluster.ts#ensureRunnableCluster: startCluster', 'the default cluster'],
  ['lib/azure/databricks-default-cluster.ts#resolveByName: startCluster', 'the default cluster'],
  ['lib/azure/spark-session-pool.ts#warmOneDatabricks: startCluster', 'a cluster resolveAuthorizedClusterId allows, or a tenant admin'],
  // The key goes into the item's own Stream Analytics job, never into a response.
  ['lib/azure/eventstream-standup.ts#standUpEventstreamAzure: listNamespaceKeys', 'server use only'],
  // The hub name is derived from the eventstream id.
  ['lib/azure/mirror-cdf-producer.ts#drainMirrorCdf: sendEvents', 'the hub of the eventstream'],

  // Copilot: `lib/copilot/__tests__/data-service-tools.test.ts` runs these tools with and without the role.
  ['lib/azure/copilot-orchestrator.ts#buildDefaultRegistry: resumePool', 'withScaleRole'],
  ['lib/admin/self-audit.ts#applyFix: ensureEventHub', 'withAdminRole, and isTenantAdmin in the admin route'],
  ['lib/admin/self-audit.ts#applyFix: ensureConsumerGroup', 'withAdminRole, and isTenantAdmin in the admin route'],
  // The general Copilot tools pass the Data Factory backend, which never selects these.
  ['lib/azure/adf-resource-ops.ts#SYNAPSE_DELETERS: deletePipeline', 'the pipeline Copilot checks the object first'],
  ['lib/azure/adf-resource-ops.ts#SYNAPSE_DELETERS: deleteTrigger', 'the pipeline Copilot checks the object first'],
  ['lib/azure/adf-resource-ops.ts#SYNAPSE_DELETERS: deleteSynapseIr', 'the pipeline Copilot checks the object first'],
]);

const INSTALL = 'provisions items the caller has just created in a workspace of their own';
const OWN_JOB = 'continues a job named by a signed handle, after a check of access to its lakehouse';
const NOTEBOOK = 'authorize without read: write access to the notebook, and a path inside it';
const SEED = 'runs a fixed sample-data script after a workspace check';
const INGEST = 'resolveItemAccessByOid and canWrite on the model; the names come from its id';
/** Routes whose check this census does not recognise by name: `route VERB: function`, each with what bounds it. */
const EXEMPT = new Map<string, string>([
  ['app/api/apps/[id]/install/route.ts POST: createLivySessionAsync', SEED],
  ['app/api/apps/[id]/install/route.ts POST: submitLivyStatement', SEED],
  ['app/api/apps/[id]/install/route.ts POST: submitSparkBatchJob', INSTALL],
  ['app/api/apps/supercharge/seed/route.ts POST: createLivySessionAsync', SEED],
  ['app/api/apps/supercharge/seed/route.ts POST: submitLivyStatement', SEED],
  ['app/api/learn/notebook-import/route.ts POST: submitSparkBatchJob', INSTALL],
  ['app/api/items/data-product-template/[id]/instantiate/route.ts POST: submitSparkBatchJob', INSTALL],
  ['app/api/deployment-pipelines/loom/[id]/deploy/route.ts POST: submitSparkBatchJob', INSTALL],
  ['app/api/deployment-pipelines/loom/[id]/approvals/[requestId]/route.ts POST: submitSparkBatchJob', INSTALL],
  ['app/api/items/materialized-lake-view/[id]/refresh/route.ts POST: submitSparkBatchJob', 'loadMlvItem: the owner of the workspace'],
  ['app/api/items/report/[id]/refresh/route.ts POST: submitSparkBatchJob', 'loadContentBackedItem: the owner of the workspace'],
  ['app/api/lakehouse/maintenance/route.ts GET: submitLivyStatement', 'continues the caller\'s own stored job, which POST authorized with write access'],
  ['app/api/lakehouse/table-stats/route.ts GET: createLivySessionAsync', 'scopeItem: read access to the lakehouse; the script is fixed'],
  ['app/api/lakehouse/table-stats/route.ts GET: submitLivyStatement', 'scopeItem: read access to the lakehouse; the script is fixed'],
  ['app/api/lakehouse/transform-preview/route.ts GET: submitLivyStatement', OWN_JOB],
  ['app/api/lakehouse/transform-preview/route.ts POST: createLivySessionAsync', 'scopeItemPath with write: write access to the lakehouse'],
  ['app/api/lakehouse/transform-preview/route.ts POST: submitLivyStatement', 'scopeItemPath with write: write access to the lakehouse'],
  ['app/api/items/databricks-notebook/[id]/route.ts PUT: importNotebook', NOTEBOOK],
  ['app/api/items/databricks-notebook/[id]/route.ts PUT: mkdirsWorkspace', NOTEBOOK],
  ['app/api/items/databricks-notebook/[id]/route.ts DELETE: deleteWorkspaceObject', NOTEBOOK],
  ['app/api/items/semantic-model/[id]/ingest/route.ts POST: upsertLinkedService', INGEST],
  ['app/api/items/semantic-model/[id]/ingest/route.ts POST: upsertDataFlow', INGEST],
  ['app/api/items/semantic-model/[id]/ingest/route.ts POST: upsertPipeline', INGEST],
  ['app/api/items/semantic-model/[id]/ingest/route.ts POST: runPipeline', INGEST],
  ['app/api/internal/spark/keep-warm/route.ts GET: createLivySessionAsync', 'the internal token of the keep-warm job'],
  ['app/api/internal/spark/keep-warm/route.ts POST: createLivySessionAsync', 'the internal token of the keep-warm job'],
  ['app/api/items/graphql-api/[id]/query/route.ts POST: testApiCall', 'withWorkspaceOwner with read roles: a query on the API named after the item'],

]);

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const clientOf = (spec: string) => { const n = spec.split('/').pop()!; return CLIENTS.has(n) ? n : null; };

/** What one top-level declaration does: the calls it makes, the client functions and the declarations it names. */
interface Decl { calls: string[]; hits: Set<string>; paged: Set<string>; refs: { file: string; name: string }[] }
interface Module { decls: Map<string, Decl>; exported: Map<string, { file: string; name: string }>; problems: string[] }

const sources = new Map<string, string | null>();
const modules = new Map<string, Module>();
const readSource = (file: string): string | null => {
  if (!sources.has(file)) {
    const at = join(ROOT, file);
    sources.set(file, existsSync(at) ? readFileSync(at, 'utf8').replace(/\r\n/g, '\n') : null);
  }
  return sources.get(file)!;
};
/** The console file an import names, or null for a package or a client. */
function resolveImport(from: string, spec: string): string | null {
  if (clientOf(spec) || !/^(@\/|\.)/.test(spec)) return null;
  const base = spec.startsWith('@/') ? spec.slice(2) : posix.join(posix.dirname(from), spec);
  return [`${base}.ts`, `${base}/index.ts`, `${base}.tsx`].find((f) => readSource(f) !== null) ?? null;
}

const walk = (n: ts.Node, visit: (n: ts.Node) => void) => { visit(n); n.forEachChild((c) => walk(c, visit)); };

function load(file: string, text: string): Module {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

  const isRoute = /\/route\.tsx?$/.test(file);
  const mod: Module = { decls: new Map(), exported: new Map(), problems: [] };
  const mutators = new Map<string, string>(); // local name -> client function
  const paged = new Set<string>(); // those of a client counted on its own pages
  const imported = new Map<string, { file: string; name: string }>(); // name '*' is the whole module
  const wholeClient = new Set<string>();
  const nodes = new Map<string, ts.Node[]>();


  const bind = (spec: string, name: string, local: string) => {
    if (clientOf(spec)) {
      if (isMutating(name)) mutators.set(local, name);
      if (PAGE_CLIENTS.has(clientOf(spec)!) && !JOBS.has(name)) paged.add(local);
      return;
    }
    const target = resolveImport(file, spec);
    if (target) imported.set(local, { file: target, name });
  };
  const bindAll = (spec: string, local: string | null) => {
    if (!clientOf(spec)) { if (local) bind(spec, '*', local); return; }
    if (isRoute || !local) mod.problems.push(`import of the whole ${clientOf(spec)}`);
    else {
      wholeClient.add(local);
      if (PAGE_CLIENTS.has(clientOf(spec)!)) paged.add(local);
    }
  };
  const add = (name: string, node: ts.Node) => nodes.set(name, [...(nodes.get(name) ?? []), node]);

  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && !st.importClause?.isTypeOnly) {
      const spec = st.moduleSpecifier.text;
      const named = st.importClause?.namedBindings;
      if (st.importClause?.name) bind(spec, 'default', st.importClause.name.text);
      if (named && ts.isNamespaceImport(named)) bindAll(spec, named.name.text);
      else if (named) for (const e of named.elements) if (!e.isTypeOnly) bind(spec, (e.propertyName ?? e.name).text, e.name.text);
    }
    if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) add(st.name?.text ?? 'default', st);
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) add(d.name.text, d);
    if (ts.isExportAssignment(st)) add('default', st);
    if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      const spec = st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
      if (!st.exportClause || !ts.isNamedExports(st.exportClause)) { if (spec && isRoute) bindAll(spec, null); continue; }
      for (const e of st.exportClause.elements) {
        const name = (e.propertyName ?? e.name).text;
        const target = spec ? resolveImport(file, spec) : file;
        if (target) mod.exported.set(e.name.text, { file: target, name });
        else if (spec && isRoute && clientOf(spec)) mod.problems.push(`export of ${name} from ${clientOf(spec)}`);
      }
    }
  }
  walk(sf, (n) => { // const { fn } = await import('…')
    if (!ts.isCallExpression(n) || n.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
    const spec = n.arguments[0] && ts.isStringLiteral(n.arguments[0]) ? n.arguments[0].text : null;
    if (!spec) return;
    const d = ts.isAwaitExpression(n.parent) ? n.parent.parent : n.parent;
    if (ts.isVariableDeclaration(d) && ts.isObjectBindingPattern(d.name)) {
      for (const e of d.name.elements) bind(spec, (e.propertyName ?? e.name).getText(), e.name.getText());
    } else bindAll(spec, ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) ? d.name.text : null);
  });

  for (const [name, roots] of nodes) {
    const decl: Decl = { calls: [], hits: new Set(), paged: new Set(), refs: [] };
    for (const root of roots) walk(root, (n) => {
      if (ts.isCallExpression(n)) decl.calls.push(`${n.expression.getText().split('<')[0]}(${n.arguments.map((a) => a.getText()).join(', ')}`);
      if (!ts.isIdentifier(n) || (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) return;
      if (ts.isPropertyAssignment(n.parent) && n.parent.name === n) return;
      const member = ts.isPropertyAccessExpression(n.parent) ? n.parent.name.text : null;
      const hit = (fn: string) => (paged.has(n.text) && !JOBS.has(fn) ? decl.paged : decl.hits).add(fn);
      if (mutators.has(n.text)) hit(mutators.get(n.text)!);
      if (member && wholeClient.has(n.text) && isMutating(member)) hit(member);
      const at = imported.get(n.text);
      if (at && at.name !== '*') decl.refs.push(at);
      else if (at && member) decl.refs.push({ file: at.file, name: member });
      else if (!at && nodes.has(n.text) && n.text !== name) decl.refs.push({ file, name: n.text });
    });
    mod.decls.set(name, decl);
  }
  return mod;
}
function moduleOf(file: string): Module {
  let m = modules.get(file);
  if (!m) modules.set(file, m = load(file, readSource(file)!));
  return m;
}

/** The strongest check among `calls`: 4 tenant admin, 3 Scale role, 2.5 this very job, 2 item write or own object, 1 read, 0 none. */
function levelOf(calls: string[]): number {
  if (calls.some((c) => ADMIN_CHECK.test(c))) return 4;
  if (calls.some((c) => SCALE_CHECK.test(c))) return 3;
  if (calls.some((c) => OWN_JOB_CHECK.test(c))) return 2.5;
  if (calls.some((c) => WRITE_CHECK.test(c) || OWN_OBJECT_CHECK.test(c))) return 2;
  return calls.some((c) => READ_CHECK.test(c)) ? 1 : 0;
}
const needed = (m: string) => (ADMIN_ONLY.has(m) ? 4 : SCALE_ONLY.has(m) ? 3 : JOBS.has(m) && m !== 'createJob' ? 2.5 : READ_ENOUGH.has(m) ? 1 : 2);

/**
 * `path VERB: function` for each handler of a route that reaches a mutating
 * function unchecked. A check covers the declaration it is in, with that
 * file's own helpers, and what is called from there. A check inside a library
 * function does not cover the rest of the route.
 */
function unguarded(path: string, source: string): string[] {
  const route = load(path, source);
  const problems = new Set(route.problems);
  const at = (file: string) => (file === path ? route : moduleOf(file));
  const own = new Map<string, number>();
  const ownLevel = (file: string, name: string): number => {
    const key = `${file}#${name}`;
    if (!own.has(key)) {
      const seen = new Set<string>();
      const calls: string[] = [];
      const visit = (n: string) => {
        const d = at(file).decls.get(n);
        if (!d || seen.has(n)) return;
        seen.add(n);
        for (const c of d.calls) calls.push(c);
        for (const r of d.refs) if (r.file === file) visit(r.name);
      };
      visit(name);
      own.set(key, levelOf(calls));
    }
    return own.get(key)!;
  };
  for (const verb of VERBS) {
    if (!route.exported.has(verb) && !route.decls.has(verb)) continue;
    const best = new Map<string, number>(); // the weakest cover each declaration was reached with
    const queue = [{ file: path, name: verb, cover: 0 }];
    while (queue.length) {
      const { file, name, cover } = queue.pop()!;
      const key = `${file}#${name}`;
      const mod = at(file);
      const decl = mod.decls.get(name);
      if (!decl) {
        const moved = mod.exported.get(name);
        if (moved && !best.has(key)) { best.set(key, 0); queue.push({ ...moved, cover }); }
        continue;
      }
      const level = Math.max(cover, ownLevel(file, name));
      if ((best.get(key) ?? 9) <= level) continue;
      best.set(key, level);
      for (const m of [...decl.hits, ...(PAGES.test(path) ? decl.paged : [])]) if (level < needed(m) && !(verb === 'GET' && SQL.has(m)) && !BOUNDED.has(`${key}: ${m}`)) problems.add(`${verb}: ${m} (${key})`);
      for (const r of decl.refs) queue.push({ ...r, cover: level });
    }
  }
  return [...problems].map((p) => `${path} ${p}`);
}
const routes = (readdirSync(join(ROOT, 'app'), { recursive: true }) as string[])
  .map((f) => join(ROOT, 'app', f)).filter((f) => /[\\/]route\.tsx?$/.test(f));

describe('routes that change a shared messaging, gateway or analytics service', () => {
  it('all apply an approved access check', () => {
    const files = routes.map((f) => [relative(ROOT, f).replace(/\\/g, '/'), readFileSync(f, 'utf8').replace(/\r\n/g, '\n')] as const);
    // Positive control: the walk finds the known population.
    expect(files.length).toBeGreaterThan(1000);
    expect(files.filter(([p]) => SERVICE_ROUTES.test(p)).length).toBeGreaterThan(50);
    const found = files.flatMap(([p, s]) => unguarded(p, s));
    const site = (f: string) => f.replace(/ \([^)]*\)$/, '');
    expect(found.filter((f) => !EXEMPT.has(site(f)))).toEqual([]);
    // An entry that no longer matches a call is removed, so it cannot cover a later one.
    expect([...EXEMPT.keys()].filter((k) => !found.some((f) => site(f) === k))).toEqual([]);
  }, 120_000);

  const imp = (n: string, c = 'eventhubs-client') => `import { ${n} } from '@/lib/azure/${c}';\n`;
  const NEW = 'app/api/new/route.ts';

  it.each([
    ['no check', NEW, `${imp('deleteEventHub')}export async function DELETE() { await deleteEventHub('h'); }`],
    ['a session only', NEW, `${imp('deleteEventHub')}export const DELETE = withSession(async () => { await deleteEventHub('h'); });`],
    ['read access only', NEW, `${imp('deleteEventHub')}export const DELETE = withSession(async (r, { session }) => { await denyEntityAccess(r, session, 'hub', 'h', 'read'); await deleteEventHub('h'); });`],
    ['through a helper', NEW, `${imp('upsertPipeline', 'synapse-dev-client')}async function go() { await upsertPipeline('p'); }\nexport const POST = withSession(async () => go());`],
    ['under another name', NEW, `${imp('deleteApi as d', 'apim-client')}export const POST = withSession(async () => d('p'));`],
    ['through a dynamic import', NEW, `export const POST = withSession(async () => { const { deleteQueue } = await import('@/lib/azure/servicebus-client'); await deleteQueue('q'); });`],
    ['the whole module', NEW, `import * as eh from '@/lib/azure/eventhubs-client';\nexport const POST = withSession(async () => eh.deleteEventHub('h'));`],
    ['a client function added later', NEW, `${imp('purgeEverything', 'apim-client')}export const POST = withSession(async () => purgeEverything());`],
    ['an item role on a service setting', NEW, `${imp('initiateGeoDrFailover')}export const POST = withWorkspaceOwner('x', async () => initiateGeoDrFailover('a'));`],
    ['an item role on compute state', NEW, `${imp('pausePool', 'synapse-pool-arm')}export const POST = withWorkspaceOwner('x', async () => pausePool());`],
    ['subscription keys', NEW, `${imp('getSubscriptionKeys', 'apim-client')}export const GET = withSession(async () => getSubscriptionKeys('s'));`],
    ['a check inside another library call', NEW, `import { createOwnedItem } from '@/app/api/items/_lib/item-crud';\n${imp('deleteEventHub')}export const POST = withSession(async () => { await createOwnedItem(); await deleteEventHub('h'); });`],
    ['a library function that changes the service', NEW, `import { deleteFactoryObject } from '@/lib/azure/adf-resource-ops';\nimport { upsertNotebook as u } from '@/lib/azure/synapse-dev-client';\nexport const POST = withSession(async () => { await deleteFactoryObject(); await u('n'); });`],
    ['an item role on a job id', NEW, `${imp('runJob', 'databricks-client')}export const POST = withWorkspaceOwner('x', async (r, { item }) => runJob(item.state.jobId));`],
    ['an item role on a cluster', NEW, `${imp('startCluster', 'databricks-client')}export const POST = withWorkspaceOwner('x', async () => startCluster('c'));`],
    ['a session only on a Databricks object', NEW, `${imp('deleteUcTable', 'databricks-client')}export const DELETE = withSession(async () => deleteUcTable('t'));`],
    ['a session only on a Stream Analytics job', NEW, `${imp('stopJob', 'stream-analytics-client')}export const POST = withSession(async () => stopJob('j'));`],
    ['a session only on a Spark session', NEW, `export const POST = withSession(async () => { const { submitLivyStatement } = await import('@/lib/azure/synapse-livy-client'); await submitLivyStatement('p', 1, 'x'); });`],
    ['the check on another verb', NEW, `${imp('deleteEventHub, createEventHub')}export const POST = withTenantAdmin(async () => createEventHub('h'));\nexport const DELETE = withSession(async () => deleteEventHub('h'));`],
  ])('reports a route with %s', (_n, path, src) => {
    expect(unguarded(path, src)).toHaveLength(1);
  });
  it.each([
    ['tenant admin', `${imp('updateNetworkRuleSet')}export const PUT = withTenantAdmin(async () => updateNetworkRuleSet({}));`],
    ['the Scale role', `${imp('resumePool', 'synapse-pool-arm')}export const POST = withDlzAccess('scaling', async () => resumePool());`],
    ['ownership of the hub', `${imp('deleteEventHub')}export const DELETE = withSession(async (r, { session }) => { const d = await denyEntityAccess(r, session, 'hub', 'h', 'write'); if (d) return d; await deleteEventHub('h'); });`],
    ['ownership of the job', `${imp('runJob', 'databricks-client')}export const POST = withWorkspaceOwner('x', async (r, { item }) => { const b = await resolveAuthorizedJobId(item, item.id, item.state.jobId); if (b.ok) await runJob(b.jobId); });`],
    ['a read function', `${imp('listEventHubs, type EventHub')}export const GET = withSession(async () => listEventHubs());`],
  ])('accepts %s', (_n, src) => {
    expect(unguarded(NEW, src)).toEqual([]);
  });
});
