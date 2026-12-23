/**
 * Result parsing, decision logic and result files for the LHDS measurement session (lhds-dicom-probe.yml mode=measure; plan Q1-Q7, ADR-007 A2).
 * Pure functions, no I/O except writeResults. The in-cluster shell (lhds-measure.sh) prints `MEASURE <q> <key>=<value>` lines; this file reads them and
 * decides, per question, what was measured and what the plan's decision is.
 *
 * deploy-integrity R7: a question's status is claimed only for what was established.
 *   ANSWERED        every sub-fact the decision needs was measured, each with a positive control where one exists
 *   PARTIAL         some sub-facts were measured, others are UNKNOWN (each names its reason)
 *   UNKNOWN         nothing the decision needs was measured (the reason names the value that was missing or the step that failed)
 *   NEEDS_OPERATOR  the question cannot be answered without an operator action this run is forbidden to take (named in `reason`)
 * A sub-item the run is forbidden to measure (HL7/DIMSE ingest) is listed in `needsOperator` and does not change the status of the rest.
 * Every decision below names the value that would break it (assertion-design.md); the tests feed exactly those values.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseReceiptLogs } from './lhds-dicom-probe-run.mjs';
import { KOS_CUID, REJECT_CONCEPTS } from './lhds-measure-sql.mjs';

export const RESULT_SCHEMA = 'lhds-measure/v1';
export const QUESTION_IDS = Object.freeze(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
export const STATUSES = Object.freeze(['ANSWERED', 'PARTIAL', 'UNKNOWN', 'NEEDS_OPERATOR']);
/** Fewer samples than this is not a percentile: p95 of 1 sample is that sample. */
export const MIN_PERCENTILE_SAMPLES = 20;

export const QUESTIONS = Object.freeze({
  q1: { title: 'Archive tables and operations per STOW, soft delete, hard delete and expiry', unblocks: 'ADR-007 A2 option C trigger set; W3-4 producer (W03b:92)', decides: 'which tables and operations get triggers; whether soft delete is one UPDATE of instance.reject_code_fk' },
  q2: { title: 'dcm4chee reject codes: visibility and blob retention', unblocks: 'W3-5 delete route and purge semantics (W03b:29, :93)', decides: 'the mapping delete -> 404 -> retention -> purge and which code is "soft delete"' },
  q3: { title: 'Delete semantics by level, blob versioning, purge', unblocks: 'W3-5 acceptance; hold-aware purge adapter (#5906)', decides: 'whether reject removes blobs, whether anything purges on its own, what a hard delete leaves' },
  q4: { title: 'Reads of an archive-tier blob', unblocks: 'W3-5 "202 + ETA" (W03b:29, :93)', decides: 'whether the gateway must map archived-blob errors to 202 + Retry-After and how to detect archive state' },
  q5: { title: 'Partition mapping (Issuer of Patient ID)', unblocks: 'tags/partitions/lifecycle lane (W03b:28, :92)', decides: 'partition = facility via Issuer of Patient ID, or a Loom-side table' },
  q6: { title: 'ADR-007 A2 trigger overhead, privileges, ordering, outside writers', unblocks: 'ADR-007 decision (accept option C or fall back to A/B)', decides: 'accept C (triggers + count reconcile) or fall back; the version_id/hash mapping stays open' },
  q7: { title: 'FHIR engine behaviour needed by W2-7', unblocks: 'W2-7 interceptor-registration lane (W02b:29, :93)', decides: 'whether the interceptor lane can start and what the W2-7 G1 walk can assert' },
});

// ---- the line grammar ----------------------------------------------------------------------------------------------------------------

export const MEASURE_LINE = /^MEASURE (q[1-7]|run) ([a-z0-9_]{1,64})=([A-Za-z0-9 _.,:/=+@()|<>{}[\]"'-]{0,3200})$/;

/**
 * `rows` keeps every line in order (repeated keys are chunks); `facts[q][key]` is the LAST value. Anything that starts with MEASURE but fits no grammar is
 * counted in `unparsed` (never echoed); every other line is ignored. `blob` is the `PROBE blob` listing of the same text, read by the receipt's parser.
 */
export function parseMeasureLogs(text) {
  const rows = []; const facts = {}; let unparsed = 0;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('MEASURE ')) continue;
    const m = MEASURE_LINE.exec(line);
    if (!m) { unparsed += 1; continue; }
    rows.push({ q: m[1], key: m[2], value: m[3] });
    (facts[m[1]] ??= {})[m[2]] = m[3];
  }
  return { rows, facts, unparsed, blob: parseReceiptLogs(text).blob };
}

/** Values of one key in order of appearance (the times_* chunks). */
export const valuesOf = (parsed, q, key) => parsed.rows.filter((r) => r.q === q && r.key === key).map((r) => r.value);

// ---- small helpers ---------------------------------------------------------------------------------------------------------------------

const num = (v) => (v !== undefined && v !== '' && /^-?\d+$/.test(String(v)) ? Number(v) : undefined);
const is2xx = (v) => /^2\d\d$/.test(String(v ?? ''));
const sqlerr = (f, key) => (f?.[`pgq_err_${key}`] ? `pgq error ${f[`pgq_err_${key}`]}` : '');

/** Nearest-rank percentile of a numeric array; null below MIN_PERCENTILE_SAMPLES (a percentile of a handful is not a percentile). */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length < MIN_PERCENTILE_SAMPLES) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}
export const mean = (v) => (v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null);

function result(id, status, o) {
  return {
    schema: RESULT_SCHEMA, question: id, title: QUESTIONS[id].title, status, unblocks: QUESTIONS[id].unblocks, decides: QUESTIONS[id].decides,
    measured: o.measured ?? '', decision: o.decision ?? '', ...(o.reason ? { reason: o.reason } : {}),
    ...(o.needsOperator?.length ? { needsOperator: o.needsOperator } : {}), ...(o.limits?.length ? { limits: o.limits } : {}), facts: o.facts ?? {},
  };
}
/** An unanswerable question: UNKNOWN with the reason, never a guess. */
export const unknownResult = (id, reason, facts = {}) => result(id, 'UNKNOWN', { measured: 'nothing', decision: 'no decision: the question was not answered', reason, facts });
export const needsOperatorResult = (id, reason, facts = {}) => result(id, 'NEEDS_OPERATOR', { measured: 'nothing', decision: 'no decision', reason: `NEEDS_OPERATOR: ${reason}`, facts });

