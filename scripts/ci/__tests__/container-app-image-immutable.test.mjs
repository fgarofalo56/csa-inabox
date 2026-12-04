/**
 * Tests for scripts/ci/check-container-app-image-immutable.mjs (refs #5524).
 *
 * Every load-bearing assertion names the value that breaks it
 * (assertion-design.md). The mutation tests work on a SANDBOX COPY of the real
 * workflow (lifted from the tree at run time, never transcribed) and assert the
 * mutation actually changed the source before reading the verdict, so a
 * replace that silently matched nothing cannot pass as a kill.
 *
 * Run: node --test scripts/ci/__tests__/container-app-image-immutable.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  IMMUTABLE_TAG_RE,
  isImmutableTag,
  classifyTag,
  classifyImage,
  findImageSites,
  scan,
} from '../check-container-app-image-immutable.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const GUARD = path.join(ROOT, 'scripts', 'ci', 'check-container-app-image-immutable.mjs');
const ALLOW = JSON.parse(
  readFileSync(path.join(ROOT, 'scripts', 'ci', 'container-app-image-immutability-allowlist.json'), 'utf8'),
).entries;
const FULL_APP = '.github/workflows/full-app-deploy-commercial.yml';
const SHA = 'b36d5599a0c1e2f3a4b5c6d7e8f90123456789ab';

function sandbox(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ca-immutable-'));
  for (const [rel, src] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), src);
  }
  return dir;
}
const real = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('tag policy: v0.1 / latest / h1 / 7 are MUTABLE; a commit SHA is not', () => {
  // Breaks if IMMUTABLE_TAG_RE is loosened to accept a semver-ish alias.
  for (const t of ['v0.1', 'latest', 'h1', '7', 'v1', '', 'bmrrluiyf']) {
    assert.equal(isImmutableTag(t), false, `'${t}' must be mutable`);
  }
  // Breaks if the policy is tightened past the short SHA gov-console-roll uses.
  for (const t of [SHA, SHA.slice(0, 8)]) assert.equal(isImmutableTag(t), true, `'${t}' is a SHA`);
  assert.equal(IMMUTABLE_TAG_RE.test('V0.1'), false);
});

test('classifyTag: the exact pre-#5524 roll shape is MUTABLE, github.sha is IMMUTABLE', () => {
  // The defect: TAG='${{ inputs.tag || 'v0.1' }}' (full-app-deploy-commercial.yml before #5524).
  const pre = "TAG='${{ inputs.tag || 'v0.1' }}'\n";
  assert.equal(classifyTag('$TAG', pre).verdict, 'mutable');
  assert.equal(classifyTag('$TAG', "TAG='${{ github.sha }}'\n").verdict, 'immutable');
  assert.equal(classifyTag('${X:-latest}', '').verdict, 'mutable');
  assert.equal(classifyTag('v0.1', '').verdict, 'mutable');
});

test('a run-time --assert-tag rescues an UNRESOLVED tag but never a MUTABLE one', () => {
  const fromInput = 'T="${{ inputs.tag }}"\nnode x --assert-tag "$T"\n';
  assert.equal(classifyTag('$T', fromInput).verdict, 'immutable');
  // Without the assert the same input is unresolved — the assert is what decides.
  assert.equal(classifyTag('$T', 'T="${{ inputs.tag }}"\n').verdict, 'unresolved');
  // A literal mutable assignment beside the assert stays mutable: the assert would
  // refuse it at run time, but a guard must not read "checked" as "fine".
  assert.equal(classifyTag('$T', `${fromInput}T=v0.1\n`).verdict, 'mutable');
});

test('a digest reference is immutable; a reference with no tag is mutable (implicit :latest)', () => {
  assert.equal(classifyImage(`acr.io/loom-x@sha256:${'a'.repeat(64)}`, '').verdict, 'immutable');
  assert.equal(classifyImage('$ACR/loom-x@$DIGEST', '').verdict, 'immutable');
  assert.equal(classifyImage('acr.azurecr.io/loom-x', '').verdict, 'mutable');
});

test('findImageSites follows continuation lines and skips comments and quoted advice', () => {
  const src = [
    '          # az containerapp update --image acr/x:v0.1',
    '          echo "run: az containerapp update -n a --image acr/x:v0.1"',
    '          node retry.mjs \\',
    '            -- az containerapp update -g "$RG" -n "$app" \\',
    '                 --image "$ACR/$app:v0.1" -o none',
    '          az containerapp job create --image acr/x:latest',
  ].join('\n');
  const sites = findImageSites(src);
  assert.deepEqual(sites.map((s) => s.image), ['$ACR/$app:v0.1']);
  assert.equal(sites[0].line, 4);
});

test('the REAL tree passes and the full-app-deploy roll site is immutable by construction', () => {
  const { sites, problems } = scan(ROOT, { allowlist: ALLOW });
  assert.deepEqual(problems, []);
  const roll = sites.filter((s) => s.file === FULL_APP);
  // Breaks if the scanner stops finding the roll (a blind guard): exactly one site.
  assert.equal(roll.length, 1, JSON.stringify(roll));
  assert.equal(roll[0].image, '$ACR/$app:$ROLL_TAG');
  assert.equal(roll[0].verdict, 'immutable');
});

test('MUTATION (sandbox): reintroducing the v0.1 fallback into the full-app-deploy roll goes RED', () => {
  const src = real(FULL_APP);
  const from = "ROLL_TAG='${{ github.sha }}'";
  const to = "ROLL_TAG='${{ inputs.tag || 'v0.1' }}'";
  assert.ok(src.includes(from), 'the roll no longer assigns ROLL_TAG from github.sha; re-aim this mutation');
  const mutated = src.replace(from, to);
  assert.notEqual(mutated, src, 'mutation changed nothing');
  const green = sandbox({ [FULL_APP]: src });
  const red = sandbox({ [FULL_APP]: mutated });
  try {
    assert.deepEqual(scan(green).problems, [], 'positive control: the unmutated copy must pass');
    const { problems } = scan(red);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /full-app-deploy-commercial\.yml:\d+ sets a Container App image to a MUTABLE reference "\$ACR\/\$app:\$ROLL_TAG" \(falls back to the mutable tag 'v0\.1'\)/);
  } finally {
    rmSync(green, { recursive: true, force: true });
    rmSync(red, { recursive: true, force: true });
  }
});

test('MUTATION (sandbox): a literal :v0.1 in the roll --image goes RED', () => {
  const src = real(FULL_APP);
  const mutated = src.replace('--image "$ACR/$app:$ROLL_TAG"', '--image "$ACR/$app:v0.1"');
  assert.notEqual(mutated, src, 'mutation changed nothing');
  const red = sandbox({ [FULL_APP]: mutated });
  try {
    const { problems } = scan(red);
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /literal mutable tag 'v0\.1'/);
  } finally {
    rmSync(red, { recursive: true, force: true });
  }
});

test('MUTATION (sandbox): deleting the console roll --assert-tag makes its site undeclared', () => {
  const rel = '.github/workflows/loom-roll-and-validate.yml';
  const src = real(rel);
  const assertLine = /^.*--assert-tag "\$TAG".*$/m;
  assert.ok(assertLine.test(src), 'loom-roll-and-validate no longer asserts $TAG');
  const mutated = src.replace(assertLine, '          true');
  const entries = ALLOW.filter((a) => a.file === rel);
  const green = sandbox({ [rel]: src });
  const red = sandbox({ [rel]: mutated });
  try {
    assert.deepEqual(scan(green, { allowlist: entries }).problems, []);
    const { problems } = scan(red, { allowlist: entries });
    assert.equal(problems.length, 1, problems.join('\n'));
    assert.match(problems[0], /steps\.vars\.outputs\.image .*cannot resolve/);
  } finally {
    rmSync(green, { recursive: true, force: true });
    rmSync(red, { recursive: true, force: true });
  }
});

test('a dead allowlist entry fails the guard', () => {
  const dir = sandbox({ '.github/workflows/x.yml': 'steps: []\n' });
  try {
    const { problems } = scan(dir, { allowlist: [{ file: '.github/workflows/x.yml', image: '$GONE', why: 'a reason that is long enough to count' }] });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /matches no non-immutable site/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --assert-tag: exit 1 on v0.1, latest and empty; exit 0 on a SHA', () => {
  for (const t of ['v0.1', 'latest', '']) {
    const r = spawnSync(process.execPath, [GUARD, '--assert-tag', t], { encoding: 'utf8' });
    assert.equal(r.status, 1, `'${t}' must be refused`);
    assert.match(r.stderr, /MUTABLE image tag/);
  }
  const ok = spawnSync(process.execPath, [GUARD, '--assert-tag', SHA], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
});

test('CLI default mode passes on the real tree', () => {
  const r = spawnSync(process.execPath, [GUARD], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /container-app-image-immutable: \d+ sites/);
});
