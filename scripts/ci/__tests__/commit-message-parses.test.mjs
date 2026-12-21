#!/usr/bin/env node
/**
 * commit-message-parses — controls for the COLLECTION layer, which had none.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `check-commit-message-parses.mjs` shipped with 14 embedded controls, and every one of
 * them aimed at `judgeMessage` — the parser question. The layer that decides WHICH
 * commits get asked that question had no control at all. Replace the body of
 * `commitsIn()` with `return []` and the guard prints
 *
 *     scanned 0 non-merge commit(s) in <base>..<head>; 0 are changelog-bound.
 *     every changelog-bound commit message parses. Nothing will be silently dropped.
 *
 * and exits 0 — on a branch carrying a commit that will in fact be dropped. Fourteen
 * controls, all green, judging nothing. That is the shape this file exists to close.
 *
 * The second hole was the summary line, which used to read
 * `${SELF_TEST_CASES.length}/${SELF_TEST_CASES.length}` — numerator and denominator the
 * same expression, so it prints `N/N` however many controls survive. Delete four and it
 * reads a tidy `10/10 embedded controls agree`. A ratio of an expression to itself is
 * never a witness, so the population is now asserted by `checkControlPopulation()`, and
 * THAT is what this file proves has teeth.
 *
 * WHY IT RUNS IN TWO LANES, AND WHY THE ALWAYS-ON HALF IS THE LOAD-BEARING ONE
 * ---------------------------------------------------------------------------
 * `loom-guardrails.yml` runs check-node-test-suites.mjs. That discovery is
 * dynamic, so this file needs no registration — but it also means this file runs in the
 * REQUIRED `guardrails` lane, where `@conventional-commits/parser` is NOT installed
 * (only `commit-message-parses.yml` installs it, and there is no root package.json).
 *
 * So a naive `if (!parserIsAvailable()) return` at the top would make this file skip
 * everything in the one lane every PR must pass — a test suite with zero population,
 * present in the tree, executed, and asserting nothing. The split below is deliberate:
 *
 *   * the ALWAYS-ON lane covers the population floors, `parseLog`, `expectedCount` and
 *     `commitsIn` — none of which touch the parser — plus both mutation proofs.
 *     It is non-vacuous without the dependency, which is the entire point.
 *   * the PARSER-GATED lane covers `judgeMessage` / `runSelfTest` / the CLI contract, and
 *     runs in `commit-message-parses.yml` where the parser is installed. Its skips are
 *     announced, never silent.
 *
 * Importing this module must stay side-effect free for that to work at all — the parser
 * load is lazy (`getParser()`), which `guard-import-side-effects.test.mjs` independently
 * holds in place.
 *
 * Run: node --test scripts/ci/__tests__/commit-message-parses.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CONTROL_FLOOR,
  THROW_FLOOR,
  SELF_TEST_CASES,
  checkControlPopulation,
  commitsIn,
  expectedCount,
  judgeMessage,
  parseLog,
  parserIsAvailable,
  repairInstruction,
  runSelfTest,
  tagsContaining,
  topmostSectionLabel,
} from '../check-commit-message-parses.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.resolve(HERE, '../check-commit-message-parses.mjs');
const REPO_ROOT = path.resolve(HERE, '../../..');

const HAVE_PARSER = parserIsAvailable();
const NO_PARSER =
  '@conventional-commits/parser is not installed in this lane. The always-on tests above ' +
  'still ran; only the parser-dependent ones are skipped. This is expected under ' +
  'loom-guardrails.yml and NOT expected under commit-message-parses.yml.';
if (!HAVE_PARSER) console.log(`# NOTE: ${NO_PARSER}`);

/**
 * The record and field separators, built with fromCharCode rather than written as an
 * escape. Two reasons: a literal control byte is invisible in review and an editor or
 * line-ending pass can silently eat it, and a backslash-u escape typed into a tool call gets
 * JSON-decoded into that same invisible byte before it ever reaches disk.
 *
 * These are NOT imported from the guard, which does not export them — so if the guard's
 * separators ever changed, `parseLog` would stop splitting these fixtures and the tests
 * below would fail. The duplication IS the cross-check.
 */
