import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { callerKey, main, SERVICES } from '../../csa-loom/ensure-caller-keys.mjs';

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');

/** A resource group that holds the Console and one service. */
function estate(extra = {}) {
  const apps = { 'loom-console': { secrets: { 'loom-internal-token': 'tok-1' }, env: [] }, 'loom-migrate': { secrets: {}, env: [] }, ...extra };
  const writes = [];
  const az = (a) => {
    const app = apps[a[a.indexOf('-n') + 1]];
    if (a[1] === 'show') {
      return app
        ? { status: 0, stdout: JSON.stringify({ name: a[a.indexOf('-n') + 1], properties: { configuration: { secrets: Object.keys(app.secrets).map((name) => ({ name })) }, template: { containers: [{ env: app.env }] } } }), stderr: '' }
        : { status: 3, stdout: '', stderr: 'ERROR: (ResourceNotFound) gone' };
    }
    if (a[2] === 'show') return { status: 0, stdout: app.secrets[a[a.indexOf('--secret-name') + 1]], stderr: '' };
    writes.push(a);
    if (a[1] === 'secret') { const [k, v] = a[a.indexOf('--secrets') + 1].split('='); app.secrets[k] = v; }
    if (a[1] === 'update') app.env.push({ name: 'LOOM_CALLER_KEY', secretRef: 'caller-key' });
    return { status: 0, stdout: '', stderr: '' };
  };
  return { apps, az, writes };
}

test('writes the key once, only where the service exists, and never to stdout', () => {
  const e = estate();
  const printed = [];
  main(['--rg', 'rg'], { az: e.az, env: {}, print: (s) => printed.push(s) });
  assert.equal(e.apps['loom-migrate'].secrets['caller-key'], callerKey('tok-1', 'loom-migrate'));
  assert.equal(e.writes.length, 2);
  main(['--rg', 'rg'], { az: e.az, env: {}, print: (s) => printed.push(s) });
  assert.equal(e.writes.length, 2);
  assert.deepEqual(printed, []);
});

test('each service has a key of its own', () => {
  // BREAKS IF the service name leaves the derivation: one stolen key would open them all.
  assert.equal(new Set(SERVICES.map((s) => callerKey('tok-1', s))).size, SERVICES.length);
});

test('stops when the Console holds no token', () => {
  const e = estate({ 'loom-console': { secrets: {}, env: [] } });
  assert.throws(() => main(['--rg', 'rg'], { az: e.az, env: {} }), /has no 'loom-internal-token'/);
});

test('bicep, the Console and this script name the same services', () => {
  const ts = read('apps/fiab-console/lib/auth/service-caller.ts');
  const bicep = read('platform/fiab/bicep/modules/admin-plane/main.bicep');
  for (const s of SERVICES) {
    assert.ok(ts.includes(`'${s}'`), `service-caller.ts does not know ${s}`);
    // loom-onelake is deployed on its own, so main.bicep does not name it.
    if (s !== 'loom-onelake') assert.ok(bicep.includes(`callerKey: guid(loomInternalToken, 'loom-caller-${s}-v1')`), `main.bicep gives ${s} no key`);
  }
  assert.ok(ts.includes('`loom-caller-${service}-v1`'));
});
