/**
 * LHDS DICOM engine delivery flag (#5555, W3-4).
 *
 * Contract (operator decision 2026-12-02): the control plane gets the three DICOM engine images (LOOM_HEALTH_CP_DICOM_IMAGE,
 * _DICOM_LDAP_IMAGE, _DICOM_GATEWAY_IMAGE, each name@sha256:<64 hex>) ONLY when healthConfig.dicomEngine is true (Commercial dev01
 * only; Gov is supported-in-code, never exercised, #5123). All three or none. Flag off renders exactly what a stamp without this
 * feature renders. deploy-health resolves + cosign-verifies the three digests only with the flag on and fails closed on any one.
 * The tenant version purge (365 d = the tamper-evidence window) is forced off by dicomImmutabilityOrLegalHold.
 *
 * Method, stated. The bicep CLI's `snapshot` command EVALUATES the template (parameters -> expressions -> predicted resources), so
 * these tests run the real template with real parameter files, not a transcription of its expressions. A missing bicep CLI FAILS
 * the suite. The workflow's dicomdigest step is EXECUTED under bash with stubbed resolver / lease / cosign.
 * LHDS_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/lhds-dicom-engine-flag.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = process.env.LHDS_REPO_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'lhds-dicomflag-'));
const posix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
const wf = readFileSync(resolve(root, '.github/workflows/deploy-health.yml'), 'utf8').replace(/\r\n/g, '\n');
const az = (args) => spawnSync('az', args, { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });

// ── a bicep CLI that evaluates ──────────────────────────────────────────────────
// `bicep snapshot` needs a recent CLI. Candidates, in order: the one on PATH (ubuntu-latest preinstalls bicep and `az` then USES it, so
// `az bicep install` leaves ~/.azure/bin empty: the CI failure this fixes), then ~/.azure/bin; the first that answers `snapshot --help`
// wins. If none does, install the pinned version through az (forcing az's own binary), and look again. Still none = the suite FAILS.
const BICEP_PIN = 'v0.47.16';
const exe = process.platform === 'win32' ? 'bicep.exe' : 'bicep';
const supportsSnapshot = (bin) => !!bin && spawnSync(bin, ['snapshot', '--help'], { encoding: 'utf8' }).status === 0;
const azBin = join(homedir(), '.azure', 'bin', exe);
const findBicep = () => [azBin, 'bicep'].find(supportsSnapshot);
let bicepBin = findBicep();
if (!bicepBin) {
  spawnSync('az', ['bicep', 'install', '--version', BICEP_PIN], { encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, AZURE_BICEP_USE_BINARY_FROM_PATH: 'false' } });
  bicepBin = findBicep();
}
assert.ok(bicepBin, `no bicep CLI with the \`snapshot\` command on PATH or at ${azBin}, and az bicep install ${BICEP_PIN} did not provide one: the suite cannot evaluate templates`);

const ZERO = '00000000-0000-0000-0000-000000000000';
const D_ARCHIVE = 'sha256:' + '3'.repeat(64);
const D_LDAP = 'sha256:' + '4'.repeat(64);
const D_GATEWAY = 'sha256:' + '5'.repeat(64);
const snapDir = join(root, 'temp', `lhds-dicom-flag-${process.pid}`);
mkdirSync(snapDir, { recursive: true });
let seq = 0;
process.on('exit', () => rmSync(snapDir, { recursive: true, force: true }));

/** Evaluates `usingFile` (repo-relative bicep) with `body` parameter lines. Returns { status, stderr, snapshot }. */
function snapshot(usingFile, body) {
  const name = `p${seq++}`;
  const paramFile = join(snapDir, `${name}.bicepparam`);
  const rel = relative(snapDir, resolve(root, usingFile)).replace(/\\/g, '/');
  writeFileSync(paramFile, `using '${rel}'\n${body}\n`);
  const r = spawnSync(bicepBin, ['snapshot', paramFile, '--mode', 'overwrite', '--tenant-id', ZERO, '--subscription-id', ZERO, ...(usingFile.endsWith('/health.bicep') ? [] : ['--resource-group', 'rg']), '--location', 'centralus'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = join(snapDir, `${name}.snapshot.json`);
  return { status: r.status, stderr: `${r.stdout}${r.stderr}`, snapshot: r.status === 0 ? JSON.parse(readFileSync(out, 'utf8')) : null };
}

// bicepparam object literal from compiled JSON of the REAL param file (so the real flag value reaches the real template)
const NL = String.fromCharCode(10);
const lit = (v) => (typeof v === 'string' ? `'${v}'` : Array.isArray(v) ? `[${v.map(lit).join(', ')}]` : v && typeof v === 'object' ? `{${NL}${Object.entries(v).map(([k, x]) => `'${k}': ${lit(x)}`).join(NL)}${NL}}` : String(v));
function healthConfigOf(boundaryFile) {
  const r = az(['bicep', 'build-params', '-f', resolve(root, 'platform/fiab/bicep/health-params', boundaryFile), '--stdout']);
  assert.equal(r.status, 0, `build-params ${boundaryFile} failed: ${r.stderr}`);
  return JSON.parse(JSON.parse(r.stdout).parametersJson).parameters.healthConfig.value;
}

const CP_CONFIG = `{
  audiences: ['api://x']
  acrLoginServer: 'acr.azurecr.io'
  acrName: 'acr'
  acrResourceGroup: 'rg-hub'
  environmentId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env'
  platform: 'containerApps'
}`;
const healthParams = (healthConfig, digests = {}) => [
  `param location = 'centralus'`, `param boundary = 'Commercial'`, `param healthEnabled = true`,
  `param adminEntraGroupId = '${ZERO}'`, `param healthConfig = ${lit(healthConfig)}`, `param controlPlaneConfig = ${CP_CONFIG}`,
  ...Object.entries(digests).map(([k, v]) => `param ${k} = ${typeof v === 'string' ? `'${v}'` : v}`),
].join('\n');
const ALL = { dicomImageDigest: D_ARCHIVE, dicomLdapImageDigest: D_LDAP, dicomGatewayImageDigest: D_GATEWAY };
/** The control-plane container app env, as the single string expression the snapshot leaves (it holds reference() calls). */
function cpEnv(snap) {
  const app = snap.predictedResources.find((r) => r.type === 'Microsoft.App/containerApps');
  assert.ok(app, 'control plane container app missing from the evaluated template');
  return JSON.stringify(app.properties.template.containers[0].env);
}
const dicomEnvNames = (env) => (env.match(/LOOM_HEALTH_CP_DICOM[A-Z_]*/g) ?? []);

// ── the params: where the flag is on ────────────────────────────────────────────

test('params: dicomEngine is true in commercial-health ONLY; Gov files carry an explicit false that names #5123', () => {
  // Breaks if commercial loses the flag (undefined/false) or any Gov file turns it on (a never-exercised boundary would deliver DICOM).
  assert.equal(healthConfigOf('commercial-health.bicepparam').dicomEngine, true);
  for (const f of ['gcc-high-health.bicepparam', 'dod-health.bicepparam', 'il5-health.bicepparam']) {
    assert.equal(healthConfigOf(f).dicomEngine, false, `${f} must set dicomEngine: false`);
    assert.match(readFileSync(resolve(root, 'platform/fiab/bicep/health-params', f), 'utf8'), /#5123/, `${f} must name #5123 as the Gov receipt owner`);
  }
});

// ── health.bicep, evaluated ─────────────────────────────────────────────────────

test('health.bicep (real commercial healthConfig, 3 digests): the control plane env carries all three DICOM images, each its own digest', () => {
  const r = snapshot('platform/fiab/bicep/health.bicep', healthParams(healthConfigOf('commercial-health.bicepparam'), ALL));
  assert.equal(r.status, 0, r.stderr);
  const env = cpEnv(r.snapshot);
  // Breaks if a digest is swapped between images (distinct digests 3/4/5), an env name is wrong, or a tag reference is rendered.
  assert.match(env, new RegExp(`LOOM_HEALTH_CP_DICOM_IMAGE[^]*?acr\\.azurecr\\.io/loom-health-dicom@${D_ARCHIVE}`));
  assert.match(env, new RegExp(`LOOM_HEALTH_CP_DICOM_LDAP_IMAGE[^]*?acr\\.azurecr\\.io/loom-health-dicom-ldap@${D_LDAP}`));
  assert.match(env, new RegExp(`LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE[^]*?acr\\.azurecr\\.io/loom-health-dicom-gateway@${D_GATEWAY}`));
  assert.deepEqual(dicomEnvNames(env), ['LOOM_HEALTH_CP_DICOM_IMAGE', 'LOOM_HEALTH_CP_DICOM_LDAP_IMAGE', 'LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE']);
});

test('health.bicep: flag OFF renders the SAME control plane env as a stamp that never had the feature, even when digests are passed', () => {
  const base = { stampName: 'dev01', profile: 'dev' };
  const baseline = snapshot('platform/fiab/bicep/health.bicep', healthParams(base)); // no flag key, no digests: today's inputs
  const offWithDigests = snapshot('platform/fiab/bicep/health.bicep', healthParams({ ...base, dicomEngine: false }, ALL));
  const absentWithDigests = snapshot('platform/fiab/bicep/health.bicep', healthParams(base, ALL));
  for (const r of [baseline, offWithDigests, absentWithDigests]) assert.equal(r.status, 0, r.stderr);
  const want = cpEnv(baseline.snapshot);
  // Breaks if the flag is ignored: the passed digests would add three DICOM entries and the strings would differ.
  assert.equal(cpEnv(offWithDigests.snapshot), want, 'flag false changed the env');
  assert.equal(cpEnv(absentWithDigests.snapshot), want, 'flag absent changed the env');
  assert.deepEqual(dicomEnvNames(want), []);
  // Paired positive (a baseline that lost its env altogether would also be "equal"): the env is real and the flag-on one differs.
  assert.match(want, /LOOM_HEALTH_CP_COSMOS_DATABASE/);
  const on = snapshot('platform/fiab/bicep/health.bicep', healthParams({ ...base, dicomEngine: true }, ALL));
  assert.notEqual(cpEnv(on.snapshot), want);
  // The control-plane state output must not claim images either (deploy-health reads it back).
  assert.match(readFileSync(resolve(root, 'platform/fiab/bicep/health.bicep'), 'utf8'), /dicomGatewayImage: cpDicomImages\.gateway/);
});

test('health.bicep: flag ON with any one digest missing or malformed FAILS the deployment (never a partial set)', () => {
  const cfg = { stampName: 'dev01', profile: 'dev', dicomEngine: true };
  const cases = [
    ['archive missing', { dicomLdapImageDigest: D_LDAP, dicomGatewayImageDigest: D_GATEWAY }],
    ['ldap missing', { dicomImageDigest: D_ARCHIVE, dicomGatewayImageDigest: D_GATEWAY }],
    ['gateway missing', { dicomImageDigest: D_ARCHIVE, dicomLdapImageDigest: D_LDAP }],
    ['none', {}],
    ['gateway uppercase hex', { ...ALL, dicomGatewayImageDigest: 'sha256:' + 'A'.repeat(64) }],
    ['ldap 63 hex', { ...ALL, dicomLdapImageDigest: 'sha256:' + '4'.repeat(63) }],
  ];
  for (const [label, digests] of cases) {
    const r = snapshot('platform/fiab/bicep/health.bicep', healthParams(cfg, digests));
    // Breaks if a partial set renders (status 0) instead of failing.
    assert.notEqual(r.status, 0, `${label}: rendered with a partial/malformed set`);
    assert.match(r.stderr, /must ALL be sha256/, `${label}: failed, but not for the DICOM reason: ${r.stderr.slice(0, 300)}`);
  }
});

// ── control-plane.bicep, evaluated ──────────────────────────────────────────────

const cpModuleParams = (extra) => [
  `param location = 'centralus'`, `param boundary = 'Commercial'`, `param platform = 'containerApps'`,
  `param image = 'acr.azurecr.io/loom-health-cp:v0.1'`, `param acrLoginServer = 'acr.azurecr.io'`, `param acrName = 'acr'`,
  `param acrResourceGroup = 'rg-hub'`, `param audiences = ['api://x']`,
  `param environmentId = '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/env'`, ...extra,
].join('\n');
const IMG = { dicomImage: 'acr.azurecr.io/loom-health-dicom@' + D_ARCHIVE, dicomLdapImage: 'acr.azurecr.io/loom-health-dicom-ldap@' + D_LDAP, dicomGatewayImage: 'acr.azurecr.io/loom-health-dicom-gateway@' + D_GATEWAY };

test('control-plane.bicep: all three images -> three envs; ANY two of three -> none (all or none)', () => {
  const run = (imgs) => snapshot('platform/fiab/bicep/modules/health/control-plane.bicep', cpModuleParams(Object.entries(imgs).map(([k, v]) => `param ${k} = '${v}'`)));
  const all = run(IMG);
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(dicomEnvNames(cpEnv(all.snapshot)), ['LOOM_HEALTH_CP_DICOM_IMAGE', 'LOOM_HEALTH_CP_DICOM_LDAP_IMAGE', 'LOOM_HEALTH_CP_DICOM_GATEWAY_IMAGE']);
  for (const drop of Object.keys(IMG)) {
    const { [drop]: _gone, ...two } = IMG;
    const r = run(two);
    assert.equal(r.status, 0, r.stderr);
    // Breaks if the emission is per-image: the two surviving envs would render without the third.
    assert.deepEqual(dicomEnvNames(cpEnv(r.snapshot)), [], `with ${drop} empty the env still carried a DICOM image`);
  }
});

// ── tenant.bicep purge guard, evaluated ─────────────────────────────────────────

const tenantParams = (extra) => `param tenantSlug = 'acme'
${extra}
param stamp = {
  aksOidcIssuerUrl: 'https://oidc.example/x/'
  cmkIdentityId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id'
  eventHubsNamespace: 'ehns'
  keyVaultId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.KeyVault/vaults/kv'
  keyVaultUri: 'https://kv.vault.azure.net/'
  lawId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.OperationalInsights/workspaces/law'
  location: 'centralus'
  peSubnetId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/v/subnets/s'
  postgresServerId: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg'
  privateDnsZoneIds: { blob: '/subscriptions/${ZERO}/resourceGroups/rg/providers/Microsoft.Network/privateDnsZones/privatelink.blob.core.windows.net' }
  profile: 'dev'
  stampName: 'dev01'
}`;
const lifecycleActions = (snap) => snap.predictedResources.find((r) => r.type === 'Microsoft.Storage/storageAccounts/managementPolicies')?.properties.policy.rules[0].definition.actions;

test('tenant.bicep: purge is 365 d by default and a legal hold / immutability forces it OFF', () => {
  const dflt = snapshot('platform/fiab/bicep/modules/health/tenant.bicep', tenantParams(''));
  const held = snapshot('platform/fiab/bicep/modules/health/tenant.bicep', tenantParams('param dicomImmutabilityOrLegalHold = true'));
  const heldExplicit = snapshot('platform/fiab/bicep/modules/health/tenant.bicep', tenantParams('param dicomImmutabilityOrLegalHold = true\nparam dicomPurgeVersionsAfterDays = 30'));
  for (const r of [dflt, held, heldExplicit]) assert.equal(r.status, 0, r.stderr);
  // Breaks if the default moves off 365 (the tamper-evidence window).
  assert.deepEqual(lifecycleActions(dflt.snapshot).version, { delete: { daysAfterCreationGreaterThan: 365 } });
  // Breaks if the guard is ignored: the held tenant would keep a version delete (365, or the explicit 30).
  assert.equal(lifecycleActions(held.snapshot).version, undefined, 'a held tenant still has a version purge');
  assert.equal(lifecycleActions(heldExplicit.snapshot).version, undefined, 'an explicit purge day count survived the hold');
  // Paired positive: the hold removes only the purge, not the rest of the policy.
  assert.deepEqual(lifecycleActions(held.snapshot).baseBlob, lifecycleActions(dflt.snapshot).baseBlob);
  assert.match(readFileSync(resolve(root, 'PRPs/active/loom-health-data-services/adr/ADR-004-dicom-storage-layout.md'), 'utf8'), /365 days[^]*dicomImmutabilityOrLegalHold/);
});

// ── the workflow ────────────────────────────────────────────────────────────────

function stepBlock(name) {
  const start = wf.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `step ${name} not found`);
  const rest = wf.slice(start + 1);
  const next = rest.search(/\n {6}- name: |\n {6}# /);
  return { start, block: next < 0 ? rest : rest.slice(0, next) };
}
const stepScript = (name) => {
  const m = stepBlock(name).block.match(/\n {8}run: \|\n([\s\S]*)$/);
  assert.ok(m, `step ${name} has no run block`);
  return m[1].split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
};
const DICOM_STEP = 'Resolve and verify the DICOM engine image digests (loom-health-dicom, -ldap, -gateway)';
const PHASES = ['Deploy health.bicep', 'Deploy health.bicep phase 2 (TLS listener on the issued certificate, stamp PDP)', 'Deploy health.bicep phase 3 (lock the public listener to Front Door)'];
const NAMES = ['loom-health-dicom', 'loom-health-dicom-ldap', 'loom-health-dicom-gateway'];
const DIG = { 'loom-health-dicom': D_ARCHIVE, 'loom-health-dicom-ldap': D_LDAP, 'loom-health-dicom-gateway': D_GATEWAY };

test('workflow: params step reads healthConfig.dicomEngine; the digest step and cosign install run only with it, before every deploy', () => {
  const ifOf = (b) => b.match(/\n {8}if: (.*)\n/)?.[1];
  const d = stepBlock(DICOM_STEP);
  // Breaks if the gate drops the flag term: the step would run (and fail the run) on every Gov / flag-off stamp.
  assert.match(ifOf(d.block), /steps\.params\.outputs\.dicom_engine == 'true'/);
  assert.match(ifOf(stepBlock('Install cosign (DICOM engine image signature check)').block), /steps\.params\.outputs\.dicom_engine == 'true'/);
  assert.match(stepBlock('Resolve parameters and compile health.bicep').block, /echo "dicom_engine=\$DICOM_ENGINE"/);
  for (const p of PHASES) {
    const b = stepBlock(p);
    assert.ok(d.start < b.start, `digest step must precede "${p}"`);
    assert.match(b.block, /DICOM_DIGEST: \$\{\{ steps\.dicomdigest\.outputs\.archive \}\}/);
    assert.match(b.block, /DICOM_LDAP_DIGEST: \$\{\{ steps\.dicomdigest\.outputs\.ldap \}\}/);
    assert.match(b.block, /DICOM_GATEWAY_DIGEST: \$\{\{ steps\.dicomdigest\.outputs\.gateway \}\}/);
    assert.match(b.block, /"\$\{DICOM_ARG\[@\]\}"/, `"${p}" does not pass DICOM_ARG to az`);
    assert.match(b.block, /dicomImageDigest="\$DICOM_DIGEST" dicomLdapImageDigest="\$DICOM_LDAP_DIGEST" dicomGatewayImageDigest="\$DICOM_GATEWAY_DIGEST"/);
  }
});

function runDicomStep({ cosignFailFor = '', resolveRcFor = '', cpJson = {} } = {}) {
  const dir = mkdtempSync(join(tmp, 'dstep-'));
  for (const d of ['scripts/ci', 'scripts/csa-loom', 'temp', 'bin']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'temp/cp.json'), JSON.stringify({ acrLoginServer: 'acrtest.azurecr.io', ...cpJson }));
  writeFileSync(join(dir, 'scripts/ci/resolve-acr-digest.sh'), [
    '#!/usr/bin/env bash', 'echo "resolve $*" >> "$STUB_LOG"',
    'while [ $# -gt 0 ]; do if [ "$1" = --image ]; then IMG="$2"; fi; shift; done',
    'N=${IMG%%:*}', 'if [ "$N" = "$STUB_RESOLVE_RC_FOR" ]; then exit 4; fi',
    'case "$N" in loom-health-dicom) echo "$STUB_D1";; loom-health-dicom-ldap) echo "$STUB_D2";; loom-health-dicom-gateway) echo "$STUB_D3";; esac', 'exit 0', '',
  ].join('\n'));
  writeFileSync(join(dir, 'scripts/csa-loom/acr-firewall-lease.sh'), ['#!/usr/bin/env bash', 'echo "lease $*" >> "$STUB_LOG"', 'exit 0', ''].join('\n'));
  writeFileSync(join(dir, 'scripts/ci/acr-login-retry.sh'), ['#!/usr/bin/env bash', 'echo "login $*" >> "$STUB_LOG"', 'exit 0', ''].join('\n'));
  writeFileSync(join(dir, 'bin', 'cosign'), [
    '#!/usr/bin/env bash', 'echo "cosign $2" >> "$STUB_LOG"',
    'if [ -n "$STUB_COSIGN_FAIL_FOR" ] && [[ "$2" == *"/$STUB_COSIGN_FAIL_FOR@"* ]]; then echo "Error: no matching signatures: none of the expected identities matched" >&2; exit 1; fi',
    'echo "claims validated"; exit 0', '',
  ].join('\n'));
  chmodSync(join(dir, 'bin', 'cosign'), 0o755);
  writeFileSync(join(dir, 'step.sh'), stepScript(DICOM_STEP));
  for (const f of ['log.txt', 'out.txt', 'summary.md']) writeFileSync(join(dir, f), '');
  const d = posix(dir);
  const r = spawnSync('bash', ['-c', 'export PATH="$STUB_BIN:$PATH"; bash -e step.sh'], {
    cwd: dir, encoding: 'utf8',
    env: {
      ...process.env, STUB_BIN: `${d}/bin`, ACR: 'acrtest', STUB_LOG: `${d}/log.txt`, STUB_D1: D_ARCHIVE, STUB_D2: D_LDAP, STUB_D3: D_GATEWAY,
      STUB_COSIGN_FAIL_FOR: cosignFailFor, STUB_RESOLVE_RC_FOR: resolveRcFor, LOOM_COSIGN_RETRY_SECONDS: '0',
      SIGNER_RE: '^https://github\\.com/org/repo/\\.github/workflows/build-fiab-images-acr-tasks\\.yml@',
      GITHUB_OUTPUT: `${d}/out.txt`, GITHUB_STEP_SUMMARY: `${d}/summary.md`,
    },
  });
  const read = (f) => readFileSync(join(dir, f), 'utf8');
  return { status: r.status, out: r.stdout + r.stderr, calls: read('log.txt').split('\n').filter(Boolean), outputs: read('out.txt') };
}

test('dicomdigest step: resolves AND cosign-verifies all three images, then outputs the three digests', () => {
  const r = runDicomStep({ cpJson: { imageTag: 'v7.7' } });
  assert.equal(r.status, 0, r.out);
  for (const n of NAMES) {
    // Breaks if an image is not resolved at the cp.json tag, or is resolved but its signature is never checked.
    assert.ok(r.calls.includes(`resolve --acr acrtest --image ${n}:v7.7 --lease`), `${n} not resolved: ${r.calls.join(' | ')}`);
    assert.ok(r.calls.includes(`cosign acrtest.azurecr.io/${n}@${DIG[n]}`), `${n} not cosign-verified: ${r.calls.join(' | ')}`);
  }
  assert.equal(r.outputs, `archive=${D_ARCHIVE}\nldap=${D_LDAP}\ngateway=${D_GATEWAY}\n`);
});

test('dicomdigest step: ONE unsigned image fails the step with NO digest output (all or nothing), for each of the three', () => {
  for (const n of NAMES) {
    const r = runDicomStep({ cosignFailFor: n });
    // Breaks if the failing image is skipped or its verdict ignored: status 0 / digests emitted.
    assert.equal(r.status, 1, `${n}: ${r.out}`);
    assert.equal(r.outputs, '', `${n}: digests were emitted despite a failed signature`);
    assert.match(r.out, new RegExp(`SIGNATURE ABSENT OR INVALID: \\S*/${n}@`));
  }
});

test('dicomdigest step: ONE unresolvable image fails the step with no output', () => {
  for (const n of NAMES) {
    const r = runDicomStep({ resolveRcFor: n });
    assert.equal(r.status, 1, `${n}: ${r.out}`);
    assert.equal(r.outputs, '');
    assert.match(r.out, /UNPROVEN/);
  }
});

// ── what-if (default run_mode): no digests are resolved there, so the preview must not fail the render ──────────

function runWhatIf(dicomEngine) {
  const dir = mkdtempSync(join(tmp, 'wi-'));
  for (const d of ['temp', 'bin']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, 'temp/cp.json'), JSON.stringify({ acrLoginServer: 'acrtest.azurecr.io' }));
  writeFileSync(join(dir, 'bin', 'az'), ['#!/usr/bin/env bash', 'echo "$*" >> "$STUB_LOG"', 'exit 0', ''].join('\n'));
  chmodSync(join(dir, 'bin', 'az'), 0o755);
  writeFileSync(join(dir, 'step.sh'), stepScript('Bicep what-if'));
  writeFileSync(join(dir, 'log.txt'), '');
  const d = posix(dir);
  const r = spawnSync('bash', ['-c', 'export PATH="$STUB_BIN:$PATH"; bash -e step.sh'], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, STUB_BIN: `${d}/bin`, STUB_LOG: `${d}/log.txt`, PF: 'platform/fiab/bicep/health-params/commercial-health.bicepparam', LOCKED: 'false', FHIR_FD: 'false', HUB_LOCATION: 'centralus', ADMIN_GROUP: ZERO, DICOM_ENGINE: dicomEngine, GITHUB_RUN_ID: '1' },
  });
  return { status: r.status, out: r.stdout + r.stderr, args: readFileSync(join(dir, 'log.txt'), 'utf8') };
}

