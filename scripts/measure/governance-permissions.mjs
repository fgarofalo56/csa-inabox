#!/usr/bin/env node
/**
 * governance-permissions.mjs - read-back of the governance scan grants (W3).
 *
 *   node scripts/measure/governance-permissions.mjs --cloud commercial \
 *     --subscriptions <id[,id]> --purview-account <name> --console-principal <oid> \
 *     --storage-accounts <name[,name]> --adx-clusters <name[,name]>
 *   node scripts/measure/governance-permissions.mjs --fixture <file.json>   # offline / sandbox
 *
 * Reads back the role assignments DESIGN s5.6 says are deployed as infrastructure
 * (modules/admin-plane/purview-scan-grants.bicep + the bootstrap grant step):
 *
 *   Purview account MSI  -> Storage Blob Data Reader on each lake storage account
 *   Purview account MSI  -> AllDatabasesViewer principal assignment on each ADX cluster
 *   Console UAMI         -> Reader on each storage account and ADX cluster
 *
 * Exit codes (fail closed, scripts/measure/README.md R1/R4/R5):
 *   0  every expected assignment exists at its exact scope
 *   1  at least one is missing; each is printed as MISSING with principal, role and scope
 *   2  the answer could not be established (unreadable, no principal, nothing to check).
 *      A read that failed is never reported as "present" or as "missing".
 *
 * Scope is compared EXACTLY (case-insensitive). An assignment at a parent scope does
 * not satisfy an account-scope expectation: the grant model is account scope, because
 * RG scope would widen the Purview MSI beyond Loom storage (DESIGN s5.6).
 *
 * Synapse SQL contained users and Azure SQL users are T-SQL state, not ARM state, and
 * are NOT read here; the bootstrap step logs them as it grants them.
 */
import { readFileSync } from 'node:fs';
import { az as azJson, MeasurementError } from './measure.mjs';

export const ROLE = Object.freeze({
  STORAGE_BLOB_DATA_READER: { name: 'Storage Blob Data Reader', id: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1' },
  READER: { name: 'Reader', id: 'acdd72a7-3385-48ef-bd42-f606fba81ae7' },
});
export const KUSTO_ROLE = 'AllDatabasesViewer';
const KUSTO_API = '2024-04-13';

const ARM_HOST = Object.freeze({
  commercial: 'https://management.azure.com',
  gcc: 'https://management.azure.com',
  'gcc-high': 'https://management.usgovcloudapi.net',
  il5: 'https://management.usgovcloudapi.net',
  dod: 'https://management.usgovcloudapi.net',
});
const AZ_CLOUD = Object.freeze({
  commercial: 'AzureCloud', gcc: 'AzureCloud', 'gcc-high': 'AzureUSGovernment', il5: 'AzureUSGovernment', dod: 'AzureUSGovernment',
});

const norm = (s) => String(s ?? '').trim().replace(/\/+$/, '').toLowerCase();

/**
 * The set of assignments that must exist. Pure.
 * @returns {{label:string, principalId:string, role:string, roleId:string|null, scope:string, plane:'arm'|'kusto'}[]}
 */
export function expectedAssignments({ purviewPrincipalId, consolePrincipalId, storageIds = [], adxIds = [] }) {
  const out = [];
  for (const scope of storageIds) {
    if (purviewPrincipalId) out.push({ label: 'purview-msi', principalId: purviewPrincipalId, role: ROLE.STORAGE_BLOB_DATA_READER.name, roleId: ROLE.STORAGE_BLOB_DATA_READER.id, scope, plane: 'arm' });
    if (consolePrincipalId) out.push({ label: 'console-uami', principalId: consolePrincipalId, role: ROLE.READER.name, roleId: ROLE.READER.id, scope, plane: 'arm' });
  }
  for (const scope of adxIds) {
    if (purviewPrincipalId) out.push({ label: 'purview-msi', principalId: purviewPrincipalId, role: KUSTO_ROLE, roleId: null, scope, plane: 'kusto' });
    if (consolePrincipalId) out.push({ label: 'console-uami', principalId: consolePrincipalId, role: ROLE.READER.name, roleId: ROLE.READER.id, scope, plane: 'arm' });
  }
  return out;
}

/** Does one actual ARM role assignment satisfy one expectation? Pure. */
export function armMatches(exp, a) {
  if (norm(a.principalId) !== norm(exp.principalId)) return false;
  if (norm(a.scope) !== norm(exp.scope)) return false;
  const byName = norm(a.roleDefinitionName) === norm(exp.role);
  const byId = exp.roleId && norm(a.roleDefinitionId).endsWith(`/${exp.roleId}`);
  return Boolean(byName || byId);
}

/** Does one actual Kusto principalAssignment satisfy one expectation? Pure. */
export function kustoMatches(exp, a) {
  const pid = a.properties?.principalId ?? a.principalId;
  const role = a.properties?.role ?? a.role;
  return norm(pid) === norm(exp.principalId) && norm(role) === norm(exp.role);
}

/**
 * Read back every expectation through the injected readers.
 * @param {ReturnType<typeof expectedAssignments>} expected
 * @param {{arm:(principalId:string, scope:string)=>object[], kusto:(clusterId:string)=>object[]}} readers
 */
export function readBack(expected, readers) {
  const results = expected.map((exp) => {
    const actual = exp.plane === 'kusto' ? readers.kusto(exp.scope) : readers.arm(exp.principalId, exp.scope);
    if (!Array.isArray(actual)) {
      throw new MeasurementError(`reader for ${exp.plane} ${exp.scope} returned a non-array: that is UNKNOWN, not "no assignments"`);
    }
    const match = exp.plane === 'kusto' ? kustoMatches : armMatches;
    return { ...exp, present: actual.some((a) => match(exp, a)) };
  });
  return { results, missing: results.filter((r) => !r.present), present: results.filter((r) => r.present) };
}

/** Render one line per expectation; a missing one names principal, role and scope. Pure. */
export function render({ results }) {
  return results.map((r) => `${r.present ? 'OK     ' : 'MISSING'} ${r.label} (${r.principalId}) ${r.role} @ ${r.scope}`).join('\n');
}

/** Exit code for a read-back. 2 for nothing-to-check so an empty expectation list cannot pass. Pure. */
export function exitCodeFor(rb) {
  if (rb.results.length === 0) return 2;
  return rb.missing.length > 0 ? 1 : 0;
}

/** Offline readers over a fixture object (sandbox use and tests). */
export function fixtureReaders(fx) {
  const armList = fx.armAssignments ?? [];
  const kusto = fx.kustoAssignments ?? {};
  return {
    arm: (principalId, scope) => armList.filter((a) => norm(a.principalId) === norm(principalId) && norm(a.scope) === norm(scope)),
    kusto: (clusterId) => {
      const key = Object.keys(kusto).find((k) => norm(k) === norm(clusterId));
      if (key === undefined) throw new MeasurementError(`fixture has no kustoAssignments entry for ${clusterId}: UNKNOWN, not empty`);
      return kusto[key];
    },
  };
}

/** Live readers over az (GET/list only). */
export function liveReaders(cloud, azFn = azJson) {
  const host = ARM_HOST[cloud];
  return {
    arm: (principalId, scope) => azFn(['role', 'assignment', 'list', '--assignee', principalId, '--scope', scope]),
    kusto: (clusterId) => {
      const r = azFn(['rest', '--method', 'get', '--url', `${host}${clusterId}/principalAssignments?api-version=${KUSTO_API}`]);
      if (!Array.isArray(r?.value)) throw new MeasurementError(`principalAssignments for ${clusterId} had no value[] array: UNKNOWN, not empty`);
      return r.value;
    },
  };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
  return o;
}

const csv = (s) => [...new Set(String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean))];

