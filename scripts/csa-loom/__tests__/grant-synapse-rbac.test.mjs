/**
 * grant-synapse-rbac-invnet-job.sh + synapse-rbac-grant-container.sh (#5614), run for
 * real against a stub `az` and a stub `curl` (fixtures/*-synapse-rbac-stub.sh). The scripts' own logic
 * is unmodified; only Azure is stubbed.
 *
 * LOOM_RBAC_REPO_ROOT points the suite at a SANDBOX COPY of the repo layout so a
 * mutation can be applied without touching the tracked tree (assertion-design.md).
 *
 * Each test names the input that breaks it in its message.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.LOOM_RBAC_REPO_ROOT || path.resolve(HERE, '../../..');
const CALLER = path.join(REPO, 'scripts/csa-loom/grant-synapse-rbac-invnet-job.sh');
const CONTAINER = path.join(REPO, 'scripts/csa-loom/synapse-rbac-grant-container.sh');
const STUB_BIN = path.join(HERE, 'fixtures');

const OBJ = 'oooooooo-0000-4000-8000-00000000000a';
const APP = 'aaaaaaaa-0000-4000-8000-00000000000b';
const ROLES = ['Synapse Administrator', 'Synapse SQL Administrator', 'Synapse Artifact Publisher'];
const TOKEN = 'dev-token-not-real';

function sh(script, env) {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbac-stub-'));
  // az -> the stub, placed first on PATH INSIDE bash (Windows PATH is `;`-separated in Node).
  const azDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbac-bin-'));
  fs.copyFileSync(path.join(STUB_BIN, 'az-synapse-rbac-stub.sh'), path.join(azDir, 'az'));
  fs.chmodSync(path.join(azDir, 'az'), 0o755);
  fs.copyFileSync(path.join(STUB_BIN, 'curl-synapse-rbac-stub.sh'), path.join(azDir, 'curl'));
  fs.chmodSync(path.join(azDir, 'curl'), 0o755);
  const wrapper = [
    'PATH="$(cygpath -u "$AZ_DIR" 2>/dev/null || printf %s "$AZ_DIR"):$PATH"; export PATH',
    'STUB_DIR="$(cygpath -u "$STUB_DIR_W" 2>/dev/null || printf %s "$STUB_DIR_W")"; export STUB_DIR',
    'S="$(cygpath -u "$SCRIPT_W" 2>/dev/null || printf %s "$SCRIPT_W")"',
    'bash "$S"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', wrapper], {
    encoding: 'utf8',
    env: { ...process.env, AZ_DIR: azDir, STUB_DIR_W: stubDir, SCRIPT_W: script, ...env },
  });
  const read = (f) => (fs.existsSync(path.join(stubDir, f)) ? fs.readFileSync(path.join(stubDir, f), 'utf8') : '');
  return {
    status: r.status,
    out: `${r.stdout}${r.stderr}`,
    calls: read('calls.log').split('\n').filter(Boolean),
    http: read('http.log').split('\n').filter(Boolean),
    auth: read('auth.log'),
    assign: read('assign.txt').split('\n').filter(Boolean),
    secretLeft: fs.existsSync(path.join(stubDir, 'secret')),
    jobLeft: fs.existsSync(path.join(stubDir, 'job')),
    stubDir,
  };
}

const containerEnv = (extra = {}) => ({
  SYNAPSE_TOKEN: TOKEN, SYNAPSE_WS: 'syn-test',
  UAMI: OBJ, UAMI_APPID: APP, AZ_CLOUD: 'AzureUSGovernment', ...extra,
});
const callerEnv = (extra = {}) => ({
  ADMIN_RG: 'rg-admin', ADMIN_SUB: 'adm', CAE: 'cae', SYNAPSE_WS: 'syn-test',
  CONSOLE_UAMI_PRINCIPAL: OBJ, CONSOLE_UAMI_APPID: APP,
  GITHUB_ACTIONS: 'true', STUB_TOKEN: TOKEN,
  AZ_CLOUD: 'AzureUSGovernment', POLLS: '3', POLL_SECONDS: '0', ...extra,
});
const puts = (r) => r.http.filter((c) => c.startsWith('PUT ')).map((c) => ({ url: c.split(' ')[1], body: JSON.parse(c.slice(c.indexOf('{'))) }));
const writes = (calls) => calls.filter((c) => /job (create|update|delete|start|secret)/.test(c));

// ---------------------------------------------------------------- container script

test('container: nothing assigned -> grants exactly the three roles for BOTH ids, reads back, exits 0', () => {
  const r = sh(CONTAINER, containerEnv());
  assert.equal(r.status, 0, r.out);
  const created = puts(r);
  assert.equal(created.length, 6, 'would be 3 if the app-id arm were dropped; would be 6+ if a fourth role crept in');
  const rolesGranted = [...new Set(created.map((c) => c.body.roleId))].sort();
  assert.deepEqual(rolesGranted, ROLES.map((x) => x.replaceAll(' ', '-')).sort(), 'a fourth role (e.g. Owner-like) would add an entry here');
  assert.match(r.out, /GRANTED \(object\): Synapse Administrator/);
  assert.match(r.out, /GRANTED \(appid\): Synapse Administrator/);
  assert.match(r.out, /LOOM_SYNAPSE_RBAC_RESULT ok present=0 granted=6/);
  assert.equal(r.assign.length, 6);
  for (const { url, body } of created) {
    assert.match(url, /^https:\/\/syn-test\.dev\.azuresynapse\.usgovcloudapi\.net\/roleAssignments\/[0-9a-f-]{36}\?api-version=2020-08-01-preview$/, 'the Gov cloud must select the Gov endpoint');
    assert.equal(body.scope, 'workspaces/syn-test', 'a narrower scope would not be the workspace-wide role');
    assert.equal(body.principalType, 'ServicePrincipal');
  }
  assert.deepEqual(r.calls, [], 'an az call here means the container signs in by itself again, which needs a stored credential');
  assert.ok(r.auth.includes(`Authorization: Bearer ${TOKEN}`) && !r.http.join().includes(TOKEN), 'the token goes in on stdin, not in an argument');
  assert.ok(!r.out.includes(TOKEN), 'breaks if the token is echoed');
});

test('container: already present -> no create call, reports PRESENT (not FAILED), exits 0', () => {
  const lines = ROLES.flatMap((ro) => [`${ro}|${OBJ}`, `${ro}|${APP}`]).join('\n');
  const r = sh(CONTAINER, containerEnv({ STUB_SEED: lines }));
  assert.equal(r.status, 0, r.out);
  assert.equal(puts(r).length, 0, 'a create call here means PRESENT is not detected; the app id is on page 2, so ignoring x-ms-continuation does that');
  assert.match(r.out, /LOOM_SYNAPSE_RBAC_RESULT ok present=6 granted=0/);
  assert.doesNotMatch(r.out, /FAILED/);
});

test('container: create fails for the app id -> FAILED with the error text, exits non-zero', () => {
  const r = sh(CONTAINER, containerEnv({ STUB_ASSIGN_CREATE_FAIL_ID: APP }));
  assert.notEqual(r.status, 0, 'the old script ended 0 here ("already assigned, or insufficient rights")');
  assert.match(r.out, /FAILED \(appid\): Synapse Administrator: HTTP 403 .*Forbidden/);
  assert.match(r.out, /LOOM_SYNAPSE_RBAC_RESULT failed missing=3/);
  assert.doesNotMatch(r.out, /already assigned, or insufficient rights/);
});

test('container: a role present for the OBJECT id only (app-id never lands) -> non-zero', () => {
  const lines = ROLES.map((ro) => `${ro}|${OBJ}`).join('\n');
  const r = sh(CONTAINER, containerEnv({ STUB_SEED: lines, STUB_ASSIGN_CREATE_FAIL_ID: APP }));
  assert.notEqual(r.status, 0, 'object-id-only is the broken-login state this fix exists for');
  assert.match(r.out, /NOT PRESENT \(appid\): Synapse SQL Administrator/);
  assert.doesNotMatch(r.out, /NOT PRESENT \(object\)/, 'the object-id roles ARE present; only the app id is missing');
});

test('container: Synapse refuses the APP id as unknown -> the object-id grants are enough', () => {
  const r = sh(CONTAINER, containerEnv({ STUB_INVALID_ID: APP }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /NOT USED \(appid\): Synapse Administrator/);
  assert.equal(r.assign.length, 3);
});

test('container: Synapse refuses the OBJECT id as unknown -> non-zero, nothing excuses it', () => {
  const r = sh(CONTAINER, containerEnv({ STUB_INVALID_ID: OBJ }));
  assert.notEqual(r.status, 0, 'breaks if the exemption forgets to check the kind of id');
  assert.match(r.out, /NOT PRESENT \(object\): Synapse Administrator/);
});

test('container: create returns 0 but stores nothing -> the read-back catches it, non-zero', () => {
  const r = sh(CONTAINER, containerEnv({ STUB_NOPERSIST: '1' }));
  assert.notEqual(r.status, 0, 'without the read-back this reports GRANTED and exits 0');
  assert.match(r.out, /GRANTED \(object\)/);
  assert.match(r.out, /NOT PRESENT/);
});

test('container: an unreadable listing is a failure, not a pass', () => {
  const r = sh(CONTAINER, containerEnv({ STUB_LIST_FAIL: '1' }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /NOT VERIFIED/);
});

test('container: the Spark identity gets its two lesser roles by both ids, and only those', () => {
  const r = sh(CONTAINER, containerEnv({ SPARK_UAMI: 'spark-obj', SPARK_UAMI_APPID: 'spark-app' }));
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(puts(r).filter((p) => p.body.principalId.startsWith('spark-')).map((p) => `${p.body.roleId} ${p.body.principalId}`).sort(),
    ['Synapse-Artifact-User spark-app', 'Synapse-Artifact-User spark-obj', 'Synapse-Compute-Operator spark-app', 'Synapse-Compute-Operator spark-obj'],
    'users write the code that runs as this identity, so an administrator role here would be a hole');
});

test('container: no token -> non-zero and no request', () => {
  const r = sh(CONTAINER, containerEnv({ SYNAPSE_TOKEN: '' }));
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.http, [], 'breaks if it calls the workspace with an empty bearer token');
});

test('container: Commercial cloud selects the Commercial endpoint', () => {
  const r = sh(CONTAINER, containerEnv({ AZ_CLOUD: 'AzureCloud' }));
  assert.equal(r.status, 0, r.out);
  assert.ok(r.http.length > 0, 'positive control');
  for (const c of r.http) assert.match(c.split(' ')[1], /^https:\/\/syn-test\.dev\.azuresynapse\.net\//, 'the Gov endpoint must not leak into a Commercial run');
});

// ---------------------------------------------------------------- caller

test('caller: Succeeded -> exit 0, deploy credential removed from the job (job deleted)', () => {
  const r = sh(CALLER, callerEnv({ STUB_STATUS: 'Succeeded' }));
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /CONFIRMED/);
  assert.equal(r.secretLeft, false, 'the secret survives if the delete-on-exit trap is removed');
  assert.equal(r.jobLeft, false);
  assert.ok(r.calls.some((c) => c.includes('job secret set')), 'positive control: the secret WAS set during the run');
  assert.ok(r.calls.some((c) => c.includes('job delete')));
  assert.deepEqual(r.calls.filter((c) => c.includes('get-access-token')), ['account get-access-token --resource https://dev.azuresynapse.usgovcloudapi.net --query accessToken -o tsv'],
    'breaks if the token is for another service, or a second one is minted');
  assert.ok(r.calls.some((c) => c.includes(`--secrets access-token=${TOKEN} `)), 'breaks if anything else is handed to the job');
  assert.ok(r.out.includes(`::add-mask::${TOKEN}`), 'Actions does not know this value, so it has to be masked');
  assert.ok(!r.out.replace(`::add-mask::${TOKEN}`, '').includes(TOKEN), 'the token is printed nowhere else');
});

test('caller: Commercial mints for the Commercial endpoint; outside Actions the token is not printed at all', () => {
  const r = sh(CALLER, callerEnv({ AZ_CLOUD: 'AzureCloud', GITHUB_ACTIONS: '' }));
  assert.equal(r.status, 0, r.out);
  assert.ok(r.calls.some((c) => c.includes('get-access-token --resource https://dev.azuresynapse.net ')));
  assert.ok(!r.out.includes(TOKEN), 'the mask command would print the token to a terminal');
});

test('caller: no token -> non-zero with the reason, nothing created', () => {
  const r = sh(CALLER, callerEnv({ STUB_TOKEN_FAIL: '1' }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /could not get an access token.*AADSTS700213/);
  assert.deepEqual(writes(r.calls), [], 'breaks if the job is created before the token is known to exist');
});

const secretSets = (calls) => calls.filter((c) => c.includes('job secret set')).length;

test('caller (#5872): one transient connection reset on secret set -> retried, then Succeeded, exit 0', () => {
  const r = sh(CALLER, callerEnv({ STUB_STATUS: 'Succeeded', STUB_SECRET_FAIL_N: '1', SECRET_RETRY_SECONDS: '0' }));
  assert.equal(r.status, 0, r.out);
  assert.equal(secretSets(r.calls), 2, 'a script that does not retry makes 1 call and exits 1 (the run-50688257721 failure)');
  assert.match(r.out, /transient error \(attempt 1\/3\)/);
  assert.match(r.out, /CONFIRMED/);
});

test('caller (#5872): connection reset on every attempt -> fails closed after exactly 3, reason is the real error not spinner text', () => {
  const r = sh(CALLER, callerEnv({ STUB_SECRET_FAIL_N: '99', SECRET_RETRY_SECONDS: '0' }));
  assert.notEqual(r.status, 0);
  assert.equal(secretSets(r.calls), 3, 'an unbounded retry would exceed 3; no retry would be 1');
  assert.match(r.out, /after 3 attempt\(s\): .*ConnectionResetError\(104/, 'the old head -c 300 kept only "/ Running .." and lost this text');
  assert.doesNotMatch(r.out, /Running \.\./, 'spinner text must be stripped from the reason');
  assert.equal(r.secretLeft, false);
  assert.equal(r.jobLeft, false, 'the job must still be deleted on the failure path');
});

test('caller (#5872): a non-transient secret-set error (Forbidden) is NOT retried', () => {
  const r = sh(CALLER, callerEnv({ STUB_SECRET_FAIL_N: '99', STUB_SECRET_FAIL_MSG: 'ERROR: (AuthorizationFailed) caller lacks write', SECRET_RETRY_SECONDS: '0' }));
  assert.notEqual(r.status, 0);
  assert.equal(secretSets(r.calls), 1, 'a retry-everything loop would make 3 calls here');
  assert.match(r.out, /after 1 attempt\(s\): ERROR: \(AuthorizationFailed\)/);
});

test('caller: Failed execution -> non-zero AND credential still removed', () => {
  const r = sh(CALLER, callerEnv({ STUB_STATUS: 'Failed' }));
  assert.notEqual(r.status, 0, 'the old script ended 0 on a Failed execution');
  assert.match(r.out, /ended Failed/);
  assert.equal(r.secretLeft, false, 'the secret survives a failed run if cleanup only runs on success');
  assert.equal(r.jobLeft, false);
});

test('caller: poll timeout (status never terminal) -> non-zero, credential removed', () => {
  const r = sh(CALLER, callerEnv({ STUB_STATUS: 'Running', POLLS: '2' }));
  assert.notEqual(r.status, 0, 'the old loop fell through to "complete" after the cap');
  assert.match(r.out, /did not finish within 2 polls/);
  assert.equal(r.secretLeft, false);
});

test('caller: environment cannot be resolved -> non-zero, nothing created', () => {
  const r = sh(CALLER, callerEnv({ STUB_ENV_FAIL: '1' }));
  assert.notEqual(r.status, 0, 'the old script exited 0 with a warning here');
  assert.match(r.out, /Could not resolve Container App Environment 'cae'.*AuthorizationFailed/s);
  assert.deepEqual(writes(r.calls), [], 'no job may be created when the environment is unknown');
});

test('caller: job does not start -> non-zero, credential removed', () => {
  const r = sh(CALLER, callerEnv({ STUB_START_FAIL: '1' }));
  assert.notEqual(r.status, 0);
  assert.match(r.out, /did not start: ERROR: start refused/);
  assert.equal(r.secretLeft, false);
});

test('caller: the job cannot be deleted -> non-zero even though the grant Succeeded, and says so', () => {
  const r = sh(CALLER, callerEnv({ STUB_DELETE_FAIL: '1' }));
  assert.notEqual(r.status, 0, 'a leftover token must not be a green run');
  assert.match(r.out, /Could not remove job .*still holds a deploy access token/);
  assert.equal(r.secretLeft, true, 'positive control: the stub really left the secret behind');
});

test('spark storage fix: the job gets one Synapse token; the ARM half runs on the runner', () => {
  const s = fs.readFileSync(path.join(REPO, 'scripts/csa-loom/run-spark-storage-fix-invnet-job.sh'), 'utf8').replace(/\r\n/g, '\n');
  const inner = s.slice(s.indexOf("<<'FIX_EOF'"), s.indexOf('\nFIX_EOF\n'));
  assert.match(inner, /managedPrivateEndpoints\/\$name/, 'positive control: this is the container script');
  assert.doesNotMatch(inner, /\baz\s/, 'an az call in the container needs a sign-in, and so a stored credential');
  const outer = s.replace(inner, '');
  assert.match(outer, /az role assignment create/, 'the storage role grant must not be lost in the move');
  assert.ok(outer.indexOf('private-endpoint-connection approve') > outer.indexOf('job execution show'), 'approval has to come after the job created the endpoints');
});

test('caller: dry run sends nothing and prints the workspace and the three roles', () => {
  const r = sh(CALLER, callerEnv({ DRY_RUN: '1' }));
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(writes(r.calls), [], 'any create/update/secret/start/delete call is a dry-run leak');
  assert.ok(r.calls.some((c) => c.includes('containerapp env show')), 'positive control: it did read the environment');
  assert.match(r.out, /workspace:\s+syn-test/);
  for (const ro of ROLES) assert.ok(r.out.includes(ro), `dry run must list ${ro}`);
  assert.equal(r.secretLeft, false);
});

test('caller: the cloud reaches the job (Gov) and an unknown cloud is refused', () => {
  const ok = sh(CALLER, callerEnv({ DRY_RUN: '1', AZ_CLOUD: 'AzureUSGovernment' }));
  assert.equal(ok.status, 0, ok.out);
  const bad = sh(CALLER, callerEnv({ AZ_CLOUD: 'AzureChinaCloud' }));
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.calls, []);
});
