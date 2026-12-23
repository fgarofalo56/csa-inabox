// engine-config-probe.sh C13: which answers count towards "no outbound connection". The function is lifted from the script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const script = readFileSync(fileURLToPath(new URL('../config/probe/engine-config-probe.sh', import.meta.url)), 'utf8').replace(/\r/g, '');
const fn = script.match(/^c13_class\(\) \{[\s\S]*?\n\}$/m)?.[0];
const HAS_BASH = spawnSync('bash', ['-c', 'command -v grep']).status === 0;
const classify = (status, body) => spawnSync('bash', ['-c', `${fn}\nc13_class "$1" "$2"`, 'x', status, body], { encoding: 'utf8' }).stdout.trim();

test('C13 counts a request only when the engine accepted or validated it (breaks if a bare refusal counts)', { skip: !HAS_BASH && 'bash is not available' }, () => {
  assert.ok(fn, 'c13_class is in the script');
  const invalid = '{"resourceType":"OperationOutcome","issue":[{"diagnostics":"Profile reference has not been checked"}]}';
  assert.equal(classify('201', ''), 'processed');
  assert.equal(classify('200', '{}'), 'processed');
  assert.equal(classify('422', invalid), 'processed');
  assert.equal(classify('422', ''), 'not_evaluated');
  assert.equal(classify('422', '{"issue":[{"diagnostics":"HAPI-0450: Failed to parse request body"}]}'), 'not_evaluated');
  assert.equal(classify('422', '{"issue":[{"diagnostics":"HAPI-1318: Resource type ValueSet can not be partitioned"}]}'), 'not_evaluated');
  for (const s of ['000', '400', '401', '403', '404', '405', '415', '500']) assert.equal(classify(s, invalid), 'not_evaluated', s);
});
