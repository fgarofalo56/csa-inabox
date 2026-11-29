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
  listGroupUsers,
  pickGroupMember,
  readLiveBinding,
  verifyCarried,
  GRAPH_PERMISSION_REMEDIATION,
  main,
} from '../resolve-bootstrap-admin-oid.mjs';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const GROUP = 'dddddddd-4444-4444-8444-444444444444';
const PLACEHOLDER = '00000000-0000-0000-0000-000000000001';
const GOV_GRAPH = 'https://graph.microsoft.us';
const noSleep = () => {};
const on = (id) => ({ id, accountEnabled: true });
const off = (id) => ({ id, accountEnabled: false });

/**
 * A fake `az`. `console` is the env array the live app returns (or an error
 * string); `users` the group's user objects per page (or an error string);
 * `directory` maps a user id to { accountEnabled, groups } for the carried
 * check (absent id => Graph 404); `graph` is what `az cloud show` reports.
 */
function fakeAz({ console: live = [], users = [[]], directory = {}, graph = GOV_GRAPH } = {}) {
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
      const url = args[args.indexOf('--url') + 1];
      const u = url.match(/\/v1\.0\/users\/([^/?]+)(\/checkMemberGroups)?/);
      if (u) {
        const entry = directory[u[1]];
        if (!entry) return { code: 1, stdout: '', stderr: 'ERROR: Not Found({"error":{"code":"Request_ResourceNotFound"}})' };
        if (u[2]) {
          const asked = JSON.parse(args[args.indexOf('--body') + 1]).groupIds;
          return { code: 0, stdout: JSON.stringify({ value: asked.filter((g) => entry.groups.includes(g)) }), stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify({ id: u[1], accountEnabled: entry.accountEnabled }), stderr: '' };
      }
      if (typeof users === 'string') return { code: 1, stdout: '', stderr: users };
      const page = url.includes('page=') ? Number(url.split('page=')[1]) : 0;
      const body = { value: users[page] || [] };
      if (page + 1 < users.length) body['@odata.nextLink'] = `${graph}/v1.0/next?page=${page + 1}`;
      return { code: 0, stdout: JSON.stringify(body), stderr: '' };
    }
    throw new Error(`unexpected az call: ${args.join(' ')}`);
  };
  return { exec, calls };
}

