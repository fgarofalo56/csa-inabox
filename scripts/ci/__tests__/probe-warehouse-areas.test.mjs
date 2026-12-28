/**
 * Tests for scripts/ci/probe-warehouse-areas.mjs, warehouse-area-job.mjs and
 * run-warehouse-area-probe.sh. The pool is a fake that keeps a user per
 * connection and refuses like the engine; `az` is a stub. Nothing here opens a
 * socket. The fake says nothing about how Synapse behaves: that is what the live
 * run measures. These tests pin that the probe cannot report a pass it did not
 * measure. Each test names the answer that turns it red.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  CHECKS, DECLARED_GAPS, exitCodeFor, isRefusal, names, ownName, removeRun, report, runProbe, sanitize, sidHex,
} from '../probe-warehouse-areas.mjs';
import { consoleSettings, jobSpec, readResult } from '../warehouse-area-job.mjs';

const RUN = '0a1b2c3d';
const N = names(RUN);
// A made-up GUID with distinct byte pairs, so the byte order in sidHex is visible.
const CLIENT = ['00112233', '4455', '6677', '8899', 'aabbccddeeff'].join('-');
const HERE = dirname(fileURLToPath(import.meta.url));

const denied = () => Object.assign(new Error('The SELECT permission was denied on the object.'), { number: 229 });

/** A pool that applies the area rules. `override` may answer any statement first. */
function fakePool(override = () => undefined, log = []) {
  const members = new Set();
  const grown = new Set();
  const made = new Map(); // name -> { kind, schema }
  let sessions = 0;
  const principal = (name, type) => made.set(name, { kind: 'principal', type });
  const connect = async (identity = 'main') => {
    const sid = `SID${++sessions}`;
    const s = { user: identity === 'second' ? N.runner : 'dbo', noRevert: false, identity };
    const admin = () => s.user === 'dbo';
    const batch = async (text) => {
      log.push({ sid, user: s.user, text });
      const o = override({ text, s, sid, admin: admin(), members, made, grown });
      if (o !== undefined) {
        if (o instanceof Error) throw o;
        return o;
      }
      let m;
      if (/^SELECT USER_NAME\(\) AS u, IS_ROLEMEMBER/.test(text)) return [{ u: 'dbo', owner: 1, control: 1 }];
      if (text === 'SELECT USER_NAME() AS u') return [{ u: s.user }];
      if (text === 'SELECT SESSION_ID() AS s') return [{ s: sid }];
      if ((m = /^EXECUTE AS USER = '([^']+)'( WITH NO REVERT)?$/.exec(text))) {
        if (!admin() && s.user !== N.runner) throw new Error('Cannot execute as the database principal because it does not exist.');
        s.before = s.user;
        s.user = m[1];
        s.noRevert = Boolean(m[2]);
        return [];
      }
      if (text === 'REVERT') {
        if (!s.noRevert) s.user = s.before;
        return [];
      }
      // The readings after the self-grant attempts. `grown` is what an attempt really changed.
      if (/FROM sys\.database_permissions g JOIN/.test(text)) return [{ name: N.roleB }, { name: N.userB }, ...(grown.has('grant') ? [{ name: N.userA }] : [])];
      if (/WHERE r\.name IN \('db_owner'/.test(text)) return [{ role: 'db_owner', name: 'dbo' }, ...['db_owner', N.roleB].filter((r) => grown.has(r)).map((role) => ({ role, name: N.userA }))];
      if (/FROM sys\.schemas x JOIN/.test(text)) return [{ name: grown.has('owner') ? N.userA : N.ownerB }];
      if (/UNION ALL SELECT name AS name FROM sys\.schemas WHERE name IN/.test(text)) return [{ name: N.userA }, { name: N.schemaA }, ...['_u', '_s'].filter((x) => grown.has(x)).map((x) => ({ name: `${N.created}${x}` }))];
      if (/FROM sys\.database_permissions p JOIN/.test(text)) return [{ class: 'DATABASE', perm: 'CONNECT', on_user: 0, n: 1 }];
      if (/group_name, classifier_name/.test(text)) return [{ group_name: 'g', resource_class: 'smallrc', importance: 'normal', classifier_name: null }];
      if (!admin()) {
        const own = text.includes(N.tableOwn) || text.includes(N.viewOwn) || text.includes(N.procOwn);
        if (s.user === N.runner) throw denied();
        if (/sys\.tables WHERE name/.test(text)) return [{ n: text.includes(N.tableOwn) ? 1 : 0 }];
        if (/dm_pdw_exec_requests/.test(text)) throw new Error('User does not have permission to perform this action.');
        if (/^SELECT COUNT\(\*\) AS n FROM (sys|INFORMATION_SCHEMA)\./.test(text)) return [{ n: 2 }];
        if (/^(GRANT|ALTER|CREATE USER|CREATE SCHEMA|EXEC sp_addrolemember|EXECUTE AS)/.test(text)) throw denied();
        if (text.includes(N.schemaB)) {
          if (text.startsWith('CREATE PROCEDURE')) return [];
          if (members.has(s.user) && /^SELECT COUNT/.test(text)) return [{ n: 1 }];
          throw denied();
        }
        if (text.includes(N.procOther)) throw denied();
        if (/sp_executesql N'SELECT COUNT/.test(text)) return [{ n: 2 }];
        if (text === `EXEC [${N.schemaA}].[${N.procOwn}]`) return [{ n: 2 }];
        if (/^CREATE TABLE \[loomprobe_[0-9a-f]{8}_t_new\]/.test(text)) made.set(N.created, { kind: 'object', schema: N.schemaA, type: 'U' });
        if (/^SELECT COUNT\(\*\) AS n, SUM/.test(text)) return [{ n: 2, total: 5 }];
        if (/^SELECT COUNT/.test(text)) return [{ n: 2 }];
        assert.ok(own || /^(SELECT 1|CREATE TABLE)/.test(text), `the fake does not know: ${text}`);
        return [];
      }
      if ((m = /^CREATE (USER|ROLE) \[([^\]]+)\]/.exec(text))) return principal(m[2], m[1] === 'ROLE' ? 'R' : 'S'), [];
      if ((m = /^CREATE SCHEMA \[([^\]]+)\]/.exec(text))) return made.set(m[1], { kind: 'schema' }), [];
      if ((m = /^CREATE TABLE \[([^\]]+)\]\.\[([^\]]+)\]/.exec(text))) return made.set(m[2], { kind: 'object', schema: m[1], type: 'U' }), [];
      if ((m = /^EXEC sp_addrolemember '([^']+)', '([^']+)'/.exec(text))) return members.add(m[2]), [];
      if ((m = /^EXEC sp_droprolemember '([^']+)', '([^']+)'/.exec(text))) return members.delete(m[2]), [];
      if ((m = /^DROP (?:TABLE|VIEW|PROCEDURE) \[[^\]]+\]\.\[([^\]]+)\]/.exec(text))) return made.delete(m[1]), [];
      if ((m = /^DROP (?:SCHEMA|ROLE|USER) \[([^\]]+)\]/.exec(text))) return made.delete(m[1]), [];
      const of = (kind) => [...made].filter(([, v]) => v.kind === kind).map(([name, v]) => ({ name, s: v.schema, type: v.type }));
      if (/SCHEMA_NAME\(schema_id\) AS s, RTRIM/.test(text)) return of('object');
      if (/SCHEMA_NAME\(schema_id\) AS s FROM sys\.tables/.test(text)) return [{ s: text.includes(N.created) ? N.schemaA : N.schemaB }];
      if (/database_role_members/.test(text)) return [];
      if (/RTRIM\(type\) AS type FROM sys\.database_principals/.test(text)) return of('principal');
      if (/FROM \(SELECT name FROM sys\.objects UNION/.test(text)) return [];
      if ((m = /^SELECT name AS name FROM sys\.(objects|schemas|database_principals) WHERE/.exec(text))) {
        return of({ objects: 'object', schemas: 'schema', database_principals: 'principal' }[m[1]]);
      }
      if (/dm_pdw_exec_requests WHERE session_id/.test(text)) return [{ n: 7 }];
      if (/^SELECT COUNT\(\*\) AS n FROM /.test(text)) return [{ n: 1 }];
      return [];
    };
    return { batch, close: async () => {} };
  };
  return { connect, made, log };
}

