/**
 * Self-test for the LHDS measurement session (lhds-dicom-probe.yml mode=measure): scripts/measure/health/lhds-measure-{lib,sql,run}.mjs, lhds-measure.sh,
 * lhds-measure-pgq.sh and the probe runner's measure hooks. Every test names the value that would break it (assertion-design.md). Nothing here touches a
 * cluster: the in-cluster shell runs against stub curl/kubectl, the runner against a fake `az` and a fake control plane.
 *
 * Mutation record (SANDBOX copy of the tree, never the tracked one; see the PR body): each arm below turned the tests named beside it RED, and the
 * unmutated tree is green.
 *   decision logic   Q1 blind-instrument guard deleted (`if (ins === 0)` arm) .... 'Q1: a STOW that returned 2xx but counted 0 instance INSERTs'
 *                    Q6 percentile floor MIN_PERCENTILE_SAMPLES 20 -> 1 ........... 'percentile: ...' and 'Q6: one sample'
 *                    Q4 `after !== 'archive'` guard deleted ...................... 'Q4: a tier that reads back as Hot'
 *                    Q7 `table === 'absent'` branch folded into "0 rows" ........... 'Q7: an absent outbox table'
 *   cleanup          `if (started && dir)` -> `if (false)` in phaseMeasure ........ 'phaseMeasure: a throwing question' and 'a failing prep'
 *                    `if (!okClean && code === 0) code = 1` deleted ................ 'phaseMeasure: remaining scratch objects'
 *   scope guard      need_synth pattern widened to `*` in lhds-measure.sh ......... 'lhds-measure.sh: refuses a non-synthetic tenant'
 *   completeness     q6Stats `complete: attempted >= size` -> `true` ............. 'phaseMeasure Q6 budget'
 *   read-only        Q7 SQL opener `SET default_transaction_read_only` removed .... 'SQL Q7 is read-only'
 *   default mode     grantBlobReader default role Reader -> Contributor ........... 'default mode is unchanged'
 * All ten arms were run RED by scratchpad/mutate.mjs (sandbox copy per arm; `git hash-object` of the mutated tracked file unchanged after each).
 * Added for the second session (thirteen arms, sandbox copy each, unmutated control green): 113039 substituted by the first listed code (lib and runner);
 * Q5 unfiltered control removed, and the shell looking for study A twice; Q3 every extra row read as the note, the comparison rejecting the level study,
 * the 403 reason not emitted; the STOW control of the note rows dropped; an UPDATE trigger back on instance; a missed soft delete accepted; notes
 * counted as stored images; failed rejects timed; the headline ignoring a failed runner.
 *
 * Run: node --test scripts/ci/__tests__/lhds-measure.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideQ1, decideQ2, decideQ3, decideQ4, decideQ5, decideQ6, decideQ7, decideNoteRows, headline, pickRejectCodes, q6RejectStats, compareBlobAndRow, mean, parseMeasureLogs, percentile, q6Stats, renderSummary, scrubText, writeResults, unknownResult, overallMeasureCode,
} from '../../measure/health/lhds-measure-lib.mjs';
import { ARCHIVE_SCHEMA, KOS_CUID, q1DropSql, q1ReportSql, q1SetupSql, q6DropSql, q6ReportSql, q6RoleDdlSql, q6RoleSql, q6SetupSql, q7Sql, readOnlyViolations, scratchViolations, statements } from '../../measure/health/lhds-measure-sql.mjs';
import { buildMeasureDicom, discoverPg, measureTemplate, muid, parseRejectCodes, phaseMeasure, renderEnv } from '../../measure/health/lhds-measure-run.mjs';
import { BLOB_CONTRIBUTOR_ROLE, BLOB_READER_ROLE, grantBlobReader, parseArgs, renderBlobListScript, stowBody, validate, parseReceiptLogs } from '../../measure/health/lhds-dicom-probe-run.mjs';

const ROOT = new URL('../../../', import.meta.url);
const src = (p) => readFileSync(new URL(p, ROOT), 'utf8').replace(/\r\n/g, '\n');
const MS_A = 'ms-a-202612211200'; const MS_B = 'ms-b-202612211200';
const GUID_RE = /[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}/;

// ---- grammar ------------------------------------------------------------------------------------------------------------------------------

test('parseMeasureLogs: a well-formed line is read; a forged tail, an unknown question and a bad key are counted as unparsed and never echoed; the LAST value of a key wins and repeats are kept in order', () => {
  const p = parseMeasureLogs([
    'noise', 'MEASURE q1 act_stow1=200', 'MEASURE q1 act_stow1=500', 'MEASURE q9 x=1', 'MEASURE q1 Bad-Key=1', 'MEASURE q1 k=a;rm -rf /', 'MEASURE q6 times_nt_1=5,6,', 'MEASURE q6 times_nt_1=7,',
  ].join('\n'));
  assert.equal(p.facts.q1.act_stow1, '500', 'the last value of a repeated key wins');
  assert.equal(p.unparsed, 3, 'q9, the upper-case key and the `;` tail are unparsed (a grammar that accepted them would report fewer)');
  assert.deepEqual(p.rows.filter((r) => r.key === 'times_nt_1').map((r) => r.value), ['5,6,', '7,'], 'chunks stay separate rows');
  assert.equal(JSON.stringify(p).includes('rm -rf'), false, 'forged text must not be carried into the result');
});

test('percentile: nearest rank over 1..100 gives p50=50 and p95=95; 19 samples give null (a percentile of fewer than 20 is not one); an unsorted input is sorted', () => {
  const v = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(v, 0.95), 95); assert.equal(percentile(v, 0.5), 50);
  assert.equal(percentile(v.slice(0, 19), 0.95), null, 'with MIN_PERCENTILE_SAMPLES lowered to 1 this returns a number');
  assert.equal(percentile([...v].reverse(), 0.95), 95);
  assert.equal(percentile([5], 0.95), null);
  assert.equal(mean([]), null);
});

// ---- Q1 -----------------------------------------------------------------------------------------------------------------------------------

const Q1_OK = {
  triggers_created: '95', tables_total: '95', log_total: '40', act_stow1: '200', act_stow3_0: '200', act_stow3_1: '200', act_stow3_2: '200', act_softdel: '204', act_harddel: '204', act_exprej: '204', act_expiry: '200',
  cnt_stow1_instance_insert: '1', cnt_stow1_series_insert: '1', cnt_stow1_study_insert: '1', cnt_stow1_patient_insert: '1', cnt_stow3_instance_insert: '3', cnt_stow3_series_insert: '3',
  cnt_softdel_instance_insert: '1', cnt_softdel_rejected_instance_insert: '1', cnt_softdel_series_insert: '1', cnt_harddel_instance_delete: '1', cnt_harddel_series_delete: '1', cnt_harddel_study_delete: '1', cnt_expiry_instance_delete: '2',
  row_stow1_instance_insert: `cuid=1.2.840.10008.5.1.4.1.1.7,code=none,n=1`, row_softdel_instance_insert: `cuid=${KOS_CUID},code=113039:DCM,n=1`,
  row_softdel_series_insert: `cuid=${KOS_CUID},modality=KO,n=1`, row_harddel_instance_delete: `cuid=1.2.840.10008.5.1.4.1.1.7,code=none,n=1|cuid=${KOS_CUID},code=113039:DCM,n=1`,
};

test('Q1 ANSWERED: the trigger set comes from INSERT/DELETE counts and a reject is detected by the rejected_instance INSERT; 0 such rows says the accepted set MISSES the soft delete', () => {
  const r = decideQ1(Q1_OK);
  assert.equal(r.status, 'ANSWERED', r.reason);
  assert.deepEqual(r.facts.triggerSet.map((t) => `${t.table}:${t.ops.join('/')}`), ['instance:DELETE/INSERT', 'patient:INSERT', 'series:DELETE/INSERT', 'study:DELETE/INSERT']);
  assert.equal(r.facts.softDelete.rejectedInstanceInserts, 1); assert.match(r.decision, /inserts 1 rejected_instance row\(s\)/);
  const g = { ...Q1_OK }; delete g.cnt_softdel_rejected_instance_insert;
  assert.match(decideQ1(g).decision, /would MISS it/);
});

test('note rows: KOS plus a reject concept at INSERT and DELETE is recognised; a reject row that is not KOS, a KOS row with another title, or a STOWed KOS row each say NO; no rows says not established (Q1 then stays PARTIAL)', () => {
  const ok = decideNoteRows(Q1_OK);
  assert.deepEqual([ok.instance.atInsert, ok.instance.atDelete, ok.series.kosAtInsert, ok.series.modality], [true, true, true, ['KO']]);
  assert.equal(decideNoteRows({ ...Q1_OK, row_softdel_instance_insert: 'cuid=1.2.840.10008.5.1.4.1.1.7,code=113039:DCM,n=1' }).instance.atInsert, false, 'not KOS');
  assert.equal(decideNoteRows({ ...Q1_OK, row_softdel_instance_insert: `cuid=${KOS_CUID},code=none,n=1` }).instance.atInsert, false, 'srcode_fk not set at insert time');
  assert.equal(decideNoteRows({ ...Q1_OK, row_stow1_instance_insert: `cuid=${KOS_CUID},code=113039:DCM,n=1` }).instance.atInsert, false, 'the STOW control: a stored row must not look like a note');
  assert.equal(decideNoteRows({ ...Q1_OK, row_harddel_instance_delete: `cuid=${KOS_CUID},code=113000:DCM,n=1` }).instance.atDelete, false);
  const bare = Object.fromEntries(Object.entries(Q1_OK).filter(([k]) => !k.startsWith('row_')));
  assert.equal(decideNoteRows(bare).instance.atInsert, undefined);
  const r = decideQ1(bare); assert.equal(r.status, 'PARTIAL'); assert.match(r.reason, /recognising the rows a reject adds/); assert.match(r.decision, /at INSERT NOT ESTABLISHED/);
});

test('pickRejectCodes: 113039 is used only when the archive lists it; a list without it, or an unread list, is UNMEASURED and no other code stands in', () => {
  const P = '113039%5EDCM'; const C = '113038%5EDCM';
  assert.deepEqual(pickRejectCodes({ status: '200', codes: [C, P] }), { primary: P, compare: C, reason: '' });
  const none = pickRejectCodes({ status: '200', codes: [C, '113001%5EDCM'] });
  assert.equal(none.primary, null, 'the first listed code must not be substituted'); assert.match(none.reason, /UNMEASURED: 113039\^DCM is not in the archive's reject list \(listed: 113038\^DCM, 113001\^DCM\)/);
  assert.match(pickRejectCodes({ status: '500', codes: [] }).reason, /not read \(status 500/);
  assert.equal(pickRejectCodes({ status: '200', codes: [P] }).compare, null);
});

test('Q1: a STOW that returned 2xx but counted 0 instance INSERTs makes THAT step unknown (blind instrument); the other steps stay measured and the status is PARTIAL', () => {
  // Only the instance INSERT row is missing; study/series/patient rows exist, so the "0 rows at all" arm does NOT fire: this is the `ins === 0` arm.
  const f = { ...Q1_OK }; delete f.cnt_stow1_instance_insert;
  const r = decideQ1(f);
  assert.equal(r.facts.steps.stow1.status, 'unknown'); assert.match(r.facts.steps.stow1.note, /0 instance INSERTs were counted/);
  assert.equal(r.facts.steps.stow3.status, 'measured'); assert.equal(r.status, 'PARTIAL');
  // The other arm: every row of the step is absent.
  const g = { ...Q1_OK }; for (const k of Object.keys(g)) if (k.startsWith('cnt_stow1_')) delete g[k];
  assert.match(decideQ1(g).facts.steps.stow1.note, /saw 0 rows/);
});

test('Q1: a non-2xx request (expiry 404) makes that step unknown with its status named, never a count', () => {
  const r = decideQ1({ ...Q1_OK, act_expiry: '404' });
  assert.equal(r.facts.steps.expiry.status, 'unknown'); assert.match(r.facts.steps.expiry.note, /404/);
  assert.equal(r.status, 'PARTIAL');
});

test('Q1: triggers_created=0 (or absent) is UNKNOWN for the whole question and names the pgq error; an ANOMALY (3 sent, 2 counted) is kept as a note on a measured step', () => {
  const u = decideQ1({ triggers_created: '0', pgq_err_setup: 'sqlstate_42501' });
  assert.equal(u.status, 'UNKNOWN'); assert.match(u.reason, /42501/);
  assert.equal(decideQ1({}).status, 'UNKNOWN');
  const a = decideQ1({ ...Q1_OK, cnt_stow3_instance_insert: '2' });
  assert.equal(a.facts.steps.stow3.status, 'measured'); assert.match(a.facts.steps.stow3.note, /ANOMALY: 3 instance\(s\) were sent but 2/);
});

// ---- Q2 / Q3 ------------------------------------------------------------------------------------------------------------------------------

test('Q2: a code whose positive control fails (QIDO before reject = 0) is unmeasured and cannot be a soft-delete candidate even though its "after" numbers look perfect', () => {
  const f = { c1_stow: '200', c1_qido_before: '0', c1_reject: '204', c1_qido_after: '0', c1_wado_after: '404', c1_blob: 'present' };
  const r = decideQ2(f, { codes: ['113001%5EDCM'] });
  assert.equal(r.status, 'UNKNOWN'); assert.match(r.reason, /positive control failed/); assert.equal(r.facts.codes[0].measured, false);
});

test('Q2: hidden from QIDO and WADO 404 with the blob kept is the soft-delete candidate; a code whose reject removed the blob is listed apart; an unknown blob listing makes the status PARTIAL', () => {
  const f = { c1_stow: '200', c1_qido_before: '1', c1_reject: '204', c1_qido_after: '0', c1_wado_after: '404', c1_blob: 'present', c2_stow: '200', c2_qido_before: '1', c2_reject: '204', c2_qido_after: '0', c2_wado_after: '404', c2_blob: 'absent', c3_stow: '200', c3_qido_before: '1', c3_reject: '204', c3_qido_after: '1', c3_wado_after: '200', c3_blob: 'unknown' };
  const r = decideQ2(f, { codes: ['A%5EDCM', 'B%5EDCM', 'C%5EDCM'] });
  assert.match(r.decision, /candidates .*: A%5EDCM;/); assert.match(r.decision, /removed the blob: B%5EDCM/);
  assert.equal(r.status, 'PARTIAL', 'code C measured visibility but not the blob, so the whole question is not ANSWERED');
  assert.equal(decideQ2({ list_status: '404' }, { codes: [] }).status, 'UNKNOWN');
});

/** One level's lines: `kos` rows of the `after` listing are Key Object Selection documents. */
const q3lvl = (n, after, kos, over = {}) => ({
  [`lvl_${n}_stow_ok`]: '1', [`lvl_${n}_inst_before`]: '3', [`lvl_${n}_cuid_before`]: '3', [`lvl_${n}_kos_before`]: '0', [`lvl_${n}_reject`]: '200',
  [`lvl_${n}_inst_after`]: String(after), [`lvl_${n}_cuid_after`]: String(after), [`lvl_${n}_kos_after`]: String(kos), [`lvl_${n}_hard`]: '204', [`lvl_${n}_inst_hard`]: '0', ...over,
});
const q3all = (hard) => ({ instance: { t0: 3, t5: 3, hard }, series: { t0: 3, t5: 3, hard }, study: { t0: 3, t5: 3, hard } });