/** Resolve a named resource id inside the given subscriptions. Throws unless exactly one matches. */
function resolveId(azFn, subs, type, name) {
  const hits = [];
  for (const s of subs) {
    const found = azFn(['resource', 'list', '--subscription', s, '--resource-type', type, '--query', `[?name=='${name.replace(/'/g, '')}'].id`]);
    hits.push(...found);
  }
  if (hits.length !== 1) throw new MeasurementError(`expected exactly one ${type} named ${name} in the given subscriptions, found ${hits.length}`);
  return hits[0];
}

export function main(o, azFn = azJson) {
  if (o.fixture) {
    const fx = JSON.parse(readFileSync(o.fixture, 'utf8'));
    const expected = expectedAssignments(fx);
    const rb = readBack(expected, fixtureReaders(fx));
    return { rb, exit: exitCodeFor(rb) };
  }
  const cloud = String(o.cloud || '').toLowerCase();
  if (!ARM_HOST[cloud]) throw new MeasurementError(`--cloud must be one of ${Object.keys(ARM_HOST).join(', ')}`);
  const active = azFn(['account', 'show', '--query', 'environmentName']);
  if (active !== AZ_CLOUD[cloud]) {
    throw new MeasurementError(`--cloud ${cloud} needs az cloud ${AZ_CLOUD[cloud]} but the active cloud is ${String(active)}; refusing before any read`);
  }
  const subs = csv(o.subscriptions);
  if (subs.length === 0) throw new MeasurementError('--subscriptions is required (the default az context may be the wrong tenant)');
  if (!o['purview-account']) throw new MeasurementError('--purview-account is required');
  const purviewId = resolveId(azFn, subs, 'Microsoft.Purview/accounts', o['purview-account']);
  const principal = azFn(['resource', 'show', '--ids', purviewId, '--query', 'identity.principalId']);
  if (!principal || typeof principal !== 'string') {
    throw new MeasurementError(`Purview account ${o['purview-account']} reports no system-assigned identity principal: nothing to read back`);
  }
  const storageIds = csv(o['storage-accounts']).map((n) => resolveId(azFn, subs, 'Microsoft.Storage/storageAccounts', n));
  const adxIds = csv(o['adx-clusters']).map((n) => resolveId(azFn, subs, 'Microsoft.Kusto/clusters', n));
  const expected = expectedAssignments({ purviewPrincipalId: principal, consolePrincipalId: o['console-principal'], storageIds, adxIds });
  const rb = readBack(expected, liveReaders(cloud, azFn));
  return { rb, exit: exitCodeFor(rb) };
}

if (process.argv[1]?.endsWith('governance-permissions.mjs')) {
  try {
    const { rb, exit } = main(parseArgs(process.argv.slice(2)));
    console.log(rb.results.length === 0 ? 'NOTHING TO CHECK: no principal or target was supplied, refusing to report success' : render(rb));
    console.log(`${rb.present.length}/${rb.results.length} expected assignments present, ${rb.missing.length} missing`);
    process.exit(exit);
  } catch (e) {
    console.error(`UNKNOWN: ${e.message}`);
    process.exit(2);
  }
}
