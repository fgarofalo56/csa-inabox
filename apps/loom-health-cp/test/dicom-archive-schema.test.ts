// #5555 (probe 47468267688): the dcm4chee archive answered HTTP 500 on /rs/instances/count because the stamp PostgreSQL never held the
// archive schema (the dcm4che/dcm4chee-arc-psql image ships none; upstream delivers it via postgres-dcm4chee) and the tenant identity
// held grants on dicom_content_hash only. These tests pin the schema step, its grants, the budget that must cover the pod's startup
// window, and the larger diagnostics capture.
//
// assertion-design.md: every assertion names the value that breaks it. The mutation arms (run on a SANDBOX COPY, never the tracked tree)
// are listed in the PR. The SQL itself was also executed against postgres:16-alpine through the real job pipeline (see the PR body).
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { AksRunCommand, RunCommandOptions } from '../src/jobs/aks-run-command.js';
import {
  ARCHIVE_PORT,
  ARCHIVE_PROBE_PATH,
  ARCHIVE_ROLLOUT_MARGIN_SECONDS,
  ARCHIVE_SCHEMA_SQL,
  ARCHIVE_SEQUENCES,
  ARCHIVE_TABLES,
  ARCHIVE_TABLE_PRIVILEGES,
  archiveRolloutBudgetSeconds,
  archiveLegacyPublicMessage,
  archiveSchemaConflict,
  archiveSchemaState,
  archiveSchemaSteps,
  assessArchiveSchema,
  readArchiveSchemaSteps,
  renderDicomManifest,
  type DicomEngineSpec,
} from '../src/jobs/dicom-tenant-engine.js';
import {
  ARCHIVE_SCHEMA_VERSION,
  CREATE_CASE_INSENSITIVE_INDEX_SHA256,
  CREATE_CASE_INSENSITIVE_INDEX_SQL,
  CREATE_FK_INDEX_SHA256,
  CREATE_FK_INDEX_SQL,
  CREATE_PSQL_SHA256,
  CREATE_PSQL_SQL,
} from '../src/jobs/dicom-archive-schema-sql.js';
import { RunCommandDicomEngineHost } from '../src/jobs/dicom-tenant-host.js';
import { pgJobScript, renderPgJobManifest, type EngineTarget, type PgSqlRunner } from '../src/jobs/fhir-engine-host.js';
import { buildDigest, DIAG_DEEP_LOG_TAIL_BYTES, diagnosticsCommand } from '../src/jobs/rollout-diagnostics.js';
import { tenantNames } from '../src/jobs/tenant-arm.js';

const sha256 = (s: string): string => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
const DB = tenantNames('dev01', 'acme-health').databaseName;
const ROLE = tenantNames('dev01', 'acme-health').identityName;

// Measured 2026-12-04 from https://raw.githubusercontent.com/dcm4che/dcm4chee-arc-light/5.35.2/dcm4chee-arc-entity/src/main/resources/sql/psql/<file>.
// Typed here on purpose: the module records its own digests, and a test that read the expected value from the module it checks would pass
// after the module was edited together with its digest.
const UPSTREAM_5_35_2 = {
  'create-psql.sql': '38324fb7da6aab186be1b3ab3f420bcbaaf48f50c20893397dfb0537529d2a81',
  'create-fk-index.sql': 'd66a61ad341061525f530f99f9f83ab5740a53ae2f17b21f90a8c82e209448b2',
  'create-case-insensitive-index.sql': '9401af9ec7bf4a51803523bc739b94780085fbae4a4f627e259e98113111cdc0',
} as const;

