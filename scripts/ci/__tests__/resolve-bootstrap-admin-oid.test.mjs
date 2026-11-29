/**
 * resolve-bootstrap-admin-oid.test.mjs — the sovereign bootstrap-admin OID
 * producer (refs #5533).
 *
 * Every test names the value that would break it (assertion-design.md). Azure
 * is never called: `exec` is a stub that answers the way `az` answers, and
 * records what it was asked, so the Graph URL the resolver builds is asserted
 * against the cloud the stub claims to be in.
 *
 * Run: node --test scripts/ci/__tests__/resolve-bootstrap-admin-oid.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  decideAdminOid,
  listGroupUserIds,
  pickGroupMember,
  readLiveBinding,
  main,
} from '../resolve-bootstrap-admin-oid.mjs';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const GROUP = 'dddddddd-4444-4444-8444-444444444444';
const PLACEHOLDER = '00000000-0000-0000-0000-000000000001';
const GOV_GRAPH = 'https://graph.microsoft.us';
const noSleep = () => {};

/**
 * A fake `az`. `console` is the env array the live app returns (or an error
 * string), `users` the group's user ids per page (or an error string),
 * `graph` what `az cloud show` reports.
 */
function fakeAz({ console: live = [], users = [[]], graph = GOV_GRAPH } = {}) {
  const calls = [];
  const exec = (args) => {
    calls.push(args);
    if (args[0] === 'cloud') {
      if (graph instanceof Error) return { code: 1, stdout: '', stderr: graph.message };
      return { code: 0, stdout: `${graph}\n`, stderr: '' };
    }
    if (args[0] === 'containerapp') {
      if (typeof live === 'string') return { code: 1, stdout: '', stderr: live };
      return { code: 0, stdout: JSON.stringify([live]), stderr: '' };
    }
    if (args[0] === 'rest') {
      if (typeof users === 'string') return { code: 1, stdout: '', stderr: users };
      const url = args[args.indexOf('--url') + 1];
      const page = url.includes('page=') ? Number(url.split('page=')[1]) : 0;
      const body = { value: (users[page] || []).map((id) => ({ id })) };
      if (page + 1 < users.length) body['@odata.nextLink'] = `${graph}/v1.0/next?page=${page + 1}`;
      return { code: 0, stdout: JSON.stringify(body), stderr: '' };
    }
    throw new Error(`unexpected az call: ${args.join(' ')}`);
  };
  return { exec, calls };
}

// ---------------------------------------------------------------------------
// decideAdminOid — precedence. Breaking value: any reorder of the four tiers.
// ---------------------------------------------------------------------------
test('PRECEDENCE: explicit > repo var > carried > derived (each tier distinct, so a swap is visible)', () => {
  const carried = { status: 'resolved', value: C };
  const derived = { status: 'resolved', ids: [A] };
  assert.equal(decideAdminOid({ explicit: B, repoVar: C, carried, derived }).oid, B);
  assert.equal(decideAdminOid({ repoVar: B, carried, derived }).oid, B);
  assert.equal(decideAdminOid({ carried: { status: 'resolved', value: B }, derived }).oid, B);
  const d = decideAdminOid({ carried: { status: 'empty' }, derived, groupId: GROUP });
  assert.equal(d.oid, A);
  assert.match(d.source, /derived from the admin group/);
});

test('an unusable EXPLICIT value refuses — breaking value: a comma list accepted', () => {
  const r = decideAdminOid({ explicit: `${A},${B}`, derived: { status: 'resolved', ids: [C] } });
  assert.equal(r.ok, false);
  assert.match(r.error, /comma-separated/);
  // Positive pair: the same single value is accepted.
  assert.equal(decideAdminOid({ explicit: A }).oid, A);
});

test('a placeholder on the live console is NOT carried; the group is derived instead', () => {
  const r = decideAdminOid({ carried: { status: 'resolved', value: PLACEHOLDER }, derived: { status: 'resolved', ids: [B] } });
  assert.equal(r.oid, B, 'breaking value: carrying the 0000…0001 placeholder');
  assert.equal(r.warnings.length, 1);
});

test('an UNREADABLE console refuses (UNKNOWN, not absent) — breaking value: deriving over it', () => {
  for (const status of ['denied', 'transient', 'unknown']) {
    const r = decideAdminOid({ carried: { status, detail: 'x' }, derived: { status: 'resolved', ids: [A] } });
    assert.equal(r.ok, false, status);
    assert.match(r.error, /UNKNOWN, not absent/);
  }
  // Positive pair: a MEASURED absence (app not found = greenfield) falls through to derive.
  assert.equal(decideAdminOid({ carried: { status: 'app-not-found' }, derived: { status: 'resolved', ids: [A] } }).oid, A);
});

test('a refused Graph read refuses with the permission to grant — breaking value: treating it as "no users"', () => {
  const r = decideAdminOid({ carried: { status: 'absent' }, derived: { status: 'denied', detail: 'Authorization_RequestDenied' }, groupId: GROUP });
  assert.equal(r.ok, false);
  assert.match(r.error, /GroupMember\.Read\.All/);
  assert.match(r.error, /UNKNOWN, not "no users"/);
});

