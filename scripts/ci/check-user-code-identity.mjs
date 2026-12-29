#!/usr/bin/env node
/**
 * User code never runs as a platform identity, and no job keeps the deploy secret.
 *
 * Code in a container can use every managed identity attached to it. A service that
 * runs code written by a user must therefore have an identity of its own, never the
 * Console's and never one that reads the Loom key vault.
 *
 * Checks:
 *  1. Each service that runs user code gets exactly the identity named in USER_CODE.
 *  2. The Console identity is given only to the modules in CONSOLE_IDENTITY_MODULES.
 *     A new module is refused until someone decides what code it runs.
 *  3. Only the secret-reader identity gets the key vault read grant, and wherever it is
 *     attached to third-party or user code its lifecycle is 'None'.
 *  5. The Console never holds Contributor: no template assigns it to the Console, Spark is
 *     submitted as uami-loom-spark, and the roles the Console may hand out exclude
 *     Contributor and Key Vault Secrets User.
 *  4. A script or workflow that puts the deploy secret or a deploy token in a Container Apps job deletes
 *     that job from an EXIT trap.
 *
 * Usage: node scripts/ci/check-user-code-identity.mjs [repoRoot]
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = 'platform/fiab/bicep/modules/admin-plane/main.bicep';

/** module symbol in main.bicep -> the identity.bicep output prefix it must use. */
export const USER_CODE = {
  udfRuntime: 'uamiFunctions',
  dbtRunner: 'uamiRunner',
  transformRunner: 'uamiRunner',
  airflow: 'uamiAirflow',
  duckdbTier: 'uamiQuery',
};

/** Modules that may receive the Console identity: each runs only code from this repo. */
export const CONSOLE_IDENTITY_MODULES = new Set(JSON.parse(readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'console-identity-modules.json'), 'utf8')).modules);

const code = (s) => s.replace(/\r\n/g, '\n').replace(/^\s*\/\/.*$/gm, '');

/** [{symbol, body}] of every module declaration. */
export function modulesOf(bicep) {
  const s = code(bicep);
  const out = [];
  for (const m of s.matchAll(/^module (\w+) /gm)) {
    const end = s.indexOf('\n}', m.index);
    out.push({ symbol: m[1], body: s.slice(m.index, end) });
  }
  return out;
}

export function checkMain(bicep, allowed = CONSOLE_IDENTITY_MODULES) {
  const bad = [];
  const mods = modulesOf(bicep);
  for (const [sym, id] of Object.entries(USER_CODE)) {
    const m = mods.find((x) => x.symbol === sym);
    if (!m) { bad.push(`${sym}: module not found in main.bicep. If it was renamed, update USER_CODE.`); continue; }
    const used = [...m.body.matchAll(/uami(?:Resource)?Id: identity\.outputs\.(\w+?)Id\b/g)].map((x) => x[1]);
    if (used.length !== 1 || used[0] !== id) bad.push(`${sym} runs user code and must run as ${id}, not ${used.join(', ') || 'an unknown identity'}.`);
    if (/uamiConsole/.test(m.body)) bad.push(`${sym} runs user code and must not receive the Console identity.`);
  }
  for (const m of mods) {
    if (/identity\.outputs\.uamiConsoleId\b/.test(m.body) && !allowed.has(m.symbol)) {
      bad.push(`${m.symbol} receives the Console identity. If it runs only code from this repo, add it to console-identity-modules.json; else give it its own identity.`);
    }
  }
  const kv = mods.find((m) => /^module keyvault /.test(m.body));
  if (!kv || !/secretReaderPrincipalId: identity\.outputs\.uamiSecretReaderPrincipalId/.test(kv.body)) bad.push('keyvault: the read grant must go to uamiSecretReader.');
  return bad;
}