const RS = String.fromCharCode(1); // U+0001, the record separator
const FS = String.fromCharCode(0); // NUL, the sha/message separator

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// ---------------------------------------------------------------------------
// ALWAYS-ON — no parser required. Must be non-vacuous on its own.
// ---------------------------------------------------------------------------

test('the control population meets its own floors, and the floors are not decorative', () => {
  // A floor of 0 would pass every population including an empty one. Pin the floors
  // themselves, not merely the population against them.
  assert.ok(CONTROL_FLOOR >= 14, `CONTROL_FLOOR fell to ${CONTROL_FLOOR}`);
  assert.ok(THROW_FLOOR >= 4, `THROW_FLOOR fell to ${THROW_FLOOR}`);

  const mustThrow = SELF_TEST_CASES.filter((c) => c.expect !== null).length;
  assert.ok(
    SELF_TEST_CASES.length >= CONTROL_FLOOR,
    `${SELF_TEST_CASES.length} controls against a floor of ${CONTROL_FLOOR}`,
  );
  assert.ok(mustThrow >= THROW_FLOOR, `${mustThrow} must-throw controls against ${THROW_FLOOR}`);

  // The real suite is the clean case for checkControlPopulation.
  assert.deepEqual(checkControlPopulation(), []);
});

test('checkControlPopulation catches deletion AND catches padding', () => {
  const gutted = checkControlPopulation(SELF_TEST_CASES.slice(0, 3));
  assert.ok(
    gutted.some((p) => /only 3 embedded control/.test(p)),
    `expected a control-floor problem, got ${JSON.stringify(gutted)}`,
  );

  // The attack the separate THROW_FLOOR exists for: keep the TOTAL intact by padding with
  // trivial must-parse cases after gutting the must-throw half. A total-only floor is
  // satisfied by this; the split floor is not.
  const padded = SELF_TEST_CASES.filter((c) => c.expect === null);
  while (padded.length < CONTROL_FLOOR) padded.push({ name: 'filler', text: 'x', expect: null });
  assert.equal(padded.length, CONTROL_FLOOR, 'the padded suite must clear the TOTAL floor');
  const thin = checkControlPopulation(padded);
  assert.ok(
    thin.some((p) => /exact throw coordinates/.test(p)),
    `padding cleared the total but must still fail the throw floor; got ${JSON.stringify(thin)}`,
  );
  assert.ok(
    !thin.some((p) => /embedded control\(s\) remain/.test(p)),
    'the padded suite must NOT trip the total floor, or this proves nothing about the split',
  );
});

test('parseLog splits a clean payload into whole records', () => {
  const payload =
    `${SHA_A}${FS}fix(a): one\n\nbody one\n${RS}` + `${SHA_B}${FS}fix(b): two\n${RS}`;
  const records = parseLog(payload);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((r) => r.sha),
    [SHA_A, SHA_B],
  );
  assert.match(records[0].message, /^fix\(a\): one/);
  assert.match(records[1].message, /^fix\(b\): two/);
});

test('parseLog KEEPS a NUL-less record rather than dropping it — that record is the evidence', () => {
  // U+0001 is legal in a git commit message and nothing in git filters it. A body carrying
  // one splits a single commit in two, and the orphan half has no NUL. Dropping it here
  // would restore the record count to its expected value and hide the very discrepancy the
  // cross-check in commitsIn() exists to catch.
  const payload =
    `${SHA_A}${FS}fix(a): one\n\nbody with ${RS}a stray fragment\n${RS}` +
    `${SHA_B}${FS}fix(b): two\n${RS}`;
  const records = parseLog(payload);

  assert.equal(records.length, 3, 'the stray separator must produce an EXTRA record');
  const orphans = records.filter((r) => r.sha === null);
  assert.equal(orphans.length, 1, 'exactly one record should lack a sha');
  assert.equal(orphans[0].message, 'a stray fragment');

  // And the count is now provably wrong against git's 2 — which is what commitsIn throws on.
  assert.notEqual(records.length, 2);
});

test('commitsIn REFUSES a degenerate range instead of reporting a clean scan of nothing', () => {
  // The core of it. A zero-length range cannot be judged by count agreement alone: when
  // BASE_SHA is wrong, git's own count is ALSO 0, so the cross-check agrees with itself.
  // Counting WITH merges is what separates "clean branch" from "wrong base".
  assert.throws(
    () => commitsIn('HEAD', 'HEAD'),
    /contains no commits at all, not even merges/,
    'HEAD..HEAD must throw, not return []',
  );
});