describe('vendored dcm4chee-arc 5.35.2 schema', () => {
  it('each vendored file is byte-identical to upstream 5.35.2 (red on ANY edit: one extra space changes the digest)', () => {
    expect(ARCHIVE_SCHEMA_VERSION).toBe('5.35.2');
    expect(sha256(CREATE_PSQL_SQL)).toBe(UPSTREAM_5_35_2['create-psql.sql']);
    expect(sha256(CREATE_FK_INDEX_SQL)).toBe(UPSTREAM_5_35_2['create-fk-index.sql']);
    expect(sha256(CREATE_CASE_INSENSITIVE_INDEX_SQL)).toBe(UPSTREAM_5_35_2['create-case-insensitive-index.sql']);
    // the module's own recorded digests agree with the measured ones (red if only the constant was bumped)
    expect([CREATE_PSQL_SHA256, CREATE_FK_INDEX_SHA256, CREATE_CASE_INSENSITIVE_INDEX_SHA256]).toEqual(Object.values(UPSTREAM_5_35_2));
  });

  it('the table and sequence lists are LIFTED from the SQL: 41 tables, 30 sequences, no dicom_content_hash (red if the extraction regex stops matching)', () => {
    expect(ARCHIVE_TABLES).toHaveLength(41); // measured against the file: grep -ci "^create table" = 41
    expect(ARCHIVE_SEQUENCES).toHaveLength(30); // measured by executing it: 30 sequences in a fresh database
    for (const t of ['patient', 'study', 'series', 'instance', 'code', 'uidmap']) expect(ARCHIVE_TABLES, t).toContain(t);
    expect(ARCHIVE_TABLES).not.toContain('dicom_content_hash');
    expect(ARCHIVE_SEQUENCES).toContain('patient_pk_seq');
    // every listed table really is created by the SQL (a list that drifted from the SQL would grant on nothing)
    for (const t of ARCHIVE_TABLES) expect(CREATE_PSQL_SQL.toLowerCase(), t).toContain(`create table ${t} (`);
  });
});

