import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConsolePower, checkMain, leavesDeploySecret, run, LIFECYCLE_SITES, USER_CODE } from '../check-user-code-identity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('platform/fiab/bicep/modules/admin-plane/main.bicep');

test('the repo passes, and the check saw the jobs that hold the deploy secret', () => {
  const r = run(ROOT);
  assert.deepEqual(r.bad, []);
  assert.ok(r.holders >= 4, `only ${r.holders} files with a deploy secret in a job`);
});

for (const [sym, id] of Object.entries(USER_CODE)) {
  test(`giving ${sym} the Console identity is refused`, () => {
    const at = MAIN.indexOf(`module ${sym} `);
    const end = MAIN.indexOf('\n}\n', at);
    const body = MAIN.slice(at, end);
    const broken = body.replace(`identity.outputs.${id}Id`, 'identity.outputs.uamiConsoleId');
    assert.notEqual(broken, body, 'the mutation did not apply');
    assert.match(checkMain(MAIN.slice(0, at) + broken + MAIN.slice(end)).join('\n'), new RegExp(`${sym} runs user code and must run as ${id}`));
  });
}

test('a new module with the Console identity is refused until it is listed', () => {
  const extra = "\nmodule shinyNew 'x.bicep' = {\n  params: {\n    uamiId: identity.outputs.uamiConsoleId\n  }\n}\n";
  assert.match(checkMain(MAIN + extra).join('\n'), /shinyNew receives the Console identity/);
});

test('a renamed user-code module is reported, not skipped', () => {
  assert.match(checkMain(MAIN.replace('module udfRuntime ', 'module udfHost ')).join('\n'), /udfRuntime: module not found/);
});

test('the vault grant going back to the MCP identity is refused', () => {
  const broken = MAIN.replace('secretReaderPrincipalId: identity.outputs.uamiSecretReaderPrincipalId', 'secretReaderPrincipalId: identity.outputs.uamiMcpPrincipalId');
  assert.notEqual(broken, MAIN);
  assert.match(checkMain(broken).join('\n'), /read grant must go to uamiSecretReader/);
});

for (const [f, re] of Object.entries(LIFECYCLE_SITES)) {
  test(`${path.basename(f)}: a lifecycle other than None no longer matches`, () => {
    const s = read(f);
    assert.match(s, re);
    assert.doesNotMatch(s.replaceAll("lifecycle: 'None'", "lifecycle: 'All'"), re);
  });
}

const MUTATIONS = [
  ['platform/fiab/bicep/main.bicep', "adminPlane!.outputs.setupOrchestratorPrincipalId", 'dpConsolePrincipalId', /subscription Contributor is for the setup service only/],
  ['platform/fiab/bicep/modules/admin-plane/console-operator-role.bicep', "'*/listKeys/action'", '', /no longer excludes \*\/listKeys\/action/],
  ['platform/fiab/bicep/modules/admin-plane/workspace-rbac.bicep', "var readerRoleId", "var c = 'b24988ac-6180-42a0-ab88-20f7382dd24c'\nvar readerRoleId", /may not hand out Contributor/],
  ['platform/fiab/bicep/modules/admin-plane/../landing-zone/storage-rbac-admin.bicep', 'condition: ', 'note: ', /must carry a condition/],
  ['apps/fiab-console/lib/azure/synapse-livy-client.ts', 'const credential = sparkCredential;', 'const credential = consoleCredential;', /submitted with sparkCredential/],
  ['apps/fiab-console/lib/azure/synapse-dev-client.ts', "path.startsWith('/livyApi/') ? sparkCredential : credential", 'credential', /Livy calls must use sparkCredential/],
];
for (const [file, from, to, message] of MUTATIONS) {
  test(`undoing the fix in ${path.basename(file)} is refused`, () => {
    assert.deepEqual(checkConsolePower(read), []);
    const broken = (f) => (f === file ? read(f).replaceAll(from, to) : read(f));
    assert.notEqual(broken(file), read(file), 'the mutation did not apply');
    assert.match(checkConsolePower(broken).join('\n'), message);
  });
}

test('a job that keeps the deploy secret is found', () => {
  const s = read('scripts/csa-loom/run-spark-storage-fix-invnet-job.sh');
  assert.equal(leavesDeploySecret(s), false);
  assert.equal(leavesDeploySecret(s.replace('trap cleanup EXIT', '')), true, 'no trap');
  assert.equal(leavesDeploySecret(s.replaceAll('containerapp job delete', 'containerapp job show')), true, 'no delete');
  assert.equal(leavesDeploySecret(s.replace('trap cleanup EXIT', '# trap cleanup EXIT')), true, 'a comment is not a trap');
});