test('commitsIn returns attributable records for a real range', (t) => {
  const reachable = Number(
    execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim(),
  );
  if (!Number.isInteger(reachable) || reachable < 6) {
    t.skip(`only ${reachable} commits reachable (shallow clone?); no multi-commit range to scan`);
    return;
  }

  const commits = commitsIn('HEAD~5', 'HEAD');
  assert.ok(commits.length > 0, 'a five-commit range must not come back empty');
  for (const c of commits) {
    assert.match(c.sha, /^[0-9a-f]{40}$/, `record has no git object name: ${JSON.stringify(c.sha)}`);
    assert.ok(c.message.length > 0, `${c.sha} came back with an empty message`);
  }

  // A THIRD method, deliberately different from both the guard's `git log --format=...`
  // and its `git rev-list --count` cross-check. A count taken from the same command's
  // output would confirm the method, never the answer.
  const oneline = execFileSync('git', ['log', '--no-merges', '--oneline', 'HEAD~5..HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((l) => l.trim().length > 0).length;
  assert.equal(commits.length, oneline, 'record count disagrees with an independent git count');
});

test('commitsIn returns the EXACT records of a built history, in order (#3865)', () => {
  // The ambient-history case above is deliberately kept, but it cannot be the only
  // coverage, for two measured reasons.
  //
  // 1. IT SKIPS ON A SHALLOW CLONE. At depth 1 `rev-list --count HEAD` returns 1 and the
  //    `< 6` guard skips; a skip asserts nothing. This suite runs only in `loom-guardrails`
  //    and `commit-message-parses.yml`, both `fetch-depth: 0`, so the ambient-history
  //    assertion does run in CI -- but it is absent from any shallow lane, and this case
  //    runs everywhere because it brings its own history.
  // 2. AMBIENT HISTORY CANNOT PIN AN EXACT ANSWER. Against unknown history the strongest
  //    available assertions are loose ones. #3853 measured what that costs on the sibling
  //    function: `Number.isInteger(n) && n >= 0` and `with_ >= without` BOTH held when
  //    `expectedCount` was mutated to `return 0`. Exact count + exact shas, in order, is
  //    an assertion a broken `commitsIn` cannot satisfy — see the mutation proof below.
  //
  // The GIT_* scrub and the gpgsign / hooksPath overrides are the same two guardrails the
  // `expectedCount` case carries, for the same measured reasons; the long-form rationale
  // lives there rather than being duplicated here. The scrub is at PROCESS scope because
  // `commitsIn` runs its OWN `execFileSync('git', …, { cwd })` with the ambient
  // environment, so a per-call `env` object would cover only the half of this test that
  // BUILDS history.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loom-cmp-commits-'));
  const savedGitEnv = {};
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']) {
    if (k in process.env) savedGitEnv[k] = process.env[k];
    delete process.env[k];
  }
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', path.join(dir, '.no-hooks'));
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();

    // Three non-merge commits plus one merge. The merge is here so the `--no-merges` half
    // of the contract is asserted rather than assumed: a `commitsIn` that dropped the flag
    // would return four records and fail the exact count.
    git('checkout', '-q', '-b', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'fix(side): one');
    const sideOne = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '--allow-empty', '-m', 'fix(side): two\n\nA body with\nseveral lines.');
    const sideTwo = git('rev-parse', 'HEAD').trim();

    git('checkout', '-q', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'feat(main): one');
    const mainOne = git('rev-parse', 'HEAD').trim();
    git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');

    const commits = commitsIn(base, 'HEAD', { cwd: dir });

    assert.equal(commits.length, 3, 'exactly the three NON-merge commits, never the merge');
    // `git log` is newest-first, and this order is part of what a caller gets, so it is
    // asserted rather than sorted away. main one is the newest non-merge; the two side
    // commits follow it.
    assert.deepEqual(
      commits.map((c) => c.sha),
      [mainOne, sideTwo, sideOne],
      'exact shas, in git log order',
    );
    assert.match(commits[0].message, /^feat\(main\): one/);
    assert.match(commits[1].message, /^fix\(side\): two/);
    assert.match(commits[1].message, /A body with\nseveral lines\./, 'multi-line bodies survive the split');
    assert.match(commits[2].message, /^fix\(side\): one/);

    // The degenerate-range refusal must hold in the throwaway repo too — otherwise this
    // case proves `cwd` reached `git log` but says nothing about whether it reached the
    // `expectedCount` cross-check that raises that throw.
    assert.throws(() => commitsIn('HEAD', 'HEAD', { cwd: dir }), /contains no commits at all/);
  } finally {
    for (const [k, v] of Object.entries(savedGitEnv)) process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expectedCount counts merges only when asked', () => {
  // Built here rather than read off ambient history. The previous version called
  // expectedCount('HEAD~5','HEAD') against whatever repo the test happened to run in,
  // which fails on the CI job that runs this suite: fiab-console-ci.yml:542 checks out
  // with no `fetch-depth`, so the clone is depth 1 and `HEAD~5` does not resolve — git
  // errors, execFileSync throws, and the failure has nothing to do with the code under
  // test. Sibling jobs in that same workflow set `fetch-depth: 0`; this one does not.
  //
  // Asserting EXACT counts also fixes a second problem: `without >= 0` and
  // `with_ >= without` both hold if expectedCount simply returned 0 every time, so the
  // old assertions could not distinguish a correct count from a broken one.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'loom-cmp-count-'));
  // `cwd` does NOT win against the GIT_* environment. With GIT_DIR set, every command
  // below writes into THAT repo instead — building five commits and a `side` branch in
  // the ambient checkout while the test still passes green. Git exports GIT_DIR into
  // every hook (pre-commit, commit-msg, pre-push) and during `rebase --exec` / `bisect
  // run`, and the global rules mandate a `core.hooksPath` guard for any repo with a
  // remote, so this repo is one hook away from that. Same reasoning as the comment at
  // the mutation proofs below: a test for a destructive defect must not be able to
  // cause one. Prior art for the scrub: the BASE_SHA delete further down this file.
  //
  // The scrub is at PROCESS scope, not a per-call `env` object, and that distinction was
  // measured rather than assumed. Handing the local `git()` helper a scrubbed env fixes
  // only the half of the test that BUILDS history; `expectedCount` — the function under
  // test — runs its own `execFileSync('git', …, { cwd })` with the ambient environment,
  // so it kept reading the GIT_DIR repo. Observed under a decoy GIT_DIR: no pollution
  // (good) but `fatal: Invalid revision range <temp-sha>..HEAD`, RC=1 — a failure with
  // nothing to do with the code under test, which is the same defect the gpgsign comment
  // below is about. Deleting from `process.env` covers both halves with one mechanism.
  // Restored in `finally`; tests in a file run sequentially (no `concurrency` set here),
  // so no sibling observes the gap.
  const savedGitEnv = {};
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_COMMON_DIR',
  ]) {
    if (k in process.env) savedGitEnv[k] = process.env[k];
    delete process.env[k];
  }
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    // A contributor's GLOBAL config must not decide whether this test passes. Measured
    // two-sided against a throwaway GIT_CONFIG_GLOBAL carrying `commit.gpgsign = true`
    // and a gpg program that cannot sign: without the local override `git commit` exits
    // 128 with "error: gpg failed to sign the data" / "fatal: failed to write commit
    // object"; with it, RC=0 and the commit is created. execFileSync throws on that 128,
    // so the required `guardrails` lane would report a failure that has nothing to do
    // with the code under test — pointing the reader at git rather than at their own
    // config. The precondition is gpgsign=true AND a gpg that cannot sign unattended
    // (absent binary, no key, locked agent, no TTY for the passphrase); a contributor
    // with a working key would not have seen it, which is what makes it a nasty
    // intermittent rather than an obvious break. The old version only READ history, so
    // it was immune; introducing `git commit` is what introduces the exposure.
    // `core.hooksPath` is the same shape: a global one would run the ambient repo's
    // hooks against this throwaway.
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', path.join(dir, '.no-hooks'));
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();

    git('checkout', '-q', '-b', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'side one');
    git('commit', '-q', '--allow-empty', '-m', 'side two');

    git('checkout', '-q', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'main one');
    git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');

    // base..HEAD now holds: main one, side one, side two, and ONE merge commit.
    assert.equal(expectedCount(base, 'HEAD', { cwd: dir }), 3, 'non-merge commits');
    assert.equal(
      expectedCount(base, 'HEAD', { withMerges: true, cwd: dir }),
      4,
      'including the merge adds exactly one',
    );
    assert.equal(expectedCount('HEAD', 'HEAD', { withMerges: true, cwd: dir }), 0);
  } finally {
    for (const [k, v] of Object.entries(savedGitEnv)) process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// MUTATION PROOFS — two-sided, against a COPY of the guard.
//
// A test that only ever sees the correct source cannot tell a load-bearing line from a
// decorative one. Each proof asserts the mutation APPLIED (exactly one substitution — a
// needle that silently matched nothing would leave the source untouched and turn the whole
// comparison into a tautology), asserts the mutated verdict, then asserts the REAL module
// still gives the opposite one.
//
// WHY A COPY AND NOT THE TRACKED FILE
// `node --test` runs test FILES concurrently, each in its own process. An in-place mutate/
// restore is unsafe there in two ways that have nothing to do with which sibling collides:
// the window transiently dirties a tracked file that any concurrent working-tree-cleanliness
// check would see, and a killed process (CI cancel, timeout, OOM) leaves `CONTROL_FLOOR = 0`
// or a neutered range check on disk PERMANENTLY. That is precisely the silently-neutered-
// guard defect class this PR exists to close; a test for it must not be able to cause it.
// `guard-import-side-effects.test.mjs` does mutate in place, but it has to — its checker
// enumerates scripts/ci/ as a subprocess, so the real path is load-bearing there. Here the
// module is imported directly, so the path is a free choice and the safe one is free.
//
// The copy is not a weaker proof. The needle is still matched against the REAL guard source
// (so it stays pinned to real code), and the unmutated side is now the statically-imported
// production module every other test in this file already exercises — more direct than a
// re-import of a restored file, with no restore step, no window and no race.
//
// Driven through an import rather than the CLI so these run in the guardrails lane too:
// main() self-tests first and would need the parser, but commitsIn, parseLog and
// checkControlPopulation never touch it.
// ---------------------------------------------------------------------------

const GUARD_SRC = readFileSync(GUARD, 'utf8');
let mutationSeq = 0;

/** Write a mutated copy of the guard to a temp dir and import it. The guard's only
 *  top-level imports are node:child_process and node:module — both builtins — so a copy
 *  outside the repo resolves identically. */
async function importMutant(needle, replacement) {
  const occurrences = GUARD_SRC.split(needle).length - 1;
  assert.equal(
    occurrences,
    1,
    `mutation needle must match exactly once, matched ${occurrences}: ${JSON.stringify(needle)}`,
  );
  const mutated = GUARD_SRC.replace(needle, replacement);
  assert.notEqual(mutated, GUARD_SRC, 'the mutation did not change the source');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'loom-cmp-mut-'));
  const file = path.join(dir, `check-commit-message-parses.mut${++mutationSeq}.mjs`);
  writeFileSync(file, mutated, 'utf8');
  assert.equal(readFileSync(file, 'utf8'), mutated, 'the mutant did not reach disk');

  const mod = await import(pathToFileURL(file).href);
  // Safe to remove now: `import` resolves only after the module has been fully evaluated
  // and cached in the ESM registry, so the namespace below reads nothing further from disk.
  // Without this every run leaks a temp directory.
  rmSync(dir, { recursive: true, force: true });
  return mod;
}

