/**
 * SQL for the LHDS measurement session (lhds-dicom-probe.yml mode=measure; ADR-007 A2 plan Q1, Q6, Q7). Pure strings, no I/O.
 *
 * SCOPE (operator decision 2026-12-21): writes only on the SYNTHETIC `ms-*` tenant's own database, inside its archive schema, and every object this
 * file creates is named `loom_mq1_*` / `loom_mq6_*` so a leftover is unmistakable and `assertScratchOnly` can check it mechanically. Q7 is a single
 * read-only transaction against another tenant's database (the kept demo tenant) and is checked by `assertReadOnly`.
 */

/** The archive's PostgreSQL schema in the tenant database (apps/loom-health-cp/src/jobs/dicom-tenant-engine.ts ARCHIVE_PG_SCHEMA; a test lifts it from the source). */
export const ARCHIVE_SCHEMA = 'dcm4chee';
const S = ARCHIVE_SCHEMA;

/** Key Object Selection Document Storage, the SOP class of a DICOM rejection note. A user can store KOS objects too, so the class alone is not enough. */
export const KOS_CUID = '1.2.840.10008.5.1.4.1.1.88.59';
/** Concept-name codes (designator DCM) of the four rejection notes GET /dcm4chee-arc/reject listed in run 51187952657. */
export const REJECT_CONCEPTS = Object.freeze(['113001', '113037', '113038', '113039']);
const CONCEPT_LIST = REJECT_CONCEPTS.map((c) => `'${c}'`).join(', ');

/** Q1 counting infrastructure: one row per changed archive row (table, operation, changed columns), labelled with the step the runner sets before each action. */
export const q1SetupSql = () => `CREATE TABLE IF NOT EXISTS ${S}.loom_mq1_state (k int PRIMARY KEY, step text);
INSERT INTO ${S}.loom_mq1_state (k, step) VALUES (1, 'idle') ON CONFLICT (k) DO UPDATE SET step = 'idle';
CREATE TABLE IF NOT EXISTS ${S}.loom_mq1_log (id bigserial PRIMARY KEY, step text, tbl text, op text, chg text, sig text, at timestamptz DEFAULT clock_timestamp());
GRANT SELECT ON ${S}.loom_mq1_state TO PUBLIC;
GRANT INSERT ON ${S}.loom_mq1_log TO PUBLIC;
GRANT USAGE ON SEQUENCE ${S}.loom_mq1_log_id_seq TO PUBLIC;
CREATE OR REPLACE FUNCTION ${S}.loom_mq1_fn() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE s text; c text; g text; cd text; j jsonb;
BEGIN
  SELECT step INTO s FROM ${S}.loom_mq1_state WHERE k = 1;
  IF TG_OP = 'UPDATE' THEN
    SELECT string_agg(n.key, ',' ORDER BY n.key) INTO c FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key) WHERE n.value IS DISTINCT FROM o.value;
  END IF;
  -- What the producer would have in the trigger row when a row is inserted or deleted: the SOP class, and for an instance the concept-name code.
  IF TG_OP <> 'UPDATE' AND TG_TABLE_NAME IN ('instance', 'series') THEN
    j := to_jsonb(COALESCE(NEW, OLD));
    IF TG_TABLE_NAME = 'instance' THEN
      SELECT k.code_value || ':' || k.code_designator INTO cd FROM ${S}.code k WHERE k.pk = (j->>'srcode_fk')::bigint;
      g := 'cuid=' || COALESCE(j->>'sop_cuid', 'none') || ',code=' || COALESCE(cd, 'none');
    ELSE
      g := 'cuid=' || COALESCE(j->>'sop_cuid', 'none') || ',modality=' || COALESCE(j->>'modality', 'none');
    END IF;
    g := regexp_replace(g, '[^A-Za-z0-9.,:=_-]', '_', 'g');
  END IF;
  INSERT INTO ${S}.loom_mq1_log (step, tbl, op, chg, sig) VALUES (s, TG_TABLE_NAME, TG_OP, c, g);
  RETURN NULL;
END $f$;
DO $d$ DECLARE t text; BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${S}' AND tablename NOT LIKE 'loom\\_mq%' LOOP
    EXECUTE format('CREATE TRIGGER loom_mq1_trg AFTER INSERT OR UPDATE OR DELETE ON ${S}.%I FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq1_fn()', t);
  END LOOP;
END $d$;
SELECT 'MEASURE q1 triggers_created=' || count(*) FROM pg_trigger WHERE tgname = 'loom_mq1_trg';
SELECT 'MEASURE q1 tables_total=' || count(*) FROM pg_tables WHERE schemaname = '${S}' AND tablename NOT LIKE 'loom\\_mq%';
`;

