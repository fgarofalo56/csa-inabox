// #5885: one transient `azure/login` failure ("JSON is invalid ... char 0") in a
// build leg skipped the whole Commercial roll on 2026-12-21. Every Azure login in
// the two image-build workflows now goes through scripts/ci/az-login-retry.sh
// (bounded, last error printed, exit 1 on exhaustion; behaviour is tested in
// acr-pool-release-diagnose.test.mjs). These pins hold the WIRING.
//
// Needles are lifted from the real workflow text at runtime. Set
// LOGIN_WIRING_FULL / LOGIN_WIRING_BUILD to sandbox copies to run a mutation
// without touching the tracked tree.
//
// Run: node --test scripts/ci/__tests__/build-login-retry-wiring.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FULL = process.env.LOGIN_WIRING_FULL ?? join(ROOT, '.github', 'workflows', 'full-app-deploy-commercial.yml');
const BUILD = process.env.LOGIN_WIRING_BUILD ?? join(ROOT, '.github', 'workflows', 'build-fiab-images-acr-tasks.yml');
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

// Split a workflow into its steps (a step starts at a 6-space "- ").
function steps(text) {
  return text.split(/\n(?= {6}- )/).filter((s) => /^ {6}- /.test(s));
}
const stepName = (s) => (s.match(/^ {6}- (?:name|uses): (.*)$/m) ?? [])[1] ?? '';
function loginSteps(text) {
  // Comment lines are dropped: a comment that merely mentions the helper or
  // continue-on-error is not a step that runs it.
  return steps(text)
    .map((s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'))
    .filter((s) => /^\s+run: bash scripts\/ci\/az-login-retry\.sh/m.test(s));
}
function jobBody(text, id) {
  const start = text.indexOf(`\n  ${id}:\n`);
  assert.ok(start >= 0, `job ${id} must exist`);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9_-]+:\s*\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

for (const [label, file, minLogins] of [
  ['full-app-deploy-commercial', FULL, 8],
  ['build-fiab-images-acr-tasks', BUILD, 12],
]) {
  const text = read(file);
  test(`${label}: no step logs in through azure/login (it has no retry)`, () => {
    const hits = steps(text).filter((s) => /uses:\s*azure\/login@/i.test(s)).map(stepName);
    assert.deepEqual(hits, [], 'a revert to azure/login in any job re-opens the single-shot login that skipped the 2026-12-21 roll');
    // positive pair: the retry helper is actually called, at least once per login site.
    assert.ok(loginSteps(text).length >= minLogins, `expected >= ${minLogins} az-login-retry.sh steps, found ${loginSteps(text).length}; removing the helper from a job turns this red`);
  });
  test(`${label}: no login step is continue-on-error and each passes the three ids and no client secret`, () => {
    for (const s of loginSteps(text)) {
      assert.doesNotMatch(s, /continue-on-error/, `${stepName(s)}: continue-on-error would discard an exhausted login and let the leg run unauthenticated`);
      for (const v of ['AZ_CLIENT_ID', 'AZ_TENANT_ID', 'AZ_SUBSCRIPTION_ID']) {
        assert.match(s, new RegExp(`^ {10}${v}: \\$\\{\\{ .+ \\}\\}$`, 'm'), `${stepName(s)}: ${v} unset means the helper retries on an empty value and then fails every run`);
      }
      assert.doesNotMatch(s, /CLIENT_SECRET/, `${stepName(s)}: the sign-in is OIDC; an AZ_CLIENT_SECRET line would bring the stored secret back`);
    }
  });
}

test('build-fiab-images-acr-tasks: Gov login steps select the Gov cloud, Commercial ones do not', () => {
  for (const s of loginSteps(read(BUILD))) {
    const gov = /AZURE_GOV_CLIENT_ID/.test(s);
    if (gov) assert.match(s, /az-login-retry\.sh --cloud AzureUSGovernment/, `${stepName(s)}: a Gov login without --cloud logs into the public cloud`);
    else assert.doesNotMatch(s, /--cloud/, `${stepName(s)}: a Commercial login must not switch cloud`);
  }
});

test('full-app-deploy: the build matrix leg and verify-images both log in with the retry helper before any az call', () => {
  const t = read(FULL);
  for (const id of ['build', 'verify-images', 'open-acr']) {
    const j = jobBody(t, id);
    const login = j.indexOf('az-login-retry.sh');
    assert.ok(login >= 0, `job ${id} has no retrying login`);
    const firstAz = j.search(/\baz (acr|account|containerapp|group|resource)\b/);
    assert.ok(firstAz < 0 || login < firstAz, `job ${id}: login must precede the first az call`);
  }
});

test('full-app-deploy: the image-contract failure says the roll was skipped and why (R7), and the verify-images comment no longer claims a partial build still rolls', () => {
  const t = read(FULL);
  const i = t.indexOf('- name: Image contract');
  assert.ok(i >= 0, 'Image contract step must exist');
  const rest = t.slice(i);
  const step = rest.slice(0, rest.slice(1).search(/\n {2}[a-z0-9_-]+:\s*\n/) + 1);
  assert.match(step, /CONTRACT_RC=\$\?/, 'the gate must capture the checker exit code, not discard it');
  assert.match(step, /THE ROLL WAS SKIPPED because the image contract failed/, 'without this the log never says the roll was skipped');
  assert.match(step, /exit "\$CONTRACT_RC"/, 'fail closed: the step must still fail the job');
  assert.match(step, /BUILD_RESULT: \$\{\{ needs\.build\.result \}\}/, 'the message cites the build result');
  assert.doesNotMatch(t, /the roll ships whatever :TAG images exist/, 'the old comment asserted a lenient roll that the Image contract step does not allow');
  assert.match(t, /A partial build failure therefore stops the roll/, 'the replacement comment states the real behaviour');
});