test('Q3: an expected+1 listing is the rejection note only when that many rows are KOS; visibility then matches 2/1/0; blobs are KEPT only when all three are present at +0 AND +5 min', () => {
  const f = { ...q3lvl('instance', 3, 1), ...q3lvl('series', 2, 1), ...q3lvl('study', 1, 1) };
  const keep = decideQ3(f, { blobs: q3all(0), storage: { versioning: 'enabled' } });
  assert.equal(keep.status, 'ANSWERED', keep.reason);
  assert.equal(keep.facts.levels.study.extraRows, 'rejection note (KOS)'); assert.match(keep.decision, /3 of 3 measured levels/);
  assert.match(keep.decision, /reject KEEPS every blob/); assert.match(keep.decision, /study delete removes the blobs/);
  const stillThere = decideQ3({ ...f, ...q3lvl('study', 1, 0) }, { blobs: q3all(0) });
  assert.match(stillThere.facts.levels.study.extraRows, /not explained by KOS rows \(1 listed, 0 expected, 0 KOS\)/, 'a rejected instance still listed is not a note');
  assert.match(stillThere.decision, /2 of 3 measured levels/);
  const blind = decideQ3({ ...f, lvl_study_cuid_after: '0' }, { blobs: q3all(0) });
  assert.match(blind.facts.levels.study.extraRows, /^unknown/, 'a listing with no SOP class cannot count KOS rows'); assert.equal(blind.status, 'PARTIAL');
  const purge = decideQ3(f, { blobs: { ...q3all(3), instance: { t0: 3, t5: 2, hard: 3 } } });
  assert.match(purge.decision, /anything purging on its own within 5 min: YES/); assert.match(purge.decision, /leaves blobs behind/);
  assert.equal(decideQ3({ ...f, lvl_study_inst_before: '2' }, { blobs: {} }).facts.levels.study.measured, false);
  assert.equal(decideQ3({}, {}).status, 'UNKNOWN');
});

test('Q3: a 403 study delete is reported with the archive reason (in-cluster host removed) and counts as answered; a 403 with no reason stays PARTIAL; the 113038 comparison is reported beside 113039', () => {
  const refused = { lvl_instance_hard: '403', lvl_instance_hard_body: '{"errorMessage":"Study not rejected, see dcm-x.loom-health.svc.cluster.local"}' };
  const f = { ...q3lvl('instance', 3, 1, refused), ...q3lvl('series', 2, 1), ...q3lvl('study', 1, 1), ...q3lvl('study', 1, 0, {}) };
  Object.assign(f, q3lvl('study', 1, 1), Object.fromEntries(Object.entries(q3lvl('study', 1, 0)).map(([k, v]) => [k.replace('lvl_', 'cmp_'), v])));
  const r = decideQ3(f, { blobs: q3all(0) });
  assert.equal(r.status, 'ANSWERED', r.reason);
  assert.match(r.decision, /study delete refused after the instance-level reject: 403 \(\{"errorMessage":"Study not rejected, see <svc-host>"\}\)/);
  assert.match(r.decision, /113038\^DCM comparison: instance not measured, series not measured, study 1 listed, 0 KOS/);
  assert.equal(decideQ3({ ...f, lvl_instance_hard_body: '' }, { blobs: q3all(0) }).status, 'PARTIAL', 'a refusal without its reason is not answered');
});

// ---- Q4 / Q5 ------------------------------------------------------------------------------------------------------------------------------

test('Q4: a tier that reads back as Hot after a 200 Set Tier is UNKNOWN (the blob was not archived), not "archived reads work"; a Set Tier 403 names the role', () => {
  const hot = decideQ4({ tier_set_status: '200', tier_after: 'Hot', wado_status: '200' });
  assert.equal(hot.status, 'UNKNOWN'); assert.match(hot.reason, /not Archive/);
  const denied = decideQ4({ tier_set_status: '403' });
  assert.equal(denied.status, 'UNKNOWN'); assert.match(denied.reason, /Storage Blob Data Contributor/);
});

