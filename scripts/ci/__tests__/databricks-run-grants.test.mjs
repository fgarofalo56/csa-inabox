/** The deploy and the Console give the Databricks run identity the same rights on a catalog. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
const names = (s) => [...s.matchAll(/['"]([A-Z_]+)['"]/g)].map((m) => m[1]).sort();

test('both lists are equal and hold no administrative right', () => {
  const script = read('scripts/csa-loom/enable-unity-catalog.sh').match(/arg p "\$RUN_APP_ID" '\{changes:\[\{principal:\$p, add:\[([^\]]+)\]/);
  const consoleList = read('apps/fiab-console/lib/azure/databricks-run-identity.ts').match(/RUN_CATALOG_PRIVILEGES = \[([^\]]+)\]/);
  assert.ok(script && consoleList);
  // Breaks if one side gains or loses a right alone.
  assert.deepEqual(names(script[1]), names(consoleList[1]));
  assert.ok(names(script[1]).includes('SELECT'));
  for (const right of ['ALL_PRIVILEGES', 'MANAGE', 'CREATE_CATALOG']) assert.ok(!names(script[1]).includes(right), right);
});