describe('archiveSchemaSteps', () => {
  const [step] = archiveSchemaSteps(DB, ROLE);
  const sql = step?.sql ?? '';
  const branch = (from: string, to: string): string => sql.slice(sql.indexOf(from) + from.length, sql.indexOf(to));

  it('is ONE gzip step in the tenant database; the vendored SQL sits ONLY in the fresh branch, inside a transaction that creates the schema and sets search_path FIRST', () => {
    expect(archiveSchemaSteps(DB, ROLE)).toHaveLength(1);
    expect(step?.db).toBe(DB);
    expect(step?.gz).toBe(true);
    const fresh = branch('\\if :loom_fresh\n', '\\elif :loom_present');
    // BREAKS when: the SQL runs without search_path (it would create the 41 tables in public, beside HAPI's), or the CREATE SCHEMA / SET LOCAL move after it.
    expect(fresh.startsWith('BEGIN;\nCREATE SCHEMA IF NOT EXISTS dcm4chee AUTHORIZATION CURRENT_USER;\nSET LOCAL search_path = dcm4chee;\n')).toBe(true);
    expect(fresh).toContain(ARCHIVE_SCHEMA_SQL.trimEnd());
    expect(fresh.trimEnd().endsWith('COMMIT;\n\\echo LOOM_ARC_SCHEMA=applied')).toBe(true);
    // the SQL appears exactly once in the whole script: red if it is also run on the present/legacy/conflict branches
    expect(sql.split(CREATE_PSQL_SQL.trimEnd()).length - 1).toBe(1);
  });

  it('the decision counts ONLY the dcm4chee schema: the present/absent query never reads public tables in bulk (HAPI bt2_* in public must not conflict)', () => {
    const first = sql.split('\n')[0] ?? '';
    // BREAKS when: the presence check goes back to schemaname = 'public' (HAPI's tables then count as "unexpected" and the archive refuses).
    expect(first).toContain("FROM pg_tables WHERE schemaname = 'dcm4chee' \\gset");
    expect(first).not.toContain("'public'");
    // the only public read is the NAME-matched legacy probe, which HAPI's names cannot satisfy
    const pub = sql.split('\n').filter((l) => l.includes("schemaname = 'public'"));
    expect(pub).toHaveLength(1);
    expect(pub[0]).toContain('tablename = ANY(');
  });

  it('never alters, drops or truncates anything outside the vendored text; the present, legacy and conflict branches only echo', () => {
    const wrapper = sql.replace(ARCHIVE_SCHEMA_SQL.trimEnd(), '');
    expect(wrapper).not.toMatch(/\b(alter|drop|truncate|delete\s+from|revoke)\b/i);
    expect(branch('\\elif :loom_present\n', '\\elif :loom_legacy')).toBe('\\echo LOOM_ARC_SCHEMA=present\n');
    expect(branch('\\elif :loom_legacy\n', '\\else')).toBe('\\echo LOOM_ARC_SCHEMA=legacy_public\n');
    expect(branch('\\else\n', '\\endif\n')).toBe('\\echo LOOM_ARC_SCHEMA=conflict\n');
  });

  it('the grants run only when the schema is fresh or exactly present (loom_ok), never on legacy_public or a conflict', () => {
    const tail = sql.slice(sql.indexOf('\\if :loom_ok'));
    expect(tail).toMatch(/^\\if :loom_ok\nGRANT [^\n]+\nGRANT [^\n]+\nGRANT [^\n]+\n\\endif\n$/);
    expect(sql.indexOf('GRANT')).toBeGreaterThan(sql.indexOf('\\if :loom_ok')); // red if a GRANT is moved ahead of the guard
    expect(sql).toContain(`(:'loom_fresh'::boolean OR :'loom_present'::boolean) AS loom_ok`);
    expect(sql).toContain(`(:'loom_absent'::boolean AND NOT :'loom_legacy_any'::boolean) AS loom_fresh`); // legacy tables in public must NOT read as fresh
  });

  it('grants USAGE on the schema, DML on EXACTLY the archive tables and USAGE on EXACTLY its sequences, ALL schema-qualified: nothing on dicom_content_hash, no ALL, no CREATE', () => {
    const grants = sql.split('\n').filter((l) => l.startsWith('GRANT '));
    expect(grants).toHaveLength(3);
    const [sch, tbl, seq] = grants as [string, string, string];
    expect(sch).toBe(`GRANT USAGE ON SCHEMA dcm4chee TO "${ROLE}";`);
    const m = /^GRANT (.+) ON TABLE (.+) TO "(.+)";$/.exec(tbl);
    expect(m?.[1]).toBe('SELECT, INSERT, UPDATE, DELETE');
    expect(ARCHIVE_TABLE_PRIVILEGES.join(', ')).toBe('SELECT, INSERT, UPDATE, DELETE');
    // BREAKS when: any name loses its "dcm4chee." qualifier (it would then grant on a same-named table in whatever schema is first on the path).
    expect((m?.[2] ?? '').split(', ')).toEqual(ARCHIVE_TABLES.map((t) => `dcm4chee.${t}`));
    expect(m?.[3]).toBe(ROLE);
    const s = /^GRANT (.+) ON SEQUENCE (.+) TO "(.+)";$/.exec(seq);
    expect(s?.[1]).toBe('USAGE');
    expect((s?.[2] ?? '').split(', ')).toEqual(ARCHIVE_SEQUENCES.map((q) => `dcm4chee.${q}`));
    expect(grants.join('\n')).not.toMatch(/dicom_content_hash|\bALL\b|TRUNCATE|REFERENCES|TRIGGER|\bCREATE\b|ON DATABASE|public\./i);
  });

  it('refuses a name that could inject SQL, sending nothing', () => {
    expect(() => archiveSchemaSteps(DB, 'x"; DROP ROLE y; --')).toThrow(/malformed PostgreSQL principal name/);
    expect(() => archiveSchemaSteps('lhds_a; drop database x', ROLE)).toThrow(/malformed tenant database name/);
    expect(() => readArchiveSchemaSteps(DB, 'bad name')).toThrow(/malformed PostgreSQL principal name/);
  });

  it('the read-back is skipped-safe (requireDb), prints a run marker, and guards has_*_privilege with CASE for a missing role', () => {
    const [r] = readArchiveSchemaSteps(DB, ROLE);
    expect(r?.requireDb).toBe(DB);
    expect(r?.sql).toContain(`SELECT 'LOOM_ARC_READ=1';`);
    expect(r?.sql).toMatch(/CASE WHEN EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = '[^']+'\) THEN NOT has_table_privilege/);
    expect(r?.sql).toContain('LOOM_ARC_EXCESS='); // an over-grant is read back, not just a missing one
    // BREAKS when: the read-back qualifies with public. instead of dcm4chee. (it would then inspect the wrong tables).
    expect(r?.sql).not.toContain("'public.'");
    expect(r?.sql).toContain("to_regclass('dcm4chee.' || t)");
    expect(r?.sql).toContain("has_schema_privilege('" + ROLE + "', 'dcm4chee', 'CREATE')"); // CREATE on the schema is an excess
  });
});

