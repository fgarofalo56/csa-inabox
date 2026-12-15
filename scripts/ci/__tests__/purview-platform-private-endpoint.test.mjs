/**
 * Purview `platform` private endpoint (#5766).
 *
 * Defect: catalog.bicep created only the `account` and `portal` endpoints, which serve the classic portal. The new
 * portal (purview.microsoft.com) needs `platform` on privatelink.purview-service.microsoft.com, so it showed "Apps
 * protected by private endpoint" on every page, even from the hub VNet.
 *
 * The hazard this pins: an EMPTY linked zone shadows a tenant's real Purview API host. So the zone must exist only
 * together with the endpoint, never in network.bicep's unconditional dnsZones array, and must be linked last.
 *
 * Method: compile the bicep and read the ARM (a missing `az` FAILS the suite). This proves the template's shape, not a
 * live deploy.
 *
 * Run: node --test scripts/ci/__tests__/purview-platform-private-endpoint.test.mjs
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ADMIN = 'platform/fiab/bicep/modules/admin-plane';
const ZONE = 'privatelink.purview-service.microsoft.com';
const tmp = mkdtempSync(join(tmpdir(), 'purview-platform-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function compile(rel) {
  const outFile = join(tmp, rel.replace(/[\\/]/g, '_') + '.json');
  const r = spawnSync('az', ['bicep', 'build', '--file', resolve(root, rel), '--outfile', outFile], { encoding: 'utf8', shell: process.platform === 'win32' });
  assert.equal(r.status, 0, `az bicep build ${rel} failed (guard cannot run): ${r.stderr}`);
  return JSON.parse(readFileSync(outFile, 'utf8'));
}
const resourcesOf = (arm) => (Array.isArray(arm.resources) ? arm.resources : Object.values(arm.resources));

const catalog = compile(`${ADMIN}/catalog.bicep`);
const network = compile(`${ADMIN}/network.bicep`);
const all = resourcesOf(catalog);
const groupOf = (r) => r.properties?.privateLinkServiceConnections?.[0]?.properties?.groupIds?.[0];
const endpoints = all.filter((r) => r.type === 'Microsoft.Network/privateEndpoints');
const platform = endpoints.find((r) => groupOf(r) === 'platform');
const zone = all.find((r) => r.type === 'Microsoft.Network/privateDnsZones' && r.name === ZONE);
const link = all.find((r) => r.type === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks' && r.name === `[format('{0}/{1}', '${ZONE}', 'link-hub')]`);
const ZONE_ID = `[resourceId('Microsoft.Network/privateDnsZones', '${ZONE}')]`;
const zoneGroup = all.find((r) => r.type.endsWith('/privateDnsZoneGroups') && r.properties.privateDnsZoneConfigs.some((c) => c.properties.privateDnsZoneId === ZONE_ID));

test('all three Purview group ids have an endpoint', () => {
  assert.deepEqual(endpoints.map(groupOf).sort(), ['account', 'platform', 'portal']);
});

test('zone, zone group and link share the endpoint condition', () => {
  assert.ok(platform && zone && link && zoneGroup, 'platform endpoint, zone, zone group and link must all exist');
  assert.ok(platform.condition, 'the platform endpoint must be conditional');
  for (const r of [zone, zoneGroup, link]) assert.equal(r.condition, platform.condition, `${r.type} has a different condition`);
});

test('the condition needs a Loom-deployed account, the Commercial boundary, the subnet and the VNet', () => {
  const text = catalog.variables?.purviewPlatformPeEnabled ?? platform.condition;
  for (const part of ["parameters('purviewEnabled')", "'Commercial'", "parameters('privateEndpointSubnetId')", "parameters('hubVnetId')"]) {
    assert.ok(text.includes(part), `condition is missing ${part}: ${text}`);
  }
});

test('the zone is linked only after the zone group has written its records', () => {
  assert.ok((link.dependsOn ?? []).some((d) => d.includes('privateDnsZoneGroups')), 'link must depend on the platform zone group');
});

test('the platform endpoint waits for the other two endpoints in the shared subnet', () => {
  const deps = (platform.dependsOn ?? []).join(' ');
  assert.match(deps, /-account/);
  assert.match(deps, /-portal/);
});

test('network.bicep does not create the zone unconditionally', () => {
  const zones = network.variables.dnsZones;
  assert.ok(zones.length > 20, 'dnsZones moved or was renamed: this check would pass without looking at anything');
  const named = resourcesOf(network).filter((r) => r.type === 'Microsoft.Network/privateDnsZones').map((r) => r.name);
  assert.equal([...zones, ...named].filter((z) => z === ZONE).length, 0, `${ZONE} must not be in network.bicep: an empty linked zone shadows a reused tenant Purview`);
});

test('main.bicep passes the hub VNet, or the endpoint would silently never deploy', () => {
  const main = readFileSync(resolve(root, `${ADMIN}/main.bicep`), 'utf8');
  assert.match(main, /hubVnetId: network\.outputs\.hubVnetId/);
});