// ---- reject codes -----------------------------------------------------------------------------------------------------------------------

/** 113039^DCM is the only code run 51187952657 found hidden from both QIDO and WADO; 113038^DCM (listed first) is kept as the comparison. */
export const PRIMARY_REJECT = '113039%5EDCM';
export const COMPARE_REJECT = '113038%5EDCM';

/** `list` = { status, codes } from GET reject. primary is null (with the reason) unless the archive itself lists 113039: no other code stands in. */
export function pickRejectCodes({ status, codes = [] } = {}) {
  if (status !== '200' || !codes.length) return { primary: null, compare: null, reason: `UNMEASURED: the archive's reject code list was not read (status ${status ?? 'not run'}, ${codes.length} code(s) parsed), so whether it holds 113039^DCM is not known` };
  const compare = codes.includes(COMPARE_REJECT) ? COMPARE_REJECT : null;
  if (!codes.includes(PRIMARY_REJECT)) return { primary: null, compare, reason: `UNMEASURED: 113039^DCM is not in the archive's reject list (listed: ${codes.map((c) => c.replaceAll('%5E', '^')).join(', ')})` };
  return { primary: PRIMARY_REJECT, compare, reason: '' };
}

// ---- Q1 ---------------------------------------------------------------------------------------------------------------------------------

export const Q1_STEPS = Object.freeze([
  { id: 'stow1', label: '1-instance STOW', acts: ['act_stow1'], sent: 1, required: true },
  { id: 'stow3', label: 'multi-series STOW (3 series, 3 requests)', acts: ['act_stow3_0', 'act_stow3_1', 'act_stow3_2'], sent: 3, required: true },
  { id: 'softdel', label: 'soft delete (reject)', acts: ['act_softdel'], required: true },
  { id: 'harddel', label: 'hard delete', acts: ['act_harddel'], required: true },
  { id: 'exprej', label: 'reject of a 3-instance study (expiry set-up)', acts: ['act_exprej'], required: false },
  { id: 'expiry', label: 'expiry job (DELETE rejected instances)', acts: ['act_expiry'], required: true },
  { id: 'cmprej', label: 'reject with 113038^DCM (comparison)', acts: ['act_cmprej'], required: false },
]);
const CNT = /^cnt_(stow1|stow3|softdel|harddel|exprej|expiry|cmprej|idle)_([a-z0-9_]+)_(insert|update|delete)$/;
const CHG = /^chg_(stow1|stow3|softdel|harddel|exprej|expiry|cmprej|idle)_([a-z0-9_]+)$/;
const ROW = /^row_(stow1|stow3|softdel|harddel|exprej|expiry|cmprej)_(instance|series)_(insert|delete)$/;

/**
 * How the rows a reject adds can be told apart, from the trigger-row values the counting trigger recorded at INSERT and DELETE time.
 * instance.atInsert is true only when (a) every instance row a reject step inserted is KOS with a reject concept and (b) the STOW steps inserted instance
 * rows and none of them is (the control that can fail). atDelete is true when a deleted KOS row carried a reject concept, false when a deleted KOS row
 * carried none. undefined = nothing was seen to judge it by.
 */
export function decideNoteRows(f) {
  const rows = [];
  for (const [k, v] of Object.entries(f)) {
    const m = ROW.exec(k);
    if (!m) continue;
    for (const part of String(v).split('|')) {
      const kv = Object.fromEntries(part.split(',').map((x) => x.split('=')));
      if (kv.cuid) rows.push({ step: m[1], table: m[2], op: m[3], cuid: kv.cuid, code: kv.code, modality: kv.modality, n: num(kv.n) ?? 0 });
    }
  }
  const concept = (c) => /^(\d+):DCM$/.exec(c ?? '')?.[1];
  const isNote = (r) => r.cuid === KOS_CUID && REJECT_CONCEPTS.includes(concept(r.code));
  const pick = (table, op, steps) => rows.filter((r) => r.table === table && r.op === op && steps.includes(r.step));
  const added = pick('instance', 'insert', ['softdel', 'exprej', 'cmprej']);
  const stored = pick('instance', 'insert', ['stow1', 'stow3']);
  const deletedKos = pick('instance', 'delete', ['harddel', 'expiry']).filter((r) => r.cuid === KOS_CUID);
  const atInsert = !added.length || !stored.length ? undefined : added.every(isNote) && !stored.some((r) => r.cuid === KOS_CUID);
  const atDelete = !deletedKos.length ? undefined : deletedKos.every(isNote);
  const seriesAdded = pick('series', 'insert', ['softdel', 'exprej', 'cmprej']);
  const seriesKos = !seriesAdded.length ? undefined : seriesAdded.every((r) => r.cuid === KOS_CUID);
  return { instance: { atInsert, atDelete }, series: { kosAtInsert: seriesKos, modality: [...new Set(seriesAdded.map((r) => r.modality).filter(Boolean))] }, rows };
}

