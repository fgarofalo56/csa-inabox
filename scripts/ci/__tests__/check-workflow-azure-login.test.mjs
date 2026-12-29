/**
 * check-workflow-azure-login.mjs. Every rule has a mutation of one good workflow that
 * turns it red, and the good workflow itself is the green control: a rule that fired on
 * everything would fail there.
 *
 * Run: node --test scripts/ci/__tests__/check-workflow-azure-login.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyExceptions, checkScripts, checkWorkflows, commands, EXCEPTIONS, isPasswordLogin, readTree } from '../check-workflow-azure-login.mjs';

const SHA = 'a'.repeat(40);
const F = '.github/workflows/w.yml';
const GOOD = `name: w
on:
  workflow_dispatch:
    inputs:
      region:
        type: string
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: commercial-deploy
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v7
      - name: Sign in
        uses: azure/login@${SHA} # v2.3.0
        with:
          client-id: \${{ secrets.AZURE_CLIENT_ID }}
          tenant-id: \${{ secrets.AZURE_TENANT_ID }}
          subscription-id: \${{ secrets.AZURE_SUBSCRIPTION_ID }}
      - name: Keep the Azure sign-in fresh
        run: bash scripts/ci/azure-signin-refresh.sh
      - name: Deploy
        env:
          IN_REGION: \${{ inputs.region }}
        run: |
          # no \`az login -p\` here
          echo "\${{ github.sha }}"
          az group show -n "$IN_REGION"
`;
const rules = (files) => checkWorkflows(typeof files === 'string' ? { [F]: files } : files).findings.map((f) => f.rule);
/** Apply one replacement and prove that it changed the text. */
function mutate(from, to, text = GOOD) {
  assert.ok(text.includes(from), `fixture no longer contains ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

test('green: a pinned OIDC sign-in in a protected environment has no finding and is counted', () => {
  const r = checkWorkflows({ [F]: GOOD });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.loginJobs, [{ file: F, job: 'deploy' }]);
});

const LAST = '          az group show -n "$IN_REGION"\n';
const RED = [
  ['client-secret', 'a secret reference', 'secrets.AZURE_TENANT_ID', 'secrets.AZURE_CLIENT_SECRET'],
  ['client-secret', 'a sovereign-cloud secret', 'secrets.AZURE_TENANT_ID', 'secrets.AZURE_GOV_CLIENT_SECRET'],
  ['client-secret', 'bracket access', 'secrets.AZURE_TENANT_ID', "secrets['AZURE_CREDENTIALS']"],
  ['client-secret', 'inside a run block', LAST, `${LAST}          tool --x "\${{ secrets.AZURE_CLIENT_SECRET }}"\n`],
  ['client-secret', 'a name fed to secrets[...]', '          IN_REGION: ${{ inputs.region }}', '          WHICH: AZURE_CLIENT_SECRET'],
  ['client-secret', 'a reusable-workflow declaration', 'on:\n', 'on:\n  workflow_call:\n    secrets:\n      AZURE_GCC_CLIENT_SECRET: { required: false }\n'],
  ['creds', 'creds on azure/login', '          client-id: ${{ secrets.AZURE_CLIENT_ID }}', "          creds: '{}'"],
  ['password', 'az login -p', LAST, `${LAST}          az login --service-principal -u x -p "$P" --tenant t\n          bash scripts/ci/azure-signin-refresh.sh\n`],
  ['password', 'az login --password across a continuation', LAST, `${LAST}          az login --service-principal -u x \\\n            --password="$P" --tenant t\n          bash scripts/ci/azure-signin-refresh.sh\n`],
  ['environment', 'no environment', '    environment: commercial-deploy\n', ''],
  ['environment', 'an empty environment', 'environment: commercial-deploy', "environment: ''"],
  ['id-token', 'job permissions without it', '      id-token: write\n', ''],
  ['id-token', 'read only', 'id-token: write', 'id-token: read'],
  ['id-token', 'job permissions replace the workflow ones', 'permissions:\n  contents: read\njobs:', 'permissions:\n  id-token: write\njobs:', '      id-token: write\n    steps', '    steps'],
  ['pin', 'a tag', `azure/login@${SHA}`, 'azure/login@v2'],
  ['pin', 'a short SHA, other letter case', `azure/login@${SHA}`, 'Azure/login@aaaaaaa'],
  ['untrusted-input', 'inputs', LAST, `${LAST}          echo \${{ inputs.region }}\n`],
  ['untrusted-input', 'an event field', LAST, `${LAST}          echo \${{ github.event.pull_request.title }}\n`],
  ['untrusted-input', 'the head branch', LAST, `${LAST}          echo \${{ github.head_ref || 'x' }}\n`],
  ['untrusted-input', 'the ref name', LAST, `${LAST}          echo \${{ github.ref_name }}\n`],
  ['refresh', 'no refresh', 'bash scripts/ci/azure-signin-refresh.sh', 'true'],
  ['refresh', 'only a comment', 'run: bash scripts/ci/azure-signin-refresh.sh', 'run: |\n          # bash scripts/ci/azure-signin-refresh.sh\n          true'],
  ['unreadable', 'broken indentation', '    environment: commercial-deploy\n', '    environment: commercial-deploy\n        stray: 1\n'],
];
for (const [rule, what, from, to, from2, to2] of RED) {
  test(`red: ${rule} on ${what}`, () => {
    let text = mutate(from, to);
    if (from2) text = mutate(from2, to2, text);
    assert.deepEqual([...new Set(rules(text))], [rule], 'exactly this rule must fire: none means it is blind, another means the fixture tests something else');
  });
}

test('green: id-token granted by the workflow, in block, flow and write-all form', () => {
  const noJobPerms = mutate('    permissions:\n      contents: read\n      id-token: write\n', '');
  assert.deepEqual(rules(noJobPerms), ['id-token'], 'control: with no grant anywhere it is red');
  for (const p of ['permissions:\n  id-token: write\njobs:', 'permissions: { contents: read, id-token: write }\njobs:', 'permissions: write-all\njobs:']) {
    assert.deepEqual(rules(mutate('permissions:\n  contents: read\njobs:', p, noJobPerms)), [], p);
  }
});

test('red: two different SHAs, reported at the odd one out', () => {
  const other = GOOD.replaceAll(SHA, 'b'.repeat(40));
  const r = checkWorkflows({ [F]: GOOD, '.github/workflows/x.yml': GOOD, '.github/workflows/y.yml': other });
  assert.deepEqual(r.findings.map((f) => [f.file, f.rule]), [['.github/workflows/y.yml', 'pin']]);
});

test('raw sign-ins make a login job: az-login-retry.sh and --federated-token, but not --identity', () => {
  const step = (cmd) => `jobs:\n  j:\n    runs-on: x\n    steps:\n      - run: ${cmd}\n`;
  assert.deepEqual(rules(step('bash scripts/ci/az-login-retry.sh')).sort(), ['environment', 'id-token']);
  assert.deepEqual(rules(step('az login --service-principal -u a --tenant t --federated-token "$T"')).sort(), ['environment', 'id-token', 'refresh']);
  assert.deepEqual(rules(step('az login --identity')), [], 'a managed identity needs no GitHub token');
});

test('callers of a workflow that signs in must grant id-token, also through a second level', () => {
  const caller = (uses, perms = '') => `jobs:\n  c:\n${perms}    uses: ./.github/workflows/${uses}\n`;
  const grant = '    permissions:\n      id-token: write\n';
  const files = (a, b) => ({ '.github/workflows/w.yml': GOOD, '.github/workflows/a.yml': a, '.github/workflows/b.yml': b });
  assert.deepEqual(checkWorkflows(files(caller('w.yml'), caller('a.yml'))).findings.map((f) => `${f.file} ${f.rule}`),
    ['.github/workflows/a.yml id-token', '.github/workflows/b.yml id-token'], 'GitHub refuses both runs at startup');
  assert.deepEqual(checkWorkflows(files(caller('w.yml', grant), caller('a.yml', grant))).findings, []);
});

test('composite actions are read too', () => {
  const action = (ref) => `runs:\n  using: composite\n  steps:\n    - uses: azure/login@${ref}\n`;
  assert.deepEqual(rules({ '.github/actions/a/action.yml': action('v2') }), ['pin']);
  assert.deepEqual(rules({ '.github/actions/a/action.yml': action(SHA) }), []);
});

test('findings point at the line', () => {
  const text = mutate(LAST, `${LAST}          echo \${{ inputs.region }}\n`);
  const [f] = checkWorkflows({ [F]: text }).findings;
  assert.equal(text.split('\n')[f.line - 1], '          echo ${{ inputs.region }}');
});

test('password logins in shell scripts: found, but not in a comment or an OIDC sign-in', () => {
  assert.equal(checkScripts({ 'a.sh': 'x=1\naz login --service-principal -u a -p "$P"\n' })[0]?.line, 2);
  assert.deepEqual(checkScripts({ 'a.sh': '# az login -u a -p b\naz login --service-principal -u a --tenant t --federated-token "$T"\naz login --identity\n' }), []);
  assert.equal(isPasswordLogin('az login --service-principal --password-file x'), false);
  assert.deepEqual(commands('a \\\n b\n# c'), ['a   b']);
});

test('exceptions cover an exact count: a fixed or an extra finding turns the row red', () => {
  const row = [{ file: F, rule: 'client-secret', count: 1, reason: 'r' }];
  const hit = { file: F, line: 1, rule: 'client-secret', message: 'm' };
  assert.deepEqual(applyExceptions([hit], row), []);
  assert.deepEqual(applyExceptions([], row).map((f) => f.rule), ['exception'], 'a stale row must be deleted');
  assert.equal(applyExceptions([hit, { ...hit }], row).length, 3, 'a second use of the secret must not hide behind the row');
});

test('the real tree is clean and the reader is not blind', () => {
  const { workflows, scripts } = readTree();
  const r = checkWorkflows(workflows);
  // Literal, not imported from the guard: 167 login jobs on 2026-12-28.
  assert.ok(r.loginJobs.length >= 150, `only ${r.loginJobs.length} login jobs recognised`);
  assert.ok(Object.keys(scripts).length >= 50, `only ${Object.keys(scripts).length} shell scripts read`);
  assert.deepEqual(applyExceptions([...r.findings, ...checkScripts(scripts)]), []);
  assert.equal(EXCEPTIONS.length, 1, 'a new exception is a decision: change this number on purpose');
});

test('mutating real workflow files is caught (in memory; the tree is not touched)', () => {
  const { workflows } = readTree();
  const file = '.github/workflows/gov-exercise.yml';
  const cases = [
    ['environment', (t) => t.replace(/^ {4}environment: .*\r?\n/m, '')],
    ['id-token', (t) => t.replace(/^ {6}id-token: write\r?\n/m, '')],
    ['pin', (t) => t.replace(/azure\/login@[0-9a-f]{40}/, 'azure/login@v2')],
    ['client-secret', (t) => t.replace('secrets.AZURE_GOV_TENANT_ID', 'secrets.AZURE_GOV_CLIENT_SECRET')],
    ['refresh', (t) => t.replaceAll('azure-signin-refresh.sh', 'x.sh')],
  ];
  for (const [rule, change] of cases) {
    const text = change(workflows[file]);
    assert.notEqual(text, workflows[file], `${rule}: the mutation changed nothing`);
    const found = checkWorkflows({ ...workflows, [file]: text }).findings.filter((f) => f.file === file).map((f) => f.rule);
    assert.deepEqual([...new Set(found)], [rule]);
  }
});
