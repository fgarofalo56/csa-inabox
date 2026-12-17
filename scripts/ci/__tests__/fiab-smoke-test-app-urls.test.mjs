/**
 * Drives the REAL .github/scripts/fiab-smoke-test.sh with stub `curl` and `az`
 * on PATH and pins how Tests 4-7 locate the backing apps (#5759).
 *
 * The measured defect: Test 4 derived the MCP URL as
 * ${CONSOLE_URL/loom-console/loom-mcp}. GCC-High reaches the console through a
 * vanity domain, the substitution changed nothing, and the probe hit the
 * console's /.well-known/health. Runs 49445134867 and 49853853927 reported
 * "MCP server health expected 200, got 404 at https://csaloom-gov..." (a 404
 * from the console, reported as a fact about loom-mcp), and that false failure
 * kept the GCC-High post-deploy bootstrap from ever running.
 *
 * BREAKING INPUT for the load-bearing cases: a CONSOLE_URL whose host does not
 * contain `loom-console` (VANITY below). Against the old line the script curls
 * https://<vanity>/.well-known/health and reports a 404; the assertions below
 * name that request and that message.
 *
 * Set SMOKE_SCRIPT=<path> to point at a sandbox copy (used to prove RED).
 *   node --test scripts/ci/__tests__/fiab-smoke-test-app-urls.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const SCRIPT = process.env.SMOKE_SCRIPT
  ? resolve(process.env.SMOKE_SCRIPT)
  : join(REPO, '.github', 'scripts', 'fiab-smoke-test.sh');

const VANITY = 'https://csaloom-gov.example.test';
const CAE_DEFAULT = 'https://loom-console.blue-sky-123.usgovvirginia.azurecontainerapps.us';
const RG = 'rg-csa-loom-admin-usgovvirginia';

// The console answers its own API; any other path on the console host is a 404,
// which is exactly what the vanity console returned for /.well-known/health.
// Every non-console host answers 200, so a probe that reaches a real app host passes.
const CURL_STUB = `#!/usr/bin/env bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w|--max-time|-X|-H|-d) shift 2 ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
echo "$url" >> "$STUB_LOG"
host="\${url#*://}"; host="\${host%%/*}"; path="/\${url#*://*/}"
code=200
if [ "$host" = "$STUB_CONSOLE_HOST" ]; then
  case "$path" in
    /api/health) code=200 ;;
    /api/workspaces|/api/copilot/orchestrate) code=401 ;;
    *) code=404 ;;
  esac
