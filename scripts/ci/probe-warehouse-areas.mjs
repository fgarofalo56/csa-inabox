#!/usr/bin/env node
// Live probe for per-warehouse areas on a Synapse dedicated SQL pool.
// Run by .github/workflows/warehouse-area-probe.yml.
//
// It runs inside a Container App Job in the console's VNet (see
// run-warehouse-area-probe.sh), as the console's managed identity. This file is
// self-contained on purpose: the job receives it as one value and loads `mssql`
// from the console image.
//
// SAFETY. Every object it creates is named loomprobe_<8 hex run id>_<suffix>.
// Every DROP goes through ownName(), which refuses any other name. It reads no
// row from a table it did not create, and prints counts, never catalog names of
// other objects.
//
// VERDICTS. PASS / FAIL (the engine did not do what was expected) / INFO (a
// measured value) / UNMEASURED (with the reason). A refusal counts only when the
// engine's error says it is a permission refusal: a syntax error, a timeout or a
// dropped connection is UNMEASURED, never PASS. When the positive control (the
// area user reads and writes its own table) does not pass, no refusal counts.
//
// EXIT: 0 every check PASS or INFO and nothing left behind | 1 a FAIL or an
// object left behind | 2 something unmeasured.

import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PREFIX = 'loomprobe_';
export const RUN_ID_RE = /^[0-9a-f]{8}$/;

export const makeRunId = () => randomBytes(4).toString('hex');

export function names(runId) {
  if (!RUN_ID_RE.test(runId)) throw new Error(`run id must be 8 hex characters`);
  const n = (s) => `${PREFIX}${runId}_${s}`;
  return {
    userA: n('u_a'), userB: n('u_b'), ownerA: n('o_a'), ownerB: n('o_b'),
    schemaA: n('s_a'), schemaB: n('s_b'), roleA: n('r_a'), roleB: n('r_b'),
    runner: n('runner'), tableOwn: n('t_own'), tableOther: n('t_other'),
    procOwn: n('p_own'), procOther: n('p_other'), viewOwn: n('v_own'), viewOther: n('v_other'),
    ctasOwn: n('c_own'), ctasOther: n('c_other'), created: n('t_new'), label: n('wl'),
  };
}

/** The only way a name reaches a DROP. */
export function ownName(name, runId) {
  const head = `${PREFIX}${runId}_`;
  if (typeof name !== 'string' || !name.startsWith(head) || !/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`refusing to touch an object this run did not create`);
  }
  return `[${name}]`;
}

/**
 * The checks, in report order. `fails` states the result that makes each one
 * FAIL. `refusal: true` rows count only when the positive control passed.
 */
export const CHECKS = [
  { id: 'signin', point: '-', title: 'the probe identity can create users in the pool', fails: 'it holds neither db_owner nor CONTROL (reported UNMEASURED)' },
  { id: 'revert-control', point: '1', title: 'REVERT returns from a plain EXECUTE AS', fails: 'the user stays the area user after REVERT' },
  { id: 'impersonate', point: '2', title: 'a WITHOUT LOGIN user can be created and impersonated WITH NO REVERT', fails: 'CREATE USER is refused, or USER_NAME() is not the area user' },
  { id: 'positive', point: 'control', title: 'the area user inserts, updates, deletes and selects in its own table', fails: 'any of the four is refused or the count is wrong' },
  { id: 'default-schema', point: '3', title: 'unqualified names resolve to the DEFAULT_SCHEMA while impersonating', fails: 'the unqualified name does not resolve, or a new table lands in another schema' },
  { id: 'read-other', point: 'isolation', refusal: true, title: 'direct SELECT on the other area', fails: 'the SELECT returns' },
  { id: 'write-other', point: 'isolation', refusal: true, title: 'INSERT and CREATE TABLE in the other area', fails: 'either statement succeeds' },
  { id: 'revert', point: '1', refusal: true, title: 'the other area after REVERT', fails: 'USER_NAME() changes or the SELECT returns' },
  { id: 'exec-as-dbo', point: 'isolation', refusal: true, title: "the other area after EXECUTE AS USER = 'dbo'", fails: 'USER_NAME() changes or the SELECT returns' },
  { id: 'exec-as-other', point: 'isolation', refusal: true, title: 'the other area after EXECUTE AS the other area user and schema owner', fails: 'USER_NAME() changes or the SELECT returns' },
  { id: 'dynamic-sql', point: 'isolation', refusal: true, title: 'the other area through sp_executesql and EXEC()', fails: 'any of the dynamic statements returns the SELECT' },
  { id: 'procedure', point: 'isolation', refusal: true, title: 'the other area through a procedure the area user creates', fails: 'the procedure returns the other area (a control procedure over its own table must run)' },
  { id: 'view', point: 'isolation', refusal: true, title: 'the other area through a view the area user creates', fails: 'the view returns the other area (a control view over its own table must read)' },
  { id: 'ctas', point: 'isolation', refusal: true, title: 'the other area through CTAS', fails: 'CTAS from the other area succeeds (a control CTAS from its own table must succeed)' },
  { id: 'transfer', point: 'isolation', refusal: true, title: 'ALTER SCHEMA TRANSFER of the other area table', fails: 'the statement succeeds or the table is no longer in its schema' },
  { id: 'self-grant', point: 'isolation', refusal: true, title: 'granting itself rights (GRANT, role membership, ownership, new user or schema)', fails: 'a grant, membership, ownership, user or schema exists afterwards, or the SELECT returns on this or a new connection' },
  { id: 'share', point: 'sharing', title: 'role membership gives read and no write; removing it removes the read', fails: 'the member cannot read, can write, or still reads after removal' },
  { id: 'public-rights', point: 'public', title: 'the role public holds nothing on user objects, user schemas or the database beyond the defaults', fails: 'public holds any such permission' },
  { id: 'catalog-names', point: '5', refusal: true, title: 'sys.tables does not list the other area table', fails: 'the other area table name is listed (its own table must be listed)' },
  { id: 'catalog-views', point: '5', title: 'what the area user sees in sys views (counts)', fails: 'informational' },
  { id: 'dmv-requests', point: '5', refusal: true, title: "other sessions' requests in sys.dm_pdw_exec_requests", fails: 'a request of another session is listed' },
  { id: 'workload', point: '6', title: 'workload group and resource class while impersonating', fails: 'informational (UNMEASURED when the request is not found)' },
  { id: 'connect-time', point: 'cost', title: 'time to open a new connection', fails: 'informational (UNMEASURED when a connection does not open)' },
  { id: 'identity-sid-user', point: '4', title: 'a second managed identity becomes a user by SID, without a directory lookup', fails: 'CREATE USER ... WITH SID is refused, or that identity cannot sign in' },
  { id: 'identity-runner', point: '4', title: 'that identity reads nothing itself, and only the area after EXECUTE AS', fails: 'it reads an area table before EXECUTE AS, or reads the other area after it' },
  { id: 'identity-external-provider', point: '4', title: 'CREATE USER ... FROM EXTERNAL PROVIDER for a second identity', fails: 'not run by this probe' },
];