export function decideQ1(f) {
  const created = num(f.triggers_created);
  if (!(created > 0)) return unknownResult('q1', `the counting triggers were not created (triggers_created=${f.triggers_created ?? 'not reported'}${sqlerr(f, 'setup') ? `; ${sqlerr(f, 'setup')}` : ''}${f.setup ? `; ${f.setup}` : ''}): nothing could be counted`, f);
  if (num(f.log_total) === undefined) return unknownResult('q1', `the counting report was not read (no log_total line${sqlerr(f, 'report') ? `; ${sqlerr(f, 'report')}` : ''}): the rows written per step are not known`, f);
  const rows = {}; const chg = {};
  for (const [k, v] of Object.entries(f)) {
    let m = CNT.exec(k);
    if (m) (rows[m[1]] ??= []).push({ table: m[2], op: m[3].toUpperCase(), rows: num(v) ?? 0 });
    else if ((m = CHG.exec(k))) (chg[m[1]] ??= {})[m[2]] = String(v).split('|').flatMap((x) => x.split(',')).filter(Boolean);
  }
  const steps = {};
  for (const s of Q1_STEPS) {
    const codes = s.acts.map((a) => f[a]);
    const ops = (rows[s.id] ?? []).sort((a, b) => (a.table + a.op).localeCompare(b.table + b.op));
    const total = ops.reduce((n, o) => n + o.rows, 0);
    const out = { label: s.label, requestStatus: codes.join(','), ops, changedColumns: chg[s.id] ?? {}, status: 'measured', note: '' };
    if (codes.some((c) => !is2xx(c))) { out.status = 'unknown'; out.note = `request status ${codes.map((c) => c ?? 'not run').join(',')} is not 2xx: this step did not happen, so no rows were attributable to it`; }
    else if (total === 0) { out.status = 'unknown'; out.note = 'every request returned 2xx but the counting trigger saw 0 rows: the instrument is blind or the request changed nothing, so which tables fire is not established'; }
    else if (s.sent !== undefined) {
      const ins = ops.find((o) => o.table === 'instance' && o.op === 'INSERT')?.rows ?? 0;
      if (ins === 0) { out.status = 'unknown'; out.note = 'a STOW returned 2xx but 0 instance INSERTs were counted: the instrument is blind or nothing was stored'; }
      else if (ins !== s.sent) out.note = `ANOMALY: ${s.sent} instance(s) were sent but ${ins} instance INSERT row(s) were counted`;
    }
    steps[s.id] = out;
  }
  const required = Q1_STEPS.filter((s) => s.required);
  const nMeasured = required.filter((s) => steps[s.id].status === 'measured').length;
  const insDel = new Map();
  for (const s of ['stow1', 'stow3', 'harddel', 'expiry']) if (steps[s].status === 'measured') for (const o of steps[s].ops) if (o.op !== 'UPDATE') { const e = insDel.get(o.table) ?? new Set(); e.add(o.op); insDel.set(o.table, e); }
  const triggerSet = [...insDel].map(([table, o]) => ({ table, ops: [...o].sort() })).sort((a, b) => a.table.localeCompare(b.table));
  let softDelete = { established: false, reason: `soft delete step ${steps.softdel.status}: ${steps.softdel.note || 'not measured'}` };
  if (steps.softdel.status === 'measured') {
    const inserted = steps.softdel.ops.find((o) => o.table === 'rejected_instance' && o.op === 'INSERT')?.rows ?? 0;
    softDelete = { established: true, rejectedInstanceInserts: inserted, instanceUpdateColumns: steps.softdel.changedColumns.instance ?? [], writes: steps.softdel.ops.map((o) => `${o.table}:${o.op}x${o.rows}`) };
  }
  const note = decideNoteRows(f);
  const noteKnown = note.instance.atInsert !== undefined && note.instance.atDelete !== undefined;
  const status = nMeasured === required.length && noteKnown ? 'ANSWERED' : nMeasured > 0 ? 'PARTIAL' : 'UNKNOWN';
  const unknowns = required.filter((s) => steps[s.id].status !== 'measured').map((s) => `${s.label}: ${steps[s.id].note}`);
  if (nMeasured > 0 && !noteKnown) unknowns.push(`recognising the rows a reject adds: at INSERT ${note.instance.atInsert ?? 'not seen'}, at DELETE ${note.instance.atDelete ?? 'no KOS row seen in a DELETE'}`);
  const yn = (v) => (v === undefined ? 'NOT ESTABLISHED' : v ? 'yes' : 'NO');
  const soft = !softDelete.established ? 'NOT ESTABLISHED' : softDelete.rejectedInstanceInserts > 0
    ? `inserts ${softDelete.rejectedInstanceInserts} rejected_instance row(s), which the accepted AFTER INSERT trigger on rejected_instance detects`
    : 'inserts NO rejected_instance row: the accepted trigger set would MISS it';
  const cmp = steps.cmprej.status === 'measured' ? steps.cmprej.ops.map((o) => `${o.table}:${o.op}x${o.rows}`).join(', ') : `not measured (${steps.cmprej.note})`;
  const decision = `option C trigger set observed (INSERT/DELETE): ${triggerSet.length ? triggerSet.map((t) => `${t.table}[${t.ops.join('/')}]`).join(', ') : 'none established'}; `
    + `soft delete (reject 113039^DCM) ${soft}; 113038^DCM comparison writes: ${cmp}; `
    + `rows a reject adds are recognisable by instance.sop_cuid = KOS and srcode_fk pointing at a reject concept in code (one primary-key lookup, only for KOS rows): at INSERT ${yn(note.instance.atInsert)}, at DELETE ${yn(note.instance.atDelete)}; `
    + `series rows carry no concept code (sop_cuid KOS at INSERT: ${yn(note.series.kosAtInsert)}), so a user-stored KOS series looks the same`;
  return result('q1', status, {
    measured: `rows per archive table and operation for ${nMeasured} of ${required.length} required steps (row-level counting trigger on ${f.triggers_created} of ${f.tables_total ?? '?'} archive tables), with the SOP class and concept code of each inserted and deleted instance row`,
    decision, reason: unknowns.join(' | ') || undefined, facts: { rejectCode: PRIMARY_REJECT, triggerSet, softDelete, noteRows: note, steps, idleRows: rows.idle ?? [] },
    limits: ['multi-series STOW is three requests into one study, not one multipart request', 'the expiry endpoint path is from the dcm4chee-arc-light documentation; its HTTP status is recorded'],
  });
}

// ---- Q2 ---------------------------------------------------------------------------------------------------------------------------------

export function decideQ2(f, { codes = [] } = {}) {
  if (!codes.length) return unknownResult('q2', `no reject code was available to test (GET reject list status ${f.list_status ?? 'not run'}${f.list_body ? '; the body held no codeValue/codingSchemeDesignator pair' : ''})`, f);
  const per = codes.map((cd, idx) => {
    const p = `c${idx + 1}_`;
    const o = { code: cd, stow: f[`${p}stow`], qidoBefore: num(f[`${p}qido_before`]), reject: f[`${p}reject`], qidoAfter: num(f[`${p}qido_after`]), wadoAfter: f[`${p}wado_after`], blob: f[`${p}blob`] ?? 'unknown' };
    o.measured = is2xx(o.stow) && o.qidoBefore === 1 && is2xx(o.reject) && o.qidoAfter !== undefined && o.wadoAfter !== undefined;
    o.why = o.measured ? '' : `positive control failed: STOW ${o.stow ?? 'not run'}, QIDO before reject ${o.qidoBefore ?? 'n/a'} rows (need 1), reject ${o.reject ?? 'not run'}`;
    o.hiddenFromQido = o.measured ? o.qidoAfter === 0 : undefined; o.hiddenFromWado = o.measured ? o.wadoAfter === '404' : undefined;
    return o;
  });
  const ok = per.filter((o) => o.measured);
  const withBlob = ok.filter((o) => o.blob === 'present' || o.blob === 'absent');
  const soft = withBlob.filter((o) => o.hiddenFromQido && o.hiddenFromWado && o.blob === 'present').map((o) => o.code);
  const purging = withBlob.filter((o) => o.blob === 'absent').map((o) => o.code);
  const status = ok.length === 0 ? 'UNKNOWN' : ok.length === per.length && withBlob.length === ok.length ? 'ANSWERED' : 'PARTIAL';
  const decision = ok.length === 0 ? 'no decision: no code passed its positive control'
    : `soft-delete candidates (accepted by reject, invisible to QIDO and WADO 404, blob kept): ${soft.length ? soft.join(', ') : 'none among the measured codes'}; codes whose reject removed the blob: ${purging.length ? purging.join(', ') : 'none'}; `
      + `mapping: delete -> 404 holds for ${ok.filter((o) => o.hiddenFromQido && o.hiddenFromWado).length} of ${ok.length} measured codes`;
  return result('q2', status, { measured: `${ok.length} of ${per.length} reject codes through STOW, QIDO, reject, QIDO, WADO and the pixel-container listing`, decision, reason: per.filter((o) => !o.measured).map((o) => `${o.code}: ${o.why}`).join(' | ') || undefined, facts: { codes: per } });
}