fi
[ -n "$out" ] && [ "$out" != "/dev/null" ] && printf 'stub body' > "$out"
printf '%s' "$code"
`;

// az containerapp show -n APP: <dir>/APP.json -> stdout; <dir>/APP.err -> stderr+exit 3;
// neither -> the ARM ResourceNotFound shape. env show -> STUB_ENV_INTERNAL.
const AZ_STUB = `#!/usr/bin/env bash
echo "az $*" >> "$STUB_AZ_LOG"
if [ "$1 $2" = "containerapp show" ]; then
  app=""
  while [ $# -gt 0 ]; do case "$1" in -n) app="$2"; shift 2 ;; *) shift ;; esac; done
  if [ -f "$STUB_AZ_DIR/$app.json" ]; then cat "$STUB_AZ_DIR/$app.json"; exit 0; fi
  if [ -f "$STUB_AZ_DIR/$app.err" ]; then cat "$STUB_AZ_DIR/$app.err" >&2; exit 3; fi
  echo "ERROR: (ResourceNotFound) The Resource 'Microsoft.App/containerApps/$app' under resource group was not found." >&2
  exit 3
fi
if [ "$1 $2 $3" = "containerapp env show" ]; then printf '%s\\n' "\${STUB_ENV_INTERNAL:-true}"; exit 0; fi
echo "unexpected az call: $*" >&2; exit 99
`;

const INTERNAL_STOPPED = { fqdn: 'loom-mcp.internal.blue-sky-123.usgovvirginia.azurecontainerapps.us', external: false, running: 'Stopped', envId: '/subs/x/env' };
const INTERNAL_RUNNING = (app) => ({ fqdn: `${app}.internal.blue-sky-123.usgovvirginia.azurecontainerapps.us`, external: false, running: 'Running', envId: '/subs/x/env' });

function run({ consoleUrl, env = {}, apps = {}, errs = {}, envInternal = 'true' }) {
  const dir = mkdtempSync(join(tmpdir(), 'smoke-5759-'));
  try {
    writeFileSync(join(dir, 'curl'), CURL_STUB);
    chmodSync(join(dir, 'curl'), 0o755);
    writeFileSync(join(dir, 'az'), AZ_STUB);
    chmodSync(join(dir, 'az'), 0o755);
    for (const [app, obj] of Object.entries(apps)) writeFileSync(join(dir, `${app}.json`), JSON.stringify(obj));
    for (const [app, msg] of Object.entries(errs)) writeFileSync(join(dir, `${app}.err`), msg);
    const log = join(dir, 'curl.log');
    const azLog = join(dir, 'az.log');
    writeFileSync(log, '');
    writeFileSync(azLog, '');
    const host = consoleUrl.replace(/^https?:\/\//, '').split('/')[0];
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        CONSOLE_URL: consoleUrl,
        BOUNDARY: 'GCC-High',
        STUB_LOG: log,
        STUB_AZ_LOG: azLog,
        STUB_AZ_DIR: dir,
        STUB_CONSOLE_HOST: host,
        STUB_ENV_INTERNAL: envInternal,
        MCP_URL: '', ORCH_URL: '', SHIM_URL: '', ACTIVATOR_URL: '', MIRRORING_URL: '', RG_NAME: '',
        ...env,
      },
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const curled = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
    return { status: r.status, out, curled, azCalls: readFileSync(azLog, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The lines the script printed for one test, from its header to the next header. */
function section(out, header) {
  const lines = out.split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith(header));
  assert.ok(i >= 0, `no "${header}" section in output:\n${out}`);
  const rest = lines.slice(i + 1);
  const j = rest.findIndex((l) => /^(Test \d|── Smoke test summary)/.test(l));
  return [lines[i], ...(j < 0 ? rest : rest.slice(0, j))].join('\n');
}

test('the shipped smoke script is present: these tests drive the REAL script', () => {
  assert.ok(existsSync(SCRIPT), `${SCRIPT} must exist`);
});

// POSITIVE CONTROL. If the stubs never answered, every case below would read an
// empty log and "no console probe" would hold vacuously.
// BREAKS ON: curl stub not on PATH (the request never lands in the log), or the
// CAE-default substitution path being deleted.
test('CONTROL: a CAE-default CONSOLE_URL still derives loom-mcp and probes it (no RG_NAME)', () => {
  const r = run({ consoleUrl: CAE_DEFAULT });
  const mcpHealth = 'https://loom-mcp.blue-sky-123.usgovvirginia.azurecontainerapps.us/.well-known/health';
  assert.ok(r.curled.includes(mcpHealth), `expected a probe of ${mcpHealth}; curled:\n${r.curled.join('\n')}`);
  assert.match(section(r.out, 'Test 4:'), /✅ PASS/);
});

// BREAKING INPUT: VANITY with no RG_NAME / MCP_URL. The old line curled
// ${VANITY}/.well-known/health and printed "got 404 at https://csaloom-gov...".
test('vanity CONSOLE_URL without RG_NAME: Test 4 refuses to probe the console and FAILS saying why', () => {
  const r = run({ consoleUrl: VANITY });
  const t4 = section(r.out, 'Test 4:');
  assert.ok(!r.curled.includes(`${VANITY}/.well-known/health`), `the console was probed as loom-mcp:\n${r.curled.join('\n')}`);
  assert.match(t4, /❌ FAIL: cannot locate loom-mcp/);
  assert.doesNotMatch(t4, /got 404/, 'a 404 from the console must not be reported as loom-mcp health');
  assert.notEqual(r.status, 0, 'an unlocatable app is a failure, not a pass');
});

// BREAKING INPUT: VANITY + RG_NAME, loom-mcp Stopped with internal ingress
// (the live state in both clouds, #5764). Old line: FAIL "got 404 at <vanity>".
test('vanity CONSOLE_URL + RG_NAME: a stopped, internal loom-mcp is a SKIP with both reasons, not a 404', () => {
  const r = run({ consoleUrl: VANITY, env: { RG_NAME: RG }, apps: { 'loom-mcp': INTERNAL_STOPPED } });
  const t4 = section(r.out, 'Test 4:');
  assert.match(t4, /⏭️ {2}SKIP — loom-mcp is not reachable from this runner: runningStatus is Stopped; its ingress is internal-only \(external=false\)/);
  assert.doesNotMatch(t4, /FAIL|PASS/);
  assert.ok(!r.curled.some((u) => u.includes('/.well-known/health')), `nothing should be probed for loom-mcp:\n${r.curled.join('\n')}`);
  assert.match(r.azCalls, /containerapp show -n loom-mcp -g rg-csa-loom-admin-usgovvirginia/, 'the app must be read from the named RG');
});

// The realistic GCC-High shape end to end: every backing app internal, console
// reachable. BREAKS ON: any of Tests 4-7 still deriving from CONSOLE_URL (old
// script: 5 failures, exit 1), or a skip that is counted as a failure.
test('vanity CONSOLE_URL + RG_NAME, every backing app internal: the run passes with every skip stated', () => {
  const apps = Object.fromEntries(
    ['loom-mcp', 'loom-setup-orchestrator', 'loom-direct-lake-shim', 'loom-activator', 'loom-mirroring'].map((a) => [a, INTERNAL_RUNNING(a)]),
  );
  const r = run({ consoleUrl: VANITY, env: { RG_NAME: RG }, apps });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Failed: 0/);
  assert.match(r.out, /Skipped \(with stated reason\): 5/);
  // The console's own API is still probed (Tests 1, 2, 8); nothing else on its host is.
  assert.ok(r.curled.includes(`${VANITY}/api/health`), r.curled.join('\n'));
  // Parsed-origin compare, not a string prefix. BREAKS ON: any probe of the
  // console's own origin outside /api/.
  const consoleOrigin = new URL(VANITY).origin;
  const offConsoleApi = r.curled.filter((u) => {
    const p = new URL(u);
    return p.origin === consoleOrigin && !p.pathname.startsWith('/api/');
  });
  assert.deepEqual(offConsoleApi, [], 'a backing-app probe hit the console');
});

// Positive pairing for the SKIP arms: a public, running app on a public env IS
// probed at its own FQDN. BREAKS ON: resolve_from_arm skipping everything.
test('RG_NAME with a public, running loom-mcp: probes https://<its fqdn>/.well-known/health and passes', () => {
  const fqdn = 'loom-mcp.public-env.eastus.azurecontainerapps.io';
  const r = run({
    consoleUrl: VANITY,
    env: { RG_NAME: RG },
    apps: { 'loom-mcp': { fqdn, external: true, running: 'Running', envId: '/subs/x/env' } },
    envInternal: 'false',
  });
  assert.ok(r.curled.includes(`https://${fqdn}/.well-known/health`), r.curled.join('\n'));
  assert.match(section(r.out, 'Test 4:'), /✅ PASS/);
});

