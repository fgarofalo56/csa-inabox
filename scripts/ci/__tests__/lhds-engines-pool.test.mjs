/**
 * LHDS engines node pool (#5627): tenant engines get their own autoscaling user pool so they stop starving the
 * system node that every control-plane runCommand pod needs.
 *
 * Breaking values (assertion-design.md):
 *  - dev aksSystem maxCount 2 -> 1 : the "system pool keeps runCommand headroom" test goes RED. The live max=2 was the temporary fix; it is now
 *    the bicep value, because a deploy that resets it to 1 while old engines still sit on the system node recreates the #5627 deadlock;
 *  - dev aksEngines maxCount 0 : no pool, the "dev has an engines pool" test goes RED;
 *  - a health-params file without enginesPoolMin/Max (e.g. gcc-high) : that file's test goes RED (cloud-parity);
 *  - `workload: 'engines'` transcribed into nodeLabels, or an output that spells the label out : the "lifted" test goes RED;
 *  - a CP env name in control-plane.bicep that differs from the one the service reads : the env-name test goes RED.
 *
 * Everything is lifted from the source at runtime. LHDS_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/lhds-engines-pool.test.mjs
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
const cp = read(B + 'modules/health/control-plane.bicep');
const health = read(B + 'health.bicep');
const placementTs = read('apps/loom-health-cp/src/jobs/engine-placement.ts');

function devProfile() {
  const m = /^  dev: \{\n([\s\S]*?)^  \}/m.exec(stamp);
  assert.ok(m, 'dev profile block not found in stamp.bicep');
  return m[1];
}
const pool = (block, key) => {
  const m = new RegExp(`${key}: \\{ vmSize: '([^']+)', count: (\\d+), minCount: (\\d+), maxCount: (\\d+) \\}`).exec(block);
  assert.ok(m, `${key} not found in profile block`);
  return { vmSize: m[1], count: +m[2], min: +m[3], max: +m[4] };
};

test('positive control: the dev profile and all three pools are found', () => {
  const d = devProfile();
  for (const k of ['aksSystem', 'aksEngines', 'aksEgress']) assert.ok(pool(d, k).vmSize.startsWith('Standard_'), k);
});

test('dev has an autoscaling engines pool, min >= 1 (tenant create never waits for a node), max > min', () => {
  const e = pool(devProfile(), 'aksEngines');
  assert.ok(e.min >= 1, `engines min is ${e.min}; 0 would make the first tenant create wait for a scale-up`);
  assert.ok(e.max > e.min, `engines max ${e.max} must exceed min ${e.min} so capacity follows tenant count`);
  assert.equal(e.count, e.min);
});

test('the dev system pool keeps runCommand headroom: min 1, max 2 (max 1 deadlocks the cutover while old engines are still on it)', () => {
  const s = pool(devProfile(), 'aksSystem');
  assert.deepEqual({ count: s.count, min: s.min, max: s.max }, { count: 1, min: 1, max: 2 });
  assert.match(devProfile(), /isolateSystemPool: false/, 'dev system pool must stay untainted: it hosts the control-plane runCommand pods');
  assert.match(devProfile(), /isolateEnginesPool: true/, 'dev engines pool must be tainted so engines never return to the system node');
});

test('S/M/L never taint the engines pool (their system pool is CriticalAddonsOnly, so the control plane needs an untainted pool)', () => {
  for (const name of ['S', 'M', 'L']) {
    const m = new RegExp(`^  ${name}: \\{\\n([\\s\\S]*?)^  \\}`, 'm').exec(stamp);
    assert.ok(m, `profile ${name} not found`);
    assert.match(m[1], /isolateSystemPool: true/, name);
    assert.match(m[1], /isolateEnginesPool: false/, `${name}: tainting both pools would leave nowhere for the control plane`);
  }
});

test('the label and taint are defined once in aks.bicep and LIFTED (nodeLabels, nodeTaints, both outputs)', () => {
  const def = /^var enginesLabel = \{ key: '([^']+)', value: '([^']+)' \}$/m.exec(aks);
  const tdef = /^var enginesTaint = \{ key: '([^']+)', value: '([^']+)', effect: '([^']+)' \}$/m.exec(aks);
  assert.ok(def && tdef, 'enginesLabel / enginesTaint constants not found');
  assert.match(aks, /nodeLabels: \{ '\$\{enginesLabel\.key\}': enginesLabel\.value \}/, 'nodeLabels must read the constant');
  assert.match(aks, /nodeTaints: isolateEnginesPool \? \['\$\{enginesTaint\.key\}=\$\{enginesTaint\.value\}:\$\{enginesTaint\.effect\}'\] : \[\]/);
  assert.match(aks, /output enginesNodeLabel string = hasEngines \? '\$\{enginesLabel\.key\}=\$\{enginesLabel\.value\}' : ''/);
  assert.match(aks, /output enginesNodeTaint string = hasEngines && isolateEnginesPool \? /);
  // Structural: outside the two constant definitions, no line may spell the label key/value as a literal pair (`workload: 'engines'` or
  // `'workload=engines...'`); the readers above go through the constants.
  const rest = aks.split('\n').filter((l) => !/^var enginesLabel = /.test(l) && !/^var enginesTaint = /.test(l)).join('\n');
  const pair = new RegExp(`['"]?${def[1]}['"]?\\s*[:=]\\s*['"]?${def[2]}\\b`);
  const hit = rest.split('\n').filter((l) => pair.test(l) && !/^\s*\/\//.test(l));
  assert.deepEqual(hit, [], `aks.bicep transcribes the ${def[1]}=${def[2]} label instead of reading enginesLabel`);
});

test('every boundary health-params file sets the engines pool bounds (cloud-parity; GCC-High is supported-in-code, never exercised)', () => {
  for (const f of ['commercial', 'gcc-high', 'il5', 'dod']) {
    const src = read(`${B}health-params/${f}-health.bicepparam`);
    const mn = /^\s*enginesPoolMin: (\d+)$/m.exec(src);
    const mx = /^\s*enginesPoolMax: (\d+)$/m.exec(src);
    assert.ok(mn && mx, `${f}-health.bicepparam has no enginesPoolMin/enginesPoolMax`);
    assert.ok(+mn[1] >= 1 && +mx[1] > +mn[1], `${f}: min ${mn[1]} / max ${mx[1]}`);
  }
});

test('the stamp reads the overrides and health.bicep forwards both bounds and both placement facts', () => {
  assert.match(stamp, /enginesPool: enginesPoolShape/);
  assert.match(stamp, /aksEnginesNodeLabel: aks\.outputs\.enginesNodeLabel/);
  assert.match(stamp, /aksEnginesNodeTaint: aks\.outputs\.enginesNodeTaint/);
  assert.match(health, /enginesPoolMin: int\(healthConfig\.\?enginesPoolMin \?\? -1\)/);
  assert.match(health, /enginesPoolMax: int\(healthConfig\.\?enginesPoolMax \?\? -1\)/);
  assert.match(health, /engineNodeLabel: healthStamp!\.outputs\.stamp\.aksEnginesNodeLabel/);
  assert.match(health, /engineNodeTaint: healthStamp!\.outputs\.stamp\.aksEnginesNodeTaint/);
});

test('the env names control-plane.bicep emits are the ones the service reads (lifted from engine-placement.ts)', () => {
  const label = /ENGINE_NODE_LABEL_ENV = '([A-Z_]+)'/.exec(placementTs)?.[1];
  const taint = /ENGINE_NODE_TAINT_ENV = '([A-Z_]+)'/.exec(placementTs)?.[1];
  assert.ok(label && taint, 'env names not found in engine-placement.ts');
  assert.ok(cp.includes(`{ name: '${label}', value: engineNodeLabel }`), `control-plane.bicep does not emit ${label}`);
  assert.ok(cp.includes(`{ name: '${taint}', value: engineNodeTaint }`), `control-plane.bicep does not emit ${taint}`);
  // Absent pool => absent env (a selector for a label no node carries would leave every engine Pending).
  assert.match(cp, /empty\(engineNodeLabel\) \? \[\]/);
});

// #5627 (second defect): ARM rejects "a new agent pool" inside a managed-cluster PUT on an EXISTING cluster (deploy-health 47206871300).
// Breaking values: `engines` back inside agentPoolProfiles -> the two inline tests go RED; `egress` or `system` removed from the inline list
// -> the pin goes RED (ARM would try to delete a live pool); the child resource loses `if (hasEngines)` / `parent: aks` -> the child test goes RED.
test('agentPoolProfiles is EXACTLY [system, egress]: the pools live clusters already carry inline, and nothing new', () => {
  const m = /^    agentPoolProfiles: \[([^\]]*)\]$/m.exec(aks);
  assert.ok(m, 'agentPoolProfiles must be a literal list of the two pre-existing inline profiles (no concat, no conditional pool)');
  assert.deepEqual(m[1].split(',').map((x) => x.trim()), ['systemPoolProfile', 'egressPoolProfile']);
  assert.match(aks, /^var systemPoolProfile = \{\n  name: 'system'/m);
  assert.match(aks, /^var egressPoolProfile = \{\n  name: 'egress'/m);
});

test('engines is NOT declared inline anywhere in aks.bicep', () => {
  assert.doesNotMatch(aks, /enginesPoolProfile/, 'a var feeding agentPoolProfiles is back');
  assert.doesNotMatch(aks, /name: 'engines'\n\s+mode: 'User'/, 'an inline profile literal for engines is back');
  // Positive pair: the pool is still declared, as the child resource.
  assert.match(aks, /resource enginesAgentPool 'Microsoft\.ContainerService\/managedClusters\/agentPools@[\d-]+'/);
});

test('the engines child agentPool has parent aks, the hasEngines condition, mode User, autoscale bounds, and the lifted label and taint', () => {
  const m = /resource enginesAgentPool '[^']+' = if \(hasEngines\) \{\n([\s\S]*?)\n\}\n/.exec(aks);
  assert.ok(m, 'engines child resource with `if (hasEngines)` not found');
  const b = m[1];
  assert.match(b, /^  parent: aks$/m);
  assert.match(b, /^  name: 'engines'$/m);
  assert.match(b, /mode: 'User'/);
  assert.match(b, /enableAutoScaling: true/);
  for (const k of ['vmSize', 'count', 'minCount', 'maxCount']) assert.match(b, new RegExp(`${k}: enginesPool\\.${k}\\b`), k);
  assert.match(b, /nodeLabels: \{ '\$\{enginesLabel\.key\}': enginesLabel\.value \}/);
  assert.match(b, /nodeTaints: isolateEnginesPool \? /);
});