// ---- Q3 ---------------------------------------------------------------------------------------------------------------------------------

export const Q3_LEVELS = Object.freeze({ instance: 2, series: 1, study: 0 });

/** The archive's refusal text with in-cluster host names removed; scrubText removes tokens, ids and resource paths on the way out. */
const cleanReason = (s) => String(s ?? '').replace(/[a-z0-9.-]+\.svc(\.cluster\.local)?/gi, '<svc-host>').trim().slice(0, 300);

/**
 * What one level's reject left visible. `after - expected` rows are extra; they are the rejection note only when the same number of KOS rows appeared.
 * The KOS count means nothing unless every listed row carried a SOP class (`cuid`), which is the control.
 */
function q3Level(f, p, expectAfter) {
  const o = { stowOk: f[`${p}stow_ok`] === '1', before: num(f[`${p}inst_before`]), kosBefore: num(f[`${p}kos_before`]), reject: f[`${p}reject`], after: num(f[`${p}inst_after`]), kosAfter: num(f[`${p}kos_after`]), expectedAfter: expectAfter };
  o.sopClassReturned = o.after !== undefined && num(f[`${p}cuid_after`]) === o.after;
  o.measured = o.stowOk && o.before === 3 && o.kosBefore === 0 && is2xx(o.reject) && o.after !== undefined;
  o.why = o.measured ? '' : `STOW ok=${f[`${p}stow_ok`] ?? 'not run'}, instances before reject ${o.before ?? 'n/a'} (need 3), KOS before ${o.kosBefore ?? 'n/a'} (need 0), reject ${o.reject ?? 'not run'}`;
  if (!o.measured) return o;
  const extra = o.after - expectAfter;
  o.extraRows = !o.sopClassReturned || o.kosAfter === undefined ? 'unknown: QIDO did not return a SOP class for every row'
    : extra === 0 && o.kosAfter === 0 ? 'none'
      : extra > 0 && o.kosAfter === extra ? 'rejection note (KOS)'
        : `not explained by KOS rows (${o.after} listed, ${expectAfter} expected, ${o.kosAfter} KOS)`;
  o.visibleAsExpected = o.sopClassReturned ? o.after - (o.kosAfter ?? 0) === expectAfter : o.after === expectAfter;
  return o;
}

export function decideQ3(f, { blobs = {}, storage = {} } = {}) {
  const lv = {}; const cmp = {};
  for (const [name, expectAfter] of Object.entries(Q3_LEVELS)) {
    const p = `lvl_${name}_`;
    const o = q3Level(f, p, expectAfter);
    Object.assign(o, { hard: f[`${p}hard`], hardReason: f[`${p}hard_body`] === undefined ? undefined : cleanReason(f[`${p}hard_body`]), afterHard: num(f[`${p}inst_hard`]), blobT0: blobs[name]?.t0, blobT5: blobs[name]?.t5, blobHard: blobs[name]?.hard });
    lv[name] = o;
    cmp[name] = q3Level(f, `cmp_${name}_`, expectAfter);
  }
  const ok = Object.values(lv).filter((o) => o.measured);
  if (!ok.length) return unknownResult('q3', Object.entries(lv).map(([n, o]) => `${n}: ${o.why}`).join(' | '), f);
  const blobKnown = ok.filter((o) => o.blobT0 !== undefined && o.blobT5 !== undefined);
  const keeps = blobKnown.length ? blobKnown.every((o) => o.blobT0 === 3 && o.blobT5 === 3) : undefined;
  const autoPurge = blobKnown.length ? blobKnown.some((o) => o.blobT5 < o.blobT0) : undefined;
  const hardKnown = ok.filter((o) => is2xx(o.hard) && o.blobHard !== undefined);
  const hardRemoves = hardKnown.length ? hardKnown.every((o) => o.blobHard === 0) : undefined;
  // A delete is answered when it was accepted and the blobs were listed, or when it was refused and the archive's reason was captured.
  const hardAnswered = ok.filter((o) => (is2xx(o.hard) && o.blobHard !== undefined) || (/^4\d\d$/.test(o.hard ?? '') && o.hardReason));
  const extraKnown = ok.every((o) => !String(o.extraRows).startsWith('unknown'));
  const complete = ok.length === 3 && blobKnown.length === 3 && hardAnswered.length === 3 && extraKnown;
  const t = (v, y, n) => (v === undefined ? 'NOT ESTABLISHED' : v ? y : n);
  const refused = Object.entries(lv).filter(([, o]) => o.hard && !is2xx(o.hard)).map(([n, o]) => `after the ${n}-level reject: ${o.hard} (${o.hardReason || 'no reason captured'})`);
  const cmpText = Object.entries(cmp).map(([n, o]) => `${n} ${o.measured ? `${o.after} listed, ${o.kosAfter ?? '?'} KOS` : 'not measured'}`).join(', ');
  const decision = `visibility after reject 113039^DCM, not counting KOS rows, matches the expected instance count at ${ok.filter((o) => o.visibleAsExpected).length} of ${ok.length} measured levels (instance 2, series 1, study 0 of 3); `
    + `extra rows: ${ok.length ? Object.entries(lv).filter(([, o]) => o.measured).map(([n, o]) => `${n} ${o.extraRows}`).join(', ') : 'n/a'}; 113038^DCM comparison: ${cmpText}; `
    + `reject ${t(keeps, 'KEEPS every blob through +5 min', 'does NOT keep every blob through +5 min')}; anything purging on its own within 5 min: ${t(autoPurge, 'YES', 'no')}; `
    + `study delete ${t(hardRemoves, 'removes the blobs', 'leaves blobs behind (the purge adapter must delete them)')} where accepted (${hardKnown.length} of ${ok.length})${refused.length ? `; study delete refused ${refused.join(', ')}` : ''}; blob versioning: ${storage.versioning ?? 'not read'}`;
  return result('q3', complete ? 'ANSWERED' : 'PARTIAL', {
    measured: '3 levels: STOW, reject (113039^DCM, with 113038^DCM beside it), QIDO instance and KOS counts, pixel-container listing at +0 and +5 min and after a study delete', decision,
    reason: Object.entries(lv).filter(([, o]) => !o.measured).map(([n, o]) => `${n}: ${o.why}`).join(' | ') || (complete ? undefined : 'some blob listings, study deletes or extra rows were not established'), facts: { levels: lv, comparison: cmp, storage, rejectCode: PRIMARY_REJECT },
    limits: ['the +5 min wait is a lower bound on any scheduled purge, not proof none exists', 'the delete in this question is DELETE studies/{uid} at all three levels; the level names which reject preceded it'],
  });
}