describe('archive schema state and assessment', () => {
  const full = [...ARCHIVE_TABLES];
  const ok = { tables: full, legacyPublicTables: [] as string[], privilegeGaps: [], excess: [], sequenceGaps: [] };

  it('empty = absent; exactly the version table set = present; ANY other set = conflict', () => {
    expect(archiveSchemaState([])).toBe('absent');
    expect(archiveSchemaState(full)).toBe('present');
    expect(archiveSchemaState(full.slice(1))).toBe('conflict'); // one table missing: a partial schema
    expect(archiveSchemaState([...full, 'extra_from_another_version'])).toBe('conflict');
    expect(archiveSchemaState(['patient'])).toBe('conflict');
    expect(archiveSchemaState([...full.slice(1), 'zzz_other'])).toBe('conflict'); // same COUNT as present, different set: a count-only check passes it
  });

  it('the legacy_public message names the table count and the remediation, and says nothing was moved', () => {
    const msg = archiveLegacyPublicMessage(['patient', 'study', 'series', 'task'], DB);
    expect(msg).toContain('4 dcm4chee archive table(s) in the public schema');
    expect(msg).toContain(DB);
    expect(msg).toContain('Nothing was moved');
    expect(msg).toContain('SET SCHEMA dcm4chee');
  });

  it('the conflict message names the counts and says nothing was altered (R7: only what was established)', () => {
    const msg = archiveSchemaConflict(full.slice(2));
    expect(msg).toContain(`${full.length - 2} table(s)`);
    expect(msg).toContain(`missing: ${full[0]},${full[1]}`);
    expect(msg).toContain('NOT altered');
    expect(msg).not.toMatch(/\bwas dropped\b|migrated/);
  });

  it('assessArchiveSchema: clean is clean, and each deviation is named', () => {
    expect(assessArchiveSchema(ok)).toEqual([]);
    expect(assessArchiveSchema({ ...ok, tables: [] }).join(';')).toContain('reads back as absent');
    expect(assessArchiveSchema({ ...ok, privilegeGaps: ['patient:DELETE'] }).join(';')).toContain('lacks patient:DELETE');
    expect(assessArchiveSchema({ ...ok, sequenceGaps: ['patient_pk_seq'] }).join(';')).toContain('USAGE on 1 archive sequence');
    expect(assessArchiveSchema({ ...ok, excess: ['patient:TRUNCATE'] }).join(';')).toContain('more than DML');
  });
});