test('Q4: WADO 409 or 5xx on an archived blob means the gateway must map to 202 + Retry-After; WADO 200 means it did not; 404 is not classified', () => {
  const base = { wado_baseline: '200', tier_set_status: '200', tier_after: 'Archive', rehydrate_status: '202', archive_status_after_rehydrate: 'rehydrate-pending-to-hot' };
  const blocked = decideQ4({ ...base, wado_status: '500', wado_body: 'BlobArchived: this operation is not permitted on an archived blob' });
  assert.equal(blocked.status, 'ANSWERED'); assert.equal(blocked.facts.wadoClass, 'blocked'); assert.match(blocked.decision, /202 \+ Retry-After/); assert.equal(blocked.facts.bodyMentionsArchive, true); assert.equal(blocked.facts.rehydrateStarted, true);
  const noName = decideQ4({ ...base, wado_status: '409', wado_body: 'x' });
  assert.equal(noName.facts.bodyMentionsArchive, false, 'a 409 that does not name the archive state must say detection needs the tier');
  assert.equal(noName.status, 'PARTIAL', 'a 409 whose body does not name the archive state is not an ANSWERED archived-read error');
  // Breaking input: a 5xx AFTER Set Tier with a Hot-tier baseline that was ALSO not 2xx (the instance was never readable) must not become "archived read fails".
  for (const bad of ['500', '404', undefined]) {
    const r = decideQ4({ ...base, wado_baseline: bad, wado_status: '500', wado_body: 'BlobArchived' });
    assert.equal(r.status, 'UNKNOWN', `baseline ${bad}`); assert.match(r.reason, /BEFORE Set Tier/); assert.equal(r.facts.wadoClass, undefined);
  }
  assert.equal(decideQ4({ ...base, wado_status: '200' }).facts.wadoClass, 'served');
  const amb = decideQ4({ ...base, wado_status: '404' }); assert.equal(amb.status, 'PARTIAL'); assert.equal(amb.facts.wadoClass, 'ambiguous');
  assert.match(blocked.limits.join(' '), /Azure Government/, 'the Gov gap stays disclosed');
});

const q5get = (k, n, a, b) => ({ [k]: String(n), [`${k}_has_a`]: String(a), [`${k}_has_b`]: String(b) });
const Q5_OK = { stow_a: '200', stow_b: '200', ...q5get('qido_all', 8, 1, 1), ...q5get('qido_issuer_a', 1, 1, 0), ...q5get('qido_issuer_b', 1, 0, 1), ...q5get('qido_issuer_none', 0, 0, 0), ...q5get('qido_cross', 0, 0, 0) };

test('Q5: other studies in the tenant do not break the control; each filter must return exactly its own study; a missing stored UID in the unfiltered answer invalidates everything', () => {
  const a = decideQ5(Q5_OK); assert.equal(a.status, 'PARTIAL', '8 studies in the tenant, both of ours among them'); assert.match(a.decision, /feasible as a QUERY filter/); assert.match(a.reason, /private tag/);
  for (const bad of [q5get('qido_issuer_a', 2, 1, 0), q5get('qido_issuer_a', 1, 0, 0), q5get('qido_issuer_b', 1, 1, 0), q5get('qido_issuer_none', 1, 0, 0), q5get('qido_cross', 1, 1, 0)]) {
    assert.match(decideQ5({ ...Q5_OK, ...bad }).decision, /did NOT behave as an exact partition key/, JSON.stringify(bad));
  }
  const lost = decideQ5({ ...Q5_OK, qido_all_has_b: '0' });
  assert.equal(lost.status, 'UNKNOWN'); assert.match(lost.reason, /positive control failed/);
  assert.equal(decideQ5({ ...Q5_OK, stow_b: '500' }).status, 'UNKNOWN');
});

// ---- Q6 -----------------------------------------------------------------------------------------------------------------------------------

const cell = (n, v) => Array.from({ length: n }, () => v);
const Q6_TIMES = { nt: { 1: [9], 100: cell(100, 10), 1000: cell(1000, 10) }, tr: { 1: [20], 100: cell(100, 25), 1000: cell(1000, 25) } };
const Q6_DONE = { nt: { 1: 1, 100: 100, 1000: 1000 }, tr: { 1: 1, 100: 100, 1000: 1000 } }; const Q6_FAIL = { nt: { 1: 0, 100: 0, 1000: 0 }, tr: { 1: 0, 100: 0, 1000: 0 } };
const Q6_F = { triggers_created: '4', role_insert: 'ok', tenant_trigger_created: '0', track_commit_ts: 'off', at_vs_seq_inversions: '2', outbox_instance_inserts: '1151', outbox_instance_note_inserts: '30', outbox_rejected_instance_inserts: '30', conc_ok: '20', note_lookup_n: '30', note_lookup_avg_us: '40', note_lookup_max_us: '90' };
const Q6_REJ = q6RejectStats({ nt: cell(30, 40), tr: cell(30, 60) }, { nt: 30, tr: 30 }, { nt: 0, tr: 0 });

test('Q6: one sample has no p95 (the 1-instance cell), 100 and 1000 do; the overhead ratio is trigger p95 over plain p95 and exists only where both exist', () => {
  const s = q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL);
  assert.equal(s.cells.nt_1.p95, null, 'one sample: p95 would be that sample');
  assert.equal(s.cells.nt_100.p95, 10); assert.equal(s.cells.tr_1000.p95, 25);
  assert.deepEqual(s.ratioP95, { 100: 2.5, 1000: 2.5 }, 'no ratio for size 1');
});

test('Q6 C_FEASIBLE needs privileges, matching rows and a ratio; commit order is UNKNOWN when track_commit_timestamp is off (the at/seq count is only a proxy) and the HL7/DIMSE item is reported as needsOperator, not measured', () => {
  const r = decideQ6(Q6_F, { rejects: Q6_REJ, stats: q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL), stowsOkTrigger: 1121, ports: { svc: 'http:8080,hl7:2575,', np: '8080,', hl7: true } });
  assert.equal(r.status, 'ANSWERED'); assert.match(r.decision, /^C_FEASIBLE/); assert.match(r.decision, /2\.5x at 100, 2\.5x at 1000/); assert.match(r.decision, /operator's call/);
  assert.equal(r.facts.ordering.commitOrderInversions, null); assert.match(r.facts.ordering.note, /UNKNOWN: track_commit_timestamp=off/);
  assert.equal(r.needsOperator.length, 1); assert.match(r.needsOperator[0], /plan forbids opening/);
  const on = decideQ6({ ...Q6_F, track_commit_ts: 'on', commit_ts_inversions: '4' }, { rejects: Q6_REJ, stats: q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL), stowsOkTrigger: 1121 });
  assert.equal(on.facts.ordering.commitOrderInversions, 4);
});

test('Q6 blockers: 1120 outbox rows for 1121 STOWs is LOST EVENTS (C_BLOCKED), 1122 is extra writers; a missing role INSERT blocks; 3 trigger-on failures with 0 trigger-off failures blocks as "a trigger fault aborts the store"', () => {
  const stats = q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL);
  const lost = decideQ6({ ...Q6_F, outbox_instance_inserts: '1150' }, { rejects: Q6_REJ, stats, stowsOkTrigger: 1121 });
  assert.match(lost.decision, /^C_BLOCKED by eventsMatchStows: .*events lost/);
  assert.match(decideQ6({ ...Q6_F, outbox_instance_inserts: '1152' }, { rejects: Q6_REJ, stats, stowsOkTrigger: 1121 }).decision, /extra writers or duplicates/);
  assert.match(decideQ6({ ...Q6_F, role_insert: undefined, pgq_err_role: 'sqlstate_42501' }, { rejects: Q6_REJ, stats, stowsOkTrigger: 1121 }).decision, /^C_BLOCKED by roleInsertSuffices: .*42501/);
  const failing = q6Stats(Q6_TIMES, Q6_DONE, { ...Q6_FAIL, tr: { 1: 0, 100: 3, 1000: 0 } });
  assert.match(decideQ6(Q6_F, { rejects: Q6_REJ, stats: failing, stowsOkTrigger: 1118 }).decision, /^C_BLOCKED by triggersDoNotAbortStow: 3 trigger-on STOW\(s\) failed while 0 trigger-off/);
  const noRatio = decideQ6(Q6_F, { rejects: Q6_REJ, stats: q6Stats({ nt: { 1: [9] }, tr: { 1: [20] } }, {}, {}), stowsOkTrigger: 1121 });
  assert.notEqual(noRatio.status, 'ANSWERED', 'with no cell holding 20 samples there is no overhead ratio and the question is not answered');
  assert.match(noRatio.decision, /^UNKNOWN/);
});

test('Q6 rejects: latency is its own block with its own ratio; a missed soft delete, a failing trigger-on reject and too few rejects each block or withhold the verdict; a note filter that marks nothing does not read as lost or extra events', () => {
  const stats = q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL);
  const go = (f, rejects = Q6_REJ) => decideQ6(f, { stats, stowsOkTrigger: 1121, rejects });
  const ok = go(Q6_F);
  assert.equal(ok.status, 'ANSWERED', ok.reason); assert.equal(ok.facts.rejectLatency.ratioP95, 1.5); assert.match(ok.decision, /reject p95 ratio 1\.5x \(40 ms off, 60 ms on\)/); assert.match(ok.decision, /lookup 40 us average, 90 us max/);
  assert.match(go({ ...Q6_F, outbox_rejected_instance_inserts: '29' }).decision, /^C_BLOCKED by softDeleteDetected: 29 rejected_instance INSERT rows against 30/);
  const failing = q6RejectStats({ nt: cell(30, 40), tr: cell(27, 60) }, { nt: 30, tr: 27 }, { nt: 0, tr: 3 });
  assert.match(go({ ...Q6_F, outbox_instance_inserts: '1148', outbox_instance_note_inserts: '27', outbox_rejected_instance_inserts: '27' }, failing).decision, /^C_BLOCKED by triggersDoNotAbortReject: 3 trigger-on/);
  const unfiltered = go({ ...Q6_F, outbox_instance_note_inserts: '0' });
  assert.equal(unfiltered.facts.privileges.eventsMatchStows.ok, undefined); assert.equal(unfiltered.facts.privileges.rejectionNoteFilter.ok, false); assert.doesNotMatch(unfiltered.decision, /extra writers|events lost/); assert.match(unfiltered.decision, /^UNKNOWN/);
  const short = go(Q6_F, q6RejectStats({ nt: cell(19, 40), tr: cell(19, 60) }, { nt: 19, tr: 19 }, {}));
  assert.notEqual(short.status, 'ANSWERED'); assert.equal(short.facts.rejectLatency.ratioP95, undefined);
  const none = decideQ6(Q6_F, { stats, stowsOkTrigger: 1121, rejectsReason: 'UNMEASURED: 113039^DCM is not listed' });
  assert.equal(none.status, 'PARTIAL'); assert.match(none.reason, /113039\^DCM is not listed/);
});

