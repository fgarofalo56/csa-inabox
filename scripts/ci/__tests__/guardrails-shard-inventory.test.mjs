/**
 * guardrails-shard-inventory — #5529 L4.
 *
 * loom-guardrails.yml's single `guardrails` job (~170 steps, the REQUIRED
 * context) was split into parallel shard jobs behind an aggregator that keeps
 * the job id `guardrails`. This suite holds the shards to a CHECKED-IN step
 * manifest and proves the aggregator cannot turn a shard that did not pass into
 * a green required context.
 *
 * THE MANIFEST IS THE STEP SET. scripts/ci/guardrails-steps.manifest.json has
 * one row per step of every needed shard, in file order: `{ shard, key }`.
 * The key is the step name plus a hash of the WHOLE step (stepKey() in
 * check-guardrails-aggregate.mjs). The shards must equal it EXACTLY. Nothing
 * may be missing, added, duplicated, moved or reordered, and every byte of
 * every run/env/if counts. The manifest was generated from the pre-split job
 * at 09b5ab9f3 and checked equal to the shard union in the L4 commit.
 *
 * TO ADD, EDIT, RENAME, MOVE OR RETIRE A GUARD STEP: update the manifest row
 * in the SAME diff. This suite fails until you do, and the manifest diff is
 * how that change shows up in review. A silent drop has no such diff.
 *
 * What breaks each test is named at the test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorkflow, scalarValue } from '../_workflow-yaml.mjs';
import {
  AGGREGATOR_JOB,
  MANIFEST_REL,
  SHARD_PREFIX,
  VERDICT_SCRIPT,
  WORKFLOW_REL,
  aggregateVerdict,
  declaredShards,
  needsList,
  shardStepRows,
} from '../check-guardrails-aggregate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const label = (step) => scalarValue(step?.name) ?? scalarValue(step?.uses) ?? '(unnamed)';
const rowStr = (r) => `${r.shard} :: ${r.key}`;

const AFTER_TEXT = readFileSync(join(REPO, WORKFLOW_REL), 'utf8');
const AFTER = parseWorkflow(AFTER_TEXT);
const SHARDS = declaredShards(AFTER_TEXT);
const MANIFEST = JSON.parse(readFileSync(join(REPO, MANIFEST_REL), 'utf8'));
const ROWS = shardStepRows(AFTER_TEXT);

test('population floor: the manifest and the shard list are real', () => {
  // Breaks if the manifest or the parse is a stub: under 150 guard rows would
  // make every "nothing is missing" assertion below vacuous.
  assert.ok(Array.isArray(MANIFEST.steps) && MANIFEST.steps.length > 150, `manifest has ${MANIFEST.steps?.length} rows`);
  assert.ok(ROWS.length > 150, `the shards carry only ${ROWS.length} steps`);
  assert.ok(SHARDS.length >= 2, `the aggregator needs only ${SHARDS.length} job(s) — that is not a split`);
  assert.equal(MANIFEST.setupKeys?.length, 2);
});

test('the shards equal the manifest EXACTLY: nothing missing, extra, moved or reordered', () => {
  // Breaks on: a step dropped from a shard (manifest row with no step); a
  // step added, or a run/env/if/name edited, without a manifest update (step
  // with no row); a step moved between shards or reordered inside one; a
  // manifest row naming a step that no longer exists.
  const want = MANIFEST.steps.map(rowStr);
  const got = ROWS.map(rowStr);
  const missing = want.filter((r) => !got.includes(r));
  const extra = got.filter((r) => !want.includes(r));
  assert.deepEqual(missing, [], `manifest row(s) with no matching shard step (dropped, edited, or moved): ${missing.join(' | ')}`);
  assert.deepEqual(extra, [], `shard step(s) absent from ${MANIFEST_REL} — update the manifest in the same diff: ${extra.join(' | ')}`);
  assert.deepEqual(got, want, 'the shard steps are the manifest rows in a different ORDER');
});

test('no guard step runs in two shards, and every shard starts with the same Checkout + Node setup', () => {
  // Breaks on: a guard step copied into a second shard (each would still
  // match its own manifest row), a shard whose checkout loses fetch-depth or
  // whose node-version differs, or a shard that adds another uses: step.
  const setup = new Set(MANIFEST.setupKeys);
  const seen = new Map();
  for (const r of ROWS) {
    if (setup.has(r.key)) continue;
    seen.set(r.key, [...(seen.get(r.key) ?? []), r.shard]);
  }
  const doubled = [...seen].filter(([, s]) => s.length > 1).map(([k, s]) => `${k} in ${s.join(', ')}`);
  assert.deepEqual(doubled, [], `guard step(s) run in more than one shard: ${doubled.join(' | ')}`);
  for (const id of SHARDS) {
    const keys = ROWS.filter((r) => r.shard === id).map((r) => r.key);
    assert.deepEqual(keys.slice(0, 2), MANIFEST.setupKeys, `${id} does not start with the shared Checkout + Set up Node.js 20`);
    const extraUses = (AFTER.jobs[id]?.steps ?? []).slice(2).filter((s) => s.uses != null).map(label);
    assert.deepEqual(extraUses, [], `${id} adds uses: step(s)`);
  }
});

test('every step that ran after the actionlint install in the single job still runs after it, in its shard', () => {
  // Breaks on: workflow-actionlint (or any other pinned step) moved to a shard
  // without the install, or above it: it would run against the runner
  // image's unpinned tools.
  const home = ROWS.filter((r) => r.key === MANIFEST.installKey);
  assert.equal(home.length, 1, `the actionlint install step (${MANIFEST.installKey}) must run exactly once`);
  assert.ok(MANIFEST.pinnedAfterInstall?.length >= 5, 'positive control: pinnedAfterInstall is empty');
  const shardRows = ROWS.filter((r) => r.shard === home[0].shard).map((r) => r.key);
  const at = shardRows.indexOf(MANIFEST.installKey);
  const strays = MANIFEST.pinnedAfterInstall.filter((k) => shardRows.indexOf(k) <= at);
  assert.deepEqual(strays, [], `step(s) pinned after the actionlint install are not after it in ${home[0].shard}: ${strays.join(' | ')}`);
});

test('every guardrails-* job is a shard the aggregator needs, and every need exists', () => {
  // Breaks on: a new `guardrails-*` shard not added to the aggregator's
  // needs: (its red would never reach the required context), or a needs:
  // entry naming a job that does not exist.
  const jobIds = Object.keys(AFTER.jobs ?? {});
  const unneeded = jobIds.filter((id) => id.startsWith(SHARD_PREFIX) && !SHARDS.includes(id));
  assert.deepEqual(unneeded, [], `shard job(s) the aggregator does not need: ${unneeded.join(', ')}`);
  for (const id of SHARDS) {
    assert.ok(jobIds.includes(id), `the aggregator needs ${id}, which does not exist`);
    assert.ok(id.startsWith(SHARD_PREFIX), `the aggregator needs ${id}, which is not a ${SHARD_PREFIX}* shard`);
  }
});

test('shards cannot mute themselves, and the aggregator is the fail-closed required context', () => {
  // Breaks on: a shard gaining a job-level `if:`/`needs:`/`continue-on-error`
  // (it could be skipped or its failure ignored); the aggregator gaining a
  // `name:` (renames the required context), losing `if: always()` on the job
  // or the verdict step, a changed env (`toJSON(needs.x)` hands it one shard),
  // or the verdict script replaced / given `|| true`.
  for (const id of SHARDS) {
    for (const k of ['if', 'needs', 'continue-on-error', 'name']) {
      assert.equal(AFTER.jobs[id]?.[k], undefined, `shard ${id} must not set job-level ${k}:`);
    }
    for (const s of AFTER.jobs[id]?.steps ?? []) {
      assert.equal(s['continue-on-error'], undefined, `${id} / ${label(s)} sets continue-on-error`);
    }
  }
  const agg = AFTER.jobs[AGGREGATOR_JOB];
  assert.equal(agg.name, undefined, 'the aggregator must not set name: — it reports as the required context `guardrails` by job id');
  assert.equal(scalarValue(agg.if), '${{ always() }}', 'aggregator job must be `if: ${{ always() }}` — under !cancelled() a cancelled run skips it, and skipped reads as passing');
  assert.deepEqual(needsList(agg), SHARDS);
  assert.equal(agg['continue-on-error'], undefined);
  const runSteps = (agg.steps ?? []).filter((s) => s.run != null);
  assert.equal(runSteps.length, 1, 'the aggregator has exactly one verdict step');
  const v = runSteps[0];
  assert.equal(scalarValue(v.if), '${{ always() }}', 'the verdict step must be always(): a skipped step leaves the job `success`');
  assert.equal(scalarValue(v.run), `node ${VERDICT_SCRIPT}`);
  assert.equal(scalarValue(v.env?.NEEDS_JSON), '${{ toJSON(needs) }}');
  assert.equal(v['continue-on-error'], undefined);
});

test('the aggregator verdict FAILS on any shard that is not `success` (real shard list)', () => {
  // Breaks on: aggregateVerdict accepting `skipped` (the "skipped reads as
  // passed" mutation), `cancelled`, `failure`, a missing result, or a missing
  // shard. Positive control first, so a verdict that always fails cannot pass.
  const all = (over = {}) => Object.fromEntries(SHARDS.map((id) => [id, { result: id in over ? over[id] : 'success', outputs: {} }]));
  assert.equal(aggregateVerdict(all(), SHARDS).ok, true, 'positive control: every shard success must PASS');
  for (const id of SHARDS) {
    for (const bad of ['skipped', 'cancelled', 'failure', undefined]) {
      const r = aggregateVerdict(all({ [id]: bad }), SHARDS);
      assert.equal(r.ok, false, `shard ${id} = ${bad} was accepted`);
    }
    const dropped = all();
    delete dropped[id];
    assert.equal(aggregateVerdict(dropped, SHARDS).ok, false, `needs without ${id} was accepted`);
  }
});

test('the verdict SCRIPT, executed as CI runs it, exits 0 only when every shard succeeded', () => {
  // The step's own command, with NEEDS_JSON shaped like `toJSON(needs)`.
  // Breaks on: main() not propagating the verdict to the exit code, or the
  // script reading a different env var than the workflow sets.
  const run = (needs) =>
    spawnSync(process.execPath, [join(REPO, VERDICT_SCRIPT)], {
      cwd: REPO,
      encoding: 'utf8',
      env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) },
    });
  const ok = Object.fromEntries(SHARDS.map((id) => [id, { result: 'success', outputs: {} }]));
  const green = run(ok);
  assert.equal(green.status, 0, `all-success must exit 0: ${green.stderr}`);
  const skipped = { ...ok, [SHARDS[0]]: { result: 'skipped', outputs: {} } };
  const red = run(skipped);
  assert.equal(red.status, 1, 'a skipped shard must exit 1');
  assert.match(red.stderr, new RegExp(`${SHARDS[0]}.*skipped`));
  const unset = spawnSync(process.execPath, [join(REPO, VERDICT_SCRIPT)], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, NEEDS_JSON: '' },
  });
  assert.equal(unset.status, 1, 'an empty NEEDS_JSON must exit 1');
});
