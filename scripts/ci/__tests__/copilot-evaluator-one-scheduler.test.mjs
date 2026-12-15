/**
 * #5691 / repo rule #3340 — a job has exactly one scheduler.
 *
 * The Container Apps job `loom-copilot-evaluator` must stay `Manual`; the one
 * scheduler is .github/workflows/copilot-quality-evals.yml. Two schedulers
 * doubled the Azure OpenAI judge spend (~$5-11/day) and the 07:00Z job pass was
 * never gated by check-eval-regression.mjs.
 *
 * What value breaks each assertion (assertion-design.md):
 *   - triggerType: 'Schedule'            -> test 1 red
 *   - a scheduleTriggerConfig block      -> test 2 red
 *   - any cronExpression in the module   -> test 2 red
 *   - main.bicep passing cronExpression  -> test 3 red
 *   - workflow cron removed (no scheduler left at all) -> test 4 red
 * Sandbox proof: point COPILOT_EVAL_JOB_BICEP at a copy with the schedule
 * restored; the tracked tree is never mutated.
 *
 * Run: node --test scripts/ci/__tests__/copilot-evaluator-one-scheduler.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const JOB = process.env.COPILOT_EVAL_JOB_BICEP
  ?? join(ROOT, 'platform/fiab/bicep/modules/admin-plane/copilot-evaluator-job.bicep');
const job = read(JOB);
// Code only: drop `//` comment lines so prose that mentions "cron" cannot trip it.
const jobCode = job.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

test('evaluator job is triggerType Manual (positive pin: the resource still exists and is startable)', () => {
  assert.match(jobCode, /name:\s*'loom-copilot-evaluator'/, 'job resource must still be defined');
  assert.match(jobCode, /triggerType:\s*'Manual'/, "triggerType must be 'Manual'; 'Schedule' makes a second scheduler");
  assert.match(jobCode, /manualTriggerConfig:\s*\{/, 'Manual job needs manualTriggerConfig');
  assert.doesNotMatch(jobCode, /triggerType:\s*'(Schedule|Event)'/);
});

test('evaluator job carries no schedule config or cron parameter', () => {
  assert.doesNotMatch(jobCode, /scheduleTriggerConfig/, 'scheduleTriggerConfig restored the second scheduler');
  assert.doesNotMatch(jobCode, /cronExpression/, 'a cronExpression param/property restored the second scheduler');
  assert.doesNotMatch(jobCode, /COPILOT_EVALUATOR_CRON/, 'COPILOT_EVALUATOR_CRON env implies a job schedule');
});

test('orchestrator passes no cron to the evaluator module', () => {
  const main = read(join(ROOT, 'platform/fiab/bicep/modules/admin-plane/main.bicep'));
  const start = main.indexOf("module copilotEvaluator 'copilot-evaluator-job.bicep'");
  assert.ok(start > 0, 'module copilotEvaluator invocation must still exist');
  const block = main.slice(start, main.indexOf('\n}\n', start));
  assert.doesNotMatch(block, /cronExpression/, 'main.bicep passes cronExpression to the job');
  assert.doesNotMatch(main, /copilotEvaluatorCron/, 'copilotEvaluatorCron knob was reintroduced');
});

test('the workflow remains the one scheduler', () => {
  const wf = read(join(ROOT, '.github/workflows/copilot-quality-evals.yml'));
  assert.match(wf, /^\s*-\s*cron:\s*'30 8 \* \* \*'/m, 'copilot-quality-evals.yml must keep its cron');
});
