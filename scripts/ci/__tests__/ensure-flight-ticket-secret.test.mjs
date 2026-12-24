/**
 * scripts/csa-loom/ensure-flight-ticket-secret.mjs and the deploy steps that call it.
 *
 * What would break these: a key that differs from the one bicep computes, a
 * second run that writes again, a failed read taken for "not there", or a key on
 * standard output outside the mask.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { armGuid, main, ticketSecret } from '../../csa-loom/ensure-flight-ticket-secret.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const TOKEN = 'tok-1';
const KEY = ticketSecret(TOKEN);

/** A fake `az containerapp` over apps in memory. `fail` answers a call with an error. */
function estate({ apps = ['loom-console', 'loom-duckdb'], token = TOKEN, fail = () => '' } = {}) {
  const state = Object.fromEntries(apps.map((n) => [n, { secrets: n === 'loom-console' && token ? { 'loom-internal-token': token } : {}, env: [] }]));
  const writes = [];
  const az = (args) => {
    const error = fail(args);
    if (error) return { status: 1, stdout: '', stderr: error };
    const name = args[args.indexOf('-n') + 1];
    const app = state[name];
    const verb = args[1] === 'secret' ? `secret ${args[2]}` : args[1];
    if (!app) return { status: 3, stdout: '', stderr: '(ResourceNotFound) not found' };
    if (verb === 'show') {
      return { status: 0, stderr: '', stdout: JSON.stringify({ name, properties: {
        configuration: { secrets: Object.keys(app.secrets).map((s) => ({ name: s })) }, template: { containers: [{ env: app.env }] } } }) };
    }
    if (verb === 'secret show') return { status: 0, stderr: '', stdout: `${app.secrets[args[args.indexOf('--secret-name') + 1]]}\n` };
    writes.push(`${name} ${verb}`);
    if (verb === 'secret set') {
      const [k, v] = args[args.indexOf('--secrets') + 1].split('=');
      app.secrets[k] = v;
    } else {
      for (const pair of args.slice(args.indexOf('--set-env-vars') + 1, args.indexOf('-o'))) {
        const [k, v] = pair.split('=');
        app.env = [...app.env.filter((e) => e.name !== k), v.startsWith('secretref:') ? { name: k, secretRef: v.slice(10) } : { name: k, value: v }];
      }
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  return { state, writes, az };
}

const run = (e, argv = ['--rg', 'rg'], env = {}) => {
  const printed = [];
  main(argv, { az: e.az, env, print: (s) => printed.push(s) });
  return printed;
};

test('armGuid gives what bicep gives for guid()', () => {
  // Measured with `bicep build-params` 0.47.16.
  assert.equal(armGuid('tok-1', 'loom-flight-ticket-v1'), 'badfc6be-bf6d-585e-9eb1-fc18a114a645');
  assert.equal(armGuid('é', 'x'), '506f9da4-7259-540d-83e5-08facfb1e70c');
});

test('puts the same key on both apps, once', () => {
  const e = estate();
  assert.deepEqual(run(e), []);
  assert.deepEqual(e.writes, ['loom-console secret set', 'loom-console update', 'loom-duckdb secret set', 'loom-duckdb update']);
  for (const app of Object.values(e.state)) {
    assert.equal(app.secrets['flight-ticket-secret'], KEY);
    assert.deepEqual(app.env[0], { name: 'LOOM_FLIGHT_TICKET_SECRET', secretRef: 'flight-ticket-secret' });
    assert.equal(app.env[1].name, 'LOOM_FLIGHT_TICKET_KEY_ID');
    assert.ok(!KEY.includes(app.env[1].value));
  }
  e.writes.length = 0;
  run(e);
  assert.deepEqual(e.writes, []);
});

test('replaces an old key, with a variable that starts a new revision', () => {
  const e = estate();
  run(e);
  const before = e.state['loom-duckdb'].env[1].value;
  e.state['loom-console'].secrets['loom-internal-token'] = 'tok-2';
  run(e);
  for (const app of Object.values(e.state)) assert.equal(app.secrets['flight-ticket-secret'], ticketSecret('tok-2'));
  assert.notEqual(e.state['loom-duckdb'].env[1].value, before);
});

test('leaves an estate without the engine alone', () => {
  const e = estate({ apps: ['loom-console'] });
  run(e);
  assert.deepEqual(e.writes, []);
});

test('a failure is an error, not a key left out', () => {
  const denied = (match) => (args) => (args.join(' ').includes(match) ? '(AuthorizationFailed) denied' : '');
  for (const match of ['show -g rg -n loom-duckdb', 'show -g rg -n loom-console', 'secret show', 'secret set', 'update']) {
    assert.throws(() => run(estate({ fail: denied(match) })), /AuthorizationFailed/, match);
  }
  assert.throws(() => run(estate({ apps: ['loom-duckdb'] })), /loom-console is not in rg/);
  assert.throws(() => run(estate({ token: '' })), /no 'loom-internal-token' secret/);
  assert.throws(() => run(estate(), []), /--rg/);
  assert.throws(() => run(estate(), ['--rg', 'rg', '--engin', 'x']), /unknown argument/);
});

test('--github-env writes the key for a bicep deploy, and prints only the mask', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-'));
  try {
    const file = join(dir, 'env');
    const e = estate({ apps: ['loom-console'] });
    assert.deepEqual(run(e, ['--rg', 'rg', '--github-env'], { GITHUB_ENV: file, GITHUB_ACTIONS: 'true' }), [`::add-mask::${KEY}\n`]);
    assert.equal(readFileSync(file, 'utf8'), `LOOM_FLIGHT_TICKET_SECRET=${KEY}\n`);
    assert.deepEqual(e.writes, []);
    assert.throws(() => run(estate(), ['--rg', 'rg', '--github-env']), /GITHUB_ENV/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bicep and both image lanes set the key', () => {
  const admin = read('platform/fiab/bicep/modules/admin-plane/main.bicep');
  assert.ok(admin.includes("var loomFlightTicketSecret = guid(loomInternalToken, 'loom-flight-ticket-v1')"));
  assert.ok(admin.includes('ticketSecret: loomFlightTicketSecret'));
  assert.ok(admin.includes("{ name: 'flight-ticket-secret', value: loomFlightTicketSecret }"));
  assert.ok(admin.includes("{ name: 'LOOM_FLIGHT_TICKET_SECRET', secretRef: 'flight-ticket-secret' }"));
  const commercial = read('.github/workflows/full-app-deploy-commercial.yml');
  const call = commercial.indexOf('node scripts/csa-loom/ensure-flight-ticket-secret.mjs --rg "$RG"');
  assert.ok(call > 0 && call < commercial.indexOf('for app in "${APPS[@]}"', call), 'the key is set before the apps roll');
  const gov = read('.github/workflows/gov-provision-dataplane-images.yml');
  assert.equal(gov.split('ticketSecret="$LOOM_FLIGHT_TICKET_SECRET"').length - 1, gov.split('data-plane/duckdb-aca.bicep \\').length - 1);
  assert.ok(gov.includes('ensure-flight-ticket-secret.mjs --github-env --rg "$RG"'));
  assert.ok(gov.includes('ensure-flight-ticket-secret.mjs --rg "$RG"'));
});