test('MUTATION: neutering the degenerate-range check makes HEAD..HEAD read as clean', async () => {
  const mut = await importMutant('if (total === 0) {', 'if (total === -1) {');

  // The mutated guard no longer refuses. It returns an empty array — precisely the
  // "clean scan of nothing" the real code exists to prevent.
  const out = mut.commitsIn('HEAD', 'HEAD');
  assert.deepEqual(out, [], 'expected the mutated guard to hand back an empty, unremarked scan');

  // The real module, unmutated, refuses the same range. Without this half the proof is
  // one-sided: a mutation that flips nothing looks identical to one that flips something.
  assert.throws(() => commitsIn('HEAD', 'HEAD'), /no commits at all/);
});

test('MUTATION: dropping CONTROL_FLOOR to zero lets a gutted control suite pass', async () => {
  const mut = await importMutant(
    'export const CONTROL_FLOOR = 14;',
    'export const CONTROL_FLOOR = 0;',
  );

  const underMutant = mut.checkControlPopulation(SELF_TEST_CASES.slice(0, 1));
  assert.ok(
    !underMutant.some((p) => /embedded control\(s\) remain/.test(p)),
    `a zeroed floor must stop reporting deletions; got ${JSON.stringify(underMutant)}`,
  );

  const underReal = checkControlPopulation(SELF_TEST_CASES.slice(0, 1));
  assert.ok(
    underReal.some((p) => /embedded control\(s\) remain/.test(p)),
    `the real floor must still report the deletion; got ${JSON.stringify(underReal)}`,
  );
});