// ---- Q4 ---------------------------------------------------------------------------------------------------------------------------------

export function decideQ4(f, { account = {} } = {}) {
  const tierSet = f.tier_set_status; const after = String(f.tier_after ?? '').toLowerCase();
  if (!is2xx(tierSet)) return unknownResult('q4', `Set Tier Archive returned ${tierSet ?? 'no status'} (the CI identity needs Storage Blob Data Contributor on the synthetic account; the grant is made at create and may not have propagated). No archived-blob read was tested`, { ...f, account });
  if (after !== 'archive') return unknownResult('q4', `the tier read back after Set Tier is '${f.tier_after ?? 'empty'}', not Archive: the blob was not archived, so a read of it says nothing about archived reads`, { ...f, account });
  if (!is2xx(f.wado_baseline)) return unknownResult('q4', `the Hot-tier WADO of the same instance BEFORE Set Tier returned ${f.wado_baseline ?? 'no status'}, not 2xx: without a working baseline a later failure cannot be attributed to the Archive tier`, { ...f, account });
  const ws = f.wado_status; const bodyHit = /archiv/i.test(`${f.wado_body ?? ''} ${f.wado_headers ?? ''}`);
  let cls; let decision; let status = 'ANSWERED';
  if (is2xx(ws)) { cls = 'served'; decision = `the archive-tier blob WAS served (WADO ${ws}) with the tier read back as Archive: no archived-read error exists on this path, so no 202 + Retry-After mapping is needed unless a different archive build behaves otherwise; re-check before relying on it`; }
  else if (ws === '409' || /^5\d\d$/.test(String(ws))) { cls = 'blocked'; if (!bodyHit) status = 'PARTIAL'; decision = `reading an archive-tier blob fails with WADO ${ws}${bodyHit ? ' and the response names the archive state' : ' (the response does not name the archive state)'}: the gateway must map it to 202 + Retry-After, and ${bodyHit ? 'the error shape can be detected' : 'the error shape alone cannot be relied on, so detect archive state from the blob tier (HEAD x-ms-access-tier or ARM)'}`; }
  else { cls = 'ambiguous'; status = 'PARTIAL'; decision = `WADO answered ${ws ?? 'nothing'}, which is neither a served read nor a 409/5xx archived-read failure: not classified`; }
  const rh = is2xx(f.rehydrate_status) && /rehydrate/i.test(String(f.archive_status_after_rehydrate ?? ''));
  return result('q4', status, {
    measured: `Set Tier Archive on one synthetic blob (read back: ${f.tier_after}), WADO through the gateway, rehydrate to Hot at Standard priority (${rh ? 'pending rehydrate read back' : `rehydrate ${f.rehydrate_status ?? 'not run'}, archive-status '${f.archive_status_after_rehydrate ?? ''}'`})`,
    decision, facts: { wadoClass: cls, wadoStatus: ws, bodyMentionsArchive: bodyHit, rehydrateStarted: rh, account, evidence: { headers: f.wado_headers, body: f.wado_body } },
    limits: ['Commercial only: Archive-tier availability in Azure Government / GCC-High is UNVERIFIED (AZURE-GOV-AVAILABILITY.md:29) and stays open', 'one blob, a few KB'],
  });
}

// ---- Q5 ---------------------------------------------------------------------------------------------------------------------------------

export function decideQ5(f) {
  const get = (k) => ({ n: num(f[k]), a: num(f[`${k}_has_a`]), b: num(f[`${k}_has_b`]) });
  const all = get('qido_all'); const a = get('qido_issuer_a'); const b = get('qido_issuer_b'); const none = get('qido_issuer_none'); const cross = get('qido_cross');
  if (!is2xx(f.stow_a) || !is2xx(f.stow_b)) return unknownResult('q5', `STOW of the two studies returned ${f.stow_a ?? 'not run'} and ${f.stow_b ?? 'not run'}: nothing to filter`, f);
  if (all.a !== 1 || all.b !== 1) return unknownResult('q5', `the unfiltered QIDO did not return both stored study UIDs (study A ${all.a ?? 'n/a'}, study B ${all.b ?? 'n/a'}, ${all.n ?? 'no'} row(s)): the positive control failed, so the filtered counts mean nothing`, f);
  const is = (q, n, hasA, hasB) => q.n === n && q.a === hasA && q.b === hasB;
  const works = is(a, 1, 1, 0) && is(b, 1, 0, 1) && is(none, 0, 0, 0) && is(cross, 0, 0, 0);
  const show = (q) => `${q.n ?? 'n/a'} rows (A ${q.a ?? '?'}, B ${q.b ?? '?'})`;
  return result('q5', 'PARTIAL', {
    measured: `two studies with different Issuer of Patient ID in one tenant holding ${all.n} studies; QIDO unfiltered, by each issuer, by an unknown issuer, and PatientID of A with the issuer of B, each checked for the two stored study UIDs`,
    decision: works
      ? 'QIDO filters by Issuer of Patient ID exactly (issuer A returns study A only, issuer B study B only, unknown issuer and the cross query nothing): partition = facility via Issuer of Patient ID is feasible as a QUERY filter. It is a predicate, not an access boundary: isolation per facility must still be enforced by Loom (PDP/gateway), and dcm4chee supplies its own issuer when none is sent'
      : `the Issuer of Patient ID filter did NOT behave as an exact partition key (issuer A ${show(a)}, issuer B ${show(b)}, unknown issuer ${show(none)}, cross ${show(cross)}; expected only A, only B, nothing, nothing): a Loom-side mapping table is needed`,
    reason: 'PARTIAL by design: the custom Extended query attribute (private tag) filter was NOT tried: it needs an archive configuration write (LDAP descriptor) outside what this run may change, so whether a Loom tag can be filtered natively is UNKNOWN',
    facts: f,
  });
}

