/**
 * check-console-sql-admission: a query that the Console runs needs a rule.
 *
 * Every refused case below names the entry or source line that causes it; the
 * same fixture without that change passes, so a guard that always fails or
 * never fails turns this file red.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { ENGINES, HELPERS, SINKS, check, queries, references, sources, tokens } from '../check-console-sql-admission.mjs';

const ROUTE = 'app/api/x/route.ts';
const LIB = 'lib/azure/y-client.ts';
const HELPER = ['lib/api/access.ts', 'export async function denyTables() {}\nexport function denyPoolSql() {}'];
const route = "import { denyTables } from '@/lib/api/access';\nimport { executeQuery } from '@/lib/azure/synapse-sql-client';\n"
  + 'export const GET = async () => { await denyTables(s); return executeQuery(t, sql); };';
const run = (files, rules) => check(new Map([HELPER, ...Object.entries(files)]), rules);

test('a query with its helper passes, and without an entry fails', () => {
  assert.deepEqual(run({ [ROUTE]: route }, { [ROUTE]: { calls: 1, by: ['denyTables'] } }), []);
  assert.match(run({ [ROUTE]: route }, {}).join(), /has no entry/);
});

test('a new query in a listed file fails', () => {
  const more = `${route}\nexport const POST = () => executeQuery(t, other);`;
  assert.match(run({ [ROUTE]: more }, { [ROUTE]: { calls: 1, by: ['denyTables'] } }).join(), /2 mentions .* says 1/);
});

test('the helper must be called, not only imported or named in a comment', () => {
  const rules = { [ROUTE]: { calls: 1, by: ['denyTables'] } };
  assert.match(run({ [ROUTE]: route.replace('await denyTables(s); ', '/* denyTables(s) */ ') }, rules).join(), /denyTables is not called there/);
  assert.match(run({ [ROUTE]: route }, { [ROUTE]: { calls: 1, by: ['looksFine'] } }).join(), /not an admission helper/);
  assert.match(run({ [ROUTE]: route }, { [ROUTE]: { calls: 1, by: [] } }).join(), /no rule/);
});

test('a fixed text needs a reason that is one', () => {
  const rule = (fixed) => run({ [ROUTE]: route }, { [ROUTE]: { calls: 1, fixed } });
  assert.deepEqual(rule('a constant query without a request value'), []);
  assert.match(rule('constant').join(), /say why/);
  for (const text of ['still open, see the next change', 'TODO: check who may run this', 'to do in the next release']) {
    assert.match(rule(text).join(), /is not a rule/, text);
  }
});

test('an alias, a dynamic import and a function passed on are references', () => {
  const at = (text) => references(text, ['executeQuery']);
  assert.equal(at("import { executeQuery as run } from 'x';\nrun(t, sql);"), 1);
  assert.equal(at("const { executeQuery: run } = await import('x');\nrun(t, sql);"), 1);
  assert.equal(at('page({ run: executeQuery });'), 1);
  assert.equal(at('const r = executeQuery<Row>(t, sql);'), 1);
  // Not references: the definition, a comment, a longer name.
  assert.equal(at('export async function executeQuery(t) {}\n// executeQuery(t)\nexecuteQueryPlan(t);'), 0);
});

test('every other form of a mention counts', () => {
  const imported = "import * as s from 'x';\nimport { executeQuery } from 'x';\n";
  for (const form of [
    'executeQuery?.(t, sql);', 'executeQuery.call(null, t, sql);', "s['executeQuery'](t, sql);", 's[`executeQuery`](t, sql);', 'const run = executeQuery\nrun(t, sql)',
    "const a = '/*';\nexecuteQuery(t, sql);\nconst b = '*/';", "const u = 'https://x'; executeQuery(t, sql);", 'const r = /[/*]/;\nexecuteQuery(t, sql);\nconst q = /[*/]/;',
    'const t2 = `/* ${executeQuery(t, sql)} */`;', 'const n = `${`${executeQuery}`}`;', 'type R = ReturnType<typeof executeQuery>;', 'export { executeQuery };', '(executeQuery as any)(t, sql);',
  ]) assert.equal(references(imported + form, ['executeQuery']), 1, form);
  // What is no mention: a comment in any place, and a text that only contains the name.
  for (const none of ["const a = 'run executeQuery(t)';", 'const a = 1; // executeQuery(t)', 'const a = 1 /* executeQuery(t) */ / 2;', 'const a = `executeQuery(${t})`;', 'const u = "//"; /* \' */ // executeQuery']) {
    assert.equal(references(imported + none, ['executeQuery']), 0, none);
  }
});

test('a helper that is only named in a text is not called', () => {
  const rules = { [ROUTE]: { calls: 1, by: ['denyTables'] } };
  assert.match(run({ [ROUTE]: route.replace('await denyTables(s); ', "const a = 'denyTables(s)'; ") }, rules).join(), /denyTables is not called there/);
  assert.deepEqual(run({ [ROUTE]: route.replace('await denyTables(s); ', 'await denyTables<{ a: string }>(s); ') }, rules), []);
});

test('a module that hands on a query function is seen', () => {
  const door = "export { executeQuery as q } from '@/lib/azure/synapse-sql-client';";
  assert.equal(queries(door), 2); // the function and its new name
  assert.match(run({ 'lib/door.ts': door }, {}).join(), /lib\/door\.ts: runs SQL or KQL as the Console \(2\) and has no entry/);
  assert.match(run({ 'lib/door.ts': "export * from '@/lib/azure/synapse-sql-client';" }, {}).join(), /hands on every function of lib\/azure\/synapse-sql-client\.ts/);
  assert.deepEqual(run({ 'lib/door.ts': "export * from '@/lib/azure/adls-client';" }, {}), []);
});

