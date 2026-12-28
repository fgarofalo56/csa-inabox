// The loom-risingwave roll guard and the saved-object listing.
//   node --test scripts/ci/__tests__/risingwave-guard-and-list.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { ensureAddress, replacement } from '../../csa-loom/ensure-risingwave-address.mjs';
import { DEFAULT_STORE_DIR, decide, judgeDurability, readApp, verifyRoll } from '../risingwave-roll-guard.mjs';
import { JOB_SCRIPT, KINDS, appSettings, jobSpec, readResult, safeName } from '../risingwave-objects-job.mjs';
import { ROLL_APPS } from '../deploy-image-roles.mjs';
import { parseJobBlock } from '../check-full-app-deploy-contract.mjs';

const text = (rel) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function app({ env = [], volumes = [], mounts = [] } = {}) {
  return { properties: { template: { containers: [{ env, volumeMounts: mounts }], volumes } } };
}
const share = (mountPath, storageType = 'AzureFile') => ({
  volumes: [{ name: 'rw', storageType }],
  mounts: [{ volumeName: 'rw', mountPath }],
});

test('the store directory the guard assumes is the one the entrypoint uses', () => {
  const m = /^STORE_DIR="\$\{LOOM_RW_STORE_DIRECTORY:-([^}]+)\}"$/m.exec(text('apps/loom-risingwave/scripts/entrypoint.sh'));
  assert.equal(m?.[1], DEFAULT_STORE_DIR);
});

test('the app as bicep renders it today is not durable, and is held', () => {
  const live = app({ env: [{ name: 'LOOM_LAKE_ACCOUNT', value: 'x' }] });
  assert.equal(judgeDurability(live).durable, false);
  assert.equal(decide({ present: true, app: live }, false).decision, 'hold');
});

test('a durable STATE store alone does not make the definitions durable', () => {
  // Breaks if the guard treats RW_STATE_STORE as durability.
  const live = app({ env: [{ name: 'RW_STATE_STORE', value: 'hummock+azblob://c@r' }] });
  assert.equal(decide({ present: true, app: live }, false).decision, 'hold');
});

test('the store directory on a persistent share is durable; EmptyDir and a sibling path are not', () => {
  assert.equal(judgeDurability(app(share(DEFAULT_STORE_DIR))).durable, true);
  assert.equal(judgeDurability(app(share('/root', 'NfsAzureFile'))).durable, true);
  assert.equal(judgeDurability(app(share(DEFAULT_STORE_DIR, 'EmptyDir'))).durable, false);
  assert.equal(judgeDurability(app(share('/root/.rising'))).durable, false);
});

test('state kept off the share is not durable', () => {
  for (const value of ['hummock+memory', 'hummock+fs:///tmp/state']) {
    const live = app({ env: [{ name: 'RW_STATE_STORE', value }], ...share(DEFAULT_STORE_DIR) });
    assert.equal(judgeDurability(live).durable, false, value);
  }
});

test('the accept flag rolls a non-durable app and says what is lost', () => {
  const d = decide({ present: true, app: app() }, true);
  assert.equal(d.decision, 'roll');
  assert.match(d.reason, /LOSS ACCEPTED/);
});

test('only a ResourceNotFound answer means absent; any other failure throws', () => {
  const fail = (stderr) => () => ({ status: 3, stderr, stdout: '' });
  assert.deepEqual(readApp('rg', 'a', fail('ERROR: (ResourceNotFound) gone')), { present: false });
  assert.throws(() => readApp('rg', 'a', fail('ERROR: (AuthorizationFailed) no')), /could not read/);
  assert.throws(() => judgeDurability({}), /no container/);
});