// Same app, external ingress, but the managed environment is internal: a SKIP.
// BREAKS ON: dropping the environment check (it would probe and, live, time out).
test('external ingress on a VNet-internal environment is a SKIP naming the environment', () => {
  const r = run({
    consoleUrl: VANITY,
    env: { RG_NAME: RG },
    apps: { 'loom-mcp': { fqdn: 'loom-mcp.x.azurecontainerapps.us', external: true, running: 'Running', envId: '/subs/x/env' } },
    envInternal: 'true',
  });
  assert.match(section(r.out, 'Test 4:'), /SKIP — loom-mcp is not reachable from this runner: its managed environment is VNet-internal/);
});

// BREAKING INPUT: an explicit MCP_URL on the console's host. The old script
// probed it and reported "got 404"; now it is refused.
test('an explicit MCP_URL equal to the console host is refused, not probed', () => {
  const r = run({ consoleUrl: VANITY, env: { MCP_URL: `${VANITY}/` } });
  const t4 = section(r.out, 'Test 4:');
  assert.match(t4, /❌ FAIL: refusing to probe loom-mcp at https:\/\/csaloom-gov\.example\.test: that is the console's own host/);
  assert.ok(!r.curled.includes(`${VANITY}/.well-known/health`), r.curled.join('\n'));
});

// An ARM read that fails for a reason other than "the app does not exist" is
// a FAIL with the az error. BREAKS ON: treating every az error as a SKIP.
test('an az authorization failure is a FAIL quoting az, never a SKIP', () => {
  const r = run({
    consoleUrl: VANITY,
    env: { RG_NAME: RG },
    errs: { 'loom-mcp': "ERROR: (AuthorizationFailed) The client does not have authorization to perform action 'Microsoft.App/containerApps/read'." },
  });
  const t4 = section(r.out, 'Test 4:');
  assert.match(t4, /❌ FAIL: could not read container app 'loom-mcp' in rg-csa-loom-admin-usgovvirginia \(az exit 3\): ERROR: \(AuthorizationFailed\)/);
  assert.doesNotMatch(t4, /SKIP/);
});

// A wrong RG_NAME must not read as "the app is not deployed".
// BREAKS ON: matching "not found" loosely (ResourceGroupNotFound would SKIP).
test('ResourceGroupNotFound is a FAIL, while a missing app is a SKIP', () => {
  const r = run({
    consoleUrl: VANITY,
    env: { RG_NAME: RG },
    errs: { 'loom-mcp': "ERROR: (ResourceGroupNotFound) Resource group 'rg-csa-loom-admin-usgovvirginia' could not be found." },
  });
  assert.match(section(r.out, 'Test 4:'), /❌ FAIL: could not read container app 'loom-mcp'/);
  // loom-setup-orchestrator has neither a .json nor a .err: the stub answers (ResourceNotFound).
  assert.match(section(r.out, 'Test 5:'), /SKIP — az reports no container app 'loom-setup-orchestrator' in rg-csa-loom-admin-usgovvirginia/);
});
