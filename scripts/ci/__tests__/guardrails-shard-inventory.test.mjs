/**
 * guardrails-shard-inventory — #5529 L4.
 *
 * loom-guardrails.yml's single `guardrails` job (~170 steps, the REQUIRED
 * context) was split into parallel shard jobs behind an aggregator that keeps
 * the job id `guardrails`. This suite is the proof that the split lost NO
 * coverage and that the aggregator cannot turn a shard that did not pass into
 * a green required context.
 *
 * THE BEFORE LIST IS LIFTED, NOT TRANSCRIBED. The pre-split job is read from
 * git at PRE_SPLIT_REF (`git show <ref>:<workflow>`) and parsed at runtime, so
 * no hand-copied step list can drift from what actually ran. Every one of its
 * steps must appear in EXACTLY ONE shard, byte-identical in every key (name,
 * run, if, env, with, uses), and the shards' Checkout + Node setup must be the
 * single job's. A guard that is DELIBERATELY retired later fails this suite —
 * that is the point: move PRE_SPLIT_REF to the commit that retired it, in the
 * same PR, so the removal is a reviewed decision rather than a silent drop.
 *
 * Needs full git history (every guardrails shard checks out with
 * fetch-depth: 0). With the ref unreadable it FAILS, never skips.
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
  SHARD_PREFIX,
  VERDICT_SCRIPT,
  WORKFLOW_REL,
  aggregateVerdict,
  declaredShards,
  needsList,
} from '../check-guardrails-aggregate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
/** origin/main immediately before the split (#5537's merge). */
const PRE_SPLIT_REF = '09b5ab9f37086b1b968d036e982ef0e3cc583540';
/** Steps in the single job before the guards began: Checkout, Set up Node.js 20. */
const SETUP_STEPS = 2;

/** Strip the reader's `line` positions so two steps compare on CONTENT only. */
function canon(node) {
  if (Array.isArray(node)) return node.map(canon);
  if (node && typeof node === 'object') {
    if ('v' in node && 'line' in node) return node.v;
    const out = {};
    for (const k of Object.keys(node).sort()) out[k] = canon(node[k]);
    return out;
  }
  return node;
}
const key = (step) => JSON.stringify(canon(step));
const label = (step) => scalarValue(step?.name) ?? scalarValue(step?.uses) ?? '(unnamed)';

function beforeSteps() {
  const r = spawnSync('git', ['show', `${PRE_SPLIT_REF}:${WORKFLOW_REL}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(
    r.status,
    0,
    `could not read ${WORKFLOW_REL} at ${PRE_SPLIT_REF} (needs full history — fetch-depth: 0): ${String(r.stderr).trim()}`,
  );
  const doc = parseWorkflow(r.stdout);
  const steps = doc.jobs?.guardrails?.steps;
  assert.ok(Array.isArray(steps), `${PRE_SPLIT_REF} has no guardrails job steps`);
  assert.ok(doc.jobs.guardrails.needs == null, `${PRE_SPLIT_REF} is already split — PRE_SPLIT_REF must name the single-job workflow`);
  return steps;
}

const AFTER_TEXT = readFileSync(join(REPO, WORKFLOW_REL), 'utf8');
const AFTER = parseWorkflow(AFTER_TEXT);
const SHARDS = declaredShards(AFTER_TEXT);
const BEFORE = beforeSteps();

test('population floor: the lifted before-list and the shard list are real', () => {
  // Breaks if the git read or the parse returns a stub: fewer than 150 guard
  // steps would make every "nothing is missing" assertion below vacuous.
  assert.ok(BEFORE.length - SETUP_STEPS > 150, `only ${BEFORE.length} steps lifted from ${PRE_SPLIT_REF}`);
  assert.ok(SHARDS.length >= 2, `the aggregator needs only ${SHARDS.length} job(s) — that is not a split`);
  assert.equal(label(BEFORE[0]), 'Checkout');
  assert.equal(label(BEFORE[1]), 'Set up Node.js 20');
});

test('every pre-split guardrails step runs in EXACTLY ONE shard, unchanged', () => {
  // Breaks on: a step deleted from its shard; any byte of its run/env/if/name
  // edited (it no longer matches, so it counts as missing); a step copied
  // into a second shard (count 2); a step moved into a job the aggregator
  // does not need (count 0 — only needed shards are searched).
  const counts = new Map(BEFORE.slice(SETUP_STEPS).map((s) => [key(s), { step: s, n: 0 }]));
  for (const id of SHARDS) {
    for (const s of AFTER.jobs[id]?.steps ?? []) {
      const row = counts.get(key(s));
      if (row) row.n += 1;
    }
  }
  const missing = [...counts.values()].filter((r) => r.n === 0).map((r) => label(r.step));
  const doubled = [...counts.values()].filter((r) => r.n > 1).map((r) => `${label(r.step)} x${r.n}`);
  assert.deepEqual(missing, [], `pre-split guardrails step(s) no longer run (or were altered): ${missing.join(' | ')}`);
  assert.deepEqual(doubled, [], `step(s) run in more than one shard: ${doubled.join(' | ')}`);
  assert.equal(counts.size, BEFORE.length - SETUP_STEPS, 'two pre-split steps were byte-identical — the count above cannot tell them apart');
});

test('every shard starts with the single job\'s exact Checkout + Node setup, and nothing else is a uses: step', () => {
  // Breaks on: fetch-depth dropped from a shard's checkout (parity-doc-freshness
  // and the git-reading guards need history), a different node-version, or a
  // shard that skips setup.
  for (const id of SHARDS) {
    const steps = AFTER.jobs[id]?.steps ?? [];
    for (let i = 0; i < SETUP_STEPS; i++) {
      assert.equal(key(steps[i]), key(BEFORE[i]), `${id} step ${i} is not the single job's \`${label(BEFORE[i])}\``);
    }
    const extraUses = steps.slice(SETUP_STEPS).filter((s) => s.uses != null).map(label);
    assert.deepEqual(extraUses, [], `${id} adds uses: step(s) the single job did not have`);
  }
});

test('within each shard the pre-split ORDER is kept, and the actionlint install keeps everything that followed it', () => {
  // Breaks on: two steps swapped inside a shard; any step that ran AFTER
  // `Install pinned actionlint + shellcheck` in the single job moved to a
  // shard without the install (it would run against the runner image's tools).
  const pos = new Map(BEFORE.map((s, i) => [key(s), i]));
  const shardOf = new Map();
  for (const id of SHARDS) {
    const idx = (AFTER.jobs[id]?.steps ?? []).slice(SETUP_STEPS).map((s) => pos.get(key(s))).filter((i) => i != null);
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `${id} reorders the pre-split steps`);
    for (const i of idx) shardOf.set(i, id);
  }
  const install = BEFORE.findIndex((s) => /^Install pinned actionlint/.test(label(s)));
  assert.ok(install > 0, 'positive control: the actionlint install step was not found in the before-list');
  const home = shardOf.get(install);
  const strays = [];
  for (let i = install + 1; i < BEFORE.length; i++) if (shardOf.get(i) !== home) strays.push(label(BEFORE[i]));
  assert.deepEqual(strays, [], `step(s) that ran after the actionlint install are not in its shard (${home}): ${strays.join(' | ')}`);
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