test('a group with ZERO users yields an EMPTY oid plus a warning (Commercial group-only parity), not a refusal', () => {
  const r = decideAdminOid({ carried: { status: 'absent' }, derived: { status: 'resolved', ids: [] }, groupId: GROUP });
  assert.equal(r.ok, true);
  assert.equal(r.oid, '');
  assert.match(r.warnings[0], /no USER members/);
});

test('pickGroupMember is DETERMINISTIC: lowest id wins regardless of order — breaking value: first-returned', () => {
  assert.equal(pickGroupMember([C, A, B]), A);
  assert.equal(pickGroupMember([B, C]), B);
  assert.equal(pickGroupMember(['not-a-guid', PLACEHOLDER]), '', 'invalid and placeholder ids are never picked');
});

// ---------------------------------------------------------------------------
// Cloud-endpoint selection — the Graph base comes from `az cloud show`.
// ---------------------------------------------------------------------------
test('CLOUD: the group read goes to the ACTIVE cloud Graph — breaking value: a hard-coded graph.microsoft.com', () => {
  for (const graph of [GOV_GRAPH, 'https://graph.microsoft.com']) {
    const { exec, calls } = fakeAz({ console: [], users: [[B]], graph });
    const logs = [];
    const code = main({ ADMIN_GROUP_ID: GROUP, CONSOLE_RG: 'rg-csa-loom-admin-usgovvirginia', DEPLOY_APPS_ENABLED: 'true' }, { exec, log: (l) => logs.push(l), sleep: noSleep });
    assert.equal(code, 0, logs.join('\n'));
    const rest = calls.find((c) => c[0] === 'rest');
    const url = rest[rest.indexOf('--url') + 1];
    assert.ok(url.startsWith(`${graph}/v1.0/groups/${GROUP}/transitiveMembers/microsoft.graph.user`), url);
  }
});

test('CLOUD: an unreadable `az cloud show` REFUSES — breaking value: falling back to a Commercial literal', () => {
  const { exec, calls } = fakeAz({ console: [], users: [[B]], graph: new Error('ERROR: cloud registry unreadable') });
  const logs = [];
  const code = main({ ADMIN_GROUP_ID: GROUP, CONSOLE_RG: 'rg', DEPLOY_APPS_ENABLED: 'true' }, { exec, log: (l) => logs.push(l), sleep: noSleep });
  assert.equal(code, 1);
  assert.equal(calls.filter((c) => c[0] === 'rest').length, 0, 'no Graph call may be made without a resolved endpoint');
  assert.match(logs.join('\n'), /Graph endpoint could not be read/);
});

test('Graph PAGING is followed — breaking value: reading only page 1 (the lowest id is on page 2)', () => {
  const { exec } = fakeAz({ users: [[C], [A]] });
  const r = listGroupUserIds({ groupId: GROUP, base: GOV_GRAPH, exec, sleep: noSleep });
  assert.deepEqual(r, { status: 'resolved', ids: [C, A] });
  assert.equal(pickGroupMember(r.ids), A);
});

test('readLiveBinding classifies a 403 as denied and a missing RG as app-not-found', () => {
  assert.equal(readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: 'ERROR: (AuthorizationFailed) does not have authorization' }).exec, sleep: noSleep }).status, 'denied');
  assert.equal(readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: "ERROR: Resource group 'rg' could not be found." }).exec, sleep: noSleep }).status, 'app-not-found');
  const ok = readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: B }] }).exec, sleep: noSleep });
  assert.deepEqual(ok, { status: 'resolved', value: B });
});

// ---------------------------------------------------------------------------
// main — end to end over the stub.
// ---------------------------------------------------------------------------
test('main CARRIES the live value and makes NO Graph call — breaking value: re-deriving every run', () => {
  const { exec, calls } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[A]] });
  const dir = mkdtempSync(path.join(tmpdir(), 'rbao-'));
  try {
    const env = { ADMIN_GROUP_ID: GROUP, CONSOLE_RG: 'rg', DEPLOY_APPS_ENABLED: 'true', GITHUB_ENV: path.join(dir, 'env'), GITHUB_OUTPUT: path.join(dir, 'out') };
    assert.equal(main(env, { exec, log: () => {}, sleep: noSleep }), 0);
    assert.equal(calls.filter((c) => c[0] === 'rest' || c[0] === 'cloud').length, 0);
    assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), `LOOM_TENANT_ADMIN_OID=${C}\n`);
    assert.match(readFileSync(env.GITHUB_OUTPUT, 'utf8'), new RegExp(`tenant_admin_oid=${C}\ntenant_admin_oid_source=carried from the live loom-console\n`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main with DEPLOY_APPS_ENABLED=false makes NO az call and binds nothing — breaking value: any read', () => {
  const { exec, calls } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[A]] });
  const dir = mkdtempSync(path.join(tmpdir(), 'rbao-'));
  try {
    const env = { ADMIN_GROUP_ID: GROUP, CONSOLE_RG: 'rg', DEPLOY_APPS_ENABLED: 'false', GITHUB_ENV: path.join(dir, 'env') };
    assert.equal(main(env, { exec, log: () => {}, sleep: noSleep }), 0);
    assert.equal(calls.length, 0);
    assert.equal(readFileSync(env.GITHUB_ENV, 'utf8'), 'LOOM_TENANT_ADMIN_OID=\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
