/**
 * check-abfss-builder — positive and negative fixtures.
 *
 * The suffixes and the site list are LIFTED from the script (FORBIDDEN_SUFFIXES,
 * SITES), not transcribed. Each test names the input that turns it red.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_SUFFIXES, SITES, countLiterals, scan } from '../check-abfss-builder.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'check-abfss-builder.mjs');

/** Build a throwaway console tree where every site is compliant. */
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abfss-ratchet-'));
  for (const s of SITES) {
    const abs = path.join(root, s.file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const body = s.requires && /buildLakehouseAbfssUri/.test(String(s.requires))
      ? 'const u = buildLakehouseAbfssUri(c, a, p);\n'
      : s.requires ? 'const u = `abfss://${c}@${a}.${dfsSuffix()}/${p}`;\n' : 'export const x = 1;\n';
    fs.writeFileSync(abs, body);
  }
  return root;
}

test('positive: a compliant tree has zero violations', () => {
  const root = makeRoot();
  assert.deepEqual(scan(root, {}).violations, []);
});

for (const suffix of FORBIDDEN_SUFFIXES) {
  test(`negative: a literal ${suffix} in a site is a violation (Commercial and Gov forms both)`, () => {
    const root = makeRoot();
    const site = SITES[0].file;
    fs.appendFileSync(path.join(root, site), `const h = 'abfss://c@acct.${suffix}/p';\n`);
    const v = scan(root, {}).violations;
    assert.equal(v.length, 1, v.join('\n'));
    assert.ok(v[0].startsWith(site), v[0]);
  });
}

test('negative: a site that no longer calls the builder is a violation', () => {
  const root = makeRoot();
  const site = SITES.find((s) => s.requires && /buildLakehouseAbfssUri/.test(String(s.requires)));
  fs.writeFileSync(path.join(root, site.file), 'const u = "no builder here";\n');
  const v = scan(root, {}).violations;
  assert.equal(v.length, 1, v.join('\n'));
  assert.match(v[0], /no builder call found/);
});

test('negative: a new literal in a non-site file exceeds a zero baseline; the baselined count passes', () => {
  const root = makeRoot();
  const rel = 'apps/fiab-console/lib/azure/new-thing.ts';
  fs.writeFileSync(path.join(root, rel), `const h = 'x.${FORBIDDEN_SUFFIXES[0]}';\n`);
  assert.equal(scan(root, {}).violations.length, 1);
  assert.deepEqual(scan(root, { [rel]: 1 }).violations, []);
});

test('comment lines and marked lines are not counted (positive pair: a code line is)', () => {
  const s = FORBIDDEN_SUFFIXES[0];
  assert.equal(countLiterals(`// ${s}\n/* ${s} */\n * ${s}\nx = '${s}'; // cloud-endpoint-literal-ok: doc\n`), 0);
  assert.equal(countLiterals(`x = '${s}';\n`), 1);
});

test('CLI: exits 1 on a violating tree and 0 on the real repo', () => {
  const root = makeRoot();
  fs.appendFileSync(path.join(root, SITES[0].file), `const h = '${FORBIDDEN_SUFFIXES[1]}';\n`);
  const bad = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
  assert.equal(bad.status, 1, bad.stderr);
  const good = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr + good.stdout);
});
