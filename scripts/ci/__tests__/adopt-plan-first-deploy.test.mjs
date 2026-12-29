/**
 * discover-dlz-adopt-plan.sh on a first deployment: two reads that were wrong there (Gov, 2026-12-29).
 * The queries are checked as text, because a stub `az` does not evaluate --query.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const src = readFileSync(new URL('../../csa-loom/discover-dlz-adopt-plan.sh', import.meta.url), 'utf8').replaceAll('\r', '');

test('the main Event Hubs namespace is adopted, never an overflow one', () => {
  // Going back to [0].name turns this red: Azure listed "-spill1" first.
  const reads = src.split('\n').filter((l) => /^EH(_LOC)?="\$\(q eventhubs namespace list/.test(l));
  assert.equal(reads.length, 2);
  for (const l of reads) assert.ok(l.includes("[?!contains(name, '-spill')] | [0]."), l);
});

test('az installs its extensions without a prompt, before the first query', () => {
  // Removing the line turns this red: the prompt text became the Databricks workspace name.
  const at = src.indexOf('export AZURE_EXTENSION_USE_DYNAMIC_INSTALL=yes_without_prompt');
  assert.ok(at > 0);
  assert.ok(at < src.indexOf('DBX_N="$(q databricks workspace list'));
});