test('verify passes only when the latest revision is the ready one', async () => {
  const answer = (ready) => () => ({
    status: 0,
    stdout: JSON.stringify({ properties: { latestRevisionName: 'a--2', latestReadyRevisionName: ready } }),
  });
  const opts = { attempts: 2, sleep: async () => {} };
  assert.equal((await verifyRoll('rg', 'a', { ...opts, run: answer('a--2') })).ready, true);
  assert.equal((await verifyRoll('rg', 'a', { ...opts, run: answer('a--1') })).ready, false);
});

test('both lanes that replace the app ask the guard first', () => {
  assert.ok(ROLL_APPS.includes('loom-risingwave'));
  const roll = parseJobBlock(text('.github/workflows/full-app-deploy-commercial.yml'), 'redeploy-with-apps');
  const guardAt = roll.indexOf('risingwave-roll-guard.mjs --rg "$RG" --accept-view-loss "$ACCEPT_RW_LOSS") || exit 1');
  assert.ok(guardAt > 0, 'the Commercial roll asks the guard and stops if it cannot answer');
  assert.ok(roll.indexOf('[[ "$RW_PLAN" == "roll" ]] || continue') > guardAt);
  assert.ok(guardAt < roll.indexOf('-- az containerapp update'), 'the guard runs before the update');
  const gov = text('.github/workflows/gov-provision-streaming-migrate.yml');
  assert.match(gov, /\[ "\$RW_PLAN" != "roll" \] \|\| az deployment group create -g "\$RG" -n "loom-risingwave-\$\(/);
  // The decision precedes the password write, which would itself restart the app.
  const decided = gov.indexOf('RW_PLAN=$(node scripts/ci/risingwave-roll-guard.mjs');
  const held = gov.indexOf('if [ "$RW_PLAN" != "roll" ]; then', decided);
  const written = gov.indexOf('risingwave-root-secret.bicep \\\n', decided);
  assert.ok(decided > 0 && held > decided && written > held);
  assert.match(gov.slice(held, written), /\n {12}exit 0\n {10}fi\n/);
});

// ── listing ──────────────────────────────────────────────────────────────────
const RELS = Object.keys(KINDS);
function log(body, run = 'ab12') {
  return [...body, 'END'].map((l, i) => `RWLIST|${run}|${i + 1}|${l}`).join('\n');
}
function oneDb({ rel = 'rw_materialized_views', names = [], count = names.length } = {}) {
  const body = ['DATABASES|1', 'DB|dev'];
  for (const r of RELS) {
    body.push(`COUNT|${r}|${r === rel ? count : 0}`);
    if (r === rel) for (const n of names) body.push(`NAME|${r}|public|${n}`);
  }
  return body;
}

test('a complete log gives the counts and keeps every name out of the public report', () => {
  const body = oneDb({ names: ['orders_mv'] }).map((l) => (l === 'DB|dev' ? 'DB|contoso_db' : l));
  const r = readResult(log(body), 'ab12');
  assert.equal(r.exitCode, 0);
  assert.ok(r.lines.includes('  materialized views: 1'));
  // Red when an object, schema or database name reaches the report.
  assert.doesNotMatch(r.lines.join('\n'), /orders_mv|public\.|contoso_db/);
  assert.match(r.lines.at(-1), /Log Analytics: lines that start with RWLIST\|ab12\|/);
  assert.ok(r.lines.includes('LISTED: 1 saved object(s) in 1 database(s).'));
});

test('an engine that could not be reached is UNKNOWN, never an empty list', () => {
  const r = readResult(log(['UNKNOWN|connect or list databases, psql exit 2']), 'ab12');
  assert.equal(r.exitCode, 2);
  assert.match(r.lines.join('\n'), /UNKNOWN/);
  assert.doesNotMatch(r.lines.join('\n'), /LISTED|: 0/);
});

test('missing kinds, missing names, missing databases and no databases are UNKNOWN', () => {
  assert.equal(readResult(log(['DATABASES|1', 'DB|dev']), 'ab12').exitCode, 2);
  assert.equal(readResult(log(oneDb({ names: ['a'], count: 2 })), 'ab12').exitCode, 2);
  assert.equal(readResult(log(['DATABASES|2', ...oneDb().slice(1)]), 'ab12').exitCode, 2);
  assert.equal(readResult(log(['DATABASES|0']), 'ab12').exitCode, 2);
});

test('a log with a lost line or no END is incomplete', () => {
  const whole = log(oneDb({ names: ['a'] })).split('\n');
  assert.equal(readResult(whole.slice(0, -1).join('\n'), 'ab12').exitCode, 3);
  assert.equal(readResult(whole.filter((_, i) => i !== 3).join('\n'), 'ab12').exitCode, 3);
  assert.equal(readResult(whole.join('\n'), 'ffff').exitCode, 3);
});

test('a name cannot start a workflow command', () => {
  const out = safeName('x::add-mask::y ##[error]\r\nz');
  assert.doesNotMatch(out, /::|##\[|[\r\n]/);
  assert.match(out, /add-mask/);
});

test('the job reads names only, from every kind, and never prints psql errors', () => {
  for (const rel of RELS) assert.ok(JOB_SCRIPT.includes(rel), rel);
  assert.doesNotMatch(JOB_SCRIPT, /definition|connection_info|SHOW CREATE|DROP |ALTER |CREATE /i);
  // psql's own text goes to a file that is only searched, never printed.
  assert.match(JOB_SCRIPT, /2>\/tmp\/err/);
  assert.doesNotMatch(JOB_SCRIPT, /(cat|head|tail|sed)[^\n]*\/tmp\/err|<\/tmp\/err/);
  assert.match(JOB_SCRIPT, /PGDATABASE="\$1"/);
});

const engine = {
  name: 'loom-risingwave',
  properties: {
    environmentId: '/subscriptions/s/env',
    template: { containers: [{ image: 'acr.azurecr.io/loom-risingwave:v0.1' }] },
    configuration: {
      ingress: { fqdn: 'loom-risingwave.internal.x.io', targetPort: 4566, exposedPort: 4566 },
      secrets: [{ name: 'risingwave-root-password', keyVaultUrl: 'https://kv.vault.azure.net/secrets/p', identity: '/subscriptions/s/id' }],
      registries: [{ server: 'acr.azurecr.io', identity: '/subscriptions/s/id' }],
    },
  },
};

test('the job runs psql in place of the engine entrypoint, with the password by reference', () => {
  const spec = jobSpec({ ...appSettings(engine), LOCATION: 'centralus', RUN_ID: 'ab12' });
  const c = spec.properties.template.containers[0];
  assert.deepEqual(c.command.slice(0, 2), ['/bin/sh', '-c']);
  assert.deepEqual(c.env.find((e) => e.name === 'PGPASSWORD'), { name: 'PGPASSWORD', secretRef: 'risingwave-root-password' });
  assert.equal(spec.properties.configuration.secrets[0].value, undefined);
});

test('an inline password cannot be referenced, so the settings are refused', () => {
  const inline = structuredClone(engine);
  inline.properties.configuration.secrets = [{ name: 'risingwave-root-password' }];
  assert.throws(() => appSettings(inline), /SECRET_URL/);
});

// ── the root credential ──────────────────────────────────────────────────────
// Both references are versionless, so a new secret version makes Container Apps
// restart the engine, and that empties it. A deploy must only ever CREATE it.
const MODULES = 'platform/fiab/bicep/modules';
const WRITERS = [
  `${MODULES}/admin-plane/keyvault.bicep#risingwaveRootPasswordSecret`,
  `${MODULES}/admin-plane/risingwave-root-secret.bicep#secret`,
];
const ROOT = new URL('../../../', import.meta.url);

function walk(dir, ext) {
  return readdirSync(new URL(`${dir}/`, ROOT), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === '__tests__' ? [] : walk(rel, ext);
    return ext.test(e.name) ? [rel] : [];
  });
}

/** Key Vault secrets any bicep file DEPLOYS for this engine, with their decorators. */
function engineSecrets() {
  return walk('platform', /\.bicep$/).flatMap((rel) => {
    const lines = text(rel).split('\n');
    return lines.flatMap((line, i) => {
      const m = /^\s*resource\s+(\w+)\s+'Microsoft\.KeyVault\/vaults\/secrets@[^']+'\s*=/.exec(line);
      if (!m || !(/risingwave/i.test(m[1]) || rel.includes('risingwave-root-secret'))) return [];
      const decorators = [];
      for (let j = i - 1; j >= 0 && /^\s*(@|\/\/)/.test(lines[j]); j--) decorators.push(lines[j].trim());
      return [{ id: `${rel}#${m[1]}`, decorators }];
    });
  });
}

