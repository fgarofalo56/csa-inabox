/**
 * `--mode measure` of scripts/measure/health/lhds-dicom-probe-run.mjs: the LHDS live-stamp measurement session (plan Q1-Q7, ADR-007 A2) as a
 * re-runnable workflow. Reuses the probe's synthetic-tenant create/destroy, `az aks command invoke` path and cleanup-always semantics; adds nothing
 * that opens a port or changes a security control.
 *
 * Writes (operator decision 2026-12-21) happen ONLY on the synthetic ms-a-/ms-b- tenants this run created: STOW, reject, delete, scratch triggers
 * named loom_mq*, one blob's access tier. The kept demo tenant is read: one unauthenticated metadata GET and one BEGIN READ ONLY transaction.
 * HL7 and DIMSE ports are never connected to; that sub-item is reported as NEEDS_OPERATOR.
 *
 * Output: <results-dir>/q1.json .. q7.json, summary.json, summary.md. Exit 0 = every selected question ANSWERED; 2 = at least one UNKNOWN / PARTIAL /
 * NEEDS_OPERATOR (a statement about what was measured, never a claim the stamp is broken); 1 = this runner failed or its cleanup could not be confirmed.
 * NOT yet exercised live: the first dispatch is the receipt.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpCall, disableClient, MintError, redact } from './mint-tenant-token.mjs';
import { defaultExec, scrub } from './lhds-fhir-crud-probe-run.mjs';
import {
  BLOB_NAME_RE, NAMESPACE, SOP_CLASS, SOP_PREFIX, STOW_CONTENT_TYPE, aksRun, archiveName, archivePodSelector, el, gatewayBase, mintBoth, mkSay, pixelAccountFromJob,
  refreshCpToken, refresherName, renderBlobListScript, resolvePublicBase, stowBody, us,
} from './lhds-dicom-probe-run.mjs';
import {
  Q3_LEVELS, Q6_REJECTS, Q6_SIZES, QUESTION_IDS, headline, pickRejectCodes, q6RejectStats, compareBlobAndRow, decideQ1, decideQ2, decideQ3, decideQ4, decideQ5, decideQ6, decideQ7, overallMeasureCode, parseMeasureLogs, q6Stats, scrubText,
  unknownResult, valuesOf, writeResults,
} from './lhds-measure-lib.mjs';
import { q1DropSql, q1ReportSql, q1SetupSql, q6DropSql, q6ReportSql, q6RoleDdlSql, q6RoleSql, q6SetupSql, q7Sql } from './lhds-measure-sql.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MEASURE_SH = join(HERE, 'lhds-measure.sh');
export const MEASURE_PGQ_SH = join(HERE, 'lhds-measure-pgq.sh');
export const PG_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';
export const STORAGE_RESOURCE = 'https://storage.azure.com/';
export const ARCHIVE_AET = 'DCM4CHEE';
/** Q3 waits this long between the +0 and the +5 min listing. */
export const Q3_WAIT_MS = 300_000;
/** A load chunk stops after this many seconds: the tenant token lives ~300 s and an invoke needs ~30 s to start. */
export const Q6_CHUNK_S = 150;
export const Q6_CHUNK_MAX = 400;
/** Position inside the 100-instance cell of the first study Q6 rejects (past the 10 the blob-timing check reads). */
const Q6_REJECT_FROM = 50;
const ACTION_RE = /^[a-z0-9]{2,12}$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]{0,30}$/;
/** No single quote, backslash, newline, dollar or backtick: env.sh is sourced by sh and every value is single-quoted. */
const ENV_VALUE = /^[^'\\\n\r$`]{0,600}$/;
const CODE_PART = /^[0-9A-Za-z.-]{1,16}$/;
const FQDN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const PG_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;
const IMAGE_BY_DIGEST = /^[A-Za-z0-9][A-Za-z0-9./_-]{1,200}@sha256:[0-9a-f]{64}$/;
const DB_NAME = /^[A-Za-z0-9_]{1,63}$/;

// ---- synthetic DICOM with fixed-length UID slots ------------------------------------------------------------------------------------------

/** 48-character UID: prefix + kind digit (1 SOP, 2 study, 3 series) + 19 zero-padded digits. The shell twin is `uid` in lhds-measure.sh. */
export const muid = (kind, base, k) => `${SOP_PREFIX}${kind}${String(base + k).padStart(19, '0')}`;

/** Part-10 instance like the probe's buildDicom, plus Patient ID, Issuer of Patient ID (0010,0021) and Institution Name (0008,0080) for the partition question. Elements stay in tag order. */
export function buildMeasureDicom({ study, series, sop, date, patientId = 'SYN-PROBE', issuer, institution }) {
  const meta = Buffer.concat([
    el(0x0002, 0x0001, 'OB', Buffer.from([0, 1])), el(0x0002, 0x0002, 'UI', SOP_CLASS), el(0x0002, 0x0003, 'UI', sop),
    el(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'), el(0x0002, 0x0012, 'UI', '1.2.826.0.1.3680043.10.5555.1'),
  ]);
  const gl = Buffer.alloc(4); gl.writeUInt32LE(meta.length, 0);
  const data = Buffer.concat([
    el(0x0008, 0x0016, 'UI', SOP_CLASS), el(0x0008, 0x0018, 'UI', sop), el(0x0008, 0x0020, 'DA', date), el(0x0008, 0x0060, 'CS', 'OT'),
    ...(institution ? [el(0x0008, 0x0080, 'LO', institution)] : []),
    el(0x0010, 0x0010, 'PN', 'PROBE^SYNTHETIC'), el(0x0010, 0x0020, 'LO', patientId), ...(issuer ? [el(0x0010, 0x0021, 'LO', issuer)] : []),
    el(0x0020, 0x000d, 'UI', study), el(0x0020, 0x000e, 'UI', series),
    el(0x0028, 0x0002, 'US', us(1)), el(0x0028, 0x0004, 'CS', 'MONOCHROME2'), el(0x0028, 0x0010, 'US', us(2)), el(0x0028, 0x0011, 'US', us(2)),
    el(0x0028, 0x0100, 'US', us(8)), el(0x0028, 0x0101, 'US', us(8)), el(0x0028, 0x0102, 'US', us(7)), el(0x0028, 0x0103, 'US', us(0)),
    el(0x7fe0, 0x0010, 'OB', Buffer.from([0, 64, 128, 255])),
  ]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM', 'latin1'), el(0x0002, 0x0000, 'UL', gl), meta, data]);
}

/**
 * The multipart STOW body cut into 5 parts around the UID slots, in the order lhds-measure.sh `mk` splices them: SOP (file meta), SOP (dataset), STUDY, SERIES.
 * Throws when the slots do not occur exactly once more than expected or not in that order (a swapped splice would store a corrupt UID).
 */
export function measureTemplate(opts) {
  const slot = (kind) => muid(kind, 0, 0);
  const body = stowBody(buildMeasureDicom({ ...opts, study: slot('2'), series: slot('3'), sop: slot('1') }));
  const at = (kind, from = 0) => body.indexOf(Buffer.from(slot(kind), 'latin1'), from);
  const sop1 = at('1'); const sop2 = at('1', sop1 + 48); const study = at('2'); const series = at('3');
  if (at('1', sop2 + 48) !== -1 || at('2', study + 48) !== -1 || at('3', series + 48) !== -1) throw new Error('measureTemplate: a UID slot occurs more often than expected');
  if (!(sop1 >= 0 && sop1 < sop2 && sop2 < study && study < series)) throw new Error('measureTemplate: UID slots are not in the order SOP, SOP, STUDY, SERIES');
  return [body.subarray(0, sop1), body.subarray(sop1 + 48, sop2), body.subarray(sop2 + 48, study), body.subarray(study + 48, series), body.subarray(series + 48)];
}

export function renderEnv(map) {
  return `${Object.entries(map).map(([k, v]) => {
    if (!ENV_KEY.test(k)) throw new Error(`renderEnv: bad key ${k}`);
    if (!ENV_VALUE.test(String(v))) throw new Error(`renderEnv: value of ${k} has a character the shell file cannot carry safely`);
    return `${k}='${v}'`;
  }).join('\n')}\n`;
}

const parseTimes = (v) => String(v).split(',').filter(Boolean).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
const rejectCodeFrom = (e) => (e && CODE_PART.test(String(e.codeValue ?? '')) && CODE_PART.test(String(e.codingSchemeDesignator ?? '')) ? `${e.codeValue}%5E${e.codingSchemeDesignator}` : null);

/** Reject codes from the body of GET /dcm4chee-arc/reject (a JSON array of rejection notes). Unparseable or truncated: []. */
export function parseRejectCodes(body) {
  let j; try { j = JSON.parse(String(body ?? '')); } catch { return []; }
  const arr = Array.isArray(j) ? j : Array.isArray(j?.rejectionNotes) ? j.rejectionNotes : [];
  return [...new Set(arr.map(rejectCodeFrom).filter(Boolean))].slice(0, 32);
}

async function az(deps, args, secrets = []) {
  const r = await (deps.exec ?? defaultExec)('az', args, {});
  return { code: r.code, out: String(r.stdout ?? ''), err: redact(scrub(r.stderr ?? '', secrets), 300) };
}

/** PostgreSQL host + admin identity from the stamp deployment, and the PG client image the control plane itself uses (digest pinned). Never prints either. */
export async function discoverPg(c, deps) {
  const sub = c.aksSub ? ['--subscription', c.aksSub] : [];
  const d = await az(deps, ['deployment', 'group', 'show', '-g', c.aksRg, '-n', `lhds-stamp-${c.stamp}`, ...sub, '--query', '{pg: properties.outputs.stamp.value.postgresFqdn, adm: properties.outputs.pgAdminIdentity.value.name}', '-o', 'json']);
  let o; try { o = JSON.parse(d.out); } catch { o = undefined; }
  if (d.code !== 0 || !o) return { ok: false, note: `could not read the stamp deployment lhds-stamp-${c.stamp} (az exit ${d.code}): ${d.err}` };
  if (!FQDN.test(String(o.pg ?? '')) || !PG_NAME.test(String(o.adm ?? ''))) return { ok: false, note: 'the stamp deployment has no usable postgresFqdn / pgAdminIdentity.name output' };
  const i = await az(deps, ['containerapp', 'list', ...sub, '--query', "[?name=='loom-health-cp'] | [0].properties.template.containers[0].env[?name=='LOOM_HEALTH_CP_PG_CLIENT_IMAGE'].value | [0]", '-o', 'tsv']);
  const image = i.out.trim();
  if (i.code !== 0 || !IMAGE_BY_DIGEST.test(image)) return { ok: false, note: `could not read the control plane's digest-pinned PG client image (az exit ${i.code}${i.code === 0 ? ', value is not name@sha256:<64 hex>' : `: ${i.err}`})` };
  return { ok: true, host: o.pg, admin: o.adm, image };
}

/** Pixel account facts (kind, SKU, tier, versioning, delete retention) by ARM reads only; null fields mean unreadable, never "off". */
export async function discoverStorage(c, deps, account) {
  const sub = c.aksSub ? ['--subscription', c.aksSub] : [];
  const f = await az(deps, ['resource', 'list', ...sub, '--name', account, '--resource-type', 'Microsoft.Storage/storageAccounts', '--query', '[0].id', '-o', 'tsv']);
  const id = f.out.trim();
  if (f.code !== 0 || !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Storage\/storageAccounts\/[a-z0-9]{3,24}$/i.test(id)) return { readable: false, note: `could not resolve the storage account (az exit ${f.code})` };
  const a = await az(deps, ['resource', 'show', '--ids', id, '--query', '{kind: kind, sku: sku.name, tier: properties.accessTier}', '-o', 'json']);
  const b = await az(deps, ['resource', 'show', '--ids', `${id}/blobServices/default`, '--api-version', '2023-01-01', '--query', '{versioning: properties.isVersioningEnabled, retention: properties.deleteRetentionPolicy.enabled, days: properties.deleteRetentionPolicy.days}', '-o', 'json']);
  let ja; let jb; try { ja = JSON.parse(a.out); } catch { ja = undefined; } try { jb = JSON.parse(b.out); } catch { jb = undefined; }
  return {
    readable: !!(ja || jb), kind: ja?.kind ?? null, sku: ja?.sku ?? null, accessTier: ja?.tier ?? null,
    versioning: jb ? (jb.versioning === true ? 'enabled' : jb.versioning === false || jb.versioning === null ? 'disabled' : 'unknown') : 'not read',
    deleteRetention: jb ? (jb.retention ? `enabled, ${jb.days ?? '?'} days` : 'disabled') : 'not read',
  };
}

// ---- the session -------------------------------------------------------------------------------------------------------------------------

export async function phaseMeasure(c, deps = {}) {
  const rawSay = mkSay(deps);
  const say = (s) => rawSay(scrubText(s));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const minted = []; const secrets = [];
  const selected = QUESTION_IDS.filter((q) => c.questions.split(',').includes(q));
  const startedAt = new Date(now()).toISOString();
  const results = new Map();
  const resultsDir = c.resultsDir || mkdtempSync(join(deps.tmpRoot ?? process.env.RUNNER_TEMP ?? tmpdir(), 'lhds-measure-results-'));
  let dir; let code = 0; let started = false; let abort = '';
  const wipe = () => { if (dir) { rmSync(dir, { recursive: true, force: true }); dir = undefined; } };
  const base = Math.floor(now() / 1000) * 1_000_000;
  const year = new Date(now()).getUTCFullYear();
  const date = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
  const tomorrow = new Date(now() + 86_400_000).toISOString().slice(0, 10);
  let publicBase; let pg = { ok: false, note: 'not resolved' }; let picked; let rejectList = { status: undefined, codes: [] };
  const budgetMs = c.measureBudgetMin * 60_000;
  const tpl = { t1: measureTemplate({ date }), ta: measureTemplate({ date, patientId: 'SYN-PA', issuer: 'LOOMFAC-A', institution: 'LOOM FACILITY A' }), tb: measureTemplate({ date, patientId: 'SYN-PB', issuer: 'LOOMFAC-B', institution: 'LOOM FACILITY B' }) };
  const sqlFiles = { 'q1_setup.sql': q1SetupSql(), 'q1_report.sql': q1ReportSql(), 'q1_drop.sql': q1DropSql(), 'q6_setup.sql': q6SetupSql(), 'q6_role.sql': q6RoleSql(), 'q6_roleddl.sql': q6RoleDdlSql(), 'q6_drop.sql': q6DropSql(), 'q7.sql': q7Sql() };
  const demoDb = `lhds_${c.demoTenant.replaceAll('-', '_')}`;
  let storageFacts = {};
  const quiet = () => {};
  const hasBlob = (names, sop) => names.some((n) => n.endsWith(`/${sop}`));

  /** One invoke of lhds-measure.sh with fresh files: a fresh tenant token each time (they live ~300 s), env.sh, templates, SQL, the blob lister. */
  async function invoke(action, extra = {}, opt = {}) {
    if (!ACTION_RE.test(action)) throw new Error(`bad action ${action}`);
    if (!await refreshCpToken(c, deps, secrets)) return { ok: false, note: 'could not re-acquire a control-plane token from the az login' };
    const t = await mintBoth(c, deps, quiet, minted, secrets, [[c.a, 'measure']], publicBase);
    if (!t.ok) return { ok: false, note: 'the minted tenant token is not what the measurement needs' };
    const env = {
      T: c.a, ARC: archiveName(c.a), GW: gatewayBase(c.a), NS: NAMESPACE, AET: ARCHIVE_AET, SEL: archivePodSelector(c.a), REF: refresherName(c.a), PFX: SOP_PREFIX, CT: STOW_CONTENT_TYPE,
      BASE: String(base), YEAR: String(year), CODE_REJECT: picked?.primary ?? 'none', CODE_COMPARE: picked?.compare ?? '', TOMORROW: tomorrow, DEMO_DB: demoDb,
      NOPG: pg.ok ? '0' : '1', PGHOSTV: pg.ok ? pg.host : 'none', PGADMIN: pg.ok ? pg.admin : 'none', PGIMG: pg.ok ? pg.image : 'none', PGSCOPE_ENC: encodeURIComponent(PG_SCOPE), ...extra,
    };
    const put = (name, data) => { writeFileSync(join(dir, name), data, { mode: 0o600 }); };
    const files = ['lhds-measure.sh', 'pgq.sh', 'env.sh', 'hdrA'];
    put('lhds-measure.sh', readFileSync(MEASURE_SH)); put('pgq.sh', readFileSync(MEASURE_PGQ_SH)); put('env.sh', renderEnv(env)); put('hdrA', `Authorization: Bearer ${t.tokens[c.a]}\n`);
    for (const [name, parts] of Object.entries(tpl)) parts.forEach((p, i) => { put(`${name}.p${i}`, p); files.push(`${name}.p${i}`); });
    for (const [name, sql] of Object.entries(sqlFiles)) { put(name, sql); files.push(name); }
    for (const [name, sql] of Object.entries(opt.sqlExtra ?? {})) { put(name, sql); files.push(name); }
    put('bloblist.sh', renderBlobListScript({ tenantA: c.a, sop: muid('1', base, 0), tries: 1, pause: 0, meta: !!opt.blobMeta, prefix: opt.blobPrefix })); files.push('bloblist.sh');
    if (opt.storageToken) { put('hdrS', `Authorization: Bearer ${opt.storageToken}\n`); files.push('hdrS'); }
    const r = await aksRun(c, deps, dir, `sh lhds-measure.sh ${action}`, files, secrets);
    if (!r.ok) return { ok: false, note: r.note };
    const parsed = parseMeasureLogs(r.logs);
    if (parsed.rows.length === 0) return { ok: false, note: `lhds-measure.sh ${action} printed no MEASURE line${parsed.unparsed ? ` (${parsed.unparsed} unrecognised)` : ''}`, logs: r.logs, parsed };
    return { ok: true, parsed, logs: r.logs };
  }
  const need = (q, r) => (r.ok ? null : unknownResult(q, `the in-cluster step could not run: ${redact(r.note, 300)}`));
  const refused = (q, parsed) => (parsed.facts.run?.refused ? unknownResult(q, `the in-cluster driver refused to run: ${parsed.facts.run.refused}`) : null);
  const needPg = (q) => (pg.ok ? null : unknownResult(q, `no PostgreSQL target: ${pg.note}`));

  // ---- the questions ----------------------------------------------------------------------------------------------------------------------
  async function listRejects() {
    if (picked) return;
    const r = await invoke('q2list');
    const f = r.ok ? (r.parsed.facts.q2 ?? {}) : {};
    rejectList = { status: f.list_status, codes: f.list_status === '200' ? parseRejectCodes(f.list_body) : [], note: r.ok ? '' : r.note };
    picked = pickRejectCodes(rejectList);
    say(`reject codes: list status ${rejectList.status ?? 'not read'}, ${rejectList.codes.length} code(s) parsed; ${picked.primary ? `Q1/Q3/Q6 use 113039^DCM${picked.compare ? ', 113038^DCM beside it' : ''}` : picked.reason}`);
  }
  const runners = {
    async q1() {
      const bad = needPg('q1'); if (bad) return bad;
      await listRejects();
      if (!picked.primary) return unknownResult('q1', picked.reason);
      const r = await invoke('q1'); const e = need('q1', r) ?? refused('q1', r.parsed); if (e) return e;
      return decideQ1(r.parsed.facts.q1 ?? {});
    },
    async q2() {
      await listRejects();
      // at most 6 codes are walked; 113039 and 113038 are always among them when listed
      const codes = rejectList.codes.length <= 6 ? rejectList.codes : [...new Set([picked.primary, picked.compare, ...rejectList.codes].filter(Boolean))].slice(0, 6);
      if (!codes.length) return decideQ2({ list_status: rejectList.status }, { codes: [] });
      const r = await invoke('q2', { CODES: codes.join(' ') }); const e = need('q2', r) ?? refused('q2', r.parsed); if (e) return e;
      const f = { ...(r.parsed.facts.q2 ?? {}) };
      const names = r.parsed.blob.names; const listed = r.parsed.blob.listed !== undefined && !r.parsed.blob.error;
      codes.forEach((_, i) => { f[`c${i + 1}_blob`] = !listed ? 'unknown' : hasBlob(names, muid('1', base, 1000 + (i + 1) * 10)) ? 'present' : 'absent'; });
      return decideQ2(f, { codes });
    },
    async q3() {
      await listRejects();
      if (!picked.primary) return unknownResult('q3', picked.reason);
      const a = await invoke('q3a'); const e = need('q3', a) ?? refused('q3', a.parsed); if (e) return e;
      const t0 = a.parsed.blob;
      say(`Q3: waiting ${Math.round((deps.q3WaitMs ?? Q3_WAIT_MS) / 1000)} s for the +5 min listing`);
      await sleep(deps.q3WaitMs ?? Q3_WAIT_MS);
      const b = await invoke('q3b'); const e2 = need('q3', b); if (e2) return e2;
      const [seg5, segHard] = String(b.logs).split('PROBE phase=after_wait');
      const t5 = parseMeasureLogs(seg5).blob; const th = parseMeasureLogs(segHard ?? '').blob;
      const count = (blob, k) => (blob.listed === undefined || blob.error ? undefined : [0, 1, 2].filter((j) => hasBlob(blob.names, muid('1', base, k + j))).length);
      const blobs = {};
      Object.keys(Q3_LEVELS).forEach((lvl, n) => { const k = 2000 + (n + 1) * 10; blobs[lvl] = { t0: count(t0, k), t5: count(t5, k), hard: segHard === undefined ? undefined : count(th, k) }; });
      const storage = { versioning: storageFacts.versioning, deleteRetention: storageFacts.deleteRetention };
      return decideQ3({ ...(a.parsed.facts.q3 ?? {}), ...(b.parsed.facts.q3 ?? {}) }, { blobs, storage });
    },
    async q4() {
      const tok = await az(deps, ['account', 'get-access-token', '--resource', STORAGE_RESOURCE, '--query', 'accessToken', '-o', 'tsv']);
      const storageToken = tok.out.replace(/[\r\n]/g, '');
      if (tok.code !== 0 || !storageToken) return unknownResult('q4', `could not get a storage bearer for the CI identity (az exit ${tok.code})`);
      secrets.push(storageToken);
      const a = await invoke('q4a', {}, { blobMeta: false }); const e = need('q4', a) ?? refused('q4', a.parsed); if (e) return e;
      const sop = muid('1', base, 3000);
      if (!/^2\d\d$/.test(String(a.parsed.facts.q4?.stow))) return unknownResult('q4', `the STOW of the test instance returned ${a.parsed.facts.q4?.stow ?? 'no status'}`);
      const name = a.parsed.blob.names.find((n) => n.endsWith(`/${sop}`));
      if (!name || !BLOB_NAME_RE.test(name)) return unknownResult('q4', `the stored instance's blob was not found in the listing of the synthetic tenant's pixel container (${a.parsed.blob.names.length} name(s) listed${a.parsed.blob.error ? `; listing error ${a.parsed.blob.error}` : ''})`);
      const b = await invoke('q4b', { BLOB: name }, { storageToken }); const e2 = need('q4', b) ?? refused('q4', b.parsed); if (e2) return e2;
      return decideQ4(b.parsed.facts.q4 ?? {}, { account: { kind: storageFacts.kind ?? null, sku: storageFacts.sku ?? null, accessTier: storageFacts.accessTier ?? null } });
    },
    async q5() {
      const r = await invoke('q5', { ISS_A: 'LOOMFAC-A', ISS_B: 'LOOMFAC-B', PID_A: 'SYN-PA' }); const e = need('q5', r) ?? refused('q5', r.parsed); if (e) return e;
      return decideQ5(r.parsed.facts.q5 ?? {});
    },
    async q6() {
      const bad = needPg('q6'); if (bad) return bad;
      const f = {}; const times = { nt: {}, tr: {} }; const done = { nt: {}, tr: {} }; const fail = { nt: {}, tr: {} }; const unauth = { nt: {}, tr: {} };
      const merge = (r) => { if (r.ok) Object.assign(f, r.parsed.facts.q6 ?? {}); else say(`Q6 step failed: ${redact(r.note, 200)}`); return r; };
      const ports = merge(await invoke('q6ports'));
      const cellMs = Math.floor(budgetMs / 6);
      const runCell = async (mode, size) => {
        const offset = (mode === 'tr' ? 2000 : 0) + ({ 1: 0, 100: 10, 1000: 200 })[size];
        const end = now() + cellMs; let d = 0; let fl = 0; let ua = 0; const ts = [];
        while (d < size && now() < end) {
          const n = Math.min(size - d, Q6_CHUNK_MAX);
          const r = await invoke('q6load', { MODE: mode, SIZE: String(size), N: String(n), START: String(d), OFFSET: String(offset), DEADLINE: String(Q6_CHUNK_S) });
          if (!r.ok) { say(`Q6 ${mode}/${size}: chunk failed: ${redact(r.note, 200)}`); break; }
          const q = r.parsed.facts.q6 ?? {};
          const got = Number(q[`done_${mode}_${size}`] ?? 0);
          for (const v of valuesOf(r.parsed, 'q6', `times_${mode}_${size}`)) ts.push(...parseTimes(v));
          fl += Number(q[`fail_${mode}_${size}`] ?? 0); ua += Number(q[`unauth_${mode}_${size}`] ?? 0); d += got;
          if (got === 0) break;
        }
        times[mode][size] = ts; done[mode][size] = d; fail[mode][size] = fl; unauth[mode][size] = ua;
        say(`Q6 ${mode}/${size}: ${d} attempted, ${fl} failed, ${ts.length} timed`);
      };
      await listRejects();
      const rejTimes = { nt: [], tr: [] }; const rejOk = { nt: 0, tr: 0 }; const rejFail = { nt: 0, tr: 0 }; let rejReason = picked.primary ? '' : picked.reason;
      // rejects of studies the 100 cell stored, so no extra STOW enters the outbox counts
      const runRejects = async (mode) => {
        if (!picked.primary) return;
        const first = (mode === 'tr' ? 2000 : 0) + 10 + Q6_REJECT_FROM;
        if ((done[mode][100] ?? 0) < Q6_REJECT_FROM + Q6_REJECTS) { rejReason = `the ${mode}/100 cell stored ${done[mode][100] ?? 0} studies, too few to reject ${Q6_REJECTS}`; return; }
        const r = await invoke('q6rej', { MODE: mode, N: String(Q6_REJECTS), FIRST: String(first) });
        if (!r.ok) { rejReason = `the ${mode} reject step failed: ${redact(r.note, 200)}`; say(`Q6 ${rejReason}`); return; }
        const q = r.parsed.facts.q6 ?? {};
        for (const v of valuesOf(r.parsed, 'q6', `rejtimes_${mode}`)) rejTimes[mode].push(...parseTimes(v));
        rejOk[mode] = Number(q[`rej_ok_${mode}`] ?? 0); rejFail[mode] = Number(q[`rej_fail_${mode}`] ?? 0);
        if (q[`rej_err_${mode}`]) rejReason = `the ${mode} reject step could not reach the archive: ${q[`rej_err_${mode}`]}`;
        say(`Q6 rejects ${mode}: ${rejOk[mode]} ok, ${rejFail[mode]} failed${q[`rej_status_${mode}`] ? ` (last status ${q[`rej_status_${mode}`]})` : ''}`);
      };
      for (const s of Q6_SIZES) await runCell('nt', s);
      await runRejects('nt');
      merge(await invoke('q6setup'));
      merge(await invoke('q6role'));
      for (const s of Q6_SIZES) await runCell('tr', s);
      await runRejects('tr');
      merge(await invoke('q6conc'));
      const first10 = muid('1', base, 12010).slice(0, -1);
      const rep = merge(await invoke('q6report', {}, { sqlExtra: { 'q6_report.sql': q6ReportSql(`${first10}%`) }, blobMeta: true, blobPrefix: `${c.a}/${year}/${muid('2', base, 12010).slice(0, -1)}` }));
      const inst = []; if (rep.ok) for (const r of rep.parsed.rows) { const m = /^inst_\d+$/.test(r.key) && r.q === 'q6' ? /^([0-9.]+)\|(\d+)$/.exec(r.value) : null; if (m) inst.push({ sop: m[1], ms: Number(m[2]) }); }
      const blobCommit = rep.ok ? compareBlobAndRow(rep.parsed.blob.meta, inst) : { unknown: `report step failed: ${redact(rep.note, 160)}` };
      const stats = q6Stats(times, done, fail);
      for (const mode of ['nt', 'tr']) for (const s of Q6_SIZES) stats.cells[`${mode}_${s}`].unauthorized = unauth[mode][s] ?? 0;
      const conc = Number(f.conc_ok ?? 0);
      const stowsOkTrigger = Q6_SIZES.reduce((n, s) => n + (done.tr[s] ?? 0) - (fail.tr[s] ?? 0), 0) + (Number.isFinite(conc) ? conc : 0);
      const portsParsed = ports.ok ? ports.parsed.facts.q6 ?? {} : {};
      const rejects = picked.primary ? q6RejectStats(rejTimes, rejOk, rejFail) : undefined;
      return decideQ6(f, { stats, stowsOkTrigger, rejects, rejectsReason: rejReason, blobCommit, ports: { svc: portsParsed.svc_ports, np: portsParsed.np_ingress_ports, hl7: /(^|,)hl7:/.test(portsParsed.svc_ports ?? '') } });
    },
    async q7() {
      const f = {};
      const url = `${publicBase}/${c.demoTenant}/fhir/metadata`;
      const md = await cpCall(deps, 'GET', url, {});
      f.metadata_status = String(md.status); f.metadata_capability = md.json?.resourceType === 'CapabilityStatement' ? 'yes' : 'no';
      if (/^[0-9.]{1,12}$/.test(String(md.json?.fhirVersion ?? ''))) f.metadata_version = md.json.fhirVersion;
      const bad = needPg('q7');
      if (!bad && DB_NAME.test(demoDb)) { const r = await invoke('q7'); if (r.ok) Object.assign(f, r.parsed.facts.q7 ?? {}); else say(`Q7 read-only SQL step failed: ${redact(r.note, 200)}`); }
      return decideQ7(f);
    },
  };

  try {
    dir = mkdtempSync(join(deps.tmpRoot ?? process.env.RUNNER_TEMP ?? tmpdir(), 'lhds-msr-'));
    try { chmodSync(dir, 0o700); } catch { /* best effort */ }
    mkdirSync(resultsDir, { recursive: true });
    say(`measurement session on ${c.stamp}: questions ${selected.join(',')}; tenants ${c.a} / ${c.b}; Q6 time budget ${c.measureBudgetMin} min; results ${redact(resultsDir, 120)}`);
    publicBase = await resolvePublicBase(c, deps, say, minted, secrets);
    pg = await discoverPg(c, deps);
    say(pg.ok ? 'PostgreSQL target and client image resolved (values withheld)' : `PostgreSQL target NOT resolved: ${redact(pg.note, 300)}; Q1, Q6 and the SQL half of Q7 will report UNKNOWN`);
    if (selected.includes('q3') || selected.includes('q4')) {
      const acct = c.engineJobA ? await pixelAccountFromJob(c, deps, c.engineJobA) : { error: 'no engine job id' };
      storageFacts = acct.error ? { readable: false, note: acct.error } : await discoverStorage(c, deps, acct.account);
      say(`storage facts: ${storageFacts.readable ? `kind ${storageFacts.kind}, sku ${storageFacts.sku}, versioning ${storageFacts.versioning}` : redact(storageFacts.note ?? 'unreadable', 200)}`);
    }
    started = true;
    const prep = await invoke('prep');
    if (!prep.ok) throw new Error(`prep failed: ${prep.note}`);
    const pf = prep.parsed.facts.run ?? {};
    say(`prep: archive deployment ${pf.archive_deployment ?? '?'}, pg target ${pf.pg_target ?? '?'}, tools ${['curl', 'kubectl', 'awk'].map((t) => `${t}=${pf[`tool_${t}`] ?? '?'}`).join(' ')}`);
    if (pf.archive_deployment === 'absent') throw new Error(`the archive Deployment ${archiveName(c.a)} is absent: the synthetic tenant has no engine`);
    for (const q of selected) {
      let res;
      try { res = await runners[q](); } catch (e) { res = unknownResult(q, `the measurement step threw ${redact(e?.name ?? 'error', 40)}: ${redact(scrub(e?.message ?? '', secrets), 200)}`); }
      results.set(q, res);
      say(`${q} ${res.status}: ${redact(res.decision, 300)}`);
    }
  } catch (e) {
    if (e instanceof MintError) { abort = `mint failed class=${e.cls}: ${scrub(e.message, secrets)}`; code = e.exit; } else { abort = `${e?.name ?? 'error'}: ${scrub(e?.message ?? '', secrets)}`; code = 1; }
    say(`ABORTED: ${redact(abort, 400)}`);
  } finally {
    // Cleanup ALWAYS runs: scratch triggers/tables, Jobs and ConfigMaps in the synthetic tenant; then the minted clients. Tenant destroy (cleanup job) drops the databases regardless.
    if (started && dir) {
      try {
        const r = await invoke('cleanup');
        const rf = r.ok ? r.parsed.facts : {};
        const remaining = Number(rf.q1?.drop_remaining ?? 0) + Number(rf.q6?.drop_remaining ?? 0);
        const okClean = r.ok && rf.run?.cleanup === 'ok' && remaining === 0;
        say(`cleanup of measurement objects: ${r.ok ? `cleanup=${rf.run?.cleanup ?? 'not reported'}, scratch triggers/tables remaining=${rf.q1?.drop_remaining ?? '?'}+${rf.q6?.drop_remaining ?? '?'}` : `UNKNOWN (${redact(r.note, 200)}); scratch objects may remain in the synthetic tenant database until tenant.destroy`}`);
        if (!okClean && code === 0) code = 1;
      } catch (e) { say(`cleanup threw ${redact(e?.name ?? 'error', 40)}; scratch objects may remain until tenant.destroy`); if (code === 0) code = 1; }
    }
    wipe();
    if (!await refreshCpToken(c, deps, secrets)) say('COULD NOT re-acquire a control-plane token; disabling the minted clients may fail (the cleanup job also disables fc- clients of owned tenants)');
    for (const id of minted) {
      const ok = await disableClient({ ...deps, cpUrl: c.cpUrl, cpToken: c.cpToken }, id).catch(() => false);
      say(`cleanup client ${id} disabled=${ok}`);
      if (!ok && code === 0) code = 1;
    }
    // Results are written even when the run aborted: every selected question that did not run says so.
    const finished = selected.map((q) => results.get(q) ?? unknownResult(q, `the session aborted before this question ran: ${abort || 'not started'}`));
    try { writeResults(resultsDir, finished, { boundary: 'Commercial', stamp: c.stamp, mode: 'measure', startedAt, finishedAt: new Date(now()).toISOString(), tenants: [c.a, c.b], q6BudgetMin: c.measureBudgetMin, failed: code !== 0 }); } catch (e) { say(`could not write the result files: ${redact(e?.message, 200)}`); if (code === 0) code = 1; }
    say(headline(finished, code !== 0));
    if (code === 0) code = overallMeasureCode(finished);
  }
  say(`VERDICT ${code === 0 ? 'ALL ANSWERED' : code === 2 ? 'MEASURED, SOME QUESTIONS PARTIAL OR UNMEASURED (not a defect; see the per-question files)' : 'RUN FAILED (see lines above)'}`);
  return code;
}
