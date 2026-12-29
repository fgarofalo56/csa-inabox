/**
 * _github-oidc.sh, azure-signin-refresh.sh and az-login-retry.sh, run for real under
 * bash. GitHub's token endpoint (`curl`) and `az` are stubs; the stub curl hands out
 * tok-1, tok-2, ... so a reused token is visible.
 *
 * LOOM_SIGNIN_REPO_ROOT points the suite at a sandbox copy for mutation runs.
 *
 * Run: node --test scripts/ci/__tests__/azure-signin-refresh.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = process.env.LOOM_SIGNIN_REPO_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const REQUEST_TOKEN = 'request-token-not-real';
const STORE = [
  { client_id: 'app-1', tenant: 't', client_assertion: 'old-1' },
  { client_id: 'app-2', tenant: 't', client_assertion: 'old-2' },
];

/** Run `body` in bash with the stubs first on PATH. `$REPO`, `$D` (scratch) are set. */
function run(body, { store = STORE, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-'));
  const bin = path.join(dir, 'bin');
  const az = path.join(dir, 'azure');
  fs.mkdirSync(bin);
  fs.mkdirSync(az);
  if (store) fs.writeFileSync(path.join(az, 'service_principal_entries.json'), JSON.stringify(store));
  // curl: logs its arguments and its stdin, then answers STUB_CODE with the next token.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
echo "$*" >> "$D/curl.args"; cat >> "$D/curl.stdin"
n=$(( $(cat "$D/n" 2>/dev/null || echo 0) + 1 )); echo $n > "$D/n"
printf '{"count":1,"value":"tok-%s"}\\n%s' "$n" "\${STUB_CODE:-200}"
`, { mode: 0o755 });
  // az: \`login\` fails the first STUB_LOGIN_FAIL times.
  fs.writeFileSync(path.join(bin, 'az'), `#!/usr/bin/env bash
echo "$*" >> "$D/az.args"
if [ "$1" = login ]; then
  l=$(( $(cat "$D/l" 2>/dev/null || echo 0) + 1 )); echo $l > "$D/l"
  if [ "$l" -le "\${STUB_LOGIN_FAIL:-0}" ]; then echo "AADSTS90033: transient" >&2; exit 1; fi
fi
`, { mode: 0o755 });
  const script = [
    'p() { cygpath -u "$1" 2>/dev/null || printf %s "$1"; }',
    'D="$(p "$D_W")"; REPO="$(p "$REPO_W")"; export D REPO',
    'export PATH="$D/bin:$PATH" AZURE_CONFIG_DIR="$D/azure" RUNNER_TEMP="$D"',
    body,
    'rc=$?',
    // Never leave the background loop behind, whatever the test did.
    '[ -s "$D/azure/.signin-refresh.pid" ] && kill "$(cat "$D/azure/.signin-refresh.pid")" 2>/dev/null',
    'exit $rc',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env, D_W: dir, REPO_W: REPO, GITHUB_ACTIONS: 'true',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/x?api-version=2', ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
      OIDC_BACKOFF: '0', ...env,
    },
  });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  const lines = (f) => read(f).split('\n').filter(Boolean);
  const text = read('azure/service_principal_entries.json');
  return {
    status: r.status, out: `${r.stdout}${r.stderr}`, curl: lines('curl.args'), stdin: read('curl.stdin'),
    az: lines('az.args'), log: read('azure-signin-refresh.log'), store: text ? JSON.parse(text) : undefined,
  };
}
const REFRESH = 'bash "$REPO/scripts/ci/azure-signin-refresh.sh"';
const LOGIN = 'bash "$REPO/scripts/ci/az-login-retry.sh" --attempts 3 --backoff 0';
const IDS = { AZ_CLIENT_ID: 'c', AZ_TENANT_ID: 't', AZ_SUBSCRIPTION_ID: 'sub' };

test('refresh: every stored assertion becomes the new token and nothing else changes', () => {
  const r = run(REFRESH);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.store, STORE.map((e) => ({ ...e, client_assertion: 'tok-1' })),
    'breaks if only one entry is replaced, or if another field is touched');
});

test('refresh: asks for the Entra audience, keeps the request token off the command line, prints no token', () => {
  const r = run(REFRESH);
  assert.match(r.curl[0], /https:\/\/token\.example\/x\?api-version=2&audience=api%3A%2F%2FAzureADTokenExchange$/,
    'any other audience is refused by Entra');
  assert.ok(r.stdin.includes(`bearer ${REQUEST_TOKEN}`), 'positive control: the request token is sent');
  assert.ok(!r.curl.join('\n').includes(REQUEST_TOKEN), 'breaks if it moves to a -H argument');
  assert.doesNotMatch(r.out + r.log, /tok-\d/, 'breaks if the token is echoed');
});

test('refresh: with no OIDC sign-in stored it says so, asks for nothing and exits 0', () => {
  for (const store of [null, [{ client_id: 'a', tenant: 't', client_secret: 'x' }]]) {
    const r = run(REFRESH, { store });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /nothing to keep fresh/);
    assert.deepEqual(r.curl, [], 'a skipped sign-in must not become a failure or a token request');
  }
});

test('refresh: when GitHub refuses, it fails after a bounded number of tries and leaves the store alone', () => {
  const r = run(REFRESH, { env: { STUB_CODE: '500' } });
  assert.equal(r.status, 1, 'exit 0 here would let the job fail later with an unexplained AADSTS700024');
  assert.equal(r.curl.length, 4, 'four tries: 1 means no retry, more means unbounded');
  assert.deepEqual(r.store, STORE);
  assert.match(r.out, /HTTP 500/);
});

test('refresh: without id-token permission the message names the permission', () => {
  const r = run(REFRESH, { env: { ACTIONS_ID_TOKEN_REQUEST_URL: '' } });
  assert.equal(r.status, 1);
  assert.match(r.out, /id-token: write/);
  assert.deepEqual(r.curl, []);
});

test('refresh: the background loop keeps replacing the token, and a second call starts no second loop', () => {
  const wait = 'for i in $(seq 1 40); do grep -q \'"tok-[3-9]"\' "$AZURE_CONFIG_DIR/service_principal_entries.json" && break; sleep 0.5; done';
  const r = run(`${REFRESH} && ${REFRESH} && ${wait}`, { env: { SIGNIN_REFRESH_SECONDS: '1' } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.store[0].client_assertion, /^tok-[3-9]$/, 'the two calls take tok-1 and tok-2; only the loop can write tok-3');
  assert.match(r.out, /already running/);
});

test('login: each attempt uses a new GitHub token and no password, then the refresh runs', () => {
  const r = run(LOGIN, { env: { ...IDS, STUB_LOGIN_FAIL: '1' } });
  assert.equal(r.status, 0, r.out);
  const logins = r.az.filter((c) => c.startsWith('login '));
  assert.deepEqual(logins, [1, 2].map((n) => `login --service-principal -u c --tenant t --federated-token tok-${n} --output none`),
    'tok-1 twice means a retry reuses a token that may have expired; -p means a stored secret came back');
  assert.equal(r.store[0].client_assertion, 'tok-3', 'breaks if az-login-retry.sh stops starting the refresh');
});

test('login: masks the token before az can print it', () => {
  const r = run(LOGIN, { env: IDS });
  assert.match(r.out, /^::add-mask::tok-1$/m);
  assert.equal(r.out.replace(/^::add-mask::.*$/gm, '').includes('tok-'), false, 'breaks if the token is printed anywhere else');
});

test('login: no GitHub token means no az login at all, and exit 1 with the reason', () => {
  const r = run(LOGIN, { env: { ...IDS, STUB_CODE: '403' } });
  assert.equal(r.status, 1);
  assert.deepEqual(r.az.filter((c) => c.startsWith('login ')), []);
  assert.match(r.out, /could NOT log in after 3 attempts.*HTTP 403/);
});
