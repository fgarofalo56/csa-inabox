#!/usr/bin/env node
/**
 * #5611 — UAT workspace leak fixes. Each assertion names the input that breaks it.
 * Files read are overridable by env so the PR's sandbox-copy mutations can point
 * at a mutated copy without touching the tracked tree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { chunkIds, bulkDeleteBody, parseIds, CHUNK } from '../../csa-loom/purge-bulk-delete.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const rd = (envVar, rel) =>
  fs.readFileSync(process.env[envVar] || path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const sh = () => rd('PURGE_SH_FILE', 'scripts/csa-loom/purge-test-workspaces.sh');
const wf = () => rd('PURGE_WF_FILE', '.github/workflows/loom-uat-purge.yml');
const uat = () => rd('UAT_LIB_FILE', 'apps/fiab-console/e2e/_lib/uat.ts');
const nocuts = () => rd('NOCUTS_FILE', 'apps/fiab-console/e2e/no-cuts-sweep-v3.uat.ts');

/** Lift the default pattern out of the script rather than transcribing it. */
function defaultPattern() {
  const m = /PATTERN="\$\{PURGE_PATTERN:-(.+?)\}"/.exec(sh());
  assert.ok(m, 'purge script has no PATTERN default line');
  return m[1];
}

/** Run the real selector with the script's own default pattern. */
function select(workspaces, minAge, now) {
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const code = [
    'import json,sys,os',
    'sys.path.insert(0, os.environ["SEL_DIR"])',
    'from datetime import datetime',
    'from purge_select import select',
    'd=json.load(sys.stdin)',
    'now=datetime.fromisoformat(d["now"].replace("Z","+00:00"))',
    'm,y,n=select(d["ws"], d["pattern"], d["age"], now)',
    'print(json.dumps({"m":[w["name"] for w in m],"y":[w["name"] for w in y],"n":[w["name"] for w in n]}))',
  ].join('\n');
  const r = spawnSync(py, ['-I', '-c', code], {
    input: JSON.stringify({ ws: workspaces, pattern: defaultPattern(), age: minAge, now }),
    env: { ...process.env, SEL_DIR: process.env.PURGE_SELECT_DIR || path.join(ROOT, 'scripts', 'csa-loom') },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, `selector failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

const NOW = '2026-12-02T20:00:00Z';
const ws = (name, createdAt) => ({ id: name, name, createdAt });

test('default pattern selects uat-nocuts-* (input: revert default to ^(uat-app-|tut-|supercharge-))', () => {
  const r = select([ws('uat-nocuts-lakehouse-1', '2026-12-01T00:00:00Z'), ws('uat-app-x', '2026-12-01T00:00:00Z'),
    ws('tut-a', '2026-12-01T00:00:00Z'), ws('supercharge-b', '2026-12-01T00:00:00Z')], 6, NOW);
  assert.deepEqual(r.m.sort(), ['supercharge-b', 'tut-a', 'uat-app-x', 'uat-nocuts-lakehouse-1']);
});

test('default pattern never selects a real-looking name (input: pattern widened to unanchored uat)', () => {
  const r = select([ws('prod-uat-reports', '2026-12-01T00:00:00Z'), ws('sales-analytics', '2026-12-01T00:00:00Z'),
    ws('tutorial-team', '2026-12-01T00:00:00Z'), ws('Uat-capital', '2026-12-01T00:00:00Z')], 6, NOW);
  // 'tutorial-team' does not start with 'tut-'; 'prod-uat-' is not anchored at the start.
  assert.deepEqual(r.m, []);
});

test('age bound: a workspace 1h old is kept, 7h old is selected (input: remove the age bound)', () => {
  const r = select([ws('uat-young', '2026-12-02T19:00:00Z'), ws('uat-old', '2026-12-02T13:00:00Z')], 6, NOW);
  assert.deepEqual(r.m, ['uat-old']);
  assert.deepEqual(r.y, ['uat-young']);
});

test('age bound fails closed on a missing createdAt (input: matching name, no createdAt)', () => {
  const r = select([{ id: 'a', name: 'uat-nots' }, ws('uat-bad', 'not-a-date')], 6, NOW);
  assert.deepEqual(r.m, []);
  assert.deepEqual(r.n.sort(), ['uat-bad', 'uat-nots']);
});

test('script is DRY-RUN by default (input: APPLY="true" default)', () => {
  assert.match(sh(), /^APPLY="false"$/m);
  assert.match(sh(), /--apply\) APPLY="true"/);
});

test('script deletes through the cascade helper and applies the age bound (input: drop either wiring)', () => {
  const s = sh();
  assert.match(s, /purge-bulk-delete\.mjs/);
  assert.match(s, /MIN_AGE_HOURS="\$\{PURGE_MIN_AGE_HOURS:-6\}"/);
  assert.match(s, /select\(all_ws, os\.environ\["PATTERN"\], int\(os\.environ\["MIN_AGE_HOURS"\]\)\)/);
  assert.doesNotMatch(s, /delete_item/, 'Cosmos-doc-only deletion must be gone');
});

test('bulk-delete body carries cascade === true (input: cascade omitted or false)', () => {
  assert.deepEqual(bulkDeleteBody(['a']), { ids: ['a'], cascade: true });
});

test('chunking: 60 ids -> 25/25/10, nothing lost, dupes and blanks removed by parseIds', () => {
  const ids = Array.from({ length: 60 }, (_, i) => `w${i}`);
  assert.deepEqual(chunkIds(ids).map((c) => c.length), [CHUNK, CHUNK, 10]);
  assert.deepEqual(parseIds('a\r\n\nb\na\n'), ['a', 'b']);
});

test('deleteWorkspace sends ?cascade=true (input: revert to bare DELETE)', () => {
  const m = /export async function deleteWorkspace[\s\S]*?\n}/.exec(uat());
  assert.ok(m, 'deleteWorkspace not found');
  assert.match(m[0], /request\.delete\(`\$\{BASE\}\/api\/workspaces\/\$\{wsId\}\?cascade=true`\)/);
});

test('no-cuts records each workspace id and cleans up in afterAll (input: remove afterAll or the push)', () => {
  const s = nocuts();
  assert.match(s, /test\.afterAll\(async \(\) => \{\s*await cleanupWorkspaces\(createdWorkspaces\);\s*\}\);/);
  assert.match(s, /const wsId = await createWorkspace\([^\n]*\n\s*createdWorkspaces\.push\(wsId\);/);
});

test('workflow: cron after the suite, age bound passed, no discarded results', () => {
  const w = wf();
  assert.match(w, /cron: '23 15 \* \* \*'/);
  assert.match(w, /MIN_AGE_HOURS: '6'/);
  assert.match(w, /--min-age-hours "\$MIN_AGE_HOURS"/);
  assert.match(w, /purge-test-workspaces\.sh/);
  for (const bad of [/\|\| true/, /continue-on-error/, /2>\/dev\/null/]) {
    assert.doesNotMatch(w, bad, `workflow contains ${bad}`);
  }
  assert.match(w, /Refusing to purge while a suite owns workspaces/);
});

/** Lift the real APPLY decision block out of the workflow and execute it. */
function decideApply(env) {
  const m = /( {10}APPLY=false\n[\s\S]*?\n {10}fi\n)(?= {10}if \[\[ "\$APPLY")/.exec(wf());
  assert.ok(m, 'APPLY decision block not found in the workflow');
  const r = spawnSync('bash', ['-c', `set -eu\n${m[1]}\necho "$APPLY"`], {
    env: { PATH: process.env.PATH, SCHEDULED_APPLY: 'false', ...env }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function runPurge(args) {
  const f = process.env.PURGE_SH_FILE || path.join(ROOT, 'scripts/csa-loom/purge-test-workspaces.sh');
  // Fake endpoint: a pattern rejection must happen BEFORE any Cosmos/az call.
  return spawnSync('bash', [f, '--cosmos-endpoint', 'https://invalid.example', ...args], { encoding: 'utf8' });
}

test('empty / whitespace / unanchored --pattern is refused (input: --pattern \'\' accepted)', () => {
  for (const [p, why] of [['', /empty or whitespace-only/], ['   ', /empty or whitespace-only/],
    ['uat-', /not anchored/], ['(^uat-)', /not anchored/]]) {
    const r = runPurge(['--pattern', p]);
    assert.equal(r.status, 2, `pattern ${JSON.stringify(p)} must exit 2, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, why);
    assert.doesNotMatch(r.stdout, /Pattern\s*:/, 'must refuse before printing the run banner');
  }
});

