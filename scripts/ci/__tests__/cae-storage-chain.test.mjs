/**
 * cae-storage-chain.test.mjs — every managedEnvironments/storages write on the
 * Container Apps environment is ordered into ONE chain in the COMPILED template.
 *
 * Why: ARM writes unordered siblings in parallel, and the Container Apps RP
 * rejects concurrent storage writes on one environment with
 * ManagedEnvironmentStorageLockConflict (deploy-fiab-commercial run
 * 50188019698, Provision step). Chain, in compiled-template terms:
 *   mcpEnvStorage | mcpEnvStorageKeyAuth  (admin-plane/main.bicep)
 *     -> airflow module: dags storage -> logs storage (airflow.bicep)
 *     -> loomUnity module (compute/loom-unity-app.bicep)
 *     -> redisOss module  (shared/redis-oss-aca.bicep)
 *
 * Run: node --test scripts/ci/__tests__/cae-storage-chain.test.mjs
 *
 * What would break each assertion: removing `dagsCaeStorage` from the logs
 * storage dependsOn (or the KeyAuth twin), or removing `mcpEnvStorage*` from
 * the airflow module, `airflow` from loomUnity, or `loomUnity` from redisOss.
 * Verified RED against origin/main's compiled template (none of those edges
 * existed there).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const TEMPLATE = path.join(ROOT, 'apps/fiab-console/deploy-templates/main.json');
const STORAGES = 'Microsoft.App/managedEnvironments/storages';

const main = JSON.parse(fs.readFileSync(TEMPLATE, 'utf8'));

function asMap(resources) {
  return Array.isArray(resources)
    ? Object.fromEntries(resources.map((r, i) => [r.name ?? String(i), r]))
    : resources;
}

const adminPlane = asMap(main.resources).adminPlane;
const adminRes = asMap(adminPlane.properties.template.resources);

/** All storages resources in a nested template, keyed by symbolic name. */
function storagesIn(template) {
  const res = template.resources;
  const list = Array.isArray(res) ? res : Object.values(res);
  return list.filter((r) => r.type === STORAGES).map((r) => [r.name, r]);
}

/** Does `resource` depend on a sibling whose symbolic name is `dep`? */
const dependsOn = (resource, dep) => (resource.dependsOn ?? []).includes(dep);

/** The depended-on name inside a resourceId-style string, e.g. "...,'dagsStorageLink')]". */
const mentions = (resource, token) =>
  (resource.dependsOn ?? []).some((d) => d.includes(token));

test('the MCP storage (both auth branches) and the airflow/loomUnity/redisOss modules exist as storages writers', () => {
  // Positive control: an empty collection would make every chain assertion vacuous.
  assert.ok(adminRes.mcpEnvStorage && adminRes.mcpEnvStorageKeyAuth, 'mcp storages missing');
  assert.equal(storagesIn(adminRes.airflow.properties.template).length, 4);
  assert.equal(storagesIn(adminRes.loomUnity.properties.template).length, 1);
  assert.equal(storagesIn(adminRes.redisOss.properties.template).length, 1);
});

test('airflow: logs storage is ordered after dags storage, in BOTH auth branches', () => {
  const entries = storagesIn(adminRes.airflow.properties.template);
  const logs = entries.filter(([, r]) => String(r.name).includes('logsStorageLink'));
  assert.equal(logs.length, 2, 'expected the identity and key-auth logs storages');
  for (const [, r] of logs) {
    assert.ok(mentions(r, 'dagsStorageLink'), `logs storage lacks a dags dependsOn: ${JSON.stringify(r.dependsOn)}`);
  }
});

test('modules are chained: mcp storage -> airflow -> loomUnity -> redisOss', () => {
  assert.ok(dependsOn(adminRes.airflow, 'mcpEnvStorage'), 'airflow must wait for mcpEnvStorage');
  assert.ok(dependsOn(adminRes.airflow, 'mcpEnvStorageKeyAuth'), 'airflow must wait for mcpEnvStorageKeyAuth');
  assert.ok(dependsOn(adminRes.loomUnity, 'airflow'), 'loomUnity must wait for airflow');
  assert.ok(dependsOn(adminRes.redisOss, 'loomUnity'), 'redisOss must wait for loomUnity');
});