export const q1ReportSql = () => `SELECT 'MEASURE q1 cnt_' || step || '_' || tbl || '_' || lower(op) || '=' || count(*) FROM ${S}.loom_mq1_log GROUP BY step, tbl, op ORDER BY 1;
SELECT 'MEASURE q1 chg_' || step || '_' || tbl || '=' || string_agg(DISTINCT chg, '|') FROM ${S}.loom_mq1_log WHERE op = 'UPDATE' AND chg IS NOT NULL GROUP BY step, tbl ORDER BY 1;
SELECT 'MEASURE q1 row_' || step || '_' || tbl || '_' || lower(op) || '=' || string_agg(sig || ',n=' || n, '|') FROM (SELECT step, tbl, op, sig, count(*) AS n FROM ${S}.loom_mq1_log WHERE sig IS NOT NULL GROUP BY step, tbl, op, sig) x GROUP BY step, tbl, op ORDER BY 1;
SELECT 'MEASURE q1 log_total=' || count(*) FROM ${S}.loom_mq1_log;
`;

export const q1DropSql = () => `DO $d$ DECLARE t text; BEGIN
  FOR t IN SELECT c.relname FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE g.tgname = 'loom_mq1_trg' AND n.nspname = '${S}' LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS loom_mq1_trg ON ${S}.%I', t);
  END LOOP;
END $d$;
DROP FUNCTION IF EXISTS ${S}.loom_mq1_fn();
DROP TABLE IF EXISTS ${S}.loom_mq1_log;
DROP TABLE IF EXISTS ${S}.loom_mq1_state;
SELECT 'MEASURE q1 drop_remaining=' || ((SELECT count(*) FROM pg_trigger WHERE tgname = 'loom_mq1_trg') + (SELECT count(*) FROM pg_tables WHERE schemaname = '${S}' AND tablename LIKE 'loom\\_mq1%'));
`;

/**
 * Q6: the accepted ADR-007 A2 option C trigger set (INSERT and DELETE on study, series and instance; INSERT on rejected_instance; NO UPDATE trigger)
 * writing a scratch outbox, plus the INSERT grant the ADR assumes for the archive role (psql variable :"role" = the tenant's PG role, set by pgq.sh).
 * The function also marks the rows a reject adds (`note`), so the cost of that filter is inside the measured latency and its accuracy is counted:
 * an instance row is a note when sop_cuid is KOS AND srcode_fk points at a reject concept (one primary-key lookup, only for KOS rows). A series row has
 * no concept code, so a KOS series is marked from sop_cuid alone, which a user-stored KOS series shares.
 */
