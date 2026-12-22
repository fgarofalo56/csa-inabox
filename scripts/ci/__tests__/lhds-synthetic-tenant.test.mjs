/**
 * #5629 item 1: ONE synthetic-tenant pattern, shared by the destroy guard.
 * Run: node --test scripts/ci/__tests__/lhds-synthetic-tenant.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { SYNTHETIC_PREFIXES, SYNTHETIC_TENANT_RE } from '../../measure/health/synthetic-tenant.mjs';
import { SYNTHETIC_RE, validate } from '../../csa-loom/health-tenant-destroy.mjs';

const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
const cfg = (tenant) => ({ cpUrl: 'https://cp.internal.example', tenant, stamp: 'dev01', token: 't', idempotencyKey: 'k', timeoutS: 60, intervalS: 1, allowNonSynthetic: false });
const D = '202612031234';

test('the guard USES the shared pattern object (a transcribed copy is a different object)', () => {
  assert.equal(SYNTHETIC_RE, SYNTHETIC_TENANT_RE, 'breaks if health-tenant-destroy.mjs declares its own regex');
  assert.doesNotMatch(read('scripts/csa-loom/health-tenant-destroy.mjs'), /\^g1-|g1-\[0-9\]/, 'no g1- literal left in the guard');
  assert.doesNotMatch(read('.github/workflows/lhds-tenant-destroy.yml'), /\^g1-|\^fc-|\^dc-/, 'the workflow carries no regex of its own');
  assert.match(read('.github/workflows/lhds-tenant-destroy.yml'), /node scripts\/measure\/health\/synthetic-tenant\.mjs/, 'the workflow asks the shared module');
});

test('#5691: the prefix list IS the control plane JSON (the CP picks 2048-bit keys from the same list)', () => {
  const cpList = JSON.parse(read('apps/loom-health-cp/src/jobs/synthetic-tenant-prefixes.json'));
  // Breaks if synthetic-tenant.mjs retypes its own list: any difference from the CP file shows here.
  assert.deepEqual(SYNTHETIC_PREFIXES, cpList);
  assert.ok(cpList.includes('ep-a-') && cpList.includes('dc-a-'), 'control: the list is not empty or truncated');
});

test('every name the probe workflows mint is synthetic (lifted from their text, not typed here)', () => {
  const minted = [];
  for (const wf of ['lhds-fhir-crud-probe.yml', 'lhds-dicom-probe.yml', 'lhds-edge-probe.yml']) {
    const src = read(`.github/workflows/${wf}`);
    const found = [...src.matchAll(/echo "TENANT_[AB]=([a-z0-9-]+?)\$\{STAMP_TS\}"/g)].map((m) => m[1]);
    // The DICOM probe mints two families: dc- (receipt, kill_criterion) and ms- (mode=measure, the LHDS measurement session).
    assert.equal(found.length, wf === 'lhds-dicom-probe.yml' ? 4 : 2, `${wf}: expected the minted TENANT_A/TENANT_B prefixes`);
    minted.push(...found);
  }
  // #5691: ep-a-/ep-b- are the edge probe's tenants (lhds-edge-probe.yml mints them per run and destroys them in its cleanup job).
  assert.deepEqual(new Set(minted), new Set(['fc-a-', 'fc-b-', 'dc-a-', 'dc-b-', 'ep-a-', 'ep-b-', 'ms-a-', 'ms-b-']));
  for (const p of minted) {
    assert.ok(SYNTHETIC_TENANT_RE.test(`${p}${D}`), `${p}<12 digits> must be synthetic`);
    assert.equal(validate(cfg(`${p}${D}`)), null, `${p}<12 digits> must pass the destroy guard without allow_non_synthetic`);
  }
  assert.ok(SYNTHETIC_TENANT_RE.test(`g1-${D}`), 'control: g1- still passes');
});

test('near misses are NOT synthetic (they still need allow_non_synthetic)', () => {
  for (const bad of [`dc-c-${D}`, `fc-${D}`, `ep-${D}`, `ep-c-${D}`, `dc-a-${D.slice(1)}`, `dc-a-${D}0`, `xdc-a-${D}`, `dc-a-${D}x`, `DC-A-${D}`, `g1-${D.slice(2)}`, 'contoso', '']) {
    assert.ok(!SYNTHETIC_TENANT_RE.test(bad), `${bad} must not be synthetic`);
    if (bad) assert.match(validate(cfg(bad)) ?? '', /not a synthetic tenant|tenant must match/, bad);
  }
});

test('the CLI the workflow calls exits 0 for a probe tenant and 1 otherwise', () => {
  const run = (id) => spawnSync(process.execPath, ['scripts/measure/health/synthetic-tenant.mjs', id], { cwd: new URL('../../../', import.meta.url) }).status;
  assert.equal(run(`dc-b-${D}`), 0);
  assert.equal(run(`fc-a-${D}`), 0);
  assert.equal(run('contoso'), 1);
});
