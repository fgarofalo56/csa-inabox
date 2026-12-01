// #5558: approve-cae-private-endpoints.sh --request-message approves ONLY a Pending connection that is Front Door's:
// eafd-* private-endpoint shape + a subscription other than the environment's + description EQUAL to the origin's request message.
// A fake `az` serves a configurable connection list and records every PUT. LHDS_REPO_ROOT points the suite at a sandbox copy for
// mutation runs (assertion-design.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = process.env.LHDS_REPO_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/csa-loom/approve-cae-private-endpoints.sh');
const OWN_SUB = 'abcdef01-1111-1111-1111-111111111111';
const FD_SUB = '99999999-9999-9999-9999-999999999999';
const CAE = `/subscriptions/${OWN_SUB}/resourceGroups/rg/providers/Microsoft.App/managedEnvironments/cae-x`;
const MSG = 'Front Door Premium -> ACA env (LHDS authorization server issuer)';
const pe = (sub, rg) => `/subscriptions/${sub}/resourceGroups/${rg}/providers/Microsoft.Network/privateEndpoints/pe-${rg}`;
const conn = (name, status, description, peId) => ({
  id: `${CAE}/privateEndpointConnections/${name}`,
  name,
  properties: { privateEndpoint: { id: peId }, privateLinkServiceConnectionState: { status, description } },
});
const GENUINE = conn('fd', 'Pending', MSG, pe(FD_SUB, 'eafd-abc123'));

function run(list, extraArgs = ['--request-message', MSG]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakeaz-'));
  const posix = (p) => p.replace(/\\/g, '/');
  const log = path.join(dir, 'calls.log');
  const state = path.join(dir, 'approved');
  fs.writeFileSync(path.join(dir, 'list.json'), JSON.stringify({ value: list }));
  const fake = [
    '#!/usr/bin/env bash',
    `echo "$*" >> "${posix(log)}"`,
    'if [ "$1 $2" = "cloud show" ]; then echo "https://management.azure.com/"; exit 0; fi',
    'if [ "$1" = "rest" ] && [ "$3" = "get" ]; then',
    // After a PUT every Pending connection reads Approved, so the script's read-back can finish.
    `  if [ -f "${posix(state)}" ]; then jq '.value |= map(.properties.privateLinkServiceConnectionState.status = "Approved")' "${posix(path.join(dir, 'list.json'))}";`,
    `  else cat "${posix(path.join(dir, 'list.json'))}"; fi; exit 0`,
    'fi',
    `if [ "$1" = "rest" ] && [ "$3" = "put" ]; then touch "${posix(state)}"; exit 0; fi`,
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'az'), fake, { mode: 0o755 });
  const r = spawnSync('bash', [SCRIPT, '--cae-id', CAE, '--timeout-seconds', '5', '--interval-seconds', '1', ...extraArgs], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, RM_ENDPOINT: '' },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  const puts = calls.split('\n').filter((l) => l.startsWith('rest --method put ')).map((l) => new URL(l.split(' --url ')[1].split(' ')[0]).pathname);
  return { r, puts, out: `${r.stdout}\n${r.stderr}` };
}

test('a genuine connection (eafd-* endpoint, foreign subscription, exact message) IS approved', () => {
  const { r, puts, out } = run([GENUINE]);
  assert.equal(r.status, 0, out);
  // Positive half of the pair: breaks if the filter rejects Front Door's own connection (the deploy would 504 forever).
  assert.deepEqual(puts, [`${CAE}/privateEndpointConnections/fd`]);
});

test('an eafd-* endpoint in a foreign subscription WITHOUT the exact message is NOT approved (the #5558 shape)', () => {
  // Breaks on the old status-only filter: it approved every Pending connection, including this attacker-shaped one.
  const forged = conn('evil', 'Pending', `${MSG} extra`, pe(FD_SUB, 'eafd-evil'));
  const { r, puts, out } = run([forged]);
  assert.notEqual(r.status, 0, out);
  assert.deepEqual(puts, [], 'nothing may be approved');
  assert.match(out, /REFUSED, nothing approved/);
});

