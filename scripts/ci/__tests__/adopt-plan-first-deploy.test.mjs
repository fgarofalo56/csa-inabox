/**
 * discover-dlz-adopt-plan.sh on a first deployment: two reads that were wrong there (Gov, 2026-12-29).
 * The queries are checked as text, because a stub `az` does not evaluate --query.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const src = readFileSync(new URL('../../csa-loom/discover-dlz-adopt-plan.sh', import.meta.url), 'utf8').replaceAll('\r', '');

test('the main Event Hubs namespace is adopted, never an overflow one', () => {
  // Going back to [0].name turns this red: Azure listed "-spill1" first.
  const reads = src.split('\n').filter((l) => /^EH(_LOC)?="\$\(q eventhubs namespace list/.test(l));
  assert.equal(reads.length, 2);
  for (const l of reads) assert.ok(l.includes("[?!contains(name, '-spill')] | [0]."), l);
});

test('az installs its extensions without a prompt, before the first query', () => {
  // Removing the line turns this red: the prompt text became the Databricks workspace name.
  const at = src.indexOf('export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=yes_without_prompt');
  assert.ok(at > 0);
  assert.ok(at < src.indexOf('DBX_N="$(q databricks workspace list'));
});

test('the landing zone stream job, business topic and extra Cosmos accounts are adopted', () => {
  // Dropping an `add` line, or picking a Cosmos account without its prefix (the
  // landing zone has two), turns this red.
  const read = (v) => src.split('\n').find((l) => l.startsWith(`${v}="$(q `)) ?? '';
  assert.match(read('ASA'), /StreamAnalytics\/streamingjobs .*asa-loom-/);
  assert.match(read('EGT'), /EventGrid\/topics .*name=='loom-business-events'/);
  assert.match(read('COSMOS_GREMLIN'), /databaseAccounts .*'cosmos-loom-gremlin-'/);
  assert.match(read('COSMOS_VECTOR'), /databaseAccounts .*'cosmos-loom-vec-'/);
  for (const [key, v] of [['streamanalytics', 'ASA'], ['eventgrid', 'EGT'], ['cosmos-gremlin', 'COSMOS_GREMLIN'], ['cosmos-vector', 'COSMOS_VECTOR']]) {
    assert.match(src, new RegExp(`^add "${key}" +"\\$${v}" `, 'm'));
  }
});

test('main.bicep points the Console at the adopted graph and vector accounts', () => {
  // The database, graph and container names are lifted from the module that creates them.
  const bicep = (p) => readFileSync(new URL(`../../../platform/fiab/bicep/${p}`, import.meta.url), 'utf8').replaceAll('\r', '');
  const main = bicep('main.bicep');
  const mod = bicep('modules/landing-zone/cosmos-graph-vector.bicep');
  const nameOf = (sym) => mod.match(new RegExp(`^resource ${sym} [^{]*\\{\\n(?:  .*\\n)*?  name: '([^']+)'`, 'm'))?.[1];
  for (const [param, key, sym] of [
    ['loomCosmosGremlinDatabase', 'cosmos-gremlin', 'gremlinDb'],
    ['loomCosmosGremlinGraph', 'cosmos-gremlin', 'defaultGraph'],
    ['loomCosmosVectorDatabase', 'cosmos-vector', 'vectorDb'],
    ['loomCosmosVectorContainer', 'cosmos-vector', 'defaultVectorContainer'],
  ]) {
    assert.ok(nameOf(sym), sym);
    assert.ok(main.includes(`${param}: !empty(adoptName(adopt, '${key}')) ? '${nameOf(sym)}' : ''`), param);
  }
  assert.match(main, /loomCosmosGremlinEndpoint: .*'wss:\/\/\$\{adoptName\(adopt, 'cosmos-gremlin'\)\}\.\$\{gremlinHostSuffix\}:443\/'/);
  assert.match(main, /loomCosmosVectorEndpoint: .*'https:\/\/\$\{adoptName\(adopt, 'cosmos-vector'\)\}\.documents\.\$\{cosmosDocSuffix\}:443\/'/);
});

test('the Console gets the graph API data role on the graph account, not the SQL API one', () => {
  // A sqlRoleAssignments grant on this account carries no gremlin data action, so every query is refused.
  const mod = readFileSync(new URL('../../../platform/fiab/bicep/modules/landing-zone/cosmos-graph-vector.bicep', import.meta.url), 'utf8');
  const role = mod.slice(mod.indexOf('resource gremlinDataRole'), mod.indexOf('// Private endpoint'));
  assert.ok(role.includes('databaseAccounts/gremlinRoleAssignments@'));
  assert.ok(role.includes('/gremlinRoleDefinitions/00000000-0000-0000-0000-000000000004'));
});
