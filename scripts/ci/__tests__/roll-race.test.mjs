/**
 * Teeth for the deploy-vs-roll IMAGE RACE and the silence around it (#3676).
 *
 * ── WHAT HAPPENED, MEASURED ────────────────────────────────────────────────
 *
 * deploy-fiab-commercial.yml pins `appImageTags` to the tags the estate is
 * RUNNING so its ARM PUT is a no-op for every image. That read is correct. It
 * is just taken at the top of a ~25-minute job, and loom-roll-and-validate.yml
 * writes the same field:
 *
 *   07:03:06  deploy-fiab-commercial starts (schedule, run 32004118361)
 *   07:03:40  [reconcile] PIN console loom-console:587ac3b8…
 *   07:04:36  loom-roll-and-validate starts for b9ca620b (run 32004219673)
 *   07:10:56  revision 0000755 — loom-console:b9ca620b…   the roll lands
 *   07:19:48  revision 0000756 — loom-console:587ac3b8…   the apply, stale
 *   07:27:26  deploy-fiab-commercial: SUCCESS
 *
 * PR #3665 (GHSA-v2g8-gp3r-rg4r, the five destructive databricks-sql-warehouse
 * routes) was live for nine minutes and then reverted, and BOTH lanes reported
 * success. The roll's rollback step is `skipped` — correctly; it rolled fine
 * and was overwritten afterwards.
 *
 * Not the first time. Run 31870181337 (2026-08-15, schedule) pinned 8f8e569a
 * at 06:44:38; roll 31870718201 moved the console to 2dda97b4 between 06:57 and
 * 07:10; that deploy's own outputs at 07:26:33 record `"console": "8f8e569a…"`.
 * Across the window where both workflows' run history overlaps (roll history
 * back to 2026-08-02), 24 deploy runs overlapped a roll run and 3 of those were
 * SCHEDULED runs that apply.
 *
 * ── WHAT THESE TESTS ARE, AND ARE NOT ──────────────────────────────────────
 *
 * Two classes, kept apart on purpose:
 *
 *   BEHAVIOURAL   drive the real decision functions and the real file-fed CLI
 *                 (cliMain) through the exact states production hits, INCLUDING
 *                 the unreadable ones a live run cannot cheaply reproduce.
 *
 *   CONTRACT      assert that the two workflows still carry the shapes those
 *                 decisions depend on — the roll lane's `run-name` and its
 *                 `Roll image + validate live URL` job name, the deploy lane's
 *                 two new steps and their ordering. Neither file can see the
 *                 other; without these, renaming a job silently turns the
 *                 regression gate into a permanent UNKNOWN.
 *
 * They deliberately do NOT re-implement the subject. Every fixture below is
 * shaped like real `az containerapp list` / Actions API output, and the CLI is
 * driven through its real entrypoint rather than through a copy of its logic.
 *
 * ── MUTATION RECORD ────────────────────────────────────────────────────────
 *
 * Kept in the PR, not here. An earlier revision of this header carried a table
 * (M1-M7, "baseline 34 pass") that was already stale against the shipped suite
 * within a day — wrong baseline, wrong red counts, and one entry describing a
 * mutation that had been replaced. A mutation record that drifts is worse than
 * none: it reads as evidence while asserting numbers nobody re-measured.
 *
 * What belongs here is the METHOD, which does not drift:
 *
 *   - single-line needles only. The repo is checked out CRLF, so a needle
 *     carrying a literal newline matches NOTHING — producing a "mutation" that
 *     never applied and a green run that proves the opposite of what it looks
 *     like. Every read in this file normalises to LF first (`readNorm`).
 *   - each mutation is asserted APPLIED by byte delta before the suite runs,
 *     and the file is restored and confirmed byte-identical by sha256 after.
 *   - a mutation that turns out to be a NO-OP is discarded, not counted as
 *     coverage. One did: injecting an export into the CLI's refusal path emits
 *     nothing, because `repin` is already {} there.
 *   - "delete the step" and "move the step" are DIFFERENT mutations and are
 *     measured separately. Conflating them overstates the controls exactly
 *     where ordering is what matters.
 *
 * Run: node --test scripts/ci/__tests__/roll-race.test.mjs
 * (Discovered automatically by scripts/ci/check-node-test-suites.mjs, which the
 *  merge-blocking `guardrails` job runs — so these have teeth in CI.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { delimiter, dirname, join, resolve } from 'node:path';
import {
  APP_IMAGE_TAGS,
  CONSOLE_APP_NAME,
  CONSOLE_IMAGE_KEY,
  CONSOLE_ROLL_SOURCES,
  ESTATE_IMAGE_LEASE_TAGS,
  ESTATE_ROLL_LANES,
  SHA_TAG_RE,
  buildHealRequests,
  cliMain,
  comparePins,
  decideEstateImageLeaseAcquire,
  decideEstateImageLeaseRelease,
  decideEstateRegression,
  decideEstateRegressionAll,
  decidePinRefresh,
  describeRevisionReadFailure,
  parseRollRunTitle,
  pinsFromEnv,
  readEstateImageLease,
  resolveRunningImageTags,
  selectLastConsoleRoll,
  selectRevisionOverwrite,
  selectServingRevision,
  selectWatchedApps,
} from '../reconcile-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');

/**
 * Normalised read. The repo is checked out CRLF on Windows; a needle written
 * with `\n` matches nothing against the raw bytes, and a guard whose search
 * silently finds zero reports a reassuring pass.
 */
const readNorm = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const ROLL_WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'loom-roll-and-validate.yml');
const DEPLOY_WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'deploy-fiab-commercial.yml');
const WORKFLOW_DIR = join(REPO_ROOT, '.github', 'workflows');

/**
 * Every `deploy-fiab-*` lane, DERIVED from disk rather than hand-listed (#3907).
 *
 * #3888 ported the #3676 re-pin to `deploy-fiab-gcch.yml` and
 * `deploy-fiab-il5.yml` and did NOT port the guard that protects it, so the
 * adjacency invariant below was asserted on Commercial ONLY. Measured on
 * `origin/main` before this change: inserting a step between the re-pin and the
 * apply took roll-race.test.mjs RC 0 -> 1 on Commercial and RC 0 -> 0 on gcch —
 * five guards, zero discrimination. A hand-listed lane set is the same rot one
 * level down (#3896), so the population is read off the directory.
 */
const DEPLOY_LANES = readdirSync(WORKFLOW_DIR)
  .filter((f) => /^deploy-fiab-[a-z0-9]+\.yml$/.test(f))
  .sort()
  .map((f) => ({
    lane: f.replace(/^deploy-fiab-/, '').replace(/\.yml$/, ''),
    file: f,
    path: join(WORKFLOW_DIR, f),
  }));

/**
 * One workflow's steps at a given indent, as `{ name, id }`.
 *
 * The apply step is identified by its `id: provision`, not by its display name:
 * the three lanes spell it differently today — "Provision (idempotent)" on
 * Commercial, "Provision (with full Gov dispatch)" on gcch, "Teardown ->
 * redeploy -> smoke (full mode only)" on il5 — and a guard keyed to one spelling
 * is exactly the failure this issue is about. `id` is what the lanes' own `if:`
 * conditions and post-apply gates already key on, so it is the load-bearing
 * name.
 */
function stepsWithIds(yaml, indent = 6) {
  const pad = ' '.repeat(indent);
  const marks = [...yaml.matchAll(new RegExp(`^${pad}- name: (.+)$`, 'gm'))];
  return marks.map((m, k) => {
    const body = yaml.slice(m.index, k + 1 < marks.length ? marks[k + 1].index : yaml.length);
    const id = new RegExp(`^${pad}  id: (\\S+)\\s*$`, 'm').exec(body);
    return { name: m[1], id: id ? id[1] : null };
  });
}

/** The lanes that actually carry the re-pin, with their parsed step lists. */
const REPIN_LANES = DEPLOY_LANES
  .map((l) => ({ ...l, steps: stepsWithIds(readNorm(l.path)) }))
  .map((l) => ({
    ...l,
    repinIdx: l.steps.findIndex((s) => s.name.startsWith('Re-pin appImageTags to the RUNNING images')),
  }))
  .filter((l) => l.repinIdx !== -1);

/** The real SHAs from the incident, so the fixtures are not invented shapes. */
const ROLLED = 'b9ca620b2a4add7fb7d14bd301f695aadfc71a3b';   // what the roll shipped
const STALE = '587ac3b813606f56fc7cef188dca2d1e8e1206a5';    // what the deploy re-applied

/** `az containerapp list` projection, at a given console tag. */
const estateAt = (consoleTag) => [
  { name: 'loom-console', image: `acr1.azurecr.io/loom-console:${consoleTag}` },
  { name: 'loom-mcp', image: 'acr1.azurecr.io/loom-mcp:0.80.0' },
  { name: 'loom-unity', image: 'acr1.azurecr.io/loom-unity:0.80.0' },
];

// ---------------------------------------------------------------------------
// THE 2026-08-19 MISS — the run where this gate EXISTED, RAN, and passed.
//
// Every value below was read off the live Commercial estate and the two runs,
// not invented: `az containerapp revision list -n loom-console -g
// rg-csa-loom-admin-centralus`, deploy run 32225183031 and roll run
// 32225337320. The re-pin measured at 06:57:53Z; the gate queried at 07:14:52Z
// and printed "0 run(s) completed in that window" while revision 0000782 sat
// in the history between two revisions carrying the tag the deploy applied.
// ---------------------------------------------------------------------------

/** What the scheduled deploy re-applied on 2026-08-19. */
const AUG19_APPLIED = '83e7cab61e8c978de3352b21b05551e4bb85d7a6';
/** What roll 32225337320 shipped, and what was overwritten. */
const AUG19_ROLLED = '150d2937336415545a771fe12f0d7b2fba2093d8';
/** The moment the re-pin step recorded, verbatim from the run's env block. */
const AUG19_MEASURED_AT = '2026-08-19T06:57:53Z';

/**
 * `az containerapp revision list` projection, verbatim from the live estate AS
 * IT WAS PROJECTED THEN — no `trafficWeight`, because the gate did not ask for
 * one until #3798. Kept in exactly that shape, and used ONLY by the test that
 * asserts an unweighted payload now fails CLOSED. Every behavioural test below
 * uses AUG19_REVISIONS_WEIGHTED, which is the same three revisions as the
 * CURRENT projection returns them.
 *
 * 0000781 predates the measurement; 0000782 is the roll; 0000783 is the apply.
 */
const AUG19_REVISIONS = [
  { name: 'loom-console--0000781', createdTime: '2026-08-19T05:46:46+00:00', image: `acrloomk6mvh5sm6z7do.azurecr.io/loom-console:${AUG19_APPLIED}` },
  { name: 'loom-console--0000782', createdTime: '2026-08-19T07:04:56+00:00', image: `acrloomk6mvh5sm6z7do.azurecr.io/loom-console:${AUG19_ROLLED}` },
  { name: 'loom-console--0000783', createdTime: '2026-08-19T07:10:19+00:00', image: `acrloomk6mvh5sm6z7do.azurecr.io/loom-console:${AUG19_APPLIED}` },
];

/**
 * The live projection shape: `trafficWeight` alongside name/createdTime/image.
 *
 * The weights are not invented either. Measured on the same Container App on
 * 2026-08-21: 54 revisions, every one `active`, exactly ONE carrying weight 100
 * and all 53 others 0, with ingress traffic `[{latestRevision:true,weight:100}]`
 * — so "newest carries 100, the rest carry 0" is the shape this estate returns.
 */
const rev = (name, createdTime, tag, trafficWeight) => ({
  name, createdTime, trafficWeight,
  image: `acrloomk6mvh5sm6z7do.azurecr.io/loom-console:${tag}`,
});

/** The 2026-08-19 incident list as the NEW projection returns it. */
const AUG19_REVISIONS_WEIGHTED = [
  rev('loom-console--0000781', '2026-08-19T05:46:46+00:00', AUG19_APPLIED, 0),
  rev('loom-console--0000782', '2026-08-19T07:04:56+00:00', AUG19_ROLLED, 0),
  rev('loom-console--0000783', '2026-08-19T07:10:19+00:00', AUG19_APPLIED, 100),
];

// ---------------------------------------------------------------------------
// BEHAVIOURAL — I-FRESH (the re-pin immediately before the apply)
// ---------------------------------------------------------------------------

test('pinsFromEnv reads back exactly the LOOM_*_TAG pins a previous step exported', () => {
  const env = { LOOM_CONSOLE_TAG: STALE, LOOM_MCP_TAG: '0.80.0', LOOM_NOT_A_TAG: 'x', LOOM_UNITY_TAG: '  ' };
  const pins = pinsFromEnv(env);
  assert.equal(pins[CONSOLE_IMAGE_KEY], STALE);
  assert.equal(pins.mcp, '0.80.0');
  assert.ok(!('unity' in pins), 'a whitespace-only value is not a pin');
});

test('THE INCIDENT: a pin that went stale under a roll is detected and RE-PINNED, not applied', () => {
  const previous = { [CONSOLE_IMAGE_KEY]: STALE, mcp: '0.80.0', unity: '0.80.0' };
  const fresh = resolveRunningImageTags(estateAt(ROLLED));
  const v = decidePinRefresh({ deployAppsEnabled: 'true', previous, resolution: fresh });

  assert.equal(v.decision, 'proceed');
  assert.equal(v.comparison.moved.length, 1);
  assert.deepEqual(
    { repo: v.comparison.moved[0].repo, was: v.comparison.moved[0].was, now: v.comparison.moved[0].now },
    { repo: 'loom-console', was: STALE, now: ROLLED },
  );
  assert.equal(
    v.repin[CONSOLE_IMAGE_KEY],
    ROLLED,
    'the tag handed to the apply must be the one the estate is RUNNING. Applying the earlier ' +
      'measurement is what reverted PR #3665 nine minutes after it went live.',
  );
});

test('no drift -> the pins are re-emitted unchanged and the run says the PUT is a no-op', () => {
  const previous = { [CONSOLE_IMAGE_KEY]: ROLLED, mcp: '0.80.0', unity: '0.80.0' };
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous,
    resolution: resolveRunningImageTags(estateAt(ROLLED)),
  });
  assert.equal(v.decision, 'proceed');
  assert.equal(v.comparison.moved.length, 0);
  assert.equal(v.repin[CONSOLE_IMAGE_KEY], ROLLED);
  assert.match(v.reason, /no-op/);
});

test('an UNREADABLE estate REFUSES — it is not evidence that nothing moved', () => {
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: STALE },
    resolution: resolveRunningImageTags(null),
    readError: 'AuthorizationFailed',
  });
  assert.equal(v.decision, 'refuse');
  assert.match(v.reason, /UNKNOWN/);
  assert.match(v.reason, /AuthorizationFailed/, 'the refusal must carry what the control plane actually said');
  assert.deepEqual(v.repin, {}, 'a refusal must not also export pins');
});

test('a key that WAS pinned and is now digest-pinned is UNKNOWN, and UNKNOWN refuses', () => {
  const containers = [
    { name: 'loom-console', image: 'acr1.azurecr.io/loom-console@sha256:' + 'a'.repeat(64) },
  ];
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: STALE },
    resolution: resolveRunningImageTags(containers),
  });
  assert.equal(v.decision, 'refuse');
  assert.match(v.reason, /UNKNOWN is not "unchanged"/);
});

test('#4064: the pin-refresh landing inside the unity-pair roll window RE-PINS to the canonical, not refuses', () => {
  // The measured incident (deploy-fiab-commercial run 32819058867, step 27):
  // this run pinned unity, the data-plane roll moved loom-unity to a new tag,
  // and the fresh read landed 2s before iceberg-catalog followed. The old
  // repo-bucketing read "2 containers at 2 different tags" -> UNKNOWN ->
  // refuse, blocking a healthy estate. With the canonicalApp declaration the
  // pin follows loom-unity alone and the follower converges on the apply.
  const pinnedByThisRun = '4d4fd0b9';
  const rolledTo = '2456cebb';
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: ROLLED, unity: pinnedByThisRun },
    resolution: resolveRunningImageTags([
      ...estateAt(ROLLED).filter((c) => c.name !== 'loom-unity'),
      { name: 'loom-unity', image: `acr1.azurecr.io/loom-unity:${rolledTo}` },
      { name: 'iceberg-catalog', image: `acr1.azurecr.io/loom-unity:${pinnedByThisRun}` },
    ]),
  });
  assert.equal(v.decision, 'proceed', 'a follower one apply behind must not refuse the pin-refresh');
  assert.equal(v.repin.unity, rolledTo, 'the apply must carry the tag the CANONICAL app is running');
  assert.ok(
    v.comparison.moved.some((m) => m.repo === 'loom-unity' && m.was === pinnedByThisRun && m.now === rolledTo),
    'the move is reported, not silent',
  );
  assert.equal(v.comparison.unknown.length, 0);
});

test('an app that came up under the run is PINNED, so the param default is not written over it', () => {
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: ROLLED },
    resolution: resolveRunningImageTags(estateAt(ROLLED)),
  });
  assert.ok(v.comparison.appeared.some((a) => a.repo === 'loom-unity'));
  assert.equal(v.repin.unity, '0.80.0');
});

test('an app that VANISHED is reported but never refused — creating it is not a revert', () => {
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: ROLLED, mirroring: 'v0.1' },
    resolution: resolveRunningImageTags(estateAt(ROLLED)),
  });
  assert.equal(v.decision, 'proceed');
  assert.ok(v.comparison.vanished.some((x) => x.repo === 'loom-mirroring'));
});

test('deployAppsEnabled=false writes no image, so there is nothing to re-pin (and it says so)', () => {
  const v = decidePinRefresh({
    deployAppsEnabled: 'false',
    previous: { [CONSOLE_IMAGE_KEY]: STALE },
    resolution: resolveRunningImageTags(estateAt(ROLLED)),
  });
  assert.equal(v.decision, 'proceed');
  assert.deepEqual(v.repin, {});
  assert.match(v.reason, /no container image is written/);
});

test('comparePins on an unprobed resolution reports probed:false rather than "everything is fine"', () => {
  const c = comparePins({ [CONSOLE_IMAGE_KEY]: STALE }, resolveRunningImageTags(null));
  assert.equal(c.probed, false);
  assert.equal(c.moved.length, 0, 'no drift may be CLAIMED from a read that did not happen');
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — I-BEHIND (the post-apply estate-vs-roll comparison)
// ---------------------------------------------------------------------------

test('parseRollRunTitle reads the SHA out of the roll lane run-name contract', () => {
  assert.deepEqual(parseRollRunTitle(`roll ${ROLLED} (build-triggered)`), {
    tag: ROLLED, sha: ROLLED, trigger: 'build-triggered',
  });
  assert.deepEqual(parseRollRunTitle('roll latest (manual dispatch)'), {
    tag: 'latest', sha: null, trigger: 'manual dispatch',
  });
  assert.equal(parseRollRunTitle('deploy-fiab-commercial'), null);
  assert.equal(parseRollRunTitle(''), null);
});

test('a roll run that concluded SUCCESS with its roll job SKIPPED is NOT the last roll', () => {
  // Run 32006479915, measured: 8 seconds, gate succeeded, roll job skipped,
  // RUN conclusion `success`. Reading the run conclusion would name 66bb26e7 as
  // what the estate should be running and hide the revert entirely.
  const sel = selectLastConsoleRoll([
    {
      id: 32006479915, workflow: 'loom-roll-and-validate.yml',
      title: 'roll 66bb26e705a17796d639a9752990c6e70ab96c35 (build-triggered)',
      completedAt: '2026-08-17T07:35:30Z', jobConclusion: 'skipped',
    },
  ]);
  assert.equal(sel.status, 'none');
  assert.match(sel.reason, /none of them had a successful roll job/);
});

test('THE INCIDENT: the estate on the deploy-applied tag while a roll shipped a newer one is a REGRESSION', () => {
  const sel = selectLastConsoleRoll([
    {
      id: 32004219673, workflow: 'loom-roll-and-validate.yml',
      title: `roll ${ROLLED} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
    },
  ]);
  assert.equal(sel.status, 'found');
  assert.equal(sel.roll.sha, ROLLED);

  const v = decideEstateRegression({ appliedTag: STALE, estateTag: STALE, rollSelection: sel });
  assert.equal(
    v.verdict, 'regression',
    'this is the exact state of the live estate at 07:19:48 on 2026-08-17. A gate that passes here is a gate ' +
      'that cannot fail.',
  );
  assert.match(v.reason, /THE ESTATE WENT BACKWARDS/);
  assert.match(v.reason, new RegExp(ROLLED), 'the error must name the SHA that was overwritten');
  assert.match(v.reason, /THIS DEPLOY applied/, 'and must say the deploy is the one that did it');
});

// ---------------------------------------------------------------------------
// I-ESTATE — the revision history, which is the source that was available and
// unconsulted on the run this gate missed (#3676 reopened, 2026-08-19).
// ---------------------------------------------------------------------------

test('THE 2026-08-19 MISS: the estate\'s own revision history shows the overwrite the Actions API did not', () => {
  const sel = selectRevisionOverwrite(AUG19_REVISIONS_WEIGHTED, {
    measuredAt: AUG19_MEASURED_AT,
    appliedTag: AUG19_APPLIED,
  });
  assert.equal(
    sel.status, 'overwritten',
    'this is the live revision list at 07:14:52Z on 2026-08-19. Anything but `overwritten` here is a gate ' +
      'that cannot fail on the incident it was written for.',
  );
  assert.equal(sel.overwrittenTag, AUG19_ROLLED, 'the roll-forward target is read OFF THE ESTATE, not inferred');
  assert.match(sel.reason, /loom-console--0000782/, 'the reason must name the revision that was overwritten');
  assert.match(sel.reason, /loom-console--0000783/, 'and the revision that replaced it');
});

test('MUTATION CONTROL: with the revision evidence withheld, the very same state passes — which is what shipped', () => {
  // The Actions API population as this gate ACTUALLY received it at 07:14:52Z:
  // empty. Replaying the gate's own query today returns roll 32225337320, so
  // this fixture reproduces the miss, not a hypothetical.
  const rollSelection = selectLastConsoleRoll([]);
  const withoutRevisions = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection,
  });
  assert.equal(
    withoutRevisions.verdict, 'ok',
    'CONTROL: the pre-fix gate reported OK across the revert. If this ever stops being `ok`, the assertion below ' +
      'no longer proves the revision read is what moves the verdict.',
  );

  const withRevisions = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection,
    revisionSelection: selectRevisionOverwrite(AUG19_REVISIONS_WEIGHTED, {
      measuredAt: AUG19_MEASURED_AT,
      appliedTag: AUG19_APPLIED,
    }),
  });
  assert.equal(
    withRevisions.verdict, 'regression',
    'and WITH it, the same inputs go red. The revision read is the difference, not a coincidence of fixtures.',
  );
  assert.equal(withRevisions.rollForwardTo, AUG19_ROLLED);
  assert.match(withRevisions.reason, /ITS OWN REVISION HISTORY RECORDS IT/);
});

test('a roll that lands AFTER our apply AND TAKES TRAFFIC leaves the estate AHEAD — no false red', () => {
  const sel = selectRevisionOverwrite([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 0),
    rev('r2', '2026-08-19T07:20:00Z', AUG19_ROLLED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'ahead', 'the image being SERVED is not ours, so this apply left nothing behind');
  assert.match(sel.reason, /did not leave the estate behind/);
});

test('a transient revert that a later roll already repaired is AHEAD, not a red', () => {
  // roll -> our apply clobbers it -> the roll lane rolls again. The estate is
  // correct NOW; reddening here would be a gate crying wolf about a healed state.
  const sel = selectRevisionOverwrite([
    rev('r1', '2026-08-19T07:04:56Z', AUG19_ROLLED, 0),
    rev('r2', '2026-08-19T07:10:19Z', AUG19_APPLIED, 0),
    rev('r3', '2026-08-19T07:22:00Z', AUG19_ROLLED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'ahead');
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — WHAT IS SERVING, not what is NEWEST (#3798) — and WHO WROTE
// LAST, which is what makes an attribution a fact rather than an accusation.
//
// The gate read "the newest revision in the window" as "the live image". That
// is true on this estate TODAY — measured 2026-08-21: activeRevisionsMode
// Multiple, 54 revisions, 53 at trafficWeight 0 and exactly one at 100, ingress
// traffic [{latestRevision: true, weight: 100}] — but it is true because
// app-deployments.bicep pins `latestRevision: true`, i.e. because the feature
// that would break it (imperative traffic splitting from console-bluegreen-roll,
// 0-for-4) does not currently work.
// ---------------------------------------------------------------------------

test('selectServingRevision reads the SERVING revision off the traffic split', () => {
  const sel = selectServingRevision(AUG19_REVISIONS_WEIGHTED);
  assert.equal(sel.status, 'found');
  assert.equal(sel.tag, AUG19_APPLIED);
  assert.equal(sel.name, 'loom-console--0000783');
  assert.equal(sel.weight, 100);
});

test('selectServingRevision: a payload with NO weights is `unweighted` and SAYS the split was not read', () => {
  const sel = selectServingRevision(AUG19_REVISIONS);
  assert.equal(sel.status, 'unweighted', 'no weight anywhere is "I did not look", not "the newest one"');
  assert.match(sel.reason, /NOT read/, 'the fallback must be disclosed, never silently assumed (R7)');
});

test('selectServingRevision: every weight ZERO is UNKNOWN — an app serving nothing is not "the newest"', () => {
  const sel = selectServingRevision([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 0),
    rev('r2', '2026-08-19T07:10:00Z', AUG19_ROLLED, 0),
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /NO revision is taking/);
});

test('selectServingRevision: traffic split across two IMAGES is UNKNOWN, not a guess at one of them', () => {
  const sel = selectServingRevision([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 50),
    rev('r2', '2026-08-19T07:10:00Z', AUG19_ROLLED, 50),
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /split across 2 different images/);
});

test('selectServingRevision: a DIGEST-PINNED serving revision is UNKNOWN — a digest does not name a commit', () => {
  const sel = selectServingRevision([
    { name: 'r1', trafficWeight: 100, image: 'acr1.azurecr.io/loom-console@sha256:abc' },
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /digest-pinned/);
});

test('selectServingRevision: two revisions of the SAME image splitting traffic is still one answer', () => {
  const sel = selectServingRevision([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_ROLLED, 40),
    rev('r2', '2026-08-19T07:10:00Z', AUG19_ROLLED, 60),
  ]);
  assert.equal(sel.status, 'found');
  assert.equal(sel.tag, AUG19_ROLLED);
  assert.equal(sel.weight, 60, 'the heaviest revision names it, and both carry the same image anyway');
});

test('THE #3798 FALSE GREEN: a NEWER revision at weight 0 while our tag serves 100 is a FAILING verdict, not `ahead`', () => {
  // Blue-green starts working. The roll creates revision N+1 carrying the new
  // tag at weight 0; the deploy's revision keeps 100% of the traffic. Recency
  // says "the newest is not ours, so we left nothing behind" — about an estate
  // serving the deploy's stale image. That green is the defect.
  //
  // It is NOT, however, an OVERWRITE by this apply: our revision came FIRST.
  // Calling it `overwritten` would attribute to this run a write it did not
  // make, and — with the auto-heal wired to that verdict — would dispatch a
  // roll at an image console-bluegreen-roll.yml may still be health-gating at
  // weight 0. So the honest verdict is `drifted`: red, loud, no direction.
  const revisions = [
    rev('loom-console--0000783', '2026-08-19T07:10:19+00:00', AUG19_APPLIED, 100),
    rev('loom-console--0000784', '2026-08-19T07:20:00+00:00', AUG19_ROLLED, 0),
  ];
  const sel = selectRevisionOverwrite(revisions, {
    measuredAt: AUG19_MEASURED_AT,
    appliedTag: AUG19_APPLIED,
  });
  assert.equal(sel.status, 'drifted', `expected a failing, non-attributing verdict; got ${sel.status}: ${sel.reason}`);
  assert.equal(sel.liveTag, AUG19_APPLIED, 'the live image comes from the split, not from recency');
  assert.equal(sel.liveFrom, 'traffic');
  assert.ok(!('overwrittenTag' in sel), 'a state this apply did not cause must name no roll-forward target');
  assert.match(sel.reason, /NO DIRECTION IS BEING CLAIMED/);

  const verdict = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_ROLLED, // the app template followed the later write
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: sel,
  });
  assert.equal(verdict.verdict, 'drifted', 'and the whole gate fails on it');
  assert.ok(!verdict.rollForwardTo, 'with nothing for the auto-heal step to dispatch');
});

test('#3798 + blame: the SAME two revisions in the OTHER order are a regression, and DO name a target', () => {
  // Identical images, identical weights — only the creation order differs. This
  // is the discriminator: `overwritten` is claimed exactly when OUR revision
  // came after the competing one, which is the one case attribution is a fact.
  const sel = selectRevisionOverwrite([
    rev('loom-console--0000783', '2026-08-19T07:10:19+00:00', AUG19_ROLLED, 0),
    rev('loom-console--0000784', '2026-08-19T07:20:00+00:00', AUG19_APPLIED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'overwritten');
  assert.equal(sel.overwrittenTag, AUG19_ROLLED);
  const verdict = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: sel,
  });
  assert.equal(verdict.verdict, 'regression');
  assert.equal(verdict.rollForwardTo, AUG19_ROLLED);
});

test('BLAME: our tag is live but we wrote NOTHING in this window -> drifted, never an accusation', () => {
  // Traffic sits on a revision created before the measurement; the only thing
  // in the window is somebody else's unserved write. This apply cannot have
  // displaced it — it did not write at all.
  const sel = selectRevisionOverwrite([
    rev('loom-console--0000780', '2026-08-19T05:00:00+00:00', AUG19_APPLIED, 100),
    rev('loom-console--0000784', '2026-08-19T07:20:00+00:00', AUG19_ROLLED, 0),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'drifted');
  assert.match(sel.reason, /NO revision carrying this deploy's tag was created in this window/);
});

test('MUTATION CONTROL for #3798: the SAME list with trafficWeight stripped fails CLOSED', () => {
  const revisions = [
    rev('loom-console--0000783', '2026-08-19T07:10:19+00:00', AUG19_APPLIED, 100),
    rev('loom-console--0000784', '2026-08-19T07:20:00+00:00', AUG19_ROLLED, 0),
  ].map(({ trafficWeight, ...r }) => r); // eslint-disable-line no-unused-vars
  const sel = selectRevisionOverwrite(revisions, {
    measuredAt: AUG19_MEASURED_AT,
    appliedTag: AUG19_APPLIED,
  });
  assert.equal(
    sel.status, 'unknown',
    'CONTROL: without the weights "what is serving" is not established, and this gate does not read it off ' +
      'recency instead. The pre-change binary returned `ahead` (RC=0) on this exact payload — that is the false ' +
      'green — so the fallback is not a safe default, it IS the defect.',
  );
  assert.match(sel.reason, /carries a trafficWeight/);
  assert.match(sel.reason, /NOT read off/);
});

test('#3798 does not change TODAY\'s verdicts: the incident is still `overwritten` with the weights present', () => {
  const sel = selectRevisionOverwrite(AUG19_REVISIONS_WEIGHTED, {
    measuredAt: AUG19_MEASURED_AT,
    appliedTag: AUG19_APPLIED,
  });
  assert.equal(sel.status, 'overwritten');
  assert.equal(sel.overwrittenTag, AUG19_ROLLED);
  assert.equal(sel.liveFrom, 'traffic');
});

test('#3798 does not change TODAY\'s verdicts: a healthy roll after the apply is still `ahead`', () => {
  const sel = selectRevisionOverwrite([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 0),
    rev('r2', '2026-08-19T07:20:00Z', AUG19_ROLLED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'ahead');
  assert.equal(sel.liveTag, AUG19_ROLLED);
});

test('#3798 does not change TODAY\'s verdicts: an idempotent apply is still `none`', () => {
  const sel = selectRevisionOverwrite([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 0),
    rev('r2', '2026-08-19T07:20:00Z', AUG19_APPLIED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'none');
});

test('a serving read that is UNKNOWN fails the WHOLE verdict closed, even with a clean Actions API', () => {
  const sel = selectRevisionOverwrite([
    rev('r1', '2026-08-19T07:00:00Z', AUG19_APPLIED, 50),
    rev('r2', '2026-08-19T07:20:00Z', AUG19_ROLLED, 50),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  const verdict = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: sel,
  });
  assert.equal(verdict.verdict, 'unknown', 'an unestablished live image must never be spent as "nothing happened"');
});

test('R7: the verdict names the SERVING image when it disagrees with the app template', () => {
  // `az containerapp show` returns the TEMPLATE image — the last write. Under a
  // weight-0 write that is the other lane's tag while the estate serves ours,
  // and a message naming only the template would assert the wrong live image.
  const sel = selectRevisionOverwrite([
    rev('loom-console--0000783', '2026-08-19T07:10:19+00:00', AUG19_APPLIED, 100),
    rev('loom-console--0000784', '2026-08-19T07:20:00+00:00', AUG19_ROLLED, 0),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  const verdict = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_ROLLED, // the template moved; the traffic did not
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: sel,
  });
  assert.equal(verdict.verdict, 'drifted');
  assert.match(verdict.reason, /is SERVING '/, 'it must say what is SERVING');
  assert.match(verdict.reason, /template names '/, 'and disclose that the template says something else');
});

test('a window with nothing but our own tag is `none` — an idempotent apply is not a revert', () => {
  const sel = selectRevisionOverwrite([
    rev('r0', '2026-08-19T05:46:46Z', AUG19_ROLLED, 0),
    rev('r1', '2026-08-19T07:10:19Z', AUG19_APPLIED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'none', 'r0 is BEFORE the measurement, so it is outside the window by construction');
});

test('no revision created in the window at all is `none`, and says why', () => {
  const sel = selectRevisionOverwrite(AUG19_REVISIONS_WEIGHTED.slice(0, 1), {
    measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED,
  });
  assert.equal(sel.status, 'none');
  assert.match(sel.reason, /no loom-console revision was created at or after/);
});

test('the window bound is INCLUSIVE — a revision in the measurement second is not silently outside', () => {
  const sel = selectRevisionOverwrite([
    rev('r1', AUG19_MEASURED_AT, AUG19_ROLLED, 0),
    rev('r2', '2026-08-19T07:10:19Z', AUG19_APPLIED, 100),
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'overwritten', 'measured_at has second resolution; an exclusive bound would hide this');
  assert.equal(sel.overwrittenTag, AUG19_ROLLED);
});

test('an UNREADABLE revision history is UNKNOWN, never "nothing happened"', () => {
  const sel = selectRevisionOverwrite(null, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /could not look/);
});

test('a revision list that is not an array is UNKNOWN, not an empty history', () => {
  const sel = selectRevisionOverwrite({ error: 'nope' }, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /changed shape/);
});

test('NIT-3 FLIP: the incident payload with trafficWeight NULLED must not go green — it fails CLOSED', () => {
  // The whole state is identical to THE 2026-08-19 MISS except that every
  // `trafficWeight` is absent. The first draft of #3798 fell back to recency
  // here and produced `ahead`, which the Actions-API `none` then rendered as a
  // green OK — with nothing in the log saying a fallback had happened, because
  // the OK message on that path never interpolates the revision reason. So the
  // "disclosed fallback" was not disclosed, and the safeguard was the defect.
  const sel = selectRevisionOverwrite(AUG19_REVISIONS, {
    measuredAt: AUG19_MEASURED_AT,
    appliedTag: AUG19_APPLIED,
  });
  assert.equal(sel.status, 'unknown', `an unweighted payload establishes no live image; got ${sel.status}`);

  const verdict = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll([]), // the empty listing, as on the night
    revisionSelection: sel,
  });
  assert.equal(
    verdict.verdict, 'unknown',
    'and a quiet Actions API must not turn that into OK — this is the exact flip that made the fallback unsafe',
  );
});

test('NIT-3 FLIP, through the real CLI: unweighted revisions exit 1 and request no heal', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', `acrloom.azurecr.io/loom-console:${AUG19_APPLIED}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
      '--heal-request', 'heal.txt',
    ],
    { files: { 'rolls.json': [], 'revs.json': AUG19_REVISIONS } },
  );
  assert.equal(r.code, 1, 'the pre-fix code exited 0 on this exact input');
  assert.match(r.logs, /UNKNOWN, which fails closed/);
  assert.match(r.logs, /carries a trafficWeight/, 'and it names the missing field rather than failing vaguely');
  assert.ok(!('heal.txt' in r.written));
});

test('CLI serving-tag: an UNWEIGHTED payload is not "the newest one" either — exit 1', () => {
  const r = runCli(['serving-tag', '--revisions', 'revs.json', '--out', 'serving.txt'], {
    files: { 'revs.json': AUG19_REVISIONS },
  });
  assert.equal(r.code, 1, 'both callers of selectServingRevision must fail closed on the same status');
  assert.equal(r.written['serving.txt'], '');
});

test('an unbounded window (no measured-at) is UNKNOWN — it proves nothing either way', () => {
  const sel = selectRevisionOverwrite(AUG19_REVISIONS, { measuredAt: '', appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /cannot be bounded/);
});

test('a revision that cannot be PLACED in time is UNKNOWN, never "outside the window"', () => {
  const sel = selectRevisionOverwrite([
    { name: 'r1', createdTime: null, image: `acr1.azurecr.io/loom-console:${AUG19_ROLLED}` },
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /cannot be placed inside or outside/);
});

test('a DIGEST-PINNED revision inside the window is UNKNOWN — a digest does not name a commit', () => {
  const sel = selectRevisionOverwrite([
    { name: 'r1', createdTime: '2026-08-19T07:04:56Z', image: 'acr1.azurecr.io/loom-console@sha256:abc123' },
    { name: 'r2', createdTime: '2026-08-19T07:10:19Z', image: `acr1.azurecr.io/loom-console:${AUG19_APPLIED}` },
  ], { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED });
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /digest-pinned/);
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — an unreadable SECOND source must not discard a definite FIRST
// one (#3797). Both paths exit 1, so nothing unsafe ever shipped; what the
// early return threw away was the operator's next action — the roll-forward
// SHA — on the one run where a second, independent source HAD answered.
// ---------------------------------------------------------------------------

/** The real incident, seen through the Actions API alone. */
const AUG19_ROLL_RUNS = [{
  id: 32225337320,
  workflow: 'loom-roll-and-validate.yml',
  title: `roll ${AUG19_ROLLED} (build-triggered)`,
  completedAt: '2026-08-19T07:11:02Z',
  jobCompletedAt: '2026-08-19T07:10:44Z',
  jobConclusion: 'success',
}];

test('#3797: a definite Actions-API regression SURVIVES an unreadable revision history, with its SHA', () => {
  const v = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll(AUG19_ROLL_RUNS),
    revisionSelection: selectRevisionOverwrite(null, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED }),
  });
  assert.equal(v.verdict, 'regression', 'the regression was ESTABLISHED by a source that answered; losing it loses the remediation');
  assert.equal(v.rollForwardTo, AUG19_ROLLED, 'and the roll-forward SHA must survive with it');
  assert.match(v.reason, /THE ESTATE WENT BACKWARDS/);
  assert.match(
    v.reason, /could NOT be used on this run/,
    'the failed revision read is NAMED, not dropped — absence of one source is stated (deploy-integrity R7)',
  );
});

test('MUTATION CONTROL for #3797: the same unreadable history with a CLEAN Actions API stays UNKNOWN', () => {
  const v = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: selectRevisionOverwrite(null, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED }),
  });
  assert.equal(
    v.verdict, 'unknown',
    'CONTROL: only a definite REGRESSION may survive the unreadable read. If an `ok` could too, an unreadable ' +
      'estate would be laundered green by a quiet Actions API — the exact collapse #3676 turns on.',
  );
});

// ---------------------------------------------------------------------------
// ESTATE-WIDE (#3676) — the population, the roll-up, and the dispatch plan.
//
// These three functions are what turn a one-app gate into a twenty-app one, so
// each is tested on the states the workflow cannot cheaply reproduce: an
// unreadable list, an app nothing is running yet, an app no lane can roll.
// ---------------------------------------------------------------------------

const listAt = (pairs) => pairs.map(([name, repo, tag]) => ({ name, image: `acr1.azurecr.io/${repo}:${tag}` }));

test('selectWatchedApps derives the population from the PINS x the live list, not from a hand-kept table', () => {
  const sel = selectWatchedApps({
    containers: listAt([
      ['loom-console', 'loom-console', ROLLED],
      ['loom-mirroring', 'loom-mirroring', '0.80.0'],
      ['loom-mcp', 'loom-mcp', '0.80.0'],
    ]),
    pinned: { console: ROLLED, mirroring: '0.80.0' },
  });
  assert.equal(sel.status, 'ok');
  assert.deepEqual(sel.apps.map((a) => a.app), ['loom-console', 'loom-mirroring']);
  assert.deepEqual(
    sel.unwatched.map((u) => u.app), ['loom-mcp'],
    'an app running a repository this run pinned nothing for is REPORTED out of scope, never dropped silently',
  );
});

test('selectWatchedApps: an UNREADABLE list is UNKNOWN — it is not an estate with no apps in it', () => {
  for (const bad of [null, undefined, 'not json', { name: 'x' }]) {
    const sel = selectWatchedApps({ containers: bad, pinned: { console: ROLLED } });
    assert.equal(sel.status, 'unknown', `containers=${JSON.stringify(bad)} must be UNKNOWN`);
    assert.deepEqual(sel.apps, [], 'and it must compare nothing rather than compare an invented empty population');
    assert.match(sel.reason, /could not be read as a JSON array/);
  }
});

test('selectWatchedApps: a pinned repo nothing is running yet is CREATED, not compared', () => {
  // The apply WRITES this tag, but writing it creates the app. A creation
  // cannot have overwritten another writer, so folding it into `apps` would
  // manufacture an UNKNOWN every time a new app lands.
  const sel = selectWatchedApps({
    containers: listAt([['loom-console', 'loom-console', ROLLED]]),
    pinned: { console: ROLLED, duckdb: '0.1.0' },
  });
  assert.equal(sel.status, 'ok');
  assert.deepEqual(sel.apps.map((a) => a.app), ['loom-console']);
  assert.deepEqual(sel.created.map((c) => c.repo), ['loom-duckdb']);
});

test('decideEstateRegressionAll: precedence is regression > drifted > unknown > ok, so the SHA is never buried', () => {
  const all = decideEstateRegressionAll([
    { app: 'loom-console', verdict: 'unknown', reason: 'u' },
    { app: 'loom-mirroring', verdict: 'regression', reason: 'r', rollForwardTo: AUG19_ROLLED },
  ]);
  assert.equal(
    all.verdict, 'regression',
    'all four failing states exit 1 identically; what differs is the NEXT ACTION. Letting an unrelated app\'s ' +
      'unknown outrank a regression throws away the only verdict that carries a roll-forward SHA.',
  );
  assert.deepEqual(all.failing.map((f) => f.app).sort(), ['loom-console', 'loom-mirroring'],
    'and every failing app is still carried out — the headline must not hide the others');
});

test('decideEstateRegressionAll: ALL ok is ok, and an EMPTY population says so rather than implying health', () => {
  const ok = decideEstateRegressionAll([
    { app: 'loom-console', verdict: 'ok', reason: 'o' },
    { app: 'loom-mirroring', verdict: 'ok', reason: 'o' },
  ]);
  assert.equal(ok.verdict, 'ok');
  assert.deepEqual(ok.failing, []);
  const none = decideEstateRegressionAll([]);
  assert.equal(none.verdict, 'ok');
  assert.match(none.reason, /\S/, 'an empty comparison must still SAY it compared nothing');
});

test('buildHealRequests routes each app to the lane that can actually roll IT — console vs data plane', () => {
  const reqs = buildHealRequests([
    { app: 'loom-console', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
    { app: 'loom-unity', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
  ]);
  const byWf = Object.fromEntries(reqs.map((r) => [r.workflow, r]));
  assert.equal(byWf['loom-roll-and-validate.yml'].kind, 'console');
  assert.deepEqual(byWf['loom-roll-and-validate.yml'].apps, ['loom-console']);
  assert.equal(byWf['loom-dataplane-roll.yml'].kind, 'dataplane');
  assert.deepEqual(byWf['loom-dataplane-roll.yml'].apps, ['loom-unity']);
  for (const r of reqs) assert.equal(r.sha, AUG19_ROLLED);
});

test('buildHealRequests: an app with NO lane gets workflow:null and a stated reason — never a mis-aimed dispatch', () => {
  const [req] = buildHealRequests([
    { app: 'loom-mirroring', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
  ]);
  assert.equal(
    req.workflow, null,
    'loom-roll-and-validate hard-codes APP_NAME: loom-console. Dispatching it for loom-mirroring would roll the ' +
      'CONSOLE and report a healed estate — a false receipt is worse than an admitted gap.',
  );
  assert.match(req.why, /NO automated roll lane exists/);
  assert.deepEqual(req.apps, ['loom-mirroring']);
});

test('buildHealRequests: only a definite regression carrying a 40-hex SHA may ever reach a dispatch', () => {
  const reqs = buildHealRequests([
    { app: 'loom-console', verdict: 'ok', rollForwardTo: AUG19_ROLLED },
    { app: 'loom-unity', verdict: 'drifted', rollForwardTo: AUG19_ROLLED },
    { app: 'loom-trino', verdict: 'unknown', rollForwardTo: AUG19_ROLLED },
    { app: 'iceberg-catalog', verdict: 'regression', rollForwardTo: 'latest' },
  ]);
  assert.deepEqual(
    reqs, [],
    'a floating tag cannot be validated against a build marker (#2963), and a non-regression verdict names no ' +
      'direction — rolling to a guessed SHA could move a HEALTHY estate backwards',
  );
});

test('buildHealRequests groups apps that share one lane AND one SHA into a SINGLE dispatch', () => {
  // loom-unity and loom-trino are rolled by the same lane, which takes a comma
  // list. Two dispatches would race each other on the same Container Apps.
  const reqs = buildHealRequests([
    { app: 'loom-unity', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
    { app: 'loom-trino', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
  ]);
  assert.equal(reqs.length, 1, JSON.stringify(reqs));
  assert.deepEqual(reqs[0].apps, ['loom-trino', 'loom-unity']);
  assert.equal(reqs[0].boundary, 'commercial', 'the boundary travels with the request — the sovereign lanes reuse this (#3683)');
});

test('buildHealRequests: the SAME lane at DIFFERENT SHAs stays two dispatches, never one merged guess', () => {
  const reqs = buildHealRequests([
    { app: 'loom-unity', verdict: 'regression', rollForwardTo: AUG19_ROLLED },
    { app: 'loom-trino', verdict: 'regression', rollForwardTo: ROLLED },
  ]);
  assert.equal(reqs.length, 2, `two SHAs cannot be collapsed into one roll: ${JSON.stringify(reqs)}`);
});

test('MUTATION CONTROL for #3797: a DRIFTED Actions verdict does not survive it either — no direction is claimed', () => {
  const v = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: 'ffffffffffffffffffffffffffffffffffffffff', // neither the roll nor ours
    rollSelection: selectLastConsoleRoll(AUG19_ROLL_RUNS),
    revisionSelection: selectRevisionOverwrite(null, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED }),
  });
  assert.equal(v.verdict, 'unknown', 'drifted names no rollback target, so promoting it here would name one anyway');
});

test('revision UNKNOWN fails the whole verdict closed, even when the Actions API is happy', () => {
  const v = decideEstateRegression({
    appliedTag: AUG19_APPLIED,
    estateTag: AUG19_APPLIED,
    rollSelection: selectLastConsoleRoll([]),
    revisionSelection: selectRevisionOverwrite(null, { measuredAt: AUG19_MEASURED_AT, appliedTag: AUG19_APPLIED }),
  });
  assert.equal(v.verdict, 'unknown', 'an Actions-API "nothing to see" must not launder an unreadable estate');
});

test('the revision read is STRICTLY ADDITIVE — it cannot turn an Actions-API regression green', () => {
  const rollSelection = selectLastConsoleRoll([
    {
      id: 1, workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
    },
  ]);
  // The revision source sees a clean window (it was told a different applied
  // tag than the estate is running), yet the Actions comparison still fails.
  const v = decideEstateRegression({
    appliedTag: STALE,
    estateTag: STALE,
    rollSelection,
    revisionSelection: { status: 'none', reason: 'nothing in this window.' },
  });
  assert.equal(v.verdict, 'regression', 'the pre-existing comparison must keep its teeth');
});

test('R7: the Actions-API "none" verdict no longer asserts a fact about the ESTATE', () => {
  const sel = selectLastConsoleRoll([]);
  assert.equal(sel.status, 'none');
  assert.match(
    sel.reason, /Actions API listed/,
    'the claim must be scoped to what was actually read — a listing — not to what the estate did',
  );
  assert.doesNotMatch(
    sel.reason, /nothing this deploy wrote could have overwritten a newer image\.$/,
    'the old wording asserted an estate-wide fact from an API listing, and that sentence was FALSE on 2026-08-19',
  );
});

test('the estate ON the last roll SHA passes', () => {  const sel = selectLastConsoleRoll([
    {
      id: 1, workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
    },
  ]);
  const v = decideEstateRegression({ appliedTag: ROLLED, estateTag: ROLLED, rollSelection: sel });
  assert.equal(v.verdict, 'ok');
});

test('no roll finished in the window -> ok (nothing could have been overwritten)', () => {
  const v = decideEstateRegression({
    appliedTag: STALE, estateTag: STALE, rollSelection: selectLastConsoleRoll([]),
  });
  assert.equal(v.verdict, 'ok');
});

test('an UNREADABLE running image is UNKNOWN, and UNKNOWN is not a pass', () => {
  const v = decideEstateRegression({
    appliedTag: STALE,
    estateTag: null,
    estateReadError: 'ResourceNotFound',
    rollSelection: selectLastConsoleRoll([]),
  });
  assert.equal(v.verdict, 'unknown');
  assert.match(v.reason, /ResourceNotFound/);
  assert.match(v.reason, /equally not established that it did not/);
});

test('an UNREADABLE roll history is UNKNOWN even when the estate reads fine', () => {
  const v = decideEstateRegression({
    appliedTag: STALE, estateTag: STALE, rollSelection: selectLastConsoleRoll(null),
  });
  assert.equal(v.verdict, 'unknown');
});

test('ONE run whose jobs could not be read poisons the whole selection (fail closed)', () => {
  const sel = selectLastConsoleRoll([
    {
      id: 1, workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
    },
    {
      id: 2, workflow: 'loom-roll-and-validate.yml', title: 'roll 66bb26e705a17796d639a9752990c6e70ab96c35 (build-triggered)',
      completedAt: '2026-08-17T07:35:30Z', jobConclusion: null,
    },
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /could not be read/);
});

test('a floating-tag roll (`latest`) is UNKNOWN, never compared as if it were a SHA', () => {
  const sel = selectLastConsoleRoll([
    {
      id: 3, workflow: 'loom-roll-and-validate.yml', title: 'roll latest (manual dispatch)',
      completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
    },
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /floating tag/);
});

test('full-app-deploy-commercial is in the population, keyed off head_sha, so it is not a false RED', () => {
  const OTHER = '184e5ed3'.padEnd(40, '0');
  const sel = selectLastConsoleRoll([
    {
      id: 4, workflow: 'loom-roll-and-validate.yml', title: `roll ${STALE} (build-triggered)`,
      completedAt: '2026-08-17T07:00:00Z', jobConclusion: 'success',
    },
    {
      id: 5, workflow: 'full-app-deploy-commercial.yml', title: 'full-app-deploy-commercial',
      headSha: OTHER, completedAt: '2026-08-17T07:20:00Z', jobConclusion: 'success',
    },
  ]);
  assert.equal(sel.status, 'found');
  assert.equal(sel.roll.sha, OTHER, 'the LATEST writer decides, whichever lane it was');
  assert.equal(decideEstateRegression({ appliedTag: OTHER, estateTag: OTHER, rollSelection: sel }).verdict, 'ok');
});

test('a writer this file does not know about is UNKNOWN, not a pass', () => {
  const sel = selectLastConsoleRoll([
    { id: 6, workflow: 'some-other-lane.yml', title: 'x', completedAt: '2026-08-17T07:20:00Z', jobConclusion: 'success' },
  ]);
  assert.equal(sel.status, 'unknown');
  assert.match(sel.reason, /CONSOLE_ROLL_SOURCES/);
});

test('a run that applied NO console tag cannot have regressed, and says why', () => {
  const v = decideEstateRegression({ appliedTag: '', estateTag: STALE, rollSelection: selectLastConsoleRoll(null) });
  assert.equal(v.verdict, 'ok');
  assert.match(v.reason, /applied no loom-console image tag/);
});

test('an unattributable estate tag is DRIFTED, not "went backwards", and names no rollback target', () => {
  // The realistic producer: a roll whose `az containerapp update` landed after
  // the apply but whose RUN has not completed, so it is not in the population.
  // The estate is then AHEAD. Calling that a regression and printing "roll to
  // <last completed roll>" would move a healthy estate BACKWARDS — the gate
  // causing the defect it exists to catch.
  const sel = selectLastConsoleRoll([
    {
      id: 7, workflow: 'loom-roll-and-validate.yml', title: `roll ${STALE} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobCompletedAt: '2026-08-17T07:10:44Z', jobConclusion: 'success',
    },
  ]);
  const v = decideEstateRegression({ appliedTag: 'aaaa'.padEnd(40, '0'), estateTag: ROLLED, rollSelection: sel });
  assert.equal(v.verdict, 'drifted');
  assert.doesNotMatch(v.reason, /WENT BACKWARDS/, 'no direction may be asserted for a state it cannot attribute');
  assert.match(v.reason, /NO DIRECTION IS BEING CLAIMED/);
  assert.equal(v.rollForwardTo, undefined, 'a drifted verdict must not carry a rollback target');
});

test('the CLI prints a rollback target ONLY for an attributable regression', () => {
  const rolls = [{
    id: 8, workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
    completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
  }];
  // A window the REVISION source reads as clean, so this test still exercises
  // the Actions-API attribution path it was written for rather than the new one.
  const revs = [rev('r1', '2026-08-17T07:19:48Z', STALE, 100)];
  const regression = runCli(
    ['assert-estate-not-behind-roll', '--applied-tag', STALE, '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acr.azurecr.io/loom-console:${STALE}`, '--rolls', 'r.json', '--revisions', 'v.json'],
    { files: { 'r.json': rolls, 'v.json': revs } },
  );
  assert.equal(regression.code, 1);
  assert.match(regression.logs, new RegExp(`image_tag=${ROLLED}`),
    'an attributable regression names the exact SHA to roll forward to');

  const drifted = runCli(
    ['assert-estate-not-behind-roll', '--applied-tag', STALE, '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acr.azurecr.io/loom-console:${'c'.repeat(40)}`, '--rolls', 'r.json', '--revisions', 'v.json'],
    { files: { 'r.json': rolls, 'v.json': revs } },
  );
  assert.equal(drifted.code, 1, 'drift still fails closed');
  assert.match(drifted.logs, /ESTATE DRIFT/);
  assert.doesNotMatch(drifted.logs, /image_tag=/,
    'drift must name NO rollback target — the estate may be ahead, and rolling to the last completed roll ' +
      'would move it backwards');
});

test('selectLastConsoleRoll orders by the JOB completion, not the run finishing', () => {
  // On the incident night the roll's image write and its run completion were
  // 4m45s apart (update 07:10:44, run done 07:15:30). Ordering by the run can
  // therefore name the wrong "latest" when two writers finish close together.
  const sel = selectLastConsoleRoll([
    {
      id: 'wrote-last', workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
      completedAt: '2026-08-17T07:15:30Z', jobCompletedAt: '2026-08-17T07:14:00Z', jobConclusion: 'success',
    },
    {
      id: 'finished-last', workflow: 'loom-roll-and-validate.yml', title: `roll ${STALE} (build-triggered)`,
      completedAt: '2026-08-17T07:16:00Z', jobCompletedAt: '2026-08-17T07:10:44Z', jobConclusion: 'success',
    },
  ]);
  assert.equal(sel.status, 'found');
  assert.equal(sel.roll.id, 'wrote-last',
    'the run that finished last is not necessarily the one that WROTE last');
});

test('selectLastConsoleRoll falls back to the run time when no job time is supplied', () => {
  const sel = selectLastConsoleRoll([
    { id: 'a', workflow: 'loom-roll-and-validate.yml', title: `roll ${STALE} (build-triggered)`, completedAt: '2026-08-17T07:00:00Z', jobConclusion: 'success' },
    { id: 'b', workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`, completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success' },
  ]);
  assert.equal(sel.roll.id, 'b', 'a caller that cannot supply the job time must still get an answer');
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — the REAL CLI, driven end to end through files
// ---------------------------------------------------------------------------

/** Drive cliMain with a temp dir, capturing everything it would write. */
function runCli(argv, { env = {}, files = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roll-race-'));
  try {
    const paths = {};
    for (const [name, body] of Object.entries(files)) {
      paths[name] = join(dir, name);
      writeFileSync(paths[name], typeof body === 'string' ? body : JSON.stringify(body));
    }
    const logs = [];
    const envLines = [];
    const outLines = [];
    /** path -> contents, for the files the CLI writes rather than appends. */
    const written = {};
    const resolved = argv.map((a) => (paths[a] ? paths[a] : a));
    const code = cliMain(resolved, {
      readFile: (p) => readFileSync(p, 'utf8'),
      writeFile: (p, body) => { written[p] = body; },
      writeEnv: (l) => envLines.push(l),
      writeOutput: (l) => outLines.push(l),
      log: (s) => logs.push(s),
      env,
    });
    return { code, logs: logs.join('\n'), envLines, outLines, written };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('CLI pin-refresh: the incident state exports the RUNNING tag to $GITHUB_ENV', () => {
  const r = runCli(
    ['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'],
    {
      // The environment a real run carries: reconcile-resolve.mjs exported a
      // pin for every app it found running, and only the console has moved.
      env: { LOOM_CONSOLE_TAG: STALE, LOOM_MCP_TAG: '0.80.0', LOOM_UNITY_TAG: '0.80.0' },
      files: { 'c.json': estateAt(ROLLED) },
    },
  );
  assert.equal(r.code, 0);
  assert.ok(
    r.envLines.includes(`LOOM_CONSOLE_TAG=${ROLLED}`),
    `expected a re-pin to ${ROLLED}; got ${JSON.stringify(r.envLines)}`,
  );
  assert.ok(
    r.envLines.includes('LOOM_MCP_TAG=0.80.0'),
    'every pin is re-emitted, not only the moved one — a later $GITHUB_ENV write is what the apply reads',
  );
  assert.ok(r.outLines.includes(`console_tag=${ROLLED}`));
  assert.ok(
    r.outLines.includes('drift_count=1'),
    `exactly one image moved; got ${JSON.stringify(r.outLines)}`,
  );
  assert.match(r.logs, /::warning::\[pin-refresh\] MOVED loom-console/);
});

// ---------------------------------------------------------------------------
// #4240 — the follower note has to reach a LOG, not merely a return value.
// pin-refresh is the live consumer (deploy-fiab-commercial step 27, and the
// same command on the GCC-High / IL5 lanes), so the CLI is where it is proven.
// The control arm below is what makes the assertion falsifiable: same command,
// same env, follower converged, and the ONLY difference must be the note.
// ---------------------------------------------------------------------------

/** The unity pair mid-roll, alongside the rest of the estate. */
const estateWithFollowerAt = (icebergTag) => [
  ...estateAt(ROLLED).filter((c) => c.name !== 'loom-unity'),
  { name: 'loom-unity', image: `acr1.azurecr.io/loom-unity:${ROLLED}` },
  { name: 'iceberg-catalog', image: `acr1.azurecr.io/loom-unity:${icebergTag}` },
];

const PIN_ENV = { LOOM_CONSOLE_TAG: ROLLED, LOOM_MCP_TAG: '0.80.0', LOOM_UNITY_TAG: ROLLED };

test('#4240 CLI pin-refresh: a follower off the canonical tag LOGS a FOLLOWER note, and the run still proceeds', () => {
  const r = runCli(
    ['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'],
    { env: PIN_ENV, files: { 'c.json': estateWithFollowerAt('0.80.0') } },
  );
  assert.equal(r.code, 0, 'an observation must never change the exit code');
  assert.match(r.logs, /::notice::\[pin-refresh\] FOLLOWER /, 'the divergence must reach the run log');
  assert.match(r.logs, /iceberg-catalog runs loom-unity:0\.80\.0/, 'naming the app and the ref it actually runs');
  assert.ok(
    r.envLines.includes(`LOOM_UNITY_TAG=${ROLLED}`),
    `the pin still follows the canonical; got ${JSON.stringify(r.envLines)}`,
  );
});

test('#4240 CONTROL CLI: the SAME command with the follower CONVERGED logs no FOLLOWER line, and everything else matches', () => {
  const diverged = runCli(
    ['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'],
    { env: PIN_ENV, files: { 'c.json': estateWithFollowerAt('0.80.0') } },
  );
  const converged = runCli(
    ['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'],
    { env: PIN_ENV, files: { 'c.json': estateWithFollowerAt(ROLLED) } },
  );
  assert.doesNotMatch(converged.logs, /FOLLOWER/, 'a converged pair must produce no note at all');
  assert.equal(converged.code, diverged.code, 'the note moves no exit code');
  assert.deepEqual(converged.envLines, diverged.envLines, 'the note moves no $GITHUB_ENV write');
  assert.deepEqual(converged.outLines, diverged.outLines, 'the note moves no step output');
  assert.equal(
    diverged.logs.replace(/^.*FOLLOWER.*$/gm, '').trim(),
    converged.logs.trim(),
    'strip the FOLLOWER line and the two runs must log identically — the note adds, it does not alter',
  );
});

test('CLI pin-refresh: --read-error exits 1 and exports NOTHING', () => {
  const r = runCli(['pin-refresh', '--deploy-apps-enabled', 'true', '--read-error', 'AuthorizationFailed'], {
    env: { LOOM_CONSOLE_TAG: STALE },
  });
  assert.equal(r.code, 1);
  assert.deepEqual(r.envLines, []);
  assert.match(r.logs, /::error::PIN REFRESH REFUSED/);
});

test('CLI pin-refresh: a containers file that is not a JSON array is a REFUSAL, not an empty estate', () => {
  const r = runCli(['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'], {
    env: { LOOM_CONSOLE_TAG: STALE }, files: { 'c.json': '{"error":"nope"}' },
  });
  assert.equal(r.code, 1);
  assert.match(r.logs, /did not contain a JSON array/);
});

test('CLI pin-refresh: neither source supplied is a USAGE error (2), never a silent pass', () => {
  const r = runCli(['pin-refresh', '--deploy-apps-enabled', 'true']);
  assert.equal(r.code, 2);
  assert.match(r.logs, /exactly one of --containers/);
});

test('CLI assert-estate-not-behind-roll: the incident exits 1 with an actionable remediation', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', STALE,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acrloom.azurecr.io/loom-console:${STALE}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
    ],
    {
      files: {
        'rolls.json': [{
          id: 32004219673, workflow: 'loom-roll-and-validate.yml',
          title: `roll ${ROLLED} (build-triggered)`,
          completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
        }],
        'revs.json': [
          rev('loom-console--0000755', '2026-08-17T07:10:56Z', ROLLED, 0),
          rev('loom-console--0000756', '2026-08-17T07:19:48Z', STALE, 100),
        ],
      },
    },
  );
  assert.equal(r.code, 1);
  assert.match(r.logs, /::error::ESTATE REGRESSION \(#3676\)/);
  assert.match(r.logs, /REMEDIATION: dispatch/);
  assert.match(r.logs, /loom-roll-and-validate\.yml with image_tag/);
});

test('CLI assert-estate-not-behind-roll: neither revision flag is a USAGE error (2), never a silent pass', () => {
  // Omitting them would silently restore the Actions-API-only comparison that
  // reported OK across the 2026-08-19 revert. It must not be a default.
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', STALE,
      '--estate-image', `acrloom.azurecr.io/loom-console:${STALE}`,
      '--rolls', 'rolls.json',
    ],
    { files: { 'rolls.json': [] } },
  );
  assert.equal(r.code, 2, 'a missing evidence source is a usage error, not an assumption');
  assert.match(r.logs, /exactly one of --revisions/);
});

test('CLI assert-estate-not-behind-roll: a digest-pinned console is UNKNOWN (exit 1), not OK', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', STALE,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', 'acrloom.azurecr.io/loom-console@sha256:' + 'b'.repeat(64),
      '--rolls', 'rolls.json',
      '--revisions-error', 'not reached',
    ],
    { files: { 'rolls.json': [] } },
  );
  assert.equal(r.code, 1);
  assert.match(r.logs, /digest-pinned/);
});

test('CLI assert-estate-not-behind-roll: the healthy path exits 0 and states what it compared', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', ROLLED,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acrloom.azurecr.io/loom-console:${ROLLED}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
    ],
    {
      files: {
        'rolls.json': [{
          id: 1, workflow: 'loom-roll-and-validate.yml', title: `roll ${ROLLED} (build-triggered)`,
          completedAt: '2026-08-17T07:15:30Z', jobConclusion: 'success',
        }],
        'revs.json': [
          rev('loom-console--0000755', '2026-08-17T07:10:56Z', ROLLED, 100),
        ],
      },
    },
  );
  assert.equal(r.code, 0);
  assert.match(r.logs, /::notice::estate-vs-roll: OK/);
  assert.match(r.logs, new RegExp(ROLLED));
});

test('CLI assert-estate-not-behind-roll: --rolls-error fails closed (exit 1)', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', ROLLED,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acrloom.azurecr.io/loom-console:${ROLLED}`,
      '--rolls-error', 'HTTP 403',
      '--revisions', 'revs.json',
    ],
    {
      files: {
        'revs.json': [
          rev('loom-console--0000755', '2026-08-17T07:10:56Z', ROLLED, 100),
        ],
      },
    },
  );
  assert.equal(r.code, 1);
  assert.match(r.logs, /UNKNOWN, which fails closed/);
  assert.match(r.logs, /HTTP 403/);
});

test('CLI assert-estate-not-behind-roll: --revisions-error fails closed even when the Actions API is clean', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', ROLLED,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acrloom.azurecr.io/loom-console:${ROLLED}`,
      '--rolls', 'rolls.json',
      '--revisions-error', 'az containerapp revision list exited 1: AuthorizationFailed',
    ],
    { files: { 'rolls.json': [] } },
  );
  assert.equal(r.code, 1, 'an unreadable estate history must not be laundered by a quiet Actions API');
  assert.match(r.logs, /UNKNOWN, which fails closed/);
  assert.match(r.logs, /AuthorizationFailed/, 'the refusal must quote the control plane, not invent a cause (R7)');
});

test('CLI #3797: --revisions-error over the REAL regression still prints the roll-forward SHA', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', `acrloom.azurecr.io/loom-console:${AUG19_APPLIED}`,
      '--rolls', 'rolls.json',
      '--revisions-error', 'az containerapp revision list exited 1: AuthorizationFailed',
      '--heal-request', 'heal.txt',
    ],
    { files: { 'rolls.json': AUG19_ROLL_RUNS } },
  );
  assert.equal(r.code, 1, 'fail-closed is unchanged — this is about WHICH failure is reported');
  assert.match(r.logs, /ESTATE REGRESSION \(#3676\)/);
  assert.match(r.logs, new RegExp(`image_tag=${AUG19_ROLLED}`), 'the operator gets the roll-forward SHA, not "I could not look"');
  assert.match(r.logs, /AuthorizationFailed/, 'and the source that FAILED is named in the same message');
  assert.equal(r.written['heal.txt'], `${AUG19_ROLLED}\n`, 'a definite regression is healable even when one source was down');
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — the auto-heal HAND-OFF (#3799). The request file is the only
// thing that makes the next step act, so what writes it — and what does NOT —
// is the whole safety property.
// ---------------------------------------------------------------------------

test('CLI #3799: a definite regression leaves the roll-forward SHA where the heal step reads it', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', `acrloom.azurecr.io/loom-console:${AUG19_APPLIED}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
      '--heal-request', 'heal.txt',
    ],
    { files: { 'rolls.json': [], 'revs.json': AUG19_REVISIONS_WEIGHTED } },
  );
  assert.equal(r.code, 1, 'auto-heal must never turn the detection green');
  assert.equal(r.written['heal.txt'], `${AUG19_ROLLED}\n`);
  assert.ok(r.outLines.includes(`roll_forward_to=${AUG19_ROLLED}`));
  assert.ok(r.outLines.includes('verdict=regression'));
});

test('CLI #3799 MUTATION CONTROL: a HEALTHY run requests no heal at all', () => {
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', ROLLED,
      '--measured-at', '2026-08-17T07:03:40Z',
      '--estate-image', `acrloom.azurecr.io/loom-console:${ROLLED}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
      '--heal-request', 'heal.txt',
    ],
    {
      files: {
        'rolls.json': [],
        'revs.json': [rev('r1', '2026-08-17T07:10:00Z', ROLLED, 100)],
      },
    },
  );
  assert.equal(r.code, 0);
  assert.ok(!('heal.txt' in r.written), 'nothing to heal, nothing written — the heal step must not fire on a green run');
  assert.ok(r.outLines.includes('verdict=ok'));
});

test('CLI #3799: UNKNOWN and DRIFTED request nothing — only a definite verdict may dispatch', () => {
  const unknown = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', `acrloom.azurecr.io/loom-console:${AUG19_APPLIED}`,
      '--rolls-error', 'gh: HTTP 403',
      '--revisions-error', 'az: AuthorizationFailed',
      '--heal-request', 'heal.txt',
    ],
  );
  assert.equal(unknown.code, 1);
  assert.ok(!('heal.txt' in unknown.written), 'an UNKNOWN establishes nothing, so it may not dispatch a roll');

  const drifted = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', 'acrloom.azurecr.io/loom-console:ffffffffffffffffffffffffffffffffffffffff',
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
      '--heal-request', 'heal.txt',
    ],
    {
      files: {
        'rolls.json': AUG19_ROLL_RUNS,
        'revs.json': [rev('r1', '2026-08-19T07:20:00Z', 'ffffffffffffffffffffffffffffffffffffffff', 100)],
      },
    },
  );
  assert.equal(drifted.code, 1);
  assert.ok(
    !('heal.txt' in drifted.written),
    'DRIFTED claims no direction on purpose — rolling to a guessed SHA could move a HEALTHY estate backwards, ' +
      'which is the gate causing the defect it exists to catch',
  );
});

test('CLI #3799: a non-SHA roll-forward target is REFUSED as a dispatch, loudly, not written anyway', () => {
  // A floating tag can reach `overwrittenTag` from a revision list (an operator
  // rolled `:latest`). It is a real overwrite and must still go red — but a roll
  // dispatched at a name that is not a commit cannot be validated (#2963).
  const r = runCli(
    [
      'assert-estate-not-behind-roll',
      '--applied-tag', AUG19_APPLIED,
      '--measured-at', AUG19_MEASURED_AT,
      '--estate-image', `acrloom.azurecr.io/loom-console:${AUG19_APPLIED}`,
      '--rolls', 'rolls.json',
      '--revisions', 'revs.json',
      '--heal-request', 'heal.txt',
    ],
    {
      files: {
        'rolls.json': [],
        'revs.json': [
          rev('r1', '2026-08-19T07:04:56Z', 'latest', 0),
          rev('r2', '2026-08-19T07:10:19Z', AUG19_APPLIED, 100),
        ],
      },
    },
  );
  assert.equal(r.code, 1, 'still a regression, still red');
  assert.ok(!('heal.txt' in r.written), 'but not dispatchable');
  assert.match(r.logs, /not a 40-hex commit SHA/);
});

test('CLI serving-tag: resolves what the estate SERVES, and writes an EMPTY file when it cannot', () => {
  const ok = runCli(['serving-tag', '--revisions', 'revs.json', '--out', 'serving.txt'], {
    files: { 'revs.json': AUG19_REVISIONS_WEIGHTED },
  });
  assert.equal(ok.code, 0);
  assert.equal(ok.written['serving.txt'], `${AUG19_APPLIED}\n`);

  const nope = runCli(['serving-tag', '--revisions', 'revs.json', '--out', 'serving.txt'], {
    files: { 'revs.json': [rev('r1', '2026-08-19T07:00:00Z', AUG19_ROLLED, 0)] },
  });
  assert.equal(nope.code, 1, 'an unestablished serving image must not read as "recovered"');
  assert.equal(
    nope.written['serving.txt'], '',
    'the file is always written, and written empty — a caller that ignores the exit code must not read a STALE ' +
      'tag from the previous poll and call it recovery',
  );
});

test('CLI serving-tag: a missing flag is a USAGE error (2), never a silent empty answer', () => {
  const r = runCli(['serving-tag', '--revisions', 'revs.json'], { files: { 'revs.json': [] } });
  assert.equal(r.code, 2);
  assert.match(r.logs, /both --revisions <file> and --out <file> are required/);
});

// ---------------------------------------------------------------------------
// R7 — an UNREADABLE answer must never be reported as an UNASKED question.
//
// The gate step writes BOTH files on every az invocation:
//   az containerapp revision list ... > "$REVDIR/$APP.json" 2> "$REVDIR/$APP.err"
// so "az ran and returned something unparseable" and "az was never invoked"
// are DIFFERENT states that both reach the same catch. Collapsing them is the
// 2026-08-05 `2>/dev/null` shape — a permission denial rendered as "the tag
// does not exist" — and it sends the reader at the wrong half of the system.
//
// Every arm below must still fail CLOSED (unknown, exit 1). The control at the
// bottom is what makes these assertions falsifiable: same command, same fixture
// directory, a PARSEABLE history, exit 0 and no failure sentence at all.
// ---------------------------------------------------------------------------

/**
 * Drive the roll-all CLI against a real `--app-revisions` DIRECTORY.
 *
 * `revs` maps a filename to its contents, written verbatim — `''` is a
 * zero-byte file that EXISTS, and an omitted name is a file that does not.
 * That distinction is the entire subject of these tests, so it is expressed in
 * the fixture rather than mocked.
 */
function runRollAll({ revs = {}, containers = null, rolls = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roll-all-'));
  try {
    const revDir = join(dir, 'revs');
    mkdirSync(revDir, { recursive: true });
    for (const [name, body] of Object.entries(revs)) {
      writeFileSync(join(revDir, name), typeof body === 'string' ? body : JSON.stringify(body));
    }
    const containersFile = join(dir, 'containers.json');
    writeFileSync(containersFile, JSON.stringify(containers ?? [
      { name: 'loom-console', image: `acr1.azurecr.io/loom-console:${ROLLED}` },
    ]));
    const rollsFile = join(dir, 'rolls.json');
    writeFileSync(rollsFile, JSON.stringify(rolls));

    const logs = [];
    const outLines = [];
    const code = cliMain(
      [
        'assert-estate-not-behind-roll-all',
        '--measured-at', AUG19_MEASURED_AT,
        '--containers', containersFile,
        '--app-revisions', revDir,
        '--rolls', rollsFile,
        '--boundary', 'commercial',
      ],
      {
        readFile: (p) => readFileSync(p, 'utf8'),
        writeFile: () => {},
        writeEnv: () => {},
        writeOutput: (l) => outLines.push(l),
        log: (s) => logs.push(s),
        env: { LOOM_CONSOLE_TAG: ROLLED, ...env },
      },
    );
    return { code, logs: logs.join('\n'), outLines, revDir };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('R7 roll-all: a PRESENT but zero-byte <app>.json is reported as READ-AND-UNPARSEABLE, never as "never read"', () => {
  // The exact state an `az` that exits 0 with empty stdout leaves behind: both
  // files created by the step's own redirection, both zero bytes.
  const r = runRollAll({ revs: { 'loom-console.json': '', 'loom-console.err': '' } });

  assert.equal(r.code, 1, 'an unreadable history must still fail CLOSED');
  assert.ok(r.outLines.includes('verdict=unknown'), `expected unknown; got ${JSON.stringify(r.outLines)}`);
  assert.match(
    r.logs, /loom-console\.json EXISTS \(0 byte\(s\)\) and is not parseable JSON/,
    'the log must say the history was READ and the answer was unusable, with the byte count that proves it',
  );
  assert.doesNotMatch(
    r.logs, /was never read/,
    'the step DID ask — az wrote both files. Saying it never asked is a false statement about this run ' +
      '(deploy-integrity R7) and points the reader at the workflow instead of at az.',
  );
  assert.doesNotMatch(
    r.logs, /neither loom-console\.json nor loom-console\.err exists/,
    'both files are present; asserting neither exists is the collapse this test exists to prevent',
  );
});

test('R7 roll-all: a NON-EMPTY <app>.err with no <app>.json quotes az\'s own failure', () => {
  const r = runRollAll({
    revs: { 'loom-console.err': 'az containerapp revision list -n loom-console -g rg exited 3: (ResourceNotFound)' },
  });
  assert.equal(r.code, 1);
  assert.match(r.logs, /did not produce a readable history: az containerapp revision list .*ResourceNotFound/);
  assert.doesNotMatch(r.logs, /was never read/, 'az answered — with a failure. That is not "never asked".');
});

test('R7 roll-all: a GENUINELY absent pair still reads as "never read" — the DNS-label refusal path', () => {
  // Upstream the step `continue`s without invoking az when the name is not a
  // DNS label, leaving no files at all. That IS "this step never asked", and
  // the wording must survive the fix for the other states.
  const r = runRollAll({ revs: {} });
  assert.equal(r.code, 1);
  assert.match(r.logs, /neither loom-console\.json nor loom-console\.err exists/);
  assert.match(r.logs, /was never read/);
});

test('R7 roll-all: an absent <app>.json beside an EMPTY <app>.err claims neither a history nor a reason', () => {
  const r = runRollAll({ revs: { 'loom-console.err': '' } });
  assert.equal(r.code, 1);
  assert.match(
    r.logs, /loom-console\.json is ABSENT and loom-console\.err is present but EMPTY/,
    'this state establishes nothing either way, and the log must not pick a side',
  );
  assert.doesNotMatch(r.logs, /was never read/, 'a present .err means the step reached az; only the reason is missing');
});

test('R7 roll-all CONTROL: a PARSEABLE history over the same fixture directory exits 0 and states no read failure', () => {
  const r = runRollAll({
    revs: { 'loom-console.json': [rev('loom-console--0000900', '2026-08-19T07:10:19+00:00', ROLLED, 100)] },
  });
  assert.equal(r.code, 0, 'the healthy path must survive the R7 fix — otherwise the four tests above prove nothing');
  assert.ok(r.outLines.includes('verdict=ok'), `expected ok; got ${JSON.stringify(r.outLines)}`);
  assert.doesNotMatch(r.logs, /not parseable JSON|was never read|present but EMPTY/);
});

test('R7 describeRevisionReadFailure: the four states produce four DISTINCT sentences', () => {
  const base = { revDir: '/t/revs', app: 'loom-console' };
  const sentences = [
    describeRevisionReadFailure({ ...base, jsonState: 'unparseable', jsonBytes: 0, jsonDetail: 'Unexpected end of JSON input', errState: 'empty' }),
    describeRevisionReadFailure({ ...base, jsonState: 'absent', errState: 'text', errText: 'exited 3: ResourceNotFound' }),
    describeRevisionReadFailure({ ...base, jsonState: 'absent', errState: 'empty' }),
    describeRevisionReadFailure({ ...base, jsonState: 'absent', errState: 'absent' }),
  ];
  assert.equal(new Set(sentences).size, 4, `four states must not share a sentence; got ${JSON.stringify(sentences, null, 2)}`);
  assert.match(sentences[0], /EXISTS \(0 byte\(s\)\) and is not parseable JSON/);
  assert.match(sentences[1], /ResourceNotFound/);
  assert.match(sentences[2], /is ABSENT and loom-console\.err is present but EMPTY/);
  assert.match(sentences[3], /never read/);
  // Only the genuinely-absent pair may claim the question was never asked.
  assert.equal(
    sentences.filter((s) => /never read/.test(s)).length, 1,
    '"never read" is a claim about the WORKFLOW, and exactly one state establishes it',
  );
});

test('R7 describeRevisionReadFailure: an UNREADABLE file is not an ABSENT one', () => {
  const s = describeRevisionReadFailure({
    revDir: '/t/revs', app: 'loom-console', jsonState: 'unreadable',
    jsonDetail: 'EACCES: permission denied', errState: 'unreadable', errDetail: 'EACCES: permission denied',
  });
  assert.match(s, /EXISTS but could not be read \(EACCES: permission denied\)/);
  assert.doesNotMatch(s, /never read/, 'a permission denial is not an absent question — the 2026-08-05 shape exactly');
});

// ---------------------------------------------------------------------------
// BEHAVIOURAL — the REAL step bodies, extracted from the workflow and run with
// a stubbed `az` / `gh` and the REAL jq.
//
// The node tests above prove the decisions. They say nothing about the ~50
// lines of shell that reach them, which is where this repo's deploy defects
// have overwhelmingly lived: a merged stderr, a `head -c` that SIGPIPEs the
// step dead under `pipefail`, a jq filter that selects nothing. So these run
// the ACTUAL `run:` bodies — sliced out of the workflow, never restated — and
// let real jq apply the workflow's own filters to realistic Actions API
// payloads. Only `az` and `gh` are faked (they are the network); every string
// asserted on is produced by the real step and the real CLI.
// ---------------------------------------------------------------------------

const bashOk = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const jqOk = spawnSync('bash', ['-c', 'command -v jq']).status === 0;
const shellSkip = (!bashOk && 'bash unavailable') || (!jqOk && 'jq unavailable');

/**
 * The `run:` scalar of a step, dedented — DERIVED from the workflow, so a shell
 * change is exercised here automatically and cannot drift from what CI runs.
 */
function runBodyOf(yaml, namePrefix) {
  const at = yaml.indexOf(`      - name: ${namePrefix}`);
  assert.notEqual(at, -1, `step starting ${JSON.stringify(namePrefix)} not found`);
  const rest = yaml.slice(at);
  const runAt = rest.indexOf('\n        run: |\n');
  assert.notEqual(runAt, -1, `step ${JSON.stringify(namePrefix)} has no block-scalar run:`);
  const lines = rest.slice(runAt + '\n        run: |\n'.length).split('\n');
  const out = [];
  for (const l of lines) {
    if (l.trim() === '') { out.push(''); continue; }
    if (!l.startsWith('          ')) break;
    out.push(l.slice(10));
  }
  return out.join('\n');
}

/**
 * The `env:` keys a step declares. Asserted against what the harness supplies
 * so a renamed input cannot leave this test silently exercising a step whose
 * variables are all empty — an extracted-step harness that does not DERIVE its
 * environment tests a different program than the one CI runs.
 */
function envKeysOf(yaml, namePrefix) {
  const at = yaml.indexOf(`      - name: ${namePrefix}`);
  const rest = yaml.slice(at);
  const envAt = rest.indexOf('\n        env:\n');
  const runAt = rest.indexOf('\n        run:');
  if (envAt === -1 || envAt > runAt) return [];
  return rest
    .slice(envAt, runAt)
    .split('\n')
    .map((l) => /^ {10}([A-Z0-9_]+):/.exec(l))
    .filter(Boolean)
    .map((m) => m[1]);
}

const GH_STUB = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  // `gh workflow run` is the auto-heal dispatch (#3799). It is RECORDED rather
  // than performed, so a test can assert exactly what would have been sent —
  // and count it, because "one attempt, no loop" is a safety property.
  'if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then',
  '  printf "%s\\n" "$*" >> "$GH_DISPATCH_LOG"',
  '  if [ -n "${GH_DISPATCH_FAIL:-}" ]; then echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; fi',
  '  exit 0',
  'fi',
  '[ "$1" = "api" ] || { echo "unstubbed gh: $*" >&2; exit 99; }',
  'URL="$2"; JQ_EXPR=""',
  '[ "${3:-}" = "--jq" ] && JQ_EXPR="$4"',
  'case "$URL" in',
  '  *"/workflows/loom-roll-and-validate.yml/runs"*) PAYLOAD="$GH_FIXTURES/roll-runs.json" ;;',
  '  *"/workflows/full-app-deploy-commercial.yml/runs"*) PAYLOAD="$GH_FIXTURES/full-runs.json" ;;',
  '  *"/jobs"*) RID="${URL##*/runs/}"; RID="${RID%%/jobs*}"; PAYLOAD="$GH_FIXTURES/jobs-$RID.json" ;;',
  '  *) echo "unstubbed gh url: $URL" >&2; exit 99 ;;',
  'esac',
  '[ -n "${GH_FAIL:-}" ] && { echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; }',
  '[ -f "$PAYLOAD" ] || { echo "gh stub: no fixture $PAYLOAD" >&2; exit 1; }',
  // -r -c is how `gh --jq` behaves: raw for strings, compact JSON per result.
  'jq -r -c "$JQ_EXPR" < "$PAYLOAD"',
].join('\n');

const AZ_STUB = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  // `az containerapp revision list` MUST be matched before the bare `list`
  // branch below: its $2 is `revision`, not `list`, so order is not actually
  // load-bearing here — but keeping it first documents that they are two
  // different reads (running image vs. the timestamped history) rather than one.
  //
  // The call is COUNTED so a test can hand the auto-heal poll a stale estate
  // first and a healed one afterwards — recovery is a state that CHANGES, and a
  // stub that answers identically every time cannot tell "healed" from "never
  // moved" (the two-point-sampling trap this whole gate exists because of).
  'if [ "$1" = "containerapp" ] && [ "$2" = "revision" ] && [ "$3" = "list" ]; then',
  '  N=$(cat "$AZ_REV_COUNT"); N=$((N + 1)); printf "%s" "$N" > "$AZ_REV_COUNT"',
  '  if [ -n "${AZ_REV_ERR:-}" ]; then printf "%s\\n" "$AZ_REV_ERR" >&2; exit 1; fi',
  // ── PER-APP MODE (#3676). The gate now reads ONE history per watched app,
  // so a stub that answers identically for every `-n` cannot tell a healthy
  // console apart from a reverted loom-mirroring — i.e. it could not observe
  // the defect this change exists for. `-n` is parsed out of the real argv,
  // and a `<app>.fail` fixture makes THAT app's read fail while the others
  // succeed, which is the state the per-app UNKNOWN path is built around.
  '  APPN=""; PREV=""',
  '  for A in "$@"; do if [ "$PREV" = "-n" ]; then APPN="$A"; break; fi; PREV="$A"; done',
  '  if [ -n "${AZ_REV_DIR:-}" ] && [ -n "$APPN" ]; then',
  '    if [ -f "$AZ_REV_DIR/$APPN.fail" ]; then cat "$AZ_REV_DIR/$APPN.fail" >&2; exit 1; fi',
  '    if [ -n "${AZ_REV_SWITCH_AT:-}" ] && [ "$N" -ge "${AZ_REV_SWITCH_AT}" ] && [ -f "$AZ_REV_DIR/$APPN.2.json" ]; then',
  '      cat "$AZ_REV_DIR/$APPN.2.json"; exit 0',
  '    fi',
  '    if [ -f "$AZ_REV_DIR/$APPN.json" ]; then cat "$AZ_REV_DIR/$APPN.json"; exit 0; fi',
  '    echo "az stub: no per-app revision fixture for $APPN in $AZ_REV_DIR" >&2; exit 1',
  '  fi',
  '  FILE="$AZ_REV_FILE"',
  '  if [ -n "${AZ_REV_FILE2:-}" ] && [ "$N" -ge "${AZ_REV_SWITCH_AT:-2}" ]; then FILE="$AZ_REV_FILE2"; fi',
  '  cat "$FILE"; exit 0',
  'fi',
  'if [ "$1" = "containerapp" ] && [ "$2" = "list" ]; then',
  '  if [ -n "${AZ_LIST_ERR:-}" ]; then printf "%s\\n" "$AZ_LIST_ERR" >&2; exit 1; fi',
  '  cat "$AZ_LIST_FILE"; exit 0',
  'fi',
  'if [ "$1" = "containerapp" ] && [ "$2" = "show" ]; then',
  '  if [ -n "${AZ_SHOW_ERR:-}" ]; then printf "%s\\n" "$AZ_SHOW_ERR" >&2; exit 1; fi',
  '  printf "%s\\n" "$AZ_SHOW_IMAGE"; exit 0',
  'fi',
  // ── THE ESTATE IMAGE-WRITE LEASE (#3676 bullet 1) ─────────────────────────
  // A REAL tag store, not a canned answer: `az tag update` mutates the same
  // file `az tag list` reads back. A stub that replayed a fixed document could
  // not tell a lease that was TAKEN from one that was merely asked for, which
  // is the only thing the acquire loop is trying to establish.
  'if [ "$1" = "acr" ] && [ "$2" = "show" ]; then',
  '  if [ -n "${AZ_ACR_ID_ERR:-}" ]; then printf "%s\\n" "$AZ_ACR_ID_ERR" >&2; exit 1; fi',
  '  printf "%s\\n" "${AZ_ACR_ID:-/subscriptions/s/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/acrtest}"; exit 0',
  'fi',
  'if [ "$1" = "tag" ] && [ "$2" = "list" ]; then',
  // COUNTED, so a test can make the read succeed and then STOP succeeding. The
  // claim protocol is read -> write -> settle -> read back, and the state the
  // review found (the write LANDS, the read-back cannot be performed) is only
  // reachable with a stub whose answer CHANGES between those two reads. A stub
  // that fails every time never gets as far as writing anything.
  '  N=$(cat "$AZ_TAG_LIST_COUNT"); N=$((N + 1)); printf "%s" "$N" > "$AZ_TAG_LIST_COUNT"',
  '  if [ -n "${AZ_TAG_LIST_ERR_AFTER:-}" ] && [ "$N" -gt "${AZ_TAG_LIST_ERR_AFTER}" ]; then',
  '    printf "%s\\n" "${AZ_TAG_LIST_ERR:-ERROR: (GatewayTimeout) the gateway did not receive a timely response}" >&2; exit 1',
  '  fi',
  '  if [ -z "${AZ_TAG_LIST_ERR_AFTER:-}" ] && [ -n "${AZ_TAG_LIST_ERR:-}" ]; then printf "%s\\n" "$AZ_TAG_LIST_ERR" >&2; exit 1; fi',
  '  cat "$AZ_TAG_FILE"; exit 0',
  'fi',
  'if [ "$1" = "tag" ] && [ "$2" = "update" ]; then',
  '  if [ -n "${AZ_TAG_WRITE_ERR:-}" ]; then printf "%s\\n" "$AZ_TAG_WRITE_ERR" >&2; exit 1; fi',
  '  SEEN=0; KVS=()',
  '  for A in "$@"; do',
  '    if [ "$SEEN" = "1" ]; then KVS+=("$A"); fi',
  '    if [ "$A" = "--tags" ]; then SEEN=1; fi',
  '  done',
  '  for KV in "${KVS[@]}"; do',
  '    printf "%s\\n" "$KV" >> "$AZ_TAG_WRITE_LOG"',
  '    K="${KV%%=*}"; V="${KV#*=}"',
  "    jq --arg k \"$K\" --arg v \"$V\" '.properties.tags[$k] = $v' < \"$AZ_TAG_FILE\" > \"$AZ_TAG_FILE.tmp\" && mv \"$AZ_TAG_FILE.tmp\" \"$AZ_TAG_FILE\"",
  '  done',
  // The claim race, made reproducible: another claimant's id lands in the tag
  // AFTER this run's write, so the read-back cannot see itself.
  '  if [ -n "${AZ_TAG_STEAL:-}" ]; then',
  "    jq --arg v \"$AZ_TAG_STEAL\" '.properties.tags.loomEstateImgOwner = $v' < \"$AZ_TAG_FILE\" > \"$AZ_TAG_FILE.tmp\" && mv \"$AZ_TAG_FILE.tmp\" \"$AZ_TAG_FILE\"",
  '  fi',
  '  exit 0',
  'fi',
  'echo "unstubbed az: $*" >&2; exit 99',
].join('\n');

/**
 * A workspace two steps can SHARE, so the gate's `$RUNNER_TEMP` hand-off to the
 * auto-heal step is exercised end to end rather than assumed. Without this each
 * runStep() gets its own temp dir and the request file the gate writes could
 * never be the one the heal step reads — the harness would prove nothing about
 * the wiring, which is the part that can silently break.
 */
function newStepCtx() {
  const dir = mkdtempSync(join(tmpdir(), 'roll-race-ctx-'));
  const binDir = join(dir, 'bin');
  const fixDir = join(dir, 'fixtures');
  const runnerTemp = join(dir, 'runner-temp');
  for (const d of [binDir, fixDir, runnerTemp]) mkdirSync(d, { recursive: true });
  // The lease tag store starts EMPTY-BUT-PRESENT. `az tag list` must always have
  // something to read: an absent file would make the stub fail, and a stub
  // failure is indistinguishable in the step from ARM refusing the read — the
  // harness would then be exercising the unknown path while claiming to test the
  // free one.
  writeFileSync(join(dir, 'az-tags.json'), JSON.stringify({ properties: { tags: {} } }));
  writeFileSync(join(dir, 'az-tag-writes.log'), '');
  return { dir, binDir, fixDir, runnerTemp, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function runStep(namePrefix, { env = {}, fixtures = {}, azList = null, azRevisions = null, azRevisions2 = null, azRevisionsByApp = null, ctx = null, workflow = DEPLOY_WORKFLOW, leaseTags = null } = {}) {
  const yaml = readNorm(workflow);
  const body = runBodyOf(yaml, namePrefix);
  const declared = envKeysOf(yaml, namePrefix);
  for (const k of declared) {
    assert.ok(
      k in env,
      `the step declares env ${k} but this harness does not supply it — the harness would be exercising a ` +
        'different program than CI runs. Add it, or the assertion below proves nothing.',
    );
  }

  const own = ctx || newStepCtx();
  const { dir, binDir, fixDir, runnerTemp } = own;
  try {
    writeFileSync(join(binDir, 'gh'), GH_STUB);
    writeFileSync(join(binDir, 'az'), AZ_STUB);
    chmodSync(join(binDir, 'gh'), 0o755);
    chmodSync(join(binDir, 'az'), 0o755);
    for (const [name, body2] of Object.entries(fixtures)) {
      writeFileSync(join(fixDir, name), typeof body2 === 'string' ? body2 : JSON.stringify(body2));
    }
    const azListFile = join(dir, 'az-list.json');
    if (azList) writeFileSync(azListFile, JSON.stringify(azList));
    const azRevFile = join(dir, 'az-revisions.json');
    writeFileSync(azRevFile, JSON.stringify(azRevisions ?? []));
    const azRevFile2 = join(dir, 'az-revisions-2.json');
    if (azRevisions2) writeFileSync(azRevFile2, JSON.stringify(azRevisions2));
    const azRevCount = join(dir, 'az-revisions.count');
    writeFileSync(azRevCount, '0');
    // PER-APP fixtures (#3676). `{ 'loom-console': [...], 'loom-mirroring': {
    // fail: 'text' }, 'loom-x': { revisions: [...], then: [...] } }` — an array
    // is the history, `.fail` makes THAT app's az call fail while the rest
    // succeed, and `.then` is what the SECOND read onwards returns (the heal
    // poll's recovery, which is a state that must CHANGE for a two-point sample
    // to mean anything).
    const azRevDir = join(dir, 'az-revisions-by-app');
    if (azRevisionsByApp) {
      mkdirSync(azRevDir, { recursive: true });
      for (const [app, spec] of Object.entries(azRevisionsByApp)) {
        if (Array.isArray(spec)) {
          writeFileSync(join(azRevDir, `${app}.json`), JSON.stringify(spec));
          continue;
        }
        if (spec && typeof spec.fail === 'string') {
          writeFileSync(join(azRevDir, `${app}.fail`), spec.fail);
          continue;
        }
        if (spec && spec.revisions) writeFileSync(join(azRevDir, `${app}.json`), JSON.stringify(spec.revisions));
        if (spec && spec.then) writeFileSync(join(azRevDir, `${app}.2.json`), JSON.stringify(spec.then));
      }
    }
    const dispatchLog = join(dir, 'gh-dispatch.log');
    writeFileSync(dispatchLog, '');

    // The lease's tag store, SHARED across steps in one ctx so an acquire and
    // the release that follows it read the same document — the hand-off that
    // makes "did the mutex actually hold" answerable at all.
    //
    // SEEDED BY newStepCtx(), WRITTEN HERE ONLY WHEN A TEST SUPPLIES A STATE.
    // The first draft was `if (!existsSync(f)) writeFileSync(f, ...)`, which
    // CodeQL correctly flagged as check-then-write (js/file-system-race): the
    // condition and the write are two operations over one path. Owning the
    // creation at the one place that creates the directory removes the window
    // instead of narrowing it, and it reads better besides — a reused ctx keeps
    // whatever the previous step left, which is the property these tests need.
    const tagFile = join(dir, 'az-tags.json');
    const tagWriteLog = join(dir, 'az-tag-writes.log');
    const tagListCount = join(dir, 'az-tag-list.count');
    // Reset per STEP, like AZ_REV_COUNT: "how many reads has this step done" is
    // a per-step question even when the tag STORE is shared across steps.
    writeFileSync(tagListCount, '0');
    if (leaseTags) writeFileSync(tagFile, JSON.stringify(leaseTags));

    const script = join(dir, 'step.sh');
    writeFileSync(script, body, 'utf8');
    const ghEnvFile = join(dir, 'github_env');
    const ghOutFile = join(dir, 'github_output');
    writeFileSync(ghEnvFile, '');
    writeFileSync(ghOutFile, '');

    // `bash -e {0}` is GitHub's own invocation for a `run:` block. Running it
    // any other way would hide exactly the class of defect where a guard aborts
    // early and the skip reads as a pass.
    const res = spawnSync('bash', ['-e', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...env,
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: ghEnvFile,
        GITHUB_OUTPUT: ghOutFile,
        GH_FIXTURES: fixDir,
        GH_DISPATCH_LOG: dispatchLog,
        AZ_LIST_FILE: azListFile,
        AZ_REV_FILE: azRevFile,
        ...(azRevisions2 ? { AZ_REV_FILE2: azRevFile2 } : {}),
        ...(azRevisionsByApp ? { AZ_REV_DIR: azRevDir } : {}),
        AZ_REV_COUNT: azRevCount,
        AZ_TAG_FILE: tagFile,
        AZ_TAG_WRITE_LOG: tagWriteLog,
        AZ_TAG_LIST_COUNT: tagListCount,
      },
    });
    return {
      status: res.status,
      out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
      envFile: readFileSync(ghEnvFile, 'utf8'),
      outFile: readFileSync(ghOutFile, 'utf8'),
      dispatches: readFileSync(dispatchLog, 'utf8').split('\n').filter(Boolean),
      tags: JSON.parse(readFileSync(tagFile, 'utf8'))?.properties?.tags ?? null,
      tagWrites: readFileSync(tagWriteLog, 'utf8').split('\n').filter(Boolean),
    };
  } finally {
    if (!ctx) own.dispose();
  }
}

const REPIN_STEP = 'Re-pin appImageTags to the RUNNING images';
const ESTATE_STEP = 'Estate must not be BEHIND the last successful roll';

test('SHELL: the re-pin step re-exports the RUNNING console tag over the stale pin', { skip: shellSkip }, () => {
  const r = runStep(REPIN_STEP, {
    azList: estateAt(ROLLED),
    env: {
      DEPLOY_APPS_ENABLED: 'true',
      HUB_PRESENT: 'true',
      DEPLOY_SUB: '',
      AZURE_LOCATION: 'centralus',
      LOOM_CONSOLE_TAG: STALE,
      LOOM_MCP_TAG: '0.80.0',
      LOOM_UNITY_TAG: '0.80.0',
    },
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.envFile, new RegExp(`LOOM_CONSOLE_TAG=${ROLLED}`), `GITHUB_ENV was:\n${r.envFile}\n---\n${r.out}`);
  assert.match(r.outFile, new RegExp(`console_tag=${ROLLED}`));
  assert.match(r.outFile, /measured_at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
  assert.match(r.out, /MOVED loom-console/);
});

test('SHELL: an `az containerapp list` failure REFUSES and carries what az actually said', { skip: shellSkip }, () => {
  const r = runStep(REPIN_STEP, {
    azList: [],
    env: {
      DEPLOY_APPS_ENABLED: 'true',
      HUB_PRESENT: 'true',
      DEPLOY_SUB: '',
      AZURE_LOCATION: 'centralus',
      LOOM_CONSOLE_TAG: STALE,
      AZ_LIST_ERR: 'ERROR: (AuthorizationFailed) The client does not have authorization to perform action',
    },
  });
  assert.equal(r.status, 1, `expected a refusal; got ${r.status}:\n${r.out}`);
  assert.match(r.out, /PIN REFRESH REFUSED/);
  assert.match(r.out, /AuthorizationFailed/, 'the refusal must quote the control plane, not invent a cause (R7)');
  assert.equal(r.envFile.trim(), '', 'a refusal must export no pins');
});

test('SHELL: a long az error does not SIGPIPE the step dead under pipefail', { skip: shellSkip }, () => {
  const r = runStep(REPIN_STEP, {
    azList: [],
    env: {
      DEPLOY_APPS_ENABLED: 'true',
      HUB_PRESENT: 'true',
      DEPLOY_SUB: '',
      AZURE_LOCATION: 'centralus',
      LOOM_CONSOLE_TAG: STALE,
      // Comfortably past the 400-char trim, which is where `| head -c 400`
      // would kill `tr` with SIGPIPE and take the whole step down under
      // `set -o pipefail` — a guard aborting on its own error path.
      AZ_LIST_ERR: `ERROR: ${'x'.repeat(3000)}`,
    },
  });
  assert.equal(r.status, 1, `expected the refusal path, got ${r.status}:\n${r.out}`);
  assert.match(r.out, /PIN REFRESH REFUSED/, 'the step must still REACH its verdict on a very long error');
});

test('SHELL: a from-scratch estate (no hub) passes without asking az anything', { skip: shellSkip }, () => {
  const r = runStep(REPIN_STEP, {
    azList: null,
    env: {
      DEPLOY_APPS_ENABLED: 'true',
      HUB_PRESENT: 'false',
      DEPLOY_SUB: '',
      AZURE_LOCATION: 'centralus',
    },
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /from-scratch install/);
});

/** Actions API payloads, in the shape gh really returns. */
const rollRunsPayload = (runs) => ({ workflow_runs: runs });

/**
 * A revision history the REVISION source reads as clean, so the tests below
 * keep exercising the Actions-API attribution path they were written for.
 * The 2026-08-19 shape gets its own test rather than being smeared into these.
 * It carries `trafficWeight` because the live projection does — an unweighted
 * payload is UNKNOWN now, which would make every one of these fail closed for
 * the wrong reason.
 */
const cleanRevisions = (tag) => [rev('loom-console--0000756', '2026-08-17T07:19:48Z', tag, 100)];

/**
 * A revision for an app OTHER than the console (#3676).
 *
 * `rev()` bakes `loom-console` into the image reference, which was harmless
 * while the gate watched exactly one app and is actively misleading now: a
 * fixture whose image says `loom-console` cannot be matched onto
 * `loom-mirroring` by `selectWatchedApps`, so a test built on it would exercise
 * the console path under another app's name.
 */
const revOf = (app, name, createdTime, tag, trafficWeight) => ({
  name, createdTime, trafficWeight,
  image: `acrloomk6mvh5sm6z7do.azurecr.io/${app}:${tag}`,
});

/**
 * The env the ESTATE gate needs in its post-#3676 shape.
 *
 * The applied tag is no longer one `APPLIED_TAG` scalar. The step reads the
 * pins out of the ENVIRONMENT (`pinsFromEnv`), because that $GITHUB_ENV record
 * is what `commercial.bicepparam` resolves at bicep-compile time and therefore
 * IS what the apply wrote — a second scalar would be a copy that can drift.
 * Passing `consoleTag` here writes `LOOM_CONSOLE_TAG`, which is the same
 * variable the re-pin step exports in CI.
 */
const estateEnv = ({ consoleTag = null, measuredAt = '', pins = {}, ...over } = {}) => ({
  GH_TOKEN: 'x',
  DEPLOY_SUB: '',
  DEPLOY_APPS_ENABLED: 'true',
  MEASURED_AT: measuredAt,
  AZURE_LOCATION: 'centralus',
  GITHUB_REPOSITORY: 'acme/csa-inabox',
  ...(consoleTag ? { LOOM_CONSOLE_TAG: consoleTag } : {}),
  ...pins,
  ...over,
});

/** The two Actions-API populations the gate reads, both empty. */
const noRolls = () => ({
  'roll-runs.json': rollRunsPayload([]),
  'full-runs.json': rollRunsPayload([]),
});

test('SHELL: THE 2026-08-19 MISS end to end — the revision history reddens what the Actions API missed', { skip: shellSkip }, () => {
  // Every input is the live shape: the Actions API returns an EMPTY listing
  // (which is what it did at 07:14:52Z) and the revision history carries the
  // round trip. The old step body had no second witness and went green here.
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(AUG19_APPLIED),
    azRevisionsByApp: { 'loom-console': AUG19_REVISIONS_WEIGHTED },
    env: estateEnv({ consoleTag: AUG19_APPLIED, measuredAt: AUG19_MEASURED_AT }),
    fixtures: noRolls(),
  });
  assert.equal(
    r.status, 1,
    `the step must go RED on the exact state that shipped green on 2026-08-19; got ${r.status}:\n${r.out}`,
  );
  assert.match(r.out, /ESTATE REGRESSION \(#3676\)/);
  assert.match(r.out, /ITS OWN REVISION HISTORY RECORDS IT/);
  assert.match(
    r.out,
    new RegExp(`roll-forward requested — loom-roll-and-validate\\.yml for loom-console at ${AUG19_ROLLED}`),
    'and must name the SHA read off the estate, AND the lane that can actually roll that app forward',
  );
  assert.match(r.out, /loom-console--0000782/);
});

test('SHELL: MUTATION CONTROL — withhold the revision history and the gate has NOTHING left, so it fails CLOSED', { skip: shellSkip }, () => {
  // This control changed meaning with #3676, and the change is the point.
  //
  // It used to assert exit 0: the single-app gate had a SECOND witness (`az
  // containerapp show`), so removing the revision history left it comparing the
  // Actions API alone — the configuration that reported OK across the
  // 2026-08-19 revert. The estate-wide form deleted that fallback (the serving
  // image is derived from the SAME revision payload, per #3798), so withholding
  // the history now leaves NOTHING established and the gate refuses.
  //
  // The "it would have gone green" control is not lost — it lives at the policy
  // level, where the evidence can be withheld from `decideEstateRegression`
  // without also removing the witness: see 'MUTATION CONTROL: with the revision
  // evidence withheld, the very same state passes — which is what shipped'.
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(AUG19_APPLIED),
    azRevisionsByApp: { 'loom-console': [] },
    env: estateEnv({ consoleTag: AUG19_APPLIED, measuredAt: AUG19_MEASURED_AT }),
    fixtures: noRolls(),
  });
  assert.equal(
    r.status, 1,
    `with no revision history there is no witness at all, and "I could not look" must not read as "nothing ` +
      `happened":\n${r.out}`,
  );
  assert.match(r.out, /ESTATE UNKNOWN \(#3676\)/);
  assert.match(r.out, /trafficWeight/,
    'and it must say WHICH fact was missing, not merely that something was');
});

test('SHELL: an unreadable revision history fails CLOSED even when everything else is clean', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(ROLLED),
    azRevisionsByApp: {
      'loom-console': { fail: 'ERROR: (AuthorizationFailed) The client does not have authorization to perform action' },
    },
    env: estateEnv({ consoleTag: ROLLED, measuredAt: '2026-08-17T07:03:40Z' }),
    fixtures: noRolls(),
  });
  assert.equal(r.status, 1, `an unreadable estate history is UNKNOWN, not a pass:\n${r.out}`);
  assert.match(r.out, /UNKNOWN/);
  assert.match(r.out, /AuthorizationFailed/, 'the refusal must quote the control plane, not invent a cause (R7)');
});

test('SHELL: THE INCIDENT end to end — stale image + a newer shipped roll exits 1', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(STALE),
    azRevisionsByApp: { 'loom-console': cleanRevisions(STALE) },
    env: estateEnv({ consoleTag: STALE, measuredAt: '2026-08-17T07:03:40Z' }),
    fixtures: {
      'roll-runs.json': rollRunsPayload([
        { id: 32004219673, display_title: `roll ${ROLLED} (build-triggered)`, head_sha: 'deadbeef', updated_at: '2026-08-17T07:15:30Z' },
        { id: 32002439590, display_title: `roll ${STALE} (build-triggered)`, head_sha: 'deadbeef', updated_at: '2026-08-17T06:46:45Z' },
      ]),
      'full-runs.json': rollRunsPayload([]),
      'jobs-32004219673.json': { jobs: [{ name: 'Should this roll proceed?', conclusion: 'success' }, { name: 'Roll image + validate live URL', conclusion: 'success' }] },
    },
  });
  assert.equal(r.status, 1, `expected a RED gate on the live incident state; got ${r.status}:\n${r.out}`);
  assert.match(r.out, /ESTATE REGRESSION \(#3676\)/);
  assert.match(r.out, new RegExp(ROLLED));
});

test('SHELL: a roll that concluded success with its roll job SKIPPED does not clear the gate', { skip: shellSkip }, () => {
  // Run 32006479915's real shape. If the step read the RUN conclusion instead
  // of the JOB conclusion this would report the estate as correct.
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(STALE),
    azRevisionsByApp: { 'loom-console': cleanRevisions(STALE) },
    env: estateEnv({ consoleTag: STALE, measuredAt: '2026-08-17T07:03:40Z' }),
    fixtures: {
      'roll-runs.json': rollRunsPayload([
        { id: 32006479915, display_title: 'roll 66bb26e705a17796d639a9752990c6e70ab96c35 (build-triggered)', head_sha: 'deadbeef', updated_at: '2026-08-17T07:35:30Z' },
        { id: 32004219673, display_title: `roll ${ROLLED} (build-triggered)`, head_sha: 'deadbeef', updated_at: '2026-08-17T07:15:30Z' },
      ]),
      'full-runs.json': rollRunsPayload([]),
      'jobs-32006479915.json': { jobs: [{ name: 'Should this roll proceed?', conclusion: 'success' }, { name: 'Roll image + validate live URL', conclusion: 'skipped' }] },
      'jobs-32004219673.json': { jobs: [{ name: 'Roll image + validate live URL', conclusion: 'success' }] },
    },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, new RegExp(`shipped loom-console:${ROLLED}`),
    'the SKIPPED run must not be treated as the last roll; the last SHIPPED one is 32004219673');
});

test('SHELL: the healthy path exits 0', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(ROLLED),
    azRevisionsByApp: { 'loom-console': cleanRevisions(ROLLED) },
    env: estateEnv({ consoleTag: ROLLED, measuredAt: '2026-08-17T07:03:40Z' }),
    fixtures: {
      'roll-runs.json': rollRunsPayload([
        { id: 32004219673, display_title: `roll ${ROLLED} (build-triggered)`, head_sha: 'deadbeef', updated_at: '2026-08-17T07:15:30Z' },
      ]),
      'full-runs.json': rollRunsPayload([]),
      'jobs-32004219673.json': { jobs: [{ name: 'Roll image + validate live URL', conclusion: 'success' }] },
    },
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /estate-vs-roll \(all apps\): OK/);
});

test('SHELL: an unreadable Actions API fails CLOSED rather than passing quietly', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(ROLLED),
    azRevisionsByApp: { 'loom-console': cleanRevisions(ROLLED) },
    env: estateEnv({ consoleTag: ROLLED, measuredAt: '2026-08-17T07:03:40Z', GH_FAIL: '1' }),
    fixtures: noRolls(),
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /UNKNOWN/);
  assert.match(r.out, /403/, 'the failure must carry what gh actually said');
});

test('SHELL: an unreadable container app LIST fails CLOSED', { skip: shellSkip }, () => {
  // The estate-wide gate reads `az containerapp list` to learn WHICH apps this
  // apply wrote. An unreadable list is not an empty estate: it leaves every app
  // unestablished, and must fail the whole gate rather than compare nothing.
  const r = runStep(ESTATE_STEP, {
    azList: estateAt(ROLLED),
    env: estateEnv({
      consoleTag: ROLLED,
      measuredAt: '2026-08-17T07:03:40Z',
      AZ_LIST_ERR: 'ERROR: (ResourceGroupNotFound) Resource group not found',
    }),
    fixtures: noRolls(),
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /ResourceGroupNotFound/);
  assert.match(r.out, /UNKNOWN/);
});

test('SHELL: a whatif run that rendered no Container App passes without touching the Actions API', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    // No fixtures and no az fixtures at all: reaching gh or az here exits 99.
    env: estateEnv({ DEPLOY_APPS_ENABLED: 'false', measuredAt: '' }),
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /rendered no Container App/);
});

test('SHELL: deployAppsEnabled=true with NO pin exported still short-circuits, and says which fact it used', { skip: shellSkip }, () => {
  // The other direction of the same guard: a from-scratch estate can render
  // apps while the re-pin exported nothing. Reaching az here would exit 99.
  const r = runStep(ESTATE_STEP, {
    env: estateEnv({ measuredAt: '' }),
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /exported no appImageTags pin/);
});

// ---------------------------------------------------------------------------
// THE #3676 HEADLINE: the gate watched ONE app out of TWENTY.
//
// Everything above this line exercises loom-console, which is the app the gate
// has always watched. The tests below are the ones that discriminate: a
// NON-console app is overwritten mid-apply while the console is perfectly
// healthy. At head that is exit 0 with no signal — both lanes green, no heal,
// which is this issue's original shape verbatim. The mutation control below
// (`only the console pinned`) reproduces the head configuration through the
// SAME step body, so the RED and the GREEN differ by the population watched
// and nothing else.
// ---------------------------------------------------------------------------

/** A non-console estate: console healthy, loom-mirroring reverted under it. */
const MIRRORING_ROLLED = '150d2937336415545a771fe12f0d7b2fba2093d8';
const MIRRORING_APPLIED = '83e7cab61e8c978de3352b21b05551e4bb85d7a6';

const mixedEstate = () => [
  { name: 'loom-console', image: `acr1.azurecr.io/loom-console:${ROLLED}` },
  { name: 'loom-mirroring', image: `acr1.azurecr.io/loom-mirroring:${MIRRORING_APPLIED}` },
];

/** loom-mirroring's own history: roll lands, the apply puts the old tag back. */
const MIRRORING_REVERTED = [
  revOf('loom-mirroring', 'loom-mirroring--0000041', '2026-08-19T05:46:46+00:00', MIRRORING_APPLIED, 0),
  revOf('loom-mirroring', 'loom-mirroring--0000042', '2026-08-19T07:04:56+00:00', MIRRORING_ROLLED, 0),
  revOf('loom-mirroring', 'loom-mirroring--0000043', '2026-08-19T07:10:19+00:00', MIRRORING_APPLIED, 100),
];

const healthyConsoleRolls = () => ({
  'roll-runs.json': rollRunsPayload([
    { id: 32004219673, display_title: `roll ${ROLLED} (build-triggered)`, head_sha: 'deadbeef', updated_at: '2026-08-19T07:15:30Z' },
  ]),
  'full-runs.json': rollRunsPayload([]),
  'jobs-32004219673.json': { jobs: [{ name: 'Roll image + validate live URL', conclusion: 'success' }] },
});

test('SHELL #3676: a NON-console app overwritten mid-apply is RED — the silent half, estate-wide', { skip: shellSkip }, () => {
  const r = runStep(ESTATE_STEP, {
    azList: mixedEstate(),
    azRevisionsByApp: {
      'loom-console': [rev('loom-console--0000756', '2026-08-19T07:19:48+00:00', ROLLED, 100)],
      'loom-mirroring': MIRRORING_REVERTED,
    },
    env: estateEnv({
      consoleTag: ROLLED,
      measuredAt: AUG19_MEASURED_AT,
      pins: { LOOM_MIRRORING_TAG: MIRRORING_APPLIED },
    }),
    fixtures: healthyConsoleRolls(),
  });
  assert.equal(
    r.status, 1,
    `loom-mirroring's own revision history records roll -> revert inside the window; the gate must go RED on it ` +
      `even though loom-console is healthy. Got ${r.status}:\n${r.out}`,
  );
  assert.match(r.out, /loom-mirroring/, 'the verdict must NAME the app that regressed');
  assert.match(r.out, new RegExp(MIRRORING_ROLLED), 'and the SHA it was overwritten from');
  assert.match(
    r.out, /estate-vs-roll \[loom-console\] OK/,
    'the healthy app must still be reported OK by name — a single estate-wide red that does not say WHICH app ' +
      'sends the reader to the wrong container',
  );
});

test('SHELL #3676 MUTATION CONTROL: the SAME estate with only the console pinned goes GREEN — that is head', { skip: shellSkip }, () => {
  // The needle is the WATCHED POPULATION, nothing else. Identical az list,
  // identical revision histories, identical Actions API. Dropping
  // LOOM_MIRRORING_TAG makes loom-mirroring out-of-scope, which is exactly what
  // the head gate's hard-coded `-n loom-console` did to nineteen apps — and the
  // reverted app sails through with the run green.
  const r = runStep(ESTATE_STEP, {
    azList: mixedEstate(),
    azRevisionsByApp: {
      'loom-console': [rev('loom-console--0000756', '2026-08-19T07:19:48+00:00', ROLLED, 100)],
      'loom-mirroring': MIRRORING_REVERTED,
    },
    env: estateEnv({ consoleTag: ROLLED, measuredAt: AUG19_MEASURED_AT }),
    fixtures: healthyConsoleRolls(),
  });
  assert.equal(
    r.status, 0,
    `CONTROL: with loom-mirroring outside the watched population the identical revert is invisible — if this ` +
      `ever fails, the test above is no longer discriminating:\n${r.out}`,
  );
  assert.match(r.out, /loom-mirroring is out of scope/,
    'and it must SAY it is not looking, rather than dropping the app silently');
});

test('SHELL #3676: an app whose history could not be read fails the WHOLE gate, even with a healthy console', { skip: shellSkip }, () => {
  // Per-app UNKNOWN. "I could not look at loom-mirroring" must not be spent as
  // "loom-mirroring is fine" just because loom-console read cleanly.
  const r = runStep(ESTATE_STEP, {
    azList: mixedEstate(),
    azRevisionsByApp: {
      'loom-console': [rev('loom-console--0000756', '2026-08-19T07:19:48+00:00', ROLLED, 100)],
      'loom-mirroring': { fail: 'ERROR: (AuthorizationFailed) no authorization to read loom-mirroring' },
    },
    env: estateEnv({
      consoleTag: ROLLED,
      measuredAt: AUG19_MEASURED_AT,
      pins: { LOOM_MIRRORING_TAG: MIRRORING_APPLIED },
    }),
    fixtures: healthyConsoleRolls(),
  });
  assert.equal(r.status, 1, `an unread app is UNKNOWN, which fails closed:\n${r.out}`);
  assert.match(r.out, /AuthorizationFailed/, 'R7: it must quote az rather than invent a cause');
  assert.match(r.out, /loom-mirroring/);
});

// ---------------------------------------------------------------------------
// SHELL — THE AUTO-HEAL (#3799). Detection was the previous change; this is the
// part that puts the image back. Everything below runs the REAL step body with
// a stubbed `gh workflow run` that RECORDS rather than dispatches, so "one
// attempt", "only on a definite verdict" and "verified against the estate" are
// measured properties rather than claims in a comment.
// ---------------------------------------------------------------------------

const HEAL_STEP = 'Roll the estate FORWARD to the image this apply overwrote';

/**
 * A roll-forward request line, in the NDJSON shape the gate now writes (#3676).
 *
 * It used to be a bare SHA, which could only ever describe ONE app and one
 * lane. Tests write it through this helper rather than by hand so a change to
 * the contract breaks in one place instead of seven.
 */
const healRequest = ({ workflow = 'loom-roll-and-validate.yml', kind = 'console', sha, apps = ['loom-console'], boundary = 'commercial', why = 'test fixture' }) =>
  `${JSON.stringify({ workflow, kind, sha, boundary, apps, why })}\n`;

const HEAL_REQ_FILE = 'estate-heal-request.ndjson';

/** The env the heal step needs; the harness asserts the declared keys are here. */
const healEnv = (over = {}) => ({
  GH_TOKEN: 'x',
  DEPLOY_SUB: '',
  AZURE_LOCATION: 'centralus',
  GITHUB_REPOSITORY: 'acme/csa-inabox',
  GITHUB_REF_NAME: 'main',
  LOOM_HEAL_POLLS: '3',
  LOOM_HEAL_SLEEP_SECONDS: '0',
  ...over,
});

test('SHELL #3799 END TO END: the gate writes the request, the heal step dispatches THAT sha and verifies recovery', { skip: shellSkip }, () => {
  // ONE workspace across BOTH steps, because $RUNNER_TEMP is the hand-off. Two
  // separate temp dirs would let the wiring be completely broken and still pass.
  const ctx = newStepCtx();
  try {
    const gate = runStep(ESTATE_STEP, {
      ctx,
      azList: estateAt(AUG19_APPLIED),
      azRevisionsByApp: { 'loom-console': AUG19_REVISIONS_WEIGHTED },
      env: estateEnv({ consoleTag: AUG19_APPLIED, measuredAt: AUG19_MEASURED_AT }),
      fixtures: noRolls(),
    });
    assert.equal(gate.status, 1, `the gate must detect the revert first:\n${gate.out}`);
    assert.deepEqual(gate.dispatches, [], 'the GATE never dispatches — it detects; the heal step acts');

    const heal = runStep(HEAL_STEP, {
      ctx,
      // Poll 1 still sees the reverted estate; poll 2 sees the roll landed.
      azRevisionsByApp: {
        'loom-console': {
          revisions: AUG19_REVISIONS_WEIGHTED,
          then: [
            ...AUG19_REVISIONS_WEIGHTED.map((r) => ({ ...r, trafficWeight: 0 })),
            rev('loom-console--0000784', '2026-08-19T07:40:00+00:00', AUG19_ROLLED, 100),
          ],
        },
      },
      env: healEnv({ AZ_REV_SWITCH_AT: '2' }),
    });
    assert.equal(heal.status, 0, `recovery was observed, so the heal step itself succeeded:\n${heal.out}`);
    assert.equal(heal.dispatches.length, 1, `exactly ONE dispatch, no loop; got ${JSON.stringify(heal.dispatches)}`);
    assert.match(heal.dispatches[0], /workflow run loom-roll-and-validate\.yml/);
    assert.match(
      heal.dispatches[0], new RegExp(`image_tag=${AUG19_ROLLED}`),
      'it must roll forward to the image the apply OVERWROTE — read off the estate, not the tag we applied',
    );
    assert.match(heal.out, /AUTO-HEAL VERIFIED/);
    assert.match(
      heal.out, /deploy still reports FAILURE/,
      'healing must not read as absolution — the run is red because the regression happened',
    );
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3799 MUTATION CONTROL: with NO request file the heal step dispatches nothing and exits 0', { skip: shellSkip }, () => {
  // The gate fails for four reasons and only one is actionable. This is what an
  // UNKNOWN or a DRIFTED verdict leaves behind: an empty request.
  const r = runStep(HEAL_STEP, { env: healEnv() });
  assert.equal(r.status, 0, `no request is not a failure of the heal step:\n${r.out}`);
  assert.deepEqual(
    r.dispatches, [],
    'CONTROL: if this ever dispatches, the "only a definite regression may dispatch" property is gone and the ' +
      'gate could roll a healthy estate backwards on a DRIFTED verdict',
  );
  assert.match(r.out, /dispatches NOTHING/);
});

test('SHELL #3799: recovery that is never observed is reported NOT VERIFIED — and dispatched exactly once', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    writeFileSync(join(ctx.runnerTemp, HEAL_REQ_FILE), healRequest({ sha: AUG19_ROLLED }));
    const r = runStep(HEAL_STEP, {
      ctx,
      azRevisionsByApp: { 'loom-console': AUG19_REVISIONS_WEIGHTED }, // never heals
      env: healEnv(),
    });
    assert.equal(r.status, 1, `an unobserved recovery must not read as success:\n${r.out}`);
    assert.equal(r.dispatches.length, 1, 'one attempt, then hand off — never a dispatch storm');
    assert.match(r.out, /AUTO-HEAL NOT VERIFIED/);
    assert.match(
      r.out, /does not say the roll failed/,
      'R7: not observing recovery inside a budget is not evidence the roll failed, and the message must not say ' +
        'it is — a roll still gating on vitest/cosign/UAT looks exactly like this',
    );
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3799: a dispatch that FAILS quotes gh and never claims the estate was healed', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    writeFileSync(join(ctx.runnerTemp, HEAL_REQ_FILE), healRequest({ sha: AUG19_ROLLED }));
    const r = runStep(HEAL_STEP, {
      ctx,
      azRevisionsByApp: { 'loom-console': AUG19_REVISIONS_WEIGHTED },
      env: healEnv({ GH_DISPATCH_FAIL: '1' }),
    });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /the dispatch of loom-roll-and-validate\.yml for loom-console FAILED/);
    assert.match(r.out, /Resource not accessible by integration/, 'it must quote gh, not invent a cause (R7)');
    assert.match(r.out, /STILL running the overwritten image/);
    assert.doesNotMatch(r.out, /AUTO-HEAL VERIFIED/);
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3799: it REFUSES to dispatch when the roll lane targets a different estate', { skip: shellSkip }, () => {
  // loom-roll-and-validate.yml is hard-pinned to rg-csa-loom-admin-centralus;
  // this deploy's region is ADOPTED from whatever hub exists. Dispatching it
  // while reconciling another region would roll an estate this run never
  // touched — a heal that damages a different estate is worse than no heal.
  const ctx = newStepCtx();
  try {
    writeFileSync(join(ctx.runnerTemp, HEAL_REQ_FILE), healRequest({ sha: AUG19_ROLLED }));
    const r = runStep(HEAL_STEP, { ctx, env: healEnv({ AZURE_LOCATION: 'eastus2' }) });
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.dispatches, [], 'nothing may be dispatched at an estate this run did not apply to');
    assert.match(r.out, /rg-csa-loom-admin-eastus2/);
    assert.match(r.out, /rg-csa-loom-admin-centralus/);
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3799: a request that is not a 40-hex SHA is refused before any dispatch', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    writeFileSync(join(ctx.runnerTemp, HEAL_REQ_FILE), healRequest({ sha: 'latest' }));
    const r = runStep(HEAL_STEP, { ctx, env: healEnv() });
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(r.dispatches, []);
    assert.match(r.out, /not a 40-hex commit SHA/);
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3676: a regressed app with NO roll lane is reported loudly and NEVER mis-dispatched', { skip: shellSkip }, () => {
  // The defect this replaces: the heal step dispatched loom-roll-and-validate
  // unconditionally, and that lane hard-codes APP_NAME: loom-console. Aiming it
  // at loom-mirroring would have rolled the CONSOLE and then reported a healed
  // estate — a false receipt is strictly worse than an admitted gap.
  const ctx = newStepCtx();
  try {
    writeFileSync(
      join(ctx.runnerTemp, HEAL_REQ_FILE),
      healRequest({
        workflow: null, kind: null, sha: MIRRORING_ROLLED, apps: ['loom-mirroring'],
        why: 'NO automated roll lane exists in this repository for this app.',
      }),
    );
    const r = runStep(HEAL_STEP, { ctx, env: healEnv() });
    assert.equal(r.status, 1, `an un-healable regression is not a pass:\n${r.out}`);
    assert.deepEqual(
      r.dispatches, [],
      'NOTHING may be dispatched for an app no lane can roll — a mis-aimed heal invents a receipt',
    );
    assert.match(r.out, /loom-mirroring/);
    assert.match(r.out, /CANNOT be auto-healed/);
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3676: a data-plane regression dispatches loom-dataplane-roll with the app NAMED', { skip: shellSkip }, () => {
  // loom-unity IS rollable, by a different lane with different inputs. The
  // dispatch must carry apps/tag/boundary/resource_group — an `image_tag` here
  // would silently do nothing, and the poll would then report NOT VERIFIED for
  // a reason that has nothing to do with the estate.
  const ctx = newStepCtx();
  try {
    writeFileSync(
      join(ctx.runnerTemp, HEAL_REQ_FILE),
      healRequest({
        workflow: 'loom-dataplane-roll.yml', kind: 'dataplane',
        sha: AUG19_ROLLED, apps: ['loom-unity'],
      }),
    );
    const r = runStep(HEAL_STEP, {
      ctx,
      azRevisionsByApp: {
        'loom-unity': {
          revisions: [revOf('loom-unity', 'loom-unity--0000010', '2026-08-19T07:10:19+00:00', AUG19_APPLIED, 100)],
          then: [revOf('loom-unity', 'loom-unity--0000011', '2026-08-19T07:40:00+00:00', AUG19_ROLLED, 100)],
        },
      },
      env: healEnv({ AZ_REV_SWITCH_AT: '2' }),
    });
    assert.equal(r.status, 0, `the roll landed on the second poll, so the heal step succeeded:\n${r.out}`);
    assert.equal(r.dispatches.length, 1, JSON.stringify(r.dispatches));
    assert.match(r.dispatches[0], /workflow run loom-dataplane-roll\.yml/);
    assert.match(r.dispatches[0], /apps=loom-unity/);
    assert.match(r.dispatches[0], new RegExp(`tag=${AUG19_ROLLED}`));
    assert.match(r.dispatches[0], /resource_group=rg-csa-loom-admin-centralus/,
      'the data-plane lane defaults to a literal centralus; this deploy ADOPTS its region, so it must be NAMED');
    assert.doesNotMatch(r.dispatches[0], /image_tag=/,
      'image_tag is the CONSOLE lane input — sending it here would be silently ignored');
  } finally {
    ctx.dispose();
  }
});

test('SHELL #3799: an unreadable revision history during the poll never reads as recovery', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    writeFileSync(join(ctx.runnerTemp, HEAL_REQ_FILE), healRequest({ sha: AUG19_ROLLED }));
    const r = runStep(HEAL_STEP, {
      ctx,
      env: healEnv({ AZ_REV_ERR: 'ERROR: (AuthorizationFailed) The client does not have authorization' }),
    });
    assert.equal(r.status, 1, `"I could not look" is not "it healed":\n${r.out}`);
    assert.match(r.out, /establishes NOTHING about recovery/);
    assert.match(r.out, /AuthorizationFailed/);
  } finally {
    ctx.dispose();
  }
});

test('CONTRACT #3799: the heal step is wired to the gate, and to the file the gate writes', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const gate = stepBodyByName(yaml, 'Estate must not be BEHIND the last successful roll (#3676)');
  const heal = stepBodyByName(yaml, 'Roll the estate FORWARD to the image this apply overwrote (#3799)');
  assert.ok(heal, 'the auto-heal step is gone — a detected revert would again sit there until something unrelated merges');

  // ANCHORED, AND AGAINST THE STEP — NOT AGAINST THE FILE.
  //
  // The first version of this assertion matched the `if:` string anywhere in a
  // 2332-line workflow and had no end anchor, so appending a condition to the
  // step's own `if:` passed it. Measured: appending
  // `&& inputs.run_mode == 'full'` — which is EMPTY on `schedule`, i.e. it
  // silently kills auto-heal on exactly the nightly runs the 2026-08-19
  // incident happened on — left the suite at 122/122 green. Every shell test
  // executes the extracted `run:` body directly, so nothing else in this file
  // ever observes the condition the runner evaluates.
  assert.match(
    heal, /^\s+if: always\(\) && steps\.estate_behind\.conclusion == 'failure'\s*$/m,
    'the heal step must run on EXACTLY "the gate step failed" — no extra condition. Anything ANDed onto it can ' +
      'scope the heal away from a trigger class (a `run_mode`/`inputs.*` term is empty on schedule) while every ' +
      'other test in this file still passes.',
  );
  // Same literal path on both sides. `$RUNNER_TEMP/x` in one step and
  // `$RUNNER_TEMP/y` in the other is a hand-off that silently never happens.
  // It became NDJSON when the gate went estate-wide (#3676): one dispatch per
  // line, because a single bare SHA cannot say WHICH app regressed and the heal
  // lane differs per app.
  const path = /estate-heal-request\.ndjson/;
  assert.match(gate, path, 'the gate must truncate + name the request file');
  assert.match(heal, path, 'and the heal step must read the same one');
  assert.match(gate, /--heal-request "\$HEAL_REQ"/, 'the CLI needs the path or it writes no request at all');
  assert.equal(
    (gate.match(/--heal-request "\$HEAL_REQ"/g) || []).length, 3,
    'EVERY CLI call site must pass it: a regression can be reached from more than one of them, and a site that ' +
      'omits it detects the revert and then silently declines to heal it',
  );
  assert.match(gate, /: > "\$HEAL_REQ"/, 'and it must be truncated first, so a request can only describe THIS run');

  assert.match(heal, /gh workflow run "\$WF"/, 'it must dispatch the lane the REQUEST names, not one lane for every app');
  assert.match(
    heal, /loom-roll-and-validate\.yml/,
    'and the console lane must still be reachable — it is the writer of the app the incident happened to',
  );
  assert.match(heal, /image_tag=\$\{TARGET\}/, 'with the recovered SHA');
  assert.match(heal, /serving-tag/, 'and verify recovery through the same tested serving logic the gate used');
  for (const re of [/continue-on-error/, /\|\|\s*true/, /2>\s*\/dev\/null/]) {
    assert.ok(!re.test(heal), `the auto-heal step discards a result (${re}); a heal that cannot fail is not a heal`);
  }
  assert.match(heal, /DISPATCH_RC=\$\?/, 'the dispatch must capture its own exit code rather than infer one');
  assert.match(heal, /2> "\$DISPATCH_ERR"/, 'and keep stderr, which is the only thing that says WHY it failed');
  assert.ok(
    !/gh run list|actions\/runs/.test(heal),
    'recovery must be verified against the ESTATE, not the Actions API listing — that index is the source whose ' +
      'lag produced the 2026-08-19 miss in the first place',
  );
  // THE KNOB MUST NOT BECOME THE BYPASS. LOOM_HEAL_POLLS / _SLEEP_SECONDS exist
  // so the extracted-step tests run in milliseconds. If the workflow itself ever
  // sets them, the verification budget becomes a value somebody can quietly edit
  // to nothing — the narrow-bypass shape this repo keeps finding. Nothing in CI
  // sets them, and this asserts that stays true.
  assert.ok(
    !/^\s*LOOM_HEAL_(POLLS|SLEEP_SECONDS):/m.test(yaml),
    'the deploy workflow now SETS a heal-poll knob. Those defaults are the verification budget; pinning them in ' +
      'the workflow makes the budget editable without touching this test.',
  );
});

test('CONTRACT #3799: the estate the heal step would roll is DERIVED from the roll lane, not restated', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const heal = stepBodyByName(yaml, 'Roll the estate FORWARD to the image this apply overwrote (#3799)');
  assert.match(heal, /RG_NAME:/, 'it must read the roll lane\'s own RG_NAME');
  assert.match(heal, /loom-roll-and-validate\.yml/);
  // CONTROL: the derivation only works while the roll lane still declares it at
  // two-space indent, so assert the shape the awk actually matches.
  const rollYaml = readNorm(ROLL_WORKFLOW);
  assert.match(
    rollYaml, /^ {2}RG_NAME: rg-csa-loom-admin-centralus$/m,
    'the roll lane no longer declares RG_NAME where the heal step reads it; the heal step would then refuse every ' +
      'dispatch (safe, and useless) rather than roll the estate forward',
  );
});

// ---------------------------------------------------------------------------
// THE SECOND SHARED-STATE STOMP: THE ACR FIREWALL LEASE (#3676, comment)
//
// The container image is not the only thing these two lanes write over each
// other. On the SAME night, in the same window, five of six app image builds
// failed — not on a build error, on the registry refusing the push.
//
// ROOT CAUSE, MEASURED — and it is neither of the two candidates the report
// listed. The lease did not expire, and no lane released it under the holder:
//
//   07:05:29-07:07:26  roll 32004219673 holds the lease (ttl 15m), releases it
//   07:07:45-07:09:07  deploy 32004118361 holds it for its image preflight
//   07:09:09           the deploy's `az deployment sub create` STARTS
//   07:09:51-07:10:43  the roll holds + releases a second time
//   07:11:16           build 32004290228 takes the lease, TTL 120m, opens ACR
//   07:17:06           last SUCCESSFUL push  (loom-mirroring)
//   07:17:23           first `denied: client with IP ...`  (loom-activator)
//   07:23:58           the apply FINISHES
//   07:35:07           the build's own release reads owner='none'
//
// The build had ~96 minutes of TTL left, so it did not expire. The last
// release by anyone before the lock was 07:10:43, before the build even
// claimed, so nothing released it under the holder. What closed the registry
// was the ARM apply: the template carries
// Microsoft.ContainerRegistry/registries/<acr>, an ARM resource PUT re-asserts
// publicNetworkAccess and REPLACES the resource's tags, and the lease IS four
// ARM tags on that resource. The deploy's own what-if said so at 07:05:39:
//
//     - tags.loomAcrFwExpiresEpoch / HolderUrl / Owner / SinceUtc
//     ~ properties.networkRuleSet.defaultAction: "Deny" => "Allow"
//
// So the fix is the same shape as the image fix: the writer must hold the
// mutex. It needs a CLAIM-ONLY mode, because that writer must not make the
// registry public for the duration of an apply.
// ---------------------------------------------------------------------------

const LEASE_SCRIPT = join(REPO_ROOT, 'scripts', 'csa-loom', 'acr-firewall-lease.sh');
const BUILD_WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'build-fiab-images-acr-tasks.yml');

/**
 * The `az` stub is lifted from the lease's own vetted self-test
 * (scripts/ci/test-acr-firewall-lease.sh) so the two cannot disagree about what
 * `az` looks like. It models ONE registry's firewall state and ARM tags in a
 * file; every string asserted on below comes from the REAL script.
 */
const AZ_LEASE_STUB = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'STATE="${STATE:?}"',
  '. "$STATE"',
  '_put() { sed -i "s|^${1}=.*|${1}=${2}|" "$STATE"; }',
  'QUERY=""; ARGS=()',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in',
  '    --query) QUERY="$2"; shift 2 ;;',
  '    --subscription) shift 2 ;;',
  '    -o|--output) shift 2 ;;',
  '    *) ARGS+=("$1"); shift ;;',
  '  esac',
  'done',
  'set -- "${ARGS[@]:-}"',
  'case "${1:-}:${2:-}" in',
  '  acr:show)',
  '    case "$QUERY" in',
  "      id)                           printf '/subscriptions/0/resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/acrtest\\n' ;;",
  "      publicNetworkAccess)          printf '%s\\n' \"$PNA\" ;;",
  "      networkRuleSet.defaultAction) printf '%s\\n' \"$DA\" ;;",
  "      tags.loomAcrFwOwner)          printf '%s\\n' \"$OWNER\" ;;",
  "      tags.loomAcrFwExpiresEpoch)   printf '%s\\n' \"$EXPIRES\" ;;",
  "      tags.loomAcrFwHolderUrl)      printf '%s\\n' \"$URL\" ;;",
  "      *) printf '\\n' ;;",
  '    esac ;;',
  '  acr:update)',
  '    echo "ACR_UPDATE_CALLED" >> "$STATE.calls"',
  '    PREV=""',
  '    for a in "$@"; do',
  '      case "$a" in',
  '        true)  [ "$PREV" = "--public-network-enabled" ] && _put PNA Enabled ;;',
  '        false) [ "$PREV" = "--public-network-enabled" ] && _put PNA Disabled ;;',
  '        Allow) _put DA Allow ;;',
  '        Deny)  _put DA Deny ;;',
  '      esac',
  '      PREV="$a"',
  '    done ;;',
  '  tag:update)',
  '    [ "$TAGWRITE" = "ok" ] || { echo "AuthorizationFailed" >&2; exit 1; }',
  '    for a in "$@"; do',
  '      case "$a" in',
  '        loomAcrFwOwner=*)        _put OWNER "${a#*=}" ;;',
  '        loomAcrFwExpiresEpoch=*) _put EXPIRES "${a#*=}" ;;',
  '        loomAcrFwHolderUrl=*)    _put URL "${a#*=}" ;;',
  '      esac',
  '    done ;;',
  'esac',
  'exit 0',
].join('\n');

/**
 * `C:\Users\x` -> `/c/Users/x`.
 *
 * The lease script edits its state through `sed -i "$STATE"`, and under MSYS a
 * Windows-shaped path reaches sed with backslashes and the edit silently does
 * nothing — the close then "fails" through all six verify attempts and the test
 * reports a defect in the subject that is really a defect in the harness.
 * Measured while writing this: 104 seconds and a false red. CI is ubuntu and
 * never hits it, which is exactly why it has to be handled here rather than
 * discovered later.
 */
function toPosixPath(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return p.split('\\').join('/');
  return `/${m[1].toLowerCase()}/${m[2].split('\\').join('/')}`;
}

function runLease(args, { state = {}, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acr-lease-'));
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'az'), AZ_LEASE_STUB);
    chmodSync(join(binDir, 'az'), 0o755);
    const statePath = join(dir, 'state.env');
    const s = { PNA: 'Disabled', DA: 'Deny', OWNER: '', EXPIRES: '', URL: '', TAGWRITE: 'ok', ...state };
    writeFileSync(statePath, Object.entries(s).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    const ghEnv = join(dir, 'github_env');
    const ghOut = join(dir, 'github_output');
    writeFileSync(ghEnv, '');
    writeFileSync(ghOut, '');
    const res = spawnSync('bash', [toPosixPath(LEASE_SCRIPT), ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        // EXPLICITLY CLEARED, not merely "not set". scripts/ci/test-acr-firewall-lease.sh
        // runs earlier in the SAME guardrails job, drives this script with
        // GITHUB_ACTIONS=true against a REAL $GITHUB_ENV, and therefore used to
        // leak its fixture's ACR_LEASE_STATE=held into every later step. This
        // suite then inherited it, and "a process that never held the lease"
        // went red in CI while passing locally. Inheriting ambient state is how
        // a harness ends up testing a different program than it claims to.
        ACR_LEASE_STATE: '',
        LOOM_ACR_LEASE_OWNER: '',
        ...env,
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        STATE: toPosixPath(statePath),
        GITHUB_ACTIONS: 'true',
        GITHUB_ENV: toPosixPath(ghEnv),
        GITHUB_OUTPUT: toPosixPath(ghOut),
        GITHUB_REPOSITORY: 'acme/csa-inabox',
        GITHUB_RUN_ID: '999',
        LOOM_ACR_LEASE_OPEN_SECONDS: '0',
        LOOM_ACR_LEASE_SETTLE_SECONDS: '0',
        LOOM_ACR_LEASE_WAIT_MINUTES: '0',
        LOOM_ACR_LEASE_TTL_MINUTES: '60',
        LOOM_ACR_CLOSE_ATTEMPTS: '2',
        LOOM_ACR_CLOSE_RETRY_SECONDS: '0',
      },
    });
    const after = Object.fromEntries(
      readFileSync(statePath, 'utf8').split('\n').filter(Boolean).map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i), l.slice(i + 1)];
      }),
    );
    let calls = '';
    try { calls = readFileSync(`${statePath}.calls`, 'utf8'); } catch { calls = ''; }
    return {
      status: res.status,
      out: `${res.stdout ?? ''}${res.stderr ?? ''}`,
      state: after,
      calls,
      ghEnv: readFileSync(ghEnv, 'utf8'),
      ghOut: readFileSync(ghOut, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const future = () => String(Math.floor(Date.now() / 1000) + 3600);

test('LEASE: --no-open takes the mutex and leaves the firewall SHUT', { skip: shellSkip }, () => {
  const r = runLease(['acquire', '--acr', 'acrtest', '--no-open'], { env: { LOOM_ACR_LEASE_OWNER: 'deployRun' } });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.state.OWNER, 'deployRun', 'the mutex must actually be taken');
  assert.equal(r.state.PNA, 'Disabled', 'claim-only must NOT make the registry publicly reachable');
  assert.equal(r.state.DA, 'Deny');
  assert.equal(r.calls, '', 'claim-only must not call `az acr update` at all');
  assert.match(r.out, /CLAIM-ONLY/);
});

test('LEASE: CONTROL — without --no-open, acquire still opens (no regression)', { skip: shellSkip }, () => {
  const r = runLease(['acquire', '--acr', 'acrtest'], { env: { LOOM_ACR_LEASE_OWNER: 'buildRun' } });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.state.OWNER, 'buildRun');
  assert.equal(r.state.PNA, 'Enabled', 'the ordinary push path must still get an open registry');
  assert.equal(r.state.DA, 'Allow');
});

test('LEASE: --no-open still REFUSES behind a live foreign holder (bounded, loud)', { skip: shellSkip }, () => {
  const r = runLease(['acquire', '--acr', 'acrtest', '--no-open'], {
    state: { OWNER: 'buildRun', EXPIRES: future(), URL: 'https://github.com/acme/csa-inabox/actions/runs/32004290228' },
    env: { LOOM_ACR_LEASE_OWNER: 'deployRun' },
  });
  assert.notEqual(r.status, 0, 'a deploy must not rewrite the registry while a build holds it');
  assert.equal(r.state.OWNER, 'buildRun', 'the holder must be left alone');
  assert.match(r.out, /TIMED OUT/);
  assert.match(r.out, /32004290228/, 'the refusal must name the run that holds it');
});

test('LEASE: acquire PERSISTS its state to $GITHUB_ENV so a later STEP can read it', { skip: shellSkip }, () => {
  const r = runLease(['acquire', '--acr', 'acrtest'], { env: { LOOM_ACR_LEASE_OWNER: 'buildRun' } });
  assert.match(r.ghEnv, /^ACR_LEASE_STATE=held$/m,
    'acquire and release run in different shells in every CI caller; without this the state is always back at ' +
      'its default by release time and "my lease was erased" cannot be told from "I never had one"');
});

test('LEASE: acquire PUBLISHES lease_state to $GITHUB_OUTPUT — the cross-JOB hand-off (BLOCKER)', { skip: shellSkip }, () => {
  // $GITHUB_ENV reaches SUBSEQUENT steps only, and this script is a CHILD of
  // the step that calls it. The build lane's step used to do
  //     bash acr-firewall-lease.sh acquire ...
  //     echo "lease_state=${ACR_LEASE_STATE:-none}" >> "$GITHUB_OUTPUT"
  // which reads its OWN shell, where the variable was never set — measured
  // against the repo's az stub, the lease was HELD and the output said `none`.
  // The whole cross-job hand-off was inert and the erased-lease branch was
  // unreachable in the one workflow that needed it. The previous contract test
  // asserted only that three YAML strings EXISTED, which is presence, not
  // enforcement — this repo's own recurring class.
  const r = runLease(['acquire', '--acr', 'acrtest'], { env: { LOOM_ACR_LEASE_OWNER: 'buildRun' } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.ghOut, /^lease_state=held$/m,
    `the step output must carry the REAL state; it read:\n${r.ghOut || '(empty)'}`);
  assert.doesNotMatch(r.ghOut, /^lease_state=none$/m);
});

test('LEASE: claim-only publishes a DISTINCT state, exactly once', { skip: shellSkip }, () => {
  const r = runLease(['acquire', '--acr', 'acrtest', '--no-open'], { env: { LOOM_ACR_LEASE_OWNER: 'deployRun' } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.ghOut, /^lease_state=held-claim-only$/m);
  assert.equal(
    (r.ghOut.match(/^lease_state=/gm) || []).length, 1,
    `lease_state was written ${(r.ghOut.match(/^lease_state=/gm) || []).length} times; a duplicated output key ` +
      `leaves the result depending on undocumented runner precedence. Output was:\n${r.ghOut}`,
  );
  assert.equal((r.ghEnv.match(/^ACR_LEASE_STATE=/gm) || []).length, 1);
});

test('LEASE: acquire must NOT export LOOM_ACR_LEASE_OWNER — that hijacks every later lease call', { skip: shellSkip }, () => {
  // LOOM_ACR_LEASE_OWNER is an INPUT override (_lease_parse_args prefers it
  // over the derived id), so putting it in $GITHUB_ENV rewrites the identity of
  // every subsequent acquire/release in the job. Measured on the first CI run
  // of this PR: the guardrails job runs scripts/ci/test-acr-firewall-lease.sh,
  // which drives the real script under GITHUB_ACTIONS=true against a real
  // $GITHUB_ENV, so the self-test's fixture owner ('runA') and state leaked into
  // every later step. The owner needs no carrying — it derives to
  // gha:<repo>:<run id>:<attempt>, identical in both jobs of one run.
  const r = runLease(['acquire', '--acr', 'acrtest', '--no-open'], { env: { LOOM_ACR_LEASE_OWNER: 'deployRun' } });
  assert.doesNotMatch(r.ghEnv, /^LOOM_ACR_LEASE_OWNER=/m,
    `acquire wrote an owner override into $GITHUB_ENV; it read:\n${r.ghEnv}`);
});

test('LEASE: a holder whose lease was ERASED says so, and names the ARM re-render', { skip: shellSkip }, () => {
  // The live 07:35:07 state: this run held the lease, the owner tag now reads
  // 'none', and no one else took over.
  const r = runLease(['release', '--acr', 'acrtest'], {
    state: { PNA: 'Enabled', DA: 'Allow', OWNER: 'none', EXPIRES: '0' },
    env: { LOOM_ACR_LEASE_OWNER: 'buildRun', ACR_LEASE_STATE: 'held' },
  });
  assert.match(r.out, /THE LEASE ON 'acrtest' WAS ERASED WHILE THIS PROCESS HELD IT/);
  assert.match(r.out, /#3676/);
  assert.match(r.out, /is not allowed access/, 'it must connect the cause to the symptom the operator actually saw');
  assert.equal(r.state.PNA, 'Disabled', 'and it must still fail closed');
});

test('LEASE: a CLAIM-ONLY holder does NOT accuse itself — its own apply erased the lease', { skip: shellSkip }, () => {
  // The deploy takes the claim-only lease, its apply deletes the loomAcrFw*
  // tags (#3681), and its release then sees owner=''. Emitting the foreign-
  // erasure ::error:: there would put a red annotation on EVERY healthy nightly
  // whose remediation is "investigate this run" — cry-wolf, and an R7 violation
  // because the code knows exactly who did it.
  const r = runLease(['release', '--acr', 'acrtest'], {
    state: { PNA: 'Disabled', DA: 'Deny', OWNER: 'none', EXPIRES: '0' },
    env: { LOOM_ACR_LEASE_OWNER: 'deployRun', ACR_LEASE_STATE: 'held-claim-only' },
  });
  assert.doesNotMatch(r.out, /WAS ERASED WHILE THIS PROCESS HELD IT/,
    'a claim-only holder must not report its own expected tag deletion as a foreign erasure');
  assert.doesNotMatch(r.out, /::error::.*lease/i, 'and must not emit an error annotation for it at all');
  assert.match(r.out, /THIS RUN'S OWN ARM apply/);
  assert.match(r.out, /#3681/, 'it must point at the tracked cause rather than at an investigation');
  assert.equal(r.state.PNA, 'Disabled', 'and it must still fail closed');
});

test('LEASE: CHAIN — acquire --no-open then release, carrying the state acquire actually produced', { skip: shellSkip }, () => {
  // The two halves are covered separately above, which leaves the LINK between
  // them uncovered: acquire could persist one spelling and release check
  // another and both tests would still pass. This runs the real pair against
  // ONE registry, feeds release exactly the ACR_LEASE_STATE that acquire wrote
  // to $GITHUB_ENV, and simulates the apply in between by wiping the tags the
  // way an ARM PUT does.
  const dir = mkdtempSync(join(tmpdir(), 'acr-chain-'));
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'az'), AZ_LEASE_STUB);
    chmodSync(join(binDir, 'az'), 0o755);
    const statePath = join(dir, 'state.env');
    const write = (s) => writeFileSync(statePath, Object.entries(s).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    write({ PNA: 'Disabled', DA: 'Deny', OWNER: '', EXPIRES: '', URL: '', TAGWRITE: 'ok' });
    const ghEnv = join(dir, 'gh_env');
    writeFileSync(ghEnv, '');

    const base = {
      ...process.env,
      ACR_LEASE_STATE: '',
      LOOM_ACR_LEASE_OWNER: 'deployRun',
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      STATE: toPosixPath(statePath),
      GITHUB_ACTIONS: 'true',
      GITHUB_ENV: toPosixPath(ghEnv),
      GITHUB_OUTPUT: toPosixPath(join(dir, 'gh_out')),
      LOOM_ACR_LEASE_OPEN_SECONDS: '0',
      LOOM_ACR_LEASE_SETTLE_SECONDS: '0',
      LOOM_ACR_LEASE_WAIT_MINUTES: '0',
      LOOM_ACR_CLOSE_ATTEMPTS: '2',
      LOOM_ACR_CLOSE_RETRY_SECONDS: '0',
    };
    writeFileSync(join(dir, 'gh_out'), '');

    const acq = spawnSync('bash', [toPosixPath(LEASE_SCRIPT), 'acquire', '--acr', 'acrtest', '--no-open'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: base });
    assert.equal(acq.status, 0, `${acq.stdout}${acq.stderr}`);

    // The state acquire actually recorded — read, not assumed.
    const envText = readFileSync(ghEnv, 'utf8');
    const carried = /^ACR_LEASE_STATE=(.+)$/m.exec(envText);
    assert.ok(carried, `acquire recorded no state; $GITHUB_ENV was:\n${envText}`);

    // The apply: an ARM PUT replaces the resource's tags (#3681).
    write({ PNA: 'Disabled', DA: 'Deny', OWNER: '', EXPIRES: '', URL: '', TAGWRITE: 'ok' });

    const rel = spawnSync('bash', [toPosixPath(LEASE_SCRIPT), 'release', '--acr', 'acrtest'],
      { cwd: REPO_ROOT, encoding: 'utf8', env: { ...base, ACR_LEASE_STATE: carried[1] } });
    const out = `${rel.stdout ?? ''}${rel.stderr ?? ''}`;
    assert.equal(rel.status, 0, out);
    assert.doesNotMatch(
      out, /WAS ERASED WHILE THIS PROCESS HELD IT/,
      `the claim-only holder accused itself. acquire recorded ${JSON.stringify(carried[1])}; release did not ` +
        'recognise it, so the two halves disagree about the spelling.',
    );
    assert.match(out, /THIS RUN'S OWN ARM apply/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LEASE: the lease self-test does not write into the CALLER\'s $GITHUB_ENV', { skip: shellSkip }, () => {
  // scripts/ci/test-acr-firewall-lease.sh runs inside loom-guardrails.yml with
  // GITHUB_ACTIONS already true. Once the lease script started recording
  // ACR_LEASE_STATE, the self-test's FIXTURE state began leaking into the real
  // job environment — 10 lines, ending ACR_LEASE_STATE=held, injected into every
  // later step. Nothing consumed it, which is exactly why it would have sat
  // there until something did. This is the control for that containment; without
  // it the fix is a line of code with nothing watching it.
  const dir = mkdtempSync(join(tmpdir(), 'acr-selftest-'));
  try {
    const callerEnv = join(dir, 'caller_github_env');
    const callerOut = join(dir, 'caller_github_output');
    writeFileSync(callerEnv, '');
    writeFileSync(callerOut, '');
    const res = spawnSync('bash', [toPosixPath(join(REPO_ROOT, 'scripts', 'ci', 'test-acr-firewall-lease.sh'))], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ACTIONS: 'true',
        GITHUB_ENV: toPosixPath(callerEnv),
        GITHUB_OUTPUT: toPosixPath(callerOut),
        ACR_LEASE_STATE: '',
        LOOM_ACR_LEASE_OWNER: '',
      },
    });
    assert.equal(res.status, 0, `the lease self-test itself failed:\n${res.stdout}${res.stderr}`);
    assert.equal(
      readFileSync(callerEnv, 'utf8'), '',
      `the self-test wrote into the caller's $GITHUB_ENV:\n${readFileSync(callerEnv, 'utf8')}`,
    );
    assert.equal(
      readFileSync(callerOut, 'utf8'), '',
      `the self-test wrote into the caller's $GITHUB_OUTPUT:\n${readFileSync(callerOut, 'utf8')}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LEASE: a process that never held the lease does NOT emit the erased-lease error', { skip: shellSkip }, () => {
  // Otherwise the message is noise on every ordinary fail-closed re-lock, and a
  // message that fires on the healthy path teaches people to ignore it.
  const r = runLease(['release', '--acr', 'acrtest'], {
    state: { PNA: 'Enabled', DA: 'Allow', OWNER: 'none', EXPIRES: '0' },
    env: { LOOM_ACR_LEASE_OWNER: 'someRun' },
  });
  assert.doesNotMatch(r.out, /WAS ERASED WHILE THIS PROCESS HELD IT/);
  assert.equal(r.state.PNA, 'Disabled');
});

test('CONTRACT: the deploy takes a CLAIM-ONLY lease before the apply and releases it always', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const take = yaml.indexOf('- name: Take the ACR firewall lease for the apply');
  const provision = yaml.indexOf('- name: Provision (idempotent)');
  const release = yaml.indexOf('- name: Release the ACR firewall lease taken for the apply');
  assert.notEqual(take, -1, 'the apply again rewrites the registry with no mutex — this is the #3676 build kill');
  assert.notEqual(release, -1, 'a lease taken and never released blocks the build lane for its whole TTL');
  assert.ok(take < provision, 'the mutex must be held BEFORE the apply, not after it');
  assert.ok(provision < release, 'and released once the apply is done, so the build lane waits minutes not the TTL');

  const takeBody = stepBodyByName(yaml, 'Take the ACR firewall lease for the apply (claim-only — #3676)');
  assert.ok(takeBody, 'take-lease step not found by exact name');
  assert.match(takeBody, /acr-firewall-lease\.sh acquire .*--no-open/,
    'it must be CLAIM-ONLY: a deploy that opens the registry for a 15-minute apply is a security regression');
  for (const re of [/continue-on-error/, /\|\|\s*true/, /2>\s*\/dev\/null/]) {
    assert.ok(!re.test(takeBody), `the lease step discards a result (${re}) — a lease that cannot fail is not a lease`);
  }

  const releaseBody = stepBodyByName(yaml, 'Release the ACR firewall lease taken for the apply (#3676)');
  assert.ok(releaseBody);
  assert.ok(!/\|\|\s*true/.test(releaseBody),
    'release exits non-zero when it cannot VERIFY the registry locked (C24/#3088); swallowing that is a green ' +
      'step over a publicly reachable registry');
  const releaseIf = yaml.slice(release, release + 400);
  assert.match(releaseIf, /if: always\(\)/,
    'a FAILED apply has written the registry too — the mutex must not outlive the writer');
});

test('CONTRACT: the estate gate reads the REVISION HISTORY, and every CLI call carries it (#3676)', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const body = stepBodyByName(yaml, 'Estate must not be BEHIND the last successful roll (#3676)');
  assert.ok(body, 'estate gate step not found by exact name');

  assert.match(
    body, /az containerapp revision list -n "\$APP"/,
    'without this read the gate is back to asking the Actions API alone — the configuration that reported OK ' +
      'while revisions 0000782 -> 0000783 recorded the revert on 2026-08-19. It must be read PER APP (#3676): a ' +
      'literal -n loom-console here is the single-app gate that left nineteen image writers unwatched',
  );
  assert.doesNotMatch(
    body, /az containerapp (show|revision list) -n loom-console/,
    'a hard-coded console witness is exactly the defect #3676 is about — the app under test comes from the ' +
      'watched-apps list, never from a literal',
  );
  assert.match(
    body, /az containerapp list -g "\$RG"/,
    'the watched population is DERIVED from the post-apply container-app list; without it the gate would need a ' +
      'second hand-maintained copy of APP_IMAGE_TAGS in shell, which is a thing that can drift',
  );
  assert.match(body, /--query "\[\]\.\{name:name, createdTime:properties\.createdTime, trafficWeight:properties\.trafficWeight, image:properties\.template\.containers\[0\]\.image\}"/,
    'the projection must carry name + createdTime + trafficWeight + image. Without the timestamp there is no ' +
      'window; without the WEIGHT (#3798) the gate reads "newest" as "serving" and a weight-0 roll reads as a ' +
      'false green — and the code falls back to recency SILENTLY enough that only this assertion keeps the real ' +
      'lane off that path.');

  // Every reachable invocation must hand the CLI the per-app revision
  // directory. The CLI makes its absence a usage error, but a call site that
  // omits it would then fail for a reason nobody reads as "the gate lost its
  // witness".
  const calls = body.split('node scripts/ci/reconcile-policy.mjs assert-estate-not-behind-roll-all').slice(1);
  assert.equal(calls.length, 3, `expected 3 CLI call sites (no-apps, no-pin, healthy); found ${calls.length}`);
  for (const [i, c] of calls.entries()) {
    // The argument list is the run of backslash-continued lines that follows.
    const args = c.split('\n').reduce((acc, l) => (acc.done ? acc : (acc.lines.push(l), acc.done = !l.trimEnd().endsWith('\\'), acc)), { lines: [], done: false }).lines.join('\n');
    assert.match(
      args, /--app-revisions "\$REVDIR"/,
      `CLI call site ${i} passes no per-app revision evidence; its args were:\n${args}`,
    );
    assert.match(args, /--measured-at/, `CLI call site ${i} passes no --measured-at, so its window is unbounded`);
    assert.match(args, /--heal-request "\$HEAL_REQ"/, `CLI call site ${i} writes no heal request, so a regression it finds cannot be repaired`);
  }
  assert.equal(
    (body.match(/\$\{LIST_ARGS\[@\]\}/g) || []).length, 2,
    'the container-app list result must reach BOTH watched-apps and the assert; the two short-circuit call ' +
      'sites pass --containers-error inline because they never ran az at all',
  );

  assert.match(body, /REV_RC=\$\?/, 'the revision read must capture its own exit code rather than infer one');
  assert.match(body, /LIST_RC=\$\?/, 'and so must the container-app list — an unreadable list is UNKNOWN, not an empty estate');
  assert.match(body, /2> "\$REVDIR\/\$APP\.err"/, 'stderr goes to a per-app file; merging it would splice az warnings into the JSON');
  for (const re of [/continue-on-error/, /\|\|\s*true/, /2>\s*\/dev\/null/]) {
    assert.ok(!re.test(body), `the estate gate discards a result (${re}) — a gate that cannot fail is not a gate`);
  }

  // The window bound comes from the re-pin step, so the two must stay wired.
  const repin = stepBodyByName(yaml, 'Re-pin appImageTags to the RUNNING images (narrows the roll race — #3676)');
  assert.match(repin, /measured_at=\$MEASURED_AT/,
    'the re-pin publishes the window start; without it the estate gate has an unbounded window and refuses');
  assert.match(yaml, /MEASURED_AT: \$\{\{ steps\.repin\.outputs\.measured_at \}\}/,
    'and the estate gate must consume that exact output');
});

test('CONTRACT: the build lane carries ACR_LEASE_STATE across the acquire/release JOB boundary', () => {
  const yaml = readNorm(BUILD_WORKFLOW);
  assert.match(yaml, /lease_state: \$\{\{ steps\.acquire\.outputs\.lease_state \}\}/,
    'acr_enable must publish the lease state; $GITHUB_ENV does not cross jobs, and without this the release ' +
      'job cannot tell an erased lease from one it never held');
  // carry_forward is awaited too: re-locking the registry under a running re-tag
  // would deny its data-plane reads (changed-app plan, plan-image-builds.mjs).
  assert.match(yaml, /needs: \[resolve, build, acr_enable, carry_forward\]/,
    'acr_restore must depend on acr_enable or it cannot read those outputs');
  assert.match(yaml, /ACR_LEASE_STATE: \$\{\{ needs\.acr_enable\.outputs\.lease_state \|\| 'none' \}\}/,
    'and it must actually consume it — a published output nobody reads is the guard-adoption gap');
  assert.ok(
    !/LOOM_ACR_LEASE_OWNER:\s*\$\{\{/.test(yaml),
    'the holder id must NOT be carried between the jobs: it is an input override that would replace the derived ' +
      'identity for every later lease call, and it derives identically in both jobs of one run anyway',
  );
  // PRESENCE IS NOT ENFORCEMENT. Every assertion above passed while the
  // hand-off was completely inert, because the acquire step re-derived
  // `${ACR_LEASE_STATE:-none}` in its OWN shell after running the script as a
  // child — always `none`. The behavioural proof that it publishes the truth is
  // the $GITHUB_OUTPUT test above; this is the shape check that the step has
  // not gone back to re-deriving it.
  const acquire = stepBodyByName(yaml, 'Acquire the ACR firewall lease (opens the registry)', 6);
  assert.ok(acquire, 'acquire step not found by name');
  assert.ok(
    !/lease_state=\$\{ACR_LEASE_STATE/.test(acquire),
    'the acquire step re-derives lease_state from its own shell again. The lease script runs as a CHILD, so that ' +
      'variable is unset there and the output is always `none` — measured, with the lease genuinely HELD.',
  );
});

// ---------------------------------------------------------------------------
// CONTRACT — the workflows still carry the shapes these decisions depend on
// ---------------------------------------------------------------------------

test('the roll lane still declares the run-name shape parseRollRunTitle expects', () => {
  const yaml = readNorm(ROLL_WORKFLOW);
  const m = /^run-name:[\s\S]*?\n(?=\S)/m.exec(yaml);
  assert.ok(m, 'loom-roll-and-validate.yml declares no run-name; every automatic roll would then advertise the ' +
    'default-branch head instead of the SHA it rolled (#2963) and the estate gate would have nothing to read.');
  const block = m[0];
  assert.match(block, /workflow_run\.head_sha/, 'the title must come from the ROLLED sha, not github.sha');
  assert.match(block, /roll \$\{\{/, 'the literal prefix `roll ` is what parseRollRunTitle anchors on');
  assert.match(block, /build-triggered/);
  assert.match(block, /manual dispatch/);
});

test('the roll lane still names the job whose conclusion means "an image actually shipped"', () => {
  const yaml = readNorm(ROLL_WORKFLOW);
  const expected = CONSOLE_ROLL_SOURCES.find((s) => s.workflow === 'loom-roll-and-validate.yml').jobPattern;
  assert.ok(
    yaml.includes(`name: ${expected}`),
    `loom-roll-and-validate.yml no longer contains a job named ${JSON.stringify(expected)}. The post-apply gate ` +
      'asks the jobs API for exactly that name; without it every run reports UNKNOWN and the deploy lane goes ' +
      'permanently red for a rename.',
  );
});

test('full-app-deploy-commercial still names the job CONSOLE_ROLL_SOURCES looks for', () => {
  const expected = CONSOLE_ROLL_SOURCES.find((s) => s.workflow === 'full-app-deploy-commercial.yml').jobPattern;
  const yaml = readNorm(join(REPO_ROOT, '.github', 'workflows', 'full-app-deploy-commercial.yml'));
  assert.ok(
    yaml.includes(`name: ${expected}`),
    `full-app-deploy-commercial.yml no longer contains a job named ${JSON.stringify(expected)}, so a roll from ` +
      'that lane would be invisible to the gate and read as a REGRESSION — a false red is how a gate gets ' +
      'switched off.',
  );
});

test('every workflow named in CONSOLE_ROLL_SOURCES exists on disk', () => {
  for (const s of CONSOLE_ROLL_SOURCES) {
    const p = join(REPO_ROOT, '.github', 'workflows', s.workflow);
    assert.doesNotThrow(() => readFileSync(p), `CONSOLE_ROLL_SOURCES names ${s.workflow}, which is not in .github/workflows`);
  }
});

// ---------------------------------------------------------------------------
// ADJACENCY — asserted on EVERY lane that carries the re-pin, not just
// Commercial (#3907).
//
// THE POPULATION IS THE POINT. A guard that examines one lane and skips two is
// the zero-population failure this repo keeps rediscovering, so the population
// is asserted FIRST and by name: a lane that quietly loses its re-pin drops out
// of `REPIN_LANES` and would otherwise take its own coverage with it.
// ---------------------------------------------------------------------------

test('POPULATION: every deploy lane that carries the #3676 re-pin is under the adjacency guard', () => {
  const lanes = REPIN_LANES.map((l) => l.lane);
  // FLOOR, pinned by name. Derivation alone cannot catch a lane that DROPS the
  // re-pin — it would simply leave the population, and a smaller population
  // still passes. These three carry it today (#3683 ported it to the two
  // sovereign lanes), so losing it is a finding about the lane.
  for (const required of ['commercial', 'gcch', 'il5']) {
    assert.ok(
      lanes.includes(required),
      `deploy-fiab-${required}.yml no longer contains a step named "Re-pin appImageTags to the RUNNING images…". ` +
        'Either the re-pin was removed — reopening the #3676 window on that boundary — or it was renamed, which ' +
        'silently drops the lane out of this guard entirely. Both are defects; neither is a reason to edit this list.',
    );
  }
  assert.ok(
    lanes.length >= 3,
    `only ${lanes.length} deploy lane(s) carry the re-pin: ${JSON.stringify(lanes)}`,
  );
  // Reported, not merely asserted: the acceptance criterion for #3907 is the
  // POPULATION, and a verdict with no population is what let the gap live.
  console.log(`# roll-race adjacency population: ${lanes.length} lane(s) — ${lanes.join(', ')}`);
});

for (const lane of REPIN_LANES) {
  test(`[${lane.lane}] the re-pin is the LAST step before the apply — nothing may sit between them`, () => {
    // ADJACENCY, not ordering. The first version of this test asserted only
    // `repin < provision`, so an arbitrarily long step could sit between them and
    // it stayed green — and one did: the ACR lease step, whose bounded wait is up
    // to EIGHT MINUTES and whose whole purpose is to wait for the roll lane, i.e.
    // exactly the writer that invalidates the measurement. A measurement is only
    // as fresh as the last thing that happens before it is used.
    const { steps, repinIdx: i } = lane;
    assert.equal(
      steps[i].id, 'repin',
      `${lane.file}: the re-pin step declares id ${JSON.stringify(steps[i].id)}, not "repin". The lane's own ` +
        'downstream `if:` conditions key on that id, and so does this guard.',
    );
    const next = steps[i + 1];
    assert.ok(next, `${lane.file}: the re-pin is the LAST step in the job — there is no apply after it at all`);
    assert.equal(
      next.id, 'provision',
      `${lane.file}: the step immediately after the re-pin is ${JSON.stringify(next.name)} (id ` +
        `${JSON.stringify(next.id)}), not the apply. Whatever it is, its duration is added to the staleness of ` +
        'the measurement the re-pin exists to keep fresh. The lanes spell the apply differently — that is why ' +
        'this asserts the id and not the display name.',
    );
  });
}

test('[commercial] the ACR firewall lease is taken BEFORE the re-pin, not between it and the apply', () => {
  // Commercial-scoped ON PURPOSE, and said so rather than implied: gcch and il5
  // have no `Take the ACR firewall lease for the apply` step at all — measured,
  // 0 occurrences in either file — because those lanes do not open the registry
  // from this job. Asserting its presence there would be a false red about a
  // step that does not belong to them. The ADJACENCY invariant above is what is
  // shared, and it is asserted on all three.
  const commercial = REPIN_LANES.find((l) => l.lane === 'commercial');
  assert.ok(commercial, 'the Commercial lane is missing from the re-pin population');
  const before = commercial.steps.slice(0, commercial.repinIdx).map((s) => s.name);
  assert.ok(
    before.some((n) => n.startsWith('Take the ACR firewall lease for the apply')),
    'the ACR lease must be taken BEFORE the re-pin: its wait is for the roll lane, so waiting after measuring ' +
      'reopens the exact window being narrowed',
  );
});

test('CONTRACT #3676: every lane ESTATE_ROLL_LANES names EXISTS and takes the inputs the heal step sends it', () => {
  // A dispatch at a workflow that does not exist, or with an input it does not
  // declare, fails at the API — and the failure text ("workflow does not have
  // input X") reads as a repository defect long after the estate has been left
  // on the overwritten image. The table is checked against the files here so
  // that drift breaks a test rather than a 3am heal.
  const wfNames = new Set(Object.values(ESTATE_ROLL_LANES).map((l) => l.workflow));
  assert.ok(wfNames.size >= 2, 'both a console lane and a data-plane lane must be reachable');

  for (const wf of wfNames) {
    const p = join(WORKFLOW_DIR, wf);
    assert.ok(existsSync(p), `ESTATE_ROLL_LANES points at ${wf}, which does not exist — the heal would 404`);
  }

  // The console lane takes `image_tag`; the data-plane lane takes
  // apps/tag/boundary/resource_group. These are the exact flags the heal step
  // builds in DISPATCH_ARGS, so the two lists must agree.
  const consoleWf = readNorm(join(WORKFLOW_DIR, ESTATE_ROLL_LANES[CONSOLE_APP_NAME].workflow));
  assert.match(consoleWf, /^ {6}image_tag:/m, 'the console roll lane must still take image_tag');

  const dpLane = Object.entries(ESTATE_ROLL_LANES).find(([, l]) => l.kind === 'dataplane');
  assert.ok(dpLane, 'a data-plane lane must be declared, or a loom-unity revert can never be healed');
  const dpWf = readNorm(join(WORKFLOW_DIR, dpLane[1].workflow));
  for (const input of ['boundary', 'apps', 'tag', 'resource_group']) {
    assert.match(
      dpWf, new RegExp(`^ {6}${input}:`, 'm'),
      `${dpLane[1].workflow} declares no '${input}' input, but the heal step sends -f ${input}=… for a data-plane regression`,
    );
  }
  // `boundary` is a choice; `commercial` is the literal this deploy lane sends.
  assert.match(dpWf, /^ {10}- commercial$/m,
    "the heal step sends boundary=commercial; a choice input that does not offer it would reject the dispatch");
});

test('the deploy lane still runs the post-apply estate-vs-roll gate, and it cannot be skipped away', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const i = yaml.indexOf('- name: Estate must not be BEHIND the last successful roll');
  assert.notEqual(i, -1, 'the post-apply regression gate is gone — a backwards move would again produce no signal');
  const step = yaml.slice(i, i + 2500);
  // ANCHORED — the same lesson as the heal step's `if:`. An unanchored match
  // accepts `&& inputs.run_mode == 'full'` appended to it, which is empty on
  // `schedule` and would switch the gate off on precisely the trigger the
  // #3676 incidents happened on, with every other test still green.
  assert.match(step, /^\s+if: always\(\) && steps\.provision\.conclusion != 'skipped'\s*$/m,
    'the gate must run even when the apply FAILED (a failed apply can still have written the container app), and ' +
      'on EXACTLY that condition — an extra ANDed term can scope it away from a whole trigger class');
  // The BODY, not a fixed-width slice. The first draft of this assertion read
  // `yaml.slice(i, i + 2500)` and went RED the moment #3676 added comments to
  // the step, because the CLI invocation moved past character 2500 — a test
  // that fails when a COMMENT is added is measuring the wrong thing.
  const body = stepBodyByName(yaml, 'Estate must not be BEHIND the last successful roll (#3676)');
  assert.ok(body, 'estate gate step not found by exact name');
  assert.ok(!/continue-on-error/.test(body), 'a gate whose result is discarded is not a gate');
  assert.match(body, /assert-estate-not-behind-roll-all/,
    'the gate must run the ESTATE-WIDE form — the single-app form watched one writer out of twenty (#3676)');
});

/**
 * One workflow STEP, sliced by its `- name:` line at six-space indent, with
 * every comment line removed.
 *
 * Stripping comments is not tidiness — the first draft of the test below
 * matched `2>/dev/null` inside the Provision step's own COMMENT explaining why
 * a `2>/dev/null` had been removed, and reported a violation that did not
 * exist. A guard keyed to a string that also appears in prose about that string
 * is the same defect class as one keyed to a string that never appears.
 */
function stepBodyByName(yaml, name, indent = 6) {
  const pad = ' '.repeat(indent);
  const start = yaml.indexOf(`${pad}- name: ${name}`);
  if (start === -1) return null;
  const rest = yaml.slice(start + 1);
  const nextRel = rest.search(new RegExp(`\\n {${indent}}- name: `));
  const body = nextRel === -1 ? rest : rest.slice(0, nextRel);
  return body
    .split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
}

test('neither new deploy step discards a result (no continue-on-error / || true / 2>/dev/null)', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const names = [
    'Re-pin appImageTags to the RUNNING images (narrows the roll race — #3676)',
    'Estate must not be BEHIND the last successful roll (#3676)',
  ];
  const forbidden = [/continue-on-error/, /\|\|\s*true/, /2>\s*\/dev\/null/];
  for (const name of names) {
    const body = stepBodyByName(yaml, name);
    assert.ok(body, `step ${JSON.stringify(name)} not found — it was renamed or removed`);
    assert.ok(body.length > 300, `step ${JSON.stringify(name)} sliced to ${body.length} bytes; the slicer is wrong`);
    for (const re of forbidden) {
      assert.ok(
        !re.test(body),
        `step ${JSON.stringify(name)} contains ${re} — deploy-integrity.md forbids a deploy step whose result is ` +
          'discarded, and a 2>/dev/null once turned a permission denial into a false "the tag does not exist".',
      );
    }
    assert.match(body, /2> "\$\w+"/, 'stderr must be CAPTURED to a file that is then read, not merged and not dropped');
  }
});

test('the gate keeps actions:read and the auto-heal gets actions:write on the JOB, not the whole workflow', () => {
  const yaml = readNorm(DEPLOY_WORKFLOW);
  const m = /^permissions:\n((?:[ \t]+\S.*\n|[ \t]*#.*\n)+)/m.exec(yaml);
  assert.ok(m, 'deploy-fiab-commercial.yml declares no top-level permissions block');
  assert.match(m[1], /^\s*actions:\s*read\s*$/m,
    'without actions:read the gh calls in the estate gate 403 and the gate reports UNKNOWN forever — a ' +
      'permanently red deploy lane reads as a broken deploy path (deploy-integrity R1)');

  // The dispatch needs WRITE, and it is scoped to the one job that dispatches.
  // A workflow-level `actions: write` would hand every other job in the file
  // run-delete / artifact-delete / cancel for no reason.
  const jobAt = yaml.indexOf('    name: Deploy + validate CSA Loom in Commercial');
  assert.notEqual(jobAt, -1, 'the deploy-validate job was renamed; this assertion is looking at the wrong job');
  // The job's own keys (if:, needs:, permissions:) all precede `steps:`, so read up to there. A
  // fixed 1600-byte window broke when #5114 lengthened the job's if: (permissions moved to byte 1635).
  const stepsAt = yaml.indexOf('\n    steps:', jobAt);
  assert.notEqual(stepsAt, -1, 'the deploy-validate job has no steps: key after its name; the slicer is looking at the wrong job');
  const jobHead = yaml.slice(jobAt, stepsAt);
  const jobPerms = /\n {4}permissions:\n((?: {6}\S.*\n)+)/.exec(jobHead);
  assert.ok(jobPerms, 'the deploy-validate job declares no permissions block, so it inherits the workflow-level ' +
    'one — and the auto-heal dispatch (#3799) would 403 on the one run where the estate is already wrong');
  assert.match(jobPerms[1], /^\s*actions:\s*write\s*$/m, 'the dispatch needs actions:write');
  assert.match(jobPerms[1], /^\s*contents:\s*read\s*$/m,
    'a job-level block REPLACES the workflow-level one, so the checkout still needs contents:read here');
  assert.match(jobPerms[1], /^\s*issues:\s*write\s*$/m,
    'and the failure-notify step still needs issues:write for the same reason');
});

// ---------------------------------------------------------------------------
// CONTROL — these must stay GREEN under every mutation above. If one of these
// goes red, the harness broke, not the subject.
// ---------------------------------------------------------------------------

test('CONTROL: the fixtures parse into the console key the table actually declares', () => {
  const r = resolveRunningImageTags(estateAt(ROLLED));
  assert.equal(r.probed, true);
  assert.equal(r.pinned[CONSOLE_IMAGE_KEY], ROLLED);
  assert.ok(APP_IMAGE_TAGS.some((e) => e.key === CONSOLE_IMAGE_KEY && e.repo === 'loom-console'));
});

test('CONTROL: SHA_TAG_RE accepts a real commit SHA and rejects a floating tag', () => {
  assert.ok(SHA_TAG_RE.test(ROLLED));
  assert.ok(!SHA_TAG_RE.test('latest'));
  assert.ok(!SHA_TAG_RE.test(ROLLED.toUpperCase()));
});

test('CONTROL: both workflow files are readable and non-trivial', () => {
  for (const p of [ROLL_WORKFLOW, DEPLOY_WORKFLOW]) {
    const text = readNorm(p);
    assert.ok(text.length > 5000, `${p} read as ${text.length} bytes — the harness is looking at the wrong file`);
    assert.match(text, /^jobs:$/m);
  }
});

test('CONTROL: every verdict this file can produce is a real verdict with a real reason', () => {
  const cases = [
    decideEstateRegression({ appliedTag: '', estateTag: null, rollSelection: null }),
    decideEstateRegression({ appliedTag: STALE, estateTag: null, rollSelection: selectLastConsoleRoll([]) }),
    decideEstateRegression({ appliedTag: STALE, estateTag: STALE, rollSelection: selectLastConsoleRoll(null) }),
  ];
  for (const c of cases) {
    assert.ok(['ok', 'regression', 'unknown'].includes(c.verdict));
    assert.ok(typeof c.reason === 'string' && c.reason.length > 30, `thin reason: ${c.reason}`);
  }
});

// ==========================================================================
// #4148 — THE DURABILITY-PIN RACE IN loom-dataplane-roll.yml
// ==========================================================================
//
// Controls for the DURABILITY-PIN RACE in .github/workflows/loom-dataplane-roll.yml
// (#4148).
//
// ── WHAT WENT WRONG ─────────────────────────────────────────────────────────
// Read out of run 33129547662's log, not inferred:
//
//   00:28:19-00:28:32  `az acr import` retagged loom-trino and loom-unity onto
//                      :v0.1. Both succeeded. This happened OUTSIDE the ACR
//                      firewall lease, because a control-plane import does not
//                      need the data plane.
//   00:28:32-00:51:14  the step then BLOCKED 22.5 minutes (to attempt 52) at
//                      the lease acquire, which it takes only for the read-back.
//                      The lease was held by run 33129550648
//                      (build-fiab-images-acr-tasks, sha 89153a31,
//                      00:23:15 -> 00:50:53).
//   00:51:14           by then that build had repointed :v0.1. The read-back
//                      emitted
//                        loom-trino:v0.1 resolves to sha256:4a96038a…, not the
//                        rolled digest sha256:5d52d40b… The pin did NOT land
//                      — a cause the code never established. The import DID
//                      land; it was superseded.
//   and then           the rollback gate `if: failure() && steps.roll.outcome ==
//                      'success'` fired and REVERTED a roll whose own health and
//                      live-image verification had both passed, printing
//                        A post-roll gate failed (health=success, verify=success)
//
// So: a write and its verification in two separate critical sections with an
// unbounded gap; a message asserting a cause it had not established
// (deploy-integrity.md R7); and an auto-rollback of a verified-live estate on
// the strength of a registry tag race.
//
// NOTE the issue's own stated fix — "wire the step through deploy-retry.mjs" —
// is wrong: it already is (loom-dataplane-roll.yml, the `--step "pin …"`
// invocation). That was a red herring from the auto-filed classification
// comment, and following it would have changed nothing.
//
// ── WHAT IS ACTUALLY UNDER TEST ─────────────────────────────────────────────
// The REAL pin step, extracted from the workflow YAML and EXECUTED under bash in
// a sandbox working directory. Nothing is re-implemented here. The step invokes
// its three collaborators through explicit interpreters at repo-relative paths —
//
//     bash scripts/csa-loom/acr-firewall-lease.sh …
//     node scripts/ci/deploy-retry.mjs … -- az acr import …
//     bash scripts/ci/resolve-acr-digest.sh …
//
// — so the sandbox supplies stubs at exactly those paths and real bash/node run
// them. Each stub APPENDS TO AN ORDERED EVENT LOG, which is what makes the
// ordering claim a measurement rather than a reading of the source text. The
// step's own bytes are never rewritten except by a test that says it is
// mutating, and a harness control asserts that.
//
// The rollback gate is a workflow `if:`, so it is checked by translating that
// expression to JS and evaluating it over step outcomes. The translator refuses
// any construct it does not model rather than silently mis-evaluating one.

const WF = join(REPO_ROOT, '.github', 'workflows', 'loom-dataplane-roll.yml');
const PIN_STEP = 'Pin the verified digest onto :v0.1 (deploy durability)';
const ROLLBACK_STEP = 'Roll back on failure';

const bashAvailable = spawnSync('bash', ['-c', 'exit 0']).status === 0;

const WANT_UNITY = 'sha256:5d52d40bfeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface';
const WANT_TRINO = 'sha256:5d52d40bcafebabecafebabecafebabecafebabecafebabecafebabecafebabe';
const OTHER = 'sha256:4a96038adeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const TAG = '89153a31';
const ACR = 'acrloomtest';

// ── Extracting the shipped step ─────────────────────────────────────────────

const wfLines = () => readFileSync(WF, 'utf8').split(/\r?\n/);

/**
 * Pull a step's `run:` block out of the workflow as text.
 *
 * Deliberately NOT a YAML library: the `guardrails` job that runs this suite
 * does `actions/setup-node` and no install, so a third-party import would make
 * the whole file throw — and a suite that cannot load is a suite that enforces
 * nothing. Same approach gov-bff-probe-scope.test.mjs takes.
 *
 * Every failure mode throws rather than returning something empty: an extractor
 * that silently yielded `''` would make every case below "pass" by running no
 * script at all.
 */
function stepRun(stepName) {
  const lines = wfLines();
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.ok(start >= 0, `workflow step "${stepName}" not found in ${WF} — renamed or removed?`);
  let runAt = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*- name:/.test(lines[i])) break;
    if (/^\s*run:\s*\|\s*$/.test(lines[i])) { runAt = i; break; }
  }
  assert.ok(runAt >= 0, `no "run: |" block under "${stepName}"`);
  const runIndent = lines[runAt].match(/^\s*/)[0].length;
  const body = [];
  for (let i = runAt + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === '') { body.push(''); continue; }
    if (l.match(/^\s*/)[0].length <= runIndent) break;
    body.push(l.slice(runIndent + 2));
  }
  const script = body.join('\n');
  // The split/join normalises line endings on purpose. A Windows checkout hands
  // this file back CRLF; the mutation needles below match on plain LF, and a
  // stray \r would make those `replace()` calls silently no-op — the mutation
  // then "passes" by having changed nothing at all.
  assert.ok(!script.includes('\r'), 'extracted script carries CR — the mutation needles below would no-op');
  return script;
}

function pinScript() {
  const script = stepRun(PIN_STEP);
  assert.ok(script.includes('az acr import'), 'the extracted pin step issues no retag — extraction has drifted');
  assert.ok(
    script.includes('acr-firewall-lease.sh acquire'),
    'the extracted pin step acquires no lease — extraction has drifted',
  );
  assert.ok(script.includes('resolve-acr-digest.sh'), 'the extracted pin step reads nothing back');
  return script;
}

/** A step's `if:` expression, folded scalar included, as one line. */
function stepIf(stepName) {
  const lines = wfLines();
  const start = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.ok(start >= 0, `workflow step "${stepName}" not found`);
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*- name:/.test(lines[i])) break;
    const m = lines[i].match(/^(\s*)if:\s*(.*)$/);
    if (!m) continue;
    const [, indent, rest] = m;
    if (rest.trim() !== '>-' && rest.trim() !== '>' && rest.trim() !== '') return rest.trim();
    const parts = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') continue;
      if (lines[j].match(/^\s*/)[0].length <= indent.length) break;
      parts.push(lines[j].trim());
    }
    assert.ok(parts.length > 0, `the folded if: under "${stepName}" is empty`);
    return parts.join(' ');
  }
  assert.fail(`no if: found on step "${stepName}"`);
}

// ── The sandbox ─────────────────────────────────────────────────────────────

const LEASE_STUB = `#!/usr/bin/env bash
# Harness stub for scripts/csa-loom/acr-firewall-lease.sh. Records the call in
# ORDER, which is the whole point: the ordering claim is measured, not read.
ACTION="\${1:-}"
printf '%s\\n' "lease:\${ACTION}" >> "\$EVENT_LOG"
if [ "\$ACTION" = "acquire" ]; then exit "\${STUB_ACQUIRE_RC:-0}"; fi
exit "\${STUB_RELEASE_RC:-0}"
`;

const RETRY_STUB = `// Harness stub for scripts/ci/deploy-retry.mjs. Records the retag it was asked
// to perform, in order, and honours STUB_IMPORT_FAIL_REPO.
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const i = argv.indexOf('--');
const cmd = i >= 0 ? argv.slice(i + 1) : argv;
const at = (flag) => { const k = cmd.indexOf(flag); return k >= 0 ? cmd[k + 1] : ''; };
const source = at('--source');
const image = at('--image');
appendFileSync(process.env.EVENT_LOG, \`import:\${source}->\${image}\\n\`);
const fail = process.env.STUB_IMPORT_FAIL_REPO || '';
process.exit(fail && image.startsWith(fail) ? 1 : 0);
`;

const RESOLVE_STUB = `#!/usr/bin/env bash
# Harness stub for scripts/ci/resolve-acr-digest.sh. Answers from a fixture map
# and records the read in ORDER. An image with no fixture exits LOUDLY (9)
# rather than answering empty — an unfixtured read must never look like a pass.
IMAGE=""
while [ "\$#" -gt 0 ]; do
  case "\$1" in
    --image) IMAGE="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\\n' "resolve:\${IMAGE}" >> "\$EVENT_LOG"
ROW="\$(awk -F'\\t' -v im="\$IMAGE" '\$1 == im { print \$2 "\\t" \$3; exit }' "\$STUB_DIGEST_MAP")"
if [ -z "\$ROW" ]; then
  echo "stub: no fixture for '\$IMAGE'" >&2
  exit 9
fi
RC="\$(printf '%s' "\$ROW" | cut -f1)"
DG="\$(printf '%s' "\$ROW" | cut -f2)"
if [ "\$RC" != "0" ]; then exit "\$RC"; fi
printf '%s\\n' "\$DG"
`;

const posix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`);

/**
 * Run the pin step in a sandbox.
 *
 * `digests` is the .roll/digests.tsv the roll produced. `registry` is what the
 * resolver answers for each image ref: `[image, rc, digest]`. Anything the step
 * reads that is not in `registry` fails loudly, so a test cannot pass by reading
 * nothing.
 */
function runPin(script, { digests, registry, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roll-race-'));
  mkdirSync(join(dir, 'scripts', 'csa-loom'), { recursive: true });
  mkdirSync(join(dir, 'scripts', 'ci'), { recursive: true });
  mkdirSync(join(dir, '.roll'), { recursive: true });

  writeFileSync(join(dir, 'scripts', 'csa-loom', 'acr-firewall-lease.sh'), LEASE_STUB, 'utf8');
  writeFileSync(join(dir, 'scripts', 'ci', 'deploy-retry.mjs'), RETRY_STUB, 'utf8');
  writeFileSync(join(dir, 'scripts', 'ci', 'resolve-acr-digest.sh'), RESOLVE_STUB, 'utf8');
  // #4823 — the pin step takes its lease-wait allowance from this module. It is
  // pure (no az, no network), so the REAL file is copied in rather than stubbed:
  // a stub here would let the budget wiring drift without this suite noticing.
  // Its one import, the shared publication-boundary redactor, comes with it.
  for (const f of ['roll-lease-budget.mjs', '_azure-redact.mjs']) {
    writeFileSync(
      join(dir, 'scripts', 'ci', f),
      readFileSync(join(REPO_ROOT, 'scripts', 'ci', f), 'utf8'),
      'utf8',
    );
  }
  writeFileSync(
    join(dir, '.roll', 'digests.tsv'),
    `${digests.map(([r, d]) => `${r}\t${d}`).join('\n')}\n`,
    'utf8',
  );
  const mapPath = join(dir, 'digest-map.tsv');
  writeFileSync(mapPath, `${registry.map((r) => r.join('\t')).join('\n')}\n`, 'utf8');
  const logPath = join(dir, 'events.log');
  writeFileSync(logPath, '', 'utf8');

  const stepPath = join(dir, 'pin.sh');
  writeFileSync(stepPath, script, 'utf8');

  const r = spawnSync('bash', [stepPath], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      TAG,
      ACR,
      ACR_LOGIN: `${ACR}.azurecr.io`,
      EVENT_LOG: posix(logPath),
      STUB_DIGEST_MAP: posix(mapPath),
      // #4823 — what the resolve step exports for every later step: a job-level
      // lease-wait budget and its absolute deadline, here 20 minutes out, and
      // the resolved boundary/apps the lease-refusal report names in its
      // re-dispatch command.
      LOOM_ROLL_LEASE_BUDGET_MINUTES: '20',
      ROLL_LEASE_DEADLINE: String(Math.floor(Date.now() / 1000) + 20 * 60),
      BOUNDARY: 'commercial',
      APPS: 'all',
      ...env,
    },
  });
  const events = readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  return { status: r.status, out: `${r.stdout}${r.stderr}`, events, dir, stepPath };
}

const errors = (out) => out.split('\n').filter((l) => l.includes('::error::'));

/** A clean two-repo roll whose :v0.1 read-back matches. */
const HAPPY = {
  digests: [['loom-unity', WANT_UNITY], ['loom-trino', WANT_TRINO]],
  registry: [
    ['loom-unity:v0.1', '0', WANT_UNITY],
    ['loom-trino:v0.1', '0', WANT_TRINO],
    [`loom-unity:${TAG}`, '0', WANT_UNITY],
    [`loom-trino:${TAG}`, '0', WANT_TRINO],
  ],
};

/**
 * The measured incident: :v0.1 was superseded by a concurrent build while the
 * SOURCE tag still carries the digest this run rolled.
 */
const SUPERSEDED = {
  digests: [['loom-trino', WANT_TRINO]],
  registry: [
    ['loom-trino:v0.1', '0', OTHER],
    [`loom-trino:${TAG}`, '0', WANT_TRINO],
  ],
};

// ── Harness integrity ───────────────────────────────────────────────────────

test('HARNESS: the script bash executes IS the shipped step, byte for byte', { skip: !bashAvailable }, () => {
  const script = pinScript();
  const r = runPin(script, HAPPY);
  assert.equal(readFileSync(r.stepPath, 'utf8'), script,
    'the harness rewrote the subject — every assertion below would then be about the harness');
});

test('HARNESS: the collaborators the step calls exist at those paths in the real repo', () => {
  const fileExists = (p) => { try { readFileSync(p); return true; } catch { return false; } };
  // If a collaborator were renamed, the sandbox would keep answering on the old
  // path and this suite would go on "passing" over a step that cannot run.
  for (const rel of [
    'scripts/csa-loom/acr-firewall-lease.sh',
    'scripts/ci/deploy-retry.mjs',
    'scripts/ci/resolve-acr-digest.sh',
    'scripts/ci/roll-lease-budget.mjs',
  ]) {
    assert.ok(fileExists(join(REPO_ROOT, rel)), `${rel} no longer exists — the stub shadows a path that is gone`);
    assert.ok(pinScript().includes(rel), `the pin step no longer calls ${rel} — this suite stubs the wrong thing`);
  }
});

test('HARNESS: an image the fixture map does not cover fails LOUDLY', { skip: !bashAvailable }, () => {
  // Otherwise a test could pass by reading nothing at all.
  const r = runPin(pinScript(), {
    digests: [['loom-unity', WANT_UNITY]],
    registry: [[`loom-unity:${TAG}`, '0', WANT_UNITY]], // :v0.1 deliberately absent
  });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /resolver exit 9/);
});

// ── 1. ATOMICITY: the lease is held across the write AND the verify ─────────

test('ORDERING: the lease is acquired BEFORE the first retag, and released after the read-back', { skip: !bashAvailable }, () => {
  const r = runPin(pinScript(), HAPPY);
  assert.equal(r.status, 0, r.out);

  const firstAcquire = r.events.indexOf('lease:acquire');
  const firstImport = r.events.findIndex((e) => e.startsWith('import:'));
  const lastResolve = r.events.map((e) => e.startsWith('resolve:')).lastIndexOf(true);
  const release = r.events.indexOf('lease:release');

  assert.ok(firstAcquire >= 0, `no lease acquire was observed:\n${r.events.join('\n')}`);
  assert.ok(firstImport >= 0, `no retag was observed:\n${r.events.join('\n')}`);
  assert.ok(lastResolve >= 0, `no read-back was observed:\n${r.events.join('\n')}`);
  assert.ok(release >= 0, `the lease was never released:\n${r.events.join('\n')}`);

  assert.ok(firstAcquire < firstImport,
    `the retag ran OUTSIDE the lease — that is the #4148 race window:\n${r.events.join('\n')}`);
  assert.ok(lastResolve < release,
    `the read-back ran after the lease was released:\n${r.events.join('\n')}`);
  // Exactly one acquire: a second one would mean two critical sections again.
  assert.equal(r.events.filter((e) => e === 'lease:acquire').length, 1, r.events.join('\n'));
  assert.equal(r.events.filter((e) => e === 'lease:release').length, 1, r.events.join('\n'));
});

test('ORDERING MUTATION: the pre-fix order puts the retag OUTSIDE the lease', { skip: !bashAvailable }, () => {
  // The regression reintroduced, by swapping the two blocks back the way they
  // were. If the ordering assertion above could not see this, it would be
  // asserting nothing about where the lease is taken.
  const r = runPin(preFixOrdering(pinScript()), HAPPY);
  const firstAcquire = r.events.indexOf('lease:acquire');
  const firstImport = r.events.findIndex((e) => e.startsWith('import:'));
  assert.ok(firstImport >= 0 && firstAcquire >= 0, r.events.join('\n'));
  assert.ok(firstImport < firstAcquire,
    `the pre-fix transform did not actually restore the old order:\n${r.events.join('\n')}`);
});

test('LEASE REFUSED: nothing is retagged, and the message says so', { skip: !bashAvailable }, () => {
  // With the lease taken first, a refusal means no write happened — a better
  // and TRUER state than the old ordering could report, which had already
  // issued the retags before discovering it could not verify them.
  const r = runPin(pinScript(), { ...HAPPY, env: { STUB_ACQUIRE_RC: '1' } });
  assert.notEqual(r.status, 0, r.out);
  assert.equal(r.events.filter((e) => e.startsWith('import:')).length, 0,
    `a retag was issued despite the lease being refused:\n${r.events.join('\n')}`);
  assert.match(errors(r.out)[0], /NO retag was attempted and :v0\.1 is unchanged/);
  // #4823 — the message above is ALSO what the budget-computation failure
  // prints, so pin that this run got as far as a real acquire (and then read
  // the lease back to name its holder) rather than passing via that branch.
  assert.ok(r.events.includes('lease:acquire'), `no acquire was attempted:\n${r.events.join('\n')}`);
  assert.ok(r.events.includes('lease:status'), `the lease was not read back after the refusal:\n${r.events.join('\n')}`);
});

test('LEASE REFUSED MUTATION: under the pre-fix order the retags were already issued', { skip: !bashAvailable }, () => {
  const r = runPin(preFixOrdering(pinScript()), { ...HAPPY, env: { STUB_ACQUIRE_RC: '1' } });
  assert.equal(r.events.filter((e) => e.startsWith('import:')).length, 2,
    `the pre-fix order must show the writes happening before the refusal:\n${r.events.join('\n')}`);
});

/**
 * Rebuild the PRE-FIX ordering: move the lease acquisition back to AFTER the
 * import loop. A deterministic block swap on the extracted text — it fails loudly
 * if either block cannot be located, so it can never silently no-op.
 */
function preFixOrdering(script) {
  const leaseStart = script.indexOf('LEASE_HELD=0');
  const leaseEnd = script.indexOf('LEASE_HELD=1');
  assert.ok(leaseStart >= 0 && leaseEnd > leaseStart, 'could not locate the lease block');
  const leaseBlock = script.slice(leaseStart, leaseEnd + 'LEASE_HELD=1'.length);

  const impStart = script.indexOf('IMPORT_FAILED=0');
  assert.ok(impStart > leaseEnd, 'the import loop is not after the lease block — already pre-fix?');
  const impEnd = script.indexOf('done < .roll/digests.tsv', impStart);
  assert.ok(impEnd > impStart, 'could not locate the end of the import loop');
  const importBlock = script.slice(impStart, impEnd + 'done < .roll/digests.tsv'.length);

  // Replacer FUNCTIONS, not strings. `String.replace` interprets `$'` in a
  // string replacement, and both blocks contain `IFS=$'\t'` — with a plain
  // string replacement the swap silently corrupts the script instead of moving
  // it, and the "mutation" would then be testing garbage.
  const L = '@@LEASE_SLOT@@';
  const I = '@@IMPORT_SLOT@@';
  assert.ok(!script.includes(L) && !script.includes(I), 'the sentinels collide with the step text');
  const swapped = script
    .replace(leaseBlock, () => L)
    .replace(importBlock, () => I)
    .replace(L, () => importBlock)
    .replace(I, () => leaseBlock);
  assert.ok(!swapped.includes(L) && !swapped.includes(I), 'the block swap did not complete');
  assert.notEqual(swapped, script, 'the swap changed nothing — this proof no longer targets the ordering');
  assert.ok(
    swapped.indexOf('IMPORT_FAILED=0') < swapped.indexOf('acr-firewall-lease.sh acquire'),
    'the swap did not put the retag loop ahead of the acquire',
  );
  return swapped;
}

// ── 2. R7: a :v0.1 mismatch must not assert a cause it did not establish ────

test('SUPERSEDED: a mismatch re-resolves the SOURCE tag and reports supersession, NOT "the pin did NOT land"', { skip: !bashAvailable }, () => {
  const r = runPin(pinScript(), SUPERSEDED);
  assert.notEqual(r.status, 0, 'durability is genuinely not established — the step must still fail');

  // The discriminating read actually happened.
  assert.ok(r.events.includes(`resolve:loom-trino:${TAG}`),
    `the step did not re-resolve the source tag, so it cannot have distinguished the two causes:\n${r.events.join('\n')}`);

  const [line, ...rest] = errors(r.out);
  assert.equal(rest.length, 0, r.out);
  assert.match(line, /SUPERSEDED by a later write/);
  assert.match(line, /STILL resolves to/);
  assert.match(line, /does NOT claim the import failed/);
  // deploy-integrity.md R7 — the exact false sentence from run 33129547662.
  assert.ok(!/The pin did NOT land/.test(line), `the step still asserts a cause it did not establish:\n${line}`);
  // And it says what IS established, rather than only what it will not claim.
  assert.match(line, /does not currently carry the rolled digest/);
  assert.match(line, /NOT rolled back for this/);
});

test('SUPERSEDED MUTATION: without the source re-resolution the step cannot tell the two apart', { skip: !bashAvailable }, () => {
  // Kill the discriminator and the same registry state is reported as a
  // different, and false, story about the source tag.
  const src = pinScript();
  const mutated = src.replace('elif [ "$SRC_NOW" = "$WANT_DIGEST" ]; then', 'elif false; then');
  assert.notEqual(mutated, src, 'the supersession discriminator moved — this proof no longer targets it');
  const r = runPin(mutated, SUPERSEDED);
  assert.notEqual(r.status, 0, r.out);
  const [line] = errors(r.out);
  assert.ok(!/SUPERSEDED/.test(line),
    `the supersession verdict must come from the discriminator, not from anywhere else:\n${line}`);
  assert.match(line, /has ALSO moved/); // i.e. it now says something untrue
});

test('SOURCE TAG ALSO MOVED: reported as UNKNOWN, not as supersession', { skip: !bashAvailable }, () => {
  const r = runPin(pinScript(), {
    digests: [['loom-trino', WANT_TRINO]],
    registry: [
      ['loom-trino:v0.1', '0', OTHER],
      [`loom-trino:${TAG}`, '0', OTHER],
    ],
  });
  assert.notEqual(r.status, 0, r.out);
  const [line] = errors(r.out);
  assert.match(line, /has ALSO moved/);
  assert.match(line, /which write won is UNKNOWN/);
  assert.ok(!/SUPERSEDED/.test(line), `both tags moved — supersession was not established:\n${line}`);
});

test('SOURCE TAG UNREADABLE: no cause is asserted at all', { skip: !bashAvailable }, () => {
  const r = runPin(pinScript(), {
    digests: [['loom-trino', WANT_TRINO]],
    registry: [
      ['loom-trino:v0.1', '0', OTHER],
      [`loom-trino:${TAG}`, '7', ''],
    ],
  });
  assert.notEqual(r.status, 0, r.out);
  const [line] = errors(r.out);
  assert.match(line, /could not be re-read \(resolver exit 7\)/);
  assert.match(line, /asserts no cause/);
  assert.ok(!/SUPERSEDED/.test(line), line);
  assert.ok(!/The pin did NOT land/.test(line), line);
});

test('A GENUINE retag failure is still reported as one', { skip: !bashAvailable }, () => {
  // The guard must not have become a blanket "it was probably a race".
  const r = runPin(pinScript(), { ...HAPPY, env: { STUB_IMPORT_FAIL_REPO: 'loom-trino' } });
  assert.notEqual(r.status, 0, r.out);
  assert.ok(errors(r.out).some((l) => /Could not retag loom-trino/.test(l)), r.out);
});

test('THE HAPPY PATH still passes and still says what it proved', { skip: !bashAvailable }, () => {
  const r = runPin(pinScript(), HAPPY);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(errors(r.out), []);
  assert.match(r.out, /loom-unity:v0\.1 now resolves to/);
  assert.match(r.out, /loom-trino:v0\.1 now resolves to/);
});

// ── 3. The rollback gate must not fire on a durability-pin failure ──────────

/**
 * Translate the subset of the GitHub expression language this gate uses into
 * JS. Anything left over after the known constructs are stripped means the
 * expression grew something this translator does not model — refuse rather than
 * mis-evaluate it, because a translator that quietly guesses would make every
 * assertion below a statement about the guess.
 */
function ghIfToJs(expr) {
  const js = expr
    .replace(/\bfailure\(\)/g, 'CTX.failure')
    .replace(/\bsuccess\(\)/g, 'CTX.success')
    .replace(/\bcancelled\(\)/g, 'CTX.cancelled')
    .replace(/\balways\(\)/g, 'true')
    .replace(/\bsteps\.([A-Za-z_][A-Za-z0-9_]*)\.outcome\b/g, (_m, id) => `CTX.outcome[${JSON.stringify(id)}]`)
    .replace(/!=/g, '!==')
    .replace(/(?<![=!<>])==(?!=)/g, '===');
  const residue = js
    .replace(/CTX\.outcome\[[^\]]*\]/g, '')
    .replace(/CTX\.(failure|success|cancelled)/g, '')
    .replace(/'[^']*'/g, '')
    .replace(/\b(true|false)\b/g, '')
    .replace(/[\s()&|!=]/g, '');
  assert.equal(residue, '',
    `the rollback if: uses a construct this translator does not model (${JSON.stringify(residue)}) — `
    + 'teach it, or the cases below are evaluating something other than the shipped gate');
  return js;
}

const rollbackFires = (ctx) => {
  const fn = new Function('CTX', `return (${ghIfToJs(stepIf(ROLLBACK_STEP))});`);
  return fn({ failure: true, success: false, cancelled: false, outcome: ctx });
};

test('ROLLBACK GATE: a durability-pin failure does NOT trigger a rollback', () => {
  // The measured incident. health and verify both passed; the pin failed on a
  // registry tag race; the roll was reverted anyway.
  assert.equal(
    rollbackFires({ roll: 'success', health: 'success', verify: 'success', digest: 'success', pin: 'failure' }),
    false,
    'a verified-live roll is still reverted when only the durability pin fails (#4148)',
  );
});

test('ROLLBACK GATE: every gate that judges the LIVE ESTATE still triggers it', () => {
  // The other direction, so the fix is a discrimination and not a disabling.
  for (const failing of ['health', 'verify', 'digest']) {
    const ctx = { roll: 'success', health: 'success', verify: 'success', digest: 'success', pin: 'success' };
    ctx[failing] = 'failure';
    assert.equal(rollbackFires(ctx), true, `a ${failing} failure no longer rolls back — that is a coverage loss`);
  }
});

test('ROLLBACK GATE: a failed roll still does not trigger it (pre-existing behaviour)', () => {
  assert.equal(
    rollbackFires({ roll: 'failure', health: 'skipped', verify: 'skipped', digest: 'skipped', pin: 'skipped' }),
    false,
  );
});

test('ROLLBACK GATE MUTATION: the pre-fix expression DOES revert on a pin-only failure', () => {
  // The gate as it shipped before this change, evaluated by the same translator.
  const OLD = "failure() && steps.roll.outcome == 'success'";
  const fn = new Function('CTX', `return (${ghIfToJs(OLD)});`);
  assert.equal(
    fn({
      failure: true,
      success: false,
      cancelled: false,
      outcome: { roll: 'success', health: 'success', verify: 'success', digest: 'success', pin: 'failure' },
    }),
    true,
    'the pre-fix gate must fire here — otherwise the control above proves nothing',
  );
});

test('ROLLBACK GATE: the message names the gates it fires on, and excludes the pin', () => {
  // deploy-integrity.md R7 applied to the rollback's own announcement: the old
  // one printed "A post-roll gate failed (health=success, verify=success)"
  // while reverting, which named two passing steps as the cause.
  const run = stepRun(ROLLBACK_STEP);
  assert.match(run, /health=\$\{\{ steps\.health\.outcome \}\}/);
  assert.match(run, /verify=\$\{\{ steps\.verify\.outcome \}\}/);
  assert.match(run, /digest-reassert=\$\{\{ steps\.digest\.outcome \}\}/);
  assert.match(run, /durability pin is NOT one of these/i);
});

test('the digest re-assertion step carries the id the rollback gate reads', () => {
  // Without the id, `steps.digest.outcome` is always '' and the gate silently
  // stops rolling back on a tag re-point — a coverage loss with no error.
  const lines = wfLines();
  const at = lines.findIndex((l) => l.trim() === '- name: Re-assert the tag still resolves to the preflighted digest');
  assert.ok(at >= 0, 'the digest re-assertion step was renamed — the rollback gate now reads a dead id');
  assert.equal(lines[at + 1].trim(), 'id: digest',
    'the digest re-assertion step lost its `id: digest`, so steps.digest.outcome is empty in the rollback gate');
});

// ===========================================================================
// THE ESTATE IMAGE-WRITE LEASE — #3676 acceptance bullet 1
// ===========================================================================
//
// Bullet 2 (the post-apply gate) shipped in #4318 and was measured executing on
// two live scheduled runs. Bullet 1 — "the two writers cannot both win" — was
// re-measured NOT DONE on 2026-09-07: `grep -c '^concurrency:'` returned 0 on
// all four deploy lanes and no image-write mutex existed. These tests cover the
// lease that arbitrates the deploy lane's apply against loom-roll-and-validate,
// which is the pair that collided on 2026-08-19 — NOT every writer of the
// field. The POPULATION test below reads the writers off the workflow directory
// and holds the uncovered ones (loom-dataplane-roll, full-app-deploy-commercial,
// console-bluegreen-roll, this lane's own rollback) on a dated allowlist.
// Bullet 1 is therefore narrowed, not closed, and #3676 stays open.
//
// A `concurrency:` group is deliberately NOT the mechanism (GitHub keeps one
// pending run per group and CANCELS the previous one, converting a visible
// self-healing revert into a silently dropped roll), so nothing here asserts
// the presence of one.

const LEASE_ACQUIRE_STEP = 'Take the ESTATE IMAGE-WRITE lease';
const LEASE_RELEASE_STEP = 'Release the ESTATE IMAGE-WRITE lease';

/** A tag document in the shape `az tag list --resource-id` returns. */
const tagDoc = (tags = {}) => ({ id: 'acr-resource-id/providers/Microsoft.Resources/tags/default', name: 'default', properties: { tags } });

/** A live lease held by somebody else — the run id is the 2026-08-17 deploy. */
const foreignLease = (expires) => tagDoc({
  [ESTATE_IMAGE_LEASE_TAGS.owner]: 'gha:fgarofalo56/csa-inabox:32004118361:1',
  [ESTATE_IMAGE_LEASE_TAGS.expires]: String(expires),
  [ESTATE_IMAGE_LEASE_TAGS.holder]: 'https://github.com/fgarofalo56/csa-inabox/actions/runs/32004118361',
  [ESTATE_IMAGE_LEASE_TAGS.since]: '2026-08-17T07:09:09Z',
});

const ME = 'gha:fgarofalo56/csa-inabox:99:1';
const NOW = 1755420000;

test('LEASE: a free registry is CLAIMED, with an expiry derived from the TTL', () => {
  const v = decideEstateImageLeaseAcquire({
    doc: tagDoc({}), me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60,
  });
  assert.equal(v.action, 'claim');
  assert.equal(v.expiresEpoch, NOW + 900);
});

test('LEASE: a LIVE foreign holder is WAITED for, never claimed — this is the whole point', () => {
  const v = decideEstateImageLeaseAcquire({
    doc: foreignLease(NOW + 600), me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 300,
  });
  assert.equal(v.action, 'wait');
  assert.equal(v.remainingSeconds, 600);
  assert.match(v.reason, /held by 'gha:fgarofalo56\/csa-inabox:32004118361:1'/);
});

test('LEASE: the wait is BOUNDED — at the deadline it REFUSES rather than writing anyway', () => {
  const v = decideEstateImageLeaseAcquire({
    doc: foreignLease(NOW + 600), me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW,
  });
  assert.equal(v.action, 'refuse');
  assert.match(v.reason, /wrote NOTHING/);
});

test('LEASE: an EXPIRED holder is taken over, loudly', () => {
  const v = decideEstateImageLeaseAcquire({
    doc: foreignLease(NOW - 30), me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60,
  });
  assert.equal(v.action, 'claim');
  assert.match(v.reason, /STALE .* expired 30s ago/);
});

test('LEASE: this run RE-ENTERS its own lease instead of deadlocking against itself', () => {
  const doc = tagDoc({
    [ESTATE_IMAGE_LEASE_TAGS.owner]: ME,
    [ESTATE_IMAGE_LEASE_TAGS.expires]: String(NOW + 10),
  });
  const v = decideEstateImageLeaseAcquire({ doc, me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW });
  assert.equal(v.action, 'reentrant');
  assert.equal(v.expiresEpoch, NOW + 900);
});

test('LEASE: an UNREADABLE mutex is unknown and NEVER free — the fail-open that would void it', () => {
  const v = decideEstateImageLeaseAcquire({
    readError: "AuthorizationFailed: does not have authorization to perform action 'Microsoft.Resources/tags/read'",
    me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60,
  });
  assert.equal(v.action, 'unknown');
  assert.match(v.reason, /NOT established whether another lane is mid-write/);
});

test('LEASE: a CHANGED az projection is unknown, not an untagged registry', () => {
  // If `az tag list` ever stops returning `properties`, reading that as "no
  // tags" would report the mutex FREE to both lanes at the same instant — a
  // guard that fails open at the exact moment it stopped working.
  for (const doc of [{ tags: {} }, [], 'nope', null]) {
    const v = decideEstateImageLeaseAcquire({
      doc, me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60,
    });
    assert.equal(v.action, 'unknown', `doc ${JSON.stringify(doc)} must not resolve to a claimable lease`);
  }
  assert.equal(readEstateImageLease(tagDoc({})).status, 'read');
});

test('LEASE: an owner with an UNPARSEABLE expiry is unknown, not expired', () => {
  // Treating it as expired would let a second writer in; waiting on it forever
  // would deadlock the estate. It is UNKNOWN, with the exact clearing command.
  const doc = tagDoc({
    [ESTATE_IMAGE_LEASE_TAGS.owner]: 'gha:other:1:1',
    [ESTATE_IMAGE_LEASE_TAGS.expires]: 'soon',
  });
  const v = decideEstateImageLeaseAcquire({ doc, me: ME, nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60 });
  assert.equal(v.action, 'unknown');
  assert.match(v.reason, /--operation Merge --tags loomEstateImgOwner=none/);
});

test('LEASE: a holder id carrying "=" is refused before it can be written', () => {
  // `az tag update --tags k=v` splits on the first '=', so such an id would be
  // stored truncated and could never match itself on read-back — a lease held
  // by a name nobody can spell.
  const v = decideEstateImageLeaseAcquire({
    doc: tagDoc({}), me: 'gha:repo:1:1=x', nowEpoch: NOW, ttlSeconds: 900, waitDeadlineEpoch: NOW + 60,
  });
  assert.equal(v.action, 'usage');
});

test('LEASE RELEASE: the recorded holder CLEARS; a stranger does NOT', () => {
  const mineDoc = tagDoc({ [ESTATE_IMAGE_LEASE_TAGS.owner]: ME, [ESTATE_IMAGE_LEASE_TAGS.expires]: String(NOW + 10) });
  assert.equal(decideEstateImageLeaseRelease({ doc: mineDoc, me: ME, state: 'held' }).action, 'clear');

  const stolen = decideEstateImageLeaseRelease({ doc: foreignLease(NOW + 600), me: ME, state: 'held' });
  assert.equal(stolen.action, 'stolen');
  assert.match(stolen.reason, /NOT clearing the tags/);
});

test('LEASE RELEASE: an ERASED lease is its own verdict, and names no culprit it did not establish', () => {
  const v = decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: 'held' });
  assert.equal(v.action, 'erased');
  assert.match(v.reason, /is NOT established/);
  // R7: it may describe shapes to check, never assert which one happened.
  assert.doesNotMatch(v.reason, /was (erased|removed|deleted) by (the|an) (apply|ARM)/i);
});

test('LEASE RELEASE: a run that never took the lease releases nothing', () => {
  assert.equal(decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: 'none' }).action, 'noop');
  assert.equal(decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: '' }).action, 'usage');
  assert.equal(decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: 'maybe' }).action, 'usage');
});

// ---------------------------------------------------------------------------
// THE CLAIM THAT LANDS AND IS NEVER CONFIRMED. `az tag update` returns 0 and
// the read-back cannot be performed: this run's owner id is in the registry
// while it holds nothing. If that state never reaches the release path the
// mutex is stranded for a FULL TTL and every write on the other lane queues
// behind a run that has already exited — a transient ARM tag read turned into
// a 45-minute estate freeze, i.e. the outage this lease exists to prevent,
// reintroduced on a different key.
//
// `claimed` differs from `held` in what may be ASSERTED, not in whether the
// tags get cleaned up: a run that never confirmed cannot have lost exclusivity,
// so another run's id in the tag is an ordinary lost race, not the `stolen`
// incident.
// ---------------------------------------------------------------------------

test('LEASE RELEASE: a CLAIMED-but-unconfirmed run still clears the id it left behind', () => {
  const mine = tagDoc({
    [ESTATE_IMAGE_LEASE_TAGS.owner]: ME,
    [ESTATE_IMAGE_LEASE_TAGS.expires]: String(NOW + 900),
  });
  const v = decideEstateImageLeaseRelease({ doc: mine, me: ME, state: 'claimed' });
  assert.equal(v.action, 'clear', 'a claim that landed and was never cleared strands the mutex for a whole TTL');
  assert.match(v.reason, /never CONFIRMED/);
  // R7: it did not establish exclusivity, so it may not report on it either way.
  assert.doesNotMatch(v.reason, /was NOT exclusive\./);
});

test('LEASE RELEASE: a CLAIMED run that LOST the race leaves the winner alone, and does not call it theft', () => {
  const v = decideEstateImageLeaseRelease({ doc: foreignLease(NOW + 900), me: ME, state: 'claimed' });
  assert.equal(v.action, 'noop', 'clearing here would erase the WINNER\'s live lease — the erasure this mutex exists to prevent');
  assert.match(v.reason, /LOSING the claim race/);
  assert.doesNotMatch(v.reason, /Two lanes believed they held the same mutex/,
    'R7: a run that never confirmed cannot assert that two lanes held the mutex');

  // The same tags under `held` ARE the incident, and must still go red.
  assert.equal(decideEstateImageLeaseRelease({ doc: foreignLease(NOW + 900), me: ME, state: 'held' }).action, 'stolen');
});

test('LEASE RELEASE: a CLAIMED run over free tags has nothing stranded, so it is NOT the erasure case', () => {
  const v = decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: 'claimed' });
  assert.equal(v.action, 'noop');
  assert.match(v.reason, /nothing to clear/);
  // ... while the confirmed holder seeing the same thing is still the incident.
  assert.equal(decideEstateImageLeaseRelease({ doc: tagDoc({}), me: ME, state: 'held' }).action, 'erased');
});

test('LEASE RELEASE: an unreadable read-back under CLAIMED names the strand and the exact clearing command', () => {
  const v = decideEstateImageLeaseRelease({ readError: 'ARM said no', me: ME, state: 'claimed' });
  assert.equal(v.action, 'unknown');
  assert.match(v.reason, /is NOT established/, 'R7: it may not report a strand it could not observe');
  assert.match(v.reason, /az tag update --resource-id/, 'deploy-integrity R6: the remediation must be concrete');
  assert.doesNotMatch(v.reason, /this run holds the estate image-write lease and/,
    'R7: a claimed-but-unconfirmed run does not hold anything');
});

// ---------------------------------------------------------------------------
// The CLI, driven at its real entrypoint — the exit codes ARE the protocol the
// workflow loop branches on, so they are asserted rather than assumed.
// ---------------------------------------------------------------------------

const TAGS_PATH = 'tags.json';

function leaseCli(argv, { doc = null } = {}) {
  const out = [];
  const written = new Map();
  const files = new Map();
  if (doc !== null) files.set(TAGS_PATH, JSON.stringify(doc));
  const rc = cliMain(argv, {
    readFile: (p) => {
      if (!files.has(p)) throw new Error(`ENOENT ${p}`);
      return files.get(p);
    },
    writeFile: (p, body) => written.set(p, body),
    writeEnv: () => {},
    writeOutput: (line) => out.push(line),
    log: (s) => out.push(s),
    env: {},
  });
  return { rc, out: out.join('\n'), written };
}

test('LEASE CLI: the exit codes are the protocol — 0 claim, 3 wait, 1 refuse, 4 degrade, 2 usage', () => {
  const base = ['--me', ME, '--now', String(NOW), '--ttl-seconds', '900', '--tags', TAGS_PATH];

  const claim = leaseCli(['estate-image-lease-acquire', ...base, '--wait-deadline', String(NOW + 60),
    '--unknown-policy', 'refuse', '--expires-out', 'exp.txt'], { doc: tagDoc({}) });
  assert.equal(claim.rc, 0);
  assert.equal(claim.written.get('exp.txt'), `${NOW + 900}\n`,
    'the expiry must reach a FILE: the shell loop needs it on the next line, and a step output is collected at step end');

  assert.equal(leaseCli(['estate-image-lease-acquire', ...base, '--wait-deadline', String(NOW + 300),
    '--unknown-policy', 'refuse'], { doc: foreignLease(NOW + 600) }).rc, 3, 'a live holder before the deadline = WAIT');

  assert.equal(leaseCli(['estate-image-lease-acquire', ...base, '--wait-deadline', String(NOW),
    '--unknown-policy', 'refuse'], { doc: foreignLease(NOW + 600) }).rc, 1, 'at the deadline = REFUSE');

  const unknownArgs = ['estate-image-lease-acquire', '--me', ME, '--now', String(NOW), '--ttl-seconds', '900',
    '--wait-deadline', String(NOW + 60), '--tags-error', 'ARM said no'];
  assert.equal(leaseCli([...unknownArgs, '--unknown-policy', 'refuse']).rc, 1);
  const degraded = leaseCli([...unknownArgs, '--unknown-policy', 'degrade']);
  assert.equal(degraded.rc, 4);
  assert.match(degraded.out, /PROCEEDING UNLEASED/,
    'the degraded path must be LOUD — a silent unleased write is the defect, not the fix');

  // --unknown-policy has NO default: a lane must not inherit the other lane's
  // risk appetite by omitting the flag.
  assert.equal(leaseCli([...unknownArgs]).rc, 2);
  assert.equal(leaseCli([...unknownArgs, '--unknown-policy', 'maybe']).rc, 2);
});

test('LEASE CLI: neither --tags nor --tags-error, or BOTH, is a usage error on every subcommand', () => {
  for (const cmd of ['estate-image-lease-acquire', 'estate-image-lease-confirm', 'estate-image-lease-release']) {
    assert.equal(leaseCli([cmd, '--me', ME, '--now', String(NOW)]).rc, 2, `${cmd}: neither`);
    assert.equal(leaseCli([cmd, '--me', ME, '--now', String(NOW), '--tags', TAGS_PATH,
      '--tags-error', 'x'], { doc: tagDoc({}) }).rc, 2, `${cmd}: both`);
  }
});

test('LEASE CLI: confirm is 0 only when the registry names THIS run', () => {
  const mine = tagDoc({ [ESTATE_IMAGE_LEASE_TAGS.owner]: ME, [ESTATE_IMAGE_LEASE_TAGS.expires]: String(NOW + 900) });
  assert.equal(leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW), '--tags', TAGS_PATH],
    { doc: mine }).rc, 0);
  assert.equal(leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW), '--tags', TAGS_PATH],
    { doc: foreignLease(NOW + 900) }).rc, 1, 'another id in the tag means this run LOST the claim race');
  assert.equal(leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW),
    '--tags-error', 'read failed']).rc, 1, 'an unreadable read-back is not a confirmation');
});

test('LEASE CLI (R7): the confirm failure line asserts only what the READ-BACK established', () => {
  // The exit code was asserted above and the MESSAGE was not, which is how this
  // shipped: `estate-image-lease-confirm` forwarded the ACQUIRE path's refusal
  // verbatim, and that string is written for a run that has not claimed yet. On
  // the ORDINARY lost-claim race — the exact event the settle-and-read-back
  // exists to detect — it told the operator "TIMED OUT waiting" (no wait
  // happens: `waitDeadlineEpoch` is 0, so the timeout branch is unconditional),
  // "this run wrote NOTHING" (in the same sentence as "after the claim write" —
  // the four claim tags WERE written, which is what `claimed` records), and a
  // remaining-TTL figure belonging to the other run's hold.
  //
  // A green `rc === 1` is exactly as green over the false line as over the true
  // one. So the line is pinned.
  const lost = leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW), '--tags', TAGS_PATH],
    { doc: foreignLease(NOW + 900) });
  const free = leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW), '--tags', TAGS_PATH],
    { doc: tagDoc({}) });
  const unreadable = leaseCli(['estate-image-lease-confirm', '--me', ME, '--now', String(NOW),
    '--tags-error', 'az tag list exited 1: forbidden']);
  for (const r of [lost, free, unreadable]) assert.equal(r.rc, 1);

  // The three assertions the code could not make. Checked FIRST and on EVERY
  // failure branch, because forwarding the acquire reason put them on all of
  // them, and checked before the positive matches so a re-forwarded reason reds
  // on the R7 claim itself rather than on a missing phrase.
  for (const [label, r] of [['lost', lost], ['free', free], ['unreadable', unreadable]]) {
    assert.doesNotMatch(r.out, /wrote NOTHING/,
      `the ${label} confirm line claims the run "wrote NOTHING" — it wrote its claim tags, and that is the state the release step has to clean up`);
    assert.doesNotMatch(r.out, /TIMED OUT/,
      `the ${label} confirm line claims a timeout — confirm passes waitDeadlineEpoch 0 and waits for nothing`);
    assert.doesNotMatch(r.out, /for another -?\d+s/,
      `the ${label} confirm line carries the acquire path's remaining-TTL arithmetic into a context where it means nothing`);
  }

  assert.match(lost.out, /names another run, 'gha:fgarofalo56\/csa-inabox:32004118361:1'/,
    'the lost-claim line must still name the holder and its url — that is the operator-actionable part');
  assert.match(lost.out, /HAS written its own claim tags/,
    'the confirm line must say the claim tags may be recorded; a run told it "wrote NOTHING" has no reason to look for a strand');
  assert.match(free.out, /records no LIVE holder/);
  assert.match(free.out, /WHY is UNKNOWN from here/,
    'a read-back that finds the tag empty does not establish WHY, and may not pick one of the causes');
  assert.match(unreadable.out, /did not establish an owner/);
});

test('LEASE CLI: release exit codes distinguish CLEAR from "do not touch those tags"', () => {
  const mine = tagDoc({ [ESTATE_IMAGE_LEASE_TAGS.owner]: ME, [ESTATE_IMAGE_LEASE_TAGS.expires]: String(NOW + 900) });
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'held', '--tags', TAGS_PATH],
    { doc: mine }).rc, 0, '0 is the ONLY code that instructs the caller to write the clearing tags');
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'claimed', '--tags', TAGS_PATH],
    { doc: mine }).rc, 0, 'a claim that landed and still names this run must be cleared, or it strands the mutex');

  // 5 = fine, and DO NOT WRITE. Collapsing these into 0 would make the release
  // step write `owner=none` over the winner of a claim race — the erasure this
  // whole mutex exists to make impossible, performed by the release path.
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'none', '--tags', TAGS_PATH],
    { doc: tagDoc({}) }).rc, 5);
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'claimed', '--tags', TAGS_PATH],
    { doc: foreignLease(NOW + 900) }).rc, 5, 'a lost claim race must not clear the winner\'s tags');
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'claimed', '--tags', TAGS_PATH],
    { doc: tagDoc({}) }).rc, 5, 'nothing of this run\'s is stranded, so there is nothing to write');

  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'held', '--tags', TAGS_PATH],
    { doc: tagDoc({}) }).rc, 1, "ERASED must go red — it means this run's writes were not exclusive");
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'held', '--tags', TAGS_PATH],
    { doc: foreignLease(NOW + 900) }).rc, 1, 'STOLEN must go red for the same reason');
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'held',
    '--tags-error', 'ARM said no']).rc, 1);
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--state', 'claimed',
    '--tags-error', 'ARM said no']).rc, 1, 'a possible strand this run cannot see must be LOUD, not tidied away');

  // `--state` has no default, for the same reason `--unknown-policy` has none.
  assert.equal(leaseCli(['estate-image-lease-release', '--me', ME, '--tags', TAGS_PATH], { doc: mine }).rc, 2);
});

// ---------------------------------------------------------------------------
// THE WIRING. A decision nobody calls arbitrates nothing, and this whole issue
// is a case of every part working and the whole not.
// ---------------------------------------------------------------------------

test('WIRING: BOTH LEASED image writers take the lease, and the two shells are the SAME BYTES', () => {
  const deploy = readNorm(DEPLOY_WORKFLOW);
  const roll = readNorm(ROLL_WORKFLOW);
  for (const [label, yaml] of [['deploy-fiab-commercial', deploy], ['loom-roll-and-validate', roll]]) {
    assert.ok(yaml.includes(`      - name: ${LEASE_ACQUIRE_STEP}`), `${label} does not take the image-write lease`);
    assert.ok(yaml.includes(`      - name: ${LEASE_RELEASE_STEP}`), `${label} never releases the image-write lease`);
  }
  // Every difference between the lanes is an `env:` value. If the bodies ever
  // diverge, one lane gets a fix and the other silently does not — the exact
  // shape of #3888 (a re-pin ported to gcch/il5 without its guard).
  assert.equal(runBodyOf(deploy, LEASE_ACQUIRE_STEP), runBodyOf(roll, LEASE_ACQUIRE_STEP),
    'the two lanes\' lease-acquire shells have drifted apart');
  assert.equal(runBodyOf(deploy, LEASE_RELEASE_STEP), runBodyOf(roll, LEASE_RELEASE_STEP),
    'the two lanes\' lease-release shells have drifted apart');
});

// ---------------------------------------------------------------------------
// THE POPULATION. The test above asserts a step name is present in two NAMED
// files. It cannot notice a third image writer, and it could not notice a
// fourth added tomorrow — which is how this PR shipped a review round asserting
// the image field has "exactly two writers" in five places when the tree held
// more. Presence is not reachability, and neither is coverage: a claim about a
// POPULATION has to be measured against the population.
//
// So the writers are read off `.github/workflows/` rather than listed, exactly
// as DEPLOY_LANES is (#3907), and every file that writes the field must EITHER
// take this lease OR carry a dated, reasoned allowlist entry with an exact
// count. Adding a writer, or a second write inside an already-listed file, goes
// red until someone records why it is allowed to race.
// ---------------------------------------------------------------------------

/**
 * One workflow's shell lines, with `\`-continuations joined.
 *
 * Shared by BOTH write-site scanners below. The repo's real writers are wrapped
 * over four or five lines and several go through
 * `deploy-retry.mjs -- az … `, so a per-physical-line search finds neither.
 * Comment lines are dropped, because this file's own #2828-style commentary
 * quotes the command it is describing and a guard that counts prose is a guard
 * that reds on an edit to a comment.
 *
 * @param {string} yaml normalised (LF) workflow text
 * @returns {{line:number, text:string}[]} 1-based line number + joined text
 */
function logicalShellLines(yaml) {
  const lines = yaml.split('\n');
  /** @type {{line:number, text:string}[]} */
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*#/.test(lines[i])) continue;
    let logical = lines[i];
    let j = i;
    while (/\\\s*$/.test(lines[j]) && j + 1 < lines.length) {
      j += 1;
      logical += ` ${lines[j].replace(/^\s+/, '')}`;
    }
    out.push({ line: i + 1, text: logical });
    i = j;
  }
  return out;
}

/**
 * The `az containerapp` **CLI** image-write sites in one workflow.
 *
 * THIS ARM IS THE CLI ONE, AND ONLY THE CLI ONE. Naming that is not pedantry:
 * an earlier revision of this docblock, of both lane comments, of
 * reconcile-policy.mjs's header and of this PR's body said the guard required
 * "every image writer" to take the lease or carry an allowlist entry. It
 * required that of every `az containerapp` writer, and
 * `properties.template.containers[0].image` has a SECOND writer mechanism —
 * an ARM template deploy — which this function cannot see by construction. The
 * leased deploy lane's own write IS one, which is why the population assertion
 * below used to expect `deploy-fiab-commercial.yml` to be absent from this
 * arm's results. `armImageWriteSites` is the second arm; between them the claim
 * is again as wide as it is stated to be.
 *
 * KEYED TO THE SHAPE, NOT TO ONE SPELLING. The first cut of this matched
 * `az containerapp update` AND `--image`, which is one of at least four ways
 * the CLI writes the field — and the tree at head already held a second:
 * `gov-provision-mongo.yml` writes it twice, once through `update --image` and
 * once through `create … --image` in the else-branch of the same `if`. A guard
 * that measures one spelling of a population makes the same over-broad claim it
 * was written to stop, one level down (`each guard fix was a narrower
 * enumeration`). So the needle is (verb ∈ update|create|up|revision copy) AND
 * (an `--image` flag, OR a `--set` naming `containers[…].image`, OR a `--yaml`
 * spec, which carries the image inside the file). Each arm has its own positive
 * control below, so a rotted arm reds instead of silently reading zero.
 *
 * NOT boundary-filtered, on purpose. Which resource group a `-g "$RG"` resolves
 * to is a runtime fact, and a guard that guesses it would exclude the writer it
 * guessed wrong about. Every writer is in the population; the allowlist is
 * where the boundary and the reason get stated by a human.
 *
 * @param {string} yaml normalised (LF) workflow text
 * @returns {number[]} 1-based line numbers of the write sites
 */
function imageWriteSites(yaml) {
  const hits = [];
  for (const { line, text } of logicalShellLines(yaml)) {
    const mutates = /az\s+containerapp\s+(update|create|up|revision\s+copy)\b/.test(text);
    if (mutates && (
      /(^|\s)--image[\s=]/.test(text)
      || /(^|\s)--set[\s=][^\n]*containers\s*\[[^\]]*\]\s*\.\s*image/.test(text)
      || /(^|\s)--yaml[\s=]/.test(text)
    )) {
      hits.push(line);
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// ARM ARM. The second mechanism that writes
// `properties.template.containers[0].image`: `az deployment <scope> create`
// over a template that declares `Microsoft.App/containerApps`. The CLI arm
// above is blind to it, and the tree holds an AUTOMATIC, COMMERCIAL, UNLEASED
// instance — csa-loom-post-deploy-bootstrap.yml's iceberg-catalog deploy, which
// deploy-fiab-commercial chains as `needs: deploy-validate`, i.e. AFTER the
// deploy lane has released this lease, so it can write that field concurrently
// with the leased roll lane with no mutex at all.
// ---------------------------------------------------------------------------

/** Memo for {@link templateRendersContainerApp}; keyed by absolute path. */
const TEMPLATE_RENDER_MEMO = new Map();

/**
 * Does this bicep/JSON template — or any module it pulls in — declare a
 * Container App?
 *
 * Transitive on purpose. `platform/fiab/bicep/main.bicep` declares no
 * `Microsoft.App/containerApps` itself; it reaches them through the admin-plane
 * module chain, and a one-level check would report the three Gov boundary
 * deploys as non-writers. Bounded depth and memoised so a module cycle
 * terminates rather than hanging the suite.
 *
 * @param {string} absPath
 * @param {number} [depth]
 * @returns {boolean}
 */
function templateRendersContainerApp(absPath, depth = 0) {
  if (depth > 10) return false;
  if (TEMPLATE_RENDER_MEMO.has(absPath)) return TEMPLATE_RENDER_MEMO.get(absPath);
  if (!existsSync(absPath)) {
    // Callers classify a missing template as OPAQUE before they get here; this
    // is the module-walk case (a `module x '…'` pointing at a path that is not
    // there), where "absent" genuinely contributes no Container App.
    TEMPLATE_RENDER_MEMO.set(absPath, false);
    return false;
  }
  const text = readFileSync(absPath, 'utf8');
  if (/Microsoft\.App\/containerApps/.test(text)) {
    TEMPLATE_RENDER_MEMO.set(absPath, true);
    return true;
  }
  let found = false;
  for (const m of text.matchAll(/^\s*module\s+\S+\s+'([^']+)'/gm)) {
    if (templateRendersContainerApp(resolve(dirname(absPath), m[1]), depth + 1)) {
      found = true;
      break;
    }
  }
  TEMPLATE_RENDER_MEMO.set(absPath, found);
  return found;
}

/**
 * The ARM-template image-write sites in one workflow, in THREE buckets.
 *
 * "I COULD NOT RESOLVE THE TEMPLATE" IS NOT "IT IS NOT A WRITER". That
 * collapse is deploy-integrity R7 — the same one that turned "I could not reach
 * the registry" into "the tag does not exist" — and a scanner that made it
 * would read `-f "$BICEP_PATH"` as a clean bill of health. So an
 * `az deployment … create` whose template cannot be resolved STATICALLY lands
 * in `opaque`, which the population test requires to be disclosed and
 * exactly counted, exactly like a writer.
 *
 * `$GITHUB_WORKSPACE/` is stripped before resolution because in Actions it IS
 * the repo root by definition — a narrow, stated substitution, not a guess. Any
 * other `$` in the path stays opaque.
 *
 * @param {string} yaml normalised (LF) workflow text
 * @param {string} [root] repo root the template paths resolve against
 * @returns {{writers:number[], opaque:number[]}}
 */
function armImageWriteSites(yaml, root = REPO_ROOT) {
  /** @type {number[]} */ const writers = [];
  /** @type {number[]} */ const opaque = [];
  for (const { line, text } of logicalShellLines(yaml)) {
    if (!/az\s+deployment\s+(group|sub|subscription|tenant|mg|management-group)\s+create\b/.test(text)) continue;
    const m = text.match(/(?:^|\s)(?:-f|--template-file)[\s=]+["']?([^"'\s]+)/);
    if (!m) {
      // No `--template-file` on this logical line. Either the flag lives in an
      // array the shell expands at runtime (deploy-fiab-commercial's
      // `"${DEPLOY_ARGS[@]}"`), or it is `--template-uri` / `--template-spec`,
      // or the line is prose quoting the command. All three are unresolvable
      // HERE and none of them is evidence of not writing.
      opaque.push(line);
      continue;
    }
    const ref = m[1].replace(/^\$\{?GITHUB_WORKSPACE\}?\//, '').replace(/^\.\//, '');
    if (/[$]/.test(ref)) { opaque.push(line); continue; }
    const abs = resolve(root, ref);
    if (!existsSync(abs)) { opaque.push(line); continue; }
    if (templateRendersContainerApp(abs)) writers.push(line);
  }
  return { writers, opaque };
}

/** The two lanes this lease is wired into. Asserted, not assumed. */
const LEASED_WRITER_FILES = Object.freeze(['deploy-fiab-commercial.yml', 'loom-roll-and-validate.yml']);

/**
 * Image writers that do NOT take the estate image-write lease, with the reason
 * and the date the reason was taken. `writes` is the exact site count, so a new
 * write inside an already-listed file is also a red.
 *
 * An entry here is a DISCLOSED GAP, not an exemption: #3676 stays open for
 * every one of them.
 */
const UNLEASED_IMAGE_WRITERS = Object.freeze({
  'loom-dataplane-roll.yml': {
    writes: 2,
    recorded: '2026-09-08',
    reason:
      'THE REAL SURVIVING GAP. Roll + rollback over loom-unity / iceberg-catalog / loom-trino, on the SAME `workflow_run: build-fiab-images-acr-tasks` completion that triggers the leased roll lane, against apps the nightly apply re-renders from appImageTags (reconcile-policy.mjs ESTATE_ROLL_LANES names this lane for three of the four apps, and deploy-fiab-commercial dispatches it in the #3799 auto-heal for "the image this apply overwrote"). The #3676 shape survives here. Not leased in this PR because it is a second lane with its own rollback and boundary inputs; #3676 stays open for it.',
  },
  'full-app-deploy-commercial.yml': {
    writes: 1,
    recorded: '2026-09-08',
    reason:
      'workflow_dispatch only, loops every app. A human-run full app deploy racing the nightly apply is a possible collision, but it is not automatic and it is not the 2026-08-19 shape. #3676.',
  },
  'console-bluegreen-roll.yml': {
    writes: 1,
    recorded: '2026-09-08',
    reason:
      'workflow_dispatch only, loom-console — the same app the leased roll lane writes, so a dispatched blue/green roll CAN still race the apply. Not automatic. #3676.',
  },
  'gov-console-roll.yml': {
    writes: 3,
    recorded: '2026-09-08',
    reason:
      'Gov boundary. Two real writes (roll + rollback) and one `ROLLBACK_ADVICE=` string that quotes the command for the operator; the string is counted rather than pattern-excluded, because a scanner clever enough to drop it is a scanner that can drop a real write. No estate image-write lease exists in GCC/GCC-High/IL5 at all: per cloud-parity.md this capability is INCOMPLETE until ported. #3676.',
  },
  'gov-provision-mongo.yml': {
    writes: 2,
    recorded: '2026-09-09',
    reason:
      'Gov boundary, provisioning-time writes of a pinned upstream image (loom-mongo:7) on a dispatch lane, not a roll of a Loom-built app. TWO sites, not one: `az containerapp update --image` when the app already exists, and `az containerapp create … --image` in the else-branch of the same `if`. The create branch was invisible to the first version of this scanner, which is why the needle is now keyed to the SHAPE. Same unported-to-Gov gap as above. #3676.',
  },
  'deploy-portal.yml': {
    writes: 2,
    recorded: '2026-09-08',
    reason:
      'Different estate entirely: rg-csa-portal-<env>, csa-portal-backend / csa-portal-frontend. The admin-plane apply never renders those apps, so there is no shared field to arbitrate.',
  },
});

/**
 * ARM-TEMPLATE image writers that do NOT take the estate image-write lease.
 *
 * Same discipline as UNLEASED_IMAGE_WRITERS — exact site count, ISO date,
 * reason naming a tracking issue — for the mechanism the CLI arm cannot see.
 * Measured 2026-09-11 by `armImageWriteSites` over `.github/workflows/`.
 *
 * An entry here is a DISCLOSED GAP, not an exemption. #3676 stays open for
 * every one of them, and the first entry below is a GENUINE NEW FINDING, not a
 * bookkeeping row: it is automatic, Commercial, and unmutexed.
 */
const UNLEASED_ARM_IMAGE_WRITERS = Object.freeze({
  'csa-loom-post-deploy-bootstrap.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'THE SURVIVING AUTOMATIC COMMERCIAL ARM WRITER, and the one that motivated this whole second arm. `az deployment group create -f platform/fiab/bicep/modules/data-plane/iceberg-catalog-aca.bicep -p catalogConfig=…` where catalogConfig carries "image":"$UNITY_IMG"; the module sets template.containers[0].image. It is NOT a dispatch lane: deploy-fiab-commercial runs this whole workflow as a chained `uses:` job on `needs: deploy-validate`, i.e. AFTER the deploy lane has RELEASED this lease, so it can write the image field concurrently with loom-dataplane-roll or the leased roll lane with no mutex. iceberg-catalog is also named in reconcile-policy.mjs ESTATE_ROLL_LANES for the #3799 auto-heal, so it is squarely inside the population this lease is about. Not leased in this PR because the lease shell is a 180-line block duplicated byte-identically across its lanes and a third copy needs its own TTL/wait/unknown-policy decision taken deliberately. #3676.',
  },
  'deploy-fiab-gcc.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'GCC boundary. `az deployment sub create -f platform/fiab/bicep/main.bicep`, which reaches Microsoft.App/containerApps through the admin-plane module chain. No estate image-write lease exists in GCC/GCC-High/IL5 at all: per cloud-parity.md this capability is INCOMPLETE until ported. GCC is additionally supported-in-code and never exercised (0 of 75 recorded runs executed a deploy step), so this site has never actually written anything. #3676.',
  },
  'deploy-fiab-gcch.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'GCC-High boundary. Same `az deployment sub create -f platform/fiab/bicep/main.bicep` shape, and this one DOES carry deploy receipts. Unported sovereign gap: no estate image-write lease exists in that boundary. cloud-parity.md, #3676.',
  },
  'deploy-fiab-il5.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'IL5 boundary. Same `az deployment sub create -f platform/fiab/bicep/main.bicep` shape. Unported sovereign gap, same as GCC-High. cloud-parity.md, #3676.',
  },
  'deploy-health.yml': {
    writes: 3,
    recorded: '2026-11-29',
    reason:
      'LHDS, dispatch-only, Commercial and GCC-High. THREE sites since #5495: phase 3 (lock the stamp gateway public listener to Front Door, run only after a verified Front Door read) is the SAME health.bicep in the SAME job, sequential, adding only publicListenerLocked=true, so it re-writes the same single field with the same image. Before that TWO sites since #5345 (operator-approved re-take 2026-11-17): phase 1 and phase 2 of the KV-issued TLS deploy both run the SAME health.bicep in the SAME job, sequentially, phase 2 only adding issuedTlsSecretUri, so they re-write the same single field with the same image and never race each other. `az deployment sub create -f platform/fiab/bicep/health.bicep` renders exactly ONE Container App, loom-health-cp (modules/health/control-plane.bicep), which admin-plane/main.bicep never renders and which no roll, redeploy-with-apps or dataplane-roll lane writes (it is in no ROLL_APPS list and no appImageTags key; scripts/ci/deploy-image-roles.mjs NOT_ROLL_BLOCKING). So the field this deploy writes is not a field any leased writer writes: no shared field to arbitrate, and taking the estate lease would only make a health deploy wait on an unrelated roll. The risk this DOES leave is a health deploy starting while the estate is mid-roll on the same hub environment; the estate-pause gate is the only serialiser. Same shape as deploy-loom-sharing.yml. Revisit if loom-health-cp ever joins a roll set. Refs #5116.',
  },
  'deploy-loom-sharing.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'platform/fiab/bicep/modules/compute/loom-sharing-app.bicep does set containers[].image, but that app is not rendered by admin-plane/main.bicep, so the nightly apply never writes the same field — no shared field to arbitrate. Listed rather than pattern-excluded so the claim is checked by a human when the admin plane grows the app. #3676.',
  },
  'gov-provision-dataplane-images.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, provisioning-time deploy of data-plane/duckdb-aca.bicep on a dispatch lane. Unported sovereign gap: no lease exists in that boundary. cloud-parity.md, #3676.',
  },
  'gov-provision-dbt.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, provisioning-time deploy of integration/dbt-runner.bicep on a dispatch lane. Unported sovereign gap. cloud-parity.md, #3676.',
  },
  'gov-provision-maps.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, provisioning-time deploy of compute/loom-maps-app.bicep on a dispatch lane. Unported sovereign gap. cloud-parity.md, #3676.',
  },
  'gov-provision-streaming-migrate.yml': {
    writes: 2,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, TWO sites: data-plane/loom-migrate-aca.bicep and data-plane/loom-risingwave-aca.bicep, both on the same dispatch lane. Counted separately so adding a third is a red. Unported sovereign gap. cloud-parity.md, #3676.',
  },
  'gov-provision-trino.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, provisioning-time deploy of data-plane/loom-trino-aca.bicep on a dispatch lane. Its SECOND az deployment site (data-plane/loom-trino-lake-rbac.bicep, #4473) now resolves as a non-writer — a Storage Blob Data Reader role assignment, no Microsoft.App/containerApps — so it is counted in neither bucket. Unported sovereign gap. cloud-parity.md, #3676.',
  },
  'gov-provision-wrangler.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, provisioning-time deploy of integration/wrangler.bicep on a dispatch lane. Unported sovereign gap. cloud-parity.md, #3676.',
  },
  'gov-uc-purview-wire.yml': {
    writes: 1,
    recorded: '2026-09-11',
    reason:
      'Gov boundary, deploy of compute/loom-unity-app.bicep while wiring Unity Catalog to Purview. Unported sovereign gap. cloud-parity.md, #3676.',
  },
});

/**
 * `az deployment … create` sites whose template could NOT be resolved
 * statically — so whether they write a Container App image field is UNKNOWN.
 *
 * THIS LIST EXISTS BECAUSE UNKNOWN IS NOT NO. Dropping these would make the
 * ARM arm read clean over a lane deploying an arbitrary `$BICEP_PATH`, which is
 * the shape of every guard-that-does-not-watch this repo has had to fix. They
 * are counted and dated like writers; reclassifying one is a deliberate act.
 * Measured 2026-09-11.
 */
const OPAQUE_ARM_DEPLOY_SITES = Object.freeze({
  'deploy-fiab-commercial.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'THE LEASED LANE ITSELF. Its apply is `deploy-retry.mjs … -- az deployment sub create "${DEPLOY_ARGS[@]}"`, so the template lives in a shell array this scanner cannot expand. It is not a gap: this file takes the estate image-write lease, which is placed AROUND that apply, and the WIRING test asserts the acquire step is present and adjacent to the re-pin. Listed so the array-indirection shape is disclosed rather than read as "no ARM write here". #3676.',
  },
  'csa-loom-post-deploy-bootstrap.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'A `::notice::` string quoting `az deployment sub create … -p loomPostureFunctionUrl=…` as operator advice (#4161). Prose, not a command. Counted rather than pattern-excluded for the same reason gov-console-roll.yml\'s ROLLBACK_ADVICE string is counted in the CLI arm: a scanner clever enough to drop prose is a scanner that can drop a real write. #3676.',
  },
  'deploy-copilot-function.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      '`az deployment group create -f "$BICEP_PATH"` — the template is chosen at runtime, so this scanner cannot say whether it renders a Container App. GENUINELY UNKNOWN, and recorded as unknown rather than as a pass. The lane deploys the copilot Azure Function, which is not a Container App on any path anyone has recorded, but that is a reading of intent and not a measurement. #3676.',
  },
  'deploy-fiab-gcc.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'An `::error::` string quoting `az deployment sub create` in the "no target subscription" refusal. Prose, not a command; counted for the same reason as the other prose sites. #3676.',
  },
  'deploy-fiab-gcch.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'An `::error::` string quoting `az deployment sub create` in the "no target subscription" refusal. Prose, not a command; counted for the same reason as the other prose sites. #3676.',
  },
  'gov-build-images.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'An `::error::` string telling the operator to run phase 1 (`az deployment sub create … deployAppsEnabled=false`) first. Prose, not a command. #3676.',
  },
  'gov-provision-runner-images.yml': {
    sites: 1,
    recorded: '2026-09-11',
    reason:
      'An `::error::` string telling the operator to run phase 1 (`az deployment sub create … deployAppsEnabled=false`) first. Prose, not a command. #3676.',
  },
});

test('POPULATION: every `az containerapp` CLI image writer is LEASED or is a dated, reasoned, exactly-counted gap', () => {
  const files = readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 40, `only ${files.length} workflows were read — the population scan found nothing to scan`);

  /** @type {Record<string, number[]>} */
  const writers = {};
  const leaseTakers = [];
  for (const f of files) {
    const yaml = readNorm(join(WORKFLOW_DIR, f));
    if (yaml.includes(`      - name: ${LEASE_ACQUIRE_STEP}`)) leaseTakers.push(f);
    const sites = imageWriteSites(yaml);
    if (sites.length) writers[f] = sites;
  }

  // The scan has to actually find the writers it is counting. If the needle
  // rots (a rename of `az containerapp update`, a new wrapper), every file
  // reads zero and the guard congratulates the tree on having no writers.
  //
  // THIS COUNT IS NOT THE ONLY CONTROL, and on its own it would be a weak one:
  // it counts files matching the SAME needle, so widening the tree with a
  // spelling the needle does not know leaves it perfectly satisfied. The
  // per-spelling positive control below is what covers that.
  assert.ok(
    Object.keys(writers).length >= 6,
    `the image-write scan found only ${Object.keys(writers).length} workflow(s) with a Container App image-write site. That is fewer than this tree is known to have, so the scan — not the tree — is what changed.`,
  );

  assert.deepEqual(leaseTakers, LEASED_WRITER_FILES,
    'the set of workflows taking the estate image-write lease changed. Update LEASED_WRITER_FILES and say in the lane comments which writers are covered.');

  // 1. Nothing writes the field un-leased and un-disclosed.
  for (const [file, sites] of Object.entries(writers)) {
    if (LEASED_WRITER_FILES.includes(file)) continue;
    const entry = UNLEASED_IMAGE_WRITERS[file];
    assert.ok(entry,
      `${file} writes a Container App image field at line(s) ${sites.join(', ')} and neither takes the estate image-write lease nor appears in UNLEASED_IMAGE_WRITERS. Either wire the lease into it, or record here WHY it may race the apply — an undisclosed writer is the #3676 shape with nobody watching.`);
    assert.equal(sites.length, entry.writes,
      `${file} now has ${sites.length} image-write site(s) (line(s) ${sites.join(', ')}), not the ${entry.writes} recorded on ${entry.recorded}. The recorded reason was taken against the old set and does not carry over by itself.`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(entry.recorded), `${file}'s allowlist entry has no ISO date`);
    assert.ok(entry.reason.length > 60, `${file}'s allowlist entry has no real reason`);
    assert.ok(/#\d{3,}|rg-csa-portal/.test(entry.reason),
      `${file}'s allowlist entry names no tracking issue and no reason it is out of scope`);
  }

  // 2. No stale entries. A file that stopped writing the field must leave the
  //    list, or the list becomes a record of things that used to be true — the
  //    failure mode a hand-listed population always ends in.
  for (const file of Object.keys(UNLEASED_IMAGE_WRITERS)) {
    assert.ok(writers[file],
      `UNLEASED_IMAGE_WRITERS lists ${file}, but it has no Container App image-write site any more. Drop the entry.`);
  }

  // 3. The leased lanes' own counts are pinned too, so an image write added
  //    OUTSIDE the leased window in a lane that happens to take the lease
  //    somewhere is not silently covered by the file-level check above.
  //    loom-roll-and-validate writes twice: the leased roll, and the rollback
  //    (disclosed at its step). deploy-fiab-commercial writes through
  //    `az deployment sub create`, never a `az containerapp` mutation — and
  //    that ARM write is NOT invisible any more: it is counted by the ARM arm's
  //    test below, as an OPAQUE site on a lane that takes the lease.
  assert.equal((writers['loom-roll-and-validate.yml'] ?? []).length, 2,
    'loom-roll-and-validate.yml no longer has exactly 2 image writes (the leased roll + the disclosed rollback). A third write needs its own disclosure at the step.');
  assert.equal(writers['deploy-fiab-commercial.yml'], undefined,
    'deploy-fiab-commercial.yml grew a direct `az containerapp` image write. Its image write is the ARM apply, which the lease is placed around; a direct CLI write is a second, unarbitrated path.');
});

test('POPULATION CONTROL: the scanner recognises EVERY spelling that writes the image field, not just the one the first cut matched', () => {
  // THE POSITIVE CONTROL FOR THE NEEDLE ITSELF. The file-count assertion above
  // cannot catch a spelling the needle does not know — it counts files matching
  // that same needle, so a tree full of `containerapp create --image` reads as a
  // tree with no writers and the guard congratulates it. That is exactly how
  // `gov-provision-mongo.yml`'s create-branch write sat uncounted inside an
  // allowlist entry that asserted an EXACT count of 1.
  //
  // So each arm of the shape is driven directly. If any arm rots, this reds and
  // names the arm, rather than the population test silently under-reading.
  const wrap = (cmd) => `jobs:\n  j:\n    steps:\n      - name: write\n        run: |\n          ${cmd}\n`;
  const spellings = {
    'update --image': 'az containerapp update -n loom-console -g rg --image "$ACR/loom-console:$TAG" -o none',
    'create --image': 'az containerapp create -n loom-console -g rg --environment cae --image "$ACR/loom-console:$TAG" -o none',
    'revision copy --image': 'az containerapp revision copy -n loom-console -g rg --image "$ACR/loom-console:$TAG" -o none',
    'up --image': 'az containerapp up -n loom-console -g rg --image "$ACR/loom-console:$TAG"',
    'update --set containers[0].image': 'az containerapp update -n loom-console -g rg --set "properties.template.containers[0].image=$ACR/loom-console:$TAG" -o none',
    'update --yaml': 'az containerapp update -n loom-console -g rg --yaml app.yaml -o none',
    'line-continued update --image': 'az containerapp update -n loom-console -g rg \\\n            --image "$ACR/loom-console:$TAG" \\\n            -o none',
    'wrapped through deploy-retry': 'node scripts/ci/deploy-retry.mjs --step "roll" -- az containerapp create -n loom-console -g rg --environment cae --image "$IMG"',
  };
  for (const [label, cmd] of Object.entries(spellings)) {
    assert.equal(imageWriteSites(wrap(cmd)).length, 1,
      `the image-write scanner does not see the '${label}' spelling. A writer using it would be invisible to the POPULATION guard, and the allowlist's exact counts would be exact about the wrong set.`);
  }

  // NEGATIVE CONTROL. A needle that matches everything is not a measurement
  // either: the tree is full of `az containerapp update --set-env-vars`, which
  // does NOT touch the image field, and counting those would bury the writers
  // that matter in noise the allowlist would then have to excuse.
  const notWriters = {
    'update --set-env-vars': 'az containerapp update -n loom-console -g rg --set-env-vars "LOOM_X=1" -o none',
    'show': 'az containerapp show -n loom-console -g rg --query properties.latestRevisionName -o tsv',
    'env var that merely names the field': 'echo "properties.template.containers[0].image is the field"',
    'a commented-out writer': '# az containerapp update -n loom-console -g rg --image "$IMG"',
    'a --set on a different property': 'az containerapp update -n loom-console -g rg --set "properties.template.scale.minReplicas=1" -o none',
  };
  for (const [label, cmd] of Object.entries(notWriters)) {
    assert.equal(imageWriteSites(wrap(cmd)).length, 0,
      `the image-write scanner counts '${label}' as an image write. It is not one, and a scanner that counts non-writers makes the allowlist a record of noise.`);
  }

  // And the real tree still contains the instance that motivated the widening,
  // so this control cannot pass over a tree where the create branch was simply
  // deleted and the needle left broken.
  const mongo = imageWriteSites(readNorm(join(WORKFLOW_DIR, 'gov-provision-mongo.yml')));
  assert.equal(mongo.length, 2,
    `gov-provision-mongo.yml reads ${mongo.length} image-write site(s) (line(s) ${mongo.join(', ')}). It has an update branch and a create branch; if that is no longer true, re-take the allowlist count deliberately rather than letting this control be the thing that changed.`);
});

test('POPULATION (ARM): every `az deployment` writer of the image field is LEASED, disclosed, or recorded as UNRESOLVED', () => {
  const files = readdirSync(WORKFLOW_DIR).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 40, `only ${files.length} workflows were read — the ARM population scan found nothing to scan`);

  /** @type {Record<string, number[]>} */ const armWriters = {};
  /** @type {Record<string, number[]>} */ const armOpaque = {};
  const leaseTakers = [];
  for (const f of files) {
    const yaml = readNorm(join(WORKFLOW_DIR, f));
    if (yaml.includes(`      - name: ${LEASE_ACQUIRE_STEP}`)) leaseTakers.push(f);
    const { writers, opaque } = armImageWriteSites(yaml);
    if (writers.length) armWriters[f] = writers;
    if (opaque.length) armOpaque[f] = opaque;
  }

  // The scan has to find something. A rename of `az deployment group create`, a
  // new wrapper, or a broken path resolution would make every file read zero
  // and the guard congratulate a tree it never looked at. The per-shape control
  // below is what covers a spelling this count cannot see.
  assert.ok(Object.keys(armWriters).length >= 10,
    `the ARM image-write scan found only ${Object.keys(armWriters).length} workflow(s) deploying a template that renders Microsoft.App/containerApps. That is fewer than this tree is known to have, so the scan — not the tree — is what changed.`);

  // 1. Every ARM writer takes the lease or is disclosed with an exact count.
  for (const [file, sites] of Object.entries(armWriters)) {
    if (LEASED_WRITER_FILES.includes(file)) continue;
    const entry = UNLEASED_ARM_IMAGE_WRITERS[file];
    assert.ok(entry,
      `${file} deploys an ARM template that renders Microsoft.App/containerApps at line(s) ${sites.join(', ')} — i.e. it writes properties.template.containers[0].image — and neither takes the estate image-write lease nor appears in UNLEASED_ARM_IMAGE_WRITERS. The CLI arm cannot see this shape; that is the whole reason this list exists.`);
    assert.equal(sites.length, entry.writes,
      `${file} now has ${sites.length} ARM image-write site(s) (line(s) ${sites.join(', ')}), not the ${entry.writes} recorded on ${entry.recorded}.`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(entry.recorded), `${file}'s ARM allowlist entry has no ISO date`);
    assert.ok(entry.reason.length > 60, `${file}'s ARM allowlist entry has no real reason`);
    assert.ok(/#\d{3,}/.test(entry.reason), `${file}'s ARM allowlist entry names no tracking issue`);
  }

  // 2. Every UNRESOLVED site is disclosed with an exact count too. This is the
  //    R7 half: "I could not resolve the template" must not be storable as
  //    "not a writer".
  for (const [file, sites] of Object.entries(armOpaque)) {
    const entry = OPAQUE_ARM_DEPLOY_SITES[file];
    assert.ok(entry,
      `${file} has ${sites.length} \`az deployment … create\` site(s) at line(s) ${sites.join(', ')} whose template this scan could NOT resolve statically, and it is not in OPAQUE_ARM_DEPLOY_SITES. Unknown is not no: record what it deploys, or make the template reference static.`);
    assert.equal(sites.length, entry.sites,
      `${file} now has ${sites.length} unresolvable \`az deployment … create\` site(s) (line(s) ${sites.join(', ')}), not the ${entry.sites} recorded on ${entry.recorded}.`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(entry.recorded), `${file}'s OPAQUE entry has no ISO date`);
    assert.ok(entry.reason.length > 60, `${file}'s OPAQUE entry has no real reason`);
    assert.ok(/#\d{3,}/.test(entry.reason), `${file}'s OPAQUE entry names no tracking issue`);
  }

  // 3. No stale entries in either list.
  for (const file of Object.keys(UNLEASED_ARM_IMAGE_WRITERS)) {
    assert.ok(armWriters[file],
      `UNLEASED_ARM_IMAGE_WRITERS lists ${file}, but it no longer deploys a container-app-rendering template. Drop the entry.`);
  }
  for (const file of Object.keys(OPAQUE_ARM_DEPLOY_SITES)) {
    assert.ok(armOpaque[file],
      `OPAQUE_ARM_DEPLOY_SITES lists ${file}, but every \`az deployment … create\` in it now resolves. Drop the entry, or move it to UNLEASED_ARM_IMAGE_WRITERS if it turned out to be a writer.`);
  }

  // 4. THE FINDING THIS ARM WAS BUILT FOR, pinned by name so a future edit that
  //    leases it (good) or deletes it (also fine) has to say so deliberately.
  assert.deepEqual(armWriters['csa-loom-post-deploy-bootstrap.yml']?.length, 1,
    'csa-loom-post-deploy-bootstrap.yml no longer has exactly 1 ARM container-app deploy. That lane is AUTOMATIC on Commercial (deploy-fiab-commercial chains it as `needs: deploy-validate`) and unleased; re-take the count deliberately.');
});

test('POPULATION CONTROL (ARM): the scanner sees the deploy shape, resolves module chains, and refuses to call an unresolvable template a non-writer', () => {
  const wrap = (cmd) => `jobs:\n  j:\n    steps:\n      - name: deploy\n        run: |\n          ${cmd}\n`;
  const ICEBERG = 'platform/fiab/bicep/modules/data-plane/iceberg-catalog-aca.bicep';
  const ROOT_BICEP = 'platform/fiab/bicep/main.bicep';

  // POSITIVE. Each scope verb and flag spelling that really deploys a template.
  const writers = {
    'group create -f': `az deployment group create -g rg -n n -f ${ICEBERG} -p catalogConfig='{"image":"acr/loom-unity:deadbeef"}' -o none`,
    'sub create -f': `az deployment sub create -l eastus -n n -f ${ICEBERG} -o none`,
    '--template-file long form': `az deployment group create -g rg -n n --template-file ${ICEBERG} -o none`,
    'line-continued': `az deployment group create -g rg \\\n            -n n \\\n            -f ${ICEBERG} \\\n            -o none`,
    'wrapped through deploy-retry': `node scripts/ci/deploy-retry.mjs --step "apply" -- az deployment sub create -l eastus -f ${ICEBERG}`,
    '$GITHUB_WORKSPACE prefix': `az deployment group create -g rg -n n -f "$GITHUB_WORKSPACE/${ICEBERG}" -o none`,
    // The transitive case. main.bicep declares no containerApps itself; a
    // one-level check would score the three Gov boundary deploys as clean.
    'module chain (main.bicep)': `az deployment sub create -l eastus -n n -f ${ROOT_BICEP} -o none`,
  };
  for (const [label, cmd] of Object.entries(writers)) {
    const { writers: w, opaque } = armImageWriteSites(wrap(cmd));
    assert.equal(w.length, 1,
      `the ARM image-write scanner does not see the '${label}' shape as a writer (writers=${w.length}, opaque=${opaque.length}). A writer using it would be invisible to the ARM POPULATION guard.`);
  }

  // NEGATIVE. A needle that matches every ARM deploy would bury the writers in
  // noise the allowlist then has to excuse.
  const notWriters = {
    'a template with no Container App': 'az deployment group create -g rg -n n -f platform/fiab/bicep/modules/admin-plane/ai-search.bicep -o none',
    'what-if writes nothing': `az deployment group what-if -g rg -f ${ICEBERG}`,
    'a commented-out deploy': `# az deployment group create -g rg -n n -f ${ICEBERG}`,
    'a group show': 'az deployment group show -g rg -n n --query properties.outputs',
  };
  for (const [label, cmd] of Object.entries(notWriters)) {
    const { writers: w, opaque } = armImageWriteSites(wrap(cmd));
    assert.equal(w.length + opaque.length, 0,
      `the ARM image-write scanner counted '${label}' (writers=${w.length}, opaque=${opaque.length}). It is not an unresolved container-app deploy, and a scanner that counts non-writers makes the disclosure lists a record of noise.`);
  }

  // UNKNOWN IS ITS OWN BUCKET, and this is the arm that proves it. Each of
  // these must land in `opaque`, NOT in the silent remainder — a runtime
  // template path read as "no write here" is exactly the R7 collapse this
  // whole guard exists to refuse.
  const unresolvable = {
    'runtime variable path': 'az deployment group create -g rg -n n -f "$BICEP_PATH" -o none',
    // Not loom-trino-lake-rbac.bicep: #4473 wrote that file, so it now EXISTS
    // and resolves as a non-writer — reusing it here would make this control
    // assert against a path the same PR made true out from under it. Any path
    // confirmed absent from the tree proves the same UNRESOLVED behavior.
    'a template that does not exist': 'az deployment group create -g rg -n n -f platform/fiab/bicep/modules/data-plane/does-not-exist-template.bicep -o none',
    'template-uri': 'az deployment group create -g rg -n n --template-uri https://example.invalid/t.json',
    'flags hidden in a shell array': 'az deployment sub create "${DEPLOY_ARGS[@]}"',
  };
  for (const [label, cmd] of Object.entries(unresolvable)) {
    const { writers: w, opaque } = armImageWriteSites(wrap(cmd));
    assert.equal(opaque.length, 1,
      `the ARM scanner did not record '${label}' as UNRESOLVED (writers=${w.length}, opaque=${opaque.length}). Treating an unresolvable template as a non-writer is the deploy-integrity R7 collapse: it states as fact something it did not establish.`);
    assert.equal(w.length, 0, `'${label}' was scored as a resolved writer, which cannot be right — its template is not statically knowable.`);
  }

  // And the real tree still holds the instance that motivated this arm, so the
  // control cannot pass over a tree where the finding was deleted and the
  // needle left broken.
  const boot = armImageWriteSites(readNorm(join(WORKFLOW_DIR, 'csa-loom-post-deploy-bootstrap.yml')));
  assert.equal(boot.writers.length, 1,
    `csa-loom-post-deploy-bootstrap.yml reads ${boot.writers.length} ARM container-app deploy site(s) (line(s) ${boot.writers.join(', ')}). It deploys iceberg-catalog-aca.bicep with an image in catalogConfig; if that is no longer true, re-take the count deliberately rather than letting this control be the thing that changed.`);
});

// ---------------------------------------------------------------------------
// THE OTHER WRITER ON THE SAME RESOURCE. The lease lives in the admin-plane
// ACR's ARM tags, and `scripts/csa-loom/apply-acr-compliance-tags.sh` also
// writes that tag dictionary — from FOUR deploy lanes (commercial, gcc, gcch,
// il5) — and can `exit 4`. It had no test at all, so the lease-survival check
// inside it was prose with an exit code attached.
//
// It is driven here against a stub `az` whose tag store is a real file: a
// `--operation Merge` MUTATES the same document the read-back reads, so a
// key that survived is distinguishable from one the stub was told to report.
// ---------------------------------------------------------------------------

const COMPLIANCE_SCRIPT = join(REPO_ROOT, 'scripts', 'csa-loom', 'apply-acr-compliance-tags.sh');

const COMPLIANCE_AZ_STUB = [
  '#!/usr/bin/env bash',
  'set -u',
  'if [ "$1" = "acr" ] && [ "$2" = "show" ]; then printf "%s\\n" "$AZ_ACR_ID"; exit 0; fi',
  'if [ "$1" = "tag" ] && [ "$2" = "list" ]; then cat "$AZ_TAG_STORE"; exit 0; fi',
  'if [ "$1" = "tag" ] && [ "$2" = "update" ]; then',
  '  SEEN=0; KVS=()',
  '  for A in "$@"; do',
  // `-o none` trails the pairs, so collection STOPS at the next flag. A stub
  // that swallowed it would invent a tag named `-o` and the read-back would be
  // measuring the stub's bug.
  '    if [ "$SEEN" = "1" ]; then case "$A" in -*) SEEN=0 ;; *) KVS+=("$A") ;; esac; fi',
  '    if [ "$A" = "--tags" ]; then SEEN=1; fi',
  '  done',
  '  for KV in "${KVS[@]}"; do',
  '    K="${KV%%=*}"; V="${KV#*=}"',
  "    jq --arg k \"$K\" --arg v \"$V\" '.[$k] = $v' < \"$AZ_TAG_STORE\" > \"$AZ_TAG_STORE.tmp\" && mv \"$AZ_TAG_STORE.tmp\" \"$AZ_TAG_STORE\"",
  '  done',
  // OUT-OF-BAND ACTIVITY IN THE MERGE WINDOW. This is the whole point of the
  // fixture: another lane taking or releasing its lease between the BEFORE read
  // and the AFTER read is the ordinary healthy case, and a guard that reds on it
  // fails a deploy lane on the mutex working.
  //
  // The tag store is reached by REDIRECT and the patch by `--argjson`, never as
  // a path ARGUMENT. The script under test exports MSYS_NO_PATHCONV=1 (its own
  // #3714 note explains why), which on this Windows host means a `/c/Users/...`
  // argument reaches jq.exe unconverted and jq cannot open it — silently, since
  // the script captures the update's stderr. Measured: the first cut of this
  // stub used `jq -s "$STORE" "$PATCH"` and the patch never landed while
  // everything still exited 0. Redirects are performed by bash and are immune.
  '  if [ -n "${AZ_TAG_OOB_ADD:-}" ]; then',
  '    OOB="$(cat "$AZ_TAG_OOB_ADD")"',
  "    jq --argjson oob \"$OOB\" '. * $oob' < \"$AZ_TAG_STORE\" > \"$AZ_TAG_STORE.tmp\" && mv \"$AZ_TAG_STORE.tmp\" \"$AZ_TAG_STORE\"",
  '  fi',
  '  if [ -n "${AZ_TAG_OOB_DROP:-}" ]; then',
  "    jq --arg k \"$AZ_TAG_OOB_DROP\" 'del(.[$k])' < \"$AZ_TAG_STORE\" > \"$AZ_TAG_STORE.tmp\" && mv \"$AZ_TAG_STORE.tmp\" \"$AZ_TAG_STORE\"",
  '  fi',
  '  exit 0',
  'fi',
  'echo "unstubbed az: $*" >&2; exit 99',
].join('\n');

function runComplianceTags({ before = {}, oobAdd = null, oobDrop = '', tagsJson = '{"loomCompliance":"iso27001"}' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acr-compliance-'));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  try {
    writeFileSync(join(binDir, 'az'), COMPLIANCE_AZ_STUB);
    chmodSync(join(binDir, 'az'), 0o755);
    const store = join(dir, 'tags.json');
    writeFileSync(store, JSON.stringify(before));
    const oobFile = join(dir, 'oob.json');
    if (oobAdd) writeFileSync(oobFile, JSON.stringify(oobAdd));
    const res = spawnSync('bash', [toPosixPath(COMPLIANCE_SCRIPT),
      '--acr', 'acrloomtest',
      '--tags-json', tagsJson], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        AZ_ACR_ID: '/subscriptions/00000000-1111-2222-3333-444444444444/resourceGroups/rg-loom-admin/providers/Microsoft.ContainerRegistry/registries/acrloomtest',
        AZ_TAG_STORE: toPosixPath(store),
        AZ_TAG_OOB_ADD: oobAdd ? toPosixPath(oobFile) : '',
        AZ_TAG_OOB_DROP: oobDrop,
      },
    });
    return { rc: res.status, out: `${res.stdout || ''}${res.stderr || ''}`, tags: JSON.parse(readFileSync(store, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FW_LEASE = { loomAcrFwOwner: 'gha:owner/repo:777:1', loomAcrFwExpiresEpoch: '9999999999' };
// COUNTERFACTUAL SINCE #4448, AND SAID SO HERE RATHER THAN LEFT TO BE
// DISCOVERED. The estate image-write mutex no longer lives on the registry —
// it moved to the registry's subscription, because every apply PUTs the
// registry. Measured on the live Commercial estate 2026-09-17: that registry
// carries four tags, all `loomAcrFw*`, zero `loomEstateImg*`.
//
// The `loomEstateImg` fixtures below therefore PLANT a before-state that no
// lane produces any more. They still prove the guard arm in
// apply-acr-compliance-tags.sh WORKS (it goes red when the key is dropped), and
// they are the positive control that keeps the arm honest if the carrier is
// ever moved back. They do NOT establish that a real run can reach that state,
// and the arm is disclosed at its own site as residual rather than counted as
// coverage. `FW_LEASE` is the live one: that mutex is still on the registry.
const IMG_LEASE = { loomEstateImgOwner: 'gha:owner/repo:888:1', loomEstateImgExpiresEpoch: '9999999999' };

test('COMPLIANCE TAGS: a Merge that preserves BOTH leases passes, and the compliance keys really land', { skip: shellSkip }, () => {
  const r = runComplianceTags({ before: { ...FW_LEASE, ...IMG_LEASE } });
  assert.equal(r.rc, 0, `expected 0, got ${r.rc}. Output:\n${r.out}`);
  assert.equal(r.tags.loomCompliance, 'iso27001', 'the merge did not actually write the compliance tag');
  assert.equal(r.tags['loom-estate-id'], 'loom:00000000:rg-loom-admin', 'the ownership tag is derived from the resolved ARM id');
  assert.equal(r.tags.loomEstateImgOwner, IMG_LEASE.loomEstateImgOwner, 'the estate image-write lease must survive a compliance merge');
  assert.equal(r.tags.loomAcrFwOwner, FW_LEASE.loomAcrFwOwner, 'the firewall lease must survive a compliance merge');
});

test('COMPLIANCE TAGS: a lease key that DISAPPEARS across the merge is exit 4, for BOTH prefixes', { skip: shellSkip }, () => {
  // THE POSITIVE CONTROL. The check below narrows this guard from set-inequality
  // to removals-only, and a narrowing has to be shown still to catch its target
  // or it is just a deletion.
  for (const key of ['loomEstateImgOwner', 'loomAcrFwOwner']) {
    const r = runComplianceTags({ before: { ...FW_LEASE, ...IMG_LEASE }, oobDrop: key });
    assert.equal(r.rc, 4, `dropping ${key} across the merge must be exit 4, got ${r.rc}. Output:\n${r.out}`);
    assert.match(r.out, new RegExp(`REMOVED lease key\\(s\\).*${key}`),
      `the failure must NAME the key that vanished — "a lease key set changed" sends the reader to diff two lists by eye`);
  }
});

test('COMPLIANCE TAGS: a lease key that APPEARS across the merge is NOT a clobber', { skip: shellSkip }, () => {
  // The stated invariant is "held before and ABSENT after". The first cut
  // compared the two key SETS for equality, which also reds on appearance — and
  // a lease key appearing between these two reads is another lane legitimately
  // TAKING the lease while this step runs. That is the mutex working, and
  // failing a deploy lane for it is a false red on the healthy case.
  //
  // The window is real rather than theoretical, but for `loomAcrFw*` — the
  // firewall lease, which IS still on this registry and is taken by
  // `build-fiab-images-acr-tasks` at a time not coordinated with when the
  // deploy lane's compliance step runs. An earlier revision of this comment
  // made that claim about `loomEstateImg*`; since #4448 that mutex is not on
  // this resource, so for THAT prefix the appearance window is closed and this
  // half of the fixture is the residual arm's control, not a live scenario.
  const r = runComplianceTags({ before: FW_LEASE, oobAdd: IMG_LEASE });
  assert.equal(r.rc, 0, `a lease being TAKEN during the merge window must not fail the step, got ${r.rc}. Output:\n${r.out}`);
  assert.doesNotMatch(r.out, /REMOVED lease key/);
  assert.equal(r.tags.loomEstateImgOwner, IMG_LEASE.loomEstateImgOwner, 'the other lane\'s freshly-taken lease must be intact');

  // And the symmetric case: a holder RELEASING mid-merge writes `owner=none`
  // rather than deleting the key, so the key set is unchanged — but if a future
  // release path ever does delete it, that IS a removal and stays red. Pinned so
  // the two behaviours are not conflated later.
  const released = runComplianceTags({ before: { ...FW_LEASE, ...IMG_LEASE }, oobAdd: { loomEstateImgOwner: 'none', loomEstateImgExpiresEpoch: '0' } });
  assert.equal(released.rc, 0, `a holder releasing mid-merge must not fail the step, got ${released.rc}. Output:\n${released.out}`);
  assert.equal(released.tags.loomEstateImgOwner, 'none');
});

test('COMPLIANCE TAGS: a payload that would CLOBBER a lease VALUE is refused BEFORE the write', { skip: shellSkip }, () => {
  // THE HOLE THE REMOVALS-ONLY CHECK CANNOT SEE. `--operation Merge` cannot
  // delete a key and CAN replace one, so a payload carrying a mutex key
  // overwrites the live holder id, leaves the key SET unchanged, and the
  // post-merge check exits 0 over a mutex that now names the wrong run. Watching
  // removals is right for the clobber that happened; it is not the only one.
  for (const key of ['loomEstateImgOwner', 'loomAcrFwOwner']) {
    const r = runComplianceTags({
      before: { ...FW_LEASE, ...IMG_LEASE },
      tagsJson: JSON.stringify({ loomCompliance: 'iso27001', [key]: 'gha:owner/repo:999:1' }),
    });
    assert.equal(r.rc, 1, `a payload naming ${key} must be refused, got ${r.rc}. Output:\n${r.out}`);
    assert.match(r.out, new RegExp(`MUTEX key\\(s\\).*${key}`),
      'the refusal must NAME the key, so the fix is obvious from the log alone');
    // REFUSED BEFORE THE WRITE, not detected after it. The store is the same
    // file `az tag update` mutates, so this asserts the holder id is untouched
    // rather than merely that the script exited non-zero.
    assert.equal(r.tags[key], { loomEstateImgOwner: IMG_LEASE.loomEstateImgOwner, loomAcrFwOwner: FW_LEASE.loomAcrFwOwner }[key],
      `${key} was OVERWRITTEN before the refusal — the guard has to run before \`az tag update\`, not after it`);
    assert.equal(r.tags.loomCompliance, undefined, 'nothing at all may be written once the payload is refused');
  }

  // NEGATIVE CONTROL for the same guard: a compliance key that merely LOOKS
  // adjacent must still go through. A prefix test that swallowed ordinary keys
  // would block every deploy lane's compliance step.
  const ok = runComplianceTags({
    before: { ...FW_LEASE, ...IMG_LEASE },
    tagsJson: '{"loomCompliance":"iso27001","loomEstateTier":"prod","loomAcrRetentionDays":"30"}',
  });
  assert.equal(ok.rc, 0, `ordinary compliance keys must not trip the mutex-key refusal, got ${ok.rc}. Output:\n${ok.out}`);
  assert.equal(ok.tags.loomEstateTier, 'prod');
});

test('COMPLIANCE TAGS: the script the FOUR deploy lanes call is the one under test here', () => {
  // A test pointed at a path nothing invokes proves nothing. The lanes are read
  // off the tree rather than listed, for the same reason the image-writer
  // population is.
  const callers = readdirSync(WORKFLOW_DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .filter((f) => readNorm(join(WORKFLOW_DIR, f)).includes('apply-acr-compliance-tags.sh'))
    .sort();
  assert.deepEqual(callers, [
    'deploy-fiab-commercial.yml', 'deploy-fiab-gcc.yml', 'deploy-fiab-gcch.yml', 'deploy-fiab-il5.yml',
  ], 'the set of lanes invoking apply-acr-compliance-tags.sh changed. An edit to that script now reaches a different set of deploy lanes than this suite says it does.');
  assert.ok(existsSync(COMPLIANCE_SCRIPT), 'apply-acr-compliance-tags.sh moved; the tests above are exercising nothing');
});

test('POPULATION: the roll lane waits AT LEAST as long as the deploy lane can hold the lease', () => {
  // The two numbers used to contradict each other: the deploy chose a 2700s TTL
  // because an apply CAN exceed the ~15m it historically takes, while the roll
  // waited 1500s. In that 20-minute gap decideEstateImageLeaseAcquire returns
  // `refuse` — not `unknown`, so the roll's `degrade` policy does not apply —
  // the step exits non-zero, and a `workflow_run`-triggered roll is DROPPED at a
  // specific SHA. That is the same lost delivery the design rejected a
  // `concurrency:` group to avoid, just louder.
  const envNum = (path, key) => {
    const yaml = readNorm(path);
    const at = yaml.indexOf(`      - name: ${LEASE_ACQUIRE_STEP}`);
    assert.notEqual(at, -1, `${path} has no acquire step`);
    const seg = yaml.slice(at, yaml.indexOf('\n        run:', at));
    // `env:` mapping only. Both of these numbers are quoted in the surrounding
    // commentary that explains them, and a guard a comment can answer for is
    // not measuring the workflow.
    const code = seg.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const m = new RegExp(`^ {10}${key}: '(\\d+)'$`, 'm').exec(code);
    assert.ok(m, `${path} does not set ${key} on the acquire step`);
    return Number(m[1]);
  };

  const deployTtl = envNum(DEPLOY_WORKFLOW, 'LEASE_TTL_SECONDS');
  const rollWait = envNum(ROLL_WORKFLOW, 'LEASE_WAIT_SECONDS');
  assert.ok(rollWait >= deployTtl,
    `the roll lane waits ${rollWait}s for a lease the deploy lane may hold for ${deployTtl}s, so there is a ${deployTtl - rollWait}s window in which the roll REFUSES and the roll is dropped at that SHA. The wait must be at least the other lane's TTL: past expiresEpoch the wait ends in a stale takeover instead of a refusal.`);

  // Symmetrically, and for the same reason: the deploy queues behind a roll
  // rather than refusing.
  const rollTtl = envNum(ROLL_WORKFLOW, 'LEASE_TTL_SECONDS');
  const deployWait = envNum(DEPLOY_WORKFLOW, 'LEASE_WAIT_SECONDS');
  assert.ok(deployWait >= rollTtl,
    `the deploy lane waits ${deployWait}s for a lease the roll lane may hold for ${rollTtl}s — a nightly apply that refuses is a night of drift.`);
});

test('WIRING: the acquire step can actually RUN on both writers — its `if:` is pinned, not merely present', () => {
  // PRESENCE IS NOT REACHABILITY. The assertion above only says the step NAME is
  // in each file. Narrowing `if:` to `false` on either lane switches the mutex
  // off for one of the two LEASED image writers and the whole suite stayed
  // green through it — the file's own stated property ("a decision nobody calls
  // arbitrates nothing") going unasserted. So the gate STRING is pinned on the
  // deploy lane and its ABSENCE is pinned on the roll lane.
  //
  // "The two leased writers" is not "the two writers": see the POPULATION test
  // below for the writers this lease does NOT cover.
  const ifOf = (yaml) => {
    const at = yaml.indexOf(`      - name: ${LEASE_ACQUIRE_STEP}`);
    assert.notEqual(at, -1, 'the acquire step is not in this workflow at all');
    const seg = yaml.slice(at, yaml.indexOf('\n        run:', at));
    return /\n {8}if: (.+)/.exec(seg)?.[1]?.trim() ?? null;
  };

  // The deploy lane's ONLY legitimate reason to skip is that no registry was
  // resolved, in which case there is nothing to write the lease onto and the
  // apply cannot run either. Any other condition — including a narrowing to
  // `false` — takes one of the two leased writers out of the mutex.
  assert.equal(ifOf(readNorm(DEPLOY_WORKFLOW)), "steps.acr_apply_lease.outputs.acr != ''",
    'the deploy lane acquire gate changed: it is one of the two LEASED image writers, and a narrower gate means it can write an image without the mutex');

  // The roll lane has no gate at all, and must not acquire one: every path
  // through that job writes the image field.
  assert.equal(ifOf(readNorm(ROLL_WORKFLOW)), null,
    'the roll lane acquire step grew an `if:` — every path through that job writes a Container App image, so any gate is a path that writes unleased');
});

/**
 * The unknown-policy a lane DECLARES in its own `env:` mapping.
 *
 * LIFTED FROM THE WORKFLOW, NEVER TRANSCRIBED (assertion-design.md "done" #3),
 * because transcribing it is exactly what went wrong once already: round 2 of
 * this PR shipped six probes titled "roll lane REFUSES a malformed registry
 * id", driven through a `leaseEnv()` that hard-codes `refuse`, while the roll
 * lane declares `degrade` — and on `degrade` that same input exits 0 and the
 * roll writes its image unleased. The probes were named for a lane and pinned a
 * policy that lane does not have: the fixture never reached the behaviour it
 * claimed to cover. The probes below read this value instead, so a lane that
 * changes its tie-break changes what they assert.
 *
 * The regex reads the `env:` MAPPING, not the step's prose. It used to scan
 * the whole segment, and a comment in that segment quoting
 * `LEASE_UNKNOWN_POLICY: degrade` matched first and won — a guard whose
 * subject a comment can impersonate is a guard reading the wrong thing.
 */
const unknownPolicyOf = (wf) => {
  const yaml = readNorm(wf);
  const at = yaml.indexOf(`      - name: ${LEASE_ACQUIRE_STEP}`);
  const seg = yaml.slice(at, yaml.indexOf('\n        run:', at));
  const code = seg.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  return /^ {10}LEASE_UNKNOWN_POLICY: (\S+)$/m.exec(code)?.[1] ?? '';
};

test('WIRING: each lane declares its OWN unknown-policy, and they are the opposite tie-breaks', () => {
  // The asymmetry is deliberate and is each lane's existing policy: a nightly
  // reconcile that skips a night costs a night; a roll blocked by an ARM tag
  // read is a security fix that does not ship.
  assert.equal(unknownPolicyOf(DEPLOY_WORKFLOW), 'refuse');
  assert.equal(unknownPolicyOf(ROLL_WORKFLOW), 'degrade');
});

test('WIRING: the deploy takes the lease BEFORE the re-pin, and the roll BEFORE the image write', () => {
  const dSteps = stepsWithIds(readNorm(DEPLOY_WORKFLOW)).map((s) => s.name);
  const acquireAt = dSteps.findIndex((n) => n.startsWith(LEASE_ACQUIRE_STEP));
  const repinAt = dSteps.findIndex((n) => n.startsWith('Re-pin appImageTags to the RUNNING images'));
  const releaseAt = dSteps.findIndex((n) => n.startsWith(LEASE_RELEASE_STEP));
  const provisionAt = stepsWithIds(readNorm(DEPLOY_WORKFLOW)).findIndex((s) => s.id === 'provision');
  assert.ok(acquireAt !== -1 && repinAt !== -1 && releaseAt !== -1 && provisionAt !== -1);
  // The window this closes is between the re-pin's MEASUREMENT and the apply
  // that spends it, so the lease must be held before the measurement is taken.
  assert.ok(acquireAt < repinAt, 'the lease is taken after the re-pin measured — the stale-measurement window is still open');
  assert.ok(releaseAt > provisionAt, 'the lease is released before the apply that writes the images');

  const rSteps = stepsWithIds(readNorm(ROLL_WORKFLOW)).map((s) => s.name);
  const rAcquire = rSteps.findIndex((n) => n.startsWith(LEASE_ACQUIRE_STEP));
  const rWrite = rSteps.findIndex((n) => n.startsWith('Roll Container App to new image'));
  const rRelease = rSteps.findIndex((n) => n.startsWith(LEASE_RELEASE_STEP));
  const rHealth = rSteps.findIndex((n) => n.startsWith('Wait for revision health'));
  assert.ok(rAcquire !== -1 && rWrite !== -1 && rRelease !== -1 && rHealth !== -1);
  assert.equal(rAcquire + 1, rWrite, 'a step was inserted between the lease and the image write it guards');
  // Held until the revision is actually RUNNING the image: until then a
  // concurrent apply's re-pin could still read the old image and write it back.
  assert.ok(rRelease > rHealth, 'the roll releases the lease before the revision is running the new image');
});

test('WIRING: the release runs on always(), and on a CLAIM that was never confirmed', () => {
  for (const wf of [DEPLOY_WORKFLOW, ROLL_WORKFLOW]) {
    const yaml = readNorm(wf);
    const at = yaml.indexOf(`      - name: ${LEASE_RELEASE_STEP}`);
    const seg = yaml.slice(at, yaml.indexOf('\n        run:', at));
    // `held` alone is not enough: a claim write that LANDS and a read-back that
    // then FAILS reports held=false while this run's owner id sits in the
    // registry. Gated on `held` only, the release step can never clear it and
    // the other writer queues behind a run that has already exited for a full
    // TTL — the outage this lease exists to prevent, on a different key.
    assert.match(
      seg,
      /if: always\(\) && \(steps\.img_lease\.outputs\.held == 'true' \|\| steps\.img_lease\.outputs\.claimed == 'true'\)/,
      `${wf}: the lease release cannot clear a claim that landed without being confirmed`,
    );
    // The two states are not interchangeable: only `held` may assert that
    // exclusivity was lost, so the state is passed in rather than guessed.
    assert.match(
      seg,
      /LEASE_STATE: \$\{\{ steps\.img_lease\.outputs\.held == 'true' && 'held' \|\| 'claimed' \}\}/,
      `${wf}: the release step does not tell the policy file which state this run is in`,
    );
    assert.match(runBodyOf(yaml, LEASE_RELEASE_STEP), /--state "\$LEASE_STATE"/,
      `${wf}: the release hard-codes its own state instead of reporting it`);
  }
});

test('WIRING: neither lease step discards a result (no || true, no 2>/dev/null)', () => {
  for (const wf of [DEPLOY_WORKFLOW, ROLL_WORKFLOW]) {
    const yaml = readNorm(wf);
    for (const step of [LEASE_ACQUIRE_STEP, LEASE_RELEASE_STEP]) {
      const body = runBodyOf(yaml, step);
      assert.doesNotMatch(body, /\|\| true/, `${wf} / ${step}: a discarded result`);
      assert.doesNotMatch(body, /2>\/dev\/null/, `${wf} / ${step}: stderr discarded (deploy-integrity R7)`);
      assert.doesNotMatch(body, /2>&1/, `${wf} / ${step}: stderr spliced into a value`);
    }
  }
});

test('WIRING: $GITHUB_OUTPUT keys are appended exactly ONCE per lease step', () => {
  // Appending the same key twice leaves the result depending on undocumented
  // runner precedence — the trap acr-firewall-lease.sh records against its own
  // lease_state, and one this step's early `held=false` would have walked into.
  //
  // NOT KEYED TO THE REDIRECT SPELLING. The first cut required
  // `echo "k=…" >> "$GITHUB_OUTPUT"` on ONE physical line, so grouping the three
  // appends under a single `{ … } >> "$GITHUB_OUTPUT"` — which is what SC2129
  // asks for, and what `guardrails` blocked this PR over — read as ZERO
  // appends. It caught that as 0 !== 1 rather than passing, which is the right
  // direction to fail in; but a needle that reds on the correct shell is still
  // a needle keyed to a spelling. So the property is measured as it is actually
  // stated: how many times is the KEY emitted, and does the step write
  // $GITHUB_OUTPUT at all.
  for (const wf of [DEPLOY_WORKFLOW, ROLL_WORKFLOW]) {
    const body = runBodyOf(readNorm(wf), LEASE_ACQUIRE_STEP);
    assert.ok(/>>\s*"\$GITHUB_OUTPUT"/.test(body),
      `${wf}: the lease step never appends to $GITHUB_OUTPUT at all. Every consumer of steps.img_lease.outputs.* — including the release step's if: — would read empty.`);
    for (const key of ['held', 'claimed', 'carrier_id']) {
      const n = body.split('\n').filter((l) => new RegExp(`echo\\s+"${key}=`).test(l)).length;
      assert.equal(n, 1, `${wf}: the lease step emits the ${key} output ${n} time(s), not once. Two writes of one key leave the result to undocumented runner precedence.`);
    }
  }
});

// #4448 — THE PRECONDITION THIS REPLACES WATCHED NOTHING, AND IT IS WORTH
// SAYING WHY AT THE SITE RATHER THAN DELETING IT QUIETLY.
//
// It asserted that registry.bicep declares no `tags:` on the ACR, on the #3681
// premise that a resource whose template body declares no tags KEEPS the tags
// it has across an apply. The assertion passed. The mutex evaporated anyway,
// on every single apply, because the premise is false: an ARM PUT writes the
// tag dictionary the body hands it, and a body that hands it none writes none.
//
// MEASURED 2026-09-17 against the live Commercial estate, and the second row is
// the positive control that makes the first row mean something:
//
//   acrloomk6mvh5sm6z7do       declared WITHOUT `tags:`  -> four loomAcrFw*
//     values, every one of them written back AFTER the apply by the next lane
//     to take the firewall lease, and ZERO compliance tags.
//   pe-acrloomk6mvh5sm6z7do    declared WITH `tags: complianceTags`, same
//     module, same apply                                 -> all five.
//
// Six consecutive scheduled deploys (2026-09-12 .. 2026-09-17) died on the
// release step reporting that erasure, and every report was TRUE. So the old
// guard is not tightened here — it is replaced by one aimed at the thing that
// actually decides whether the mutex survives: WHICH RESOURCE CARRIES IT.
test('the image-write lease is carried by a resource the apply does NOT PUT (#4448)', () => {
  for (const [label, file] of [['deploy-fiab-commercial', DEPLOY_WORKFLOW], ['loom-roll-and-validate', ROLL_WORKFLOW]]) {
    const body = runBodyOf(readNorm(file), LEASE_ACQUIRE_STEP);

    // WHAT BREAKS THIS: restoring `CARRIER_ID="$ACR_ID"`, or pointing either
    // `az tag` verb back at `$ACR_ID`. Both are the exact regression that cost
    // six nights, and both leave every other assertion in this file green.
    assert.match(body, /CARRIER_ID="\/subscriptions\/\$\{CARRIER_SUB\}"/,
      `${label}: the lease carrier is no longer derived as a subscription id. The registry cannot carry this `
      + 'mutex: every apply PUTs it and an ARM PUT writes the tag dictionary the template body hands it (#4448).');

    for (const verb of ['az tag list', 'az tag update']) {
      // INVOCATIONS ONLY. The step also NAMES these commands inside remediation
      // strings; matching those would score a message as a call site and the
      // assertion would pass on a step that never runs either verb.
      const calls = body.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(verb + ' '));
      assert.ok(calls.length > 0, `${label}: the lease step makes no \`${verb}\` call at all`);
      for (const call of calls) {
        assert.ok(!/--resource-id "\$ACR_ID"/.test(call),
          `${label}: \`${verb}\` still addresses the REGISTRY (${call}). The registry's tags are erased by `
          + 'every apply, so a lease stored there cannot span the apply it exists to arbitrate.');
        assert.match(call, /--resource-id "\$CARRIER_ID"/,
          `${label}: \`${verb}\` does not address the lease carrier (${call}).`);
      }
    }

    // The carrier FOLLOWS the registry rather than being handed in, so no lane
    // can arbitrate against a different estate by passing a stale parameter.
    assert.match(body, /CARRIER_SUB="\$\(printf '%s' "\$ACR_ID" \| cut -d\/ -f3\)"/,
      `${label}: the carrier is no longer derived from the registry's own resource id.`);

    // SHAPE-MATCHED, not cut-and-hoped. `cut -d/ -f3` prints the WHOLE line when
    // the delimiter is absent (`printf 'garbage' | cut -d/ -f3` -> `garbage`), so
    // the derive must be guarded by a prefix match or a malformed id silently
    // becomes `/subscriptions/garbage`. The executed probe below is what proves
    // the refusal; this pins the mechanism that makes it possible.
    assert.match(body, /case "\$ACR_ID" in\s*\n\s*\/subscriptions\/\*\/resourceGroups\/\*\/providers\/Microsoft\.ContainerRegistry\/registries\/\*\)/,
      `${label}: the carrier derive is no longer guarded by a registry-shape match, so a malformed id would `
      + 'yield a plausible-looking subscription id nobody checked.');

    // An id that is not `/subscriptions/<sub>/...` must REFUSE, not tag
    // whatever `/subscriptions/` alone resolves to.
    assert.match(body, /\[ -z "\$CARRIER_ID" \]/,
      `${label}: an unresolvable carrier no longer refuses. Without this the step would write the lease to an `
      + 'id it never established, and report a mutex it does not have.');
  }
});

// EXECUTED, because the previous revision of this guarantee was a SENTENCE.
// It claimed a malformed id "yields an EMPTY carrier and is refused"; measured,
// `printf 'garbage' | cut -d/ -f3` prints `garbage`, so the carrier was
// `/subscriptions/garbage` and the step took a lease against a subscription
// nobody had checked. A comment is not a guard. This drives the real step body
// with a malformed `az acr show` answer and reads what it actually did.
//
// AND EXECUTED AT BOTH POLICIES, because round 2 of this PR got the SECOND half
// of that lesson wrong. Its six probes were titled "<lane> lane REFUSES a
// malformed registry id" and driven through `leaseEnv()`, which hard-codes
// `LEASE_UNKNOWN_POLICY: refuse`. The roll lane declares `degrade`
// (`loom-roll-and-validate.yml`, and `unknownPolicyOf` above lifts it). So the
// probes named for the roll lane exercised a policy the roll lane does not run,
// and the roll lane's REAL behaviour on this input — exit 0, proceed, write the
// image unleased — had no assertion at all. That is the canonical
// `assertion-design.md` shape: the fixture never reaches the rule it claims to
// pin, and it reads as coverage.
//
// The two policies have DIFFERENT correct outcomes and BOTH are asserted:
//
//   refuse   -> exit != 0. The lane stops; no Container App image is written.
//   degrade  -> exit 0 + `::warning::… PROCEEDING UNLEASED`. The lane CONTINUES
//               and writes its image with no mutex. On the roll lane the very
//               next step is `Roll Container App to new image` — the WIRING
//               test above pins them adjacent — so exit 0 here IS the image
//               write happening unleased.
//
// THE `degrade` OUTCOME IS A DELIBERATE CHOICE, NOT AN OVERSIGHT, and it is
// asserted here so the next reader sees it was chosen. A malformed carrier id
// on the roll lane lets the roll proceed unleased, and that is KEPT rather than
// tightened, for three reasons in order of weight:
//
//   1. It is not a new behaviour for "the carrier could not be located". A
//      FAILED `az acr show` (`IDRC -ne 0`) already sets READ_ERR, already
//      decides `unknown`, and already proceeds under `degrade`. Refusing only
//      the MALFORMED spelling would make the lane's tie-break depend on WHICH
//      way the carrier lookup broke, which is an asymmetry with no payoff.
//   2. The tie-break is the roll lane's declared policy, argued at length in
//      its own step header: a roll blocked by an ARM tag read is a security fix
//      that does not ship. This is the emergency image path and the nightly
//      apply is the lane that is red.
//   3. The unleased write is neither silent nor unbacked. `PROCEEDING
//      UNLEASED` names it in the run log, `held` and `claimed` are both false,
//      `carrier_id` is empty, and the post-apply estate gate (#4318) plus its
//      auto-heal (#3799) detect and re-roll an overwritten image.
//
// Tightening it to a refusal would newly BLOCK the roll lane on a code path
// that none of the six red nights involved — trading a measured failure for an
// unmeasured one, in a P0 deploy fix. If that trade is ever reconsidered, it is
// a behaviour change and belongs in its own PR with its own receipt.
const MALFORMED_ACR_IDS = [
  // Each shape breaks a DIFFERENT link in the derive: `cut` returns the whole
  // line when the delimiter is absent; the second has the delimiter but the
  // wrong provider; the third matches the glob and leaves field 3 EMPTY, so the
  // `-n` test is the only thing left to catch it.
  ['no delimiter at all', 'garbage'],
  ['a plausible id for the wrong provider', '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/sa'],
  ['the right shape with an EMPTY subscription segment', '//resourceGroups/rg/providers/Microsoft.ContainerRegistry/registries/acrtest'],
];

for (const [label, wf] of [['deploy', DEPLOY_WORKFLOW], ['roll', ROLL_WORKFLOW]]) {
  const declared = unknownPolicyOf(wf);
  for (const [shape, acrId] of MALFORMED_ACR_IDS) {
    for (const policy of ['refuse', 'degrade']) {
      const live = policy === declared ? ' [THIS LANE DECLARES IT]' : '';
      test(`SHELL: ${label} lane, malformed registry id (${shape}), unknown-policy=${policy}${live}`, { skip: shellSkip }, () => {
        const r = runStep(LEASE_ACQUIRE_STEP, {
          workflow: wf,
          env: { ...leaseEnv({ LEASE_UNKNOWN_POLICY: policy }), AZ_ACR_ID: acrId },
          leaseTags: { properties: { tags: {} } },
        });

        // ── TRUE ON BOTH POLICIES ────────────────────────────────────────────
        // The `case` shape-match refuses to DERIVE, so no carrier is resolved
        // and nothing is written, whatever the lane then decides to do about it.
        //
        // WHAT BREAKS THESE THREE: delete the `case` shape-match and derive
        // unconditionally. The step then resolves `/subscriptions/garbage`,
        // writes its claim tags there, and reports held=true and a non-empty
        // carrier_id. Run against that mutation in a sandbox copy: RED.
        assert.deepEqual(r.tags, {},
          `${label}/${policy}: the run WROTE lease tags against a carrier it could not resolve. A claim left on an `
          + 'unchecked subscription strands the mutex there for a full TTL and arbitrates nothing.');
        assert.match(r.outFile, /(^|\n)held=false(\n|$)/,
          `${label}/${policy}: reported held=true on a carrier it never established.`);
        assert.match(r.outFile, /(^|\n)claimed=false(\n|$)/,
          `${label}/${policy}: reported claimed=true though no \`az tag update\` was ever issued — the release step's `
          + '`if:` reads this, so a false claimed sends it to clear a lease that does not exist.');
        assert.match(r.outFile, /(^|\n)carrier_id=(\n|$)/,
          `${label}/${policy}: emitted a NON-EMPTY carrier_id for an id the shape-match rejected. The release step `
          + 'addresses `az tag` at exactly this value.');

        // ANCHORED ON TEXT THE FIXTURE CANNOT SUPPLY (round-2 finding F3). The
        // previous anchor was the literal `Microsoft.ContainerRegistry/registries`,
        // which shape #3's own id ENDS WITH — the step echoes `returned
        // '${ACR_ID}'` into the message, so that probe matched its own input and
        // could not fail. Measured by the reviewer: deleting the whole shape
        // sentence from READ_ERR turned shapes #1 and #2 red and left #3 GREEN.
        //
        // `<sub>` and `<rg>` are placeholders. No ARM id contains them, so this
        // can only be satisfied by the refusal's own prose. It also sits INSIDE
        // the sentence that mutation deletes, which is what gives it kill power.
        //
        // POSITION MEASURED, not assumed: reconcile-policy.mjs truncates the
        // read error at `String(readError).slice(0, 400)`, and this anchor ends
        // at index 235/309/304 for the three fixtures — 91 to 165 characters of
        // headroom. `shape is REFUSED here`, one clause later, ends at 377 on
        // the longest fixture: 23 characters from being truncated away, which
        // would read as the guard breaking rather than as the message growing.
        // If READ_ERR ever does outgrow the slice, move the shape sentence
        // EARLIER in the message; do not weaken this anchor.
        assert.match(r.out, /\/subscriptions\/<sub>\/resourceGroups\/<rg>\//,
          `${label}/${policy}: the refusal does not state the shape it required, so an operator reading it cannot `
          + 'tell a malformed id from an ARM outage (deploy-integrity R6).');

        if (policy === 'refuse') {
          assert.notEqual(r.status, 0,
            `${label}/refuse: the step accepted '${acrId}' as a lease carrier and exited 0. Under \`refuse\` this `
            + 'lane must not continue to write a Container App image on an unestablished mutex.');
          // PAIRED (assertion-design.md "done" #4): the `doesNotMatch` below is
          // satisfied by deleting the whole log line, so the positive above it
          // pins that the refusal still says what it is.
          assert.match(r.out, /REFUSING:/,
            `${label}/refuse: exited non-zero without the REFUSING line, so the log does not say the lane stopped `
            + 'on the mutex rather than on something else.');
          assert.doesNotMatch(r.out, /PROCEEDING UNLEASED/,
            `${label}/refuse: emitted the degrade warning under \`refuse\` — the two policies are the opposite `
            + 'tie-break and must not both fire.');
        } else {
          // THE ROLL LANE'S PRODUCTION PATH. This is the arm round 2 was missing
          // entirely, and the outcome it asserts is chosen (see the block
          // comment above), not inherited.
          //
          // WHAT BREAKS THIS: making the malformed-carrier case refuse under
          // `degrade` too — i.e. exiting non-zero from the DRC=4 branch, or
          // routing READ_ERR to `refuse` regardless of policy. Either turns this
          // red, which is the point: that change would be a behaviour change to
          // the emergency roll path and must not land silently.
          assert.equal(r.status, 0,
            `${label}/degrade: the step exited ${r.status} under \`degrade\`. This lane's declared tie-break is that `
            + 'an unreadable/unresolvable mutex must not block an emergency roll; a non-zero exit here DROPS the roll '
            + 'at that SHA. If this refusal is intended, it is a behaviour change to the emergency image path and '
            + 'needs its own PR, not a quiet edit.');
          assert.match(r.out, /PROCEEDING UNLEASED/,
            `${label}/degrade: proceeded WITHOUT saying so. An unleased image write that is not announced in the run `
            + 'log is the whole failure mode this lease exists to make visible.');
          assert.doesNotMatch(r.out, /REFUSING:/,
            `${label}/degrade: emitted the refuse line while exiting 0, so the log and the exit code disagree about `
            + 'what this run did (deploy-integrity R7).');
        }
      });
    }
  }
}

test('registry.bicep still declares no `tags:` on the ACR — but that is NOT what protects the lease', () => {
  // KEPT, DEMOTED, AND LABELLED (assertion-design.md "done" #5). Re-adding
  // `tags:` to the ACR would resume clobbering the `loomAcrFw*` firewall mutex
  // mid-apply, which is the #3676/#3681 outage and is still a real regression
  // worth catching. What it does NOT do — and what its previous wording
  // claimed — is keep the image-write lease alive across an apply. Nothing
  // stored on the ACR survives an apply, `tags:` or no `tags:`; the test above
  // is the one that pins the property this mutex depends on.
  const bicep = readNorm(join(REPO_ROOT, 'platform', 'fiab', 'bicep', 'modules', 'admin-plane', 'registry.bicep'));
  const at = bicep.indexOf("resource acr 'Microsoft.ContainerRegistry/registries@");
  assert.ok(at !== -1, 'the ACR resource was renamed — re-point this guard');
  const decl = bicep.slice(at, bicep.indexOf('\n}\n', at));
  assert.doesNotMatch(decl, /^ {2}tags:/m,
    'registry.bicep declares `tags:` on the ACR again. An ARM PUT writes the tag dictionary the body hands it, so '
    + 'this would stamp complianceTags over the `loomAcrFw*` firewall lease mid-apply and deny an in-flight '
    + '`az acr build` push (#3676 / #3681).');
  // PAIRED POSITIVE (assertion-design.md "done" #4): a `doesNotMatch` alone is
  // satisfied by deleting the resource. This pins that it still exists and is
  // still the resource the guard read.
  assert.match(decl, /^ {2}name: acrName$/m,
    'the ACR declaration no longer names acrName — the absence assertion above may be reading an empty slice.');
});

// ---------------------------------------------------------------------------
// THE SHELL, EXECUTED. Not grepped.
//
// `bash -e {0}` is GitHub's own invocation, and the `az` stub keeps a REAL tag
// store: `az tag update` mutates the same document `az tag list` reads back, so
// a claim that was merely REQUESTED is distinguishable from one that was TAKEN.
// A DOM-string / grep assertion could not tell those apart, and this issue is
// entirely about a control that ran and measured nothing.
// ---------------------------------------------------------------------------

/** The run identity both lease steps derive their holder id from. */
const LEASE_GH = {
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_RUN_ID: '4242',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_SERVER_URL: 'https://github.com',
};

/** The env every lease-acquire run needs; `envKeysOf` asserts nothing is missing. */
const leaseEnv = (over = {}) => ({
  ...LEASE_GH,
  LEASE_ACR: 'acrtest',
  DEPLOY_SUB: '',
  LEASE_TTL_SECONDS: '900',
  LEASE_WAIT_SECONDS: '0',
  LEASE_UNKNOWN_POLICY: 'refuse',
  LEASE_SETTLE_SECONDS: '0',
  LEASE_RETRY_SECONDS: '0',
  ...over,
});

/**
 * The env the release step needs. `state` mirrors what the step's own `if:`
 * narrows LEASE_STATE to: 'held' when the read-back confirmed this run,
 * 'claimed' when only the claim WRITE landed.
 */
const leaseReleaseEnv = (carrierId, state = 'held') => ({
  ...LEASE_GH, LEASE_CARRIER_ID: carrierId, LEASE_STATE: state, DEPLOY_SUB: '',
});

test('SHELL: the deploy lane TAKES the lease on a free registry and records itself in the tags', { skip: shellSkip }, () => {
  const r = runStep(LEASE_ACQUIRE_STEP, {
    env: leaseEnv(),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(r.status, 0, r.out);
  assert.match(r.outFile, /held=true/);
  // A SUBSCRIPTION id, not a registry id (#4448). Breaking value: restore
  // `echo "carrier_id=$ACR_ID"` in the step and this goes red, because the
  // stub's registry id carries `/providers/Microsoft.ContainerRegistry/`.
  assert.match(r.outFile, /carrier_id=\/subscriptions\/[^/\s]+\s/);
  assert.doesNotMatch(r.outFile, /carrier_id=\S*ContainerRegistry/,
    'the lease carrier is the registry again — every apply PUTs it and erases the mutex (#4448)');
  assert.equal(r.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:4242:1');
  assert.ok(Number(r.tags[ESTATE_IMAGE_LEASE_TAGS.expires]) > Math.floor(Date.now() / 1000),
    'the lease was written without a future expiry, so it is stale the instant it is taken');
  assert.match(r.tags[ESTATE_IMAGE_LEASE_TAGS.holder], /actions\/runs\/4242/);
  assert.match(r.out, /HELD by gha:owner\/repo:4242:1/);
});

test('SHELL: a lane BLOCKED by the other writer refuses and writes NOTHING — the mutual exclusion', { skip: shellSkip }, () => {
  // The other writer is live with 10 minutes left and this run's bounded wait is
  // exhausted, which is the state that used to produce a silent overwrite.
  const held = {
    properties: {
      tags: {
        [ESTATE_IMAGE_LEASE_TAGS.owner]: 'gha:owner/repo:32004118361:1',
        [ESTATE_IMAGE_LEASE_TAGS.expires]: String(Math.floor(Date.now() / 1000) + 600),
        [ESTATE_IMAGE_LEASE_TAGS.holder]: 'https://github.com/owner/repo/actions/runs/32004118361',
      },
    },
  };
  for (const [label, workflow, policy] of [
    ['deploy', DEPLOY_WORKFLOW, 'refuse'],
    ['roll', ROLL_WORKFLOW, 'degrade'],
  ]) {
    const r = runStep(LEASE_ACQUIRE_STEP, {
      workflow,
      env: leaseEnv({ LEASE_UNKNOWN_POLICY: policy }),
      leaseTags: held,
    });
    assert.equal(r.status, 1, `${label}: a live foreign holder must REFUSE on both lanes — degrade covers UNKNOWN, not a holder that is provably there.\n${r.out}`);
    assert.match(r.outFile, /held=false/, `${label}: held must be false`);
    assert.equal(r.tagWrites.length, 0, `${label}: the blocked lane wrote to the lease anyway`);
    assert.equal(r.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:32004118361:1',
      `${label}: the holder's own lease was overwritten by the lane that was supposed to be excluded`);
  }
});

test('SHELL: an UNREADABLE mutex refuses on the deploy lane and degrades LOUDLY on the roll lane', { skip: shellSkip }, () => {
  const azErr = "ERROR: (AuthorizationFailed) The client does not have authorization to perform action 'Microsoft.Resources/tags/read'";

  const deploy = runStep(LEASE_ACQUIRE_STEP, {
    env: leaseEnv({ AZ_TAG_LIST_ERR: azErr }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(deploy.status, 1, deploy.out);
  assert.match(deploy.outFile, /held=false/);
  assert.equal(deploy.tagWrites.length, 0);
  assert.match(deploy.out, /REFUSING/);
  assert.match(deploy.out, /AuthorizationFailed/, 'the az error must reach the log verbatim, not be replaced by a guess (R7)');

  const roll = runStep(LEASE_ACQUIRE_STEP, {
    workflow: ROLL_WORKFLOW,
    env: leaseEnv({ LEASE_UNKNOWN_POLICY: 'degrade', AZ_TAG_LIST_ERR: azErr }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(roll.status, 0, roll.out);
  assert.match(roll.outFile, /held=false/,
    'a degraded roll must NOT claim to hold the lease — it would then "release" one it never took');
  assert.match(roll.out, /PROCEEDING UNLEASED/);
  assert.match(roll.out, /NOT mutually exclusive/,
    'the degraded path must say what it gave up, or it reads as a pass');
});

test('SHELL: losing the CLAIM RACE is not a claim — the read-back is what decides', { skip: shellSkip }, () => {
  // ARM tags have no compare-and-swap. Both claimants write; the stub puts the
  // other one's id in after ours, which is exactly what the settle-and-read-back
  // exists to catch. Without it both runs would believe they hold the mutex.
  const r = runStep(LEASE_ACQUIRE_STEP, {
    env: leaseEnv({ AZ_TAG_STEAL: 'gha:owner/repo:777:1' }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.outFile, /held=false/);
  assert.match(r.out, /lost the claim race/);
  assert.equal(r.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:777:1');
});

test('SHELL: a write the identity cannot perform is a REFUSAL, and names the missing permission', { skip: shellSkip }, () => {
  const r = runStep(LEASE_ACQUIRE_STEP, {
    env: leaseEnv({ AZ_TAG_WRITE_ERR: 'ERROR: (AuthorizationFailed) tags/write denied' }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.outFile, /held=false/);
  assert.match(r.out, /Tag Contributor/, 'deploy-integrity R6: the remediation must be concrete');
});

test('SHELL: acquire then release round-trips — the holder clears the lease it took', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    const acq = runStep(LEASE_ACQUIRE_STEP, { ctx, env: leaseEnv(), leaseTags: { properties: { tags: {} } } });
    assert.equal(acq.status, 0, acq.out);
    const carrierId = /carrier_id=(\S+)/.exec(acq.outFile)?.[1] ?? '';
    assert.notEqual(carrierId, '');

    const rel = runStep(LEASE_RELEASE_STEP, { ctx, env: leaseReleaseEnv(carrierId) });
    assert.equal(rel.status, 0, rel.out);
    assert.equal(rel.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'none',
      'the release did not free the mutex, so the other lane stays blocked until the TTL');
    assert.equal(rel.tags[ESTATE_IMAGE_LEASE_TAGS.expires], '0');
    assert.match(rel.out, /RELEASED by/);
  } finally {
    ctx.dispose();
  }
});

test('SHELL: releasing a lease that was ERASED under this run goes RED, and does not pretend', { skip: shellSkip }, () => {
  const r = runStep(LEASE_RELEASE_STEP, {
    env: leaseReleaseEnv('/subscriptions/sub-under-test'),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /WAS ERASED WHILE THIS RUN/);
  assert.match(r.out, /is NOT established/, 'R7: it may not name a culprit it did not establish');
});

// ---------------------------------------------------------------------------
// THE CLAIM THAT LANDS AND THE READ-BACK THAT DOES NOT — end to end through the
// real `run:` bodies. The suite could not see this before: the only claim-race
// arm asserted a STEALER had overwritten our id, and nothing covered the branch
// where nothing overwrote it. One transient ARM tag read then left this run's
// owner id in the registry for a full TTL with the release step gated so it
// could never clear it, which is precisely the "roll fails after a 20-minute
// wait" outage the PR body gives as the reason NOT to reuse the #2603 lease.
// ---------------------------------------------------------------------------

test('SHELL: a claim that LANDS with an unreadable read-back reports claimed=true, and says UNKNOWN not "lost the race"', { skip: shellSkip }, () => {
  // The first `az tag list` (the free registry) succeeds; every read after it
  // fails, so the claim write lands and the confirmation cannot be taken.
  const unreadableAfterClaim = {
    AZ_TAG_LIST_ERR_AFTER: '1',
    AZ_TAG_LIST_ERR: 'ERROR: (GatewayTimeout) the gateway did not receive a timely response',
  };

  // DEPLOY LANE, wait budget exhausted: this is the message finding 2 is about.
  const deploy = runStep(LEASE_ACQUIRE_STEP, {
    env: leaseEnv({ ...unreadableAfterClaim, LEASE_WAIT_SECONDS: '0' }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(deploy.status, 1, deploy.out);
  assert.match(deploy.outFile, /held=false/, 'an unconfirmed claim is NOT a held lease');
  assert.match(deploy.outFile, /claimed=true/,
    'the claim write LANDED — without this output the release step can never clear it and the mutex is stranded for a whole TTL');
  assert.equal(deploy.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:4242:1',
    "this run's id really is in the registry, which is why the release step has to run");
  // R7 (finding 2): there is no holding run. The registry records THIS one.
  assert.doesNotMatch(deploy.out, /lost the claim race/,
    'the read-back could not be PERFORMED, so a lost race is a cause the code did not establish');
  assert.doesNotMatch(deploy.out, /Re-run once the holding run finishes/,
    "there is no holding run to wait for — the last id written was this run's own");
  assert.match(deploy.out, /is UNKNOWN/, 'it must say what it does not know');
  assert.match(deploy.out, /loomEstateImgOwner=none/,
    'deploy-integrity R6 — the remediation must be the exact command');

  // ROLL LANE with a real wait budget: the next attempt reads UNKNOWN and its
  // `degrade` policy proceeds, so the step exits 0 — while this run's id sits
  // in the registry for the full TTL. Exactly the state the review measured.
  const roll = runStep(LEASE_ACQUIRE_STEP, {
    workflow: ROLL_WORKFLOW,
    env: leaseEnv({ ...unreadableAfterClaim, LEASE_UNKNOWN_POLICY: 'degrade', LEASE_WAIT_SECONDS: '600' }),
    leaseTags: { properties: { tags: {} } },
  });
  assert.equal(roll.status, 0, roll.out);
  assert.match(roll.out, /PROCEEDING UNLEASED/);
  assert.match(roll.outFile, /held=false/);
  assert.match(roll.outFile, /claimed=true/,
    'the roll wrote the image AND left its own id in the tags; without claimed the apply queues behind a run that has exited');
  assert.equal(roll.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:4242:1');
});

test('SHELL: the stranded claim is CLEARED by the release step, so the other writer is not blocked for a TTL', { skip: shellSkip }, () => {
  const ctx = newStepCtx();
  try {
    const acq = runStep(LEASE_ACQUIRE_STEP, {
      ctx,
      env: leaseEnv({ AZ_TAG_LIST_ERR_AFTER: '1', AZ_TAG_LIST_ERR: 'ERROR: (GatewayTimeout) no timely response' }),
      leaseTags: { properties: { tags: {} } },
    });
    assert.equal(acq.status, 1, acq.out);
    assert.match(acq.outFile, /claimed=true/);
    const carrierId = /carrier_id=(\S+)/.exec(acq.outFile)?.[1] ?? '';
    assert.notEqual(carrierId, '');

    // This is the step the workflow's `if:` now reaches on claimed=true. The
    // tag store is the SAME document the acquire left behind (shared ctx), so
    // "was the mutex actually freed" is answerable rather than assumed.
    const rel = runStep(LEASE_RELEASE_STEP, { ctx, env: leaseReleaseEnv(carrierId, 'claimed') });
    assert.equal(rel.status, 0, rel.out);
    assert.equal(rel.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'none',
      'the claim is still in the lease carrier: every write on the other lane now queues behind a run that has already exited');
    assert.equal(rel.tags[ESTATE_IMAGE_LEASE_TAGS.expires], '0');
    assert.match(rel.out, /never CONFIRMED/,
      'R7: it cleared the tags, but it may not report that it held the mutex');
  } finally {
    ctx.dispose();
  }
});

test('SHELL: a CLAIMED run that lost the race does NOT clear the winner tags', { skip: shellSkip }, () => {
  // Exit 5 exists for exactly this: `noop` collapsed into 0 would send the shell
  // on to write `owner=none` over a LIVE holder — the erasure this mutex exists
  // to make impossible, performed by the release path itself.
  const r = runStep(LEASE_RELEASE_STEP, {
    env: leaseReleaseEnv('/subscriptions/sub-under-test', 'claimed'),
    leaseTags: {
      properties: {
        tags: {
          [ESTATE_IMAGE_LEASE_TAGS.owner]: 'gha:owner/repo:777:1',
          [ESTATE_IMAGE_LEASE_TAGS.expires]: String(Math.floor(Date.now() / 1000) + 600),
        },
      },
    },
  });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.tagWrites.length, 0, 'the release wrote to a lease that belongs to another run');
  assert.equal(r.tags[ESTATE_IMAGE_LEASE_TAGS.owner], 'gha:owner/repo:777:1');
  assert.match(r.out, /LOSING the claim race/);
  assert.doesNotMatch(r.out, /Two lanes believed they held the same mutex/,
    'R7: this run never confirmed, so it cannot assert that two lanes held the mutex');
});

// ---------------------------------------------------------------------------
// LOOM_ALLOW_IMAGE_TAG_REVERT reaches pin-refresh (Gov run 41977484915)
// ---------------------------------------------------------------------------
// The revert gate accepted the acknowledgement and the very next step refused the same digest-pinned app,
// so the override was reachable and useless. Each control below names the value that breaks it.

const DIGEST_UNITY = [{ name: 'loom-unity', image: 'acr1.azurecr.io/loom-unity@sha256:' + 'b'.repeat(64) }];

test('ACK: a digest-pinned app proceeds when acknowledged, and the verdict NAMES what was acknowledged', () => {
  // Breaks if: acknowledgeDigestPinned is ignored (decision stays 'refuse') or acknowledged comes back empty.
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { unity: 'v0.1' },
    resolution: resolveRunningImageTags(DIGEST_UNITY),
    acknowledgeDigestPinned: true,
  });
  assert.equal(v.decision, 'proceed', v.reason);
  assert.deepEqual(v.acknowledged.map((u) => u.key), ['unity']);
  assert.match(v.reason, /ACKNOWLEDGED via LOOM_ALLOW_IMAGE_TAG_REVERT=true: unity run by digest/);
});

test('ACK CONTROL: the SAME state without the acknowledgement still REFUSES (the default is unchanged)', () => {
  // Breaks if: the acknowledgement defaults on. Only the flag differs from the test above.
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { unity: 'v0.1' },
    resolution: resolveRunningImageTags(DIGEST_UNITY),
  });
  assert.equal(v.decision, 'refuse');
  assert.match(v.reason, /UNKNOWN is not "unchanged"/);
  assert.deepEqual(v.acknowledged, []);
});

test('ACK DOES NOT WIDEN: an acknowledged run still refuses an unknown that is NOT a digest', () => {
  // Breaks if: the acknowledgement covers every unknown. A console running two different tags is ambiguous,
  // not digest-pinned, and an operator who acknowledged a digest revert said nothing about that.
  const resolution = resolveRunningImageTags([
    { name: 'loom-console', image: 'acr1.azurecr.io/loom-console:aaaa1111' },
    { name: 'loom-console-b', image: 'acr1.azurecr.io/loom-console:bbbb2222' },
  ]);
  assert.ok(resolution.unknown.length >= 1 && resolution.unknown.every((u) => u.digest !== true), JSON.stringify(resolution.unknown));
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { [CONSOLE_IMAGE_KEY]: STALE },
    resolution,
    acknowledgeDigestPinned: true,
  });
  assert.equal(v.decision, 'refuse', v.reason);
});

test('ACK, mixed: one digest app acknowledged plus one ambiguous app REFUSES, and names only the ambiguous one', () => {
  // Breaks if: a single acknowledged key clears the whole unknown list.
  const resolution = resolveRunningImageTags([
    ...DIGEST_UNITY,
    { name: 'loom-console', image: 'acr1.azurecr.io/loom-console:aaaa1111' },
    { name: 'loom-console-b', image: 'acr1.azurecr.io/loom-console:bbbb2222' },
  ]);
  const v = decidePinRefresh({
    deployAppsEnabled: 'true',
    previous: { unity: 'v0.1', [CONSOLE_IMAGE_KEY]: STALE },
    resolution,
    acknowledgeDigestPinned: true,
  });
  assert.equal(v.decision, 'refuse', v.reason);
  assert.match(v.reason, new RegExp(`${CONSOLE_IMAGE_KEY} \\(pinned`));
  assert.doesNotMatch(v.reason, /unity \(pinned/, 'the acknowledged key must not be listed as the blocker');
});

test('CLI ACK: LOOM_ALLOW_IMAGE_TAG_REVERT=true exits 0 and warns; unset or anything else exits 1', () => {
  // Breaks if: cliMain stops reading the variable, or reads it loosely ("1", "yes", "TRUE" must not enable it).
  const run = (value) => runCli(
    ['pin-refresh', '--deploy-apps-enabled', 'true', '--containers', 'c.json'],
    { env: { LOOM_UNITY_TAG: 'v0.1', ...(value === undefined ? {} : { LOOM_ALLOW_IMAGE_TAG_REVERT: value }) }, files: { 'c.json': JSON.stringify(DIGEST_UNITY) } },
  );
  const on = run('true');
  assert.equal(on.code, 0, on.logs);
  assert.match(on.logs, /::warning::\[pin-refresh\] ACKNOWLEDGED loom-unity/);
  for (const off of [undefined, '', 'false', '1', 'yes', 'TRUE']) {
    const r = run(off);
    assert.equal(r.code, 1, `value ${JSON.stringify(off)} must not enable the acknowledgement`);
    assert.match(r.logs, /PIN REFRESH REFUSED/);
  }
});

test('ACK WIRING: the GCC-High re-pin step passes vars.LOOM_ALLOW_IMAGE_TAG_REVERT through env:', () => {
  // Breaks if: the env: line is deleted or the variable renamed, which makes the acknowledgement unreachable here again.
  const wf = readFileSync('.github/workflows/deploy-fiab-gcch.yml', 'utf8').replace(/\r\n/g, '\n');
  const step = wf.split(/\n {6}- /).find((st) => st.includes('id: repin'));
  assert.ok(step, 'the re-pin step (id: repin) was not found');
  assert.match(step, /\n {10}LOOM_ALLOW_IMAGE_TAG_REVERT: \$\{\{ vars\.LOOM_ALLOW_IMAGE_TAG_REVERT \}\}\n/);
});

// ---------------------------------------------------------------------------
// #5815 -- an app with NO revision taking traffic (stopped / scaled to zero)
// failed two successful deploys as UNKNOWN. Its TEMPLATE image is compared
// instead, and says so. Source for the claim: ARM documents trafficWeight and
// runningState as separate revision fields and does not say a stop zeroes the
// weight, so the code reports "no revision takes traffic", never "stopped".
// ---------------------------------------------------------------------------
const MCP_APPLIED = '0.80.0';
const MCP_NEWER = '0.81.0';
const mcpRev = (name, createdTime, tag, trafficWeight) => ({
  name, createdTime, trafficWeight, image: `acr1.azurecr.io/loom-mcp:${tag}`,
});
const consoleOk = [rev('loom-console--0000900', '2026-08-19T07:10:19+00:00', ROLLED, 100)];
const mcpContainers = (tag) => [
  { name: 'loom-console', image: `acr1.azurecr.io/loom-console:${ROLLED}` },
  { name: 'loom-mcp', image: `acr1.azurecr.io/loom-mcp:${tag}` },
];
const runMcp = (mcpRevs, templateTag, extraRevs = {}) => runRollAll({
  revs: { 'loom-console.json': consoleOk, 'loom-mcp.json': mcpRevs, ...extraRevs },
  containers: mcpContainers(templateTag),
  env: { LOOM_MCP_TAG: MCP_APPLIED },
});

test('#5815: zero-traffic app whose TEMPLATE image is the applied tag passes, and the log names the template', () => {
  // Would fail (UNKNOWN, exit 1) on main: every weight is 0 and there was no template fallback.
  const r = runMcp([mcpRev('loom-mcp--0000001', '2026-08-01T00:00:00+00:00', MCP_APPLIED, 0)], MCP_APPLIED);
  assert.equal(r.code, 0, r.logs);
  assert.match(r.logs, /estate-vs-roll \[loom-mcp\] OK/);
  assert.match(r.logs, /TEMPLATE image loom-mcp:0\.80\.0/, 'the comparison basis must be labelled as the template');
  assert.doesNotMatch(r.logs, /UNKNOWN/);
});

test('#5815 teeth: the same zero-traffic app FAILS when the revision history shows this apply overwrote a newer image', () => {
  // newer 0.81.0 landed inside the window, then our 0.80.0 followed it; all weight 0.
  const r = runMcp([
    mcpRev('loom-mcp--0000001', '2026-08-19T07:00:00+00:00', MCP_NEWER, 0),
    mcpRev('loom-mcp--0000002', '2026-08-19T07:05:00+00:00', MCP_APPLIED, 0),
  ], MCP_APPLIED);
  assert.equal(r.code, 1, 'an overwritten newer image must stay red when the app is not taking traffic');
  assert.ok(r.outLines.includes('verdict=regression'), JSON.stringify(r.outLines));
  assert.match(r.logs, /estate-vs-roll \[loom-mcp\] REGRESSION/);
});

test('#5815 teeth: zero-traffic template OLDER than the last roll fails (console)', () => {
  // The serving read now yields the template tag (STALE); the roll comparison must still reject it.
  const sel = selectServingRevision(
    [rev('loom-console--0000900', '2026-08-19T07:10:19+00:00', STALE, 0)],
    { app: 'loom-console', templateImage: `acr1.azurecr.io/loom-console:${STALE}` },
  );
  assert.equal(sel.status, 'found');
  assert.equal(sel.tag, STALE);
  const d = decideEstateRegression({
    appliedTag: ROLLED, estateTag: sel.tag,
    rollSelection: { status: 'found', roll: { sha: ROLLED, workflow: 'loom-roll-and-validate.yml', id: 1, completedAt: '2026-08-19T07:11:02Z' } },
    revisionSelection: null,
  });
  assert.equal(d.verdict, 'drifted', 'a template that is neither the roll nor the applied tag must not pass');
});

test('#5815: a FAILED revision read stays UNKNOWN (no template fallback launders it)', () => {
  const r2 = runRollAll({
    revs: { 'loom-console.json': consoleOk, 'loom-mcp.err': 'az containerapp revision list -n loom-mcp exited 3: (Forbidden)' },
    containers: mcpContainers(MCP_APPLIED),
    env: { LOOM_MCP_TAG: MCP_APPLIED },
  });
  assert.equal(r2.code, 1);
  assert.match(r2.logs, /estate-vs-roll \[loom-mcp\] UNKNOWN/);
  assert.match(r2.logs, /Forbidden/);
});

test('#5815: zero traffic AND a tagless template image is UNKNOWN', () => {
  const sel = selectServingRevision(
    [mcpRev('loom-mcp--0000001', '2026-08-01T00:00:00+00:00', MCP_APPLIED, 0)],
    { app: 'loom-mcp', templateImage: 'acr1.azurecr.io/loom-mcp@sha256:abc' },
  );
  assert.equal(sel.status, 'unknown');
  const none = selectServingRevision([mcpRev('x', '2026-08-01T00:00:00+00:00', MCP_APPLIED, 0)], { app: 'loom-mcp' });
  assert.equal(none.status, 'unknown', 'no template supplied: the old behaviour must hold');
});