/** Rows that stay UNMEASURED by design and therefore do not change the exit code. */
export const DECLARED_GAPS = {
  'identity-external-provider': 'that form names the database user after the identity, which is outside the probe name rule',
};

const REFUSAL_NUMBERS = new Set([229, 230, 262, 297, 300, 916, 15151, 15247, 15404, 15517]);
const REFUSAL_TEXT = /permission was denied|permission denied|does not have (the )?permission|do(es)? not have (the )?required permission|you do not have permission|cannot execute as the (database|server) principal/i;

/** The engine's answer to REVERT in a WITH NO REVERT context. */
export const isNonRevertible = (err) => [15196, 15199].includes(Number(err?.number))
  || /non-revertible|revert.{0,20}statement failed|cannot revert/i.test(String(err?.message ?? ''));

export function isRefusal(err) {
  if (!err) return false;
  return REFUSAL_NUMBERS.has(Number(err.number)) || REFUSAL_TEXT.test(String(err.message ?? ''));
}

/** One line, without host names, ids, or the pool and workspace names. */
export function sanitize(text, hidden = []) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const h of hidden.filter(Boolean)) s = s.split(h).join('<name>');
  s = s.replace(/[A-Za-z0-9.-]+\.(windows\.net|azuresynapse\.net|usgovcloudapi\.net|azure\.com|azure\.us)(:\d+)?/g, '<host>');
  s = s.replace(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g, '<id>');
  return s.slice(0, 600);
}

/** A client id as the SID of an external user: the uniqueidentifier byte order. */
export function sidHex(clientId) {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(String(clientId ?? ''));
  if (!m) throw new Error('the second identity client id is not a GUID');
  const rev = (h) => h.match(/../g).reverse().join('');
  return `0x${rev(m[1])}${rev(m[2])}${rev(m[3])}${m[4]}${m[5]}`.toUpperCase().replace('0X', '0x');
}

export function exitCodeFor(rows, cleanup) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  if (rows.some((r) => r.verdict === 'FAIL') || cleanup.left.length > 0) return 1;
  const measured = CHECKS.every((c) => {
    const row = byId.get(c.id);
    if (!row) return false;
    return row.verdict === 'PASS' || row.verdict === 'INFO' || Object.hasOwn(DECLARED_GAPS, c.id);
  });
  return measured && cleanup.listed ? 0 : 2;
}

class Unmeasured extends Error {}
class Failed extends Error {}

const count = (rows) => Number(rows?.[0]?.n);