test('the message alone is not enough: wrong resource-group shape, or the environment\'s own subscription, is refused', () => {
  for (const [label, peId] of [
    ['non-eafd resource group', pe(FD_SUB, 'attacker-rg')],
    ['same subscription as the environment', pe(OWN_SUB, 'eafd-abc123')],
  ]) {
    // Each breaks if its half of the shape check is dropped (the message matches exactly in both).
    const { r, puts, out } = run([conn('x', 'Pending', MSG, peId)]);
    assert.notEqual(r.status, 0, `${label}: ${out}`);
    assert.deepEqual(puts, [], `${label}: must not approve`);
    assert.match(out, /REFUSED, nothing approved/, label);
  }
});

test('a genuine connection alongside a stray Pending one: the run fails closed and approves NOTHING', () => {
  const stray = conn('stray', 'Pending', 'hello', pe(FD_SUB, 'eafd-zzz'));
  const { r, puts, out } = run([GENUINE, stray]);
  assert.notEqual(r.status, 0, out);
  assert.deepEqual(puts, [], 'the genuine one must not be approved while a stray awaits a human');
  assert.match(out, /stray/);
});

test('two connections that both look genuine are ambiguous: nothing approved', () => {
  const twin = conn('fd2', 'Pending', MSG, pe(FD_SUB, 'eafd-other'));
  const { r, puts, out } = run([GENUINE, twin]);
  assert.notEqual(r.status, 0, out);
  assert.deepEqual(puts, []);
  assert.match(out, /AMBIGUOUS/);
});

test('subscription comparison ignores case: the environment\'s own subscription in UPPER case is still the same subscription (refused)', () => {
  // Breaks if only one side is lowercased (or neither): ARM returns ids in mixed case, so this own-subscription endpoint
  // would be taken as foreign and approved.
  const upper = OWN_SUB.toUpperCase();
  // Guard the fixture: the two spellings must differ as text, or no casing bug could make this fail.
  assert.notEqual(upper, OWN_SUB);
  const { r, puts, out } = run([conn('z', 'Pending', MSG, pe(upper, 'eafd-abc123'))]);
  assert.notEqual(r.status, 0, out);
  assert.deepEqual(puts, []);
});

test('an already-Approved connection whose description was rewritten at approval, with nothing Pending, exits 0 and approves nothing', () => {
  // The #5571 shape: approval overwrote the description. Breaks if Approved connections are compared to the request message
  // (it would be seen as a stray and the run would fail) or if the script re-approves it (a PUT would appear).
  const approved = conn('fd', 'Approved', 'Auto-approved by CSA Loom deploy (Front Door -> Container Apps env)', pe(FD_SUB, 'eafd-abc123'));
  const { r, puts, out } = run([approved]);
  assert.equal(r.status, 0, out);
  assert.deepEqual(puts, []);
});

test('without --request-message the script still approves a Pending connection (console callers unchanged)', () => {
  const plain = conn('c', 'Pending', 'anything', pe(OWN_SUB, 'rg'));
  const { r, puts, out } = run([plain], []);
  assert.equal(r.status, 0, out);
  assert.equal(puts.length, 1);
});

test('deploy-health passes the issuer origin\'s exact request message (lifted from afd-issuer.bicep, not transcribed)', () => {
  const bicep = fs.readFileSync(path.join(REPO_ROOT, 'platform/fiab/bicep/modules/health/afd-issuer.bicep'), 'utf8');
  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/deploy-health.yml'), 'utf8');
  const m = bicep.match(/requestMessage: '([^']+)'/);
  assert.ok(m, 'afd-issuer.bicep no longer sets requestMessage');
  // Breaks if the workflow drops --request-message or the two strings drift (the approval would refuse the real connection).
  assert.ok(wf.includes(`approve-cae-private-endpoints.sh --cae-id "$CAE_ID" --require-one --request-message '${m[1]}'`));
  assert.equal(m[1], MSG);
});
