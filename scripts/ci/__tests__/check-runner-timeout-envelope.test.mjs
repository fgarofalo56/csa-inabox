/**
 * Tests for scripts/ci/check-runner-timeout-envelope.mjs.
 *
 * Every fixture's arithmetic is asserted inline so the value that breaks each
 * test is visible at the site (assertion-design.md). The envelope in the
 * fixtures is 22200 s = 370 min:
 *   - 350 min * 60 = 21000 < 22200  -> inside
 *   - 360 min * 60 = 21600 < 22200  -> inside (GitHub's default for no timeout)
 *   - 371 min * 60 = 22260 >= 22200 -> OUTSIDE (the value that turns red)
 *
 * Run: node --test scripts/ci/__tests__/check-runner-timeout-envelope.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BICEP_REL,
  evaluate,
  liftReplicaTimeout,
  maxTimeoutMinutes,
  runsOnFleet,
} from '../check-runner-timeout-envelope.mjs';
import { parseWorkflow } from '../_workflow-yaml.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHECKER = join(HERE, '..', 'check-runner-timeout-envelope.mjs');
const REPO = join(HERE, '..', '..', '..');
const ENVELOPE = 22200;

const wf = (file, text) => ({ file, text });
const job = (text) => Object.values(parseWorkflow(text).jobs)[0];

const wfText = (runsOn, timeoutLine) =>
  `name: t\non: push\njobs:\n  j:\n${runsOn}\n${timeoutLine}    steps:\n      - run: echo hi\n`;

test('runs-on: scalar, flow-array and block-array forms all match; a near-miss label does not', () => {
  assert.equal(runsOnFleet(job(wfText('    runs-on: loom-aca', ''))), true, 'scalar form');
  assert.equal(runsOnFleet(job(wfText('    runs-on: [self-hosted, loom-aca]', ''))), true, 'flow array');
  assert.equal(
    runsOnFleet(job(wfText('    runs-on:\n      - self-hosted\n      - loom-aca', ''))),
    true,
    'block array (a guard that reads only the scalar form misses this)',
  );
  assert.equal(runsOnFleet(job(wfText('    runs-on: ubuntu-latest', ''))), false);
  assert.equal(runsOnFleet(job(wfText('    runs-on: loom-aca-other', ''))), false, 'loom-aca-other is a different label');
});

test('timeout-minutes: the LARGEST integer in an expression counts (350, not 60 and not the first)', () => {
  // `60 || 350` ordering: a guard reading only the FIRST integer would see 60.
  const a = maxTimeoutMinutes(job(wfText('    runs-on: loom-aca', "    timeout-minutes: ${{ cond && 350 || 60 }}\n")));
  assert.equal(a.minutes, 350);
  const b = maxTimeoutMinutes(job(wfText('    runs-on: loom-aca', "    timeout-minutes: ${{ cond && 60 || 350 }}\n")));
  assert.equal(b.minutes, 350, 'order must not matter; first-integer-only would give 60');
  assert.equal(maxTimeoutMinutes(job(wfText('    runs-on: loom-aca', '    timeout-minutes: 45\n'))).minutes, 45);
});

test('a missing timeout-minutes is GitHub\'s 360 and is flagged as defaulted', () => {
  const t = maxTimeoutMinutes(job(wfText('    runs-on: loom-aca', '')));
  assert.equal(t.minutes, 360);
  assert.equal(t.defaulted, true);
  assert.equal(maxTimeoutMinutes(job(wfText('    runs-on: loom-aca', '    timeout-minutes: 30\n'))).defaulted, false);
});

test('evaluate: 350 min is inside 22200 s but outside 9600 s; 371 min is outside 22200 s', () => {
  const w = [wf('a.yml', wfText('    runs-on: [self-hosted, loom-aca]', "    timeout-minutes: ${{ x && 350 || 60 }}\n"))];
  assert.equal(350 * 60 < ENVELOPE, true, 'fixture arithmetic');
  assert.equal(evaluate(w, ENVELOPE).violations.length, 0);
  const red = evaluate(w, 9600);
  assert.equal(red.violations.length, 1, '21000 s >= 9600 s must violate');
  assert.equal(red.violations[0].minutes, 350);

  const over = [wf('b.yml', wfText('    runs-on: loom-aca', '    timeout-minutes: 371\n'))];
  assert.equal(371 * 60 >= ENVELOPE, true, 'fixture arithmetic');
  assert.equal(evaluate(over, ENVELOPE).violations.length, 1, '371 min is one minute over the 370 min envelope');
});

test('evaluate: equal is a violation (strict <): 370 min == 22200 s', () => {
  const w = [wf('c.yml', wfText('    runs-on: loom-aca', '    timeout-minutes: 370\n'))];
  assert.equal(370 * 60, ENVELOPE, 'fixture arithmetic: operands are equal on purpose');
  assert.equal(evaluate(w, ENVELOPE).violations.length, 1);
});

test('evaluate: a missing timeout is judged at 360 and reported, and fails a 21000 s envelope', () => {
  const w = [wf('d.yml', wfText('    runs-on: loom-aca', ''))];
  assert.equal(evaluate(w, ENVELOPE).violations.length, 0, '21600 < 22200');
  assert.equal(evaluate(w, ENVELOPE).defaulted.length, 1);
  assert.equal(evaluate(w, 21000).violations.length, 1, '21600 >= 21000');
});

test('evaluate: jobs not on the fleet are ignored however long they run', () => {
  const w = [wf('e.yml', wfText('    runs-on: ubuntu-latest', '    timeout-minutes: 999\n'))];
  const r = evaluate(w, ENVELOPE);
  assert.equal(r.fleetJobs.length, 0);
  assert.equal(r.violations.length, 0);
});

test('liftReplicaTimeout reads the param line and refuses zero or two matches', () => {
  assert.equal(liftReplicaTimeout('param cpu string = \'4.0\'\nparam replicaTimeout int = 12345\n'), 12345);
  assert.throws(() => liftReplicaTimeout('param other int = 1\n'), /found 0/);
  assert.throws(() => liftReplicaTimeout('param replicaTimeout int = 1\nparam replicaTimeout int = 2\n'), /found 2/);
});

// ---- positive control + sandbox mutations against the REAL tree -------------

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'rte-'));
  cpSync(join(REPO, '.github', 'workflows'), join(root, '.github', 'workflows'), { recursive: true });
  const bicepDir = join(root, dirname(BICEP_REL));
  mkdirSync(bicepDir, { recursive: true });
  writeFileSync(join(root, BICEP_REL), readFileSync(join(REPO, BICEP_REL)));
  return root;
}
const run = (args) => spawnSync(process.execPath, [CHECKER, ...args], { encoding: 'utf8' });

test('POSITIVE CONTROL: the real repo passes, and the 350-min probe job is actually seen', () => {
  const r = run([]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\d+ loom-aca job\(s\)/);
  const n = Number(/(\d+) loom-aca job/.exec(r.stdout)[1]);
  assert.ok(n >= 20, `expected the real fleet population (>=20 jobs), saw ${n}; a blind scan would report 0`);
  // The probe job must be among them: shrinking the envelope to 21000 s must fail on it.
  const sb = sandbox();
  try {
    const p = join(sb, BICEP_REL);
    writeFileSync(p, readFileSync(p, 'utf8').replace(/= 22200\b/, '= 21000'));
    const red = run(['--root', sb]);
    assert.equal(red.status, 1);
    assert.match(red.stderr, /lhds-dicom-probe\.yml/);
    assert.match(red.stderr, /350 min/);
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

test('MUTATION 1 (sandbox): replicaTimeout 9600 with the 350 job present -> RED', () => {
  const sb = sandbox();
  try {
    const p = join(sb, BICEP_REL);
    const before = readFileSync(p, 'utf8');
    const after = before.replace(/^param replicaTimeout int = \d+/m, 'param replicaTimeout int = 9600');
    assert.notEqual(after, before, 'mutation must change the file');
    writeFileSync(p, after);
    const r = run(['--root', sb]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /job `probe` in lhds-dicom-probe\.yml can run 350 min/);
    assert.match(r.stderr, /replicaTimeout in .* is 9600s/);
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});

test('MUTATION 2 (sandbox): a 371-min array-form job on the fleet -> RED (array runs-on is matched)', () => {
  const sb = sandbox();
  try {
    writeFileSync(
      join(sb, '.github', 'workflows', 'zz-mutant.yml'),
      wfText('    runs-on:\n      - self-hosted\n      - loom-aca', "    timeout-minutes: ${{ x && 60 || 371 }}\n"),
    );
    const r = run(['--root', sb]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /zz-mutant\.yml/);
    assert.match(r.stderr, /can run 371 min/, 'largest integer, and not the first (60)');
  } finally {
    rmSync(sb, { recursive: true, force: true });
  }
});