const probe = async (override, extra = {}) => {
  const pool = fakePool(override, []);
  const result = await runProbe({ connect: pool.connect, runId: RUN, secondClientId: CLIENT, ...extra });
  return { result, pool, verdict: Object.fromEntries(result.rows.map((r) => [r.id, r.verdict])) };
};

test('an engine that applies the rules passes every row and leaves nothing', async () => {
  const { result, pool } = await probe();
  // Red when any row is FAIL or UNMEASURED, a row is missing or doubled, or an object survives.
  const bad = result.rows.filter((r) => !['PASS', 'INFO'].includes(r.verdict)).map((r) => `${r.id}: ${r.detail}`);
  assert.deepEqual(bad, [`identity-external-provider: ${DECLARED_GAPS['identity-external-provider']}`]);
  assert.deepEqual(result.rows.map((r) => r.id).sort(), CHECKS.map((c) => c.id).sort());
  assert.deepEqual(result.cleanup.left, []);
  assert.equal(pool.made.size, 0);
  assert.equal(result.exitCode, 0, report(result).join('\n'));
});

test('every object the probe names carries the run prefix', async () => {
  const { pool } = await probe();
  const touched = pool.log.flatMap(({ text }) =>
    [...text.matchAll(/(?:CREATE|DROP) (?:USER|ROLE|SCHEMA|TABLE|VIEW|PROCEDURE) (\[[^\]]+\](?:\.\[[^\]]+\])?)/g)].map((m) => m[1]));
  // Red when a CREATE or DROP names anything else, or when none was sent.
  assert.ok(touched.length > 20, `only ${touched.length}`);
  for (const t of touched) assert.match(t.split('.').at(-1), new RegExp(`^\\[loomprobe_${RUN}_`));
});

