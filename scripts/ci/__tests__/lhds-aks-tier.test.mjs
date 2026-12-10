/**
 * #5691: the LHDS AKS pricing tier is a parameter. Free on the Commercial dev01 stamp (operator decision 2026-12-10); Standard (uptime SLA)
 * is the default and the value for every Gov boundary file and every non-dev stamp.
 *
 * Breaking values (assertion-design.md):
 *  - aks.bicep `tier: 'Standard'` hard-coded again (or any literal) : the "cluster reads the param" test goes RED;
 *  - `param skuTier string = 'Free'` (or aksSkuTier / the health.bicep fallback defaulting to Free) : the default test goes RED;
 *  - stamp.bicep no longer passes `skuTier: aksSkuTier`, or health.bicep reads another key : the forwarding test goes RED;
 *  - commercial-health drops `aksTier: 'Free'` : the Commercial test goes RED;
 *  - gcc-high / il5 / dod health params gain `aksTier: 'Free'` (or any aksTier) : the Gov test goes RED (they must ride the Standard default).
 *
 * Everything is read from the source at runtime. LHDS_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/lhds-aks-tier.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.LHDS_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8').replace(/\r\n/g, '\n');
const B = 'platform/fiab/bicep/';
const aks = read(B + 'modules/health/aks.bicep');
const stamp = read(B + 'modules/health/stamp.bicep');
const health = read(B + 'health.bicep');
const params = (f) => read(`${B}health-params/${f}-health.bicepparam`);

test('the cluster sku reads the skuTier param, never a literal tier', () => {
  const m = /^resource aks 'Microsoft\.ContainerService\/managedClusters@[^']+' = \{\n[\s\S]*?^  sku: \{\n    name: 'Base'\n    tier: ([^\n]+)\n  \}/m.exec(aks);
  assert.ok(m, 'sku block of resource aks not found');
  assert.equal(m[1], 'skuTier', `aks sku tier is ${m[1]}; a literal pins every stamp to one tier`);
});

test('Standard is the default at every layer (aks.bicep, stamp.bicep, health.bicep fallback); Free is allowed', () => {
  assert.match(aks, /@allowed\(\['Free', 'Standard'\]\)\nparam skuTier string = 'Standard'\n/);
  assert.match(stamp, /@allowed\(\['Free', 'Standard'\]\)\nparam aksSkuTier string = 'Standard'\n/);
  // Exactly 'Free' selects Free; anything else (absent, a typo) lands on Standard. Swapping the two branches breaks this.
  assert.match(health, /^    aksSkuTier: string\(healthConfig\.\?aksTier \?\? 'Standard'\) == 'Free' \? 'Free' : 'Standard'$/m);
});

test('stamp.bicep forwards the tier into the aks module', () => {
  const m = /^module aks 'aks\.bicep' = \{\n([\s\S]*?)\n\}\n/m.exec(stamp);
  assert.ok(m, 'module aks not found in stamp.bicep');
  assert.match(m[1], /^    skuTier: aksSkuTier$/m);
});

test('Commercial dev01 sets aksTier Free, and it is the dev profile on dev01', () => {
  const src = params('commercial');
  assert.match(src, /^\s*aksTier: 'Free'$/m);
  assert.match(src, /^\s*stampName: 'dev01'$/m);
  assert.match(src, /^\s*profile: 'dev'$/m);
});

test('Gov boundary files do NOT set aksTier, so they keep the Standard default (cloud-parity: only the dev cost cut differs)', () => {
  for (const f of ['gcc-high', 'il5', 'dod']) {
    const src = params(f);
    assert.match(src, /^param healthConfig = \{/m, `${f}: positive control, healthConfig block present`);
    assert.doesNotMatch(src, /^\s*aksTier:/m, `${f}-health.bicepparam sets aksTier; Gov stays on Standard`);
  }
});