test('the two known bicep writers, and no third, deploy the root credential', () => {
  assert.deepEqual(engineSecrets().map((s) => s.id).sort(), WRITERS);
});

test('every writer creates it only when it does not exist', () => {
  for (const s of engineSecrets()) assert.ok(s.decorators.includes('@onlyIfNotExists()'), s.id);
});

test('no workflow or script writes it on the data plane', () => {
  const offenders = [...walk('.github/workflows', /\.ya?ml$/), ...walk('scripts', /\.(sh|py|ps1)$/)].filter((rel) =>
    text(rel)
      .replace(/\\\n/g, ' ')
      .split('\n')
      .some((l) => !/^\s*#/.test(l) && /keyvault\s+secret\s+set\b/.test(l) && /risingwave|RW_PASSWORD/i.test(l)),
  );
  assert.deepEqual(offenders, []);
});

test('no output carries the value, and the module still hands out the reference', () => {
  for (const id of WRITERS) {
    assert.doesNotMatch(text(id.split('#')[0]), /^output\s[^\n]*\b(rootPassword|risingwaveRootPassword)\b/m, id);
  }
  assert.match(text(WRITERS[1].split('#')[0]), /^output secretUri string = /m);
});

// ── the address: app name and exposed port ──────────────────────────────────
test('every writer of the value, and both module outputs, use the app name', () => {
  const main = text(`${MODULES}/admin-plane/main.bicep`);
  assert.match(main, /name: 'LOOM_RISINGWAVE_URL', value: risingwaveActive \? 'loom-risingwave:4566' : ''/);
  assert.match(text(`${MODULES}/data-plane/loom-risingwave-aca.bicep`), /^output pgWireEndpoint string = '\$\{app\.name\}:\$\{frontendPort\}'$/m);
  assert.match(text(`${MODULES}/shared/redis-oss-aca.bicep`), /^output endpoint string = '\$\{app\.name\}:\$\{targetPort\}'$/m);
  assert.match(text('.github/workflows/gov-provision-streaming-migrate.yml'), /"LOOM_RISINGWAVE_URL=\$RISINGWAVE_APP:4566"/);
});

/** Run JOB_SCRIPT under sh with psql replaced by a function that answers per host. */
function runJob(answers) {
  const stub = [
    'psql() {',
    '  while [ $# -gt 0 ]; do case "$1" in -h) h="$2"; shift ;; -c) c="$2"; shift ;; esac; shift; done',
    '  case "$h" in',
    ...Object.entries(answers).map(([host, err]) => (err ? `    ${host}) echo "${err}" >&2; return 2 ;;` : `    ${host}) : ;;`)),
    '  esac',
    '  case "$c" in *"count(*) FROM rw_catalog.rw_databases"*) echo 1 ;; *"count(*)"*) echo 0 ;; *rw_databases*) echo dev ;; esac',
    '}',
  ].join('\n');
  const r = spawnSync('sh', ['-c', `${stub}\n${JOB_SCRIPT}`], {
    encoding: 'utf8',
    env: { ...process.env, RUN: 'ab12', RW_NAME: 'byname', RW_FQDN: 'byfqdn', RW_PORT: '4566' },
  });
  return readResult(r.stdout, 'ab12');
}

test('the job tries the app name first and says that it answered', () => {
  const r = runJob({ byname: '', byfqdn: 'connection refused' });
  assert.equal(r.exitCode, 0);
  assert.equal(r.lines[0], 'connected by app name');
});

test('when only the FQDN answers, the report says so and why the name did not', () => {
  const r = runJob({ byname: 'could not translate host name', byfqdn: '' });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.lines.slice(0, 2), ['by app name: name not resolved', 'connected by FQDN']);
});

