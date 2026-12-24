/**
 * The open-item part of check-no-bare-client-fetch: a bare `fetch` that changes
 * something on a route whose rule reads the open item is reported, however the
 * path is written. Breaking input for the reported rows: match only a literal
 * path in the call. For the clean rows: report every bare fetch.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openItemRoutes, openItemViolations } from '../check-no-bare-client-fetch.mjs';

const routes = openItemRoutes();
const lines = (src) => openItemViolations(src, routes);
const TREE = `const PIPES = '/api/synapse/pipelines';
let route = OTHER; if (x) { route = PIPES; }
const base: string = \`/api/synapse/kqlscripts/\${name}\`;
`;

test('the routes come from the access helpers that app/api uses', () => {
  const has = (p) => routes.some((r) => r.test(p));
  for (const p of ['/api/synapse/pipelines', '/api/eventhubs/hubs', '/api/adf/triggers', '/api/items/synapse-spark-pool/p1/submit', '/api/copilot/tools/t/invoke',
    '/api/databricks/notebooks', '/api/databricks/unity-catalog/metric-views', '/api/items/stream-analytics-job/j1/inputs', '/api/copilot/code-interpret']) {
    assert.equal(has(p), true, p);
  }
  for (const p of ['/api/me', '/api/copilot/sessions', '/api/synapse/pipelines/x/y']) assert.equal(has(p), false, p);
});

for (const [name, call] of [
  ['a literal path', `fetch('/api/copilot/orchestrate', { method: 'POST' })`],
  ['a path over two lines', `fetch(\n  '/api/eventhubs/hubs',\n  { method: 'POST' })`],
  ['a constant', `fetch(PIPES, { method: 'POST' })`],
  ['a variable set to a constant', `fetch(route, { method, body })`],
  ['a constant with a query', '`${PIPES}?name=a`'.replace(/^(.*)$/, "fetch($1, { method: 'DELETE' })")],
  ['a template in a constant', `window.fetch(base, { method: 'PUT' })`],
]) {
  test(`reports ${name}`, () => assert.deepEqual(lines(`${TREE}${call};`), [4]));
}

for (const [name, call] of [
  ['clientFetch', `clientFetch(PIPES, { method: 'POST' })`],
  ['a read', `fetch(PIPES)`],
  ['another route', `fetch('/api/copilot/sessions', { method: 'POST' })`],
  ['another route below a known one', "fetch(`${base}/run`, { method: 'POST' })"],
]) {
  test(`accepts ${name}`, () => assert.deepEqual(lines(`${TREE}${call};`), []));
}