// ---------------------------------------------------------------------------
// PARSER-GATED — runs under commit-message-parses.yml, skipped (audibly) elsewhere.
// ---------------------------------------------------------------------------

test('the embedded controls agree with the installed parser', { skip: !HAVE_PARSER && NO_PARSER }, () => {
  const disagreements = runSelfTest();
  assert.deepEqual(
    disagreements,
    [],
    `controls disagree with the installed parser: ${JSON.stringify(disagreements)}`,
  );
});

test('judgeMessage scopes on the SUBJECT, not the body', { skip: !HAVE_PARSER && NO_PARSER }, () => {
  const trap = 'withAudit(async (req) => handler(req)) wraps the route.';

  // Non-conventional subject: out of scope even though the body throws.
  const reverted = judgeMessage(`Revert "fix(x): something"\n\n${trap}\n`);
  assert.equal(reverted.changelogBound, false);
  assert.equal(reverted.ok, true);

  // Conventional subject, same body: in scope, and it fails at a pinned coordinate.
  const bound = judgeMessage(`fix(scope): a normal subject line\n\n${trap}\n`);
  assert.equal(bound.changelogBound, true);
  assert.equal(bound.ok, false);
  assert.equal(bound.failure.line, 3);
  assert.equal(bound.failure.col, 17);
  assert.equal(bound.failure.offendingLine, trap);

  // The remedy the guard PRINTS. If this stops holding, the advice is wrong and the guard
  // must stop giving it.
  const fixed = judgeMessage(`fix(scope): a normal subject line\n\n  ${trap}\n`);
  assert.equal(fixed.ok, true);
});

