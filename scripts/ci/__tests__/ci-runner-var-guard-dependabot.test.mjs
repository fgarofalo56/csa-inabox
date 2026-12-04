/**
 * The CI_RUNNER scope-audit skips ONLY for Dependabot pull_request runs.
 * Run: node --test scripts/ci/__tests__/ci-runner-var-guard-dependabot.test.mjs
 *
 * Breaking value: any non-Dependabot actor/author (or a non-pull_request event)
 * for which the skip predicate is true -- e.g. the condition widened to `true`
 * -- turns the human/agent/push/schedule/dispatch cases red. A predicate that
 * never matches Dependabot turns the Dependabot cases red.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseWorkflow, scalarValue } from '../_workflow-yaml.mjs';

// GUARD_WORKFLOW_PATH lets a mutation run point at a sandbox copy.
const FILE =
  process.env.GUARD_WORKFLOW_PATH ??
  fileURLToPath(new URL('../../../.github/workflows/ci-runner-var-guard.yml', import.meta.url));
const steps = parseWorkflow(readFileSync(FILE, 'utf8')).jobs['scope-audit'].steps;
const skipStep = steps.find((s) => scalarValue(s.name)?.includes('Dependabot'));
const auditStep = steps.find((s) => scalarValue(s.name) === 'Audit every environment scope');

// Evaluate a GitHub `if:` expression (JS-compatible subset: ==, !=, &&, ||, !, 'str').
const evalIf = (raw, ctx) => {
  const expr = raw.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  return Boolean(new Function('github', `return (${expr});`)(ctx));
};
const ctx = (event_name, actor, author) => ({
  event_name,
  actor,
  event: { pull_request: { user: { login: author } } },
});

test('both steps exist and carry an if', () => {
  assert.ok(skipStep && auditStep, 'skip-notice step and audit step must both exist');
  assert.ok(scalarValue(skipStep.if) && scalarValue(auditStep.if));
});

const cases = [
  ['pull_request', 'dependabot[bot]', 'dependabot[bot]', true],
  ['pull_request', 'human', 'dependabot[bot]', true], // human re-run of a Dependabot PR
  ['pull_request', 'dependabot[bot]', 'human', true],
  ['pull_request', 'human', 'human', false],
  ['pull_request', 'claude-agent', 'claude-agent', false],
  ['push', 'human', undefined, false],
  ['schedule', 'human', undefined, false],
  ['workflow_dispatch', 'human', undefined, false],
  ['push', 'dependabot[bot]', undefined, false], // non-PR event never skips
];
for (const [ev, actor, author, skips] of cases) {
  test(`${ev} actor=${actor} author=${author}: ${skips ? 'skips with notice' : 'AUDITS'}`, () => {
    const c = ctx(ev, actor, author);
    assert.equal(evalIf(scalarValue(skipStep.if), c), skips, 'notice step predicate');
    assert.equal(evalIf(scalarValue(auditStep.if), c), !skips, 'audit step is the exact complement');
  });
}

test('the skip step emits a ::notice:: naming the reason', () => {
  const run = scalarValue(skipStep.run);
  assert.match(run, /::notice /);
  assert.match(run, /Dependabot/);
});
