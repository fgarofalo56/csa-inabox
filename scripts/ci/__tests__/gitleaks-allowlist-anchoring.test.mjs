/*
 * #4525 / #4508 -- the secret-scan allowlist must not be wider than it says.
 *
 * `allowlist.regexes` in gitleaks 8.21.2 compiles each entry with a bare
 * `regexp.MustCompile` and tests `re.FindString(secret) != ""`: an UNANCHORED
 * entry suppresses ANY finding whose secret merely CONTAINS the text. Before
 * this change 19 of 25 entries were unanchored, so a real credential embedding
 * (for example) a Key Vault role GUID was suppressed.
 *
 * WHAT BREAKS THESE TESTS
 *   - anchoring: any entry lacking a leading `^` or trailing `$` and not named
 *     in REASONED_EXCEPTIONS (none today).
 *   - population: a parser that finds fewer than the known entries (the guard
 *     would pass vacuously on an empty list).
 *   - negative control (needs a `gitleaks` binary; skipped, loudly, without
 *     one): a synthetic credential in a path that is NOT exempt must be
 *     reported, and one in the removed bootstrap-workflow
 *     path must be reported too.
 *
 * Run: node --test scripts/ci/__tests__/gitleaks-allowlist-anchoring.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const CONFIG = path.join(ROOT, '.gitleaks.toml');

/**
 * Entries allowed to be unanchored, with the reason. Empty: every entry anchors.
 * @type {Map<string,string>}
 */
const REASONED_EXCEPTIONS = new Map();

/**
 * The `'''literal'''` entries of one `[allowlist]` array, comments skipped.
 * @param {string} toml
 * @param {'regexes'|'paths'} key
 * @returns {string[]}
 */
export function allowlistEntries(toml, key) {
  const text = toml.replace(/\r\n/g, '\n');
  const start = text.indexOf(`\n${key} = [\n`);
  if (start === -1) return [];
  const end = text.indexOf('\n]', start + 1);
  const entries = [];
  for (const line of text.slice(start, end).split('\n')) {
    if (line.trim().startsWith('#')) continue;
    const m = /^\s*'''(.*)'''\s*,/.exec(line);
    if (m) entries.push(m[1]);
  }
  return entries;
}

/** Entries lacking `^` at the start or `$` at the end, minus reasoned exceptions. */
export function unanchored(entries) {
  return entries.filter((e) => !(e.startsWith('^') && e.endsWith('$')) && !REASONED_EXCEPTIONS.has(e));
}

const TOML = fs.readFileSync(CONFIG, 'utf8');
const REGEXES = allowlistEntries(TOML, 'regexes');

test('#4525 -- every allowlist.regexes entry is anchored at both ends', () => {
  assert.deepEqual(unanchored(REGEXES), [], 'unanchored allowlist entries suppress any secret that merely CONTAINS them');
});

test('#4525 -- the parser finds the whole population (a vacuous pass cannot hide)', () => {
  // 25 entries at the time of writing (19 role/name/key shapes + 6 fixtures).
  // A parser regression to 0 or a handful would make the test above vacuous.
  assert.ok(REGEXES.length >= 25, `parsed only ${REGEXES.length} regexes entries`);
  // Positive control: the six entries that were already anchored are present.
  for (const lit of ['^A1b2C3d4E5f6G7h8J9k0L1m2N3o4P5q6R7s8T9u0$', '^Zq7Rt2Wm9Xk4Lp6Vn8Jd3Hs5Fg1Ba0CeYuIoPw$']) {
    assert.ok(REGEXES.includes(lit), `known anchored entry ${lit} was not parsed`);
  }
});

test('#4525 -- the detector flags the unanchored shape (synthetic TOML, both directions)', () => {
  const fixture = [
    '[allowlist]',
    'regexes = [',
    "    '''^anchored$''',  # ok",
    "    '''open-start$''',",
    "    '''^open-end''',",
    "    '''bare''',",
    ']',
    '',
  ].join('\r\n');
  const entries = allowlistEntries(fixture, 'regexes');
  assert.deepEqual(entries, ['^anchored$', 'open-start$', '^open-end', 'bare']);
  assert.deepEqual(unanchored(entries), ['open-start$', '^open-end', 'bare']);
});

