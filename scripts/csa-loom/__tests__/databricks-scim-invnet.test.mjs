/**
 * databricks-scim-invnet-job.sh + databricks-scim-container.sh (#5748), run for real
 * under bash. The container script runs against a stub `az` and a stub `curl`
 * that plays scripted [status, body] responses; the caller runs against the shared
 * Container Apps stub (fixtures/az-synapse-rbac-stub.sh). Only Azure is stubbed.
 *
 * LOOM_DBX_SCIM_REPO_ROOT points the suite at a SANDBOX COPY of the repo layout so
 * a mutation can be applied without touching the tracked tree (assertion-design.md).
 *
 * The defect (#5748): the runner-side step ignored the SCIM POST status. Run
 * 47976958945 got `SCIM POST status: 403` + "Unauthorized network access" and the
 * step exited 0 having registered nothing. Each test names the input that breaks it.
 *
 * Run: node --test scripts/csa-loom/__tests__/databricks-scim-invnet.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = process.env.LOOM_DBX_SCIM_REPO_ROOT || path.resolve(HERE, '../../..');
const CALLER = path.join(REPO, 'scripts/csa-loom/databricks-scim-invnet-job.sh');
const CONTAINER = path.join(REPO, 'scripts/csa-loom/databricks-scim-container.sh');
const PATCH = path.join(REPO, 'scripts/csa-loom/databricks-scim-patch-existing-sp.sh');
const WORKFLOW = path.join(REPO, '.github/workflows/csa-loom-post-deploy-bootstrap.yml');
const CA_STUB = path.join(HERE, 'fixtures', 'az-synapse-rbac-stub.sh');

const APP = 'aaaaaaaa-0000-4000-8000-00000000000b';
const SECRET = 'S3cr3t-value-not-real';
const ALL4 = ['workspace-access', 'databricks-sql-access', 'allow-cluster-create', 'allow-instance-pool-create'];
const NET403 = 'Unauthorized network access to workspace: 7405606457049619';
const LIST = JSON.stringify({ totalResults: 1, Resources: [{ id: 'sp-42' }] });
const SP = (ents) => JSON.stringify({ id: 'sp-42', applicationId: APP, entitlements: ents.map((value) => ({ value })) });

const posix = (p) => p.replace(/\\/g, '/');

// ---------------------------------------------------------------- container harness
function runContainer(responses, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbxscim-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  responses.forEach(([status, body], i) => {
    fs.writeFileSync(path.join(dir, `r${i + 1}.status`), String(status));
    fs.writeFileSync(path.join(dir, `r${i + 1}.body`), body);
  });
  const D = posix(dir);
  // curl: honours -o (body) and -w (status); the call log records METHOD + URL.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
D="${D}"
n=$(( $(cat "$D/count" 2>/dev/null || echo 0) + 1 )); echo $n > "$D/count"
out=""; method=GET; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2;; -X) method="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac
done
echo "$method $url" >> "$D/calls"
i=$n; [ -f "$D/r$i.status" ] || i=${responses.length}
[ -n "$out" ] && cp "$D/r$i.body" "$out"
cat "$D/r$i.status"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'az'), `#!/usr/bin/env bash
echo "az $*" >> "${D}/azcalls"
case "$1 $2" in
  "cloud set"|"login "*) exit 0 ;;
  "account get-access-token") [ -n "\${STUB_NO_TOKEN:-}" ] && { echo "ERROR: AADSTS7000215" >&2; exit 1; }; echo "tok-not-real"; exit 0 ;;
esac
echo "unexpected az $*" >&2; exit 99
`, { mode: 0o755 });
  const wrapper = 'PATH="$(cygpath -u "$BIN_W" 2>/dev/null || printf %s "$BIN_W"):$PATH"; export PATH; bash "$(cygpath -u "$S_W" 2>/dev/null || printf %s "$S_W")"';
  const r = spawnSync('bash', ['-c', wrapper], {
    encoding: 'utf8',
    env: {
      ...process.env, BIN_W: bin, S_W: CONTAINER,
      SP_CLIENT_ID: 'sp', SP_SECRET: SECRET, SP_TENANT: 't', DBX_HOST: 'adb-1.19.azuredatabricks.net',
      CONSOLE_UAMI_CLIENT: APP, CONSOLE_SQL_UAMI: 'uami-loom-console', AZ_CLOUD: 'AzureCloud',
      PATCH_B64: fs.readFileSync(PATCH).toString('base64'),
      SCIM_BACKOFF_SECONDS: '0', ...extraEnv,
    },
  });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean) : []);
  const res = { status: r.status, out: `${r.stdout}${r.stderr}`, calls: read('calls'), az: read('azcalls') };
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}
const method = (calls, m) => calls.filter((c) => c.startsWith(`${m} `));

test('container: POST 403 network refusal -> exit 1, classified network, no read-back claimed', () => {
  // THE #5748 DEFECT INPUT. The old step printed "SCIM POST status: 403" and exited 0.
  const r = runContainer([[403, NET403]]);
  assert.equal(r.status, 1, 'breaks if a non-2xx/non-409 POST is treated as success (the run-47976958945 behaviour)');
  assert.match(r.out, /LOOM_DBX_SCIM_RESULT failed: SCIM POST failed: HTTP 403; network:/);
  assert.equal(method(r.calls, 'POST').length, 1, 'a network 403 is not transient: retrying it (2+ POSTs) breaks this');
  assert.doesNotMatch(r.out, /LOOM_DBX_SCIM_RESULT ok/);
});

test('container: POST 201 then read-back with all four entitlements -> exit 0', () => {
  const r = runContainer([[201, SP(ALL4)], [200, LIST], [200, SP(ALL4)]]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /LOOM_DBX_SCIM_RESULT ok sp=sp-42 entitlements=workspace-access,databricks-sql-access,allow-cluster-create,allow-instance-pool-create/);
  assert.deepEqual(method(r.calls, 'GET').map((c) => c.split('?')[0].split('/').pop()), ['ServicePrincipals', 'sp-42'],
    'breaks if the read-back (list by applicationId, then GET by id) is removed');
  assert.ok(r.az.includes('az account get-access-token --resource 2ff814a6-3304-4ab8-85cb-cd0e6f879c1d --query accessToken -o tsv'),
    'breaks if the token audience is not the AzureDatabricks app id');
});

test('container: POST 201 but read-back lacks allow-instance-pool-create -> exit 1 naming it', () => {
  const r = runContainer([[201, '{}'], [200, LIST], [200, SP(ALL4.slice(0, 3))]]);
  assert.equal(r.status, 1, 'breaks if the POST status, not the read-back, is the verdict');
  assert.match(r.out, /missing entitlement\(s\): allow-instance-pool-create/);
});

test('container: POST 409 -> the shipped patch script runs (GET + PATCH), then read-back -> exit 0', () => {
  const r = runContainer([
    [409, '{"detail":"Service principal with application ID x already exists.","status":"409"}'],
    [200, LIST], [200, '{}'], // patch script: lookup, PATCH
    [200, LIST], [200, SP(ALL4)], // read-back
  ]);
  assert.equal(r.status, 0, r.out);
  assert.equal(method(r.calls, 'PATCH').length, 1, 'breaks if the 409 branch does not reach the PATCH (e.g. PATCH_B64 not decoded)');
  assert.match(method(r.calls, 'PATCH')[0], /ServicePrincipals\/sp-42$/);
});

test('container: POST 409 then the patch lookup is refused (403 network) -> exit 1', () => {
  // The exact shape of runs 49187421503 / 49729066422, now inside the job.
  const r = runContainer([[409, '{"status":"409"}'], [403, NET403]]);
  assert.equal(r.status, 1, 'breaks if the patch script exit code is ignored');
  assert.match(r.out, /SCIM SP lookup failed after 1 attempt\(s\): HTTP 403; configuration\/network/);
  assert.match(r.out, /LOOM_DBX_SCIM_RESULT failed: the service principal exists but the entitlement PATCH did not complete/);
});

test('container: POST 503 then 201 -> retried once, then confirmed', () => {
  const r = runContainer([[503, 'busy'], [201, '{}'], [200, LIST], [200, SP(ALL4)]]);
  assert.equal(r.status, 0, r.out);
  assert.equal(method(r.calls, 'POST').length, 2, 'breaks if a 5xx POST is not retried (1 POST) or retried unbounded');
});

test('container: POST 503 every time -> fails closed after 3 attempts', () => {
  const r = runContainer([[503, 'busy']]);
  assert.equal(r.status, 1);
  assert.equal(method(r.calls, 'POST').length, 3, 'breaks if the retry is unbounded or absent');
  assert.match(r.out, /HTTP 503; transient: still HTTP 503 after 3 attempt/);
});

test('container: no Databricks token -> exit 1 and no HTTP call', () => {
  const r = runContainer([[201, '{}']], { STUB_NO_TOKEN: '1' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, [], 'breaks if the script curls the workspace with an empty bearer token');
  assert.match(r.out, /could not mint a Databricks token/);
});

test('container: the secret is never printed', () => {
  const r = runContainer([[403, NET403]]);
  assert.ok(!r.out.includes(SECRET), 'breaks if SP_SECRET is echoed');
  assert.ok(r.az.some((c) => c.startsWith('az login --service-principal')), 'positive control: the login did run');
});

// ---------------------------------------------------------------- caller
function runCaller(env) {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbxscim-stub-'));
  const azDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbxscim-bin-'));
  fs.copyFileSync(CA_STUB, path.join(azDir, 'az'));
  fs.chmodSync(path.join(azDir, 'az'), 0o755);
  const wrapper = [
    'PATH="$(cygpath -u "$AZ_DIR" 2>/dev/null || printf %s "$AZ_DIR"):$PATH"; export PATH',
    'STUB_DIR="$(cygpath -u "$STUB_DIR_W" 2>/dev/null || printf %s "$STUB_DIR_W")"; export STUB_DIR',
    'bash "$(cygpath -u "$SCRIPT_W" 2>/dev/null || printf %s "$SCRIPT_W")"',
  ].join('\n');
  const r = spawnSync('bash', ['-c', wrapper], {
    encoding: 'utf8',
    env: {
      ...process.env, AZ_DIR: azDir, STUB_DIR_W: stubDir, SCRIPT_W: CALLER,
      ADMIN_RG: 'rg-admin', ADMIN_SUB: 'adm', CAE: 'cae', DBX_HOST: 'adb-1.19.azuredatabricks.net',
      CONSOLE_UAMI_CLIENT: APP, DEPLOY_SP_CLIENT_ID: 'sp', DEPLOY_SP_SECRET: SECRET, DEPLOY_SP_TENANT: 't',
      AZ_CLOUD: 'AzureCloud', POLLS: '3', POLL_SECONDS: '0', ...env,
    },
  });
  const calls = fs.existsSync(path.join(stubDir, 'calls.log')) ? fs.readFileSync(path.join(stubDir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, secretLeft: fs.existsSync(path.join(stubDir, 'secret')) };
}
const writes = (calls) => calls.filter((c) => /job (create|update|delete|start|secret)/.test(c));

test('caller: Succeeded -> exit 0, job + secret deleted, secret never printed', () => {
  const r = runCaller({ STUB_STATUS: 'Succeeded' });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Databricks SCIM CONFIRMED/);
  assert.ok(r.calls.some((c) => c.includes('job secret set')), 'positive control: the secret WAS set');
  assert.equal(r.secretLeft, false, 'breaks if the delete-on-exit trap is removed');
  assert.ok(!r.out.includes(SECRET));
});

test('caller (#5872): one transient connection reset on secret set -> retried, exit 0', () => {
  const r = runCaller({ STUB_STATUS: 'Succeeded', STUB_SECRET_FAIL_N: '1', SECRET_RETRY_SECONDS: '0' });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.calls.filter((c) => c.includes('job secret set')).length, 2, 'no retry would make 1 call and exit 1');
});

test('caller (#5872): reset on every attempt -> fails closed after 3 with the real error', () => {
  const r = runCaller({ STUB_SECRET_FAIL_N: '99', SECRET_RETRY_SECONDS: '0' });
  assert.notEqual(r.status, 0);
  assert.equal(r.calls.filter((c) => c.includes('job secret set')).length, 3);
  assert.match(r.out, /after 3 attempt\(s\): .*ConnectionResetError\(104/);
  assert.equal(r.secretLeft, false);
});

test('caller: Failed execution -> exit 1 and the secret is still removed', () => {
  const r = runCaller({ STUB_STATUS: 'Failed' });
  assert.equal(r.status, 1, 'breaks if a Failed execution is reported as success');
  assert.match(r.out, /Databricks SCIM job ended Failed/);
  assert.equal(r.secretLeft, false);
});

test('caller: execution never terminal -> exit 1 after POLLS', () => {
  const r = runCaller({ STUB_STATUS: 'Running', POLLS: '2' });
  assert.equal(r.status, 1, 'breaks if the poll loop falls through to success');
  assert.match(r.out, /did not finish within 2 polls/);
});

test('caller: environment unresolvable -> exit 1, nothing created', () => {
  const r = runCaller({ STUB_ENV_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.deepEqual(writes(r.calls), []);
});

test('caller: job cannot be deleted -> exit 1 even though the SCIM job Succeeded', () => {
  const r = runCaller({ STUB_DELETE_FAIL: '1' });
  assert.equal(r.status, 1, 'breaks if a leftover deploy secret is a green run');
  assert.match(r.out, /still holds the deploy service principal secret/);
});

test('caller: dry run writes nothing; unknown cloud refused', () => {
  const d = runCaller({ DRY_RUN: '1' });
  assert.equal(d.status, 0, d.out);
  assert.deepEqual(writes(d.calls), []);
  // Exact host compare (not a regex over the output). BREAKS ON: the dry run
  // naming a different workspace, or not naming one at all.
  const wsLine = d.out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('workspace:'));
  assert.equal(wsLine?.slice('workspace:'.length).trim(), 'adb-1.19.azuredatabricks.net', d.out);
  const bad = runCaller({ AZ_CLOUD: 'AzureChinaCloud' });
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.calls, []);
});

// ---------------------------------------------------------------- workflow wiring
test('workflow: the SCIM step runs the in-VNet job and never curls the workspace from the runner', () => {
  const wf = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
  const start = wf.indexOf('- name: Bootstrap Databricks SCIM');
  assert.ok(start > 0, 'step not found');
  const end = wf.indexOf('\n      - name: ', start + 10);
  const step = wf.slice(start, end);
  // Breaking input: the pre-#5748 step body (runner-side `curl ... scim/v2`, no job).
  assert.match(step, /bash scripts\/csa-loom\/databricks-scim-invnet-job\.sh/);
  assert.doesNotMatch(step, /scim\/v2|curl /, 'a runner-side SCIM call is the refused path');
  assert.doesNotMatch(step, /continue-on-error|\|\| true/, 'the step must stay fail-closed');
  assert.match(step, /AZ_CLOUD: .*'AzureUSGovernment'.*'AzureCloud'/, 'boundary must select the cloud');
});
