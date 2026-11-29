#!/usr/bin/env node
/**
 * GUARDRAIL: guardrails-aggregate  (the verdict of the REQUIRED `guardrails` context — #5529 L4)
 * ---------------------------------------------------------------------------
 * loom-guardrails.yml's guards run in parallel SHARD jobs. The required status
 * context `guardrails` is now an AGGREGATOR job that `needs:` every shard and
 * runs this script. THE RULE: it passes only when every shard it needs
 * concluded exactly `success`.
 *
 * `skipped` is a FAIL. A required check that is skipped reads as passing in
 * branch protection, and a shard is skipped when the run was cancelled before
 * it started — so treating skipped as success would turn `guardrails` green
 * over guards that never ran. `cancelled` and `failure` are FAILs for the same
 * reason. Anything other than the literal `success` is a FAIL, so a result
 * string GitHub adds later fails closed too.
 *
 * It also refuses when the `needs` it was handed does not match the
 * aggregator's own `needs:` in the workflow (an env expression that names one
 * shard instead of `toJSON(needs)`, or an empty object), because a verdict
 * over a subset of the shards is the subset's verdict, not the job's.
 *
 * MODES
 *   NEEDS_JSON='<toJSON(needs)>' node scripts/ci/check-guardrails-aggregate.mjs   # CHECK (CI)
 *   node scripts/ci/check-guardrails-aggregate.mjs --self-test                    # prove it can fail
 */
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseWorkflow, scalarValue } from './_workflow-yaml.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
export const WORKFLOW_REL = '.github/workflows/loom-guardrails.yml';
/** The job id — and, having no `name:`, the REQUIRED context — of the aggregator. */
export const AGGREGATOR_JOB = 'guardrails';
/** Shard jobs are named `guardrails-<what>`; every one must be in the aggregator's needs. */
export const SHARD_PREFIX = 'guardrails-';
export const VERDICT_SCRIPT = 'scripts/ci/check-guardrails-aggregate.mjs';
/** The checked-in step manifest the shard-inventory test holds the shards to. */
export const MANIFEST_REL = 'scripts/ci/guardrails-steps.manifest.json';

/** Strip the reader's `line` positions so a step is compared on CONTENT only. */
export function canonStep(node) {
  if (Array.isArray(node)) return node.map(canonStep);
  if (node && typeof node === 'object') {
    if ('v' in node && 'line' in node) return node.v;
    const out = {};
    for (const k of Object.keys(node).sort()) out[k] = canonStep(node[k]);
    return out;
  }
  return node;
}

/**
 * A stable key for one step: its name plus a hash of EVERY key of the step
 * (run, env, if, with, uses, working-directory, ...). Any byte of any of them
 * changing changes the key.
 */
export function stepKey(step) {
  const name = scalarValue(step?.name) ?? scalarValue(step?.uses) ?? '(unnamed)';
  const h = createHash('sha256').update(JSON.stringify(canonStep(step))).digest('hex').slice(0, 16);
  return `${name} #${h}`;
}

/** Every step of every shard the aggregator needs, in file order: `{ shard, key }`. */
export function shardStepRows(workflowText) {
  const doc = parseWorkflow(workflowText);
  const rows = [];
  for (const shard of declaredShards(workflowText)) {
    for (const st of doc.jobs?.[shard]?.steps ?? []) rows.push({ shard, key: stepKey(st) });
  }
  return rows;
}

/**
 * A job's `needs:` as a list of job ids. Accepts the scalar form (`needs: x`),
 * the flow form (`needs: [a, b]`, which the minimal reader keeps as one
 * scalar) and the block-sequence form.
 * @returns {string[]|null} null when the job declares no `needs:`
 */