const runMain = (env, deps) => {
  const logs = [];
  const dir = mkdtempSync(path.join(tmpdir(), 'rbao-'));
  try {
    const full = { ADMIN_GROUP_ID: GROUP, CONSOLE_RG: 'rg', DEPLOY_APPS_ENABLED: 'true', GITHUB_ENV: path.join(dir, 'env'), GITHUB_OUTPUT: path.join(dir, 'out'), ...env };
    const code = main(full, { log: (l) => logs.push(l), sleep: noSleep, ...deps });
    const read = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
    return { code, logs: logs.join('\n'), envFile: read(full.GITHUB_ENV), outFile: read(full.GITHUB_OUTPUT) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// ---------------------------------------------------------------------------
// decideAdminOid — precedence. Breaking value: any reorder of the four tiers.
// ---------------------------------------------------------------------------
test('PRECEDENCE: explicit > repo var > carried > derived (each tier distinct, so a swap is visible)', () => {
  const carried = { status: 'resolved', value: C };
  const derived = { status: 'resolved', users: [on(A)] };
  assert.equal(decideAdminOid({ explicit: B, repoVar: C, carried, derived }).oid, B);
  assert.equal(decideAdminOid({ repoVar: B, carried, derived }).oid, B);
  assert.equal(decideAdminOid({ carried: { status: 'resolved', value: B }, carriedCheck: { status: 'valid' }, derived }).oid, B);
  const d = decideAdminOid({ carried: { status: 'empty' }, derived, groupId: GROUP });
  assert.equal(d.oid, A);
  assert.match(d.source, /derived from the admin group/);
});

test('an unusable EXPLICIT value refuses — breaking value: a comma list accepted', () => {
  const r = decideAdminOid({ explicit: `${A},${B}`, derived: { status: 'resolved', users: [on(C)] } });
  assert.equal(r.ok, false);
  assert.match(r.error, /comma-separated/);
  assert.equal(decideAdminOid({ explicit: A }).oid, A, 'positive pair: the same single value is accepted');
});

test('a placeholder on the live console is NOT carried; the group is derived instead', () => {
  const r = decideAdminOid({ carried: { status: 'resolved', value: PLACEHOLDER }, derived: { status: 'resolved', users: [on(B)] } });
  assert.equal(r.oid, B, 'breaking value: carrying the 0000…0001 placeholder');
  assert.equal(r.warnings.length, 1);
});

test('an UNREADABLE console refuses (UNKNOWN, not absent) — breaking value: deriving over it', () => {
  for (const status of ['denied', 'transient', 'unknown']) {
    const r = decideAdminOid({ carried: { status, detail: 'x' }, derived: { status: 'resolved', users: [on(A)] } });
    assert.equal(r.ok, false, status);
    assert.match(r.error, /UNKNOWN, not absent/);
  }
  assert.equal(decideAdminOid({ carried: { status: 'app-not-found' }, derived: { status: 'resolved', users: [on(A)] } }).oid, A, 'a MEASURED absence falls through');
});

test('a refused Graph read names Directory.Read.All, who can consent, and the no-Graph explicit route (R7)', () => {
  const r = decideAdminOid({ carried: { status: 'absent' }, derived: { status: 'denied', detail: 'Authorization_RequestDenied' }, groupId: GROUP, repoVarName: 'FIAB_GOV_TENANT_ADMIN_OID' });
  assert.equal(r.ok, false);
  assert.match(r.error, /APPLICATION permission Directory\.Read\.All/);
  // Breaking value: a remediation that omits who can grant it (the operator's Gov account was refused).
  assert.match(r.error, /Global Administrator or Privileged Role Administrator/);
  // Since #5545 the explicit route IS true end to end (the sovereign refusal skips Graph for it).
  assert.match(r.error, /binds the OID with no Graph call/);
  assert.match(r.error, /UNKNOWN, not "no users"/);
  assert.equal(GRAPH_PERMISSION_REMEDIATION.includes('Directory.Read.All'), true);
});

// ---------------------------------------------------------------------------
// #5545 — the EXPLICIT path makes no Graph (or any az) call.
// ---------------------------------------------------------------------------
test('EXPLICIT repo variable: ZERO az calls, OID bound, explicit=true — breaking value: any Graph read', () => {
  const { exec, calls } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(A)]], directory: { [C]: { accountEnabled: true, groups: [GROUP] } } });
  const r = runMain({ REPO_VAR_OID: B, REPO_VAR_NAME: 'FIAB_GOV_TENANT_ADMIN_OID' }, { exec });
  assert.equal(r.code, 0, r.logs);
  assert.equal(calls.length, 0, `az was called: ${JSON.stringify(calls)}`);
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${B}\n`);
  assert.match(r.outFile, /tenant_admin_oid_explicit=true\n/);
});

test('EXPLICIT: a non-GUID repo variable is REFUSED with zero az calls — breaking value: binding "not-a-guid"', () => {
  const { exec, calls } = fakeAz({ users: [[on(A)]] });
  const r = runMain({ REPO_VAR_OID: 'not-a-guid', REPO_VAR_NAME: 'FIAB_GOV_TENANT_ADMIN_OID' }, { exec });
  assert.equal(r.code, 1);
  assert.equal(calls.length, 0);
  assert.match(r.logs, /FIAB_GOV_TENANT_ADMIN_OID repo variable is unusable/);
});

test('NO variable: falls back to DERIVE, which needs Graph, and is marked explicit=false', () => {
  const { exec, calls } = fakeAz({ console: [], users: [[on(A)]] });
  const r = runMain({}, { exec });
  assert.equal(r.code, 0, r.logs);
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${A}\n`);
  assert.ok(calls.some((c) => c[0] === 'rest'), 'breaking value: deriving without a Graph read');
  assert.match(r.outFile, /tenant_admin_oid_explicit=false\n/, 'breaking value: a derived oid flagged explicit (would skip the refusal)');
});

test('a group with ZERO enabled users yields an EMPTY oid plus a warning (Commercial group-only parity)', () => {
  const r = decideAdminOid({ carried: { status: 'absent' }, derived: { status: 'resolved', users: [off(A)] }, groupId: GROUP });
  assert.equal(r.ok, true);
  assert.equal(r.oid, '', 'breaking value: binding the only (disabled) member');
  assert.match(r.warnings[0], /no ENABLED user members/);
});

test('pickGroupMember is DETERMINISTIC (lowest id wins) and skips DISABLED users', () => {
  assert.equal(pickGroupMember([on(C), on(A), on(B)]), A, 'breaking value: first-returned');
  // Breaking value: a disabled lowest id being picked. A is lowest AND disabled, so only the filter yields B.
  assert.equal(pickGroupMember([off(A), on(C), on(B)]), B);
  assert.equal(pickGroupMember([on('not-a-guid'), on(PLACEHOLDER)]), '', 'invalid and placeholder ids are never picked');
});

// ---------------------------------------------------------------------------
// A carried OID must still be an enabled member of the admin group.
// ---------------------------------------------------------------------------
test('CARRY: a valid, enabled, still-member live OID is carried with NO member listing', () => {
  const { exec, calls } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(A)]], directory: { [C]: { accountEnabled: true, groups: [GROUP] } } });
  const r = runMain({}, { exec });
  assert.equal(r.code, 0, r.logs);
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${C}\n`, 'breaking value: re-deriving A over a still-valid C');
  assert.match(r.outFile, /tenant_admin_oid_source=carried from the live loom-console \(still an enabled admin-group member\)/);
  assert.equal(calls.filter((c) => c[0] === 'rest' && c[c.indexOf('--url') + 1].includes('/transitiveMembers/')).length, 0);
});

test('CARRY: a live OID REMOVED from the admin group is re-derived — breaking value: carrying C', () => {
  const { exec } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(A)]], directory: { [C]: { accountEnabled: true, groups: [] } } });
  const r = runMain({}, { exec });
  assert.equal(r.code, 0, r.logs);
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${A}\n`);
  assert.match(r.logs, /no longer a member of the admin group/);
});