describe('the PG job carries a large step gzip+base64 and decodes it in front of psql', () => {
  const target = { jobName: 'pgp-x', namespace: 'loom-health', tenantId: 'acme-health', image: 'acr/postgres@sha256:' + 'a'.repeat(64), postgresFqdn: 'pg.example', pgAdminName: 'lhds-pg-admin', pgScope: 'https://ossrdbms-aad.database.windows.net/.default' };
  const [step] = archiveSchemaSteps(DB, ROLE);

  it('the env value round-trips to the exact SQL, and is far smaller than the SQL (the manifest rides inside a runCommand)', () => {
    const job = JSON.parse(renderPgJobManifest({ ...target, steps: [step as NonNullable<typeof step>] }));
    const env = job.spec.template.spec.containers[0].env as Array<{ name: string; value: string }>;
    const v = env.find((e) => e.name === 'LOOM_SQL_1')?.value ?? '';
    expect(gunzipSync(Buffer.from(v, 'base64')).toString('utf8')).toBe(step?.sql);
    expect(v.length).toBeLessThan((step?.sql.length ?? 0) / 3); // 41 KB of SQL: breaks if the step is sent uncompressed
  });

  it('the script decodes gz steps and leaves every other step untouched (control: a plain step is not piped through base64)', () => {
    const script = pgJobScript([step as NonNullable<typeof step>, { db: DB, sql: 'SELECT 1;' }]);
    const lines = script.split('\n').filter((l) => l.includes('psql') && l.includes('LOOM_SQL_'));
    expect(lines[0]).toContain(`printf '%s' "$LOOM_SQL_1" | base64 -d | gunzip | psql`);
    expect(lines[1]).toContain(`printf '%s\\n' "$LOOM_SQL_2" | psql`);
    expect(lines[1]).not.toContain('base64');
    const plain = JSON.parse(renderPgJobManifest({ ...target, steps: [{ db: DB, sql: 'SELECT 1;' }] }));
    expect((plain.spec.template.spec.containers[0].env as Array<{ name: string; value: string }>).find((e) => e.name === 'LOOM_SQL_1')?.value).toBe('SELECT 1;');
  });
});

// ── host: markers, budget, diagnostics ──────────────────────────────────────────────────────────

