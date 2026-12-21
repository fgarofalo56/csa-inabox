/**
 * Offline tests for scripts/measure/apiplane/pool-probe.mjs.
 *
 *   node --test "scripts/measure/apiplane/**\/*.test.mjs"
 *
 * assertion-design.md: each test says the input that breaks it ("BREAKS IF"). Nothing here touches a gateway,
 * az or a model account: the evaluation logic runs over fixtures. The LIVE path has not been run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MEMBER_IDENTIFYING_HEADERS, evaluateExhausted, evaluateFailover, groupAttempts, leaks, main, parseArgs, parseAttemptMessage } from '../pool-probe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ok = (status = 200, headers = {}, body = '{}') => ({ status, headers, body });
const att = (c, n, status, member = null) => ({ correlationId: c, gateway: 'g', pool: 'p', n, status, member });

test('the probe header list is lifted from the renderer source, so the two cannot drift', () => {
  // BREAKS IF: a header is added to or removed from MEMBER_IDENTIFYING_HEADERS in policy/pool.ts and not here.
  const src = readFileSync(path.resolve(here, '../../../../apps/fiab-console/lib/api-gateway/policy/pool.ts'), 'utf8');
  const m = /MEMBER_IDENTIFYING_HEADERS = \[([^\]]+)\]/.exec(src);
  assert.ok(m, 'could not find MEMBER_IDENTIFYING_HEADERS in policy/pool.ts');
  const fromSource = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.deepEqual(MEMBER_IDENTIFYING_HEADERS, fromSource);
  assert.ok(fromSource.length >= 4);
});

test('the attempt message regex agrees with the policy writer: a well-formed v=1 line parses and v=2 does not', () => {
  // BREAKS IF: the regex accepts another version or drops the member field.
  assert.deepEqual(parseAttemptMessage('loom-attempt v=1 g=gw-1 p=gpt4o n=2 s=429 m=a.example.test'), { gateway: 'gw-1', pool: 'gpt4o', n: 2, status: 429, member: 'a.example.test' });
  assert.equal(parseAttemptMessage('loom-attempt v=2 g=gw-1 p=gpt4o n=2 s=429 m=-'), null);
  assert.equal(parseAttemptMessage('loom-attempt v=1 g=gw-1 p=gpt4o n=1 s=200 m=-').member, null);
});

test('failover: all 2xx, a 429 then 2xx pair, no leak -> every row passes', () => {
  const rows = evaluateFailover({ responses: [ok(), ok()], attempts: [att('a', 1, 429, 'x'), att('a', 2, 200, 'y'), att('b', 1, 200, 'y')], memberHosts: ['x.example.test'] });
  assert.deepEqual(rows.map((r) => [r.id, r.ok]), [['F1', true], ['F2', true], ['F3', true]]);
});

test('failover: a request that answered 429 fails F1 and names the status', () => {
  // BREAKS IF: F1 only looks at the first response, or treats 429 as success.
  const rows = evaluateFailover({ responses: [ok(), ok(429)], attempts: [att('a', 1, 429), att('a', 2, 200)], memberHosts: [] });
  const f1 = rows.find((r) => r.id === 'F1');
  assert.equal(f1.ok, false);
  assert.match(f1.text, /1 of 2 requests answered 429/);
});

test('failover: attempts that never show a 429 followed by a 2xx fail F2 (a gateway that did not retry)', () => {
  // BREAKS IF: F2 counts any multi-attempt group, or any group with a 429.
  const only429 = evaluateFailover({ responses: [ok()], attempts: [att('a', 1, 429), att('a', 2, 429)], memberHosts: [] });
  assert.equal(only429.find((r) => r.id === 'F2').ok, false);
  const single = evaluateFailover({ responses: [ok()], attempts: [att('a', 1, 200)], memberHosts: [] });
  assert.equal(single.find((r) => r.id === 'F2').ok, false);
});

test('a member header or a member host in a response fails F3, naming it', () => {
  // BREAKS IF: leaks() checks only the header names, or only the body.
  const header = leaks({ headers: { 'X-MS-Region': 'East US' }, body: '' }, []);
  assert.deepEqual(header, ['header x-ms-region']);
  const host = leaks({ headers: {}, body: '{"error":"throttled by Acct1.openai.azure.com"}' }, ['acct1.openai.azure.com']);
  assert.deepEqual(host, ['member host acct1.openai.azure.com']);
  const clean = leaks({ headers: { 'retry-after': '5' }, body: '{}' }, ['acct1.openai.azure.com']);
  assert.deepEqual(clean, []);
});

test('exhausted: 429 with Retry-After, two 429 attempts, no leak -> passes; a missing Retry-After fails X2 only', () => {
  const att2 = [att('a', 1, 429), att('a', 2, 429)];
  const good = evaluateExhausted({ responses: [ok(429, { 'Retry-After': '7' })], attempts: att2, memberHosts: [] });
  assert.ok(good.every((r) => r.ok), JSON.stringify(good));
  const stripped = evaluateExhausted({ responses: [ok(429, {})], attempts: att2, memberHosts: [] });
  assert.deepEqual(stripped.filter((r) => !r.ok).map((r) => r.id), ['X2']);
});

test('exhausted: a 200 or 503 final answer fails X1', () => {
  // BREAKS IF: X1 accepts anything but 429.
  for (const s of [200, 503]) {
    const rows = evaluateExhausted({ responses: [ok(s, { 'retry-after': '1' })], attempts: [att('a', 1, 429), att('a', 2, 429)], memberHosts: [] });
    assert.equal(rows.find((r) => r.id === 'X1').ok, false);
  }
});

test('no responses is refused rather than evaluated as a vacuous pass', () => {
  // BREAKS IF: an empty response list makes every `.filter(...).length === 0` row pass.
  assert.throws(() => evaluateFailover({ responses: [], attempts: [], memberHosts: [] }), /nothing to evaluate/);
  assert.throws(() => evaluateExhausted({ responses: [], attempts: [], memberHosts: [] }), /nothing to evaluate/);
});

test('groupAttempts orders by attempt number and keeps uncorrelated rows apart', () => {
  const g = groupAttempts([att('a', 2, 200), att('a', 1, 429), { gateway: 'g', pool: 'p', n: 1, status: 200, member: null }, { gateway: 'g', pool: 'p', n: 1, status: 200, member: null }]);
  assert.equal(g.length, 3);
  assert.deepEqual(g.find((x) => x[0].correlationId === 'a').map((x) => x.n), [1, 2]);
});

test('parseArgs refuses a non-https gateway, a bad resource id and an unknown mode', () => {
  const base = ['--mode', 'failover', '--gateway-url', 'https://apim.example.test', '--pool-path', 'pools/x/openai', '--deployment', 'gpt-4o', '--resource-id', '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-x', '--api-id', 'loom-pool-x'];
  assert.equal(parseArgs(base).apiId, 'loom-pool-x');
  assert.throws(() => parseArgs(base.map((v) => (v === 'https://apim.example.test' ? 'http://apim.example.test' : v))), /https/);
  assert.throws(() => parseArgs(base.map((v) => (v === 'failover' ? 'chaos' : v))), /--mode/);
  assert.throws(() => parseArgs(base.map((v) => (v === 'loom-pool-x' ? "x' | take 1" : v))), /--api-id/);
});

test('main with no subscription key exits 2 and says which variable, without printing a value', async () => {
  const lines = [];
  const orig = console.error;
  console.error = (m) => lines.push(String(m));
  try {
    const code = await main(['--mode', 'failover', '--gateway-url', 'https://apim.example.test', '--pool-path', 'pools/x/openai', '--deployment', 'gpt-4o', '--resource-id', '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-x', '--api-id', 'loom-pool-x'], {});
    assert.equal(code, 2);
  } finally { console.error = orig; }
  assert.match(lines.join('\n'), /LOOM_POOL_SUBSCRIPTION_KEY is not set/);
});

test('main with an end-to-end double: failover passes (exit 0); unreadable traces are exit 2, not a pass', async () => {
  const argv = ['--mode', 'failover', '--gateway-url', 'https://apim.example.test', '--pool-path', 'pools/x/openai', '--deployment', 'gpt-4o', '--resource-id', '/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-x', '--api-id', 'loom-pool-x', '--requests', '2', '--trace-wait-seconds', '0'];
  const fetchOk = async () => ({ status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => '{}' });
  const withTraces = { fetch: fetchOk, readTraces: () => [att('a', 1, 429), att('a', 2, 200), att('b', 1, 200)], sleep: async () => {} };
  const origL = console.log; const origE = console.error;
  console.log = () => {}; console.error = () => {};
  try {
    assert.equal(await main(argv, { LOOM_POOL_SUBSCRIPTION_KEY: 'k' }, withTraces), 0);
    assert.equal(await main(argv, { LOOM_POOL_SUBSCRIPTION_KEY: 'k' }, { ...withTraces, readTraces: () => [] }), 2);
  } finally { console.log = origL; console.error = origE; }
});
