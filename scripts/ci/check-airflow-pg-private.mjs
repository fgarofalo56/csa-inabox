#!/usr/bin/env node
/**
 * GUARDRAIL: the Airflow metadata DB and the Weave graph store stay private, and
 * the Airflow DB password stays stable across deploys.
 *
 * Two defects this pins:
 *  1. The Airflow Postgres password was derived from `loomGeneratedSecretSeed`,
 *     which defaults to newGuid() and is re-evaluated on every deployment. Each
 *     full deploy reset the server password while a loom-airflow revision that was
 *     not replaced kept the old value in its secret and retried it.
 *  2. Both Postgres servers were published with publicNetworkAccess Enabled, a
 *     password/Entra gate and the 0.0.0.0 Azure-services firewall rule.
 *
 * Rules (each reports the file and the rule id; comments are stripped first so a
 * comment cannot satisfy or trip a rule):
 *  R1 main.bicep: `airflowAdminPassword` and `airflowWebserverSecretKey` derive
 *     from loomInternalToken and never from loomGeneratedSecretSeed / newGuid.
 *  R2 main.bicep: the `airflow` and `weavePg` module calls pass
 *     `privateEndpointsEnabled: true` and a `postgresPrivateDnsZoneId`.
 *  R3 airflow.bicep + postgres-weave.bicep: publicNetworkAccess comes from
 *     `privateEndpointsEnabled ? 'Disabled' : 'Enabled'`, no literal 'Enabled',
 *     the 0.0.0.0 firewall rule is declared only `if (!privateEndpointsEnabled)`,
 *     and a postgresqlServer private endpoint exists.
 *  R4 airflow.bicep: no per-deploy input (newGuid / loomGeneratedSecretSeed), and
 *     the credential fingerprint env var is present, derived from adminPassword and
 *     keyed with webserverSecretKey (not checkable offline against a guess).
 *  R5 postgres-private-zone.bicep and ducklake-catalog-postgres.bicep derive the
 *     identical zone name (`privatelink.postgres${pgHostSuffix}` over the same
 *     suffix expression) and a `link-${uniqueString(` link name, so the fallback
 *     and the DuckLake store re-PUT one resource instead of colliding.
 *  R6 main.bicep: the zone fallback is declared only when DuckLake is not
 *     (`!ducklakeCatalogActive`) and the module call is conditional on it.
 *
 * Usage: node scripts/ci/check-airflow-pg-private.mjs [repoRoot]
 * Exit 0 clean, 1 violations, 2 unreadable input (fails closed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REL = {
  main: 'platform/fiab/bicep/modules/admin-plane/main.bicep',
  airflow: 'platform/fiab/bicep/modules/admin-plane/airflow.bicep',
  weave: 'platform/fiab/bicep/modules/landing-zone/postgres-weave.bicep',
  ducklake: 'platform/fiab/bicep/modules/data-plane/ducklake-catalog-postgres.bicep',
  zone: 'platform/fiab/bicep/modules/admin-plane/postgres-private-zone.bicep',
};

export function stripComments(src) {
  return src
    .split(/\r?\n/)
    .map((l) => l.replace(/(^|\s)\/\/.*$/, '$1'))
    .join('\n');
}

/** Body of `module <name> '...' = ... {` through its matching closing brace. */
function moduleBlock(src, name) {
  const m = new RegExp(`^module\\s+${name}\\s+'[^']+'\\s*=`, 'm').exec(src);
  if (!m) return null;
  const open = src.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(m.index, i + 1);
  }
  return null;
}

function varLine(src, name) {
  const m = new RegExp(`^var\\s+${name}\\s*=\\s*(.*)$`, 'm').exec(src);
  return m ? m[1] : null;
}