test('when neither answers it is UNKNOWN, with a class for each and none of psql\'s text', () => {
  for (const [err, kind] of [
    ['connection to server failed: timeout expired', 'timeout'],
    ['connection to server at 10.0.0.9 failed: Connection refused', 'refused'],
    ['FATAL: password authentication failed for user root', 'login rejected'],
    ['something else entirely 10.0.0.9', 'other'],
  ]) {
    const r = runJob({ byname: err, byfqdn: err });
    assert.equal(r.exitCode, 2, kind);
    assert.deepEqual(r.lines.slice(0, 2), [`by app name: ${kind}`, `by FQDN: ${kind}`]);
    assert.doesNotMatch(r.lines.join('\n'), /10\.0\.0\.9|password authentication|LISTED/);
  }
});

test('a TRIED line cannot carry free text into the report', () => {
  const r = readResult(log(['TRIED|name|host 10.0.0.9 said no', 'UNKNOWN|x']), 'ab12');
  assert.equal(r.lines[0], 'by app name: other');
});

test('only the FQDN form of the Console value is rewritten', () => {
  assert.equal(replacement('loom-risingwave.internal.x.io:4566', engine), 'loom-risingwave:4566');
  assert.equal(replacement('loom-risingwave.internal.old-env.io:4566', engine), 'loom-risingwave:4566');
  for (const keep of [undefined, '', 'loom-risingwave:4566', 'rw.contoso.example:4566']) {
    assert.equal(replacement(keep, engine), null, String(keep));
  }
});