test('an anchored pattern is not rejected by the pattern guard', () => {
  const r = runPurge(['--pattern', '^uat-', '--min-age-hours', 'x']);
  // Passes the pattern guard and trips the NEXT guard (min-age), proving the guard is not blanket-refusing.
  assert.equal(r.status, 2);
  assert.match(r.stderr, /min-age-hours/);
});

test('the SCHEDULE never applies while SCHEDULED_APPLY is false (input: schedule passes --apply)', () => {
  assert.match(wf(), /^ {2}SCHEDULED_APPLY: 'false'$/m);
  assert.equal(decideApply({ EVENT: 'schedule', DISPATCH_DRY_RUN: '' }), 'false');
  // a schedule event must ignore a dispatch input even if one were present
  assert.equal(decideApply({ EVENT: 'schedule', DISPATCH_DRY_RUN: 'false' }), 'false');
});

test('dispatch deletes only with dry_run=false; default and true stay dry (input: dispatch default flips)', () => {
  assert.equal(decideApply({ EVENT: 'workflow_dispatch', DISPATCH_DRY_RUN: 'false' }), 'true');
  assert.equal(decideApply({ EVENT: 'workflow_dispatch', DISPATCH_DRY_RUN: 'true' }), 'false');
  assert.match(wf(), /dry_run:[\s\S]*?default: 'true'/);
});