test('what-if step: with the flag on it passes dicomDigestsRequired=false and NO digests, and says the images are not resolved', () => {
  const r = runWhatIf('true');
  assert.equal(r.status, 0, r.out);
  // Breaks (the reviewed defect) if the what-if args carry neither digests nor dicomDigestsRequired=false: health.bicep fail()s the preview.
  assert.match(r.args, /dicomDigestsRequired=false/);
  assert.doesNotMatch(r.args, /ImageDigest=/, 'what-if must not pass a DICOM digest it did not resolve');
  assert.match(r.out, /DICOM engine images are NOT resolved in what-if/);
  // The step env must bind the flag, or the branch above never fires in the workflow.
  assert.match(stepBlock('Bicep what-if').block, /DICOM_ENGINE: \$\{\{ steps\.params\.outputs\.dicom_engine \}\}/);
});

test('what-if step: with the flag off it adds nothing DICOM (same args as before this feature)', () => {
  const r = runWhatIf('false');
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.args, /dicom/i);
  assert.match(r.args, /deployment sub what-if/, 'positive: the what-if still ran');
});

test('what-if args against the REAL flag-on Commercial config render (no fail()); the full-deploy default still fails closed', () => {
  const cfg = healthConfigOf('commercial-health.bicepparam');
  assert.equal(cfg.dicomEngine, true);
  const optOut = runWhatIf('true').args.includes('dicomDigestsRequired=false');
  const r = snapshot('platform/fiab/bicep/health.bicep', healthParams(cfg, optOut ? { dicomDigestsRequired: false } : {}));
  // Breaks if the what-if step stops passing the opt-out: this render then hits fail('...must ALL be sha256...').
  assert.equal(r.status, 0, r.stderr.slice(0, 400));
  assert.deepEqual(dicomEnvNames(cpEnv(r.snapshot)), [], 'what-if rendered DICOM images it did not resolve');
  // Paired: without the opt-out (a full deploy missing its digests) the render fails closed.
  const full = snapshot('platform/fiab/bicep/health.bicep', healthParams(cfg, {}));
  assert.notEqual(full.status, 0);
  assert.match(full.stderr, /must ALL be sha256/);
});