test('CARRY: a live OID whose account is DISABLED is re-derived — breaking value: carrying C', () => {
  const { exec } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(A)]], directory: { [C]: { accountEnabled: false, groups: [GROUP] } } });
  const r = runMain({}, { exec });
  assert.equal(r.code, 0, r.logs);
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${A}\n`);
  assert.match(r.logs, /DISABLED/);
});

test('CARRY: a live OID that no longer exists (Graph 404) is re-derived', () => {
  const { exec } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(B)]], directory: {} });
  const r = runMain({}, { exec });
  assert.equal(r.envFile, `LOOM_TENANT_ADMIN_OID=${B}\n`);
});

test('CARRY: a DENIED membership check refuses with the permission — breaking value: carrying unverified', () => {
  const r = decideAdminOid({ carried: { status: 'resolved', value: C }, carriedCheck: { status: 'denied', detail: 'Authorization_RequestDenied' }, derived: { status: 'resolved', users: [on(A)] } });
  assert.equal(r.ok, false);
  assert.match(r.error, /Directory\.Read\.All/);
});

test('verifyCarried posts checkMemberGroups for THIS group to the active cloud Graph', () => {
  const { exec, calls } = fakeAz({ directory: { [C]: { accountEnabled: true, groups: [GROUP] } } });
  assert.deepEqual(verifyCarried({ oid: C, groupId: GROUP, base: GOV_GRAPH, exec, sleep: noSleep }), { status: 'valid' });
  const post = calls.find((c) => c.includes('POST'));
  assert.equal(post[post.indexOf('--url') + 1], `${GOV_GRAPH}/v1.0/users/${C}/checkMemberGroups`);
  assert.deepEqual(JSON.parse(post[post.indexOf('--body') + 1]), { groupIds: [GROUP] });
});

// ---------------------------------------------------------------------------
// Cloud-endpoint selection — the Graph base comes from `az cloud show`.
// ---------------------------------------------------------------------------
test('CLOUD: the group read goes to the ACTIVE cloud Graph — breaking value: a hard-coded graph.microsoft.com', () => {
  for (const graph of [GOV_GRAPH, 'https://graph.microsoft.com']) {
    const { exec, calls } = fakeAz({ console: [], users: [[on(B)]], graph });
    const r = runMain({ CONSOLE_RG: 'rg-csa-loom-admin-usgovvirginia' }, { exec });
    assert.equal(r.code, 0, r.logs);
    const rest = calls.find((c) => c[0] === 'rest');
    const url = rest[rest.indexOf('--url') + 1];
    assert.ok(url.startsWith(`${graph}/v1.0/groups/${GROUP}/transitiveMembers/microsoft.graph.user?$select=id,accountEnabled`), url);
  }
});

test('CLOUD: an unreadable `az cloud show` REFUSES — breaking value: falling back to a Commercial literal', () => {
  const { exec, calls } = fakeAz({ console: [], users: [[on(B)]], graph: new Error('ERROR: cloud registry unreadable') });
  const r = runMain({}, { exec });
  assert.equal(r.code, 1);
  assert.equal(calls.filter((c) => c[0] === 'rest').length, 0, 'no Graph call may be made without a resolved endpoint');
  assert.match(r.logs, /Graph endpoint could not be read/);
});

test('Graph PAGING is followed — breaking value: reading only page 1 (the lowest id is on page 2)', () => {
  const { exec } = fakeAz({ users: [[on(C)], [on(A)]] });
  const r = listGroupUsers({ groupId: GROUP, base: GOV_GRAPH, exec, sleep: noSleep });
  assert.deepEqual(r, { status: 'resolved', users: [on(C), on(A)] });
  assert.equal(pickGroupMember(r.users), A);
});

test('readLiveBinding classifies a 403 as denied and a missing RG as app-not-found', () => {
  assert.equal(readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: 'ERROR: (AuthorizationFailed) does not have authorization' }).exec, sleep: noSleep }).status, 'denied');
  assert.equal(readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: "ERROR: Resource group 'rg' could not be found." }).exec, sleep: noSleep }).status, 'app-not-found');
  const ok = readLiveBinding({ app: 'loom-console', rg: 'rg', exec: fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: B }] }).exec, sleep: noSleep });
  assert.deepEqual(ok, { status: 'resolved', value: B });
});

test('main with DEPLOY_APPS_ENABLED=false makes NO az call and binds nothing — breaking value: any read', () => {
  const { exec, calls } = fakeAz({ console: [{ name: 'LOOM_TENANT_ADMIN_OID', value: C }], users: [[on(A)]] });
  const r = runMain({ DEPLOY_APPS_ENABLED: 'false' }, { exec });
  assert.equal(r.code, 0);
  assert.equal(calls.length, 0);
  assert.equal(r.envFile, 'LOOM_TENANT_ADMIN_OID=\n');
});