test(
  'the CLI converts a refusal into an ::error:: annotation, not a stack trace',
  { skip: !HAVE_PARSER && NO_PARSER },
  () => {
    // main() catches what commitsIn throws so that CI behaviour is byte-identical to the
    // inline process.exit it replaced. Without the catch this same run prints an uncaught
    // exception — which GitHub renders as a wall of frames and no annotation at all.
    const env = { ...process.env };
    delete env.BASE_SHA;
    delete env.HEAD_SHA;
    const run = spawnSync(process.execPath, [GUARD, 'HEAD', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env,
    });

    assert.equal(run.status, 1, `expected exit 1, got ${run.status}\n${run.stderr}`);
    assert.match(run.stderr, /::error::check-commit-message-parses: /);
    assert.match(run.stderr, /no commits at all, not even merges/);
    assert.doesNotMatch(
      run.stderr,
      /^\s+at .+:\d+:\d+/m,
      `the throw escaped main()'s catch and printed a stack:\n${run.stderr}`,
    );
  },
);

// ---------------------------------------------------------------------------
// #3852 — THE REPAIR, held in place.
//
// This guard PREVENTS the next loss. It does not repair the 15 already taken,
// and for two months nothing in the repo could tell whether they had been
// repaired or not — which is how a one-off repair quietly rots back out on the
// next `git revert` or merge conflict.
//
// So the repair becomes a property: every commit in history that release-please
// WOULD have dropped must nevertheless be present in CHANGELOG.md. It is the
// same shape as the guard above — the parser is the oracle, no grammar is
// restated — asked of the artefact instead of the branch.
//
// WHAT THIS DOES NOT COVER, stated so it is not mistaken for coverage: the
// GitHub release NOTES. Those are published objects that need `gh release edit`
// and an explicit sign-off, and nothing offline can read them. A commit can
// satisfy this test and still be missing from its release page.
// ---------------------------------------------------------------------------

