/**
 * Every route handler that reaches a mutating function of a shared-service
 * client (Data Factory, AI Foundry, Defender for Cloud) must apply an approved
 * access check. The census reads ALL route files, so a new route is covered the
 * day it is added, and a new client function counts as mutating unless its name
 * is on the read list.
 *
 * What it does not see: a route that calls some other lib module which calls the
 * client, and whether the check runs before the call.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const ROOT = join(__dirname, '../../..');

/** Client module -> functions that only read, or use a model without changing the account. */
const CLIENTS: Record<string, RegExp> = {
  'adf-client': /^(get\w+|list(?!IntegrationRuntimeAuthKeys$)\w+|resolveFactoryCoords|\w+(Gate|Workspace)|factoryResourceId|defaultFactoryName|statusAdfCdc|pipelineUsesSelfHostedIr)$/,
  'foundry-cs-client': /^(get(?!AccountKeys$)\w+|list\w+|resolveAccount|chatCompletion|generateImage|transcribeAudio)$/,
  // runSafetyEval only sends prompts to a deployment.
  'fine-tuning-client': /^(runSafetyEval|get\w+|list\w+|resolve\w+|shape\w+|fineTune\w+|\w+Gate\w*)$/,
  'defender-client': /^(get\w+|isDeploymentSubscription)$/,
};
/** Functions that need a tenant admin, whatever the item role. */
const ADMIN_ONLY = new Set([
  'getAccountKeys', 'setPublicNetworkAccess', 'createModelDeployment', 'deleteModelDeployment', 'remediateRecommendation',
  'listIntegrationRuntimeAuthKeys', 'updateGlobalParameters', 'ensureManagedVnet', 'upsertManagedPrivateEndpoint',
  'deleteManagedPrivateEndpoint', 'createFactory',
]);
const ADMIN_CHECK = /^(withTenantAdmin|requireTenantAdmin)\(|^(withAdfAccess|denyAdfAccess)\((?:[^()]*, *)?'admin'/;
/** Checks that need write access to an item or workspace (each defaults to write). */
const WRITE_CHECK = /^(withWorkspaceOwner|withDlzAccess|withCapability|withBoundSqlServer|authorizeItemWorkspace|authorizeWorkspace|loadPipelineItem|resolveBinding|loadOwnedItem|loadKustoItem|loadMlvItem)\(|^(withAdfAccess|denyAdfAccess)\((?:[^()]*, *)?'write'/;
/**
 * Routes with the check in their own text, which must stay: two create routes read
 * the caller's OWN workspace by its partition key, one refuses a read-only item role.
 */
const OWN_CHECK: Record<string, RegExp> = {
  'app/api/items/data-pipeline/route.ts': /resource\?\.tenantId === tenantId \? resource : null/,
  'app/api/items/data-pipeline/import/route.ts': /ws\.tenantId !== s\.claims\.oid\) return err\(/,
  'app/api/items/semantic-model/[id]/ingest/route.ts': /if \(!access\.canWrite\) return /,
};
const VERBS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const clientOf = (spec: string) => { const n = spec.split('/').pop()!; return n in CLIENTS ? n : null; };

/** `VERB: function` for each handler of `source` that reaches a mutating function unchecked. */
function unguarded(path: string, source: string): string[] {
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const mutators = new Map<string, string>(); // local name -> client function
  const problems: string[] = [];
  const bind = (client: string, name: string, local: string) => { if (!CLIENTS[client].test(name) && !/^[A-Z]/.test(name)) mutators.set(local, name); };
  const decls = new Map<string, ts.Node>();
  const handlers = new Map<string, ts.Node>();
  for (const st of sf.statements) {
    if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const client = clientOf(st.moduleSpecifier.text);
      if (!client) continue;
      const named = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : null;
      if (ts.isImportDeclaration(st) && st.importClause?.isTypeOnly) continue;
      if (!named || !ts.isNamedImports(named)) { problems.push(`import of the whole ${client}`); continue; }
      for (const e of named.elements) if (!e.isTypeOnly) bind(client, (e.propertyName ?? e.name).text, e.name.text);
    }
    if (ts.isFunctionDeclaration(st) && st.name) decls.set(st.name.text, st);
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) decls.set(d.name.text, d);
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) if (VERBS.has(e.name.text)) handlers.set(e.name.text, e.propertyName ?? e.name);
    }
  }
  for (const v of VERBS) if (decls.has(v)) handlers.set(v, decls.get(v)!);

  const walk = (n: ts.Node, visit: (n: ts.Node) => void) => { visit(n); n.forEachChild((c) => walk(c, visit)); };
  walk(sf, (n) => { // const { fn } = await import('…client')
    if (!ts.isCallExpression(n) || n.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
    const client = n.arguments[0] && ts.isStringLiteral(n.arguments[0]) ? clientOf(n.arguments[0].text) : null;
    if (!client) return;
    const d = ts.isAwaitExpression(n.parent) ? n.parent.parent : n.parent;
    if (!ts.isVariableDeclaration(d) || !ts.isObjectBindingPattern(d.name)) { problems.push(`import of the whole ${client}`); return; }
    for (const e of d.name.elements) bind(client, (e.propertyName ?? e.name).getText(), e.name.getText());
  });

  for (const [verb, root] of handlers) {
    const seen = new Set<ts.Node>();
    const calls: string[] = [];
    const hits = new Set<string>();
    const reach = (node: ts.Node) => {
      if (seen.has(node)) return;
      seen.add(node);
      walk(node, (n) => {
        if (ts.isCallExpression(n)) {
          const args = n.arguments.map((a) => a.getText()).join(', ');
          calls.push(`${n.expression.getText().split('<')[0]}(${args}`);
        }
        if (!ts.isIdentifier(n)) return;
        const mut = mutators.get(n.text);
        if (mut) hits.add(mut);
        const d = decls.get(n.text);
        if (d) reach(d);
      });
    };
    reach(root);
    const admin = calls.some((c) => ADMIN_CHECK.test(c));
    const write = admin || calls.some((c) => WRITE_CHECK.test(c) && !/^(authorize|load|resolve)[^]*?allowReadRoles: *true/.test(c)) || OWN_CHECK[path]?.test(source);
    for (const m of hits) if (!(ADMIN_ONLY.has(m) ? admin : write)) problems.push(`${verb}: ${m}`);
  }
  return problems.map((p) => `${path} ${p}`);
}

const routes = (readdirSync(join(ROOT, 'app'), { recursive: true }) as string[])
  .map((f) => join(ROOT, 'app', f)).filter((f) => /[\\/]route\.tsx?$/.test(f));

describe('routes that change a shared Azure service', () => {
  it('all apply an approved access check', () => {
    const files = routes.map((f) => [relative(ROOT, f).replace(/\\/g, '/'), readFileSync(f, 'utf8').replace(/\r\n/g, '\n')] as const);
    const using = files.filter(([, s]) => /(?:adf|foundry-cs|fine-tuning|defender)-client'/.test(s));
    // Positive control: the walk finds the known population (87 files at the time of writing).
    expect(files.length).toBeGreaterThan(1000);
    expect(using.length).toBeGreaterThan(60);
    expect(using.flatMap(([p, s]) => unguarded(p, s))).toEqual([]);
  });

  const imp = (n: string, c = 'adf-client') => `import { ${n} } from '@/lib/azure/${c}';\n`;
  it.each([
    ['no check', `${imp('deletePipeline')}export async function DELETE() { await deletePipeline('p'); }`],
    ['a session only', `${imp('deletePipeline')}export const DELETE = withSession(async () => { await deletePipeline('p'); });`],
    ['read access only', `${imp('deletePipeline')}export const DELETE = withAdfAccess('read', async () => { await deletePipeline('p'); });`],
    ['read roles allowed', `${imp('deletePipeline')}export const DELETE = withSession(async (r, { session }) => { await authorizeItemWorkspace(session, { allowReadRoles: true }); await deletePipeline('p'); });`],
    ['through a helper', `${imp('runPipeline')}async function go() { await runPipeline('p'); }\nexport const POST = withSession(async () => go());`],
    ['under another name', `${imp('runPipeline as r')}export const POST = withSession(async () => r('p'));`],
    ['through a dynamic import', `export const POST = withSession(async () => { const { runPipeline } = await import('@/lib/azure/adf-client'); await runPipeline('p'); });`],
    ['the whole module', `import * as adf from '@/lib/azure/adf-client';\nexport const POST = withSession(async () => adf.runPipeline('p'));`],
    ['a client function added later', `${imp('purgeEverything', 'foundry-cs-client')}export const POST = withSession(async () => purgeEverything());`],
    ['an item role on account keys', `${imp('getAccountKeys', 'foundry-cs-client')}export const GET = withWorkspaceOwner('x', async () => getAccountKeys());`],
    ['the check on another verb', `${imp('deletePipeline, runPipeline')}export const POST = withTenantAdmin(async () => runPipeline('p'));\nexport const DELETE = withSession(async () => deletePipeline('p'));`],
  ])('reports a route with %s', (_n, src) => {
    expect(unguarded('app/api/new/route.ts', src)).toHaveLength(1);
  });
  it.each([
    ['tenant admin', `${imp('remediateRecommendation', 'defender-client')}export const POST = withTenantAdmin(async () => remediateRecommendation({}));`],
    ['item write access', `${imp('deletePipeline')}export const DELETE = withAdfAccess<{ id: string }>('write', async () => deletePipeline('p'));`],
    ['a read function', `${imp('listPipelines, type AdfPipeline')}export const GET = withSession(async () => listPipelines());`],
  ])('accepts %s', (_n, src) => {
    expect(unguarded('app/api/new/route.ts', src)).toEqual([]);
  });
});