export const q6SetupSql = () => `CREATE TABLE IF NOT EXISTS ${S}.loom_mq6_outbox (seq bigserial PRIMARY KEY, tbl text, op text, uid text, note boolean NOT NULL DEFAULT false, lookup_us int, at timestamptz DEFAULT clock_timestamp());
CREATE OR REPLACE FUNCTION ${S}.loom_mq6_fn() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE j jsonb; is_note boolean := false; t0 timestamptz; us int;
BEGIN
  j := to_jsonb(COALESCE(NEW, OLD));
  IF j->>'sop_cuid' = '${KOS_CUID}' THEN
    IF TG_TABLE_NAME = 'instance' THEN
      t0 := clock_timestamp();
      is_note := EXISTS (SELECT 1 FROM ${S}.code k WHERE k.pk = (j->>'srcode_fk')::bigint AND k.code_designator = 'DCM' AND k.code_value IN (${CONCEPT_LIST}));
      us := (EXTRACT(EPOCH FROM clock_timestamp() - t0) * 1000000)::int;
    ELSIF TG_TABLE_NAME = 'series' THEN
      is_note := true;
    END IF;
  END IF;
  INSERT INTO ${S}.loom_mq6_outbox (tbl, op, uid, note, lookup_us) VALUES (TG_TABLE_NAME, TG_OP, COALESCE(j->>'sop_iuid', j->>'series_iuid', j->>'study_iuid'), is_note, us);
  RETURN NULL;
END $f$;
CREATE TRIGGER loom_mq6_trg AFTER INSERT OR DELETE ON ${S}.study FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq6_fn();
CREATE TRIGGER loom_mq6_trg AFTER INSERT OR DELETE ON ${S}.series FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq6_fn();
CREATE TRIGGER loom_mq6_trg AFTER INSERT OR DELETE ON ${S}.instance FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq6_fn();
CREATE TRIGGER loom_mq6_trg AFTER INSERT ON ${S}.rejected_instance FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq6_fn();
GRANT INSERT ON ${S}.loom_mq6_outbox TO :"role";
GRANT USAGE ON SEQUENCE ${S}.loom_mq6_outbox_seq_seq TO :"role";
SELECT 'MEASURE q6 triggers_created=' || count(*) FROM pg_trigger WHERE tgname = 'loom_mq6_trg';
`;

/** As the TENANT's role: may it INSERT into the outbox (the grant ADR-007 assumes)? RETURNING 1 reads no column, so no SELECT privilege is needed or implied. */
export const q6RoleSql = () => `WITH i AS (INSERT INTO ${S}.loom_mq6_outbox (tbl, op, uid) VALUES ('probe', 'INSERT', 'role-check') RETURNING 1) SELECT 'MEASURE q6 role_insert=ok' FROM i;
`;

/** As the TENANT's role: it must NOT be able to create a trigger (the archive role holds DML only). A count of 1 means it could. */
export const q6RoleDdlSql = () => `CREATE TRIGGER loom_mq6_probe AFTER INSERT ON ${S}.loom_mq6_outbox FOR EACH ROW EXECUTE FUNCTION ${S}.loom_mq6_fn();
SELECT 'MEASURE q6 tenant_trigger_created=' || count(*) FROM pg_trigger WHERE tgname = 'loom_mq6_probe';
`;

/** `sopLike` is the instance UID prefix + '%' of the first 10 studies of the trigger-on run (validated: digits and dots only). */
export function q6ReportSql(sopLike) {
  if (!/^[0-9.]{10,60}%$/.test(sopLike)) throw new Error('q6ReportSql: sopLike must be digits and dots ending in %');
  return `SELECT 'MEASURE q6 track_commit_ts=' || current_setting('track_commit_timestamp');
SELECT 'MEASURE q6 outbox_instance_inserts=' || count(*) FROM ${S}.loom_mq6_outbox WHERE tbl = 'instance' AND op = 'INSERT';
SELECT 'MEASURE q6 outbox_instance_note_inserts=' || count(*) FROM ${S}.loom_mq6_outbox WHERE tbl = 'instance' AND op = 'INSERT' AND note;
SELECT 'MEASURE q6 outbox_rejected_instance_inserts=' || count(*) FROM ${S}.loom_mq6_outbox WHERE tbl = 'rejected_instance' AND op = 'INSERT';
SELECT 'MEASURE q6 note_lookup_n=' || count(lookup_us) FROM ${S}.loom_mq6_outbox;
SELECT 'MEASURE q6 note_lookup_avg_us=' || round(avg(lookup_us))::int FROM ${S}.loom_mq6_outbox HAVING count(lookup_us) > 0;
SELECT 'MEASURE q6 note_lookup_max_us=' || max(lookup_us) FROM ${S}.loom_mq6_outbox HAVING count(lookup_us) > 0;
SELECT 'MEASURE q6 outbox_study_inserts=' || count(*) FROM ${S}.loom_mq6_outbox WHERE tbl = 'study' AND op = 'INSERT';
SELECT 'MEASURE q6 outbox_series_inserts=' || count(*) FROM ${S}.loom_mq6_outbox WHERE tbl = 'series' AND op = 'INSERT';
SELECT 'MEASURE q6 at_vs_seq_inversions=' || count(*) FROM (SELECT at, lag(at) OVER (ORDER BY seq) AS p FROM (SELECT * FROM ${S}.loom_mq6_outbox WHERE tbl = 'instance' AND op = 'INSERT' ORDER BY seq DESC LIMIT 20) c) x WHERE at < p;
SELECT current_setting('track_commit_timestamp') = 'on' AS tc \\gset
\\if :tc
SELECT 'MEASURE q6 commit_ts_inversions=' || count(*) FROM (SELECT ct, lag(ct) OVER (ORDER BY seq) AS p FROM (SELECT seq, pg_xact_commit_timestamp(xmin) AS ct FROM ${S}.loom_mq6_outbox WHERE tbl = 'instance' AND op = 'INSERT' ORDER BY seq DESC LIMIT 20) c) x WHERE ct < p;
\\endif
SELECT 'MEASURE q6 inst_' || n || '=' || sop || '|' || ms FROM (SELECT row_number() OVER (ORDER BY created_time) AS n, sop_iuid AS sop, floor(extract(epoch FROM created_time) * 1000)::bigint AS ms FROM ${S}.instance WHERE sop_iuid LIKE '${sopLike}') x WHERE n <= 10;
`;
}