test('#4525 -- an anchored entry really stops suppressing a superset (gitleaks, both ways)', (t) => {
  const gl = gitleaksAvailable();
  if (!gl) return t.skip('gitleaks binary not on PATH');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-anchor-'));
  try {
    const guid = '4633458b-17de-408a-b874-0445c86b69e6';
    const cfg = (entry) =>
      `[extend]\nuseDefault = true\n[allowlist]\nregexes = [\n    '''${entry}''',\n]\n`;
    const tokenValue = syntheticToken('superset');
    // A value that CONTAINS the role GUID but is a different, secret-shaped string.
    const superset = `${tokenValue}${guid}`;
    const scanDir = path.join(dir, 'src');
    fs.mkdirSync(scanDir);
    fs.writeFileSync(path.join(scanDir, 'a.ts'), `const api_key = "${superset}";\n`);
    const unanchoredCfg = path.join(dir, 'u.toml');
    const anchoredCfg = path.join(dir, 'a.toml');
    fs.writeFileSync(unanchoredCfg, cfg(guid));
    fs.writeFileSync(anchoredCfg, cfg(`^${guid}$`));
    assert.equal(scan(scanDir, unanchoredCfg, dir), 0, 'control: the unanchored entry should have hidden the superset');
    assert.equal(scan(scanDir, anchoredCfg, dir), 1, 'the anchored entry must let the superset through');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#4508 -- a credential in the REMOVED bootstrap-workflow path is reported; exempt paths still hide one (disclosure)', (t) => {
  const gl = gitleaksAvailable();
  if (!gl) return t.skip('gitleaks binary not on PATH');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-paths-'));
  try {
    const body = `const api_key = "${syntheticToken('paths')}";\n`;
    const place = (rel) => {
      const p = path.join(dir, 'tree', rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, body);
    };
    place('src/plain.ts'); // positive control: a path that was never exempt
    place('scripts/monitor/notes.ipynb'); // exempt: removal reverted, CI history scan flagged it
    place('.github/workflows/csa-loom-post-deploy-bootstrap.yml'); // entry removed in #4508
    place('apps/fiab-console/lib/x/__tests__/k.test.ts'); // STILL exempt, pending operator decision
    const files = scanFiles(path.join(dir, 'tree'), CONFIG, dir);
    assert.ok(files.some((f) => f.endsWith('src/plain.ts')), 'control: an unexempt path was not reported');
    assert.ok(!files.some((f) => f.endsWith('notes.ipynb')), 'the ipynb exemption is gone: update this disclosure and the .gitleaks.toml record');
    assert.ok(files.some((f) => f.endsWith('csa-loom-post-deploy-bootstrap.yml')), 'the removed bootstrap-workflow exemption still hides a credential');
    // DISCLOSURE, not coverage: this pins today's decision and flips (on
    // purpose) when the operator approves removing the test-path exemptions.
    assert.ok(!files.some((f) => f.endsWith('k.test.ts')), 'the console test-path exemption is gone: update this disclosure and the .gitleaks.toml record');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── helpers ──────────────────────────────────────────────────────────────────

function gitleaksAvailable() {
  const r = spawnSync('gitleaks', ['version'], { encoding: 'utf8' });
  return r.status === 0;
}

/** A high-entropy token built at runtime from a low-entropy seed (never a literal). */
function syntheticToken(seed) {
  let h = createHash('sha256').update(`seed:${seed}`).digest();
  h = createHash('sha256').update(h).digest();
  return h.toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
}

function scanFiles(source, config, workDir) {
  const report = path.join(workDir, `r-${Math.random().toString(36).slice(2)}.json`);
  spawnSync('gitleaks', ['detect', '--no-git', '--source', source, '--config', config, '--redact', '--no-banner', '--report-format', 'json', '--report-path', report], { encoding: 'utf8' });
  return JSON.parse(fs.readFileSync(report, 'utf8')).map((f) => String(f.File).replace(/\\/g, '/'));
}

function scan(source, config, workDir) {
  return scanFiles(source, config, workDir).length;
}
