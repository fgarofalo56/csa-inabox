/**
 * check-airflow-pg-private: mutation-proven (assertion-design.md).
 *
 * Every mutation is applied to an IN-MEMORY COPY of the real bicep (read from the
 * tracked tree, never written back), and must flip exactly the named rule from
 * clean to red. The positive control comes first: the unmutated tree is clean, so
 * a guard that always reports red (cannot pass) is caught too.
 *
 * Run: node --test scripts/ci/__tests__/airflow-pg-private.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../check-airflow-pg-private.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SRC = {
  main: read('platform/fiab/bicep/modules/admin-plane/main.bicep'),
  airflow: read('platform/fiab/bicep/modules/admin-plane/airflow.bicep'),
  weave: read('platform/fiab/bicep/modules/landing-zone/postgres-weave.bicep'),
  ducklake: read('platform/fiab/bicep/modules/data-plane/ducklake-catalog-postgres.bicep'),
  zone: read('platform/fiab/bicep/modules/admin-plane/postgres-private-zone.bicep'),
};

/** Replace `from` with `to` in one file; fail loudly if the anchor is absent so a
 *  drifted anchor cannot turn the mutation into a no-op (could-not-fail). */
function mutate(file, from, to) {
  assert.ok(SRC[file].includes(from), `mutation anchor missing in ${file}: ${from}`);
  return { ...SRC, [file]: SRC[file].replace(from, to) };
}
const rules = (files) => check(files).map((x) => x.split(' ')[0]);

test('positive control: the tracked tree is clean', () => {
  assert.deepEqual(check(SRC), []);
});

test('password regains the per-deploy seed -> R1 red', () => {
  const f = mutate('main', "uniqueString(loomInternalToken, 'loom-airflow-admin-v1')", "uniqueString(loomGeneratedSecretSeed, 'loom-airflow-admin-v1')");
  assert.ok(rules(f).includes('R1'), check(f).join('\n'));
});

test('password adds a newGuid() input -> R1 red', () => {
  const f = mutate('main', "uniqueString(loomInternalToken, 'loom-airflow-admin-v1')", "uniqueString(loomInternalToken, newGuid())");
  assert.ok(rules(f).includes('R1'), check(f).join('\n'));
});

test('airflow module reverts to public access -> R2 red', () => {
  const anchor = 'privateEndpointsEnabled: true\n    postgresPrivateDnsZoneId: postgresPrivateDnsZoneId\n  }\n  // Storage-write chain';
  const f = mutate('main', anchor, anchor.replace('true', 'false'));
  assert.ok(rules(f).includes('R2'), check(f).join('\n'));
});

test('weave module reverts to public access -> R2 red', () => {
  const anchor = 'privateEndpointsEnabled: true\n    privateEndpointSubnetId: network.outputs.privateEndpointsSubnetId';
  const f = mutate('main', anchor, anchor.replace('true', 'false'));
  assert.ok(rules(f).includes('R2'), check(f).join('\n'));
});

test('airflow server forced to publicNetworkAccess Enabled -> R3 red', () => {
  const f = mutate('airflow', 'publicNetworkAccess: effectivePublicNetworkAccess', "publicNetworkAccess: 'Enabled'");
  assert.ok(rules(f).includes('R3'), check(f).join('\n'));
});

test('weave server forced to publicNetworkAccess Enabled -> R3 red', () => {
  const f = mutate('weave', 'publicNetworkAccess: effectivePublicNetworkAccess', "publicNetworkAccess: 'Enabled'");
  assert.ok(rules(f).includes('R3'), check(f).join('\n'));
});

test('0.0.0.0 firewall rule made unconditional on weave -> R3 red', () => {
  const f = mutate('weave', "firewallRules@2024-08-01' = if (!privateEndpointsEnabled) {", "firewallRules@2024-08-01' = {");
  assert.ok(rules(f).includes('R3'), check(f).join('\n'));
});

test('0.0.0.0 firewall rule made unconditional on airflow -> R3 red', () => {
  const f = mutate('airflow', "firewallRules@2024-08-01' = if (!privateEndpointsEnabled) {", "firewallRules@2024-08-01' = {");
  assert.ok(rules(f).includes('R3'), check(f).join('\n'));
});

test('private endpoint removed from airflow -> R3 red', () => {
  const f = mutate('airflow', "groupIds: ['postgresqlServer']", "groupIds: ['other']");
  assert.ok(rules(f).includes('R3'), check(f).join('\n'));
});

test('airflow module takes the seed directly -> R4 red', () => {
  const f = mutate('airflow', "var credentialFingerprint = take(uniqueString(adminPassword,", "var credentialFingerprint = take(uniqueString(loomGeneratedSecretSeed,");
  assert.ok(rules(f).includes('R4'), check(f).join('\n'));
});

test('fingerprint env dropped (revision no longer forced) -> R4 red', () => {
  const f = mutate('airflow', "{ name: 'LOOM_PG_CREDENTIAL_FINGERPRINT', value: credentialFingerprint }", '');
  assert.ok(rules(f).includes('R4'), check(f).join('\n'));
});

test('fingerprint no longer keyed with the secret -> R4 red', () => {
  const f = mutate('airflow', 'uniqueString(adminPassword, webserverSecretKey,', 'uniqueString(adminPassword,');
  assert.ok(rules(f).includes('R4'), check(f).join('\n'));
});

test('zone module suffix drifts from ducklake -> R5 red', () => {
  const f = mutate('zone', "'.database.azure.com'", "'.postgres.database.azure.com'");
  assert.ok(rules(f).includes('R5'), check(f).join('\n'));
});

test('zone module zone name drifts -> R5 red', () => {
  const f = mutate('zone', "name: 'privatelink.postgres${pgHostSuffix}'", "name: 'privatelink.pg${pgHostSuffix}'");
  assert.ok(rules(f).includes('R5'), check(f).join('\n'));
});

test('zone module link name drifts -> R5 red', () => {
  const f = mutate('zone', "name: 'link-${uniqueString(hubVnetId)}'", "name: 'hub-link'");
  assert.ok(rules(f).includes('R5'), check(f).join('\n'));
});

test('ducklake link name drifts -> R5 red', () => {
  const f = mutate('ducklake', "name: 'link-${uniqueString(vnetId)}'", "name: 'dl-${uniqueString(vnetId)}'");
  assert.ok(rules(f).includes('R5'), check(f).join('\n'));
});

test('fallback loses the !ducklakeCatalogActive condition -> R6 red', () => {
  const f = mutate('main', '(airflowHostActive || weavePgLocalActive) && !ducklakeCatalogActive', '(airflowHostActive || weavePgLocalActive)');
  assert.ok(rules(f).includes('R6'), check(f).join('\n'));
});

test('fallback module made unconditional -> R6 red', () => {
  const f = mutate('main', "'postgres-private-zone.bicep' = if (postgresZoneFallbackActive) {", "'postgres-private-zone.bicep' = {");
  assert.ok(rules(f).includes('R6'), check(f).join('\n'));
});

test('a comment cannot satisfy a rule: R1 text only in a comment -> still red', () => {
  const f = mutate('main', "var airflowAdminPassword = 'Af7${uniqueString(loomInternalToken, 'loom-airflow-admin-v1')}!Qz'",
    "var airflowAdminPassword = 'Af7${uniqueString(loomGeneratedSecretSeed, 'x')}!Qz' // loomInternalToken");
  assert.ok(rules(f).includes('R1'), check(f).join('\n'));
});
