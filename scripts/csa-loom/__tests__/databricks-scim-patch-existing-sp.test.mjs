/**
 * databricks-scim-patch-existing-sp.test.mjs — the REAL script runs under bash
 * with a stub `curl` on PATH that plays a scripted sequence of responses.
 *
 * Defect (run 47976958945, 2026-12-08): the 409 branch piped an unchecked
 * `curl -sS` GET into json.load; an EMPTY body crashed with JSONDecodeError.
 *
 * What value breaks each case:
 *  - empty-then-JSON: fails if the lookup does not retry (exit 1, one GET).
 *  - always empty: fails if exhaustion is not fail-closed / not named "empty body".
 *  - 403 network: fails if it is retried (4+ calls) or classified as anything but network.
 *  - totalResults 0: fails if it reaches an IndexError or claims a different cause.
 *  - PATCH 500 then 200: fails if the PATCH status is not checked/retried.
 *
 * Run: node --test scripts/csa-loom/__tests__/databricks-scim-patch-existing-sp.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = process.env.SCIM_SCRIPT_UNDER_TEST || path.resolve(import.meta.dirname, '..', 'databricks-scim-patch-existing-sp.sh'); // override = sandbox mutation copy

// The stub honours `-w '%{http_code}'` (prints the status) and `-o FILE` (writes the body),
// exactly as the script consumes them. Responses are `[status, body]`; the call log records
// METHOD + URL so a test can count GETs vs PATCHes.
function run(responses) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scim-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  responses.forEach(([status, body], i) => {
    fs.writeFileSync(path.join(dir, `r${i + 1}.status`), String(status));
    fs.writeFileSync(path.join(dir, `r${i + 1}.body`), body);
  });
  fs.writeFileSync(path.join(bin, 'curl'), `#!/usr/bin/env bash
D="${dir.replace(/\\/g, '/')}"
n=$(( $(cat "$D/count" 2>/dev/null || echo 0) + 1 )); echo $n > "$D/count"
out=""; method=GET; url=""
while [ $# -gt 0 ]; do
  case "$1" in -o) out="$2"; shift 2;; -X) method="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac
done
echo "$method $url" >> "$D/calls"
i=$n; [ -f "$D/r$i.status" ] || i=${responses.length}
[ -n "$out" ] && cp "$D/r$i.body" "$out"
cat "$D/r$i.status"
`, { mode: 0o755 });
  const r = spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      DBX_HOST: 'adb-1.azuredatabricks.net', TOKEN: 'not-a-real-token', CONSOLE_UAMI_CLIENT: 'cid-1',
      SCIM_BACKOFF_SECONDS: '0',
    },
  });
  const calls = fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls };
}

const LIST = JSON.stringify({ totalResults: 1, Resources: [{ id: 'sp-42' }] });
const gets = (c) => c.filter((x) => x.startsWith('GET')).length;
const patches = (c) => c.filter((x) => x.startsWith('PATCH'));

test('empty body then JSON: retries the lookup and succeeds', () => {
  const r = run([[200, ''], [200, LIST], [200, '{}']]);
  assert.equal(r.status, 0, r.out);
  assert.equal(gets(r.calls), 2, 'exactly one retry');
  assert.equal(patches(r.calls).length, 1);
  assert.match(patches(r.calls)[0], /ServicePrincipals\/sp-42$/);
});

test('always empty: fails closed after 3 attempts, naming "empty body" and the status', () => {
  const r = run([[200, '']]);
  assert.equal(r.status, 1);
  assert.equal(gets(r.calls), 3);
  assert.equal(patches(r.calls).length, 0, 'must not PATCH with no id');
  assert.match(r.out, /::error::SCIM SP lookup failed after 3 attempt\(s\): HTTP 200; empty body/);
});

test('403 network body: not retried, classified as configuration/network with the body shown', () => {
  const body = '{"detail":"Unauthorized network access to workspace"}';
  const r = run([[403, body]]);
  assert.equal(r.status, 1);
  assert.equal(gets(r.calls), 1, 'a 403 is not transient');
  assert.match(r.out, /HTTP 403; configuration\/network: the workspace refuses this runner/);
  assert.ok(r.out.includes('Unauthorized network access'), 'first 300 chars of the body');
});

test('403 without network wording is classified as permission, 401 too', () => {
  for (const code of [401, 403]) {
    const r = run([[code, '{"detail":"Invalid access token"}']]);
    assert.equal(r.status, 1);
    assert.match(r.out, new RegExp(`HTTP ${code}; permission:`));
  }
});

test('totalResults 0: a true message, no PATCH, no traceback', () => {
  const r = run([[200, '{"totalResults":0,"Resources":[]}']]);
  assert.equal(r.status, 1);
  assert.equal(patches(r.calls).length, 0);
  assert.match(r.out, /zero ServicePrincipals \(totalResults=0\) for applicationId cid-1/);
  assert.doesNotMatch(r.out, /IndexError|Traceback/);
});

test('PATCH 500 then 200: status is checked and retried', () => {
  const r = run([[200, LIST], [500, 'boom'], [200, '{}']]);
  assert.equal(r.status, 0, r.out);
  assert.equal(patches(r.calls).length, 2);
});

test('PATCH 400 fails closed with its status and body', () => {
  const r = run([[200, LIST], [400, '{"detail":"bad entitlement"}']]);
  assert.equal(r.status, 1);
  assert.equal(patches(r.calls).length, 1);
  assert.match(r.out, /SCIM SP PATCH failed after 1 attempt\(s\): HTTP 400; other/);
  assert.ok(r.out.includes('bad entitlement'));
});