export function needsList(job) {
  const node = job?.needs;
  if (node == null) return null;
  if (Array.isArray(node)) return node.map((n) => String(scalarValue(n) ?? '').trim()).filter(Boolean);
  const raw = String(scalarValue(node) ?? '').trim();
  const inner = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

/** The aggregator's declared shard list, read from the workflow text. */
export function declaredShards(workflowText) {
  const doc = parseWorkflow(workflowText);
  const job = doc.jobs?.[AGGREGATOR_JOB];
  if (!job) throw new Error(`${WORKFLOW_REL} has no \`${AGGREGATOR_JOB}\` job`);
  const needs = needsList(job);
  if (!needs || needs.length === 0) {
    throw new Error(`the \`${AGGREGATOR_JOB}\` job declares no needs: — it aggregates nothing`);
  }
  return needs;
}

/**
 * THE VERDICT. `needs` is the parsed `toJSON(needs)` object:
 *   { "<job id>": { "result": "success"|"failure"|"cancelled"|"skipped", "outputs": {} }, ... }
 * Breaking values (each must FAIL): a shard with result `skipped`,
 * `cancelled` or `failure`; a declared shard absent from `needs`; an
 * undeclared key present; an empty or non-object `needs`.
 * @returns {{ ok: boolean, problems: string[], rows: string[] }}
 */
export function aggregateVerdict(needs, declared) {
  const problems = [];
  const rows = [];
  if (!needs || typeof needs !== 'object' || Array.isArray(needs)) {
    return { ok: false, problems: ['NEEDS_JSON is not an object of job results'], rows };
  }
  if (!Array.isArray(declared) || declared.length === 0) {
    return { ok: false, problems: ['no shard is declared, so there is nothing to aggregate'], rows };
  }
  const got = Object.keys(needs);
  if (got.length === 0) problems.push('NEEDS_JSON carries ZERO jobs — a verdict over nothing is not a pass');
  for (const id of declared) {
    if (!(id in needs)) problems.push(`declared shard \`${id}\` is absent from NEEDS_JSON`);
  }
  for (const id of got) {
    if (!declared.includes(id)) problems.push(`NEEDS_JSON carries \`${id}\`, which the aggregator does not declare`);
  }
  for (const id of declared) {
    if (!(id in needs)) continue;
    const result = needs[id]?.result;
    rows.push(`${id}: ${result ?? '(no result)'}`);
    if (result !== 'success') {
      problems.push(
        `shard \`${id}\` concluded \`${result ?? '(no result)'}\`, not \`success\`` +
          (result === 'skipped' || result === 'cancelled'
            ? ' — a shard that did not run its guards has verified nothing, and a skipped required check reads as passing'
            : ''),
      );
    }
  }
  return { ok: problems.length === 0, problems, rows };
}

// ── self-test: the verdict must be observed FAILING on every non-success ────
function selfTest() {
  let ok = true;
  const say = (pass, msg) => {
    console.log(`   ${pass ? 'PASS' : 'FAIL'}  ${msg}`);
    if (!pass) ok = false;
  };
  const declared = ['guardrails-a', 'guardrails-b'];
  const all = (r) => ({ 'guardrails-a': { result: 'success' }, 'guardrails-b': { result: r } });
  console.log('[guardrails-aggregate] self-test — the verdict must FAIL on every non-success shard');
  say(aggregateVerdict(all('success'), declared).ok === true, 'every shard success -> PASS (positive control)');
  for (const r of ['skipped', 'cancelled', 'failure', undefined, 'neutral']) {
    say(aggregateVerdict(all(r), declared).ok === false, `a shard concluding ${JSON.stringify(r)} -> FAIL`);
  }
  say(aggregateVerdict({ 'guardrails-a': { result: 'success' } }, declared).ok === false, 'a declared shard ABSENT from needs -> FAIL');
  say(aggregateVerdict({}, declared).ok === false, 'empty needs -> FAIL');
  say(aggregateVerdict(all('success'), []).ok === false, 'no declared shard -> FAIL');
  console.log(ok ? '[guardrails-aggregate] self-test OK' : '[guardrails-aggregate] self-test FAILED');
  return ok ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--self-test')) return selfTest();
  const abs = join(REPO_ROOT, WORKFLOW_REL);
  if (!existsSync(abs)) {
    console.error(`[guardrails-aggregate] FAIL — ${WORKFLOW_REL} is not in the checkout, so the declared shard list is unknown`);
    return 1;
  }
  let declared;
  try {
    declared = declaredShards(readFileSync(abs, 'utf8'));
  } catch (e) {
    console.error(`[guardrails-aggregate] FAIL — ${e.message}`);
    return 1;
  }
  const raw = process.env.NEEDS_JSON;
  if (raw == null || raw.trim() === '') {
    console.error('[guardrails-aggregate] FAIL — NEEDS_JSON is unset or empty; set it to ${{ toJSON(needs) }}');
    return 1;
  }
  let needs;
  try {
    needs = JSON.parse(raw);
  } catch (e) {
    console.error(`[guardrails-aggregate] FAIL — NEEDS_JSON is not JSON (${e.message})`);
    return 1;
  }
  const v = aggregateVerdict(needs, declared);
  for (const row of v.rows) console.log(`[guardrails-aggregate]   ${row}`);
  if (!v.ok) {
    for (const p of v.problems) console.error(`::error::[guardrails-aggregate] ${p}`);
    console.error(`[guardrails-aggregate] FAIL — ${v.problems.length} problem(s); \`guardrails\` passes only when every shard concluded success`);
    return 1;
  }
  console.log(`[guardrails-aggregate] OK — all ${declared.length} shard(s) concluded success`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