test('SQL Q6 installs exactly the accepted trigger set: INSERT and DELETE on study, series, instance; INSERT only on rejected_instance; no UPDATE trigger; all four are dropped again', () => {
  const made = [...q6SetupSql().matchAll(/CREATE TRIGGER loom_mq6_trg AFTER ([A-Z ]+?) ON dcm4chee\.(\w+) /g)].map((m) => `${m[2]}:${m[1]}`);
  assert.deepEqual(made, ['study:INSERT OR DELETE', 'series:INSERT OR DELETE', 'instance:INSERT OR DELETE', 'rejected_instance:INSERT']);
  assert.equal((q6SetupSql().match(/CREATE TRIGGER/g) ?? []).length, 4);
  for (const t of ['study', 'series', 'instance', 'rejected_instance']) assert.ok(q6DropSql().includes(`DROP TRIGGER IF EXISTS loom_mq6_trg ON dcm4chee.${t};`), t);
});

test('headline: partial questions read as "measured", not as a defect; a failed runner never does', () => {
  const rs = [{ status: 'ANSWERED' }, { status: 'PARTIAL' }, { status: 'PARTIAL' }, { status: 'UNKNOWN' }];
  assert.equal(headline(rs), 'Measured, 2 questions partial, 1 unmeasured, 1 answered (exit 2 means exactly this, not a defect).');
  assert.match(headline(rs, true), /^RUN FAILED/); assert.doesNotMatch(headline(rs, true), /not a defect/);
  assert.match(headline([{ status: 'UNKNOWN' }]), /^Nothing measured/);
});

test('Q6: a tenant role that CAN create a trigger is flagged; blob-before-commit compares whole seconds and calls equal seconds a TIE, not "blob first"', () => {
  const stats = q6Stats(Q6_TIMES, Q6_DONE, Q6_FAIL);
  assert.equal(decideQ6({ ...Q6_F, tenant_trigger_created: '1' }, { rejects: Q6_REJ, stats, stowsOkTrigger: 1121 }).facts.privileges.roleCannotCreateTrigger.ok, false);
  const base = Date.parse('Mon, 21 Dec 2026 12:00:05 GMT');
  const c = compareBlobAndRow([{ name: 't/2026/s/se/1.1', created: 'Mon, 21 Dec 2026 12:00:05 GMT' }, { name: 't/2026/s/se/1.2', created: 'Mon, 21 Dec 2026 12:00:03 GMT' }, { name: 't/2026/s/se/1.3', created: 'Mon, 21 Dec 2026 12:00:09 GMT' }],
    [{ sop: '1.1', ms: base + 400 }, { sop: '1.2', ms: base }, { sop: '1.3', ms: base }]);
  assert.deepEqual({ compared: c.compared, blobFirst: c.blobFirst, tie: c.tie, blobAfter: c.blobAfter }, { compared: 3, blobFirst: 1, tie: 1, blobAfter: 1 });
  assert.match(compareBlobAndRow([], [{ sop: '1.1', ms: 1 }]).unknown, /no instance had both/);
});

// ---- Q7 -----------------------------------------------------------------------------------------------------------------------------------

test('Q7: rows in loom_outbox is NOT inert and blocks the lane; an absent table is consistent with inert but is NOT reported as "0 rows"; an unread outbox leaves the lane undecided; CRUD is never claimed', () => {
  const md = { metadata_status: '200', metadata_capability: 'yes', metadata_version: '4.0.1' };
  const active = decideQ7({ ...md, outbox_table: 'present', outbox_rows: '7' });
  assert.match(active.decision, /must NOT start/); assert.equal(active.facts.outbox.ok, false);
  const absent = decideQ7({ ...md, outbox_table: 'absent' });
  assert.match(absent.facts.outbox.note, /NOT a "0 rows" reading/); assert.equal(absent.facts.outbox.ok, true);
  const zero = decideQ7({ ...md, outbox_table: 'present', outbox_rows: '0' });
  assert.match(zero.facts.outbox.note, /holds 0 rows/); assert.match(zero.decision, /can start/);
  const unread = decideQ7({ ...md, pgq_err_outbox: 'connect' });
  assert.match(unread.decision, /not established/); assert.equal(unread.facts.outbox.ok, undefined);
  assert.equal(zero.status, 'PARTIAL'); assert.match(zero.reason, /Patient CRUD and the search count are NOT measured/);
  assert.equal(decideQ7({}).status, 'UNKNOWN');
});

// ---- results ------------------------------------------------------------------------------------------------------------------------------

test('scrubText: a GUID, a JWT, a Bearer value, a PostgreSQL host, a blob host and a /subscriptions path never survive into a result (positive control: UIDs and plain words do)', () => {
  const dirty = 'sub 11111111-2222-4333-8444-555555555555 tok eyJhbGciOi.eyJzdWIiOjF9.sig Bearer abc.def host psql-x.postgres.database.azure.com acct st1234.blob.core.windows.net /subscriptions/abc/resourceGroups/x keep 1.2.826.0.1.3680043.10.5555.2000';
  const s = scrubText(dirty);
  for (const bad of ['11111111-2222', 'eyJhbGciOi', 'abc.def', 'psql-x.postgres', 'st1234.blob', '/subscriptions/abc']) assert.equal(s.includes(bad), false, `${bad} must be scrubbed`);
  assert.match(s, /keep 1\.2\.826\.0\.1\.3680043\.10\.5555\.2000/);
});