export function check(files) {
  const v = [];
  const main = stripComments(files.main);
  const airflow = stripComments(files.airflow);
  const weave = stripComments(files.weave);

  for (const name of ['airflowAdminPassword', 'airflowWebserverSecretKey']) {
    const expr = varLine(main, name);
    if (expr === null) v.push(`R1 main.bicep: var ${name} not found`);
    else {
      if (/loomGeneratedSecretSeed|newGuid/.test(expr)) v.push(`R1 main.bicep: ${name} derives from a per-deploy input: ${expr}`);
      if (!/loomInternalToken/.test(expr)) v.push(`R1 main.bicep: ${name} does not derive from loomInternalToken: ${expr}`);
    }
  }

  for (const name of ['airflow', 'weavePg']) {
    const blk = moduleBlock(main, name);
    if (!blk) v.push(`R2 main.bicep: module ${name} not found`);
    else {
      if (!/privateEndpointsEnabled:\s*true\b/.test(blk)) v.push(`R2 main.bicep: module ${name} does not pass privateEndpointsEnabled: true`);
      if (!/postgresPrivateDnsZoneId:\s*\S+/.test(blk)) v.push(`R2 main.bicep: module ${name} passes no postgresPrivateDnsZoneId`);
    }
  }

  for (const [label, src] of [['airflow.bicep', airflow], ['postgres-weave.bicep', weave]]) {
    if (!/var\s+effectivePublicNetworkAccess\s*=\s*privateEndpointsEnabled\s*\?\s*'Disabled'\s*:\s*'Enabled'/.test(src))
      v.push(`R3 ${label}: effectivePublicNetworkAccess is not privateEndpointsEnabled ? 'Disabled' : 'Enabled'`);
    if (!/publicNetworkAccess:\s*effectivePublicNetworkAccess\b/.test(src)) v.push(`R3 ${label}: server publicNetworkAccess is not effectivePublicNetworkAccess`);
    if (/publicNetworkAccess:\s*'Enabled'/.test(src)) v.push(`R3 ${label}: literal publicNetworkAccess: 'Enabled'`);
    const fw = /resource\s+\w+\s+'Microsoft\.DBforPostgreSQL\/flexibleServers\/firewallRules@[^']+'\s*=\s*([^{]*)\{/.exec(src);
    if (fw && !/if\s*\(\s*!privateEndpointsEnabled\s*\)/.test(fw[1])) v.push(`R3 ${label}: 0.0.0.0 firewall rule is not conditional on !privateEndpointsEnabled`);
    if (!/groupIds:\s*\[\s*'postgresqlServer'\s*\]/.test(src)) v.push(`R3 ${label}: no postgresqlServer private endpoint`);
  }

  if (/newGuid\s*\(|loomGeneratedSecretSeed/.test(airflow)) v.push('R4 airflow.bicep: references a per-deploy input (newGuid / loomGeneratedSecretSeed)');
  if (!/name:\s*'LOOM_PG_CREDENTIAL_FINGERPRINT'\s*,\s*value:\s*credentialFingerprint/.test(airflow)) v.push('R4 airflow.bicep: LOOM_PG_CREDENTIAL_FINGERPRINT env is missing');
  const fp = varLine(airflow, 'credentialFingerprint');
  if (fp === null || !/adminPassword/.test(fp)) v.push('R4 airflow.bicep: credentialFingerprint is not derived from adminPassword');
  if (fp !== null && !/webserverSecretKey/.test(fp)) v.push('R4 airflow.bicep: credentialFingerprint is not keyed with webserverSecretKey');

  // R5: the fallback zone must be the same resource the DuckLake module declares.
  const dl = stripComments(files.ducklake);
  const zn = stripComments(files.zone);
  const dlSql = varLine(dl, 'sqlHostSuffix');
  const dlSuffix = varLine(dl, 'pgHostSuffix');
  const znSuffix = varLine(zn, 'pgHostSuffix');
  const squash = (x) => x.replace(/\s+/g, '');
  if (dlSql === null || dlSuffix === null || znSuffix === null) v.push('R5 zone/ducklake: pgHostSuffix or sqlHostSuffix var not found');
  else if (squash(dlSuffix.split('sqlHostSuffix').join(dlSql)) !== squash(znSuffix))
    v.push(`R5 pgHostSuffix differs between ducklake (${dlSuffix}) and postgres-private-zone (${znSuffix})`);
  const ZONE = "'privatelink.postgres${pgHostSuffix}'";
  const dlZone = varLine(dl, 'privateDnsZoneName');
  const znZone = /resource\s+zone\s+'Microsoft\.Network\/privateDnsZones@[^']+'\s*=\s*\{\s*name:\s*('[^']*')/.exec(zn);
  if (dlZone === null || dlZone.trim() !== ZONE || !znZone || znZone[1] !== ZONE)
    v.push(`R5 zone name differs: ducklake ${dlZone} vs postgres-private-zone ${znZone && znZone[1]}`);
  const linkRe = /name:\s*'link-\$\{uniqueString\(/;
  if (!linkRe.test(dl) || !linkRe.test(zn)) v.push("R5 link name is not 'link-${uniqueString(' in both ducklake and postgres-private-zone");

  // R6: the fallback exists only when DuckLake does not own the zone.
  const fb = varLine(main, 'postgresZoneFallbackActive');
  if (fb === null || !/!\s*ducklakeCatalogActive/.test(fb)) v.push('R6 main.bicep: postgresZoneFallbackActive lacks !ducklakeCatalogActive');
  if (!/^module\s+postgresPrivateZoneFallback\s+'[^']+'\s*=\s*if\s*\(\s*postgresZoneFallbackActive\s*\)/m.test(main))
    v.push('R6 main.bicep: postgresPrivateZoneFallback module is not conditional on postgresZoneFallbackActive');
  return v;
}

export function run(root) {
  const files = {};
  for (const [k, rel] of Object.entries(REL)) {
    try {
      files[k] = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch (e) {
      console.error(`::error::cannot read ${rel}: ${e.message}`);
      return 2;
    }
  }
  const v = check(files);
  for (const x of v) console.error(`::error::${x}`);
  if (v.length === 0) console.log('check-airflow-pg-private: ok (6 rules, 5 files)');
  return v.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  process.exit(run(root));
}