export const q6DropSql = () => `DROP TRIGGER IF EXISTS loom_mq6_probe ON ${S}.loom_mq6_outbox;
DROP TRIGGER IF EXISTS loom_mq6_trg ON ${S}.study;
DROP TRIGGER IF EXISTS loom_mq6_trg ON ${S}.series;
DROP TRIGGER IF EXISTS loom_mq6_trg ON ${S}.instance;
DROP TRIGGER IF EXISTS loom_mq6_trg ON ${S}.rejected_instance;
DROP FUNCTION IF EXISTS ${S}.loom_mq6_fn();
DROP TABLE IF EXISTS ${S}.loom_mq6_outbox;
SELECT 'MEASURE q6 drop_remaining=' || ((SELECT count(*) FROM pg_trigger WHERE tgname LIKE 'loom\\_mq6%') + (SELECT count(*) FROM pg_tables WHERE schemaname = '${S}' AND tablename LIKE 'loom\\_mq6%'));
`;

/** Q7: ONE read-only transaction (session default read-only AND BEGIN READ ONLY) against the kept demo tenant's FHIR database. */
export const q7Sql = () => `SET default_transaction_read_only = on;
BEGIN READ ONLY;
SELECT 'MEASURE q7 outbox_table=' || CASE WHEN to_regclass('public.loom_outbox') IS NULL THEN 'absent' ELSE 'present' END;
SELECT 'MEASURE q7 outbox_rows=' || count(*) FROM public.loom_outbox;
COMMIT;
`;

const WRITE_VERB = /\b(INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE|COPY|VACUUM|REINDEX|COMMENT\s+ON)\b/i;

/** Split on `;` outside a $tag$ ... $tag$ body, so a function or DO body is one statement. */
export function statements(sql) {
  const out = []; let cur = ''; let tag = null;
  for (let i = 0; i < sql.length; i++) {
    const rest = sql.slice(i);
    const m = /^\$[A-Za-z_]*\$/.exec(rest);
    if (m) { if (tag === null) tag = m[0]; else if (tag === m[0]) tag = null; cur += m[0]; i += m[0].length - 1; continue; }
    if (sql[i] === ';' && tag === null) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += sql[i];
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Every write statement in `sql` must name a `loom_mq` object: nothing else in the tenant database may be created, altered, granted, dropped or written.
 * Returns the offending statements (empty = clean). `SET` of a psql/session variable and SELECTs are not writes.
 */
export function scratchViolations(sql) {
  return statements(sql).filter((st) => WRITE_VERB.test(st) && !/loom_mq/.test(st));
}

/** Q7 contract: opens with the read-only session default, runs inside BEGIN READ ONLY, contains no write verb (the one `SET` is the read-only switch itself). */
export function readOnlyViolations(sql) {
  const bad = statements(sql).filter((st) => WRITE_VERB.test(st));
  if (!/^SET default_transaction_read_only = on;/i.test(sql.trim())) bad.push('missing the SET default_transaction_read_only = on opener');
  if (!/BEGIN READ ONLY;/i.test(sql)) bad.push('missing BEGIN READ ONLY');
  return bad;
}
