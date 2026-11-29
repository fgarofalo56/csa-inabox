/**
 * whatif-partial-coverage self-test (#5529).
 *
 * loom-drift-check was red on every run since 2026-07-27 because ARM what-if
 * cannot read Microsoft.Kusto children of an auto-stopped ADX cluster. The lane
 * now grants PARTIAL coverage in exactly one case. These tests pin BOTH
 * directions, and each names the input that breaks it:
 *
 *   - Kusto-only errors + cluster measured Stopped  -> exit 0, partial_coverage=true
 *   - Kusto error + ANY other failing resource      -> exit 1 (still FAIL)
 *   - Kusto-only errors but cluster Running/unknown -> exit 1
 *   - Kusto-only errors but states never measured   -> exit 1
 *
 * They drive the real script (spawn), the way whatif-drift-verdict.test.mjs does.
 *
 * Run: node --test scripts/ci/__tests__/whatif-partial-coverage.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assessPartialCoverage } from '../whatif-partial-coverage.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', 'whatif-failure-verdict.mjs');

const CLUSTER = 'adx-csa-loom-fixture';
const kustoLeaf = (child) => ({
  code: 'DeploymentWhatIfResourceError',
  message: `ClusterNotValidForPrincipals on '${CLUSTER}/${child}': [BadRequest] Cluster is in state 'Stopped', cannot retrieve list of principals`,
  target: `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Kusto/clusters/${CLUSTER}/principalAssignments/${child}`,
});
const otherLeaf = {
  code: 'DeploymentWhatIfResourceError',
  message: "The resource 'kv-fixture' could not be read: AuthorizationFailed",
  target: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv-fixture',
};
const wrap = (leaves) => JSON.stringify({
  error: { code: 'MultipleErrorsOccurred', message: 'Multiple error occurred. Please see details.', details: leaves },
});

function run(leaves, clusters) {
  const dir = mkdtempSync(join(tmpdir(), 'whatif-partial-'));
  const debug = join(dir, 'debug.log');
  const err = join(dir, 'err.txt');
  const json = join(dir, 'whatif.json');
  const cl = join(dir, 'clusters.json');
  const out = join(dir, 'gh-output.txt');
  writeFileSync(debug, `DEBUG: Response content: ${wrap(leaves)}\n`);
  writeFileSync(err, 'ERROR: MultipleErrorsOccurred - Please see details.\n');
  writeFileSync(json, '');
  writeFileSync(out, '');
  const args = [SCRIPT, '--label', 'test', '--exit-code', '1', '--err', err, '--json', json, '--debug-log', debug];
  if (clusters !== undefined) {
    writeFileSync(cl, JSON.stringify(clusters));
    args.push('--clusters-json', cl);
  }
  const r = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' },
  });
  return { status: r.status, stderr: r.stderr, outputs: readFileSync(out, 'utf8') };
}

const STOPPED = [{ name: CLUSTER, state: 'Stopped' }];

test('Kusto-only failure on a cluster measured Stopped is PARTIAL coverage (exit 0) and names the excluded resources', () => {
  const r = run([kustoLeaf('console-uami-alldatabasesadmin'), kustoLeaf('activator-viewer')], STOPPED);
  assert.equal(r.status, 0, `expected partial coverage; got exit ${r.status}: ${r.stderr}`);
  assert.match(r.outputs, /partial_coverage=true/);
  assert.match(r.outputs, /console-uami-alldatabasesadmin/, 'excluded list must name the first Kusto child');
  assert.match(r.outputs, /activator-viewer/, 'excluded list must name the second Kusto child');
  assert.match(r.stderr, /::warning::PARTIAL COVERAGE/, 'the loud warning must be emitted');
  assert.doesNotMatch(r.outputs, /status=CouldNotEvaluate/, 'partial must not also claim CouldNotEvaluate');
});

test('Kusto failure PLUS any other failing resource still FAILS (breaks if the all-leaves-are-Kusto check is dropped)', () => {
  const r = run([kustoLeaf('console-uami-alldatabasesadmin'), otherLeaf], STOPPED);
  assert.equal(r.status, 1, `a non-Kusto failure alongside Kusto must fail the lane; got ${r.status}`);
  assert.match(r.outputs, /status=CouldNotEvaluate/);
  assert.doesNotMatch(r.outputs, /partial_coverage=true/);
});

test('Kusto-only failure but the cluster is measured RUNNING still FAILS (breaks if the Stopped measurement is ignored)', () => {
  const r = run([kustoLeaf('console-uami-alldatabasesadmin')], [{ name: CLUSTER, state: 'Running' }]);
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.outputs, /partial_coverage=true/);
});

test('Kusto-only failure with the cluster state UNREADABLE (null) still FAILS', () => {
  const r = run([kustoLeaf('console-uami-alldatabasesadmin')], [{ name: CLUSTER, state: null }]);
  assert.equal(r.status, 1);
});

test('Kusto-only failure with NO cluster measurement at all (probe failed -> null / flag absent) still FAILS', () => {
  assert.equal(run([kustoLeaf('console-uami-alldatabasesadmin')], null).status, 1, 'probe wrote null');
  assert.equal(run([kustoLeaf('console-uami-alldatabasesadmin')], undefined).status, 1, '--clusters-json not passed');
});

test('Kusto error on a DIFFERENT cluster than the one measured Stopped still FAILS', () => {
  const r = run([kustoLeaf('x')], [{ name: 'some-other-cluster', state: 'Stopped' }]);
  assert.equal(r.status, 1, `the failing cluster ${CLUSTER} was never measured Stopped`);
});

test('unit: assessPartialCoverage grants nothing on zero recoverable leaf errors', () => {
  const wrapperOnly = [{ code: 'MultipleErrorsOccurred', message: 'Please see details.', target: '' }];
  const a = assessPartialCoverage(wrapperOnly, STOPPED);
  assert.equal(a.partial, false, 'a wrapper with no leaf proves nothing about Kusto-only');
  assert.equal(assessPartialCoverage([], STOPPED).partial, false);
});

test('unit: assessPartialCoverage extracts the cluster from the message when the target is empty', () => {
  const leaf = { ...kustoLeaf('child'), target: '' };
  const a = assessPartialCoverage([leaf], STOPPED);
  assert.equal(a.partial, true, `message-only attribution must work: ${a.reason}`);
  assert.deepEqual(a.excluded.length, 1);
});

test('a NON-Kusto resource whose message names the Stopped cluster must NOT be partial (breaks if the !KUSTO_SIGNAL guard is removed)', () => {
  // CLUSTER_IN_MESSAGE matches `on 'adx-x/...'` for ANY provider, so only the
  // KUSTO_SIGNAL guard separates this from a Kusto child. Sandbox mutation with
  // the guard replaced by `false`: partial flips to true -> this test goes RED.
  const storage = {
    code: 'DeploymentWhatIfResourceError',
    message: `Conflict on '${CLUSTER}/blob'`,
    target: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/st1',
  };
  const a = assessPartialCoverage([storage], STOPPED);
  assert.equal(a.partial, false, `a Storage failure must not be excluded as Kusto: ${a.reason}`);
});

test('drift verdict: a clean second run after partial coverage publishes CleanPartialCoverage, never plain Clean', () => {
  const dir = mkdtempSync(join(tmpdir(), 'whatif-partial-clean-'));
  const input = join(dir, 'whatif.json');
  const out = join(dir, 'gh-output.txt');
  writeFileSync(input, JSON.stringify({ status: 'Succeeded', changes: [] }));
  const go = (extra) => {
    writeFileSync(out, '');
    const r = spawnSync(process.execPath, [resolve(HERE, '..', 'whatif-drift-verdict.mjs'), input, '--out-dir', dir, '--label', 'test', ...extra], {
      encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: '' },
    });
    return { status: r.status, stdout: r.stdout, outputs: readFileSync(out, 'utf8') };
  };
  const partial = go(['--partial-coverage', 'ADX excluded']);
  assert.equal(partial.status, 0);
  assert.match(partial.outputs, /status<<[^\n]+\nCleanPartialCoverage\n/, 'partial clean must carry its own status');
  assert.match(partial.stdout, /clean \(partial coverage: ADX excluded\)/);
  const plain = go([]);
  assert.match(plain.outputs, /status<<[^\n]+\nClean\n/, 'without the flag the status stays plain Clean');
});