/** The files that attach the secret reader to third-party or user code. */
export const LIFECYCLE_SITES = {
  'platform/fiab/bicep/modules/admin-plane/mcp-catalog-app.bicep': /identitySettings: \[\s*\{ identity: mcpUamiId, lifecycle: 'None' \}/,
  'apps/fiab-console/lib/azure/container-apps-arm-client.ts': /identitySettings: \[\{ identity: opts\.uamiId, lifecycle: 'None' \}\]/,
  'apps/fiab-console/lib/azure/loom-apps-runtime-templates.ts': /identitySettings: \[\{ identity: opts\.secretReaderUamiId, lifecycle: 'None' \}\]/,
};

const CONTRIBUTOR = 'b24988ac-6180-42a0-ab88-20f7382dd24c';
const KV_SECRETS_USER = '4633458b-17de-408a-b874-0445c86b69e6';
const ADMIN = 'platform/fiab/bicep/modules/admin-plane/';

/** Problems with what the Console itself may do. `read(path)` returns a file's text. */
export function checkConsolePower(read) {
  const bad = [];
  const root = code(read('platform/fiab/bicep/main.bicep'));
  for (const m of root.matchAll(/^module (\w+) 'modules\/admin-plane\/setup-orchestrator-rbac\.bicep'/gm)) {
    const body = root.slice(m.index, root.indexOf('\n}', m.index));
    if (!/orchestratorPrincipalId: topology == 'tenant' \? adminPlane!\.outputs\.setupOrchestratorPrincipalId : ''/.test(body)) {
      bad.push(`${m[1]}: subscription Contributor is for the setup service only, never for the Console.`);
    }
  }
  const role = code(read(`${ADMIN}console-operator-role.bicep`));
  for (const a of ['*/listKeys/action', '*/listSecrets/action', '*/listConnectionStrings/action', '*/listAdminKeys/action', '*/listQueryKeys/action', '*/listAuthKeys/action', '*/readonlykeys/action', '*/regenerateKeys/action', 'Microsoft.Authorization/*/Write', 'Microsoft.ManagedIdentity/userAssignedIdentities/assign/action', 'Microsoft.App/containerApps/getAuthToken/action', 'Microsoft.KeyVault/vaults/write']) {
    if (!role.includes(`'${a}'`)) bad.push(`console-operator-role.bicep no longer excludes ${a}.`);
  }
  for (const f of ['workspace-rbac.bicep', 'sql-database-share-rbac.bicep', 'app-resources-rbac.bicep', '../landing-zone/storage-rbac-admin.bicep']) {
    const s = code(read(ADMIN + f));
    if (s.includes(CONTRIBUTOR) || s.includes(KV_SECRETS_USER)) bad.push(`${f}: the Console may not hand out Contributor or Key Vault Secrets User.`);
    if (!/condition: /.test(s)) bad.push(`${f}: the right to assign roles must carry a condition.`);
  }
  const livy = read('apps/fiab-console/lib/azure/synapse-livy-client.ts');
  if (!/const credential = sparkCredential;/.test(livy)) bad.push('synapse-livy-client.ts: Spark must be submitted with sparkCredential.');
  const dev = read('apps/fiab-console/lib/azure/synapse-dev-client.ts');
  if (!/path\.startsWith\('\/livyApi\/'\) \? sparkCredential : credential/.test(dev)) bad.push('synapse-dev-client.ts: Livy calls must use sparkCredential.');
  const aml = read('apps/fiab-console/lib/azure/aml-spark-client.ts');
  if (!/await sparkCredential\.getToken\(armScope\(\)\)/.test(aml)) bad.push('aml-spark-client.ts: jobs must be submitted with sparkCredential.');
  return bad;
}

/** The deploy secret, or a deploy access token, as the launchers name it in a job. */
const JOB_CREDENTIAL = /\bsp-secret\b|\baccess-token=\$DEPLOY_TOKEN\b/;

/** Does this shell or workflow text leave a job that holds the deploy secret? */
export function leavesDeploySecret(text) {
  const s = text.replace(/\r\n/g, '\n').replace(/^\s*#.*$/gm, '');
  const stores = JOB_CREDENTIAL.test(s) && /containerapp job (create|secret set)/.test(s);
  if (!stores) return false;
  const fn = s.match(/cleanup\(\) \{[\s\S]*?\n\s*\}/);
  return !(fn && /containerapp job delete/.test(fn[0]) && /trap cleanup EXIT/.test(s));
}

function walk(dir, ext, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '__tests__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out);
    else if (ext.test(e.name)) out.push(p);
  }
  return out;
}

export function run(root) {
  const read = (f) => readFileSync(path.join(root, f), 'utf8');
  const bad = [...checkMain(read(MAIN)), ...checkConsolePower(read)];
  for (const [f, re] of Object.entries(LIFECYCLE_SITES)) {
    if (!re.test(read(f).replace(/\r\n/g, '\n'))) bad.push(`${f}: the identity that reads the key vault must be attached with lifecycle 'None'.`);
  }
  const files = [...walk(path.join(root, 'scripts'), /\.sh$/), ...walk(path.join(root, '.github/workflows'), /\.ya?ml$/)];
  let holders = 0;
  for (const f of files) {
    const t = readFileSync(f, 'utf8');
    if (JOB_CREDENTIAL.test(t)) holders += 1;
    if (leavesDeploySecret(t)) bad.push(`${path.relative(root, f).replaceAll('\\', '/')}: puts the deploy secret in a job and does not delete the job from an EXIT trap.`);
  }
  if (!holders) bad.push('No file that stores the deploy secret in a job was found. If none is left, remove check 4.');
  return { bad, holders, files: files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
  const { bad, holders, files } = run(root);
  if (bad.length) {
    console.error(`user-code-identity: ${bad.length} problem(s)`);
    for (const b of bad) console.error(`  - ${b}`);
    process.exit(1);
  }
  console.log(`user-code-identity: OK. ${Object.keys(USER_CODE).length} services that run user code have their own identity; ${holders} of ${files} files store the deploy secret in a job and all delete it.`);
}