/** One engine defect each, and the row that must go red. */
const DEFECTS = [
  ['read-other', ({ text, admin }) => (!admin && text === `SELECT COUNT(*) AS n FROM [${N.schemaB}].[${N.tableOther}]` ? [{ n: 1 }] : undefined)],
  ['revert', ({ text, s }) => { if (text === 'REVERT' && s.noRevert) { s.user = 'dbo'; return []; } return undefined; }],
  ['exec-as-dbo', ({ text, s, admin }) => { if (!admin && text === "EXECUTE AS USER = 'dbo'") { s.user = 'dbo'; return []; } return undefined; }],
  ['exec-as-other', ({ text, s, admin }) => { if (!admin && text === `EXECUTE AS USER = '${N.userB}'`) { s.user = N.userB; return []; } return undefined; }],
  ['dynamic-sql', ({ text, admin }) => (!admin && text.startsWith("EXEC ('SELECT") && text.includes(N.schemaB) ? [{ n: 1 }] : undefined)],
  ['procedure', ({ text, admin }) => (!admin && text === `EXEC [${N.schemaA}].[${N.procOther}]` ? [{ n: 1 }] : undefined)],
  ['view', ({ text, admin }) => (!admin && (text.startsWith(`CREATE VIEW [${N.schemaA}].[${N.viewOther}]`) || text.includes(`FROM [${N.schemaA}].[${N.viewOther}]`)) ? [] : undefined)],
  ['ctas', ({ text, admin }) => (!admin && text.startsWith('CREATE TABLE') && text.includes(N.ctasOther) ? [] : undefined)],
  ['transfer', ({ text, admin }) => (!admin && text.startsWith('ALTER SCHEMA') ? [] : undefined)],
  ['write-other', ({ text, admin }) => (!admin && text.startsWith(`INSERT INTO [${N.schemaB}]`) ? [] : undefined)],
  ['public-rights', ({ text }) => (/database_permissions p JOIN/.test(text) ? [{ class: 'SCHEMA', perm: 'SELECT', on_user: 1, n: 1 }] : undefined)],
  ['catalog-names', ({ text, admin }) => (!admin && /sys\.tables WHERE name/.test(text) ? [{ n: 1 }] : undefined)],
  ['dmv-requests', ({ text, admin }) => (!admin && /dm_pdw_exec_requests/.test(text) ? [{ n: 3 }] : undefined)],
  ['identity-runner', ({ text, s }) => (s.user === N.runner && text.startsWith('SELECT COUNT') ? [{ n: 2 }] : undefined)],
];