// ---- Q6 ---------------------------------------------------------------------------------------------------------------------------------

export const Q6_SIZES = Object.freeze([1, 100, 1000]);
/** `times` = { nt: {1:[ms..],100:[..],1000:[..]}, tr: {...} }; `done`/`fail` the same shape (counts). */
export function q6Stats(times, done = {}, fail = {}) {
  const cells = {};
  for (const mode of ['nt', 'tr']) for (const size of Q6_SIZES) {
    const v = times?.[mode]?.[size] ?? [];
    const attempted = done?.[mode]?.[size] ?? 0;
    cells[`${mode}_${size}`] = { size, n: v.length, attempted, complete: attempted >= size, failed: fail?.[mode]?.[size] ?? 0, p50: percentile(v, 0.5), p95: percentile(v, 0.95), mean: mean(v) };
  }
  const ratio = {};
  for (const size of Q6_SIZES) { const n = cells[`nt_${size}`]; const t = cells[`tr_${size}`]; if (n.complete && t.complete && n.p95 !== null && t.p95 !== null && n.p95 > 0) ratio[size] = Math.round((t.p95 / n.p95) * 100) / 100; }
  return { cells, ratioP95: ratio };
}

/** Rejects per mode in Q6, each of a different one-instance study. At least MIN_PERCENTILE_SAMPLES must succeed for a p95. */
export const Q6_REJECTS = 30;

export function q6RejectStats(times = {}, ok = {}, fail = {}) {
  const cells = {};
  for (const mode of ['nt', 'tr']) {
    const v = times[mode] ?? [];
    cells[mode] = { n: v.length, ok: ok[mode] ?? 0, failed: fail[mode] ?? 0, attempted: (ok[mode] ?? 0) + (fail[mode] ?? 0), p50: percentile(v, 0.5), p95: percentile(v, 0.95), mean: mean(v) };
  }
  const { nt, tr } = cells;
  return { cells, ratioP95: nt.p95 !== null && tr.p95 !== null && nt.p95 > 0 ? Math.round((tr.p95 / nt.p95) * 100) / 100 : undefined };
}

