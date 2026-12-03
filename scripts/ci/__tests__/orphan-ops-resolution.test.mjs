/**
 * #5629 items 2 and 3: the orphan tools resolve the Cosmos account from the loom-console app
 * (never from a list), and delete scope must equal classification scope.
 * Each assertion names the input that breaks it.
 * Run: node --test scripts/ci/__tests__/orphan-ops-resolution.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCosmosPick, realCosmosQuery, Abort } from '../../csa-loom/orphan-classify.mjs';
import { resolveDeleteScope } from '../../csa-loom/orphan-delete-approved.mjs';

const SUB1 = '00000000-0000-0000-0000-0000000000a1';
const SUB2 = '00000000-0000-0000-0000-0000000000a2';
const CONSOLE_ID = `/subscriptions/${SUB2}/resourceGroups/rg-x/providers/Microsoft.App/containerApps/loom-console`;
const ACCOUNTS = ['cosmos-loom-aaa', 'cosmos-loom-bbb', 'cosmos-loom-ccc', 'cosmos-loom-ddd'];

/** A fake az: console app lives in SUB2 only; `env` is what ARM returns for its containers. */
function fakeAz({ consoleIds = [CONSOLE_ID], env = [{ name: 'LOOM_COSMOS_ACCOUNT', value: 'cosmos-loom-ccc' }], calls = [] } = {}) {
  return (args) => {
    calls.push(args.join(' '));
    const a = args.join(' ');
    if (a.startsWith('containerapp list') && a.includes("loom-console")) {
      const sub = args[args.indexOf('--subscription') + 1];
      return JSON.stringify(consoleIds.filter((id) => id.includes(sub)).map((id) => ({ id })));
    }
    if (a.startsWith('resource show')) return JSON.stringify(env);
    if (a.startsWith('cosmosdb list')) return JSON.stringify(ACCOUNTS.map((name) => ({ name, id: `/x/${name}`, endpoint: `https://${name}.documents.azure.com:443/` })));
    if (a.startsWith('account get-access-token')) return 'tok';
    throw new Error(`unexpected az: ${a}`);
  };
}

test('blank pick resolves from the loom-console env, found by name across subscriptions', () => {
  const calls = [];
  const name = resolveCosmosPick(fakeAz({ calls }), [SUB1, SUB2], '');
  assert.equal(name, 'cosmos-loom-ccc', 'breaks if resolution returns any account other than the console env value (e.g. the first of 4)');
  assert.ok(calls.some((c) => c.startsWith('resource show --ids ' + CONSOLE_ID)), 'the env was read through ARM from the console app id');
});

test('explicit input is an override: no ARM lookup at all', () => {
  const calls = [];
  assert.equal(resolveCosmosPick(fakeAz({ calls }), [SUB1], 'cosmos-loom-zzz'), 'cosmos-loom-zzz');
  assert.equal(calls.length, 0, 'breaks if the override still consults ARM');
});

test('neither source resolves: aborts with a TRUE message naming what was looked up', () => {
  assert.throws(() => resolveCosmosPick(fakeAz({ consoleIds: [] }), [SUB1, SUB2], ''),
    (e) => e instanceof Abort && /"loom-console"/.test(e.message) && /not found/.test(e.message) && /2 subscription/.test(e.message));
  assert.throws(() => resolveCosmosPick(fakeAz({ env: [{ name: 'OTHER', value: 'x' }] }), [SUB2], ''),
    (e) => e instanceof Abort && /LOOM_COSMOS_ACCOUNT/.test(e.message) && /no literal/.test(e.message));
  assert.throws(() => resolveCosmosPick(fakeAz({ env: [{ name: 'LOOM_COSMOS_ACCOUNT', secretRef: 's' }] }), [SUB2], ''),
    (e) => e instanceof Abort && /no literal/.test(e.message), 'a secretRef carries no value: must not resolve');
});

test('two loom-console apps, or two differing env values, abort rather than guess', () => {
  const other = CONSOLE_ID.replace(SUB2, SUB1);
  assert.throws(() => resolveCosmosPick(fakeAz({ consoleIds: [CONSOLE_ID, other] }), [SUB1, SUB2], ''), (e) => e instanceof Abort && /ambiguous/.test(e.message));
  assert.throws(() => resolveCosmosPick(fakeAz({ env: [{ name: 'LOOM_COSMOS_ACCOUNT', value: 'a' }, { name: 'LOOM_COSMOS_ACCOUNT', value: 'b' }] }), [SUB2], ''),
    (e) => e instanceof Abort && /different/.test(e.message));
});

test('wired: with 4 cosmos-loom* accounts visible and a blank input, the query hits the console account (not the first)', async () => {
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { urls.push(String(url)); return { status: 200, text: async () => JSON.stringify({ Documents: [] }), headers: { get: () => null } }; };
  try {
    const q = realCosmosQuery(fakeAz(), 'loom');
    const out = await q([SUB1, SUB2], '');
    assert.equal(out.cosmosAccount, 'cosmos-loom-ccc', 'breaks if the account is picked from the list instead of the console env');
    assert.ok(urls.length > 0 && urls.every((u) => u.startsWith('https://cosmos-loom-ccc.')), `every query went to the console account: ${urls.join(',')}`);
  } finally { globalThis.fetch = realFetch; }
});

test('wired: a console value that names no visible account aborts (never falls back to the list)', async () => {
  const q = realCosmosQuery(fakeAz({ env: [{ name: 'LOOM_COSMOS_ACCOUNT', value: 'cosmos-loom-gone' }] }), 'loom');
  await assert.rejects(q([SUB2], ''), (e) => e instanceof Abort && /none is named "cosmos-loom-gone"/.test(e.message));
});

// ---- item 3: delete scope ----

test('delete scope defaults to meta.subs when the input is blank', () => {
  assert.deepEqual(resolveDeleteScope({ meta: { subs: [SUB1, SUB2] } }, ''), [SUB1, SUB2], 'breaks if blank falls back to a single secret sub');
});

test('an explicit input equal to meta.subs (any order, any case) is accepted', () => {
  assert.deepEqual(resolveDeleteScope({ meta: { subs: [SUB1, SUB2] } }, `${SUB2.toUpperCase()}, ${SUB1}`).sort(), [SUB1, SUB2]);
});

test('an explicit input that differs from meta.subs aborts, narrower or wider, without printing ids', () => {
  const art = { meta: { subs: [SUB1, SUB2] } };
  for (const [label, input, only] of [['narrower', SUB1, '0 only in the input, 1 only in meta.subs'], ['wider', `${SUB1},${SUB2},00000000-0000-0000-0000-0000000000a3`, '1 only in the input, 0 only in meta.subs']]) {
    assert.throws(() => resolveDeleteScope(art, input), (e) => e instanceof Abort && e.message.includes(only) && !e.message.includes(SUB1), label);
  }
});

test('an artifact with no meta.subs aborts (scope unknown)', () => {
  assert.throws(() => resolveDeleteScope({ meta: {} }, SUB1), (e) => e instanceof Abort && /no meta\.subs/.test(e.message));
  assert.throws(() => resolveDeleteScope({}, ''), (e) => e instanceof Abort);
});
