/**
 * Workflow wiring for the Synapse RBAC grant (#5614). Behaviour of the scripts is
 * pinned in scripts/csa-loom/__tests__/grant-synapse-rbac.test.mjs; this file pins what
 * the workflows hand them. Expressions are LIFTED from the workflow text and evaluated,
 * never transcribed, so a typo cannot make the probe disagree with the file.
 *
 * LOOM_RBAC_REPO_ROOT points at a sandbox copy for mutation runs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = process.env.LOOM_RBAC_REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
const BOOTSTRAP = read('.github/workflows/csa-loom-post-deploy-bootstrap.yml');
const DISPATCH = read('.github/workflows/gov-synapse-rbac-grant.yml');

/** The bootstrap step's text, from its `- name:` line to the next step. */
function stepText(yml, namePrefix) {
  const start = yml.indexOf(`      - name: ${namePrefix}`);
  assert.ok(start >= 0, `step "${namePrefix}" not found`);
  const next = yml.indexOf('\n      - name: ', start + 10);
  return yml.slice(start, next < 0 ? undefined : next);
}
const GRANT_STEP = stepText(BOOTSTRAP, 'Grant Console UAMI Synapse RBAC');

/** Evaluate `${{ expr }}` for env var NAME in the step, for a boundary. Secrets evaluate to "secret:<NAME>". */
function evalEnv(step, name, boundary) {
  const m = new RegExp(`^ {10}${name}: \\$\\{\\{ (.+) \\}\\}$`, 'm').exec(step);
  assert.ok(m, `env ${name} not found in step`);
  const js = m[1].replace(/secrets\.([A-Z0-9_]+)/g, "'secret:$1'").replace(/inputs\.boundary/g, 'B');
  return new Function('B', `return (${js});`)(boundary); // eslint-disable-line no-new-func
}

/** The client-id secret of every azure/login step that runs for a boundary, before the grant step. */
function loginIds(boundary) {
  const before = BOOTSTRAP.slice(0, BOOTSTRAP.indexOf(GRANT_STEP));
  return before.split(/\n(?= {6}- )/).filter((s) => /uses: azure\/login@/.test(s)).filter((s) => {
    const cond = /^ {8}if: (.+)$/m.exec(s)?.[1];
    assert.ok(cond, 'a sign-in without a boundary condition would run for every cloud');
    return new Function('B', `return (${cond.replace(/inputs\.boundary/g, 'B')});`)(boundary); // eslint-disable-line no-new-func
  }).map((s) => /client-id: \$\{\{ secrets\.(\w+) \}\}/.exec(s)?.[1]);
}

const GOV = ['GCC-High', 'IL5'];
const OTHER = ['Commercial', 'GCC'];

for (const b of GOV) {
  test(`bootstrap grant step, ${b}: runs in AzureUSGovernment, after the AZURE_GOV_* sign-in`, () => {
    assert.deepEqual(loginIds(b), ['AZURE_GOV_CLIENT_ID'], 'the grant acts as whoever this job signed in as');
    assert.equal(evalEnv(GRANT_STEP, 'AZ_CLOUD', b), 'AzureUSGovernment');
  });
}
for (const b of OTHER) {
  test(`bootstrap grant step, ${b}: runs in AzureCloud, after its own sign-in`, () => {
    assert.deepEqual(loginIds(b), [b === 'GCC' ? 'AZURE_GCC_CLIENT_ID' : 'AZURE_CLIENT_ID']);
    assert.equal(evalEnv(GRANT_STEP, 'AZ_CLOUD', b), 'AzureCloud');
  });
}

test('bootstrap grant step: takes no deploy credential from the workflow', () => {
  assert.doesNotMatch(GRANT_STEP, /secrets\./, 'the script mints its own short-lived token; a secret here would put the stored credential back in the job');
  assert.match(GRANT_STEP, /bash scripts\/csa-loom\/grant-synapse-rbac-invnet-job\.sh/, 'positive control: the step still runs the grant');
});

test('bootstrap grant step: no inline ${{ secrets }} in the run script, and its failure is not swallowed', () => {
  const run = GRANT_STEP.slice(GRANT_STEP.indexOf('        run: |'));
  assert.doesNotMatch(run, /\$\{\{/, 'a secret expanded into the script text can reach the echoed command');
  assert.doesNotMatch(run, /\|\|\s*echo "::warning::/, 'the old `|| echo ::warning::` made a failed grant a green step');
  assert.match(GRANT_STEP, /id: synapse_rbac_grant/);
});

test('bootstrap gate step reads the grant step outcome and fails the job on it', () => {
  const gate = stepText(BOOTSTRAP, 'Fail the job if a gated bootstrap step failed');
  assert.match(gate, /SYN_OUTCOME: \$\{\{ steps\.synapse_rbac_grant\.outcome \}\}/);
  assert.match(gate, /if \[ "\$SYN_FAILED" = 1 \]; then exit 1; fi/);
});

test('dispatch workflow: dry_run defaults to true and is a boolean', () => {
  const m = /dry_run:\n(?: {8}.+\n)*?\s+type: boolean\n\s+default: true/.exec(DISPATCH);
  assert.ok(m, 'dry_run must be `type: boolean` with `default: true`; a default of false would make the bare dispatch a real grant');
});

test('dispatch workflow: Gov login + cloud, Gov secrets only, no Commercial secret or variable', () => {
  assert.match(DISPATCH, /az cloud set --name AzureUSGovernment/);
  assert.match(DISPATCH, /environment: AzureUSGovernment/);
  assert.match(DISPATCH, /AZ_CLOUD: AzureUSGovernment/);
  const secretNames = [...DISPATCH.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretNames.length >= 3, 'positive control: the login reads secrets');
  for (const s of secretNames) assert.match(s, /^AZURE_GOV_/, `${s} is not a Gov secret`);
  const code = DISPATCH.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /LOOM_CONSOLE_UAMI/, 'the LOOM_CONSOLE_UAMI_* repo variables hold Commercial values');
  assert.doesNotMatch(code, /\bvars\./, 'no repo variable is read: the estate is the source');
});

test('dispatch workflow: discovers from the estate with the shared resolver and fails closed on not-exactly-one', () => {
  assert.match(DISPATCH, /node scripts\/csa-loom\/resolve-dlz-coordinates\.mjs/);
  assert.match(DISPATCH, /expected exactly 1 console identity/);
  assert.match(DISPATCH, /expected exactly 1 Container App Environment/);
  assert.ok(DISPATCH.indexOf('resolve-dlz-coordinates.mjs') < DISPATCH.lastIndexOf('grant-synapse-rbac-invnet-job.sh'));
});

test('dispatch workflow: never opens public access or touches the estate power state', () => {
  const code = DISPATCH.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /publicNetworkAccess|firewall-rule|LOOM_SYNAPSE_PUBLIC_TOGGLE/);
  assert.doesNotMatch(code, /estate-power|containerapp (start|stop)|--set .*minReplicas|sql pool resume|workflow run/i);
  assert.match(code, /grant-synapse-rbac-invnet-job\.sh/, 'positive control: it does run the grant script');
});