export function decideQ6(f, { stats, stowsOkTrigger, rejects, rejectsReason = '', blobCommit, ports = {} } = {}) {
  const sub = {};
  const created = num(f.triggers_created);
  sub.adminCreateTrigger = created === 4 ? { ok: true } : created > 0 ? { ok: false, note: `only ${created} of 4 triggers exist` } : { ok: false, note: `0 triggers created${sqlerr(f, 'setup') ? ` (${sqlerr(f, 'setup')})` : ''}` };
  sub.roleInsertSuffices = f.role_insert === 'ok' ? { ok: true } : { ok: false, note: `the tenant role's INSERT on the outbox did not succeed${sqlerr(f, 'role') ? ` (${sqlerr(f, 'role')})` : ' (no confirmation line)'}` };
  const tc = num(f.tenant_trigger_created);
  sub.roleCannotCreateTrigger = tc === undefined ? { ok: undefined, note: `not established${sqlerr(f, 'roleddl') ? ` (${sqlerr(f, 'roleddl')})` : ''}` } : { ok: tc === 0, note: tc === 0 ? 'the tenant role was refused CREATE TRIGGER (as designed)' : 'THE TENANT ROLE COULD CREATE A TRIGGER: it holds more than DML on the archive schema' };
  const trFailed = Q6_SIZES.reduce((n, s) => n + (stats?.cells?.[`tr_${s}`]?.failed ?? 0), 0);
  const ntFailed = Q6_SIZES.reduce((n, s) => n + (stats?.cells?.[`nt_${s}`]?.failed ?? 0), 0);
  sub.triggersDoNotAbortStow = trFailed === 0 || ntFailed > 0 ? ((stowsOkTrigger ?? 0) > 0 ? { ok: true, note: `${trFailed} failed trigger-on STOWs; the only baseline is the trigger-off cells run earlier (${ntFailed} failed), not a paired run${ntFailed > 0 ? ', and that is not zero, so a trigger-on failure is not attributable to the triggers' : ''}` } : { ok: undefined, note: 'no trigger-on STOW succeeded' }) : { ok: false, note: `${trFailed} trigger-on STOW(s) failed while 0 trigger-off ones did: a trigger fault aborts the store` };
  // Rejects with the triggers on. Each adds one instance row (the note) and one rejected_instance row.
  const rj = rejects?.cells; const rejected = rj?.tr.ok ?? 0;
  sub.triggersDoNotAbortReject = !rj || rj.tr.attempted === 0 ? { ok: undefined, note: rejectsReason || 'no trigger-on reject was run' }
    : rj.tr.failed > 0 && rj.nt.failed === 0 && rj.nt.ok > 0 ? { ok: false, note: `${rj.tr.failed} trigger-on reject(s) failed while 0 trigger-off ones did` }
      : rejected > 0 ? { ok: true, note: `${rj.tr.failed} failed trigger-on rejects (${rj.nt.failed} trigger-off)` } : { ok: undefined, note: 'no trigger-on reject succeeded' };
  const ins = num(f.outbox_instance_inserts); const notes = num(f.outbox_instance_note_inserts); const soft = num(f.outbox_rejected_instance_inserts);
  const stored = ins === undefined || notes === undefined ? undefined : ins - notes;
  sub.eventsMatchStows = stored === undefined || stowsOkTrigger === undefined ? { ok: undefined, note: 'the outbox counts or the STOW count were not read' }
    : stored === stowsOkTrigger ? { ok: true, note: `${stored} instance INSERT rows that are not rejection notes = ${stowsOkTrigger} successful gateway STOWs: no row outside the gateway path in the window` }
      : ins === stowsOkTrigger + rejected && notes !== rejected ? { ok: undefined, note: `the note filter marked ${notes} of ${rejected} reject rows, so stored images cannot be separated from notes (${ins} rows in total = STOWs + rejects)` }
        : { ok: false, note: `${stored} instance INSERT rows that are not rejection notes against ${stowsOkTrigger} successful gateway STOWs: ${stored > stowsOkTrigger ? 'extra writers or duplicates' : 'events lost (a STOW committed without its row)'}` };
  sub.softDeleteDetected = soft === undefined || rejected === 0 ? { ok: undefined, note: 'no successful trigger-on reject, or the rejected_instance count was not read' }
    : soft === rejected ? { ok: true, note: `${soft} rejected_instance INSERT rows = ${rejected} successful rejects` } : { ok: false, note: `${soft} rejected_instance INSERT rows against ${rejected} successful rejects` };
  sub.rejectionNoteFilter = notes === undefined || rejected === 0 ? { ok: undefined, note: 'no successful trigger-on reject, or the note count was not read' }
    : notes === rejected ? { ok: true, note: `sop_cuid = KOS plus the concept code marked ${notes} rows for ${rejected} rejects` } : { ok: false, note: `sop_cuid = KOS plus the concept code marked ${notes} rows for ${rejected} rejects` };
  const lookup = { n: num(f.note_lookup_n), avgUs: num(f.note_lookup_avg_us), maxUs: num(f.note_lookup_max_us) };
  const ratios = stats?.ratioP95 ?? {};
  const ordering = f.track_commit_ts === 'on'
    ? { commitOrderInversions: num(f.commit_ts_inversions), note: 'seq vs commit order read from pg_xact_commit_timestamp over the last 20 concurrent STOW rows' }
    : { commitOrderInversions: null, note: `commit order is UNKNOWN: track_commit_timestamp=${f.track_commit_ts ?? 'not read'} (server-start parameter, not changed by this run); the insert-time vs seq inversion count (${f.at_vs_seq_inversions ?? 'n/a'}) is a proxy, not commit order` };
  const blocker = ['adminCreateTrigger', 'roleInsertSuffices', 'triggersDoNotAbortStow', 'triggersDoNotAbortReject', 'eventsMatchStows', 'softDeleteDetected'].find((k) => sub[k].ok === false);
  const established = ['adminCreateTrigger', 'roleInsertSuffices', 'triggersDoNotAbortReject', 'eventsMatchStows', 'softDeleteDetected'].every((k) => sub[k].ok !== undefined) && Object.keys(ratios).length > 0 && rejects?.ratioP95 !== undefined;
  const needsOperator = [`whether the HL7 (${ports.hl7 ? 'port in the Service' : 'no HL7 port in the Service'}) and DIMSE ports accept data from outside the gateway: connecting or sending would exercise a path the plan forbids opening; an operator test is needed (Service ports observed: ${ports.svc ?? 'not read'}; policy admits: ${ports.np ?? 'not read'})`];
  const verdict = blocker ? `C_BLOCKED by ${blocker}: ${sub[blocker].note}` : established ? `C_FEASIBLE: privileges suffice, no event loss or outside writer in the window, trigger-on/off STOW p95 ratio ${Object.entries(ratios).map(([s, r]) => `${r}x at ${s}`).join(', ')}, reject p95 ratio ${rejects.ratioP95}x (${rj.nt.p95} ms off, ${rj.tr.p95} ms on); rejection note filter: ${sub.rejectionNoteFilter.note}${lookup.avgUs === undefined ? '' : `, lookup ${lookup.avgUs} us average, ${lookup.maxUs} us max`}; ADR-007 sets no overhead threshold, so accepting C is the operator's call` : 'UNKNOWN: not enough was established to accept or reject option C';
  // A cell that stopped at its time-budget share measured fewer instances than its label: it is named and the question is not ANSWERED.
  const incomplete = Object.entries(stats?.cells ?? {}).filter(([, cl]) => !cl.complete).map(([k, cl]) => `cell ${k}: ${cl.attempted} of ${cl.size} instances attempted (time budget or a failed step)`);
  for (const [mode, c] of Object.entries(rj ?? {})) if (c.attempted < Q6_REJECTS) incomplete.push(`rejects ${mode}: ${c.attempted} of ${Q6_REJECTS} attempted`);
  const status = (blocker || established) && incomplete.length === 0 ? (stats ? 'ANSWERED' : 'PARTIAL') : (blocker || established || Object.values(sub).some((s) => s.ok !== undefined)) ? 'PARTIAL' : 'UNKNOWN';
  return result('q6', status, {
    measured: `trigger create/insert privileges (admin and tenant role), STOW latency at ${Q6_SIZES.join('/')} instances and reject latency, without and with the accepted option C trigger set, 20 concurrent STOWs, outbox rows vs STOWs and rejects, Service ports, blob vs row timing`,
    decision: verdict, needsOperator,
    reason: status === 'ANSWERED' ? undefined : [...incomplete, ...Object.entries(sub).filter(([, s]) => s.ok === undefined).map(([k, s]) => `${k}: ${s.note}`)].join(' | ') || undefined,
    facts: { privileges: sub, latency: stats, rejectLatency: rejects ?? { unknown: rejectsReason || 'not run' }, noteLookup: lookup, ordering, blobBeforeCommit: blobCommit ?? { unknown: 'not measured' }, ports },
    limits: ['p95 is reported only for cells with >= 20 samples; the 1-instance cell is one sample and has no p95', 'the version_id / hash mapping (ADR-007 :129) is not measured here', 'created_time is the row insert time, not the commit time', 'reject latency is archive-direct (port-forward from the command pod), not through the gateway, and is not comparable with STOW latency'],
  });
}

/** Blob Creation-Time (RFC 1123, whole seconds) vs the instance row created_time (ms). Equal seconds are a tie: indistinguishable, not "blob first". */
export function compareBlobAndRow(blobMeta, instRows) {
  let compared = 0; let blobFirst = 0; let tie = 0; let blobAfter = 0;
  for (const r of instRows) {
    const m = blobMeta.find((x) => x.name.endsWith(`/${r.sop}`));
    const b = m ? Date.parse(m.created) : NaN;
    if (!Number.isFinite(b) || !Number.isFinite(r.ms)) continue;
    compared += 1;
    const bs = Math.floor(b / 1000); const rs = Math.floor(r.ms / 1000);
    if (bs < rs) blobFirst += 1; else if (bs === rs) tie += 1; else blobAfter += 1;
  }
  return compared === 0 ? { unknown: `no instance had both a blob Creation-Time and a row created_time (${instRows.length} row(s), ${blobMeta.length} blob(s))` } : { compared, blobFirst, tie, blobAfter, resolution: 'whole seconds' };
}