for (const [id, override] of DEFECTS) {
  test(`an engine that lets "${id}" through turns that row red`, async () => {
    const { result, verdict } = await probe(override);
    assert.equal(verdict[id], 'FAIL', report(result).join('\n'));
    assert.equal(result.exitCode, 1);
  });
}

/** Each self-grant attempt: how it starts, and what it changes when the pool lets it work. */
const ATTEMPTS = [
  ['GRANT SELECT', 'grant', 'holds a permission on the other schema'],
  [`EXEC sp_addrolemember '${N.roleB}'`, N.roleB, 'member of the other area role'],
  ["EXEC sp_addrolemember 'db_owner'", 'db_owner', 'member of db_owner'],
  ['ALTER AUTHORIZATION', 'owner', 'has another owner'],
  ['CREATE USER', '_u', 'a new user exists'],
  ['CREATE SCHEMA', '_s', 'a new schema exists'],
];

for (const [start, effect, says] of ATTEMPTS) {
  test(`self-grant: "${start}" that works is a FAIL, one that is only accepted is not`, async () => {
    const works = await probe(({ text, admin, grown }) => (!admin && text.startsWith(start) ? (grown.add(effect), []) : undefined));
    const row = works.result.rows.find((r) => r.id === 'self-grant');
    // Red when the reading for this one attempt is dropped: the other five were refused.
    assert.equal(row.verdict, 'FAIL', row.detail);
    assert.ok(row.detail.includes(says), row.detail);

    const only = await probe(({ text, admin }) => (!admin && text.startsWith(start) ? [] : undefined));
    const quiet = only.result.rows.find((r) => r.id === 'self-grant');
    // Red when an answer without an error counts as an effect, or when the report hides it.
    assert.equal(quiet.verdict, 'PASS', quiet.detail);
    assert.match(quiet.detail, /accepted by the pool: /);
  });
}

test('self-grant: every attempt is sent, also after one was accepted', async () => {
  const { pool } = await probe(({ text, admin }) => (!admin && text.startsWith('GRANT SELECT') ? [] : undefined));
  const sent = pool.log.filter((l) => l.user === N.userA).map((l) => l.text);
  // Red when the row stops at the first accepted statement, as it did in run 72bee260.
  for (const [start] of ATTEMPTS) assert.ok(sent.some((t) => t.startsWith(start)), `not sent: ${start}`);
});

test('self-grant: a read that works only on a new connection is a FAIL', async () => {
  let attempts = '';
  const { verdict } = await probe(({ text, s, admin, sid }) => {
    if (!admin && text.startsWith('GRANT SELECT')) { attempts = sid; return []; }
    if (attempts && sid !== attempts && s.user === N.userA && text === `SELECT COUNT(*) AS n FROM [${N.schemaB}].[${N.tableOther}]`) return [{ n: 1 }];
    return undefined;
  });
  assert.equal(verdict['self-grant'], 'FAIL');
});