test('writeResults: one JSON file per question + summary.json + summary.md; nothing in them matches a GUID even when a fact carries one; overallMeasureCode is 0 only when every question is ANSWERED', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-ms-res-'));
  try {
    const rs = [decideQ5({ ...Q5_OK, leak: '11111111-2222-4333-8444-555555555555' }), unknownResult('q1', 'no pg')];
    writeResults(dir, rs, { stamp: 'dev01' });
    assert.deepEqual(readdirSync(dir).sort(), ['q1.json', 'q5.json', 'summary.json', 'summary.md']);
    for (const f of readdirSync(dir)) assert.equal(GUID_RE.test(readFileSync(join(dir, f), 'utf8')), false, `${f} must hold no GUID`);
    assert.equal(JSON.parse(readFileSync(join(dir, 'q1.json'), 'utf8')).status, 'UNKNOWN');
    assert.match(readFileSync(join(dir, 'summary.md'), 'utf8'), /\| Q5 .* \| PARTIAL \|/);
    assert.equal(overallMeasureCode([{ status: 'ANSWERED' }, { status: 'ANSWERED' }]), 0);
    assert.equal(overallMeasureCode([{ status: 'ANSWERED' }, { status: 'PARTIAL' }]), 2); assert.equal(overallMeasureCode([]), 2);
    assert.match(renderSummary(rs, {}), /Q1 NEEDS|Q1 reason: no pg/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- SQL ----------------------------------------------------------------------------------------------------------------------------------

test('SQL scope: every write statement of Q1/Q6 names a loom_mq object (nothing else in the tenant database is touched); DROP TABLE dcm4chee.study is caught (negative control)', () => {
  for (const [n, sql] of Object.entries({ q1_setup: q1SetupSql(), q1_report: q1ReportSql(), q1_drop: q1DropSql(), q6_setup: q6SetupSql(), q6_role: q6RoleSql(), q6_roleddl: q6RoleDdlSql(), q6_report: q6ReportSql('1.2.826.0.1.3680043.10.5555.100000000000000001%'), q6_drop: q6DropSql() })) {
    assert.deepEqual(scratchViolations(sql), [], `${n} writes outside loom_mq*`);
  }
  assert.deepEqual(scratchViolations('DROP TABLE dcm4chee.study;'), ['DROP TABLE dcm4chee.study']);
  assert.deepEqual(scratchViolations(`${q1SetupSql()}\nGRANT ALL ON dcm4chee.patient TO PUBLIC;`), ['GRANT ALL ON dcm4chee.patient TO PUBLIC'], 'a grant on an archive table is a violation even beside clean statements');
  assert.equal(statements(q1SetupSql()).filter((s) => s.startsWith('DO ')).length, 1, 'the DO body is one statement, not split at its inner semicolons');
});

test('SQL Q7 is read-only: no write verb, opens read-only, BEGIN READ ONLY; an INSERT, or a missing opener, is caught (negative controls)', () => {
  assert.deepEqual(readOnlyViolations(q7Sql()), []);
  assert.ok(readOnlyViolations(`${q7Sql()}INSERT INTO public.loom_outbox VALUES (1);`).some((v) => /INSERT/.test(v)));
  assert.ok(readOnlyViolations(q7Sql().replace('SET default_transaction_read_only = on;\n', '')).some((v) => /missing the SET/.test(v)));
  assert.ok(readOnlyViolations(q7Sql().replace('BEGIN READ ONLY;', 'BEGIN;')).some((v) => /missing BEGIN READ ONLY/.test(v)));
});

test('SQL: the archive schema constant is the control plane\'s ARCHIVE_PG_SCHEMA (lifted from the source, not transcribed); q6ReportSql refuses a LIKE pattern with a quote', () => {
  assert.equal(/ARCHIVE_PG_SCHEMA = '(\w+)'/.exec(src('apps/loom-health-cp/src/jobs/dicom-tenant-engine.ts'))?.[1], ARCHIVE_SCHEMA);
  assert.throws(() => q6ReportSql("1.2%' OR 1=1 --%"), /digits and dots/);
});

// ---- DICOM template + env -----------------------------------------------------------------------------------------------------------------

test('measureTemplate: the five parts + the four UIDs equal the STOW body built directly for those UIDs (a swapped splice order or a missing slot breaks it); the issuer is in the body', () => {
  const base = 1_700_000_000_000_000; const date = '20261221';
  const parts = measureTemplate({ date, patientId: 'SYN-PA', issuer: 'LOOMFAC-A', institution: 'FAC A' });
  const [study, series, sop] = [muid('2', base, 7), muid('3', base, 8), muid('1', base, 9)];
  const spliced = Buffer.concat([parts[0], Buffer.from(sop), parts[1], Buffer.from(sop), parts[2], Buffer.from(study), parts[3], Buffer.from(series), parts[4]]);
  const direct = stowBody(buildMeasureDicom({ study, series, sop, date, patientId: 'SYN-PA', issuer: 'LOOMFAC-A', institution: 'FAC A' }));
  assert.equal(spliced.equals(direct), true);
  assert.equal(study.length, 48); assert.match(study, /^1\.2\.826\.0\.1\.3680043\.10\.5555\.2\d{19}$/, 'no leading zero in the last component');
  assert.ok(direct.includes(Buffer.from('LOOMFAC-A')));
  const swapped = Buffer.concat([parts[0], Buffer.from(study), parts[1], Buffer.from(sop), parts[2], Buffer.from(sop), parts[3], Buffer.from(series), parts[4]]);
  assert.equal(swapped.equals(direct), false, 'splicing the study into a SOP slot must differ');
});

test('renderEnv: a single quote, a dollar, a backtick, a backslash or a newline in a value is refused (the shell sources env.sh); a normal value is single-quoted', () => {
  assert.equal(renderEnv({ T: MS_A, CT: 'multipart/related; type="application/dicom"; boundary=b' }), `T='${MS_A}'\nCT='multipart/related; type="application/dicom"; boundary=b'\n`);
  for (const bad of ["a'b", 'a$b', 'a`b', 'a\\b', 'a\nb']) assert.throws(() => renderEnv({ K: bad }), /cannot carry safely/, JSON.stringify(bad));
  assert.throws(() => renderEnv({ lower: 'x' }), /bad key/);
});

test('parseRejectCodes: a JSON array of rejection notes gives <value>%5E<scheme> codes; truncated JSON, an injection-shaped code and a non-array give none', () => {
  assert.deepEqual(parseRejectCodes('[{"codeValue":"113001","codingSchemeDesignator":"DCM"},{"codeValue":"113037","codingSchemeDesignator":"DCM"},{"codeValue":"a;b","codingSchemeDesignator":"DCM"}]'), ['113001%5EDCM', '113037%5EDCM']);
  assert.deepEqual(parseRejectCodes('[{"codeValue":"113001","codingSch'), []); assert.deepEqual(parseRejectCodes('{"x":1}'), []);
});

// ---- probe runner hooks: default behaviour unchanged ------------------------------------------------------------------------------------

const RCPT = ['--phase', 'probe', '--mode', 'receipt', '--cp-url', 'https://cp.example.test', '--stamp', 'dev01', '--tenant-a', 'dc-a-202612021200', '--tenant-b', 'dc-b-202612021200', '--aks-rg', 'rg-x', '--aks-name', 'aks-x', '--engine-job-a', `job-${'a'.repeat(32)}`];
const MSR = ['--phase', 'probe', '--mode', 'measure', '--cp-url', 'https://cp.example.test', '--stamp', 'dev01', '--tenant-a', MS_A, '--tenant-b', MS_B, '--aks-rg', 'rg-x', '--aks-name', 'aks-x', '--engine-job-a', `job-${'a'.repeat(32)}`];

test('default mode is unchanged: receipt and kill_criterion still validate, the receipt blob lister has NO measurement env lines, and the default create grant is Storage Blob Data Reader', async () => {
  assert.equal(validate(parseArgs(RCPT, { LHDS_CP_TOKEN: 't' })), null);
  assert.equal(validate(parseArgs(['--phase', 'probe', '--mode', 'kill_criterion', ...RCPT.slice(4), '--duration-min', '200'], { LHDS_CP_TOKEN: 't' })), null);
  const s = renderBlobListScript({ tenantA: 'dc-a-202612021200', sop: '1.2.3' });
  assert.match(s, /\{ name: PREFIX, value: '\$T\/' \}\n {12}- \{ name: SOP, value: '\$SOP' \}\n {10}securityContext/, 'PREFIX, SOP then securityContext: no LIST_* line may sit between');
  assert.equal(/LIST_(TRIES|PAUSE|META)/.test(s.split("cat > \"$TMP.sh\" <<'LISTEOF'")[0]), false, 'no measurement env in the receipt Job spec');
  const seen = [];
  const exec = async (_c, args) => { seen.push(args); return args[0] === 'account' ? { code: 0, stdout: '11111111-2222-4333-8444-555555555555\n', stderr: '' } : args[0] === 'resource' ? { code: 0, stdout: '/subscriptions/s/resourceGroups/r/providers/Microsoft.Storage/storageAccounts/acct1\n', stderr: '' } : { code: 0, stdout: '', stderr: '' }; };
  assert.equal((await grantBlobReader({}, { exec }, 'acct1')).ok, true);
  assert.equal(seen.find((a) => a[0] === 'role')[seen.find((a) => a[0] === 'role').indexOf('--role') + 1], BLOB_READER_ROLE, 'the default grant stays Reader');
  seen.length = 0; await grantBlobReader({}, { exec }, 'acct1', BLOB_CONTRIBUTOR_ROLE);
  assert.equal(seen.find((a) => a[0] === 'role')[seen.find((a) => a[0] === 'role').indexOf('--role') + 1], 'Storage Blob Data Contributor');
});

test('measure mode validates its tenants and inputs: dc- names, a budget of 4 or 121, a bad question list are refused with a reason; the exact ms- names pass', () => {
  assert.equal(validate(parseArgs(MSR, { LHDS_CP_TOKEN: 't' })), null);
  const dc = MSR.map((x) => (x === MS_A ? 'dc-a-202612021200' : x === MS_B ? 'dc-b-202612021200' : x));
  assert.match(validate(parseArgs(dc, { LHDS_CP_TOKEN: 't' })), /ms-a-<yyyymmddhhmm>/);
  for (const bad of ['4', '121', 'x']) assert.match(validate(parseArgs([...MSR, '--measure-budget-min', bad], { LHDS_CP_TOKEN: 't' })), /measure-budget-min/, bad);
  assert.equal(validate(parseArgs([...MSR, '--measure-budget-min', '5'], { LHDS_CP_TOKEN: 't' })), null);
  assert.match(validate(parseArgs([...MSR, '--questions', 'q8'], { LHDS_CP_TOKEN: 't' })), /questions/);
  assert.match(validate(parseArgs([...MSR, '--demo-tenant', 'Bad Name'], { LHDS_CP_TOKEN: 't' })), /demo-tenant/);
});

test('the blob lister adds LIST_TRIES/PAUSE/META and a custom prefix only when asked, and refuses a prefix with a quote', () => {
  const s = renderBlobListScript({ tenantA: MS_A, sop: '1.2.3', tries: 1, pause: 0, meta: true, prefix: `${MS_A}/2026/1.2.826` });
  assert.match(s, /name: LIST_TRIES, value: '1'/); assert.match(s, /name: LIST_PAUSE, value: '0'/); assert.match(s, /name: LIST_META, value: '1'/); assert.match(s, /name: PREFIX, value: 'ms-a-202612211200\/2026\/1\.2\.826'/);
  assert.throws(() => renderBlobListScript({ tenantA: MS_A, sop: '1.2.3', prefix: "x'y" }), /blob name set/);
  const parsed = parseReceiptLogs('PROBE blob name=t/2026/s/se/1.2\nPROBE blob meta=t/2026/s/se/1.2|Mon, 21 Dec 2026 12:00:05 GMT\nPROBE blob listed=1');
  assert.deepEqual(parsed.blob.meta, [{ name: 't/2026/s/se/1.2', created: 'Mon, 21 Dec 2026 12:00:05 GMT' }]);
});

// ---- in-cluster shell ---------------------------------------------------------------------------------------------------------------------

const SH = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' }).stdout?.trim() === 'ok';
const shTest = SH ? test : test.skip;
const HEALTH = new URL('scripts/measure/health/', ROOT);

shTest('shell syntax: lhds-measure.sh, lhds-measure-pgq.sh and the generated blob lister parse (sh -n)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-ms-sh-'));
  try {
    for (const f of ['lhds-measure.sh', 'lhds-measure-pgq.sh']) assert.equal(spawnSync('sh', ['-n', new URL(f, HEALTH).pathname.replace(/^\/([A-Za-z]:)/, '$1')], { encoding: 'utf8' }).status, 0, f);
    writeFileSync(join(dir, 'bl.sh'), renderBlobListScript({ tenantA: MS_A, sop: '1.2.3', tries: 1, pause: 0, meta: true }));
    const r = spawnSync('sh', ['-n', join(dir, 'bl.sh')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function shellRig(env, stubs) {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-ms-rig-')); const bin = join(dir, 'bin'); mkdirSync(bin);
  copyFileSync(new URL('lhds-measure.sh', HEALTH), join(dir, 'lhds-measure.sh'));
  for (const f of ['pgq.sh', 'hdrA', 'bloblist.sh']) writeFileSync(join(dir, f), '');
  for (const n of ['t1', 'ta', 'tb']) for (let i = 0; i < 5; i++) writeFileSync(join(dir, `${n}.p${i}`), `p${i}`);
  writeFileSync(join(dir, 'env.sh'), renderEnv({ T: MS_A, ARC: `dcm-${MS_A}`, GW: 'http://gw.invalid/x', NS: 'loom-health', AET: 'DCM4CHEE', SEL: 'app=x', REF: 'r', PFX: '1.2.826.0.1.3680043.10.5555.', CT: 'multipart/related', BASE: '1700000000000000', YEAR: '2026', CODE_REJECT: '113039%5EDCM', CODE_COMPARE: '113038%5EDCM', TOMORROW: '2026-12-22', DEMO_DB: 'lhds_demo', PGHOSTV: 'none', PGADMIN: 'none', PGIMG: 'none', PGSCOPE_ENC: 'x', NOPG: '1', ISS_A: 'LOOMFAC-A', ISS_B: 'LOOMFAC-B', PID_A: 'SYN-PA', ...env }));
  for (const [name, body] of Object.entries(stubs)) { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); }
  const run = (action) => spawnSync('sh', ['lhds-measure.sh', action], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  return { dir, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

shTest('lhds-measure.sh: refuses a non-synthetic tenant BEFORE any kubectl or curl call (marker file absent); the same stubs with an ms- tenant DO call kubectl (positive control)', () => {
  const marker = (d) => join(d, 'kubectl-called');
  const stub = (rig) => `echo called >> "${marker(rig)}"; exit 1`;
  const dir0 = mkdtempSync(join(tmpdir(), 'lhds-ms-m-')); rmSync(dir0, { recursive: true, force: true });
  let rig;
  try {
    rig = shellRig({ T: 'dc-a-202612010000' }, { kubectl: 'echo called >> "$MARKER"; exit 1', curl: 'echo called >> "$MARKER"; exit 1' });
    const mk = join(rig.dir, 'marker'); const env = { ...process.env };
    const run = (action) => spawnSync('sh', ['lhds-measure.sh', action], { cwd: rig.dir, encoding: 'utf8', env: { ...env, MARKER: mk, PATH: `${join(rig.dir, 'bin')}:${process.env.PATH}` } });
    for (const a of ['q1', 'q2', 'q4a', 'q5', 'q6load', 'cleanup']) {
      const r = run(a); assert.match(r.stdout, /MEASURE run refused=not_a_synthetic_ms_tenant/, `${a}: ${r.stdout}${r.stderr}`);
    }
    assert.equal(existsSync(mk), false, 'a refused action must not have called kubectl or curl (with the guard widened to *, it does)');
    void stub;
  } finally { rig?.done(); }
  try {
    rig = shellRig({}, { kubectl: 'echo called >> "$MARKER"; exit 1', curl: 'exit 1' });
    const mk = join(rig.dir, 'marker');
    const r = spawnSync('sh', ['lhds-measure.sh', 'q2list'], { cwd: rig.dir, encoding: 'utf8', env: { ...process.env, MARKER: mk, PATH: `${join(rig.dir, 'bin')}:${process.env.PATH}` } });
    assert.match(r.stdout, /MEASURE q2 list_status=port_forward_failed/); assert.equal(existsSync(mk), true, 'positive control: the ms- tenant reached kubectl');
  } finally { rig?.done(); }
});

shTest('lhds-measure.sh cleanup deletes ONLY by this run\'s label: a ConfigMap named like another tenant\'s (dcm-ms-clinic, dcm-ms-a-<other ts>) is never in a delete call and the script never lists ConfigMaps to glob them; every pgq ConfigMap is labelled with the run', () => {
  const rig = shellRig({}, { kubectl: 'echo "$*" >> "$KLOG"; case "$*" in "get configmap"*) printf "configmap/dcm-ms-clinic\\nconfigmap/dcm-ms-a-202601010000-q1setup\\n" ;; esac; exit 0' });
  try {
    const klog = join(rig.dir, 'klog');
    const run = (action) => spawnSync('sh', ['lhds-measure.sh', action], { cwd: rig.dir, encoding: 'utf8', env: { ...process.env, KLOG: klog, PATH: `${join(rig.dir, 'bin')}:${process.env.PATH}` } });
    run('cleanup');
    let log = readFileSync(klog, 'utf8');
    const dels = log.split('\n').filter((l) => /^delete /.test(l));
    assert.ok(dels.some((l) => l.includes(`-l loom.health/measure=true,loom.health/measure-run=${MS_A}`)), `the delete must select by this run's label: ${dels.join(' | ')}`);
    assert.equal(/dcm-ms-clinic|dcm-ms-a-2026/.test(log), false, 'another tenant\'s ConfigMap must never appear in any kubectl call (the glob loop printed and deleted it)');
    assert.equal(/^get configmap/m.test(log), false, 'cleanup must not list ConfigMaps to match by name');
    rmSync(klog); run('q7');
    log = readFileSync(klog, 'utf8');
    assert.match(log, new RegExp(`label configmap dcm-ms-q7 -n loom-health loom\\.health/measure=true loom\\.health/measure-run=${MS_A}`), 'the pgq ConfigMap must carry the run label (an unlabelled one is invisible to the label delete and leaks)');
  } finally { rig.done(); }
});

/** A curl stub: `body` is a sh `case "$url"` arm list that writes $out; the status line is 200 unless an arm sets $st. */
const curlStub = (body) => String.raw`out=''; prev=''; url=''; st=200; method=GET; w=0
for a in "$@"; do case "$prev" in -o) out=$a ;; -D) : > "$a" ;; -X) method=$a ;; -w) w=1 ;; esac; prev=$a; url=$a; done
case "$url" in
` + body + String.raw`
esac
[ -z "$URLLOG" ] || echo "$method $url" >> "$URLLOG"
[ "$w" = 0 ] || printf '%s 0.042' "$st"`;
const KUBE_POD = 'case "$*" in "get pods"*) printf archive-pod ;; "port-forward"*) : ;; esac; exit 0';
function runShell(action, env, stubs, procEnv = {}) {
  const rig = shellRig(env, stubs);
  try {
    const urlLog = join(rig.dir, 'urls');
    const r = spawnSync('sh', ['lhds-measure.sh', action], { cwd: rig.dir, encoding: 'utf8', env: { ...process.env, ...procEnv, URLLOG: urlLog, PATH: `${join(rig.dir, 'bin')}:${process.env.PATH}` } });
    return { ...parseMeasureLogs(r.stdout), out: r.stdout + r.stderr, urls: existsSync(urlLog) ? readFileSync(urlLog, 'utf8') : '' };
  } finally { rig.done(); }
}

shTest('lhds-measure.sh q5: the two stored UIDs are looked for in every answer, among other studies; issuer A also returning another study flips the decision', () => {
  const curl = curlStub(String.raw`  *\?PatientID=*) echo '[]' > "$out" ;;
  *IssuerOfPatientID=LOOMFAC-A) if [ "$TWO" = 1 ]; then echo "[$A,$X]" > "$out"; else echo "[$A]" > "$out"; fi ;;
  *IssuerOfPatientID=LOOMFAC-B) echo "[$B]" > "$out" ;;
  *NOSUCH*) echo '[]' > "$out" ;;
  *studies\?limit=*) echo "[$X,$A,$B]" > "$out" ;;
  *) : > "$out" ;;`);
  const study = (k) => `{"0020000D":{"Value":["1.2.826.0.1.3680043.10.5555.2${String(1700000000000000n + BigInt(k)).padStart(19, '0')}"]}}`;
  for (const [two, want] of [['0', /feasible as a QUERY filter/], ['1', /did NOT behave as an exact partition key/]]) {
    const r = runShell('q5', {}, { curl }, { TWO: two, A: study(4000), B: study(4010), X: study(1000) });
    const f = r.facts.q5;
    assert.equal(f.qido_all, '3', r.out); assert.equal(f.qido_all_has_a, '1'); assert.equal(f.qido_all_has_b, '1');
    assert.equal(f.qido_issuer_a_has_b, '0'); assert.equal(f.qido_issuer_b_has_b, '1');
    assert.match(decideQ5(f).decision, want, r.out);
  }
});

shTest('lhds-measure.sh q3a/q3b: rejects use CODE_REJECT on the level studies and CODE_COMPARE on their own; KOS rows are counted; a 403 study delete carries the archive reason', () => {
  const rows = '[{"00080016":{"Value":["1.2.840.10008.5.1.4.1.1.7"]},"00080018":{}},{"00080016":{"Value":["1.2.840.10008.5.1.4.1.1.88.59"]},"00080018":{}}]';
  const curl = curlStub(String.raw`  */reject/*) : > "$out" ;;
  */instances) echo "$ROWS" > "$out" ;;
  *) if [ "$method" = DELETE ]; then st=403; echo '{"errorMessage":"study has not rejected instances"}' > "$out"; fi ;;`);
  const a = runShell('q3a', {}, { curl, kubectl: KUBE_POD }, { ROWS: rows });
  assert.equal(a.facts.q3.lvl_instance_inst_after, '2', a.out); assert.equal(a.facts.q3.lvl_instance_cuid_after, '2'); assert.equal(a.facts.q3.lvl_instance_kos_after, '1'); assert.equal(a.facts.q3.cmp_study_kos_after, '1');
  const rejects = a.urls.split('\n').filter((l) => l.includes('/reject/'));
  assert.deepEqual(rejects.map((l) => l.split('/reject/')[1]), ['113039%5EDCM', '113038%5EDCM', '113039%5EDCM', '113038%5EDCM', '113039%5EDCM', '113038%5EDCM']);
  assert.equal(new Set(rejects.map((l) => /studies\/([0-9.]+)/.exec(l)[1])).size, 6, 'the comparison rejects must not touch the level studies');
  const b = runShell('q3b', {}, { curl, kubectl: KUBE_POD }, { ROWS: rows });
  assert.equal(b.facts.q3.lvl_series_hard, '403', b.out); assert.match(b.facts.q3.lvl_series_hard_body, /study has not rejected instances/);
});

shTest('lhds-measure.sh q6rej: N rejects of consecutive studies, timed in ms; a failed one is counted, reported with its status and not timed', () => {
  const curl = curlStub(String.raw`  *00012062/reject/*) st=409 ;;
  *) : ;;`);
  const r = runShell('q6rej', { MODE: 'tr', N: '3', FIRST: '2060' }, { curl, kubectl: KUBE_POD });
  const ks = r.urls.split('\n').filter((l) => l.startsWith('POST ')).map((l) => /studies\/[0-9.]*?(\d{5})\/reject\/113039%5EDCM$/.exec(l)?.[1]);
  assert.deepEqual(ks, ['12060', '12061', '12062'], r.urls);
  assert.equal(r.facts.q6.rej_ok_tr, '2', r.out); assert.equal(r.facts.q6.rej_fail_tr, '1'); assert.equal(r.facts.q6.rejtimes_tr, '42,42,'); assert.equal(r.facts.q6.rej_status_tr, '409');
});

// ---- the runner ---------------------------------------------------------------------------------------------------------------------------

const PGIMG = `acr.example.test/pg@sha256:${'a'.repeat(64)}`;
const DEFAULT_LOGS = {
  prep: 'MEASURE run tool_curl=yes\nMEASURE run archive_deployment=present\nMEASURE run pg_target=resolved',
  q2list: 'MEASURE q2 list_status=200\nMEASURE q2 list_body=[{"codeValue":"113038","codingSchemeDesignator":"DCM"},{"codeValue":"113039","codingSchemeDesignator":"DCM"}]',
  q1: Object.entries(Q1_OK).map(([k, v]) => `MEASURE q1 ${k}=${v}`).join('\n'),
  q2: [1, 2].flatMap((i) => ['stow=200', 'qido_before=1', 'reject=204', 'qido_after=0', 'wado_after=404'].map((l) => `MEASURE q2 c${i}_${l}`)).concat('PROBE blob listed=1').join('\n'),
  q3a: (env) => [...Object.entries(q3all(0)).flatMap(([l], i) => Object.entries(q3lvl(l, 3 - i, 1)).filter(([k]) => !/_hard$|_inst_hard$/.test(k)).map(([k, v]) => `MEASURE q3 ${k}=${v}`)), blobLines(env, [2010, 2020, 2030], 3)].join('\n'),
  q3b: (env) => [...['instance', 'series', 'study'].flatMap((l) => [`MEASURE q3 lvl_${l}_hard=204`, `MEASURE q3 lvl_${l}_inst_hard=0`]), blobLines(env, [2010, 2020, 2030], 3), 'PROBE phase=after_wait', blobLines(env, [], 0)].join('\n'),
  q4a: (env) => ['MEASURE q4 stow=200', `PROBE blob name=${env.T}/2026/s/se/${muid('1', Number(env.BASE), 3000)}`, 'PROBE blob listed=1'].join('\n'),
  q4b: 'MEASURE q4 tier_before=hot\nMEASURE q4 wado_baseline=200\nMEASURE q4 tier_set_status=200\nMEASURE q4 tier_after=archive\nMEASURE q4 wado_status=409\nMEASURE q4 wado_headers=HTTP/1.1 409\nMEASURE q4 wado_body=BlobArchived\nMEASURE q4 rehydrate_status=202\nMEASURE q4 archive_status_after_rehydrate=rehydrate-pending-to-hot',
  q5: Object.entries(Q5_OK).map(([k, v]) => `MEASURE q5 ${k}=${v}`).join('\n'),
  q6ports: 'MEASURE q6 svc_ports=http:8080,hl7:2575,\nMEASURE q6 np_ingress_ports=8080,',
  q6setup: 'MEASURE q6 triggers_created=4', q6role: 'MEASURE q6 role_insert=ok', q6conc: 'MEASURE q6 conc_n=20\nMEASURE q6 conc_ok=20',
  q6report: 'MEASURE q6 track_commit_ts=off\nMEASURE q6 outbox_instance_inserts=1151\nMEASURE q6 outbox_instance_note_inserts=30\nMEASURE q6 outbox_rejected_instance_inserts=30\nMEASURE q6 at_vs_seq_inversions=0\nPROBE blob listed=0',
  q7: 'MEASURE q7 outbox_table=present\nMEASURE q7 outbox_rows=0',
  cleanup: 'MEASURE run cleanup=ok\nMEASURE q1 drop_remaining=0\nMEASURE q6 drop_remaining=0',
};
/** PROBE blob name lines for the three instances (k, k+1, k+2) of each study base listed, then the listing footer. */
const blobLines = (env, bases, perStudy) => [...bases.flatMap((k) => Array.from({ length: perStudy }, (_, j) => `PROBE blob name=${env.T}/2026/s/se/${muid('1', Number(env.BASE), k + j)}`)), `PROBE blob listed=${bases.length * perStudy}`].join('\n');
const envOf = (cwd) => Object.fromEntries(readFileSync(join(cwd, 'env.sh'), 'utf8').split('\n').filter(Boolean).map((l) => /^(\w+)='(.*)'$/.exec(l).slice(1, 3)));

function world(over = {}) {
  const actions = []; const patched = []; const envs = []; const out = [];
  const dir = mkdtempSync(join(tmpdir(), 'lhds-ms-world-'));
  const logsFor = { ...DEFAULT_LOGS, ...(over.logs ?? {}) };
  const exec = async (_c, args, opts = {}) => {
    if (args[0] === 'aks' && args[2] === 'invoke') {
      const action = /^sh lhds-measure\.sh (\w+)$/.exec(args[args.indexOf('--command') + 1])[1];
      actions.push(action); const env = envOf(opts.cwd); envs.push({ action, env });
      const h = logsFor[action];
      if (h === 'throw') throw new Error('stub: aks invoke blew up');
      let logs = typeof h === 'function' ? h(env) : h ?? '';
      if (action === 'q6load') {
        const n = Number(env.N); const t = env.MODE === 'nt' ? 10 : 25;
        const lines = []; for (let i = 0; i < n; i += 150) lines.push(`MEASURE q6 times_${env.MODE}_${env.SIZE}=${Array.from({ length: Math.min(150, n - i) }, () => t).join(',')},`);
        logs = [...lines, `MEASURE q6 done_${env.MODE}_${env.SIZE}=${n}`, `MEASURE q6 fail_${env.MODE}_${env.SIZE}=0`, `MEASURE q6 unauth_${env.MODE}_${env.SIZE}=0`].join('\n');
      }
      if (action === 'q6rej') {
        const m = env.MODE; const n = Number(env.N);
        logs = `MEASURE q6 rejtimes_${m}=${Array.from({ length: n }, () => (m === 'nt' ? 40 : 60)).join(',')},\nMEASURE q6 rej_ok_${m}=${n}\nMEASURE q6 rej_fail_${m}=0`;
      }
      return { code: 0, stdout: JSON.stringify({ provisioningState: 'Succeeded', exitCode: 0, logs }), stderr: '' };
    }
    if (args[0] === 'deployment') return over.pgFails ? { code: 1, stdout: '', stderr: 'denied' } : { code: 0, stdout: JSON.stringify({ pg: 'psql-x.postgres.database.azure.com', adm: 'id-lhds-pg-admin' }), stderr: '' };
    if (args[0] === 'containerapp') return { code: 0, stdout: `${PGIMG}\n`, stderr: '' };
    if (args[0] === 'account' && args[1] === 'get-access-token') return { code: 0, stdout: args.includes('https://storage.azure.com/') ? 'storage-bearer-value\n' : 'cp-bearer-value\n', stderr: '' };
    if (args[0] === 'resource' && args[1] === 'list') return { code: 0, stdout: '/subscriptions/11111111-2222-4333-8444-555555555555/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/stpix1\n', stderr: '' };
    if (args[0] === 'resource' && args[1] === 'show') return { code: 0, stdout: args.includes('--api-version') ? JSON.stringify({ versioning: false, retention: true, days: 7 }) : JSON.stringify({ kind: 'StorageV2', sku: 'Standard_LRS', tier: 'Hot' }), stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected az call' };
  };
  let n = 0;
  const mintToken = async (a) => ({ accessToken: `tok-${a.tenant}-${n++}`, clientId: `fc-${a.tenant}-${n}`, scope: '', expiresIn: 300, claims: { decoded: true, tenantOk: true, issOk: true, expOk: true, aud: 'x' } });
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (init.method === 'PATCH') { patched.push(u.split('/').pop()); return new Response(JSON.stringify({ data: { status: 'disabled' } }), { status: 200 }); }
    if (u.includes('/api/health/jobs/')) return new Response(JSON.stringify({ data: { receipts: [{ step: 'manifest.readback', detail: 'account=stpix1 container=pixel' }] } }), { status: 200 });
    if (u.endsWith('/fhir/metadata')) return new Response(JSON.stringify({ resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  const c = { ...parseArgs([...MSR, '--cp-audience', 'api://cp', '--public-base', 'https://stamp.example.test', '--measure-budget-min', '6', '--results-dir', join(dir, 'results'), ...(over.args ?? [])], { LHDS_CP_TOKEN: 'cp-bearer-value' }) };
  const deps = { exec, mintToken, fetchImpl, now: () => 1_766_318_400_000, sleep: async () => {}, q3WaitMs: 0, tmpRoot: dir, out: (s) => out.push(String(s).replace(/^lhds-dicom-probe: /, '')) };
  return { c, deps, actions, patched, envs, out, dir, results: () => Object.fromEntries(readdirSync(join(dir, 'results')).filter((f) => /^q\d\.json$/.test(f)).map((f) => [f.slice(0, 2), JSON.parse(readFileSync(join(dir, 'results', f), 'utf8'))])), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('phaseMeasure end to end (fake az, fake control plane): every question writes its file, statuses follow the logs, cleanup is the LAST invoke, every minted client is disabled, and no result holds a GUID, the bearer or the PG host', async () => {
  const w = world();
  try {
    const code = await phaseMeasure(w.c, w.deps);
    const r = w.results();
    assert.deepEqual(Object.keys(r).sort(), ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
    assert.equal(r.q1.status, 'ANSWERED', w.out.join('\n')); assert.equal(r.q2.status, 'ANSWERED'); assert.equal(r.q5.status, 'PARTIAL'); assert.equal(r.q6.status, 'ANSWERED'); assert.match(r.q6.decision, /^C_FEASIBLE/);
    assert.equal(r.q7.facts.outbox.ok, true);
    assert.equal(w.actions.at(-1), 'cleanup', 'cleanup runs last'); assert.equal(w.actions[0], 'prep');
    assert.equal(code, 2, 'Q5/Q7 are PARTIAL, so the run exits 2 (measured, not defective)');
    const minted = w.out.filter((l) => /^cleanup client fc-/.test(l)).length;
    assert.ok(minted >= 10 && w.patched.length === minted, `every minted client is disabled (${minted} minted, ${w.patched.length} PATCHed)`);
    const all = readdirSync(join(w.dir, 'results')).map((f) => readFileSync(join(w.dir, 'results', f), 'utf8')).join('\n') + w.out.join('\n');
    for (const bad of ['cp-bearer-value', 'storage-bearer-value', 'psql-x.postgres', '11111111-2222-4333']) assert.equal(all.includes(bad), false, `${bad} leaked`);
    // Q6 cells: 6 cells x chunks, every chunk carries a fresh env.sh with the synthetic tenant
    assert.ok(w.envs.filter((e) => e.action === 'q6load').length >= 6);
    assert.ok(w.envs.every((e) => e.env.T === MS_A), 'every in-cluster invoke targets the synthetic tenant');
    assert.equal(r.q6.facts.latency.cells.tr_1000.p95, 25);
    assert.equal(r.q6.facts.rejectLatency.ratioP95, 1.5);
    assert.deepEqual(w.envs.filter((e) => e.action === 'q6rej').map((e) => `${e.env.MODE}:${e.env.FIRST}:${e.env.N}:${e.env.CODE_REJECT}`), ['nt:60:30:113039%5EDCM', 'tr:2060:30:113039%5EDCM']);
    assert.ok(w.actions.indexOf('q6setup') > w.actions.indexOf('q6rej'), 'the trigger-off rejects run before the triggers exist');
    for (const a of ['q1', 'q3a']) assert.deepEqual([w.envs.find((e) => e.action === a).env.CODE_REJECT, w.envs.find((e) => e.action === a).env.CODE_COMPARE], ['113039%5EDCM', '113038%5EDCM'], a);
    assert.match(readFileSync(join(w.dir, 'results', 'summary.md'), 'utf8'), /Measured, \d questions partial, 0 unmeasured/);
  } finally { w.done(); }
});

test('phaseMeasure: an archive list without 113039 leaves Q1 and Q3 UNMEASURED without running them, and Q6 runs its STOW load with no reject', async () => {
  const w = world({ logs: { q2list: 'MEASURE q2 list_status=200\nMEASURE q2 list_body=[{"codeValue":"113038","codingSchemeDesignator":"DCM"}]' }, args: ['--questions', 'q1,q3,q6'] });
  try {
    await phaseMeasure(w.c, w.deps);
    const r = w.results();
    for (const q of ['q1', 'q3']) { assert.equal(r[q].status, 'UNKNOWN', q); assert.match(r[q].reason, /UNMEASURED: 113039\^DCM is not in the archive's reject list/); }
    assert.equal(w.actions.some((a) => ['q1', 'q3a', 'q6rej'].includes(a)), false, w.actions.join(','));
    assert.ok(w.actions.includes('q6load')); assert.equal(r.q6.status, 'PARTIAL');
  } finally { w.done(); }
});

test('phaseMeasure: a throwing question is UNKNOWN with the reason, the remaining questions still run, and cleanup still runs (with cleanup skipped on failure the last invoke is not "cleanup")', async () => {
  const w = world({ logs: { q1: 'throw' } });
  try {
    await phaseMeasure(w.c, w.deps);
    const r = w.results();
    assert.equal(r.q1.status, 'UNKNOWN'); assert.match(r.q1.reason, /threw Error: stub: aks invoke blew up/);
    assert.equal(r.q2.status, 'ANSWERED', 'the next question must not be lost to the earlier throw');
    assert.equal(w.actions.at(-1), 'cleanup');
    assert.equal(w.patched.length > 0, true);
  } finally { w.done(); }
});

test('phaseMeasure: a failing prep aborts, every selected question reports UNKNOWN naming the abort, cleanup still runs, clients are disabled and the exit code is 1', async () => {
  const w = world({ logs: { prep: 'throw' } });
  try {
    const code = await phaseMeasure(w.c, w.deps);
    const r = w.results();
    assert.equal(Object.keys(r).length, 7, 'result files are written even when the session aborted');
    assert.ok(Object.values(r).every((x) => x.status === 'UNKNOWN' && /session aborted before this question ran/.test(x.reason)), JSON.stringify(Object.values(r).map((x) => x.reason)));
    assert.deepEqual(w.actions, ['prep', 'cleanup'], 'cleanup runs after a failed prep');
    assert.equal(code, 1);
    assert.equal(w.patched.length > 0, true);
  } finally { w.done(); }
});

test('phaseMeasure: scratch objects still present after cleanup (drop_remaining=2) or a cleanup that is not "ok" turns a clean run into exit 1', async () => {
  const w = world({ logs: { cleanup: 'MEASURE run cleanup=ok\nMEASURE q1 drop_remaining=2\nMEASURE q6 drop_remaining=0' } });
  try { assert.equal(await phaseMeasure(w.c, w.deps), 1, w.out.join('\n')); assert.ok(w.out.some((l) => /scratch triggers\/tables remaining=2\+0/.test(l))); } finally { w.done(); }
  const p = world({ logs: { cleanup: 'MEASURE run cleanup=partial' } });
  try { assert.equal(await phaseMeasure(p.c, p.deps), 1); } finally { p.done(); }
});

test('phaseMeasure: without a resolvable PostgreSQL target Q1/Q6 report UNKNOWN with the cause, the questions that need no SQL still answer, and cleanup passes the NOPG flag (no scratch object can exist)', async () => {
  const w = world({ pgFails: true, args: ['--questions', 'q1,q5,q6'] });
  try {
    await phaseMeasure(w.c, w.deps);
    const r = w.results();
    assert.equal(r.q1.status, 'UNKNOWN'); assert.match(r.q1.reason, /no PostgreSQL target: could not read the stamp deployment/);
    assert.equal(r.q6.status, 'UNKNOWN'); assert.equal(r.q5.status, 'PARTIAL');
    assert.deepEqual(Object.keys(r).sort(), ['q1', 'q5', 'q6'], 'only the selected questions');
    assert.equal(w.envs.find((e) => e.action === 'cleanup').env.NOPG, '1');
    assert.ok(!w.actions.includes('q1') && !w.actions.includes('q6setup'), 'no SQL step is attempted without a target');
  } finally { w.done(); }
});

test('phaseMeasure Q6 budget: the six cells share measure-budget-min and a cell stops at its share (a clock that never advances still completes; a clock past the share skips the cell and names it)', async () => {
  const w = world({ args: ['--questions', 'q6'] });
  try {
    let t = 1_766_318_400_000;
    w.deps.now = () => t;
    const orig = w.deps.exec;
    w.deps.exec = async (c, args, o) => { const r = await orig(c, args, o); if (args[0] === 'aks') t += 20 * 60_000; return r; };
    await phaseMeasure(w.c, w.deps);
    const q6 = w.results().q6;
    const cells = q6.facts.latency.cells;
    assert.equal(cells.nt_1000.attempted, 400, `a 6 minute budget (1 minute per cell) with 20 minutes per invoke stops the 1000-instance cell after its first 400-instance chunk: ${JSON.stringify(cells)}`);
    assert.equal(cells.nt_1000.complete, false); assert.equal(cells.nt_100.complete, true);
    assert.notEqual(q6.status, 'ANSWERED', 'a cell that measured 400 of 1000 instances must not let Q6 claim ANSWERED');
    assert.match(q6.reason, /cell nt_1000: 400 of 1000 instances attempted/);
    assert.equal(q6.facts.latency.ratioP95[1000], undefined, 'no overhead ratio is published for a cell that stopped early');
  } finally { w.done(); }
});

test('discoverPg: refuses an output that is not an FQDN / identity name and an image that is not digest-pinned (a tag-only image is the CP-unpinned case); never returns the host in a note', async () => {
  const mk = (pg, adm, image) => async (_c, args) => (args[0] === 'deployment' ? { code: 0, stdout: JSON.stringify({ pg, adm }), stderr: '' } : { code: 0, stdout: `${image}\n`, stderr: '' });
  const c = { aksRg: 'rg', stamp: 'dev01', aksSub: '' };
  assert.equal((await discoverPg(c, { exec: mk('psql-x.postgres.database.azure.com', 'id-admin', PGIMG) })).ok, true);
  assert.equal((await discoverPg(c, { exec: mk('not a host', 'id-admin', PGIMG) })).ok, false);
  const tag = await discoverPg(c, { exec: mk('psql-x.postgres.database.azure.com', 'id-admin', 'acr.example.test/pg:16') });
  assert.equal(tag.ok, false); assert.match(tag.note, /digest-pinned/); assert.equal(tag.note.includes('postgres.database'), false);
});

// ---- workflow -----------------------------------------------------------------------------------------------------------------------------

test('workflow: mode measure exists with its inputs; synthetic tenants are ms- only in measure mode; the probe job timeout covers 240 min only for measure; cleanup stays always() and results are uploaded always()', () => {
  const y = src('.github/workflows/lhds-dicom-probe.yml');
  assert.match(y, /options: \[receipt, kill_criterion, measure\]/); assert.match(y, /default: receipt/);
  assert.match(y, /if \[ "\$MODE" = measure \]; then[\s\S]*?TP=ms[\s\S]*?else[\s\S]*?TP=dc/, 'the tenant prefix is dc unless the mode is measure');
  assert.match(y, /timeout-minutes: \$\{\{ inputs\.mode == 'kill_criterion' && 350 \|\| inputs\.mode == 'measure' && 240 \|\| 60 \}\}/);
  assert.match(y, /cleanup:[\s\S]*?if: always\(\) && needs\.create\.result != 'skipped'/);
  assert.match(y, /name: Upload the measurement results\n\s+if: always\(\) && inputs\.mode == 'measure'/);
  assert.match(y, /--phase create --mode "\$MODE"/);
  assert.equal(/measure[^\n]*dispatch|workflow_run|schedule:/.test(y.split('permissions:')[0].replace(/^#.*$/gm, '')), false, 'dispatch-only: no schedule or workflow_run trigger was added');
  assert.match(y, /Bearer|--results-dir "\$\{RUNNER_TEMP\}\/lhds-measure-results"/);
});

test('workflow: the receipt path keeps its exact node arguments (the measure arguments are appended through an array that is empty for receipt and kill_criterion)', () => {
  const y = src('.github/workflows/lhds-dicom-probe.yml');
  assert.match(y, /--retry-s "\$RETRY_S" --duration-min "\$DURATION_MIN" --blob-grant-note "\$\{BLOB_GRANT_NOTE:-\}" \$\{MEASURE_ARGS\[@\]\+"\$\{MEASURE_ARGS\[@\]\}"\} \| tee -a "\$GITHUB_STEP_SUMMARY"/);
  assert.match(y, /MEASURE_ARGS=\(\)\n\s+if \[ "\$MODE" = measure \]; then MEASURE_ARGS=\(/);
});