test('the tokens are those of the TypeScript compiler, over the whole Console', (t) => {
  let ts;
  try { ts = createRequire(new URL('../../../apps/fiab-console/package.json', import.meta.url))('typescript'); } catch { t.skip('typescript is not installed here'); return; }
  const wrong = [];
  let words = 0;
  for (const [file, source] of sources()) {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const found = new Map(tokens(source).map((token) => [token.at, token.t]));
    const walk = (node) => {
      const kind = ts.isIdentifier(node) ? 'word' : ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? 'str' : null;
      if (kind) { words += 1; if (found.get(node.getStart(tree)) !== kind) wrong.push(`${file}: ${node.getText(tree).slice(0, 40)}`); }
      ts.forEachChild(node, walk);
    };
    walk(tree);
  }
  assert.ok(words > 500_000, `${words} words are too few to be the Console`);
  assert.deepEqual(wrong, []);
});

test('whoever uses a library with a query has a rule, also through a re-export', () => {
  const lib = "import { executeQuery } from './synapse-sql-client';\nexport async function rows(t) { return executeQuery(t, `SELECT ${t}`); }";
  const user = "import { rows } from '@/lib/azure/y-client';\nimport { denyPoolSql } from '@/lib/api/access';\nexport const GET = () => { denyPoolSql(); return rows(t); };";
  const entry = (via) => ({ [LIB]: { calls: 1, callers: ['rows'], via } });
  const ok = { [ROUTE]: { by: ['denyPoolSql'] } };
  assert.deepEqual(run({ [LIB]: lib, [ROUTE]: user }, entry(ok)), []);
  assert.match(run({ [LIB]: lib, [ROUTE]: user }, entry({})).join(), /app\/api\/x\/route\.ts uses it and has no rule/);
  assert.match(run({ [LIB]: lib, [ROUTE]: user, 'app/api/z/route.ts': user }, entry(ok)).join(), /app\/api\/z\/route\.ts uses it and has no rule/);
  assert.match(run({ [LIB]: lib, 'lib/door.ts': "export { rows } from './azure/y-client';", [ROUTE]: user.replace('azure/y-client', 'door') }, entry({})).join(), /x\/route\.ts uses it/);
  assert.match(run({ [LIB]: lib }, entry({})).join(), /nothing uses rows/);
  assert.match(run({ [LIB]: lib, [ROUTE]: user }, { [LIB]: { calls: 1, callers: ['other'], via: {} } }).join(), /does not export other/);
});

test('the shared SQL pool needs a helper that decides about the pool, not only about the item', () => {
  const item = "import { guardSynapseItemRequest } from '@/lib/api/item';\n";
  const onPool = `${item}export const GET = async () => { await guardSynapseItemRequest(r); denyPoolSql(); return executeQuery(dedicatedTarget(), sql); };`;
  const extra = { 'lib/api/item.ts': 'export async function guardSynapseItemRequest() {}' };
  const at = (source, by) => run({ ...extra, [ROUTE]: source }, { [ROUTE]: { calls: 1, by } });
  assert.match(at(onPool, ['guardSynapseItemRequest']).join(), /shared SQL pool, and none of its helpers/);
  assert.deepEqual(at(onPool, ['guardSynapseItemRequest', 'denyPoolSql']), []);
  // The same entry is enough on another target.
  assert.deepEqual(at(onPool.replace('dedicatedTarget()', 'serverlessTarget()'), ['guardSynapseItemRequest']), []);
  // A list that a library runs is judged in the route that names the pool.
  const lib = 'export async function listTables(t) { return executeQuery(t, `SELECT 1`); }';
  const user = `import { listTables } from '@/lib/azure/y-client';\n${item}export const GET = () => { guardSynapseItemRequest(r); denyPoolSql(); return listTables(dedicatedTarget()); };`;
  const via = (by) => run({ ...extra, [LIB]: lib, [ROUTE]: user }, { [LIB]: { calls: 1, callers: ['listTables'], via: { [ROUTE]: { by } } } });
  assert.match(via(['guardSynapseItemRequest']).join(), /via app\/api\/x\/route.ts: uses the shared SQL pool/);
  assert.deepEqual(via(['denyPoolSql']), []);
});

test('an entry that no longer fits is removed', () => {
  assert.match(run({}, { [ROUTE]: { calls: 1, by: ['denyTables'] } }).join(), /does not exist/);
  assert.match(run({ [ROUTE]: 'export const GET = 1;' }, { [ROUTE]: { calls: 1, by: ['denyTables'] } }).join(), /runs no query any more/);
  assert.match(run({ [ROUTE]: route }, { [ROUTE]: { engine: true } }).join(), /is not an engine client/);
});

test('the Console itself: every query has a rule, and each engine defines a sink', () => {
  const files = sources();
  const rules = JSON.parse(readFileSync(new URL('../console-sql-admission.json', import.meta.url), 'utf8'));
  assert.deepEqual(check(files, rules), []);
  assert.ok(Object.keys(rules).length > 150, 'the search found too few files to be believed');
  for (const e of ENGINES) assert.ok(SINKS.some((s) => new RegExp(`export\\s+(?:async\\s+)?function\\*?\\s+${s}\\b`).test(files.get(e))), `${e} defines no sink`);
  // A sink or helper that nothing defines watches nothing.
  const all = [...files.values()].join('\n');
  for (const n of [...SINKS, ...HELPERS]) assert.match(all, new RegExp(`(?:function\\*?|const)\\s+${n}\\b`), n);
});
