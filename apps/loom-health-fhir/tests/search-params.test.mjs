// W2-6: the curated search-parameter file is well-formed and bounded. Each test names the input that breaks it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const cfg = JSON.parse(readFileSync(new URL('../config/search-params.json', import.meta.url), 'utf8'));

test('every resource lists unique, non-empty parameter names (breaks on a duplicate or an empty list)', () => {
  const names = Object.entries(cfg.resources);
  assert.ok(names.length >= 9, `expected the nine ADR-008 resource types, got ${names.length}`);
  for (const [type, params] of names) {
    assert.ok(Array.isArray(params) && params.length > 0, `${type} lists no parameters`);
    assert.equal(new Set(params).size, params.length, `${type} has a duplicate parameter`);
  }
});

test('every composite is made only of parameters the same resource advertises (breaks when a composite names an undeclared parameter)', () => {
  assert.ok(cfg.composites.length >= 2);
  for (const [type, ...parts] of cfg.composites) {
    for (const p of parts) assert.ok(cfg.resources[type]?.includes(p), `${type} composite uses ${p}, which is not in its curated list`);
  }
});

test('the MRN lookup and the incremental-scan parameters are present (breaks when pattern 1 or 9 of CAPACITY-MODEL section 4 is dropped)', () => {
  assert.ok(cfg.resources.Patient.includes('identifier'));
  for (const type of Object.keys(cfg.resources)) assert.ok(cfg.resources[type].includes('_lastUpdated'), `${type} lacks _lastUpdated`);
});

test('full-text and unbounded parameters stay out of v1 (breaks when _text/_content is added; D20)', () => {
  for (const params of Object.values(cfg.resources)) {
    assert.ok(!params.includes('_text') && !params.includes('_content'));
  }
});
