/**
 * #4411 — `scanFiles` must not drop a file because the DISK's directory case
 * differs from the case git records.
 *
 * The fixture is built so the disk spelling (`scripts/powershell/`) and git's
 * spelling (`scripts/PowerShell/`) differ, which is what a case-insensitive
 * checkout produces. `visible` is handed in directly: a Linux CI filesystem
 * cannot hold the mismatch in a real index, so the Set is the only portable way
 * to put the two spellings side by side. The mismatch is a property of the
 * INPUTS to `scanFiles`; the function itself is the code under test.
 *
 * What value breaks each assertion:
 *   - the count assertion fails at 1 (the pre-fix result: the mismatched files
 *     are dropped, as 182 was reported where 187 was true) instead of 5;
 *   - the spelling assertion fails if a file is returned in the DISK's case,
 *     because the artifact would then embed ids CI does not derive;
 *   - the ignored-file assertion fails if folding case also admits a path git
 *     does not carry under any case (the #4216 filter).
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';

process.env.LOOM_SECURITY_EXTRACT_IMPORT_ONLY = '1';
const { scanFiles } = await import('../../brain/extract-security-graph.mjs');

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), 'scan-case-'));
  for (const rel of [
    'scripts/exact.mjs',
    'scripts/powershell/EnvVars.mjs', // disk case
    'scripts/powershell/Mgmt/Cosmos.mjs',
    'scripts/synapse-dep/Create_WHL.mjs',
    'scripts/synapse-dep/local.mjs',
    'scripts/generated/ignored.mjs', // on disk, not carried by git
  ]) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), '// fixture\n');
  }
  return repo;
}

// Stands in for a case-insensitive filesystem, where git's spelling resolves.
const CASE_INSENSITIVE_FS = () => true;

const rels = (repo, found) => found.map((f) => relative(repo, f).split(sep).join('/')).sort();
const include = (rel) => rel.endsWith('.mjs');

test('#4411: a directory whose disk case differs from git is still scanned, in git spelling', () => {
  const repo = fixture();
  try {
    // Git's spelling: capitalised directories, exactly the shape in the issue.
    const visible = new Set([
      'scripts/exact.mjs',
      'scripts/PowerShell/EnvVars.mjs',
      'scripts/PowerShell/Mgmt/Cosmos.mjs',
      'scripts/Synapse-DEP/Create_WHL.mjs',
      'scripts/Synapse-DEP/local.mjs',
    ]);
    const got = scanFiles(repo, 'scripts', include, visible, CASE_INSENSITIVE_FS);
    assert.equal(got.length, 5, 'the pre-fix result was 1: every file under a mismatched-case directory was dropped');
    assert.deepEqual(rels(repo, got), [...visible].sort());
    assert.ok(
      !rels(repo, got).includes('scripts/generated/ignored.mjs'),
      'a path git carries under NO case stays excluded (#4216)',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('#4411 control: a case-exact checkout derives the same count', () => {
  const repo = fixture();
  try {
    const visible = new Set([
      'scripts/exact.mjs',
      'scripts/powershell/EnvVars.mjs',
      'scripts/powershell/Mgmt/Cosmos.mjs',
      'scripts/synapse-dep/Create_WHL.mjs',
      'scripts/synapse-dep/local.mjs',
    ]);
    assert.equal(scanFiles(repo, 'scripts', include, visible).length, 5);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('#4411: two git paths that differ only by case are never folded into one', () => {
  const repo = fixture();
  try {
    // Legal on Linux. The disk holds `scripts/exact.mjs`; git carries it under
    // two spellings that fold together, so a fold cannot say which is meant.
    const visible = new Set(['scripts/Exact.mjs', 'scripts/EXACT.mjs']);
    const only = (rel) => rel === 'scripts/exact.mjs';
    assert.deepEqual(scanFiles(repo, 'scripts', only, visible), [], 'an ambiguous fold is dropped, not guessed');
    // Positive pair: an exact match still wins when a fold collision exists.
    const exact = new Set(['scripts/exact.mjs', 'scripts/EXACT.mjs']);
    assert.deepEqual(rels(repo, scanFiles(repo, 'scripts', only, exact)), ['scripts/exact.mjs']);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('#4411 review: an untracked Foo.mjs beside tracked foo.mjs is NOT admitted and nothing is returned twice', () => {
  // The walk is injected: a case-insensitive disk (Windows, macOS) cannot hold
  // both files, so the on-disk shape is supplied directly.
  const repo = join(process.cwd(), 'scan-case-fake-root'); // never created: the walk is injected
  const fakeWalk = () => [join(repo, 'scripts/a/foo.mjs'), join(repo, 'scripts/a/Foo.mjs')];
  // Git carries only the lowercase one. Without the "git spelling is already on
  // the walk" check, Foo.mjs folds to foo.mjs: the untracked file is admitted
  // and foo.mjs is returned twice (2 entries, not 1).
  const visible = new Set(['scripts/a/foo.mjs']);
  const got = scanFiles(repo, 'scripts', include, visible, CASE_INSENSITIVE_FS, fakeWalk);
  assert.deepEqual(rels(repo, got), ['scripts/a/foo.mjs']);
});

test('#4411 review: git tracks a/foo.mjs but only a/Foo.mjs exists and the spelling does not resolve -> dropped, no ENOENT path', () => {
  const repo = mkdtempSync(join(tmpdir(), 'scan-case-'));
  try {
    mkdirSync(join(repo, 'scripts/a'), { recursive: true });
    writeFileSync(join(repo, 'scripts/a/Foo.mjs'), '// fixture\n');
    const visible = new Set(['scripts/a/foo.mjs']);
    // Case-sensitive: git's spelling does not exist. Returning it would ENOENT on read.
    assert.deepEqual(scanFiles(repo, 'scripts', include, visible, () => false), []);
    // Positive pair: where the spelling does resolve, it is returned.
    assert.deepEqual(
      rels(repo, scanFiles(repo, 'scripts', include, visible, CASE_INSENSITIVE_FS)),
      ['scripts/a/foo.mjs'],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
