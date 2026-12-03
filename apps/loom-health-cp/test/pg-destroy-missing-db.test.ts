// #5633: tenant.destroy must finish for a tenant whose create died before its PostgreSQL database existed.
//
// The PG job script is run for real under `sh`, with `psql` and `wget` replaced by shell functions that model the server:
// a database that is not in FAKE_DBS refuses a connection ("does not exist"), and FAKE_CONN_FAIL / FAKE_ADMIN_DOWN model a
// server that cannot be reached. So these tests exercise the script's own control flow, not a copy of it.
// Skipped only where no `sh` exists; disclosed, not counted, in that case.

import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { hashGrantSteps, readHashGrantSteps } from '../src/jobs/dicom-tenant-engine.js';
import { RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import { pgJobScript, readPrincipalSteps, removePrincipalSteps, type PgStep } from '../src/jobs/fhir-engine-host.js';

const DB = 'lhds_dc_a_202612030814';
const ROLE = 'id-lhds-dc-a-202612030814';
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;

const PRELUDE = [
  'wget() { printf \'{"access_token":"tok"}\'; }',
  'psql() {',
  '  db=""; q=""',
  '  while [ $# -gt 0 ]; do case "$1" in -d) db="$2"; shift;; -c) q="$2"; shift;; esac; shift; done',
  '  if [ -n "$q" ]; then',
  '    if [ "${FAKE_ADMIN_DOWN:-}" = 1 ]; then echo "psql: error: connection to server at the admin endpoint failed: timeout" >&2; return 2; fi',
  '    for d in $FAKE_DBS; do case "$q" in *"\'$d\'"*) echo 1;; esac; done',
  '    return 0',
  '  fi',
  '  cat > /dev/null',
  '  case " $FAKE_DBS " in *" $db "*) ;; *) echo "psql: error: connection to server failed: database \\"$db\\" does not exist" >&2; return 2;; esac',
  '  if [ "${FAKE_CONN_FAIL:-}" = "$db" ]; then echo "psql: error: connection to server failed: timeout expired" >&2; return 2; fi',
  '  echo "RAN db=$db"',
  '}',
].join('\n');

function runScript(steps: PgStep[], fake: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', AZURE_AUTHORITY_HOST: 'https://login.example', AZURE_CLIENT_ID: 'c', AZURE_TENANT_ID: 't', AZURE_FEDERATED_TOKEN_FILE: '/dev/null', LOOM_PG_SCOPE_ENC: 's', ...fake };
  steps.forEach((s, n) => {
    env[`LOOM_DB_${n + 1}`] = s.db;
    env[`LOOM_SQL_${n + 1}`] = s.sql;
    if (s.requireDb) env[`LOOM_REQ_DB_${n + 1}`] = s.requireDb;
  });
  const r = spawnSync('sh', ['-c', `${PRELUDE}\n${pgJobScript(steps)}`], { encoding: 'utf8', env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** What the DICOM teardown read-back sends: role + database existence from `postgres`, then the table grants in the tenant database. */
const readBack = (): PgStep[] => [...readPrincipalSteps(ROLE, DB), ...readHashGrantSteps(DB, ROLE)];

describe('tenant.destroy: a never-created tenant database is already removed', () => {
  it.skipIf(!hasSh)('read-back with the database MISSING: no connection to it is attempted, the job completes and says database_absent', () => {
    const r = runScript(readBack(), { FAKE_DBS: 'postgres' });
    // Breaks if the tenant-database step runs without the existence guard: the fake refuses the connection, psql exits 2, no DONE marker.
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^LOOM_PG_DONE=1$/m);
    expect(r.stdout).toMatch(/^LOOM_SKIPPED_2=database_absent$/m);
    expect(r.stdout).not.toContain(`RAN db=${DB}`);
    expect(r.stdout).toContain('RAN db=postgres'); // positive: the admin-connection step still ran
  });

  it.skipIf(!hasSh)('positive control: with the database PRESENT the tenant-database step runs and is not skipped', () => {
    const r = runScript(readBack(), { FAKE_DBS: `postgres ${DB}` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`RAN db=${DB}`); // breaks if the guard skips every database, present or not
    expect(r.stdout).not.toContain('database_absent');
  });

  it.skipIf(!hasSh)('a connection failure against a database that EXISTS fails closed with the true error, never "absent"', () => {
    const r = runScript(readBack(), { FAKE_DBS: `postgres ${DB}`, FAKE_CONN_FAIL: DB });
    // Breaks if a failed connection is swallowed into a skip/not_found: status would be 0 or a SKIPPED marker would print.
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/LOOM_PG_DONE=1/);
    expect(r.stdout).not.toContain('database_absent');
    expect(r.stderr).toContain('connection to server failed: timeout expired'); // the real error, not a rewritten one
  });

  it.skipIf(!hasSh)('if the ADMIN existence probe itself cannot connect, that is a failure (exit 13), not "database absent"', () => {
    const r = runScript(readBack(), { FAKE_DBS: `postgres ${DB}`, FAKE_ADMIN_DOWN: '1' });
    // Breaks if the probe's failure is turned into an empty string: the old `[ "$(psql ...)" = 1 ]` form printed
    // LOOM_SKIPPED_n=database_absent here and the job reported success over a server it never reached.
    expect(r.status).toBe(13);
    expect(r.stdout).toMatch(/^LOOM_ERR=database_existence_check_failed$/m);
    expect(r.stdout).not.toContain('database_absent');
    expect(r.stderr).toContain('admin endpoint failed');
  });

  it.skipIf(!hasSh)('removal with the database missing still reaches DROP ROLE in postgres', () => {
    const r = runScript(removePrincipalSteps(ROLE, DB), { FAKE_DBS: 'postgres' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^LOOM_SKIPPED_1=database_absent$/m);
    expect(r.stdout).toContain('RAN db=postgres'); // the role step ran
  });

  it('the grant step is guarded and the readback asks `postgres` about the database BEFORE any tenant-database step', () => {
    const steps = readBack();
    const first = steps[0];
    const tenantIdx = steps.findIndex((s) => s.db === DB);
    expect(first?.db).toBe('postgres');
    expect(first?.sql).toContain(`FROM pg_database WHERE datname = '${DB}'`);
    expect(first?.sql).toContain("'LOOM_DB_EXISTS='");
    expect(tenantIdx).toBeGreaterThan(0); // positive: a tenant-database step exists and comes after the admin step
    expect(steps[tenantIdx]?.requireDb).toBe(DB);
    // the apply-side grant stays unguarded: it must FAIL if the database is missing, never skip.
    expect(hashGrantSteps(DB, ROLE)[0]?.requireDb).toBeUndefined();
  });

  it('readDatabaseAccess reports databaseExists from the marker; no marker means "not established", not false', async () => {
    const host = (logs: string) =>
      new RunCommandDicomEngineHost({
        run: { run: async () => ({ exitCode: 0, logs: '' }) },
        target: async () => ({ resourceGroup: 'rg', cluster: 'aks', postgresFqdn: 'pg.example', pgAdminName: 'a' }) as never,
        pg: { runPgJob: async () => logs },
        images: {} as never,
        pdpUrl: 'http://pdp',
      } as never);
    const missing = await host('LOOM_ROLE_EXISTS=f\nLOOM_DB_EXISTS=f\nLOOM_SKIPPED_2=database_absent\nLOOM_PG_DONE=1').readDatabaseAccess('dc-a', ROLE, DB);
    expect(missing.databaseExists).toBe(false);
    expect(missing.roleExists).toBe(false);
    const present = await host('LOOM_ROLE_EXISTS=f\nLOOM_DB_EXISTS=t\nLOOM_PG_DONE=1').readDatabaseAccess('dc-a', ROLE, DB);
    expect(present.databaseExists).toBe(true);
    const unknown = await host('LOOM_ROLE_EXISTS=f\nLOOM_PG_DONE=1').readDatabaseAccess('dc-a', ROLE, DB);
    expect(unknown.databaseExists).toBeUndefined();
  });
});