/** Non-merge history is only scannable when the clone is not shallow. */
function historyIsComplete() {
  try {
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    return shallow === 'false';
  } catch {
    return false;
  }
}

const HAVE_HISTORY = historyIsComplete();
const SHALLOW =
  'this clone is shallow, so the history scan would judge a truncated population and ' +
  'report a clean result it never measured. commit-message-parses.yml checks out with ' +
  'fetch-depth: 0, so this test is live there.';
if (HAVE_HISTORY === false) console.log(`# NOTE: ${SHALLOW}`);

/**
 * The measured floor. History is append-only, so the count of already-dropped
 * commits can never legitimately fall — a scan returning fewer than this read
 * less than the whole history and must not report a pass.
 */
const KNOWN_DROPPED = 15;

test(
  '#3852: every commit release-please silently dropped is present in CHANGELOG.md',
  { skip: (!HAVE_PARSER && NO_PARSER) || (!HAVE_HISTORY && SHALLOW) },
  () => {
    const RS_ = String.fromCharCode(1);
    const FS_ = String.fromCharCode(0);
    // The separators go over the wire as git's %x01 / %x00 PLACEHOLDERS, not as
    // literal control bytes: execFileSync refuses an argv element containing a
    // NUL, so passing the byte itself throws ERR_INVALID_ARG_VALUE before git
    // ever runs. git expands them, so the output carries the real bytes.
    const raw = execFileSync(
      'git',
      ['log', '--no-merges', '--format=%x01%H%x00%B', 'HEAD'],
      { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
    );

    let scanned = 0;
    let bound = 0;
    const dropped = [];
    for (const rec of raw.split(RS_).slice(1)) {
      const cut = rec.indexOf(FS_);
      if (cut === -1) continue;
      const sha = rec.slice(0, cut);
      const message = rec.slice(cut + 1).replace(/\s+$/, '');
      if (!/^[0-9a-f]{40}$/.test(sha)) continue;
      scanned++;
      const v = judgeMessage(message);
      if (v.changelogBound) bound++;
      if (v.changelogBound && !v.ok) dropped.push({ sha, subject: message.split('\n')[0] });
    }

    // POPULATION, printed rather than implied. A scan of nothing is green.
    console.log(
      `# 3852 population: ${scanned} non-merge commit(s), ${bound} changelog-bound, ` +
        `${dropped.length} dropped by the parser.`,
    );
    assert.ok(scanned >= 3000, `only ${scanned} commits scanned — the history read was truncated`);
    assert.ok(bound >= 3000, `only ${bound} changelog-bound — the subject scope collapsed`);
    assert.ok(
      dropped.length >= KNOWN_DROPPED,
      `only ${dropped.length} dropped commits found against a floor of ${KNOWN_DROPPED}. History is ` +
        'append-only, so this number cannot legitimately shrink — the scan read less than it thinks.',
    );

    const changelog = readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
    const missing = [];
    for (const d of dropped) {
      // The changelog renders the SHORT sha inside the commit link, and rewrites
      // `#N` into a markdown link — so match on the sha, which survives both.
      if (!changelog.includes(d.sha.slice(0, 7))) missing.push(d);
    }
    // #4637 - the remediation depends on whether a tag contains the commit, so it
    // is built only when something is missing (it shells out to git per commit).
    const remediation =
      missing.length === 0
        ? ''
        : repairInstruction(
            missing.map((m) => ({ sha: m.sha, tags: tagsContaining(m.sha, { cwd: REPO_ROOT }) })),
            changelog,
          );
    assert.deepEqual(
      missing.map((m) => `${m.sha.slice(0, 8)} ${m.subject}`),
      [],
      'these commits were silently dropped from the changelog by the parser and have not been ' +
        `repaired. ${remediation}`,
    );
  },
);

// #4637 - the remediation text. UNGATED (pure functions, no parser, no history).
const CL_TOP_RELEASED = '# Changelog\n\nintro\n\n## [0.126.0](https://x/compare) (2026-12-15)\n\n* a\n\n## [0.125.0] (2026-12-04)\n';
const CL_TOP_UNRELEASED = '# Changelog\n\n## [Unreleased]\n\n* a\n\n## [0.125.0] (2026-12-04)\n';
const DROP_SHA_A = 'a'.repeat(40);
const DROP_SHA_B = 'b'.repeat(40);

test('#4637: an untagged dropped commit is said to be contained by no tag and sent to the topmost release section', () => {
  const msg = repairInstruction([{ sha: DROP_SHA_A, tags: [] }], CL_TOP_RELEASED);
  assert.match(msg, /aaaaaaaa is contained by no tag/);
  assert.ok(msg.includes('`## [0.126.0]`'), `must name the topmost section, got: ${msg}`);
  assert.doesNotMatch(msg, /Unreleased/, 'CHANGELOG has no Unreleased at the top: naming one sends the author nowhere');
  assert.doesNotMatch(msg, /Add each to the release section of the version that first contains it/, 'the tagged wording must not be applied to an untagged sha');
});

test('#4637: a tagged dropped commit keeps the original wording exactly', () => {
  const msg = repairInstruction([{ sha: DROP_SHA_A, tags: ['csa-inabox-v0.100.0'] }], CL_TOP_RELEASED);
  assert.equal(
    msg,
    'Add each to the release section of the version that first contains it ' +
      '(`git tag --contains <sha>`), in the shape release-please writes.',
  );
  assert.doesNotMatch(msg, /no tag/);
});

test('#4637: a mix says each case about the right sha only', () => {
  const msg = repairInstruction(
    [{ sha: DROP_SHA_A, tags: ['v1'] }, { sha: DROP_SHA_B, tags: [] }],
    CL_TOP_RELEASED,
  );
  assert.match(msg, /^Add each tagged commit to the release section/);
  assert.match(msg, /bbbbbbbb is contained by no tag/);
  assert.doesNotMatch(msg, /aaaaaaaa/, 'the tagged sha is not named as untagged');
});

test('#4637: an Unreleased section is named only when the CHANGELOG actually has one on top', () => {
  assert.equal(topmostSectionLabel(CL_TOP_UNRELEASED), 'Unreleased');
  assert.equal(topmostSectionLabel(CL_TOP_RELEASED), '0.126.0');
  assert.equal(topmostSectionLabel('no headings'), null);
  assert.match(repairInstruction([{ sha: DROP_SHA_A, tags: [] }], CL_TOP_UNRELEASED), /`## \[Unreleased\]`/);
});

test('#4637: tagsContaining reports no tag for a commit no tag contains (the premise of the issue)', () => {
  // Premise check against a throwaway repo: a commit with no tag yields [], not an error.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tagscontain-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    git('tag', 'v1');
    git('commit', '-q', '--allow-empty', '-m', 'two');
    const head = git('rev-parse', 'HEAD').trim();
    const first = git('rev-parse', 'HEAD~1').trim();
    assert.deepEqual(tagsContaining(head, { cwd: dir }), []);
    assert.deepEqual(tagsContaining(first, { cwd: dir }), ['v1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * DELIBERATELY UNGATED — no parser, no git, no history. This is the half that
 * runs in the REQUIRED `guardrails` lane, where the test above is skipped, so
 * the repair is held in place by something every PR must pass rather than only
 * by the lane that installs the parser.
 */
test('#3852: the repair check can FAIL — and the repaired entries are actually there', () => {
  const changelog = readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  // The predicate is only worth its green if a genuinely missing entry would be
  // caught. Drive it over a sha that is certainly not in the document.
  assert.equal(changelog.includes('0'.repeat(7)), false, 'the negative fixture is not negative');
  // And the positive side is not vacuous: a sample of the repaired entries,
  // spanning the oldest and newest losses, is present and matched the same way.
  for (const sha of ['51ac418', '4124398', 'a293b80', '346f172']) {
    assert.ok(
      changelog.includes(sha),
      `the #3852 repair for ${sha} is missing from CHANGELOG.md — the entry release-please silently ` +
        'dropped has been dropped again',
    );
  }
});
