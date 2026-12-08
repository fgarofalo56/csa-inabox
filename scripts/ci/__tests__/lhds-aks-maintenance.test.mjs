/**
 * #5555: the health AKS cluster must carry the two managed-upgrade maintenance configurations, in EVERY boundary that deploys
 * platform/fiab/bicep/modules/health/aks.bicep. Without them `nodeOSUpgradeChannel: NodeImage` + `upgradeChannel: patch` drain and reboot
 * nodes at any time (kill-criterion run 47909696490, 2026-12-07). Each assertion names the edit that breaks it.
 *
 * Run: node --test scripts/ci/__tests__/lhds-aks-maintenance.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const bicep = readFileSync(new URL('../../../platform/fiab/bicep/modules/health/aks.bicep', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const block = (name) => {
  const m = new RegExp(`resource ${name} '([^']+)' = \\{\\n([\\s\\S]*?)\\n\\}`).exec(bicep);
  assert.ok(m, `resource ${name} is missing from aks.bicep`);
  return { type: m[1], body: m[2] };
};

test('both managed-upgrade schedules exist with the service-fixed names, as children of the cluster (renaming either one creates a config AKS ignores)', () => {
  const a = block('autoUpgradeWindow'); const n = block('nodeOsUpgradeWindow');
  assert.match(a.type, /^Microsoft\.ContainerService\/managedClusters\/maintenanceConfigurations@2025-04-01$/);
  assert.equal(n.type, a.type);
  assert.match(a.body, /name: 'aksManagedAutoUpgradeSchedule'/);
  assert.match(n.body, /name: 'aksManagedNodeOSUpgradeSchedule'/);
  for (const b of [a.body, n.body]) assert.match(b, /parent: aks\b/);
});

test('the default window is weekly Sunday 06:00 UTC for 4 h, and the params it reads are the ones declared', () => {
  const p = /param maintenanceWindow object = \{\n([\s\S]*?)\n\}/.exec(bicep);
  assert.ok(p, 'param maintenanceWindow is missing');
  assert.match(p[1], /dayOfWeek: 'Sunday'/); assert.match(p[1], /startTime: '06:00'/); assert.match(p[1], /durationHours: 4\b/); assert.match(p[1], /utcOffset: '\+00:00'/);
  const v = /var windowProps = \{\n([\s\S]*?)\n\}\n/.exec(bicep);
  assert.ok(v, 'var windowProps is missing');
  for (const f of ['schedule: { weekly: { intervalWeeks: 1, dayOfWeek: maintenanceWindow.dayOfWeek } }', 'durationHours: maintenanceWindow.durationHours', 'utcOffset: maintenanceWindow.utcOffset', 'startTime: maintenanceWindow.startTime']) assert.ok(v[1].includes(f), `windowProps no longer carries: ${f}`);
});

test('the windows are NOT conditional on the boundary (a `= if (...)` or an isGov branch would give Commercial a window and Gov none)', () => {
  for (const n of ['autoUpgradeWindow', 'nodeOsUpgradeWindow']) assert.doesNotMatch(bicep, new RegExp(`resource ${n} '[^']+' = if`), `${n} must deploy in every boundary`);
  assert.doesNotMatch(/var windowProps = \{[\s\S]*?\n\}\n/.exec(bicep)?.[0] ?? '', /isGov|boundary/, 'windowProps must not branch on the boundary');
  assert.ok(/nodeOSUpgradeChannel: 'NodeImage'/.test(bicep), 'precondition: the channel the windows constrain is still configured; if it was removed this test can be retired');
});