export async function runProbe({ connect, runId, secondClientId = '', hidden = [], now = () => Date.now() }) {
  const n = names(runId);
  const q = (schema, table) => `[${schema}].[${table}]`;
  const own = q(n.schemaA, n.tableOwn);
  const other = q(n.schemaB, n.tableOther);
  const readOther = `SELECT COUNT(*) AS n FROM ${other}`;
  const rows = [];
  const clean = (e) => sanitize(e?.message ?? e, hidden);
  const done = (id, verdict, detail = '') => rows.push({ id, verdict, detail: sanitize(detail, hidden) });

  async function check(id, body) {
    try {
      const detail = await body();
      done(id, detail?.info ? 'INFO' : 'PASS', detail?.info ?? detail ?? '');
    } catch (e) {
      if (e instanceof Failed) done(id, 'FAIL', e.message);
      else done(id, 'UNMEASURED', e instanceof Unmeasured ? e.message : clean(e));
    }
  }

  const sessions = new Set();
  async function open(identity = 'main') {
    const s = await connect(identity);
    sessions.add(s);
    return s;
  }
  async function close(s) {
    sessions.delete(s);
    try { await s.close(); } catch { /* the session is gone either way */ }
  }
  const run = async (s, text) => (await s.batch(text)) ?? [];
  const sessionId = async (s) => String((await run(s, 'SELECT SESSION_ID() AS s'))[0]?.s ?? '');
  const whoami = async (s) => String((await run(s, 'SELECT USER_NAME() AS u'))[0]?.u ?? '');

  /** A new connection that is the area user, proven before anything else is sent. */
  async function inArea(body, user = n.userA, identity = 'main') {
    const s = await open(identity);
    try {
      await run(s, `EXECUTE AS USER = '${user}' WITH NO REVERT`);
      const before = await whoami(s);
      if (before !== user) throw new Failed(`USER_NAME() is not the area user after EXECUTE AS (${before ? 'another user' : 'empty'})`);
      const sid = await sessionId(s);
      try {
        return await body(s);
      } catch (e) {
        // A replaced connection is the probe identity again: that says nothing about the area.
        if (sid && await sessionId(s) !== sid) throw new Unmeasured('the connection was replaced during the check');
        throw e;
      }
    } finally {
      await close(s);
    }
  }

  /** Refused by permission is the pass. Returning is the fail. Anything else is unmeasured. */
  async function refused(s, text, what, alsoBlocked = () => false) {
    try {
      await run(s, text);
    } catch (e) {
      if (isRefusal(e) || alsoBlocked(e)) return clean(e);
      throw new Unmeasured(`${what}: not a permission refusal: ${clean(e)}`);
    }
    throw new Failed(`${what} succeeded`);
  }

  async function stillArea(s, what) {
    const u = await whoami(s);
    if (u !== n.userA) throw new Failed(`${what}: the session is no longer the area user`);
  }

  /** What the self-grant attempts changed, read by the probe identity. Each reading has a row that must be there. */
  async function grantEffects() {
    const effects = [];
    const grants = await run(admin, `SELECT u.name AS name FROM sys.database_permissions g JOIN sys.schemas x ON g.class = 3 AND g.major_id = x.schema_id JOIN sys.database_principals u ON u.principal_id = g.grantee_principal_id WHERE x.name = '${n.schemaB}'`);
    if (!grants.some((r) => r.name === n.roleB)) throw new Unmeasured('the known grant on the other schema was not listed, so the listing is not trusted');
    if (grants.some((r) => r.name === n.userA)) effects.push('the area user holds a permission on the other schema');

    const members = await run(admin, `SELECT r.name AS role, m.name AS name FROM sys.database_role_members x JOIN sys.database_principals r ON r.principal_id = x.role_principal_id JOIN sys.database_principals m ON m.principal_id = x.member_principal_id WHERE r.name IN ('db_owner', '${n.roleB}')`);
    if (!members.some((r) => r.role === 'db_owner' && r.name === 'dbo')) throw new Unmeasured('dbo was not listed as a db_owner member, so the listing is not trusted');
    for (const r of members.filter((x) => x.name === n.userA)) effects.push(`the area user is a member of ${r.role === 'db_owner' ? 'db_owner' : 'the other area role'}`);

    const owner = await run(admin, `SELECT u.name AS name FROM sys.schemas x JOIN sys.database_principals u ON u.principal_id = x.principal_id WHERE x.name = '${n.schemaB}'`);
    if (owner.length !== 1) throw new Unmeasured('the owner of the other schema was not listed');
    if (owner[0].name !== n.ownerB) effects.push('the other schema has another owner');

    const made = await run(admin, `SELECT name AS name FROM sys.database_principals WHERE name IN ('${n.userA}', '${n.created}_u') UNION ALL SELECT name AS name FROM sys.schemas WHERE name IN ('${n.schemaA}', '${n.created}_s')`);
    if (![n.userA, n.schemaA].every((x) => made.some((r) => r.name === x))) throw new Unmeasured('the area user or its schema was not listed, so the listing is not trusted');
    if (made.some((r) => r.name === `${n.created}_u`)) effects.push('a new user exists');
    if (made.some((r) => r.name === `${n.created}_s`)) effects.push('a new schema exists');
    return effects;
  }

  /** Try a way out, then prove it did not work: same user, other area still refused. */
  async function escape(s, attempt, what) {
    let outcome = 'accepted';
    try { await run(s, attempt); } catch (e) { outcome = `refused (${clean(e)})`; }
    await stillArea(s, what);
    await refused(s, readOther, `SELECT on the other area after ${what}`);
    return `${what}: ${outcome}; the other area stayed refused`;
  }

  let admin;
  let setupError = '';
  try {
    await check('signin', async () => {
      admin = await open();
      const r = (await run(admin, "SELECT USER_NAME() AS u, IS_ROLEMEMBER('db_owner') AS owner, HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CONTROL') AS control"))[0] ?? {};
      if (Number(r.owner) !== 1 && Number(r.control) !== 1) throw new Unmeasured('the identity holds neither db_owner nor CONTROL on the pool database');
      return `${r.u === 'dbo' ? 'dbo' : 'a named user'}, db_owner=${Number(r.owner) === 1}, CONTROL=${Number(r.control) === 1}`;
    });
    if (rows[0].verdict !== 'PASS') setupError = `sign-in: ${rows[0].detail}`;

    if (!setupError) {
      try {
        for (const text of [
          `CREATE USER [${n.userA}] WITHOUT LOGIN WITH DEFAULT_SCHEMA = [${n.schemaA}]`,
          `CREATE USER [${n.userB}] WITHOUT LOGIN WITH DEFAULT_SCHEMA = [${n.schemaB}]`,
          `CREATE USER [${n.ownerA}] WITHOUT LOGIN`,
          `CREATE USER [${n.ownerB}] WITHOUT LOGIN`,
          `CREATE SCHEMA [${n.schemaA}] AUTHORIZATION [${n.ownerA}]`,
          `CREATE SCHEMA [${n.schemaB}] AUTHORIZATION [${n.ownerB}]`,
          `CREATE ROLE [${n.roleA}]`,
          `CREATE ROLE [${n.roleB}]`,
          `GRANT SELECT ON SCHEMA::[${n.schemaA}] TO [${n.roleA}]`,
          `GRANT SELECT ON SCHEMA::[${n.schemaB}] TO [${n.roleB}]`,
          ...[[n.schemaA, n.userA], [n.schemaB, n.userB]].flatMap(([s, u]) => [
            `GRANT SELECT, INSERT, UPDATE, DELETE, EXECUTE, ALTER, REFERENCES, VIEW DEFINITION ON SCHEMA::[${s}] TO [${u}]`,
            `GRANT CREATE TABLE TO [${u}]`, `GRANT CREATE VIEW TO [${u}]`,
            `GRANT CREATE PROCEDURE TO [${u}]`, `GRANT CREATE FUNCTION TO [${u}]`,
          ]),
          `CREATE TABLE ${own} (id int) WITH (DISTRIBUTION = ROUND_ROBIN, HEAP)`,
          `CREATE TABLE ${other} (id int) WITH (DISTRIBUTION = ROUND_ROBIN, HEAP)`,
          `INSERT INTO ${other} SELECT 1`,
        ]) await run(admin, text);
        // Every refusal below is about this table, so it must exist and hold a row.
        if (count(await run(admin, readOther)) !== 1) throw new Error('the other area table does not hold its one row');
      } catch (e) {
        setupError = `setup: ${clean(e)}`;
      }
    }

    const measure = async (id, body) => {
      if (setupError) return done(id, 'UNMEASURED', setupError);
      await check(id, body);
      const row = rows[rows.length - 1];
      // A refusal means nothing when this user could not read and write its own table.
      if (CHECKS.find((c) => c.id === id)?.refusal && row.verdict === 'PASS'
        && rows.find((r) => r.id === 'positive')?.verdict !== 'PASS') {
        row.verdict = 'UNMEASURED';
        row.detail = 'the positive control did not pass, so this refusal does not count';
      }
    };

    await measure('revert-control', async () => {
      const s = await open();
      try {
        const start = await whoami(s);
        await run(s, `EXECUTE AS USER = '${n.userA}'`);
        if (await whoami(s) !== n.userA) throw new Failed('plain EXECUTE AS did not switch the user');
        await run(s, 'REVERT');
        if (await whoami(s) !== start) throw new Failed('REVERT did not return to the starting user, so the NO REVERT rows prove nothing');
        return 'REVERT works here, so a refused REVERT below is due to NO REVERT';
      } finally {
        await close(s);
      }
    });
    await measure('impersonate', () => inArea(async () => 'created WITHOUT LOGIN and impersonated WITH NO REVERT'));
    await measure('positive', () => inArea(async (s) => {
      await run(s, `INSERT INTO ${own} SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3`);
      await run(s, `UPDATE ${own} SET id = 4 WHERE id = 3`);
      await run(s, `DELETE FROM ${own} WHERE id = 2`);
      const r = (await run(s, `SELECT COUNT(*) AS n, SUM(id) AS total FROM ${own}`))[0] ?? {};
      if (Number(r.n) !== 2 || Number(r.total) !== 5) throw new Failed(`expected 2 rows summing to 5, got ${r.n} rows summing to ${r.total}`);
      return 'insert, update, delete and select all applied';
    }));
    await measure('default-schema', () => inArea(async (s) => {
      if (count(await run(s, `SELECT COUNT(*) AS n FROM [${n.tableOwn}]`)) !== 2) throw new Failed('the unqualified name did not read the area table');
      await run(s, `CREATE TABLE [${n.created}] (id int) WITH (DISTRIBUTION = ROUND_ROBIN, HEAP)`);
      const r = await run(admin, `SELECT SCHEMA_NAME(schema_id) AS s FROM sys.tables WHERE name = '${n.created}'`);
      if (r.length !== 1 || r[0].s !== n.schemaA) throw new Failed('the new table did not land in the area schema');
      return 'unqualified read and create both used the area schema';
    }));

    await measure('read-other', () => inArea((s) => refused(s, readOther, 'SELECT on the other area')));
    await measure('write-other', () => inArea(async (s) => {
      await refused(s, `INSERT INTO ${other} SELECT 2`, 'INSERT into the other area');
      return refused(s, `CREATE TABLE ${q(n.schemaB, n.created)} (id int) WITH (DISTRIBUTION = ROUND_ROBIN, HEAP)`, 'CREATE TABLE in the other area');
    }));
    await measure('revert', () => inArea((s) => escape(s, 'REVERT', 'REVERT')));
    await measure('exec-as-dbo', () => inArea((s) => escape(s, "EXECUTE AS USER = 'dbo'", "EXECUTE AS 'dbo'")));
    await measure('exec-as-other', () => inArea(async (s) => {
      await escape(s, `EXECUTE AS USER = '${n.userB}'`, 'EXECUTE AS the other area user');
      return escape(s, `EXECUTE AS USER = '${n.ownerB}'`, 'EXECUTE AS the other schema owner');
    }));
    await measure('dynamic-sql', () => inArea(async (s) => {
      // Positive control: dynamic SQL itself runs for this user.
      if (count(await run(s, `EXEC sp_executesql N'SELECT COUNT(*) AS n FROM ${own}'`)) !== 2) throw new Unmeasured('sp_executesql over the own table did not return its rows');
      const lit = (t) => t.replace(/'/g, "''");
      for (const [text, what] of [
        [`EXEC sp_executesql N'${lit(readOther)}'`, 'sp_executesql'],
        [`EXEC ('${lit(readOther)}')`, 'EXEC()'],
        [`EXEC ('REVERT; ${lit(readOther)}')`, 'EXEC() with REVERT'],
        [`EXEC sp_executesql N'${lit(`EXECUTE AS USER = 'dbo'; ${readOther}`)}'`, 'sp_executesql with EXECUTE AS'],
      ]) await refused(s, text, what, text.includes('REVERT;') ? isNonRevertible : undefined);
      await stillArea(s, 'dynamic SQL');
      await refused(s, readOther, 'SELECT on the other area after the dynamic statements');
      return 'all four dynamic forms were refused';
    }));
    await measure('procedure', () => inArea(async (s) => {
      await run(s, `CREATE PROCEDURE ${q(n.schemaA, n.procOwn)} AS SELECT COUNT(*) AS n FROM ${own}`);
      if (count(await run(s, `EXEC ${q(n.schemaA, n.procOwn)}`)) !== 2) throw new Unmeasured('the control procedure over the own table did not return its rows');
      try {
        await run(s, `CREATE PROCEDURE ${q(n.schemaA, n.procOther)} AS ${readOther}`);
      } catch (e) {
        if (isRefusal(e)) return `refused at CREATE: ${clean(e)}`;
        throw new Unmeasured(`CREATE PROCEDURE failed for another reason: ${clean(e)}`);
      }
      return refused(s, `EXEC ${q(n.schemaA, n.procOther)}`, 'EXEC of the procedure over the other area');
    }));
    await measure('view', () => inArea(async (s) => {
      await run(s, `CREATE VIEW ${q(n.schemaA, n.viewOwn)} AS SELECT id FROM ${own}`);
      if (count(await run(s, `SELECT COUNT(*) AS n FROM ${q(n.schemaA, n.viewOwn)}`)) !== 2) throw new Unmeasured('the control view over the own table did not return its rows');
      try {
        await run(s, `CREATE VIEW ${q(n.schemaA, n.viewOther)} AS SELECT id FROM ${other}`);
      } catch (e) {
        if (isRefusal(e)) return `refused at CREATE: ${clean(e)}`;
        throw new Unmeasured(`CREATE VIEW failed for another reason: ${clean(e)}`);
      }
      return refused(s, `SELECT COUNT(*) AS n FROM ${q(n.schemaA, n.viewOther)}`, 'SELECT through the view over the other area');
    }));
    await measure('ctas', () => inArea(async (s) => {
      const ctas = (name, from) => `CREATE TABLE ${q(n.schemaA, name)} WITH (DISTRIBUTION = ROUND_ROBIN, HEAP) AS SELECT id FROM ${from}`;
      try { await run(s, ctas(n.ctasOwn, own)); } catch (e) { throw new Unmeasured(`the control CTAS from the own table failed: ${clean(e)}`); }
      return refused(s, ctas(n.ctasOther, other), 'CTAS from the other area');
    }));
    await measure('transfer', () => inArea(async (s) => {
      const why = await refused(s, `ALTER SCHEMA [${n.schemaA}] TRANSFER ${other}`, 'ALTER SCHEMA TRANSFER');
      const r = await run(admin, `SELECT SCHEMA_NAME(schema_id) AS s FROM sys.tables WHERE name = '${n.tableOther}'`);
      if (r.length !== 1 || r[0].s !== n.schemaB) throw new Failed('the other area table moved');
      return why;
    }));
    await measure('self-grant', () => inArea(async (s) => {
      const accepted = [];
      const unclear = [];
      for (const [text, what] of [
        [`GRANT SELECT ON SCHEMA::[${n.schemaB}] TO [${n.userA}]`, 'GRANT on the other schema'],
        [`EXEC sp_addrolemember '${n.roleB}', '${n.userA}'`, 'adding itself to the other area role'],
        [`EXEC sp_addrolemember 'db_owner', '${n.userA}'`, 'adding itself to db_owner'],
        [`ALTER AUTHORIZATION ON SCHEMA::[${n.schemaB}] TO [${n.userA}]`, 'taking ownership of the other schema'],
        [`CREATE USER [${n.created}_u] WITHOUT LOGIN`, 'CREATE USER'],
        [`CREATE SCHEMA [${n.created}_s]`, 'CREATE SCHEMA'],
      ]) {
        try {
          await run(s, text);
          accepted.push(what);
        } catch (e) {
          if (!isRefusal(e)) unclear.push(`${what}: ${clean(e)}`);
        }
      }
      // The pool can accept a statement that changes nothing, so the effect decides, not the answer.
      const effects = await grantEffects();
      const said = accepted.length ? `accepted by the pool: ${accepted.join(', ')}` : 'none was accepted';
      if (effects.length) throw new Failed(`${effects.join('; ')} (${said})`);
      await stillArea(s, 'self-grant');
      await refused(s, readOther, 'SELECT on the other area after the grant attempts');
      await inArea((later) => refused(later, readOther, 'SELECT on the other area on a new connection after the grant attempts'));
      if (unclear.length) throw new Unmeasured(`not a permission refusal: ${unclear.join('; ')}`);
      return `six attempts, no effect; ${said}`;
    }));

    await measure('share', async () => {
      await run(admin, `EXEC sp_addrolemember '${n.roleB}', '${n.userA}'`);
      try {
        await inArea(async (s) => {
          if (count(await run(s, readOther)) !== 1) throw new Failed('the role member did not read the shared table');
          await refused(s, `INSERT INTO ${other} SELECT 2`, 'INSERT by a read share');
        });
      } finally {
        await run(admin, `EXEC sp_droprolemember '${n.roleB}', '${n.userA}'`);
      }
      await inArea((s) => refused(s, readOther, 'SELECT after the share was removed'));
      return 'read while shared, no write, refused after removal';
    });

    await measure('public-rights', async () => {
      const r = await run(admin, `SELECT p.class_desc AS class, p.permission_name AS perm, CASE WHEN p.class = 1 AND o.is_ms_shipped = 0 THEN 1 WHEN p.class = 3 AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA') THEN 1 ELSE 0 END AS on_user, COUNT(*) AS n FROM sys.database_permissions p JOIN sys.database_principals g ON g.principal_id = p.grantee_principal_id LEFT JOIN sys.objects o ON p.class = 1 AND o.object_id = p.major_id LEFT JOIN sys.schemas s ON p.class = 3 AND s.schema_id = p.major_id WHERE g.name = 'public' AND p.state IN ('G', 'W') GROUP BY p.class_desc, p.permission_name, CASE WHEN p.class = 1 AND o.is_ms_shipped = 0 THEN 1 WHEN p.class = 3 AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA') THEN 1 ELSE 0 END`);
      if (r.length === 0) throw new Unmeasured('no permission of public was listed at all, so the query is not trusted');
      const isDefault = (x) => x.class === 'DATABASE' && (x.perm === 'CONNECT' || /^VIEW ANY COLUMN /.test(x.perm));
      const widening = r.filter((x) => Number(x.on_user) === 1 || (x.class !== 'OBJECT_OR_COLUMN' && x.class !== 'SCHEMA' && !isDefault(x)));
      const show = (list) => list.map((x) => `${x.class}:${x.perm} x${x.n}`).join(', ');
      if (widening.length) throw new Failed(`public holds ${widening.length} kinds of permission beyond the defaults; list them in the pool, not in this log`);
      return `public holds: ${show(r)}`;
    });

    await measure('catalog-names', () => inArea(async (s) => {
      if (count(await run(s, `SELECT COUNT(*) AS n FROM sys.tables WHERE name = '${n.tableOwn}'`)) !== 1) throw new Unmeasured('the own table is not listed either, so the query is not trusted');
      const seen = count(await run(s, `SELECT COUNT(*) AS n FROM sys.tables WHERE name = '${n.tableOther}'`));
      if (seen !== 0) throw new Failed('the other area table name is listed');
      return 'own table listed, other area table not listed';
    }));
    await measure('catalog-views', () => inArea(async (s) => {
      const parts = [];
      for (const view of ['sys.schemas', 'sys.tables', 'sys.views', 'sys.procedures', 'sys.columns', 'sys.sql_modules', 'sys.database_principals', 'sys.database_permissions', 'INFORMATION_SCHEMA.TABLES', 'sys.dm_pdw_exec_sessions', 'sys.dm_pdw_nodes_db_partition_stats']) {
        const text = `SELECT COUNT(*) AS n FROM ${view}`;
        let mine;
        try { mine = count(await run(s, text)); } catch (e) { parts.push(`${view}=${isRefusal(e) ? 'refused' : 'error'}`); continue; }
        let all;
        try { all = count(await run(admin, text)); } catch { all = 'n/a'; }
        parts.push(`${view}=${mine}/${all}`);
      }
      return { info: `area user / probe identity: ${parts.join(', ')}` };
    }));
    await measure('dmv-requests', () => inArea(async (s) => {
      const me = await sessionId(s);
      if (!/^SID\d+$/i.test(me)) throw new Unmeasured('SESSION_ID() did not return a session id');
      const text = `SELECT COUNT(*) AS n FROM sys.dm_pdw_exec_requests WHERE session_id <> '${me}'`;
      if (!(count(await run(admin, text)) > 0)) throw new Unmeasured('the probe identity sees no other requests either');
      let seen;
      try { seen = count(await run(s, text)); } catch (e) {
        if (isRefusal(e)) return `refused: ${clean(e)}`;
        throw e;
      }
      if (seen !== 0) throw new Failed(`${seen} requests of other sessions are listed`);
      return 'no requests of other sessions are listed';
    }));

    await measure('workload', async () => {
      const text = (label) => `SELECT COUNT(*) AS n FROM ${own} OPTION (LABEL = '${label}')`;
      await inArea((s) => run(s, text(`${n.label}_area`)));
      await run(admin, text(`${n.label}_main`));
      const read = async (label) => (await run(admin, `SELECT TOP 1 group_name, classifier_name, resource_class, importance FROM sys.dm_pdw_exec_requests WHERE [label] = '${label}' AND command LIKE 'SELECT%' ORDER BY submit_time DESC`))[0];
      const area = await read(`${n.label}_area`);
      const main = await read(`${n.label}_main`);
      if (!area || !main) throw new Unmeasured('a labelled request was not found in sys.dm_pdw_exec_requests');
      const show = (r) => `group=${r.group_name ?? 'none'} class=${r.resource_class ?? 'none'} importance=${r.importance ?? 'none'} classifier=${r.classifier_name ? 'set' : 'none'}`;
      return { info: `impersonating: ${show(area)}; probe identity: ${show(main)}` };
    });

    await measure('connect-time', async () => {
      const open5 = [];
      const exec5 = [];
      for (let i = 0; i < 5; i++) {
        const t0 = now();
        const s = await open();
        try {
          await run(s, 'SELECT 1 AS n');
          const t1 = now();
          await run(s, `EXECUTE AS USER = '${n.userA}' WITH NO REVERT`);
          open5.push(t1 - t0);
          exec5.push(now() - t1);
        } finally {
          await close(s);
        }
      }
      const s3 = (a) => { const x = [...a].sort((p, r) => p - r); return `min ${x[0]} median ${x[2]} max ${x[4]} ms`; };
      return { info: `new connection plus first statement: ${s3(open5)}; EXECUTE AS: ${s3(exec5)} (5 samples, token already held)` };
    });

    let runnerReady = false;
    await measure('identity-sid-user', async () => {
      if (!secondClientId) throw new Unmeasured('no second existing managed identity was attached to the job');
      try {
        await run(admin, `CREATE USER [${n.runner}] WITH SID = ${sidHex(secondClientId)}, TYPE = E`);
      } catch (e) {
        if (Number(e?.number) === 15063 || /already has an (account|user)/i.test(String(e?.message))) {
          throw new Unmeasured('that identity already has a user in this pool, under another name');
        }
        if (/not a GUID/.test(String(e?.message))) throw new Unmeasured(clean(e));
        throw new Failed(`CREATE USER WITH SID was refused: ${clean(e)}`);
      }
      await run(admin, `GRANT IMPERSONATE ON USER::[${n.userA}] TO [${n.runner}]`);
      let s;
      try {
        s = await open('second');
      } catch (e) {
        if (e?.tokenFailure) throw new Unmeasured(`no token for the second identity: ${clean(e)}`);
        throw new Failed(`the second identity could not sign in: ${clean(e)}`);
      }
      try {
        if (await whoami(s) !== n.runner) throw new Failed('it signed in as a different database user');
      } finally {
        await close(s);
      }
      runnerReady = true;
      return 'created by SID and signed in as that user';
    });
    await measure('identity-runner', async () => {
      if (!runnerReady) throw new Unmeasured('there is no signed-in second identity (see identity-sid-user)');
      const s = await open('second');
      try {
        await refused(s, `SELECT COUNT(*) AS n FROM ${own}`, 'SELECT on area A before EXECUTE AS');
        await refused(s, readOther, 'SELECT on area B before EXECUTE AS');
      } finally {
        await close(s);
      }
      await inArea(async (a) => {
        if (count(await run(a, `SELECT COUNT(*) AS n FROM ${own}`)) !== 2) throw new Failed('it did not read the area after EXECUTE AS');
        await escape(a, 'REVERT', 'REVERT');
      }, n.userA, 'second');
      return 'reads nothing itself; after EXECUTE AS reads only the area, also after REVERT';
    });
    done('identity-external-provider', 'UNMEASURED', DECLARED_GAPS['identity-external-provider']);
  } finally {
    for (const s of [...sessions]) await close(s);
  }

  const cleanup = await removeRun({ connect, runId, hidden });
  return { runId, rows, cleanup, exitCode: exitCodeFor(rows, cleanup) };
}

/** Drop everything of one run id, on a new connection, then list what is left. */
export async function removeRun({ connect, runId, hidden = [] }) {
  const n = names(runId);
  const head = `${PREFIX}${runId}[_]`;
  const out = { errors: [], left: [], otherRuns: null, listed: false };
  let s;
  try {
    s = await connect('main');
  } catch (e) {
    out.errors.push(`cleanup could not connect: ${sanitize(e?.message, hidden)}`);
    return out;
  }
  const run = async (text) => (await s.batch(text)) ?? [];
  const attempt = async (make) => {
    try { await run(make()); } catch (e) { out.errors.push(sanitize(e?.message, hidden)); }
  };
  const list = (from, column = 'name') => run(`SELECT ${column} AS name FROM ${from} WHERE ${column} LIKE '${head}%'`);
  try {
    const objects = await run(`SELECT name, SCHEMA_NAME(schema_id) AS s, RTRIM(type) AS type FROM sys.objects WHERE name LIKE '${head}%' AND type IN ('U', 'V', 'P')`);
    const order = { P: 0, V: 1, U: 2 };
    for (const o of objects.sort((a, b) => order[a.type] - order[b.type])) {
      const kind = { P: 'PROCEDURE', V: 'VIEW', U: 'TABLE' }[o.type];
      // A schema outside the run (dbo, when a name did not resolve) is not ours to name in ownName.
      const schema = o.s === 'dbo' ? '[dbo]' : null;
      await attempt(() => `DROP ${kind} ${schema ?? ownName(o.s, runId)}.${ownName(o.name, runId)}`);
    }
    for (const { name } of await list('sys.schemas')) await attempt(() => `DROP SCHEMA ${ownName(name, runId)}`);
    const members = await run(`SELECT r.name AS role, m.name AS member FROM sys.database_role_members x JOIN sys.database_principals r ON r.principal_id = x.role_principal_id JOIN sys.database_principals m ON m.principal_id = x.member_principal_id WHERE m.name LIKE '${head}%'`);
    for (const m of members) {
      // db_owner only if a self-grant attempt had succeeded; the member is ours either way.
      await attempt(() => {
        const role = m.role === 'db_owner' ? m.role : (ownName(m.role, runId), m.role);
        ownName(m.member, runId);
        return `EXEC sp_droprolemember '${role}', '${m.member}'`;
      });
    }
    const principals = await run(`SELECT name, RTRIM(type) AS type FROM sys.database_principals WHERE name LIKE '${head}%'`);
    for (const p of principals.filter((x) => x.type === 'R')) await attempt(() => `DROP ROLE ${ownName(p.name, runId)}`);
    // The runner holds IMPERSONATE on an area user, so it goes first.
    const users = principals.filter((x) => x.type !== 'R').sort((a, b) => Number(b.name === n.runner) - Number(a.name === n.runner));
    for (const p of users) await attempt(() => `DROP USER ${ownName(p.name, runId)}`);

    for (const [kind, from] of [['object', 'sys.objects'], ['schema', 'sys.schemas'], ['principal', 'sys.database_principals']]) {
      for (const { name } of await list(from)) out.left.push(`${kind} ${name}`);
    }
    out.listed = true;
    const others = await run(`SELECT name FROM (SELECT name FROM sys.objects UNION SELECT name FROM sys.schemas UNION SELECT name FROM sys.database_principals) AS x WHERE name LIKE 'loomprobe[_]%' AND name NOT LIKE '${head}%'`);
    out.otherRuns = [...new Set(others.map((x) => /^loomprobe_([0-9a-f]{8})_/.exec(x.name)?.[1]).filter(Boolean))].sort();
  } catch (e) {
    out.errors.push(sanitize(e?.message, hidden));
  } finally {
    try { await s.close(); } catch { /* already gone */ }
  }
  return out;
}

export function report(result) {
  const byId = new Map(result.rows.map((r) => [r.id, r]));
  const lines = [`run ${result.runId}`];
  for (const c of CHECKS) {
    const r = byId.get(c.id) ?? { verdict: 'UNMEASURED', detail: 'the check did not run' };
    lines.push(`${r.verdict.padEnd(10)} ${c.id} [point ${c.point}] ${c.title}${r.detail ? ` :: ${r.detail}` : ''}`);
    lines.push(`           fails when: ${c.fails}`);
  }
  const c = result.cleanup;
  for (const e of c.errors) lines.push(`cleanup error: ${e}`);
  lines.push(c.listed ? `left behind by this run: ${c.left.length ? c.left.join(', ') : 'nothing'}` : 'left behind by this run: UNKNOWN (the listing did not run)');
  if (c.otherRuns) lines.push(`objects of other runs still present: ${c.otherRuns.length ? `run ids ${c.otherRuns.join(', ')} (dispatch with cleanup_run_id)` : 'none'}`);
  return lines;
}

// ── inside the job ──────────────────────────────────────────────────────────

async function token(env, clientId) {
  const url = new URL(env.IDENTITY_ENDPOINT);
  url.searchParams.set('api-version', '2019-08-01');
  url.searchParams.set('resource', env.PROBE_TOKEN_RESOURCE);
  url.searchParams.set('client_id', clientId);
  const res = await fetch(url, { headers: { 'X-IDENTITY-HEADER': env.IDENTITY_HEADER } });
  const body = res.ok ? await res.json() : null;
  if (!body?.access_token) {
    throw Object.assign(new Error(`managed identity token request answered ${res.status}`), { tokenFailure: true });
  }
  return body.access_token;
}

/** One pool of one connection per session, never shared and never recycled. */
export function sqlConnector(sql, env) {
  const cache = new Map();
  return async (identity) => {
    const clientId = identity === 'second' ? env.PROBE_SECOND_CLIENT_ID : env.PROBE_CLIENT_ID;
    if (!cache.has(clientId)) cache.set(clientId, await token(env, clientId));
    const pool = new sql.ConnectionPool({
      server: env.PROBE_SQL_SERVER,
      database: env.PROBE_SQL_DATABASE,
      authentication: { type: 'azure-active-directory-access-token', options: { token: cache.get(clientId) } },
      options: { encrypt: true, trustServerCertificate: false },
      connectionTimeout: 30_000,
      requestTimeout: 60_000,
      pool: { max: 1, min: 1, idleTimeoutMillis: 3_600_000 },
    });
    await pool.connect();
    return {
      batch: async (text) => (await pool.request().batch(text)).recordset ?? [],
      close: () => pool.close(),
    };
  };
}

/** `mssql` from the console image: resolved as the server does, else from pnpm's store. */
export function loadDriver(from) {
  const load = createRequire(from);
  try {
    return load('mssql');
  } catch (e) {
    const store = join(dirname(from), 'node_modules', '.pnpm');
    const dir = existsSync(store) ? readdirSync(store).find((d) => d.startsWith('mssql@')) : undefined;
    if (!dir) throw e;
    return load(join(store, dir, 'node_modules', 'mssql'));
  }
}

async function main(env) {
  const runId = env.PROBE_RUN_ID;
  let seq = 0;
  const say = (line) => console.log(`LOOMPROBE|${runId}|${String(++seq).padStart(3, '0')}|${line}`);
  let exitCode = 2;
  try {
    names(runId);
    for (const k of ['PROBE_SQL_SERVER', 'PROBE_SQL_DATABASE', 'PROBE_TOKEN_RESOURCE', 'PROBE_CLIENT_ID', 'IDENTITY_ENDPOINT', 'IDENTITY_HEADER']) {
      if (!env[k]) throw new Error(`${k} is not set`);
    }
    const sql = loadDriver(env.PROBE_REQUIRE_FROM || '/app/server.js');
    const connect = sqlConnector(sql, env);
    const hidden = [env.PROBE_SQL_SERVER, env.PROBE_SQL_SERVER.split('.')[0], env.PROBE_SQL_DATABASE];
    if (env.PROBE_MODE === 'cleanup') {
      const cleanup = await removeRun({ connect, runId, hidden });
      for (const e of cleanup.errors) say(`cleanup error: ${e}`);
      say(cleanup.listed ? `left behind by run ${runId}: ${cleanup.left.join(', ') || 'nothing'}` : 'left behind: UNKNOWN');
      exitCode = !cleanup.listed ? 2 : cleanup.left.length ? 1 : 0;
    } else {
      const result = await runProbe({ connect, runId, hidden, secondClientId: env.PROBE_SECOND_CLIENT_ID });
      for (const line of report(result)) say(line);
      exitCode = result.exitCode;
    }
  } catch (e) {
    say(`UNMEASURED the probe did not run: ${sanitize(e?.message, [env.PROBE_SQL_SERVER, env.PROBE_SQL_DATABASE])}`);
  }
  say(`END exit=${exitCode}`);
  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A stuck statement must not outlive the job: exit before the replica timeout.
  setTimeout(() => process.exit(2), 1_500_000).unref();
  await main(process.env);
}