const TARGET: EngineTarget = { resourceGroup: 'rg-x', cluster: 'aks-x', postgresFqdn: 'pg.example.postgres.database.azure.com', pgAdminName: 'lhds-pg-admin' };
const DIGEST = (c: string) => `acr.example/loom-health-dicom@sha256:${c.repeat(64)}`;
const IMAGES = { archive: DIGEST('a'), ldap: DIGEST('b'), pgClient: DIGEST('c'), gateway: DIGEST('d') };
const spec: DicomEngineSpec = {
  tenantId: 'acme-health',
  databaseName: DB,
  identity: { name: ROLE, clientId: '11111111-2222-3333-4444-555555555555', principalId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
  blob: { account: 'sthpxacmehealth0a1b2c3d', endpoint: 'https://sthpxacmehealth0a1b2c3d.blob.core.windows.net', suffix: 'core.windows.net', container: 'pixel' },
  stampBaseUrl: 'https://x.example',
};
const TIMER = 'error: timed out waiting for the condition';

function rig(pgLogs: string, script: (cmd: string) => { exitCode: number; logs: string } = () => ({ exitCode: 0, logs: '' }), extra: { rolloutSeconds?: number } = {}) {
  const sent: Array<{ cmd: string; opts?: RunCommandOptions }> = [];
  const run: AksRunCommand = {
    run: async (_t, cmd, opts) => {
      sent.push({ cmd, ...(opts ? { opts } : {}) });
      return script(cmd);
    },
  };
  const pg: PgSqlRunner = { runPgJob: async () => pgLogs };
  const logs: Array<{ event: string; fields: Record<string, string | number> }> = [];
  const host = new RunCommandDicomEngineHost({ run, target: async () => TARGET, pg, images: IMAGES, pdpUrl: 'http://pdp', sleep: async () => {}, log: (event, fields) => logs.push({ event, fields }), ...extra });
  return { host, sent, logs };
}

describe('host: archive schema markers (R7: absence of a marker is "not established", never "fine")', () => {
  it('read-back parses tables, gaps and excess from the markers', async () => {
    const { host } = rig(['LOOM_ARC_READ=1', 'LOOM_ARC_TABLE=patient', 'LOOM_ARC_TABLE=study', 'LOOM_ARC_LEGACY=task', 'LOOM_ARC_PRIV_GAP=study:DELETE', 'LOOM_ARC_EXCESS=study:TRUNCATE', 'LOOM_ARC_SEQ_GAP=study_pk_seq', 'LOOM_PG_DONE=1'].join('\n'));
    expect(await host.readArchiveSchema('acme-health', ROLE, DB)).toEqual({ tables: ['patient', 'study'], legacyPublicTables: ['task'], privilegeGaps: ['study:DELETE'], excess: ['study:TRUNCATE'], sequenceGaps: ['study_pk_seq'] });
  });

  it('a read-back that never ran (database absent: no LOOM_ARC_READ) throws pg_job_unproven instead of reading as an empty schema', async () => {
    const { host } = rig('LOOM_SKIPPED_1=database_absent\nLOOM_PG_DONE=1');
    await expect(host.readArchiveSchema('acme-health', ROLE, DB)).rejects.toMatchObject({ code: 'pg_job_unproven' });
  });

  it('ensure: applied and present are accepted; a conflict throws archive_schema_conflict; no marker throws pg_job_unproven', async () => {
    await expect(rig('LOOM_ARC_SCHEMA=applied\nLOOM_PG_DONE=1').host.ensureArchiveSchema({ tenantId: 'acme-health', databaseName: DB, roleName: ROLE })).resolves.toBeUndefined();
    await expect(rig('LOOM_ARC_SCHEMA=present\nLOOM_PG_DONE=1').host.ensureArchiveSchema({ tenantId: 'acme-health', databaseName: DB, roleName: ROLE })).resolves.toBeUndefined();
    await expect(rig('LOOM_ARC_SCHEMA=legacy_public\nLOOM_PG_DONE=1').host.ensureArchiveSchema({ tenantId: 'acme-health', databaseName: DB, roleName: ROLE })).rejects.toMatchObject({ code: 'archive_schema_legacy_public' });
    await expect(rig('LOOM_ARC_SCHEMA=conflict\nLOOM_PG_DONE=1').host.ensureArchiveSchema({ tenantId: 'acme-health', databaseName: DB, roleName: ROLE })).rejects.toMatchObject({ code: 'archive_schema_conflict' });
    await expect(rig('LOOM_PG_DONE=1').host.ensureArchiveSchema({ tenantId: 'acme-health', databaseName: DB, roleName: ROLE })).rejects.toMatchObject({ code: 'pg_job_unproven' });
  });
});

const archiveProbe = (manifest: string): { failureThreshold: number; periodSeconds: number } => {
  const items = (JSON.parse(manifest) as { items: Array<{ kind: string; spec?: { template?: { spec?: { containers?: Array<{ name: string; startupProbe?: { failureThreshold: number; periodSeconds: number } }> } } } }> }).items;
  const p = items.find((i) => i.kind === 'Deployment')?.spec?.template?.spec?.containers?.find((c) => c.name === 'arc')?.startupProbe;
  if (!p) throw new Error('fixture: the rendered manifest has no arc startupProbe');
  return p;
};
const renderArchive = (): string => renderDicomManifest({ spec, images: IMAGES, namespace: 'loom-health', postgresFqdn: TARGET.postgresFqdn });

describe('archive rollout budget covers the pod startup window (probe 47468267688: CP gave up at 420 s, pod window 600 s)', () => {
  it('the budget is the RENDERED probe window + margin, and follows the probe (red if the budget is a separate constant)', () => {
    const p = archiveProbe(renderArchive());
    const window = p.failureThreshold * p.periodSeconds;
    expect(window).toBe(600); // positive control: the fixture is the real probe, not an empty one
    expect(archiveRolloutBudgetSeconds(renderArchive())).toBe(window + ARCHIVE_ROLLOUT_MARGIN_SECONDS);
    // Same manifest with the probe widened to 90 x 10: a constant-based budget stays at 720, the derived one moves to 1020.
    const widened = JSON.parse(renderArchive());
    widened.items.find((i: { kind: string }) => i.kind === 'Deployment').spec.template.spec.containers.find((c: { name: string }) => c.name === 'arc').startupProbe.failureThreshold = 90;
    expect(archiveRolloutBudgetSeconds(JSON.stringify(widened))).toBe(90 * 10 + ARCHIVE_ROLLOUT_MARGIN_SECONDS);
  });

  it('a manifest with no arc startupProbe cannot yield a budget: it throws instead of defaulting', () => {
    const none = JSON.parse(renderArchive());
    delete none.items.find((i: { kind: string }) => i.kind === 'Deployment').spec.template.spec.containers.find((c: { name: string }) => c.name === 'arc').startupProbe;
    expect(() => archiveRolloutBudgetSeconds(JSON.stringify(none))).toThrow(/no startupProbe/);
  });

  it('the Deployment progress deadline exceeds the startup window (the 600 s default equals it and would fail a pod that used all of it)', () => {
    const dep = (JSON.parse(renderArchive()) as { items: Array<{ kind: string; spec?: { progressDeadlineSeconds?: number } }> }).items.find((i) => i.kind === 'Deployment');
    const p = archiveProbe(renderArchive());
    expect(dep?.spec?.progressDeadlineSeconds).toBeGreaterThanOrEqual(p.failureThreshold * p.periodSeconds + ARCHIVE_ROLLOUT_MARGIN_SECONDS);
  });

  it('the host waits at least window + margin in total (every status command summed), even if the configured rolloutSeconds is smaller', async () => {
    const p = archiveProbe(renderArchive());
    const want = p.failureThreshold * p.periodSeconds + ARCHIVE_ROLLOUT_MARGIN_SECONDS;
    for (const rolloutSeconds of [undefined, 420, 60]) {
      const { host, sent } = rig('', (cmd) => (cmd.includes('rollout status') ? { exitCode: 1, logs: TIMER } : { exitCode: 0, logs: '' }), rolloutSeconds === undefined ? {} : { rolloutSeconds });
      await host.rolloutArchive(spec, false).catch(() => undefined);
      const waited = sent.flatMap((s) => [...s.cmd.matchAll(/rollout status .*--timeout=(\d+)s/g)].map((m) => Number(m[1]))).reduce((a, b) => a + b, 0);
      expect(waited, `rolloutSeconds=${rolloutSeconds}: waited ${waited} s, the pod window is ${p.failureThreshold * p.periodSeconds} s`).toBeGreaterThanOrEqual(want);
    }
  });

  it('a configured rolloutSeconds LARGER than the derived budget is honoured (the budget is a floor, not a cap)', async () => {
    const { host, sent } = rig('', (cmd) => (cmd.includes('rollout status') ? { exitCode: 1, logs: TIMER } : { exitCode: 0, logs: '' }), { rolloutSeconds: 1200 });
    await host.rolloutArchive(spec, false).catch(() => undefined);
    const waited = sent.flatMap((s) => [...s.cmd.matchAll(/rollout status .*--timeout=(\d+)s/g)].map((m) => Number(m[1]))).reduce((a, b) => a + b, 0);
    expect(waited).toBe(1200);
  });
});

describe('diagnostics: arc tail 16 KB, timestamps, in-pod probe of the 500 body', () => {
  const focus = { container: 'arc', probeUrl: `http://localhost:${ARCHIVE_PORT}${ARCHIVE_PROBE_PATH}` };

  it('with a focus the arc log tail is DIAG_DEEP_LOG_TAIL_BYTES and the probe curl is sent inside the container; without one neither is (control)', () => {
    expect(DIAG_DEEP_LOG_TAIL_BYTES).toBeGreaterThanOrEqual(16384);
    const deep = diagnosticsCommand('loom-health', 'dcm-acme-health', focus);
    expect(deep).toContain(`if [ "$c" = "arc" ]; then TB=${DIAG_DEEP_LOG_TAIL_BYTES}; TL=1000; fi`);
    expect(deep).toContain('kubectl exec pod/$p -n loom-health -c $c');
    expect(deep).toContain(`curl -sS -m 8 -w '\\nLOOM_HTTP=%{http_code}\\n' ${focus.probeUrl}`);
    expect(deep).toContain('echo "=== SECTION probe $p $c"'); // the marker the digest parser reads: without it the curl output is never attributed
    expect(deep).toContain('--timestamps'); // dates the 6-7 minute gap between "Waiting for" and "Starting Wildfly"
    expect(deep).toContain('SECTION log $p $c');
    const plain = diagnosticsCommand('loom-health', 'dcm-acme-health');
    expect(plain).not.toContain('kubectl exec');
    expect(plain).not.toContain(String(DIAG_DEEP_LOG_TAIL_BYTES));
  });

  it('discards no stderr and uses no head binary (the aks-command image has none)', () => {
    const deep = diagnosticsCommand('loom-health', 'dcm-x', focus);
    expect(deep).not.toContain('/dev/null');
    expect(deep).not.toMatch(/(^|[|;&(`\n]\s*)head\s/m);
  });

  it('refuses a focus that is not a plain container name / localhost URL (no text from outside reaches the shell)', () => {
    expect(() => diagnosticsCommand('ns', 'a', { container: 'arc; rm -rf /', probeUrl: focus.probeUrl })).toThrow(/container/);
    expect(() => diagnosticsCommand('ns', 'a', { container: 'arc', probeUrl: 'http://evil.example:80/x' })).toThrow(/probe URL/);
    expect(() => diagnosticsCommand('ns', 'a', { container: 'arc', probeUrl: 'http://localhost:8080/x; id' })).toThrow(/probe URL/);
  });

  it('the digest carries the probe status/body and the last ERROR lines, redacted (red if the probe section is parsed away or the error scan is dropped)', () => {
    const out = [
      '=== SECTION pods dcm-x', 'dcm-x-1 0/1 Running', '=== SECTION status dcm-x', 'POD=dcm-x-1 PHASE=Running RESTARTS=0 WAITING= INITWAITING=',
      '=== SECTION log dcm-x-1 arc',
      '2026-12-05T02:45:05Z [pod/dcm-x-1/arc] 02:45:05 INFO  [org.jboss.as] WildFly started',
      '2026-12-05T02:51:09Z [pod/dcm-x-1/arc] 02:51:09 ERROR [org.hibernate.engine.jdbc.spi.SqlExceptionHelper] ERROR: relation "instance" does not exist',
      '2026-12-05T02:51:09Z [pod/dcm-x-1/arc] 02:51:09 INFO  [org.dcm4chee] tail line',
      '=== SECTION probe dcm-x-1 arc',
      '{"errorMessage":"HTTP 500 Internal Server Error"} password=hunter2hunter2',
      'LOOM_HTTP=500',
    ].join('\n');
    const d = buildDigest(out);
    expect(d.digest).toContain('in-pod probe [arc]');
    expect(d.digest).toContain('LOOM_HTTP=500');
    expect(d.digest).toContain('relation "instance" does not exist');
    expect(d.digest).not.toContain('hunter2hunter2'); // redacted
    expect(d.full).toContain('LOOM_HTTP=500');
  });
});

// Documented, not counted as coverage (assertion-design.md 5): the base64/gunzip applets of postgres:16-alpine and the real psql \if/\gset
// behaviour are NOT exercised by anything above. They were executed by hand against postgres:16-alpine; that run is reported in the PR.
