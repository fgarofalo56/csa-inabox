/**
 * Self-test for scripts/measure/health/lhds-engines-pinned.sh and its wiring in .github/workflows/lhds-fhir-crud-probe.yml (#5563).
 *
 * Method: EXECUTE the script under bash with a stub `az` (resource show -> a canned loom-health-cp document; aks command invoke -> the
 * nth canned answer) and a no-op `sleep`. Nothing here reaches Azure, so nothing proves what a live stamp reports: the gate stays
 * "merged, not deployed" until a dispatch of lhds-fhir-crud-probe.yml has run it on dev01.
 *
 * Each test names the value that breaks it (assertion-design.md). LHDS_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/lhds-engines-pinned.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = process.env.LHDS_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = resolve(root, 'scripts/measure/health/lhds-engines-pinned.sh');
const WORKFLOW = readFileSync(resolve(root, '.github/workflows/lhds-fhir-crud-probe.yml'), 'utf8').replace(/\r\n/g, '\n');

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const REPO = 'acr.example.io/loom-fhir';
const PIN = `${REPO}@sha256:${HEX_A}`;
const imageId = (hex) => `${REPO}@sha256:${hex}`;

const cpDoc = (pin) => JSON.stringify({ properties: { template: { containers: [{ name: 'cp', env: [{ name: 'OTHER', value: 'x' }, ...(pin === null ? [] : [{ name: 'LOOM_HEALTH_CP_FHIR_IMAGE', value: pin }])] }] } } });
// The line shape the script's jsonpath prints: <pod> <app label> <tenant label> <hapi imageID>
const podLine = (tenant, id, app = `fhir-${tenant}`) => `${app}-pod-${tenant} ${app} ${tenant} ${id ?? ''}`.trimEnd();
const answer = (lines, { exitCode = 0 } = {}) => JSON.stringify({ exitCode, provisioningState: 'Succeeded', logs: lines.join('\n') + (lines.length ? '\n' : '') });

function run({ pin = PIN, pinError = false, answers = [], env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-engines-pinned-'));
  const d = dir.replace(/\\/g, '/');
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'cp.json'), cpDoc(pin));
  if (pinError) writeFileSync(join(dir, 'pin.err'), '1');
  answers.forEach((a, i) => writeFileSync(join(dir, `inv.${i + 1}.json`), a));
  const azBody = `echo "$*" >> "${d}/az-calls.log"
case "$1 $2" in
  "resource show")
    if [ -f "${d}/pin.err" ]; then echo "AuthorizationFailed for the stub" >&2; exit 1; fi
    cat "${d}/cp.json" ;;
  "aks command")
    n=$(cat "${d}/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${d}/n"
    f="${d}/inv.$n.json"
    if [ ! -f "$f" ]; then f="${d}/inv.$(ls "${d}" | grep -c '^inv\\.').json"; fi
    cat "$f" ;;
  *) echo "unexpected az call: $*" >&2; exit 9 ;;
esac`;
  writeFileSync(join(dir, 'bin', 'az'), `#!/bin/bash\n${azBody}\n`);
  writeFileSync(join(dir, 'bin', 'sleep'), '#!/bin/bash\nexit 0\n');
  chmodSync(join(dir, 'bin', 'az'), 0o755);
  chmodSync(join(dir, 'bin', 'sleep'), 0o755);
  const r = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1', STAMP_ID: 'dev01', STAMP_RG: 'rg-stub', STAMP_SUB: 'sub-stub', ENGINES_ATTEMPTS: '3', ENGINES_INTERVAL_S: '0', PATH: `${d}/bin:${process.env.PATH}`, ...env },
  });
  let calls = '';
  try { calls = readFileSync(join(dir, 'az-calls.log'), 'utf8'); } catch { calls = ''; }
  rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`, calls, invokes: calls.split('\n').filter((l) => l.startsWith('aks command invoke')).length };
}

const ALL_ON_PIN = answer([podLine('fc-a-1', imageId(HEX_A)), podLine('fc-b-1', imageId(HEX_A)), podLine('demo-tenant', imageId(HEX_A))]);

test('all engine pods (probe tenants AND an existing demo tenant) on the pin digest -> exit 0 (breaks if a matching pod is read as a mismatch, e.g. a whole-imageID compare against the tag-qualified pin)', () => {
  // The imageID repo differs in spelling from the pin's would-be tag form on purpose: only the digest is compared.
  const r = run({ answers: [answer([podLine('fc-a-1', `docker.io/other/name@sha256:${HEX_A}`), podLine('demo-tenant', `sha256:${HEX_A}`)])] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /engines pinned: 2 engine pod\(s\)/);
  // Breaks if the selector drops the engine namespace or the label existence selector: it must list ALL engines, not named tenants.
  assert.match(r.calls, /kubectl get pods -n 'loom-health' -l 'app,loom\.health\/tenant'/);
  assert.match(r.calls, /\.name==\\?"hapi\\?"/);
  assert.match(r.calls, /aks command invoke -g rg-stub -n aks-lhds-dev01 --subscription sub-stub/);
});

test('ONE pod (the demo tenant) on another digest while both probe tenants pass -> exit 1 naming pod, tenant, its digest and the pin (breaks if only the probe tenants are compared, or the mismatch check is skipped)', () => {
  const r = run({ answers: [answer([podLine('fc-a-1', imageId(HEX_A)), podLine('fc-b-1', imageId(HEX_A)), podLine('demo-tenant', imageId(HEX_B))])] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /pod fhir-demo-tenant-pod-demo-tenant \(tenant demo-tenant\) runs sha256:b{64}, pinned sha256:a{64}/);
  assert.equal(r.invokes, 3, 'a persistent mismatch is re-read to the attempt bound, then fails');
  // Positive: the passing pods are not blamed.
  assert.doesNotMatch(r.out, /pod fhir-fc-a-1-pod-fc-a-1 .* runs/);
});

test('a PG-admin Job pod (tenant label, no `app` label) on another digest is NOT an engine and does not fail the gate (breaks if non-engine pods are judged)', () => {
  const jobPod = 'pgadmin-job-xyz  demo-tenant ' + imageId(HEX_B);
  const r = run({ answers: [answer([podLine('fc-a-1', imageId(HEX_A)), jobPod])] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /engines pinned: 1 engine pod\(s\)/);
});

test('pin is a TAG, not a digest -> exit 1 before any engine is read (breaks if a tag pin is accepted)', () => {
  const r = run({ pin: `${REPO}:v1.2.3`, answers: [ALL_ON_PIN] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /is not an image@sha256:<64 hex> digest reference/);
  assert.equal(r.invokes, 0, 'no engine may be read against a pin that cannot be compared');
});

test('pin env var missing from the container app -> exit 1 (breaks if an absent pin is a warning/pass as in the probe step)', () => {
  const r = run({ pin: null, answers: [ALL_ON_PIN] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /has no LOOM_HEALTH_CP_FHIR_IMAGE/);
  assert.equal(r.invokes, 0);
});

test('pin unreadable (az error) -> exit 1, and the message states what is not known without claiming a cause (breaks if an unreadable pin passes, or the message says the pin "does not exist")', () => {
  const r = run({ pinError: true, answers: [ALL_ON_PIN] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /engines NOT established: could not read loom-health-cp/);
  assert.match(r.out, /pin is unknown/);
  assert.match(r.out, /az exit 1: AuthorizationFailed for the stub/, 'quotes what az reported');
  assert.doesNotMatch(r.out, /does not exist|not found|no such/i, 'R7: no cause that was not established');
  assert.equal(r.invokes, 0);
});

test('kubectl Forbidden -> exit 1 "not established", never a pass (breaks if a failed kubectl is read as zero mismatches)', () => {
  const r = run({ answers: [JSON.stringify({ exitCode: 1, provisioningState: 'Failed', logs: 'Error from server (Forbidden): pods is forbidden: User cannot list' })] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /kubectl was Forbidden \(pod exit 1\): the engines are not established/);
});

test('az aks command invoke itself failing -> exit 1 saying it does not know', () => {
  const r = run({ answers: [], env: { ENGINES_ATTEMPTS: '1' } });
  // No canned answer file at all: the stub's `cat` fails with a non-zero exit, i.e. az exited non-zero.
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /az aks command invoke exited [1-9]/);
});

test('zero engine pods -> exit 1 (breaks if an empty list counts as "every pod matches")', () => {
  const r = run({ answers: [answer([])] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /no FHIR engine pod .* nothing to certify/);
});

test('a pod with no imageID (container not started) -> exit 1 not established (breaks if a missing digest is skipped)', () => {
  const r = run({ answers: [answer([podLine('fc-a-1', imageId(HEX_A)), podLine('fc-b-1', '')])] });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /pod fhir-fc-b-1-pod-fc-b-1 \(tenant fc-b-1\) reported no sha256 imageID/);
});

test('a mismatch that converges on the 2nd read -> exit 0 after exactly 2 reads (breaks if the first read decides, or the retry never re-reads)', () => {
  const stale = answer([podLine('fc-a-1', imageId(HEX_A)), podLine('demo-tenant', imageId(HEX_B))]);
  const r = run({ answers: [stale, ALL_ON_PIN] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.invokes, 2);
  assert.match(r.out, /read 1\/3: mismatch/);
  assert.match(r.out, /read 2\/3: pass/);
});

test('the retry is bounded by ENGINES_ATTEMPTS: a mismatch that never converges stops at N reads (breaks if the loop is unbounded or ignores the env)', () => {
  const stale = answer([podLine('demo-tenant', imageId(HEX_B))]);
  const r = run({ answers: [stale], env: { ENGINES_ATTEMPTS: '5' } });
  assert.equal(r.status, 1, r.out);
  assert.equal(r.invokes, 5);
});

// ── workflow wiring ──────────────────────────────────────────────────────────

// A top-level job block: from `  <name>:` at 2-space indent to the next 2-space-indented key (or EOF).
function jobBlock(name) {
  const m = WORKFLOW.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [A-Za-z0-9_-]+:\\n|(?![\\s\\S]))`, 'm'));
  assert.ok(m, `job ${name} not found in lhds-fhir-crud-probe.yml`);
  return m[1];
}
const needsOf = (block) => {
  const m = block.match(/^    needs:\s*(\[[^\]]*\]|\S+)\s*$/m);
  assert.ok(m, 'job has no needs');
  return m[1].replace(/[[\]\s]/g, '').split(',').filter(Boolean);
};

test('workflow: publish needs engines-pinned AND create, and the gate needs create and calls the script (breaks if publish can run without the gate)', () => {
  assert.deepEqual(needsOf(jobBlock('publish')).sort(), ['create', 'engines-pinned']);
  assert.deepEqual(needsOf(jobBlock('engines-pinned')), ['create']);
  assert.match(jobBlock('engines-pinned'), /run: bash scripts\/measure\/health\/lhds-engines-pinned\.sh/);
  // The gate's job must not be marked non-blocking.
  assert.doesNotMatch(jobBlock('engines-pinned'), /continue-on-error/);
});

test('workflow: probe still follows publish, and cleanup still ALWAYS runs after the gate fails so owned tenants are destroyed (breaks if cleanup loses always() or stops waiting on the gate)', () => {
  assert.ok(needsOf(jobBlock('probe')).includes('publish'));
  const cleanup = jobBlock('cleanup');
  const needs = needsOf(cleanup);
  assert.ok(needs.includes('engines-pinned'), 'cleanup must wait for the gate');
  assert.ok(needs.includes('create') && needs.includes('publish') && needs.includes('probe'));
  const cond = cleanup.match(/^    if:\s*(.+)$/m);
  assert.ok(cond, 'cleanup has an if');
  // always() makes it run when engines-pinned (and therefore publish and probe) failed or were skipped; the only skip is "create never ran".
  assert.match(cond[1], /^always\(\)/);
  assert.doesNotMatch(cond[1], /engines-pinned|publish|probe/, 'no condition may make cleanup depend on the gate passing');
  assert.match(cond[1], /needs\.create\.result != 'skipped'/);
});