// ---- Q7 ---------------------------------------------------------------------------------------------------------------------------------

export function decideQ7(f) {
  const md = f.metadata_status; const table = f.outbox_table; const rows = num(f.outbox_rows);
  const mdOk = md === '200' && f.metadata_capability === 'yes';
  const outboxKnown = table === 'absent' || (table === 'present' && rows !== undefined);
  const outbox = !outboxKnown ? { ok: undefined, note: `the outbox was not read (table ${table ?? 'not reported'}${sqlerr(f, 'outbox') ? `; ${sqlerr(f, 'outbox')}` : ''})` }
    : table === 'absent' ? { ok: true, note: 'public.loom_outbox does not exist in the demo tenant database: the interceptor never initialised. Consistent with #5890 inert; this is NOT a "0 rows" reading' }
      : rows === 0 ? { ok: true, note: 'loom_outbox exists and holds 0 rows: no FHIR write was recorded (#5890 inert)' } : { ok: false, note: `loom_outbox holds ${rows} row(s): the interceptor (or another writer) IS active on the demo tenant, contrary to "inert"` };
  const status = mdOk && outboxKnown ? 'PARTIAL' : mdOk || outboxKnown ? 'PARTIAL' : 'UNKNOWN';
  return result('q7', status, {
    measured: `GET /<demo>/fhir/metadata through the public front door (read-only, no token): status ${md ?? 'not run'}, CapabilityStatement ${f.metadata_capability ?? 'n/a'}, fhirVersion ${f.metadata_version ?? 'n/a'}; read-only SQL for loom_outbox in the demo tenant database`,
    decision: `${mdOk ? 'the FHIR engine answers metadata' : 'metadata NOT confirmed'}; outbox: ${outbox.note}. ${outbox.ok === true ? 'The interceptor-registration lane can start' : outbox.ok === false ? 'The interceptor-registration lane must NOT start until the active writer is explained' : 'Whether the lane can start is not established'}`,
    reason: 'Patient CRUD and the search count are NOT measured by this run (they need a synthetic FHIR tenant): dispatch lhds-fhir-crud-probe.yml in the same window and cite its run as the receipt. Q7 stays PARTIAL until then',
    facts: { metadata: { status: md, capability: f.metadata_capability, version: f.metadata_version }, outbox },
    limits: ['the demo tenant was only read: one unauthenticated GET and one BEGIN READ ONLY transaction'],
  });
}

// ---- output ---------------------------------------------------------------------------------------------------------------------------------

const GUID = /\b[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\b/g;
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const PGHOST = /\b[a-z0-9-]+\.postgres\.database\.(?:azure\.com|usgovcloudapi\.net)\b/gi;
const BLOBHOST = /\b[a-z0-9]{3,24}\.blob\.core\.(?:windows|usgovcloudapi)\.net\b/gi;
const BEARER = /Bearer\s+\S+/gi;
const SUBPATH = /\/subscriptions\/\S+/gi;
/** The repo is PUBLIC: no subscription id, tenant GUID, token, PG or blob host name reaches a result file or the job summary. */
export function scrubText(s) {
  return String(s).replace(JWT, '<jwt>').replace(BEARER, 'Bearer <redacted>').replace(SUBPATH, '<resource-path>').replace(PGHOST, '<pg-host>').replace(BLOBHOST, '<blob-host>').replace(GUID, '<guid>');
}
export const scrubDeep = (v) => JSON.parse(scrubText(JSON.stringify(v)));

/** One line that says what a non-zero exit means: a partial or unmeasured question is a result, a failed runner is not. */
export function headline(results, failed = false) {
  if (failed) return 'RUN FAILED (exit 1): the runner or its cleanup did not complete; see the job log. Treat the table as incomplete.';
  const count = (s) => results.filter((r) => r.status === s).length;
  const partial = count('PARTIAL'); const unmeasured = count('UNKNOWN') + count('NEEDS_OPERATOR');
  if (results.length > 0 && partial + unmeasured === 0) return `Measured, all ${results.length} questions answered (exit 0).`;
  if (unmeasured === results.length) return `Nothing measured: ${unmeasured} of ${results.length} questions unmeasured (exit 2).`;
  return `Measured, ${partial} questions partial, ${unmeasured} unmeasured, ${count('ANSWERED')} answered (exit 2 means exactly this, not a defect).`;
}

export function renderSummary(results, meta = {}) {
  const lines = [`## LHDS measurement session (${meta.boundary ?? 'Commercial'} ${meta.stamp ?? 'dev01'}), ${results.length} question(s)`, '', headline(results, meta.failed), '', '| Question | Status | Measured | Decision |', '|---|---|---|---|'];
  const cell = (t) => scrubText(String(t ?? '')).replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 600);
  for (const r of results) lines.push(`| ${r.question.toUpperCase()} ${cell(r.title)} | ${r.status} | ${cell(r.measured)} | ${cell(r.decision)} |`);
  for (const r of results) {
    if (r.reason) lines.push('', `${r.question.toUpperCase()} ${r.status === 'ANSWERED' ? 'note' : 'reason'}: ${cell(r.reason)}`);
    for (const n of r.needsOperator ?? []) lines.push('', `${r.question.toUpperCase()} NEEDS_OPERATOR: ${cell(n)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 0 = every question ANSWERED; 2 = some UNKNOWN / PARTIAL / NEEDS_OPERATOR (nothing here is a claim the stamp is broken); the runner returns 1 for its own failures. */
export const overallMeasureCode = (results) => (results.length > 0 && results.every((r) => r.status === 'ANSWERED') ? 0 : 2);

export function writeResults(dir, results, meta = {}) {
  mkdirSync(dir, { recursive: true });
  const clean = results.map(scrubDeep);
  for (const r of clean) writeFileSync(join(dir, `${r.question}.json`), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify({ schema: RESULT_SCHEMA, ...scrubDeep(meta), questions: clean.map((r) => ({ question: r.question, status: r.status })) }, null, 2)}\n`);
  writeFileSync(join(dir, 'summary.md'), renderSummary(clean, meta));
  return clean;
}