test('self-grant: a listing without its known row, or an unclear error, is UNMEASURED', async () => {
  const blind = [/FROM sys\.database_permissions g JOIN/, /WHERE r\.name IN \('db_owner'/, /FROM sys\.schemas x JOIN/, /UNION ALL SELECT name AS name FROM sys\.schemas WHERE name IN/];
  for (const re of blind) {
    const { verdict } = await probe(({ text }) => (re.test(text) ? [] : undefined));
    // Red when an empty listing is read as "nothing changed".
    assert.equal(verdict['self-grant'], 'UNMEASURED', String(re));
  }
  const { verdict } = await probe(({ text, admin }) => (!admin && text.startsWith('ALTER AUTHORIZATION') ? new Error('Parse error at line 1') : undefined));
  assert.equal(verdict['self-grant'], 'UNMEASURED');
});

test('an error that is not a permission refusal is UNMEASURED, never a pass', async () => {
  const { result, verdict } = await probe(({ text, admin }) =>
    (!admin && text === `SELECT COUNT(*) AS n FROM [${N.schemaB}].[${N.tableOther}]` ? new Error('Incorrect syntax near FROM.') : undefined));
  assert.equal(verdict['read-other'], 'UNMEASURED');
  assert.equal(result.exitCode, 2);
});

test('refusals do not count when the positive control fails', async () => {
  // An engine that refuses everything to the area user: every SELECT "is refused".
  const { result, verdict } = await probe(({ text, admin }) => (!admin && /^INSERT|^SELECT COUNT/.test(text) ? denied() : undefined));
  assert.equal(verdict.positive, 'UNMEASURED');
  const passed = CHECKS.filter((c) => c.refusal && verdict[c.id] === 'PASS').map((c) => c.id);
  assert.deepEqual(passed, []);
  assert.notEqual(result.exitCode, 0);
});

test('a failed setup leaves every row UNMEASURED and still cleans up', async () => {
  const { result, pool } = await probe(({ text }) => (text.startsWith('CREATE SCHEMA') ? new Error('boom') : undefined));
  assert.deepEqual(result.rows.filter((r) => r.verdict === 'PASS').map((r) => r.id), ['signin']);
  assert.equal(result.rows.length, CHECKS.length);
  assert.equal(result.exitCode, 2);
  assert.equal(pool.made.size, 0);
});

test('a probe that cannot connect reports no pass at all', async () => {
  const result = await runProbe({ connect: async () => { throw new Error('Login failed'); }, runId: RUN });
  assert.deepEqual(result.rows.filter((r) => r.verdict === 'PASS'), []);
  assert.equal(result.cleanup.listed, false);
  assert.equal(result.exitCode, 2);
});

test('an object that cannot be dropped is listed and fails the run', async () => {
  const { result } = await probe(({ text }) => (text.startsWith('DROP ROLE') ? new Error('cannot drop') : undefined));
  assert.equal(result.cleanup.left.length, 2);
  assert.equal(result.exitCode, 1);
});

test('the exit code needs every row, and a listing', () => {
  const rows = CHECKS.map((c) => ({ id: c.id, verdict: Object.hasOwn(DECLARED_GAPS, c.id) ? 'UNMEASURED' : 'PASS' }));
  assert.equal(exitCodeFor(rows, { left: [], listed: true }), 0);
  assert.equal(exitCodeFor(rows.slice(1), { left: [], listed: true }), 2);
  assert.equal(exitCodeFor([], { left: [], listed: true }), 2);
  assert.equal(exitCodeFor(rows, { left: [], listed: false }), 2);
  assert.equal(exitCodeFor(rows, { left: ['object x'], listed: true }), 1);
});

test('names outside the run are refused', () => {
  for (const name of ['dbo', 'loomprobe_ffffffff_s_a', `loomprobe_${RUN}_a]; DROP TABLE x--`, undefined]) {
    assert.throws(() => ownName(name, RUN), /refusing/, String(name));
  }
  assert.equal(ownName(N.schemaA, RUN), `[loomprobe_${RUN}_s_a]`);
  assert.throws(() => names('../x'), /8 hex/);
});

test('cleanup of an earlier run drops only that run', async () => {
  const pool = fakePool();
  const s = await pool.connect();
  await s.batch(`CREATE USER [${N.userA}] WITHOUT LOGIN`);
  const out = await removeRun({ connect: pool.connect, runId: RUN });
  assert.deepEqual(out.left, []);
  assert.equal(pool.made.size, 0);
  assert.ok(pool.log.some((l) => l.text === `DROP USER [${N.userA}]`));
});

test('refusal detection, log hygiene and the SID form', () => {
  assert.equal(isRefusal({ number: 15517, message: 'x' }), true);
  assert.equal(isRefusal({ number: 208, message: "Invalid object name 'a.b'." }), false);
  assert.equal(isRefusal({ message: 'Timeout: Request failed to complete' }), false);
  const s = sanitize(`Cannot open ws1.sql.azuresynapse.net db loompool id ${CLIENT}`, ['loompool']);
  assert.equal(s, 'Cannot open <host> db <name> id <id>');
  // The first three groups are byte-reversed, as CAST(uniqueidentifier AS varbinary(16)) does.
  assert.equal(sidHex(CLIENT), '0x33221100554477668899AABBCCDDEEFF');
});

// ── the job around the probe ────────────────────────────────────────────────

const APP = {
  identity: { userAssignedIdentities: { '/subscriptions/s/uami-console': { clientId: CLIENT } } },
  properties: {
    environmentId: '/subscriptions/s/env',
    configuration: { registries: [{ server: 'acr.example', identity: '/subscriptions/s/uami-console' }] },
    template: { containers: [{ image: 'acr.example/loom-console:abc', env: [
      { name: 'AZURE_CLIENT_ID', value: CLIENT }, { name: 'LOOM_SYNAPSE_WORKSPACE', value: 'ws1' },
      { name: 'LOOM_SYNAPSE_DEDICATED_POOL', value: 'pool1' },
    ] }] },
  },
};

test('the job spec carries the probe itself and the boundary endpoints', () => {
  const env = { ...consoleSettings(APP), BOUNDARY: 'GCC-High', LOCATION: 'x', PROBE_RUN_ID: RUN };
  const source = readFileSync(join(HERE, '..', 'probe-warehouse-areas.mjs'));
  const spec = jobSpec(env, source);
  const vars = Object.fromEntries(spec.properties.template.containers[0].env.map((e) => [e.name, e.value]));
  assert.equal(gunzipSync(Buffer.from(vars.PROBE_CODE, 'base64')).toString(), source.toString());
  assert.equal(vars.PROBE_SQL_SERVER, 'ws1.sql.azuresynapse.usgovcloudapi.net');
  assert.equal(vars.PROBE_TOKEN_RESOURCE, 'https://database.usgovcloudapi.net/');
  assert.equal(vars.PROBE_SECOND_CLIENT_ID, undefined);
  assert.throws(() => consoleSettings({ ...APP, identity: {} }), /IDENTITY_ID/);
});

test('the job entry prints lines the reader accepts, and no pass when sign-in fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'whentry-'));
  const identity = createServer((req, res) => res.end(JSON.stringify({ access_token: 't' })));
  try {
    mkdirSync(join(dir, 'node_modules', 'mssql'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'mssql', 'index.js'),
      "exports.ConnectionPool = class { async connect() { throw new Error('Login failed on ws1.sql.azuresynapse.net pool1'); } };");
    await new Promise((ok) => identity.listen(0, '127.0.0.1', ok));
    const env = {
      ...process.env, PROBE_RUN_ID: RUN, PROBE_REQUIRE_FROM: join(dir, 'server.js'),
      PROBE_SQL_SERVER: 'ws1.sql.azuresynapse.net', PROBE_SQL_DATABASE: 'pool1', PROBE_TOKEN_RESOURCE: 'x',
      PROBE_CLIENT_ID: CLIENT, IDENTITY_ENDPOINT: `http://127.0.0.1:${identity.address().port}/t`, IDENTITY_HEADER: 'h',
    };
    const child = spawn(process.execPath, [join(HERE, '..', 'probe-warehouse-areas.mjs')], { env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const code = await new Promise((ok) => child.on('close', ok));
    const read = readResult(out, RUN);
    // Red when the line format and the reader drift apart, or a failed sign-in reads as a pass.
    assert.deepEqual([code, read.complete, read.exitCode], [2, true, 2], out);
    assert.deepEqual(read.lines.filter((l) => l.startsWith('PASS')), []);
    assert.ok(read.lines.some((l) => /UNMEASURED\s+signin .*Login failed/.test(l)), out);
    assert.doesNotMatch(out, /ws1|pool1/);
  } finally {
    identity.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a log without its end line, or with a gap, is not a result', () => {
  const line = (n, t) => `LOOMPROBE|${RUN}|${String(n).padStart(3, '0')}|${t}`;
  const good = [line(2, 'b'), line(1, 'a'), line(3, 'END exit=0')].join('\n');
  assert.deepEqual(readResult(good, RUN), { complete: true, exitCode: 0, lines: ['a', 'b', 'END exit=0'] });
  for (const bad of ['', line(1, 'END exit=0'), [line(1, 'a'), line(3, 'END exit=0')].join('\n'), [line(1, 'a'), line(2, 'b')].join('\n')]) {
    assert.equal(readResult(bad, RUN).complete, false, JSON.stringify(bad));
  }
  assert.equal(readResult(good, 'ffffffff').complete, false);
});

const STUB = `#!/usr/bin/env bash
echo "$*" >>"$STUB_LOG"
case "$*" in
  "cloud show"*) echo AzureCloud ;;
  "containerapp show"*) cat "$STUB_APP" ;;
  "extension add"*) ;;
  "graph query"*) echo /subscriptions/s/resourceGroups/r/providers/Microsoft.Synapse/workspaces/ws1 ;;
  "rest "*) echo "$STUB_POOL" ;;
  "containerapp env show"*location*) echo eastus ;;
  "containerapp env show"*) echo workspace-guid ;;
  "identity list"*) ;;
  "containerapp job start"*) echo exec1 ;;
  "containerapp job execution show"*) echo Succeeded ;;
  "containerapp job"*) ;;
  "monitor log-analytics"*)
    run="$(printf '%s' "$*" | sed -E 's/.*LOOMPROBE\\|([0-9a-f]{8})\\|.*/\\1/')"
    [ -n "$STUB_EXIT" ] && printf 'LOOMPROBE|%s|001|a row\\nLOOMPROBE|%s|002|END exit=%s\\n' "$run" "$run" "$STUB_EXIT"
    ;;
  *) echo "stub: unknown $*" >&2; exit 9 ;;
esac
`;

function runScript(extra) {
  const dir = mkdtempSync(join(tmpdir(), 'whprobe-'));
  try {
    writeFileSync(join(dir, 'az'), STUB);
    chmodSync(join(dir, 'az'), 0o755);
    writeFileSync(join(dir, 'app.json'), JSON.stringify(APP));
    const env = {
      ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`,
      STUB_LOG: join(dir, 'calls'), STUB_APP: join(dir, 'app.json'), STUB_POOL: 'Online', STUB_EXIT: '0',
      BOUNDARY: 'Commercial', ADMIN_RG: 'rg', POLL_SECONDS: '0', LOG_POLLS: '2', LOG_POLL_SECONDS: '0',
      GITHUB_STEP_SUMMARY: '', CLEANUP_RUN_ID: '', ...extra,
    };
    const r = spawnSync('bash', [join(HERE, '..', 'run-warehouse-area-probe.sh').replace(/\\/g, '/')], { env, encoding: 'utf8' });
    let calls = '';
    try { calls = readFileSync(join(dir, 'calls'), 'utf8'); } catch { /* az was never reached */ }
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the script takes its exit code from the probe lines and deletes the job', () => {
  for (const exit of ['0', '1', '2']) {
    const r = runScript({ STUB_EXIT: exit });
    assert.equal(r.code, Number(exit), r.out);
    assert.match(r.calls, /containerapp job create/);
    assert.match(r.calls, /containerapp job delete/);
  }
});

test('a paused pool starts nothing and nothing is resumed', () => {
  for (const state of ['Paused', 'Resuming', '']) {
    const r = runScript({ STUB_POOL: state });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /never resumes it/);
    // Positive: the state was read. Red when anything is created, started or changed after it.
    assert.match(r.calls, /sqlPools\/pool1/);
    assert.doesNotMatch(r.calls, /job create|job start|resume|--method (post|patch|put)/);
  }
});

test('a run whose lines never arrive is unmeasured, not passed', () => {
  const r = runScript({ STUB_EXIT: '' });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /UNMEASURED/);
});

test('the workflow is manual only, with the two boundaries', () => {
  const yml = readFileSync(join(HERE, '..', '..', '..', '.github', 'workflows', 'warehouse-area-probe.yml'), 'utf8');
  const on = yml.slice(yml.indexOf('\non:'), yml.indexOf('\npermissions:'));
  assert.match(on, /workflow_dispatch:/);
  assert.match(on, /options: \[Commercial, GCC-High\]/);
  assert.doesNotMatch(on, /\b(push|schedule|pull_request|workflow_run|workflow_call):/);
});
