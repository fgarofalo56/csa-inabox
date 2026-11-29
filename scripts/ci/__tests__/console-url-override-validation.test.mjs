// The console_url override in csa-loom-memory-consolidate.yml and
// csa-loom-skill-learner.yml is written to $GITHUB_ENV, so it must reject a value
// containing a newline (it would inject further variables, e.g. BASH_ENV).
// The step's `run:` block is LIFTED from the workflow at test time, never
// transcribed. Breaking input: 'https://ok.example\nBASH_ENV=/tmp/x'. A
// line-by-line `grep -Eq '^...$'` accepts it (measured); `[[ =~ ]]` rejects it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWorkflow, scalarValue } from '../_workflow-yaml.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const STEP = 'Resolve the in-VNet Console URL';
const bashOk = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const SKIP = !bashOk && !process.env.CI;

function lift(file, root = REPO) {
  const doc = parseWorkflow(readFileSync(path.join(root, '.github', 'workflows', file), 'utf8'));
  const steps = Object.values(doc.jobs)[0].steps;
  const step = steps.find((s) => scalarValue(s?.name) === STEP);
  assert.ok(step, `${file}: step '${STEP}' not found`);
  return String(scalarValue(step.run));
}

function run(file, override) {
  const dir = mkdtempSync(path.join(tmpdir(), 'console-url-'));
  const envFile = path.join(dir, 'github_env');
  writeFileSync(envFile, '');
  const r = spawnSync('bash', ['-e', '-c', lift(file)], {
    encoding: 'utf8',
    env: { ...process.env, URL_OVERRIDE: override, ADMIN_RG: 'rg-unused', GITHUB_ENV: envFile },
  });
  return { status: r.status, out: r.stdout + r.stderr, env: readFileSync(envFile, 'utf8') };
}

for (const file of ['csa-loom-memory-consolidate.yml', 'csa-loom-skill-learner.yml']) {
  test(`${file}: newline-injection override is rejected and nothing reaches GITHUB_ENV`, { skip: SKIP }, () => {
    const r = run(file, 'https://ok.example\nBASH_ENV=/tmp/x');
    assert.notEqual(r.status, 0, `injection payload was accepted: ${r.out}`);
    assert.equal(r.env, '', 'GITHUB_ENV must stay empty for a rejected override');
  });
  test(`${file}: a plain https origin is accepted and written (positive control)`, { skip: SKIP }, () => {
    const r = run(file, 'https://loom-console.internal.example:443/');
    assert.equal(r.status, 0, r.out);
    assert.equal(r.env, 'CONSOLE_URL=https://loom-console.internal.example:443\n');
  });
}