test('the roll script writes once, leaves an absent engine alone and fails on an unreadable one', () => {
  const calls = [];
  const az = (value, engineAnswer) => (args) => {
    calls.push(args[1]);
    if (args[1] === 'update') return { status: 0, stdout: '', stderr: '' };
    if (args.includes('loom-risingwave')) return engineAnswer ?? { status: 0, stdout: JSON.stringify(engine), stderr: '' };
    const app = { properties: { template: { containers: [{ env: [{ name: 'LOOM_RISINGWAVE_URL', value }] }] } } };
    return { status: 0, stdout: JSON.stringify(app), stderr: '' };
  };
  ensureAddress(az('loom-risingwave.internal.x.io:4566'), 'rg', 'loom-console', 'loom-risingwave');
  assert.deepEqual(calls, ['show', 'show', 'update']);
  calls.length = 0;
  ensureAddress(az('loom-risingwave:4566'), 'rg', 'loom-console', 'loom-risingwave');
  ensureAddress(az('x', { status: 3, stdout: '', stderr: '(ResourceNotFound)' }), 'rg', 'loom-console', 'loom-risingwave');
  assert.ok(!calls.includes('update'));
  assert.throws(() => ensureAddress(az('x', { status: 1, stdout: '', stderr: '(AuthorizationFailed)' }), 'rg', 'c', 'loom-risingwave'), /could not read/);
  const roll = parseJobBlock(text('.github/workflows/full-app-deploy-commercial.yml'), 'redeploy-with-apps');
  const at = roll.indexOf('ensure-risingwave-address.mjs --rg "$RG" --console loom-console');
  assert.ok(at > 0 && at < roll.indexOf('APPS=('), 'the address is set before the roll');
});