test('the switch is one line: SCHEDULED_APPLY=true makes the schedule apply', () => {
  assert.equal(decideApply({ EVENT: 'schedule', DISPATCH_DRY_RUN: '', SCHEDULED_APPLY: 'true' }), 'true');
});

/** Run the summary block of the workflow, lifted from the file, on a log with `n` selected workspaces. */
function summary(n) {
  const block = /\n( *\{\n *echo "### UAT workspace purge[\s\S]*?\n *\} >> "\$GITHUB_STEP_SUMMARY")/.exec(wf());
  assert.ok(block, 'the purge workflow has no summary block');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-summary-'));
  try {
    const rows = Array.from({ length: n }, (_, i) => `  uat-nocuts-${i}  id=${i}  age=9d  ${'x'.repeat(200)}`);
    fs.writeFileSync(path.join(dir, 'purge.log'),
      [`Workspaces total (all partitions): ${n}`, `Selected for purge               : ${n}`, ...rows, 'done', ''].join('\n'));
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${block[1]}`], {
      cwd: dir, encoding: 'utf8',
      env: { ...process.env, APPLY: 'false', LOG: 'purge.log', GITHUB_STEP_SUMMARY: 'summary.md' },
    });
    return { status: r.status, stderr: r.stderr, text: fs.readFileSync(path.join(dir, 'summary.md'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('dry-run summary lists names capped at 50 and states the total (input: `grep | head -n 50`, which fails on a long list)', () => {
  for (const [n, shown] of [[0, 0], [3, 3], [2000, 50]]) {
    const r = summary(n);
    assert.equal(r.status, 0, `${n} workspaces: ${r.stderr}`);
    assert.match(r.text, new RegExp(`Selected for purge +: ${n}\\n`));
    assert.equal(r.text.split('\n').filter((l) => /^ {2}uat-nocuts-/.test(l)).length, shown);
  }
});
