/**
 * #5905 - main.json size guard. Each assertion names the value that breaks it.
 *
 * - the real file must be under the threshold: breaks at any size > 3,800,000 B
 *   (the pre-split file was 4,187,189 B).
 * - CONTROL: a sandbox copy padded past the threshold must go RED. Without it a
 *   `verdict` that always returns ok would pass the first test (assertion-design.md).
 * - the guard never accepts the ARM cap itself as the threshold: the threshold
 *   must stay strictly below 4 MiB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, appendFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ARM_TEMPLATE_CAP_BYTES,
  MAIN_JSON,
  MAIN_JSON_THRESHOLD_BYTES,
  measure,
  verdict,
} from '../check-main-json-size.mjs';

test('the committed main.json is under the threshold', () => {
  const bytes = measure();
  const v = verdict(bytes);
  assert.equal(v.ok, true, v.message);
  assert.ok(bytes > 1_000_000, `main.json measured ${bytes} B, implausibly small: the guard would pass an empty template`);
});

test('the ARM cap is 4 MiB and the threshold sits strictly below it', () => {
  assert.equal(ARM_TEMPLATE_CAP_BYTES, 4_194_304);
  assert.ok(MAIN_JSON_THRESHOLD_BYTES < ARM_TEMPLATE_CAP_BYTES - 100_000, 'threshold must leave real headroom under the cap');
});

test('CONTROL: threshold + 1 byte is RED, the threshold itself is green, 0 bytes is RED', () => {
  assert.equal(verdict(MAIN_JSON_THRESHOLD_BYTES).ok, true);
  assert.equal(verdict(MAIN_JSON_THRESHOLD_BYTES + 1).ok, false);
  assert.equal(verdict(4_187_189).ok, false, 'the pre-split size (4,187,189 B) must fail');
  assert.equal(verdict(0).ok, false);
});

test('MUTATION (sandbox copy): an oversize main.json makes the CLI exit 1; the tracked file is untouched', () => {
  const before = statSync(MAIN_JSON).size;
  const dir = mkdtempSync(join(tmpdir(), 'mainjson-size-'));
  try {
    const copy = join(dir, 'main.json');
    copyFileSync(MAIN_JSON, copy);
    appendFileSync(copy, ' '.repeat(MAIN_JSON_THRESHOLD_BYTES)); // size is now > threshold by construction
    assert.ok(statSync(copy).size > MAIN_JSON_THRESHOLD_BYTES, 'fixture arithmetic: copy must exceed the threshold');
    const red = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'check-main-json-size.mjs'), copy], { encoding: 'utf8' });
    assert.equal(red.status, 1, `oversize copy must exit 1, got ${red.status}: ${red.stdout}`);
    assert.match(red.stdout, /FAIL/);
    const green = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'check-main-json-size.mjs')], { encoding: 'utf8' });
    assert.equal(green.status, 0, green.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(statSync(MAIN_JSON).size, before, 'the tracked main.json must not change');
});
