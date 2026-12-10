/**
 * Self-test for scripts/measure/health/lhds-dicom-probe-run.mjs (#5555, LHDS W3-4): the verdict logic of the DICOM receipt and of the ADR-002
 * kill-criterion run. Every test names the value that would break it. Nothing here touches a cluster.
 *
 * Mutation record (sandbox copy of the runner, never the tracked tree; see the PR body): flipping `>= REQUIRED_EXPIRIES` to `>`, deleting the
 * restartCount comparison, and swapping the two SOP UID splice points each turned the tests named below RED. Kill run 47982744625 follow-up: reverting
 * the load UID to `$PFX$(printf '%020d' ...)` turned 'load.sh SOP UID' RED, and deleting the fail-fast abort line turned 'load.sh fail-fast' RED.
 * Review round: the old last-3-digit-word status parse turned 'load.sh status parse' RED; `if (false)` for the early stop turned 'phaseKill stops waiting' RED.
 * Kill run 48228606096 follow-up: putting `wget --post-file` back (stub models BusyBox's strlen() send) turned 'load.sh sends the WHOLE binary STOW body'
 * RED at 63 of 705 bytes. The wget status-parse test was retired with wget; 'load.sh status from curl %{http_code}' replaces it.
 * #5675: `|| rc=$?` back to `|| true` (no exit code recorded) turned 'load.sh records curl's exit code' RED; deleting the per-re-mint
 * `refreshS = cadN.refreshS` turned 'phaseKill re-derives the cadence' RED; `if (false) throw` for the mid-run unknown ttl turned 'BEFORE any success' RED.
 *
 * Run: node --test scripts/ci/__tests__/lhds-dicom-probe.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOUNDARY, MAX_DURATION_MIN, MIN_DURATION_MIN, REQUIRED_EXPIRIES, SOP_UID_LEN, TOKEN_LIFE_S, archivePodSelector, buildDicom, gatewayBase, gatewayName,
  judgeBlobs, judgeKill, judgeReceipt, overallCode, parseArgs, parseKillLogs, parseReceiptLogs, refresherName, renderKillScript, renderLoadScript,
  renderReceiptScript, renderBlobListScript, blobListJobShell, wadoFailNote, sopUid, sha256, stowBody, stowTemplate, validate, mintBoth, dicomResource, resolvePublicBase, grantBlobReader,
} from '../../measure/health/lhds-dicom-probe-run.mjs';

const ROOT = new URL('../../../', import.meta.url);
const src = (p) => readFileSync(new URL(p, ROOT), 'utf8');
const T = 'dc-a-202612021200';
const STUDY = '2.25.111'; const SERIES = '2.25.222'; const SOP = sopUid(42);
const EXPECTED = 'a'.repeat(64);

// ---- the DICOM fixture -----------------------------------------------------------------------------------------------

test('buildDicom: Part-10 magic at byte 128, the three UIDs present, no PHI-shaped name beyond the synthetic one', () => {
  const d = buildDicom({ study: STUDY, series: SERIES, sop: SOP, date: '20261202' });
  assert.equal(d.subarray(128, 132).toString('latin1'), 'DICM', 'a file without DICM at 128 is not a Part-10 instance and the archive would reject it');
  for (const u of [STUDY, SERIES]) assert.equal(d.indexOf(Buffer.from(u)) > 0, true, `${u} must appear in the dataset`);
  assert.equal(d.indexOf(Buffer.from(SOP), 0) >= 0 && d.indexOf(Buffer.from(SOP), d.indexOf(Buffer.from(SOP)) + 1) > 0, true, 'the SOP UID must appear twice: file meta (0002,0003) and dataset (0008,0018)');
  assert.match(d.toString('latin1'), /PROBE\^SYNTHETIC/);
});

test('stowTemplate: p0 + uid + p1 + uid + p2 equals the STOW body built directly for that uid (a swapped splice point or a third occurrence breaks it)', () => {
  const tpl = stowTemplate({ study: STUDY, series: SERIES, date: '20261202' });
  const uid = `${tpl.prefix}${'7'.repeat(20)}`;
  assert.equal(uid.length, SOP_UID_LEN, 'a fixed-length uid is what keeps the group length and element lengths valid');
  const spliced = Buffer.concat([tpl.p0, Buffer.from(uid), tpl.p1, Buffer.from(uid), tpl.p2]);
  const direct = stowBody(buildDicom({ study: STUDY, series: SERIES, sop: uid, date: '20261202' }));
  assert.equal(sha256(spliced), sha256(direct), 'the spliced body must be byte-identical to a directly built one');
  assert.notEqual(tpl.p1.length, 0, 'the middle part holds the rest of the file meta and the start of the dataset');
});

test('stowBody: closes with the delimiter the WADO hash extraction assumes (CRLF, --boundary--, CRLF)', () => {
  const b = stowBody(Buffer.from('x'));
  assert.equal(b.subarray(b.length - (BOUNDARY.length + 8)).toString('latin1'), `\r\n--${BOUNDARY}--\r\n`);
});

// ---- contract drift: names lifted from the control plane source -------------------------------------------------------------

test('names match apps/loom-health-cp dicomNames (archive dcm-<t>, refresher dcm-<t>-ref); the gateway name is the contract in the work brief', () => {
  const s = src('apps/loom-health-cp/src/jobs/dicom-tenant-engine.ts');
  assert.match(s, /const archive = `dcm-\$\{tenantId\}`;/, 'the archive naming changed: update archiveName in the runner');
  assert.match(s, /refresher: `\$\{archive\}-ref`/);
  assert.equal(refresherName(T), `dcm-${T}-ref`);
  assert.equal(gatewayName(T), `dcm-${T}-gw`);
  assert.equal(gatewayBase(T), `http://dcm-${T}-gw.loom-health.svc.cluster.local:8080/${T}/dicomweb/v1`);
  assert.match(s, /export const TENANT_LABEL = 'loom\.health\/tenant'/);
  assert.equal(archivePodSelector(T), `app=dcm-${T},loom.health/tenant=${T}`);
});

// ---- receipt verdicts -------------------------------------------------------------------------------------------------

const good = () => ({
  steps: {
    ds_count: { status: 200 }, stow: { status: 200 }, wado: { status: 200, bytes: 900, shas: ['b'.repeat(64), EXPECTED] },
    qido_a: { status: 200, rows: 1 }, x_qido: { status: 403, rows: 0 }, x_study: { status: 403 }, notok: { status: 401 },
  },
  tools: {}, dslog: { matched: 4 }, tries: 1,
});
const verdicts = (p) => Object.fromEntries(judgeReceipt(p, { expectedSha: EXPECTED }).map((r) => [r.step, r]));

test('receipt: the all-good fixture passes every step (positive control for every FAIL below)', () => {
  const v = verdicts(good());
  for (const k of ['ds_count', 'stow', 'wado_hash', 'qido_a', 'x_qido', 'x_study', 'notok', 'tokens']) assert.equal(v[k].verdict, 'pass', `${k}: ${v[k].note}`);
});

test('receipt ds_count (QIDO /studies?limit=1): 502 and 404 FAIL naming the status (404 is what the nonexistent /instances/count route returned); 000 is unmeasured; 204 passes', () => {
  const p = good(); p.steps.ds_count = { status: 502 };
  assert.equal(verdicts(p).ds_count.verdict, 'fail'); assert.match(verdicts(p).ds_count.note, /got 502/);
  p.steps.ds_count = { status: 0 }; assert.equal(verdicts(p).ds_count.verdict, 'unmeasured');
  p.steps.ds_count = { status: 404 }; assert.equal(verdicts(p).ds_count.verdict, 'fail'); assert.match(verdicts(p).ds_count.note, /got 404/);
  p.steps.ds_count = { status: 204 }; assert.equal(verdicts(p).ds_count.verdict, 'pass');
});

test('receipt wado_hash: a differing hash FAILs and the note carries BOTH the sent and the returned hash (the value that breaks it)', () => {
  const p = good(); p.steps.wado.shas = ['c'.repeat(64), 'd'.repeat(64)];
  const r = verdicts(p).wado_hash;
  assert.equal(r.verdict, 'fail');
  assert.ok(r.note.includes(EXPECTED), 'must name the sent hash');
  assert.ok(r.note.includes('c'.repeat(64)) && r.note.includes('d'.repeat(64)), 'must name every returned hash');
});

test('receipt wado_hash: no hash computed is unmeasured, never a pass', () => {
  const p = good(); p.steps.wado.shas = [];
  assert.equal(verdicts(p).wado_hash.verdict, 'unmeasured');
});

test('receipt wado_hash: not evaluated when the STOW failed (503 would otherwise read as a hash failure)', () => {
  const p = good(); p.steps.stow = { status: 415 };
  const v = verdicts(p);
  assert.equal(v.stow.verdict, 'fail'); assert.match(v.stow.note, /got 415/);
  assert.equal(v.wado_hash.verdict, 'unmeasured');
});

test('receipt x_qido: B seeing 1 row is a LEAK even with status 200; 200 with 0 rows passes; 403 passes; the control gates both', () => {
  const p = good(); p.steps.x_qido = { status: 200, rows: 1 };
  assert.equal(verdicts(p).x_qido.verdict, 'fail'); assert.match(verdicts(p).x_qido.note, /LEAK.*1 study row/);
  p.steps.x_qido = { status: 200, rows: 0 }; assert.equal(verdicts(p).x_qido.verdict, 'pass');
  p.steps.x_qido = { status: 500, rows: 0 }; assert.equal(verdicts(p).x_qido.verdict, 'fail');
  p.steps.x_qido = { status: 403, rows: 0 }; p.steps.qido_a = { status: 200, rows: 0 };
  assert.equal(verdicts(p).qido_a.verdict, 'fail');
  assert.equal(verdicts(p).x_qido.verdict, 'unmeasured', 'a 403 from a gateway whose own control returned 0 rows proves nothing');
});

test('receipt x_study: 200 is a LEAK; 404 is a FAIL (expected 403, per the contract); 403 passes only after the WADO control passed', () => {
  const p = good(); p.steps.x_study = { status: 200 };
  assert.match(verdicts(p).x_study.note, /LEAK/); assert.equal(verdicts(p).x_study.verdict, 'fail');
  p.steps.x_study = { status: 404 }; assert.equal(verdicts(p).x_study.verdict, 'fail');
  p.steps.x_study = { status: 403 }; p.steps.wado = { status: 404, shas: [] };
  assert.equal(verdicts(p).x_study.verdict, 'unmeasured');
});

test('receipt notok / tokens: a tokenless 200 FAILs; an authenticated 401 anywhere FAILs the tokens step naming the step', () => {
  const p = good(); p.steps.notok = { status: 200 };
  assert.match(verdicts(p).notok.note, /WITHOUT a token was admitted/); assert.equal(verdicts(p).notok.verdict, 'fail');
  const q = good(); q.steps.qido_a = { status: 401, rows: 0 };
  assert.equal(verdicts(q).tokens.verdict, 'fail'); assert.match(verdicts(q).tokens.note, /qido_a=401/);
  const r = good(); r.steps.wado = { status: 403, shas: [] };
  assert.match(verdicts(r).tokens.note, /wado=403/);
});

test('judgeBlobs: matches <tenant>/<yyyy>/<study>/<series>/<sop>; FAIL names the actual path; unreadable listing is unmeasured', () => {
  const ok = `${T}/2026/${STUDY}/${SERIES}/${SOP}`;
  assert.equal(judgeBlobs({ names: [ok], tenant: T, study: STUDY, series: SERIES, sop: SOP }).verdict, 'pass');
  const wrong = `${T}/${STUDY}/${SERIES}/${SOP}`; // the year segment is missing: the layout bug this check exists for
  const r = judgeBlobs({ names: [wrong, `${T}/2026/other`], tenant: T, study: STUDY, series: SERIES, sop: SOP });
  assert.equal(r.verdict, 'fail'); assert.ok(r.note.includes(wrong), 'FAIL must name the actual path');
  // '.' is escaped: 2x25x111 must not match the study 2.25.111
  assert.equal(judgeBlobs({ names: [`${T}/2026/2x25x111/${SERIES}/${SOP}`], tenant: T, study: STUDY, series: SERIES, sop: SOP }).verdict, 'fail');
  assert.equal(judgeBlobs({ names: [], tenant: T, study: STUDY, series: SERIES, sop: SOP }).verdict, 'fail');
  assert.equal(judgeBlobs({ error: 'az exited 1' }).verdict, 'unmeasured');
});

test('judgeBlobs: hostile identifiers (.* \\ ( [) are compared literally: they neither match another path nor throw', () => {
  for (const evil of ['.*', 'a\\', '(', '[a-z]+', 'x|y']) {
    const own = `${T}/2026/${evil}/${SERIES}/${SOP}`;
    assert.equal(judgeBlobs({ names: [own], tenant: T, study: evil, series: SERIES, sop: SOP }).verdict, 'pass', `${evil}: the literal path must match itself`);
    assert.equal(judgeBlobs({ names: [`${T}/2026/${STUDY}/${SERIES}/${SOP}`], tenant: T, study: evil, series: SERIES, sop: SOP }).verdict, 'fail', `${evil}: must not act as a pattern`);
  }
});

test('overallCode: any fail 1; any unmeasured 2; all-unmeasured never 0; pass only with a pass and nothing else', () => {
  assert.equal(overallCode([{ verdict: 'pass' }, { verdict: 'fail' }, { verdict: 'unmeasured' }]), 1);
  assert.equal(overallCode([{ verdict: 'pass' }, { verdict: 'unmeasured' }]), 2);
  assert.equal(overallCode([{ verdict: 'unmeasured' }]), 2);
  assert.equal(overallCode([{ verdict: 'pass' }]), 0);
});

test('parseReceiptLogs: reads strict PROBE lines, ignores a forged-looking line with extra fields, never echoes other text', () => {
  const sha = 'e'.repeat(64);
  const p = parseReceiptLogs([
    'PROBE tool sha256sum=yes', 'PROBE step=ds_try n=1 status=503', 'PROBE step=ds_try n=2 status=200', 'PROBE step=ds_count status=200', 'PROBE dslog matched=3',
    'PROBE step=stow status=200', `PROBE step=wado status=200 bytes=812 sha_crlf=${sha} sha_nocrlf=none sha_whole=none`,
    'PROBE step=qido_a status=200 rows=1', 'PROBE step=x_qido status=403 rows=0', 'PROBE step=notok status=401 token=SECRET', 'garbage',
  ].join('\n'));
  assert.deepEqual(p.steps.ds_count, { status: 200 });
  assert.deepEqual(p.steps.wado, { status: 200, bytes: 812, shas: [sha] });
  assert.equal(p.tries, 2); assert.deepEqual(p.dslog, { matched: 3 }); assert.equal(p.tools.sha256sum, true);
  assert.equal(p.steps.notok, undefined, 'a PROBE line carrying an unexpected field must not parse');
});

// ---- kill criterion verdicts -------------------------------------------------------------------------------------------

const POD = '11111111-2222-3333-4444-555555555555';
const fin = (over = {}) => ({
  load: { attempts: 2400, ok: 2400, fail: 0, firstOk: 1_000_000, lastOk: 1_000_000 + 12_000, lastStatus: 'none', done: true },
  failLines: [], complete: true, pods: [{ uid: POD, restarts: 0 }], ...over,
});
const before = () => ({ pods: [{ uid: POD, restarts: 0 }] });
const crons = ['2026-12-02T10:00:00Z', '2026-12-02T10:30:00Z', '2026-12-02T11:00:00Z'];
const RELOADS = [{ pod: 'dcm-x-ref-1', value: 'done' }, { pod: 'dcm-x-ref-2', value: 'done' }];
const kv = (o) => Object.fromEntries(judgeKill({ reloads: RELOADS, ...o }).map((r) => [r.step, r]));

test('kill: the good fixture passes every verdict; the overall code is 0', () => {
  const v = kv({ fin: fin(), before: before(), crons });
  for (const k of ['load', 'stow_failures', 'archive_restarts', 'expiries_crossed', 'credential_rewrites', 'reload_evidence']) assert.equal(v[k].verdict, 'pass', `${k}: ${v[k].note}`);
  assert.equal(overallCode(Object.values(v)), 0);
});

test('kill stow_failures: ONE failed STOW fails, and the note names the count and the status', () => {
  const v = kv({ fin: fin({ load: { ...fin().load, fail: 1, ok: 2399, lastStatus: '401' }, failLines: [{ n: 7, t: 1, status: '401' }] }), before: before(), crons });
  assert.equal(v.stow_failures.verdict, 'fail'); assert.match(v.stow_failures.note, /1 failed STOW\(s\) of 2400.*last status 401.*n=7 status=401/);
});

test('kill archive_restarts: restartCount 0 -> 1 fails naming both values; a replaced pod fails naming its uid; unreadable is unmeasured', () => {
  let v = kv({ fin: fin({ pods: [{ uid: POD, restarts: 1 }] }), before: before(), crons });
  assert.equal(v.archive_restarts.verdict, 'fail'); assert.match(v.archive_restarts.note, /restartCount 0 -> 1/);
  v = kv({ fin: fin({ pods: [{ uid: '99999999-2222-3333-4444-555555555555', restarts: 0 }] }), before: before(), crons });
  assert.equal(v.archive_restarts.verdict, 'fail'); assert.ok(v.archive_restarts.note.includes(POD));
  v = kv({ fin: fin({ pods: [], podUnreadable: 'kubectl_failed' }), before: before(), crons });
  assert.equal(v.archive_restarts.verdict, 'unmeasured');
});

test('kill expiries_crossed: exactly 2 x 89 min passes, one second short fails naming the span (boundary of >= 2)', () => {
  const span = REQUIRED_EXPIRIES * TOKEN_LIFE_S;
  const at = (s) => kv({ fin: fin({ load: { ...fin().load, firstOk: 5000, lastOk: 5000 + s } }), before: before(), crons }).expiries_crossed;
  assert.equal(at(span).verdict, 'pass');
  const short = at(span - 1);
  assert.equal(short.verdict, 'fail'); assert.match(short.note, new RegExp(`spanned ${span - 1} s = 1 expiry`));
});

test('kill credential_rewrites: fewer distinct refresher successes than expiries fails; no lastSuccessfulTime at all is unmeasured', () => {
  let v = kv({ fin: fin(), before: before(), crons: ['2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z'] });
  assert.equal(v.credential_rewrites.verdict, 'fail'); assert.match(v.credential_rewrites.note, /observed 1 distinct/);
  v = kv({ fin: fin(), before: before(), crons: ['none', 'none'] });
  assert.equal(v.credential_rewrites.verdict, 'unmeasured');
});

test('kill load: an unfinished load is unmeasured (partial counters), zero successes fails; a missing summary is unmeasured, never a pass', () => {
  let v = kv({ fin: fin({ load: { ...fin().load, done: false } }), before: before(), crons });
  assert.equal(v.load.verdict, 'unmeasured'); assert.equal(overallCode(Object.values(v)) === 0, false);
  v = kv({ fin: fin({ load: { ...fin().load, ok: 0, attempts: 3, fail: 0 } }), before: before(), crons });
  assert.equal(v.load.verdict, 'fail');
  v = kv({ fin: { pods: [] }, before: before(), crons });
  assert.equal(v.load.verdict, 'unmeasured'); assert.equal(v.stow_failures.verdict, 'unmeasured');
});

test('parseKillLogs: exact KILL lines only; a forged line with extra text is dropped', () => {
  const p = parseKillLogs([
    `KILL pod uid=${POD} restarts=2`, 'KILL cron last_success=2026-12-02T10:30:00Z', 'KILL refjobs succeeded=1 failed=0', 'KILL job succeeded=1 failed=0',
    'KILL load attempts=100 ok=99 fail=1 first_ok=10 last_ok=20 last_status=503 done=1', 'KILL fail n=5 t=15 status=503', 'KILL setup ok image=acr.example/pg:1',
    'KILL final complete=yes', 'KILL cleanup ok', 'KILL load attempts=1 ok=1 fail=0 first_ok=1 last_ok=1 last_status=none done=1 token=SECRET',
  ].join('\n'));
  assert.deepEqual(p.pods, [{ uid: POD, restarts: 2 }]);
  assert.equal(p.load.attempts, 100, 'the forged trailing line must not replace the real summary');
  assert.deepEqual(p.failLines, [{ n: 5, t: 15, status: '503' }]);
  assert.equal(p.complete, true); assert.equal(p.cleanup, 'ok'); assert.deepEqual(p.setup, { ok: true, image: 'acr.example/pg:1' });
});

// ---- generated shell + inputs ---------------------------------------------------------------------------------------------

const sh = (name, text) => {
  const d = mkdtempSync(join(tmpdir(), 'dcp-sh-'));
  try { writeFileSync(join(d, name), text); return spawnSync('sh', ['-n', join(d, name)], { encoding: 'utf8' }); } finally { rmSync(d, { recursive: true, force: true }); }
};
test('generated scripts parse under `sh -n` (a quoting slip in the template literal is a syntax error)', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  for (const [n, s] of [
    ['probe.sh', renderReceiptScript({ tenantA: T, instBytes: 300, study: STUDY, series: SERIES, sop: SOP })],
    ['kill.sh', renderKillScript({ tenant: T, durationS: 12000 })], ['load.sh', renderLoadScript()],
  ]) { const r = sh(n, s); assert.equal(r.status, 0, `${n}: ${r.stderr}`); }
});

test('receipt script holds no token and reads headers from files only', () => {
  const s = renderReceiptScript({ tenantA: T, instBytes: 300, study: STUDY, series: SERIES, sop: SOP });
  assert.doesNotMatch(s, /Bearer/);
  assert.match(s, /-H "@\$hdr"/, 'tokens must be passed as a header FILE, never on the command line');
  assert.match(s, /PROBE step=ds_count/, 'positive: the script still emits the datasource evidence step');
  assert.throws(() => renderReceiptScript({ tenantA: 'Bad Slug', instBytes: 1, study: STUDY, series: SERIES, sop: SOP }));
  assert.throws(() => renderReceiptScript({ tenantA: T, instBytes: 1, study: "1'; rm -rf /", series: SERIES, sop: SOP }), /not a UID/);
});

test('kill script: the Job runs in the aks-command namespace the gateway policy admits, and never prints the token', () => {
  const s = renderKillScript({ tenant: T, durationS: 12000 });
  assert.match(s, /NS='aks-command'/);
  assert.match(s, /activeDeadlineSeconds: \$\(\( 12000 \+ 900 \)\)/);
  assert.doesNotMatch(s, /echo[^\n]*\$H\b|Bearer/);
  assert.match(s, /KILL setup ok image=/, 'positive: the success line the parser needs is emitted');
  assert.throws(() => renderKillScript({ tenant: T, durationS: 5 }));
});

test('validate: probe needs the engine job id; kill duration is bounded to 200-300 min; same tenants are refused', () => {
  const base = { phase: 'probe', mode: 'receipt', cpToken: 'x', a: T, b: 'dc-b-202612021200', stamp: 'dev01', timeoutS: 100, aksRg: 'rg', aksName: 'aks', aksSub: '', engineJobA: `job-${'a'.repeat(32)}`, durationMin: 200, retryS: 0 };
  assert.equal(validate(base), null);
  assert.match(validate({ ...base, engineJobA: '' }), /engine-job-a/);
  assert.match(validate({ ...base, a: base.b }), /distinct/);
  assert.equal(validate({ ...base, mode: 'kill_criterion', durationMin: MIN_DURATION_MIN }), null);
  assert.match(validate({ ...base, mode: 'kill_criterion', durationMin: MIN_DURATION_MIN - 1 }), /duration-min/, '199 min cannot cross two 89-minute expiries');
  assert.match(validate({ ...base, mode: 'kill_criterion', durationMin: MAX_DURATION_MIN + 1 }), /duration-min/);
  assert.equal(parseArgs(['--duration-min', '250'], {}).durationMin, 250);
});

test('kill reload_evidence: one distinct LOOM_RELOAD=done pod fails naming 1; two pass; the same pod twice counts once; none listed is unmeasured', () => {
  assert.equal(kv({ fin: fin(), before: before(), crons, reloads: [{ pod: 'a', value: 'done' }, { pod: 'b', value: 'none' }] }).reload_evidence.verdict, 'fail');
  assert.match(kv({ fin: fin(), before: before(), crons, reloads: [{ pod: 'a', value: 'done' }, { pod: 'a', value: 'done' }] }).reload_evidence.note, /only 1 distinct/);
  assert.equal(kv({ fin: fin(), before: before(), crons, reloads: [] }).reload_evidence.verdict, 'unmeasured');
  assert.deepEqual(parseKillLogs('KILL reload pod=dcm-x-ref-29.a value=done\nKILL reload pod=bad pod value=done').reloads, [{ pod: 'dcm-x-ref-29.a', value: 'done' }]);
});

test('gateway token-exchange evidence is QIDO GET /studies?limit=1, never /instances/count (the gateway has no such route, so it answers 404)', () => {
  const s = renderReceiptScript({ tenantA: T, instBytes: 300, study: STUDY, series: SERIES, sop: SOP });
  assert.match(s, /req hdrA GET "\$GW\/studies\?limit=1"/);
  assert.doesNotMatch(s, /instances\/count/);
});

test('DICOM client: role dicom-data-owner and an RFC 8707 resource = <public base>/<tenant>/dicomweb, per tenant (B gets B\'s own base)', async () => {
  const calls = [];
  const mintToken = async (a) => { calls.push(a); return { accessToken: `tok-${a.tenant}`, clientId: `fc-${a.tenant}`, issuer: 'https://i.example.test/auth', scope: a.scope, expiresIn: 300, claims: { aud: 'x', iss: 'https://i.example.test/auth', tenant: a.tenant } }; };
  const minted = []; const secrets = [];
  await mintBoth({ cpUrl: 'https://cp.example.test', cpToken: 'cp', issuerPath: '/auth', a: T, b: 'dc-b-1' }, { mintToken }, () => {}, minted, secrets, [[T, 'A'], ['dc-b-1', 'B']], 'https://stamp.example.test/');
  assert.deepEqual(calls.map((x) => x.roleIds), [['dicom-data-owner'], ['dicom-data-owner']]);
  assert.deepEqual(calls.map((x) => x.resource), [`https://stamp.example.test/${T}/dicomweb`, 'https://stamp.example.test/dc-b-1/dicomweb']);
  assert.deepEqual(minted, [`fc-${T}`, 'fc-dc-b-1']);
  assert.equal(dicomResource('https://h.test//', 't1'), 'https://h.test/t1/dicomweb');
});

test('public base is the FHIR token audience minus /<tenant>/fhir; an audience without that suffix is refused, not guessed', async () => {
  const mk = (aud) => async (a) => ({ accessToken: 't', clientId: 'ep-x', claims: { aud }, tenant: a.tenant });
  const c = { cpUrl: 'https://cp.example.test', cpToken: 'cp', issuerPath: '/auth', a: T };
  assert.equal(await resolvePublicBase(c, { mintToken: mk(`https://stamp.example.test/${T}/fhir`) }, () => {}, [], []), 'https://stamp.example.test');
  await assert.rejects(resolvePublicBase(c, { mintToken: mk('https://stamp.example.test/other') }, () => {}, [], []), /cannot derive/);
});

test('blob read grant: scoped to the one pixel account with the Reader role; every az failure is { ok:false } carrying the az text (so the layout verdict is UNMEASURED, never a pass)', async () => {
  const GUID = '11111111-2222-3333-4444-555555555555';
  const SCOPE = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/pixa1';
  const run = (failAt) => { const seen = []; const exec = async (cmd, args) => {
    seen.push(args.join(' '));
    const k = args[0] === 'account' ? 'who' : args[0] === 'resource' ? 'find' : 'assign';
    if (k === failAt) return { code: 1, stdout: '', stderr: 'AuthorizationFailed: no roleAssignments/write' };
    return { code: 0, stdout: k === 'who' ? `${GUID}\n` : k === 'find' ? `${SCOPE}\n` : '', stderr: '' };
  }; return { seen, p: grantBlobReader({ aksSub: '' }, { exec }, 'pixa1') }; };
  const ok = run(null); assert.deepEqual(await ok.p, { ok: true, note: '' });
  const assign = ok.seen.find((x) => x.startsWith('role assignment create'));
  assert.ok(assign.includes(`--scope ${SCOPE}`) && assign.includes('--role Storage Blob Data Reader') && assign.includes(`--assignee ${GUID}`), assign);
  const bad = await run('assign').p; assert.equal(bad.ok, false); assert.match(bad.note, /AuthorizationFailed/);
  assert.equal((await run('find').p).ok, false); assert.equal((await run('who').p).ok, false);
  assert.equal(judgeBlobs({ error: bad.note }).verdict, 'unmeasured');
});

test('kill script never uses client-side apply (it writes the token into the last-applied-configuration annotation); server-side apply only', () => {
  const s = renderKillScript({ tenant: T, durationS: 12000 });
  const applies = s.split('\n').filter((l) => /kubectl apply/.test(l));
  assert.ok(applies.length >= 3, 'the token Secret, the ConfigMap and the Job are all applied');
  for (const l of applies) assert.match(l, /kubectl apply --server-side /, `client-side apply returned: ${l.trim().slice(0, 80)}`);
  for (const l of s.split('\n').filter((x) => /kubectl (create|replace)/.test(x))) assert.match(l, /--dry-run=client -o yaml/, `create must only render, then apply server-side: ${l.trim().slice(0, 80)}`);
});

test('dicom-engine-ops.sh posture reads: both list queries are split per field (one tsv line made head -1 / sed -n 2p read the whole row)', (t) => {
  const s = src('scripts/measure/health/dicom-engine-ops.sh');
  const lines = s.split('\n').filter((l) => /^\s*(acct|bsp)="\$\(az storage/.test(l));
  assert.equal(lines.length, 2, 'expected the account and blob-service queries');
  for (const l of lines) assert.match(l, /-o tsv \| tr '\\t' '\\n'\)"/, `an unsplit tsv list defeats the per-field checks: ${l.slice(0, 60)}`);
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  // behaviour of the exact split on a row shaped like `az -o tsv` output: field 1 alone, field 2 alone
  const r = spawnSync('sh', ['-c', "printf 'Microsoft.Keyvault\\tDisabled\\tfalse\\thttps://a.blob.core.windows.net/\\n' | tr '\\t' '\\n' | head -1"], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'Microsoft.Keyvault');
  const b = spawnSync('sh', ['-c', "printf 'true\\ttrue\\t7\\n' | tr '\\t' '\\n' | sed -n 2p"], { encoding: 'utf8' });
  assert.equal(b.stdout.trim(), 'true');
});

// ---- #5555: WADO URL / evidence / in-cluster blob listing ---------------------------------------------------------------

// The UID grammar is LIFTED from the gateway source (assertion-design #3), never transcribed.
const gwUid = () => { const m = /const UID = (\/.+\/);/.exec(src('apps/loom-health-dicom-gateway/src/routes.ts')); assert.ok(m, 'routes.ts no longer declares `const UID = /.../;`'); return (0, eval)(m[1]); };

test('sopUid: 48 chars and accepted by the gateway UID grammar; the old zero-padded clock (a leading-zero component, the 404) is REJECTED by that same grammar', () => {
  const re = gwUid();
  const now = 1764979200000;
  assert.equal(sopUid(now).length, SOP_UID_LEN);
  assert.ok(re.test(sopUid(now)), `${sopUid(now)} must pass the gateway grammar`);
  assert.ok(re.test(sopUid(7)), 'a tiny clock value must still start with a non-zero digit');
  const old = `1.2.826.0.1.3680043.10.5555.${String(now).padStart(20, '0')}`;
  assert.equal(re.test(old), false, 'positive control: the pre-fix UID shape really is rejected, so this test can fail');
});

const wadoParsed = (over = {}) => ({
  ...good(), target: { src: 'retrieve_url', sameAsSent: true, path: 'studies/2.25.1/series/2.25.2/instances/1.2.3' },
  evid: { wado_body: '{"error":"not-found"}', wado_hdr: 'HTTP/1.1 404 Not Found|content-type: application/json', stow_body: '{"00081190":{"vr":"UR"}}' }, ...over,
});
test('wado 404 note carries the URL path, the response headers, the body and the STOW body; a gateway not-found body is attributed to the gateway', () => {
  const p = wadoParsed(); p.steps.wado = { status: 404, shas: [] }; p.steps.wado_qido = { status: 200, rows: 1 };
  const r = verdicts(p).wado_hash;
  assert.equal(r.verdict, 'fail');
  for (const must of ['studies/2.25.1/series/2.25.2/instances/1.2.3', 'retrieve_url', 'HTTP/1.1 404 Not Found', '{"error":"not-found"}', '00081190', 'status 200 rows 1', 'GATEWAY']) assert.ok(r.note.includes(must), `note must contain ${must}: ${r.note}`);
  const a = wadoParsed({ evid: { wado_body: '{"errorMessage":"nope"}' } }); a.steps.wado = { status: 404, shas: [] };
  assert.match(verdicts(a).wado_hash.note, /the ARCHIVE/, 'a 404 that is not the gateway body is the archive');
  assert.match(wadoFailNote({ steps: {}, evid: {} }, 404), /no wado_target line.*no body captured/s, 'missing evidence is stated, not omitted');
});

test('parseReceiptLogs reads wado_target, evid, wado_qido and blob lines strictly; a forged path or a blob name with a space is dropped', () => {
  const pr = parseReceiptLogs([
    'PROBE wado_target src=retrieve_url same_as_sent=no path=studies/2.25.1/series/2.25.2/instances/1.2.3',
    'PROBE evid wado_body={"error":"not-found"}', 'PROBE step=wado_qido status=200 rows=0',
    `PROBE blob name=${T}/2026/2.25.1/2.25.2/1.2.3`, 'PROBE blob name=a b', 'PROBE blob listed=1', 'PROBE blob attempt=2 http=403',
    'PROBE wado_target src=constructed same_as_sent=yes path=studies/x;rm',
  ].join('\n'));
  assert.deepEqual(pr.target, { src: 'retrieve_url', sameAsSent: false, path: 'studies/2.25.1/series/2.25.2/instances/1.2.3' });
  assert.equal(pr.evid.wado_body, '{"error":"not-found"}');
  assert.deepEqual(pr.steps.wado_qido, { status: 200, rows: 0 });
  assert.deepEqual(pr.blob.names, [`${T}/2026/2.25.1/2.25.2/1.2.3`]);
  assert.equal(pr.blob.listed, 1);
});

test('receipt script WADOs the archive-stated retrieve URL (else the sent UIDs) and records evidence; behaviour under a stub curl', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  const d = mkdtempSync(join(tmpdir(), 'dcp-t-'));
  const dp = d.replace(/\\/g, '/');
  try {
    const sop = SOP;
    const retr = '2.25.777/series/2.25.888/instances/1.9.9';
    // stub curl: POST -> a STOW answer naming the archive's own retrieve URL; GET -> the gateway's 404 body; every call is logged.
    writeFileSync(join(d, 'curl'), [
      '#!/bin/sh', "o=''; h=''; m=''; u=''",
      'while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift ;; -D) h=$2; shift ;; -X) m=$2; shift ;; -w|-H|--max-time|--data-binary) shift ;; -sS) ;; *) u=$1 ;; esac; shift; done',
      `echo "$m $u" >> "${dp}/calls"`,
      'case "$m" in',
      `  POST) printf '{"00081190":{"vr":"UR","Value":["https://pub.example/x/dicomweb/v1/studies/2.25.777"]},"00081199":[{"00081190":{"vr":"UR","Value":["https://pub.example/x/dicomweb/v1/studies/${retr}"]}}]}' > "$o"; printf 'HTTP/1.1 200 OK\\r\\n' > "$h"; printf 200 ;;`,
      `  *) printf '{"error":"not-found"}' > "$o"; printf 'HTTP/1.1 404 Not Found\\r\\ncontent-type: application/json\\r\\n' > "$h"; printf 404 ;;`,
      'esac', '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(d, 'probe.sh'), renderReceiptScript({ tenantA: T, instBytes: 300, study: STUDY, series: SERIES, sop, retrySeconds: 0 }));
    writeFileSync(join(d, 'stow.bin'), 'x'); writeFileSync(join(d, 'hdrA'), 'Authorization: Bearer t\n'); writeFileSync(join(d, 'hdrB'), 'Authorization: Bearer t\n');
    const r = spawnSync('sh', ['probe.sh'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${dp}:${process.env.PATH}`, TMPDIR: dp } });
    const pr = parseReceiptLogs(r.stdout);
    assert.equal(pr.target?.src, 'retrieve_url', r.stdout + r.stderr);
    assert.equal(pr.target.path, `studies/${retr}`, 'the WADO path must be the one the archive returned, not the one built from the sent UIDs');
    assert.equal(pr.target.sameAsSent, false);
    const calls = readFileSync(join(d, 'calls'), 'utf8');
    assert.ok(calls.includes(`GET ${gatewayBase(T)}/studies/${retr}`), `WADO GET must use the retrieve URL path:\n${calls}`);
    assert.equal(pr.steps.wado.status, 404);
    assert.equal(pr.evid.wado_body, '{"error":"not-found"}', 'a 404 must record its body');
    assert.match(pr.evid.wado_hdr, /404 Not Found/);
    assert.match(pr.evid.stow_body, /00081190/);
    assert.ok(calls.includes(`SOPInstanceUID=${sop}`), 'a non-200 WADO must run the archive QIDO for the same SOP');
    assert.equal(pr.blob.error, 'no_bloblist_script', 'no listing script attached -> an explicit error line, never silence');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('blob layout is listed IN-CLUSTER: the runner source never calls `az storage blob list`; the receipt attaches bloblist.sh; the Job runs as the tenant workload identity', () => {
  const s = src('scripts/measure/health/lhds-dicom-probe-run.mjs');
  assert.doesNotMatch(s, /'storage', 'blob', 'list'/, 'the runner cannot resolve the storage privatelink zone');
  assert.match(s, /renderBlobListScript\(\{ tenantA: c\.a, sop \}\)/, 'positive: the listing script is generated per receipt');
  assert.match(s, /'stow\.bin', 'bloblist\.sh'\]/, 'positive: and attached to the aks-command invoke');
  const b = renderBlobListScript({ tenantA: T, sop: SOP });
  assert.match(b, /serviceAccountName: \$SA/); assert.match(b, new RegExp(`SA='dcm-${T}'`));
  assert.match(b, /azure\.workload\.identity\/use: 'true'/);
  assert.match(b, /BLOB_ENDPOINT/);
  assert.doesNotMatch(b, /--account-key|sas=|AccountKey/i, 'no shared key');
  assert.doesNotMatch(blobListJobShell(), /echo[^\n]*\$TOKEN|echo[^\n]*\$RESP/, 'the token is never printed');
  assert.match(blobListJobShell(), /Authorization: Bearer \$TOKEN/, 'positive: it does send the bearer');
  assert.throws(() => renderBlobListScript({ tenantA: T, sop: "1'; x" }), /not a UID/);
});

test('blob verdicts from the in-cluster listing: the ADR-004 path passes; a wrong path FAILs naming it; both generated scripts parse under sh -n', (t) => {
  const ok = `${T}/2026/${STUDY}/${SERIES}/${SOP}`;
  assert.equal(judgeBlobs({ names: [ok], tenant: T, study: STUDY, series: SERIES, sop: SOP }).verdict, 'pass');
  const bad = judgeBlobs({ names: [`${T}/${STUDY}/${SERIES}/${SOP}`], tenant: T, study: STUDY, series: SERIES, sop: SOP });
  assert.equal(bad.verdict, 'fail'); assert.ok(bad.note.includes(`${T}/${STUDY}/${SERIES}/${SOP}`));
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  for (const [n, s] of [['bl.sh', renderBlobListScript({ tenantA: T, sop: SOP })], ['job.sh', blobListJobShell()]]) { const r = sh(n, s); assert.equal(r.status, 0, `${n}: ${r.stderr}`); }
});

// ---- WADO byte comparison + blob relay (#5555, probe 47577604538) ---------------------------------------------------------------
// The first live run: whole-file sha256 differed. dcm4chee-arc-light 5.35.2 retrieves through a Transcoder (file meta regenerated, dataset re-encoded), so
// the probe now judges the DATASET and prints an element diff. Each test below names the value that breaks it.
import { WADO_EXCLUDED_GROUPS, WADO_MAY_ADD, expectedIssuerOfPatientId, javaHashHex, compareWado, judgeWadoBytes, parsePart10, firstMultipartPart } from '../../measure/health/lhds-dicom-probe-run.mjs';

const DATE = '20261202';
const sentDcm = () => buildDicom({ study: STUDY, series: SERIES, sop: SOP, date: DATE });
const shortEl = (g, e, vr, v) => { const val = Buffer.from(v); const pad = val.length % 2 ? Buffer.concat([val, Buffer.from([vr === 'UI' ? 0 : 0x20])]) : val; const h = Buffer.alloc(8); h.writeUInt16LE(g, 0); h.writeUInt16LE(e, 2); h.write(vr, 4, 'latin1'); h.writeUInt16LE(pad.length, 6); return Buffer.concat([h, pad]); };
/** A returned file the way a Transcoder writes it: DIFFERENT, longer file meta, then the sent dataset starting at (0008,0016), with `mut` applied to the dataset bytes. */
const returnedDcm = (sent, mut = (d) => d) => {
  const ds = sent.subarray(sent.indexOf(Buffer.from([0x08, 0x00, 0x16, 0x00, 0x55, 0x49])));
  const meta = Buffer.concat([
    shortEl(0x0002, 0x0002, 'UI', '1.2.840.10008.5.1.4.1.1.7'), shortEl(0x0002, 0x0003, 'UI', SOP), shortEl(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'),
    shortEl(0x0002, 0x0012, 'UI', '1.2.40.0.13.1.3'), shortEl(0x0002, 0x0013, 'SH', 'dcm4che-5.35.2'),
  ]);
  const gl = Buffer.alloc(4); gl.writeUInt32LE(meta.length, 0);
  const glEl = Buffer.concat([Buffer.from([0x02, 0, 0, 0, 0x55, 0x4c, 4, 0]), gl]);
  return Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), glEl, meta, mut(ds)]);
};
const multipart = (file, b = 'dcm4chee-boundary') => Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/dicom\r\n\r\n`), file, Buffer.from(`\r\n--${b}--\r\n`)]);
/** The issuer dcm4chee 5.35.2 derives for the probe patient: DCM4CHEE.{PatientName,hash}.{PatientBirthDate,hash}; Java hashCode("PROBE^SYNTHETIC") = 0xB9801C17 (computed independently, literal on purpose), no birth date sent -> "null". 9 + 8 + 5 = 22 chars. */
const ISSUER = 'DCM4CHEE.B9801C17.null';
const ISSUER_EL = shortEl(0x0010, 0x0021, 'LO', ISSUER);
const addAt = (el) => (d) => { const i = d.indexOf(Buffer.from([0x08, 0x00, 0x60, 0x00])); return Buffer.concat([d.subarray(0, i), el, d.subarray(i)]); };
const inDs = (ds, from, to) => { const i = ds.indexOf(Buffer.from(from)); assert.ok(i >= 0, `fixture lacks ${from}`); const o = Buffer.from(ds); Buffer.from(to).copy(o, i); return o; };

test('compareWado: an identical file is `exact`; a rewritten file meta alone is `equal` but NOT exact (sha differs, sizes named)', () => {
  const s = sentDcm();
  const same = compareWado(s, multipart(s));
  assert.equal(same.exact, true);
  const r = returnedDcm(s);
  assert.notEqual(sha256(r), sha256(s), 'fixture precondition: the returned file must differ as a whole, or this test cannot tell the two verdicts apart');
  const c = compareWado(s, multipart(r));
  assert.equal(c.exact, false); assert.equal(c.equal, true, c.lines.join('\n'));
  const j = judgeWadoBytes(c);
  assert.equal(j.verdict, 'pass');
  assert.match(j.note, /whole-file sha256 DIFFERS/); assert.match(j.note, /W3-2 whole-file acceptance is NOT met/);
  assert.ok(j.note.includes(String(s.length)) && j.note.includes(String(r.length)), 'both sizes are named');
  assert.ok(j.detail.some((l) => /\(0002,0012\)/.test(l) && /EXCLUDED-DIFF/.test(l)), 'the excluded file meta elements are listed by tag, not hidden');
});

test('compareWado: ONE changed Pixel Data byte FAILs and names (7FE0,0010) (the value that breaks it: pixel 255 -> 254)', () => {
  const s = sentDcm();
  const px = Buffer.from([0, 64, 128, 255]);
  const r = returnedDcm(s, (ds) => { const o = Buffer.from(ds); const i = o.indexOf(px); assert.ok(i > 0, 'fixture: pixel bytes located'); o[i + 3] = 254; return o; });
  const j = judgeWadoBytes(compareWado(s, multipart(r)));
  assert.equal(j.verdict, 'fail');
  assert.ok(j.detail.some((l) => /^CHANGED \(7FE0,0010\) OB sent=4B sha=[0-9a-f]{12} returned=4B sha=[0-9a-f]{12}$/.test(l)), j.detail.join('\n'));
  assert.match(j.note, /Pixel Data \(7FE0,0010\) NOT identical/);
});

test('compareWado: a changed dataset element, a missing one and an unexpected addition each FAIL; the pinned Issuer of Patient ID addition (0010,0021) passes; patient values are never printed', () => {
  const s = sentDcm();
  const changed = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, (d) => inDs(d, 'SYN-PROBE', 'SYN-PROBX')))));
  assert.equal(changed.verdict, 'fail');
  const line = changed.detail.find((l) => /\(0010,0020\)/.test(l)); assert.ok(line, changed.detail.join('\n'));
  assert.doesNotMatch(line, /SYN-PRO|sha=/, 'a patient-group element prints lengths only: no value, no digest');
  assert.match(line, /^CHANGED \(0010,0020\) LO sent=\d+B returned=\d+B$/);
  const missing = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, (d) => { const i = d.indexOf(Buffer.from([0x08, 0x00, 0x60, 0x00])); return Buffer.concat([d.subarray(0, i), d.subarray(i + 10)]); }))));
  assert.equal(missing.verdict, 'fail'); assert.ok(missing.detail.some((l) => /^MISSING \(0008,0060\) CS/.test(l)), missing.detail.join('\n'));
  const odd = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, addAt(shortEl(0x0008, 0x0050, 'SH', 'ACC1'))))));
  assert.equal(odd.verdict, 'fail'); assert.ok(odd.detail.some((l) => /^ADDED-UNEXPECTED \(0008,0050\) SH/.test(l)));
  const notAllowed = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, addAt(shortEl(0x0008, 0x0054, 'AE', 'DCM4CHEE'))))));
  assert.equal(notAllowed.verdict, 'fail', '(0008,0054) never appeared live (probe 47712403922) and is no longer allowed'); assert.ok(notAllowed.detail.some((l) => /^ADDED-UNEXPECTED \(0008,0054\)/.test(l)));
  const extra = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, addAt(Buffer.concat([ISSUER_EL, shortEl(0x0010, 0x1000, 'LO', 'OTHER-ID')]))))));
  assert.equal(extra.verdict, 'fail', 'the right issuer does not excuse a second added tag (0010,1000)'); assert.ok(extra.detail.some((l) => /^ADDED-UNEXPECTED \(0010,1000\)/.test(l)), extra.detail.join('\n'));
  const ok = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, addAt(ISSUER_EL)))));
  assert.equal(ok.verdict, 'pass', ok.note); assert.ok(ok.detail.some((l) => /^allowed addition: ADDED-ALLOWED \(0010,0021\) LO sent=- returned=22B$/.test(l)), ok.detail.join('\n'));
  assert.match(ok.note, /archive additions, each equal to its pinned expected value: \(0010,0021\)/);
});

test('the exclusion lists hide nothing that matters: only file meta is excluded, and no allowed addition is Pixel Data or an element the probe sends', () => {
  assert.deepEqual([...WADO_EXCLUDED_GROUPS], [0x0002], 'excluding any other group (7FE0 = pixel) would hide a pixel change; a new exclusion needs a source citation and an operator decision');
  const sentTags = new Set(parsePart10(sentDcm()).els.map((e) => e.tag));
  for (const w of WADO_MAY_ADD) { assert.notEqual(w.tag, 0x7fe00010); assert.equal(sentTags.has(w.tag), false, 'an allowed ADDITION that the probe also sends would be an allowed CHANGE'); }
  assert.ok(sentTags.has(0x7fe00010), 'positive: the fixture does carry Pixel Data, so the pixel assertions above have something to bite');
});

test('compareWado reports, never throws: a non-multipart body and a truncated file are FAIL verdicts with the reason', () => {
  const s = sentDcm();
  assert.match(judgeWadoBytes(compareWado(s, Buffer.from('{"error":"x"}'))).note, /does not open with a multipart delimiter/);
  assert.equal(judgeWadoBytes(compareWado(s, Buffer.from('{"error":"x"}'))).verdict, 'fail');
  const trunc = returnedDcm(s).subarray(0, 200);
  assert.match(judgeWadoBytes(compareWado(s, multipart(trunc))).note, /returned file does not parse/);
  assert.deepEqual(firstMultipartPart(multipart(s, 'zz')).part, s, 'the first part is the file, delimiter CRLFs excluded');
});

test('end to end through the log grammar: b64 and hex dumps parse to the same bytes; a dump short of its declared length is unmeasured, never a pass', () => {
  const s = sentDcm(); const body = multipart(returnedDcm(s));
  const b64 = body.toString('base64').match(/.{1,76}/g).map((l) => `PROBE wado_b64 ${l}`);
  const hex = (body.toString('hex').match(/.{1,32}/g) ?? []).map((l) => `PROBE wado_hex ${l.match(/../g).join(' ')}`);
  const mk = (head, lines) => { const p = good(); p.wadoDump = parseReceiptLogs([head, ...lines].join('\n')).wadoDump; p.steps.wado = { status: 200, bytes: body.length, shas: ['e'.repeat(64)] }; return p; };
  const verd = (p) => Object.fromEntries(judgeReceipt(p, { expectedSha: sha256(s), sentDicom: s }).map((r) => [r.step, r]));
  assert.equal(verd(mk(`PROBE wado_dump format=b64 bytes=${body.length}`, b64)).wado_hash.verdict, 'pass');
  assert.equal(verd(mk(`PROBE wado_dump format=hex bytes=${body.length}`, hex)).wado_hash.verdict, 'pass');
  const short = verd(mk(`PROBE wado_dump format=b64 bytes=${body.length}`, b64.slice(0, -2)));
  assert.equal(short.wado_hash.verdict, 'unmeasured'); assert.match(short.wado_hash.note, /truncated/);
  assert.equal(parseReceiptLogs('PROBE wado_b64 a b').wadoDump, undefined, 'a malformed dump line is not read');
});

test('the receipt script dumps a <= 64 KiB WADO response and skips a larger one by name', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  const d = mkdtempSync(join(tmpdir(), 'dcp-w-')); const dp = d.replace(/\\/g, '/');
  try {
    const run = (size) => {
      writeFileSync(join(d, 'curl'), ['#!/bin/sh', "o=''; h=''; m=''", 'while [ $# -gt 0 ]; do case "$1" in -o) o=$2; shift ;; -D) h=$2; shift ;; -X) m=$2; shift ;; -w|-H|--max-time|--data-binary) shift ;; esac; shift; done',
        `case "$m" in POST) printf '{}' > "$o"; printf 200 ;; *) head -c ${size} /dev/zero | tr '\\000' 'a' > "$o"; printf 'HTTP/1.1 200 OK\\r\\ncontent-type: multipart/related; boundary=zz\\r\\n' > "$h"; printf 200 ;; esac`, ''].join('\n'), { mode: 0o755 });
      writeFileSync(join(d, 'probe.sh'), renderReceiptScript({ tenantA: T, instBytes: 10, study: STUDY, series: SERIES, sop: SOP, retrySeconds: 0 }));
      for (const f of ['stow.bin', 'hdrA', 'hdrB']) writeFileSync(join(d, f), 'x');
      return parseReceiptLogs(spawnSync('sh', ['probe.sh'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${dp}:${process.env.PATH}`, TMPDIR: dp } }).stdout);
    };
    const small = run(300); assert.equal(small.wadoDump?.bytes, 300, JSON.stringify(small.wadoDump)); assert.equal(small.wadoDump.complete, true); assert.equal(small.wadoDump.buf.length, 300);
    const big = run(70000); assert.deepEqual(big.wadoDump, { skipped: 'too_large', bytes: 70000 });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// ---- blob listing: "no blob line" (probe 47577604538) -----------------------------------------------------------------------------------
test('bloblist.sh relays the Job output as the receipt grammar (`PROBE blob`, lower case); an EMPTY container reads as 0 blobs with the HTTP status, never "no blob line"', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  const d = mkdtempSync(join(tmpdir(), 'dcp-b-')); const dp = d.replace(/\\/g, '/');
  try {
    writeFileSync(join(d, 'kubectl'), ['#!/bin/sh', 'case "$*" in',
      '  *"get cronjob"*initContainers*) printf "img.example/refresher:1" ;;', '  *"get cronjob"*BLOB_ENDPOINT*) printf "https://acct.blob.core.windows.net" ;;',
      '  *"create configmap"*) printf "kind: ConfigMap\\n" ;;', `  *"logs job/"*) cat "${dp}/joblog" ;;`, '  *) : ;;', 'esac', 'exit 0', ''].join('\n'), { mode: 0o755 });
    writeFileSync(join(d, 'bloblist.sh'), renderBlobListScript({ tenantA: T, sop: SOP }));
    const relay = (jobLog) => { writeFileSync(join(d, 'joblog'), jobLog); return parseReceiptLogs(spawnSync('sh', ['bloblist.sh'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${dp}:${process.env.PATH}`, TMPDIR: dp } }).stdout); };
    const empty = relay('BLOB attempt=8 http=200\nBLOB listed=0\nBLOB resp=<EnumerationResults><Blobs />\n');
    assert.equal(empty.blob.listed, 0, `the empty listing must reach the parser: unparsed=${empty.blob.unparsed}`);
    assert.equal(empty.blob.http, '200'); assert.match(empty.blob.resp, /EnumerationResults/); assert.deepEqual(empty.blob.unparsed, []);
    const v = judgeBlobs({ names: empty.blob.names, tenant: T, study: STUDY, series: SERIES, sop: SOP, http: empty.blob.http, resp: empty.blob.resp });
    assert.equal(v.verdict, 'fail'); assert.match(v.note, /^0 blobs under /); assert.match(v.note, /HTTP 200/); assert.doesNotMatch(v.note, /no blob line/);
    const hit = `${T}/2026/${STUDY}/${SERIES}/${SOP}`;
    const full = relay(`BLOB attempt=1 http=200\nBLOB name=${hit}\nBLOB listed=1\n`);
    assert.deepEqual(full.blob.names, [hit]); assert.equal(judgeBlobs({ names: full.blob.names, tenant: T, study: STUDY, series: SERIES, sop: SOP }).verdict, 'pass');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('parseReceiptLogs keeps a blob line that fits no grammar (the upper-case `PROBE BLOB` defect) instead of dropping it silently', () => {
  const pr = parseReceiptLogs('PROBE BLOB listed=0\nPROBE BLOB name=x y');
  assert.equal(pr.blob.listed, undefined, 'the strict grammar still refuses it');
  assert.deepEqual(pr.blob.unparsed, ['PROBE BLOB listed=0', 'PROBE BLOB name=x y'], 'but it is reported, so "no blob line" can never again hide printed output');
});

test('the listing Job shell prints the HTTP status each attempt and the first 300 bytes of the response on a non-match (under a stub wget)', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  const d = mkdtempSync(join(tmpdir(), 'dcp-j-')); const dp = d.replace(/\\/g, '/');
  try {
    writeFileSync(join(d, 'wget'), ['#!/bin/sh', 'for a in "$@"; do [ "$a" = "--post-data" ] && { printf \'{"access_token":"tok123"}\'; exit 0; }; done',
      "o=''; while [ $# -gt 0 ]; do case \"$1\" in -O) o=$2; shift ;; esac; shift; done", 'printf \'<EnumerationResults><Prefix>t/</Prefix><Blobs><Blob><Name>t/2026/a/b/other</Name></Blob></Blobs></EnumerationResults>\' > "$o"', "echo '  HTTP/1.1 200 OK' >&2", 'exit 0', ''].join('\n'), { mode: 0o755 });
    writeFileSync(join(d, 'ft'), 'federated');
    writeFileSync(join(d, 'job.sh'), blobListJobShell());
    const env = { ...process.env, PATH: `${dp}:${process.env.PATH}`, LIST_TRIES: '2', LIST_PAUSE: '0', LIST_DIR: dp, AZURE_AUTHORITY_HOST: 'https://login.example/', AZURE_CLIENT_ID: 'c', AZURE_TENANT_ID: 't', AZURE_FEDERATED_TOKEN_FILE: `${dp}/ft`, ENDPOINT: 'https://acct.blob.core.windows.net', CONTAINER: 'pixel', PREFIX: 't/', SOP: SOP, LOOM_STORAGE_SCOPE_ENC: 's' };
    const r = spawnSync('sh', ['job.sh'], { cwd: d, encoding: 'utf8', env });
    const pr = parseReceiptLogs(r.stdout.split(/\r?\n/).map((l) => (l.startsWith('BLOB ') ? `PROBE blob ${l.slice(5)}` : l)).join('\n'));
    assert.deepEqual(pr.blob.names, ['t/2026/a/b/other'], r.stdout + r.stderr); assert.equal(pr.blob.listed, 1); assert.equal(pr.blob.http, '200');
    assert.match(pr.blob.resp, /EnumerationResults/, 'the list response head is reported on a non-match');
    assert.doesNotMatch(r.stdout, /tok123/, 'the bearer is never printed');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('issuer allowlist: the pinned value is the 22-char literal, and each way of breaking it FAILs', () => {
  assert.equal(ISSUER.length, 22, 'matches the 22 B observed live');
  assert.equal(expectedIssuerOfPatientId(parsePart10(sentDcm()).els), ISSUER, 'the runner derives the literal from the sent dataset');
  assert.equal(javaHashHex('Hello'), '042628B2', 'Java "Hello".hashCode() = 69609650 = 0x042628B2 (zero-padded)');
  const s = sentDcm();
  // breaking value 1: right shape, wrong hash (B9801C17 -> B9801C18)
  const wrong = judgeWadoBytes(compareWado(s, multipart(returnedDcm(s, addAt(shortEl(0x0010, 0x0021, 'LO', 'DCM4CHEE.B9801C18.null'))))));
  assert.equal(wrong.verdict, 'fail'); assert.ok(wrong.detail.some((l) => /^ADDED-WRONG-VALUE \(0010,0021\) LO sent=- returned=22B$/.test(l)), wrong.detail.join('\n'));
  // breaking value 2: present in sent with value X, returned changed (a CHANGE, never an addition)
  const cut = s.indexOf(Buffer.from([0x20, 0x00, 0x0d, 0x00]));
  const withIssuer = Buffer.concat([s.subarray(0, cut), shortEl(0x0010, 0x0021, 'LO', 'SITE-A'), s.subarray(cut)]);
  const changed = judgeWadoBytes(compareWado(withIssuer, multipart(returnedDcm(withIssuer, (d) => inDs(d, 'SITE-A', 'SITE-B')))));
  assert.equal(changed.verdict, 'fail'); assert.ok(changed.detail.some((l) => /^CHANGED \(0010,0021\) LO/.test(l)), changed.detail.join('\n'));
  const same = judgeWadoBytes(compareWado(withIssuer, multipart(returnedDcm(withIssuer))));
  assert.equal(same.verdict, 'pass', 'positive control: a sent issuer returned unchanged is equivalence, not an addition');
  // breaking value 3: the allowlist relaxed to accept anything. The rule MUST carry a computed expectation, not a bare tag.
  for (const w of WADO_MAY_ADD) assert.equal(typeof w.expected, 'function', 'an allowlist entry without an expected-value function accepts any value');
  assert.equal(WADO_MAY_ADD.length, 1); assert.equal(WADO_MAY_ADD[0].tag, 0x00100021);
});

// ---- #5555: node maintenance honesty, preflight, blob-grant argv --------------------------------------------------------------

import { PREFLIGHT_MARGIN_MIN, phaseKill, preflightMaintenance, windowsTouching } from '../../measure/health/lhds-dicom-probe-run.mjs';

const T0 = Date.parse('2026-12-07T22:00:00Z'); // a Monday
const NODE = 'aks-engines-1234-vmss000000';
const POD_N = { uid: POD, restarts: 0, node: NODE };
const REBOOT = { node: NODE, reason: 'Rebooted', t: '2026-12-07T22:31:00Z' };
const OTHER_POD = '99999999-2222-3333-4444-555555555555';

test('archive_restarts: replaced pod + a Rebooted event on ITS node is UNMEASURED naming node, reason and time (value that breaks it: no node event -> FAIL)', () => {
  const gone = fin({ pods: [{ uid: OTHER_POD, restarts: 0, node: NODE }] });
  const v = kv({ fin: gone, before: { pods: [POD_N] }, crons, nodeEvents: [REBOOT], windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'unmeasured');
  assert.match(v.archive_restarts.note, new RegExp(`replaced by node maintenance \\(${NODE} Rebooted 2026-12-07T22:31:00Z\\).*not evidenced either way`));
  assert.equal(overallCode(Object.values(v)), 2, 'an unmeasured step with no fail is exit 2');
});

test('archive_restarts: replaced pod, NO node event, last-terminated OOMKilled -> FAIL naming OOMKilled and the exit code', () => {
  const gone = fin({ pods: [{ uid: OTHER_POD, restarts: 0 }] });
  const v = kv({ fin: gone, before: { pods: [POD_N] }, crons, nodeEvents: [], lastSeen: { [POD]: { ...POD_N, term: 'OOMKilled', exit: 137 } }, windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'fail');
  assert.match(v.archive_restarts.note, /no node maintenance event explains it; last-terminated reason OOMKilled \(exit 137\)/);
});

test('archive_restarts: OOMKilled on a node that ALSO rebooted stays FAIL; a reboot on ANOTHER node, or from before the window, explains nothing', () => {
  const oom = { ...POD_N, term: 'OOMKilled', exit: 137 };
  let v = kv({ fin: fin({ pods: [{ ...oom, restarts: 1 }] }), before: { pods: [POD_N] }, crons, nodeEvents: [REBOOT], windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'fail'); assert.match(v.archive_restarts.note, /OOMKilled/);
  const gone = fin({ pods: [{ uid: OTHER_POD, restarts: 0 }] });
  v = kv({ fin: gone, before: { pods: [POD_N] }, crons, nodeEvents: [{ ...REBOOT, node: 'aks-other-vmss000003' }], windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'fail', 'another node rebooting does not explain this pod');
  v = kv({ fin: gone, before: { pods: [POD_N] }, crons, nodeEvents: [{ ...REBOOT, t: '2026-12-07T21:40:00Z' }], windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'fail', 'an event before the run started explains nothing');
});

test('archive_restarts: pod not replaced and unchanged is still PASS even with node events present', () => {
  const v = kv({ fin: fin(), before: before(), crons, nodeEvents: [REBOOT], windowStartMs: T0 });
  assert.equal(v.archive_restarts.verdict, 'pass');
});

test('load: missing summary + maintenance on the load pod node names the event; without one it keeps the plain unmeasured note', () => {
  let v = kv({ fin: { pods: [POD_N] }, before: before(), crons, nodeEvents: [REBOOT], loadNode: NODE, windowStartMs: T0 });
  assert.equal(v.load.verdict, 'unmeasured'); assert.match(v.load.note, /maintenance in the run window \(aks-engines-1234-vmss000000 Rebooted/);
  v = kv({ fin: { pods: [POD_N] }, before: before(), crons, nodeEvents: [], loadNode: NODE, windowStartMs: T0 });
  assert.equal(v.load.verdict, 'unmeasured'); assert.doesNotMatch(v.load.note, /maintenance/); assert.match(v.load.note, /not established/);
});

test('parseKillLogs reads node, term, exit, nodeevent and loadpod lines; a forged nodeevent reason is dropped', () => {
  const p = parseKillLogs([`KILL pod uid=${POD} restarts=1 node=${NODE} term=OOMKilled exit=137`, `KILL nodeevent node=${NODE} reason=Rebooted t=2026-12-07T22:31:00Z`,
    `KILL nodeevent node=${NODE} reason=Pwned t=unknown`, `KILL loadpod node=${NODE}`].join('\n'));
  assert.deepEqual(p.pods, [{ uid: POD, restarts: 1, node: NODE, term: 'OOMKilled', exit: 137 }]);
  assert.deepEqual(p.nodeEvents, [REBOOT]); assert.equal(p.loadNode, NODE);
});

test('kill.sh sample emits node / term / exit / nodeevent / loadpod lines under a stub kubectl (the output grammar the parser reads)', (t) => {
  const d = mkdtempSync(join(tmpdir(), 'dcp-k-')); t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'kubectl'), `#!/bin/sh
case "$*" in
  *"get events"*) printf 'Rebooted ${NODE} 2026-12-07T22:31:00Z\\nNodeReady ${NODE} 2026-12-07T22:35:00Z\\n' ;;
  *"get pods"*"loom.health/tenant"*) printf '${POD}|${NODE}|1,OOMKilled,137 \\n' ;;
  *"get pods"*"app=lhds"*|*"get pods"*"-n aks-command"*) echo ${NODE} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(d, 'kill.sh'), renderKillScript({ tenant: T, durationS: 600 }));
  const r = spawnSync('sh', ['kill.sh', 'sample'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${d}:${process.env.PATH}`, TMPDIR: d } });
  const p = parseKillLogs(r.stdout);
  assert.deepEqual(p.pods, [{ uid: POD, restarts: 1, node: NODE, term: 'OOMKilled', exit: 137 }], r.stdout + r.stderr);
  assert.deepEqual(p.nodeEvents, [REBOOT], 'NodeReady is not a disruption and must be filtered; Rebooted must pass');
  assert.equal(p.loadNode, NODE);
});

const WEEKLY = (extra = {}) => ({ name: 'aksManagedNodeOSUpgradeSchedule', maintenanceWindow: { schedule: { weekly: { dayOfWeek: 'Sunday', intervalWeeks: 1 } }, durationHours: 4, utcOffset: '+00:00', startTime: '06:00', ...extra } });
const KC = (durationMin = 200) => ({ aksRg: 'rg', aksName: 'aks', aksSub: '', durationMin });
const execList = (list, code = 0) => { const seen = []; return { seen, exec: async (cmd, args) => { seen.push([cmd, ...args]); return { code, stdout: JSON.stringify(list), stderr: code ? 'AuthorizationFailed' : '' }; } }; };

test('windowsTouching: Sunday 06:00 +00:00 for 4 h touches a range crossing it and not one ending exactly at its start (boundary)', () => {
  const sun = Date.parse('2026-12-13T06:00:00Z');
  assert.equal(windowsTouching(WEEKLY(), sun - 3600000, sun + 1).hits.length, 1);
  assert.equal(windowsTouching(WEEKLY(), sun - 3600000, sun).hits.length, 0, 'a run ending exactly at the window start does not overlap');
  assert.equal(windowsTouching(WEEKLY(), sun + 4 * 3600000, sun + 5 * 3600000).hits.length, 0, 'a run starting exactly at the window end does not overlap');
  assert.equal(windowsTouching(WEEKLY({ utcOffset: '-06:00' }), sun - 3600000, sun + 1).hits.length, 0, 'the offset moves the window to 12:00Z');
  assert.match(windowsTouching({ name: 'x', maintenanceWindow: { schedule: { relativeMonthly: {} }, durationHours: 4, utcOffset: '+00:00', startTime: '06:00' } }, 0, 1).unsupported, /not daily/);
});

test('preflight: a run from Mon 22:00Z does not touch Sunday 06:00; one started Sun 03:00Z does -> refuse naming the window; edges are exact', async () => {
  const ok = await preflightMaintenance(KC(), execList([WEEKLY()]), T0);
  assert.equal(ok.ok, true, ok.note);
  const sat = Date.parse('2026-12-13T03:00:00Z');
  const bad = await preflightMaintenance(KC(), execList([WEEKLY()]), sat);
  assert.equal(bad.ok, false); assert.match(bad.note, /overlaps the AKS maintenance window aksManagedNodeOSUpgradeSchedule 2026-12-13T06:00:00.000Z/);
  const edge = Date.parse('2026-12-13T06:00:00Z') - (200 + PREFLIGHT_MARGIN_MIN) * 60000;
  assert.equal((await preflightMaintenance(KC(), execList([WEEKLY()]), edge)).ok, true, 'run ends exactly at window start');
  assert.equal((await preflightMaintenance(KC(), execList([WEEKLY()]), edge + 1000)).ok, false, 'one second later it overlaps');
});

test('preflight: no configuration and an unreadable list proceed with a disclosure; an unsupported schedule refuses; the call is `az aks maintenanceconfiguration list`', async () => {
  const none = execList([]); const r0 = await preflightMaintenance(KC(), none, T0);
  assert.equal(r0.ok, true); assert.match(r0.note, /no maintenance configuration/);
  assert.deepEqual(none.seen[0].slice(0, 4), ['az', 'aks', 'maintenanceconfiguration', 'list']);
  const r1 = await preflightMaintenance(KC(), execList([], 1), T0);
  assert.equal(r1.ok, true); assert.match(r1.note, /NOT ruled out/);
  const r2 = await preflightMaintenance(KC(), execList([{ name: 'x', maintenanceWindow: { schedule: { relativeMonthly: {} }, durationHours: 4, utcOffset: '+00:00', startTime: '06:00' } }]), T0);
  assert.equal(r2.ok, false); assert.match(r2.note, /cannot establish/);
});

test('phaseKill refuses before minting anything when the plan overlaps the window: exit 2, only the maintenance list ran, VERDICT UNMEASURED', async () => {
  const out = []; let calls = 0;
  const sat = Date.parse('2026-12-13T03:00:00Z');
  const exec = async () => { calls++; return { code: 0, stdout: JSON.stringify([WEEKLY()]), stderr: '' }; };
  const code = await phaseKill({ ...KC(), a: 'dc-a', b: 'dc-b' }, { exec, now: () => sat, out: (s) => out.push(s) });
  assert.equal(code, 2); assert.equal(calls, 1); assert.ok(out.some((l) => /preflight maintenance window: REFUSED/.test(l)));
  assert.ok(out.some((l) => /VERDICT UNMEASURED/.test(l)));
});

test('blob grant argv is exactly `role assignment create --assignee <appId> --role ... --scope ... -o none` with NO --assignee-principal-type (valid only beside --assignee-object-id)', async () => {
  const GUID = '11111111-2222-3333-4444-555555555555';
  const SCOPE = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/pixa1';
  let argv;
  const exec = async (cmd, args) => { if (args[0] === 'role') argv = args; return { code: 0, stdout: args[0] === 'account' ? GUID : args[0] === 'resource' ? SCOPE : '', stderr: '' }; };
  await grantBlobReader({ aksSub: '' }, { exec }, 'pixa1');
  assert.deepEqual(argv, ['role', 'assignment', 'create', '--assignee', GUID, '--role', 'Storage Blob Data Reader', '--scope', SCOPE, '-o', 'none']);
});

// ---- #5555 kill run 47982744625: load SOP UID, fail-fast at zero successes, per-status failure counts ------------------------

import { LOAD_ABORT_AT, MIN_KILL_TTL_S, SECRET_PROPAGATION_S, killRefreshCadence, killTokenTtl } from '../../measure/health/lhds-dicom-probe-run.mjs';

// ---- #5555 kill run 47982744625: the load token expired between refreshes (300 s health AS token, 600 s cadence) --------------

// LITERAL, not the module's constant: a control derived from the subject cannot witness it. Kubelet Secret-volume sync (60 s) + Secret cache TTL.
const LAG_S = 120;
const cadenceAt = (expiresIn) => killRefreshCadence(killTokenTtl({ claims: { decoded: true }, expiresIn, nowS: 1_765_000_000 }));

test('kill token cadence: a 300 s expires_in (the health AS ACCESS_TOKEN_TTL_S) is refreshed so that cadence + 120 s Secret lag < 300; the old 600 s cadence breaks it', () => {
  const c = cadenceAt(300);
  assert.equal(c.ok, true, c.note);
  assert.ok(c.refreshS + LAG_S < 300, `refresh every ${c.refreshS} s + ${LAG_S} s propagation must stay under the 300 s token life; the pre-fix runner ignored expires_in, assumed 1200 s and refreshed every 600 s (600 + 120 = 720 > 300)`);
  assert.equal(c.refreshS, 100, 'min(900, 300 - 150, 300 / 3) = 100');
  assert.ok(SECRET_PROPAGATION_S >= LAG_S, 'the module must not assume a shorter propagation lag than the kubelet default');
});

test('kill token cadence: every TTL from the 200 s floor up keeps cadence + 120 s lag under the TTL (ttl/2 breaks it at 200 and 240); below 200 s it refuses', () => {
  for (const ttl of [MIN_KILL_TTL_S, 240, 300, 600, 1200, 3600, 86400]) {
    const c = cadenceAt(ttl);
    assert.equal(c.ok, true, `${ttl}: ${c.note}`);
    assert.ok(c.refreshS >= 30 && c.refreshS <= 900, `${ttl}: cadence ${c.refreshS} out of [30, 900]`);
    assert.ok(c.refreshS + LAG_S < ttl, `ttl ${ttl}: cadence ${c.refreshS} + ${LAG_S} s lag must be < ${ttl} (ttl/2 gives ${Math.floor(ttl / 2)} + ${LAG_S}, which breaks this at 200 and 240)`);
  }
  assert.equal(MIN_KILL_TTL_S, 200);
  const short = cadenceAt(MIN_KILL_TTL_S - 1);
  assert.equal(short.ok, false); assert.match(short.note, /199 s is below 200 s/);
});

test('kill token ttl: the SHORTER of exp-derived and expires_in wins (clock skew); expires_in is used when no exp; missing, zero, negative or non-numeric expires_in is UNKNOWN (no 1200 s default)', () => {
  assert.equal(killTokenTtl({ claims: { exp: 1_765_000_300 }, expiresIn: 9999, nowS: 1_765_000_000 }), 300);
  assert.equal(killTokenTtl({ claims: { exp: 1_765_000_400 }, expiresIn: 300, nowS: 1_765_000_000 }), 300, 'runner clock 100 s behind the issuer: exp says 400 s, the token lives 300 s; taking exp alone (400) breaks this');
  assert.equal(killTokenTtl({ claims: { exp: 1_765_000_250 }, expiresIn: 300, nowS: 1_765_000_000 }), 250, 'runner clock 50 s ahead: exp-derived 250 is shorter; taking expires_in alone (300) breaks this');
  assert.equal(killTokenTtl({ claims: {}, expiresIn: 300, nowS: 0 }), 300);
  assert.equal(killTokenTtl({ claims: {}, expiresIn: '300', nowS: 0 }), 300, 'a JSON string expires_in is still a lifetime');
  for (const bad of [undefined, null, '', 0, -5, 'abc']) assert.equal(killTokenTtl({ claims: {}, expiresIn: bad, nowS: 0 }), undefined, `expires_in=${JSON.stringify(bad)} must be unknown, never 1200`);
  const u = killRefreshCadence(undefined);
  assert.equal(u.ok, false); assert.match(u.note, /token lifetime unknown/);
});

const phaseKillWith = async (expiresIn) => {
  const seen = []; const out = [];
  const exec = async (cmd, args) => { seen.push(args.join(' ')); return args[1] === 'maintenanceconfiguration' ? { code: 0, stdout: '[]', stderr: '' } : { code: 1, stdout: '', stderr: 'stub' }; };
  const mintToken = async (a) => ({ accessToken: `tok-${a.tenant}`, clientId: `fc-${a.tenant}`, scope: '', expiresIn, claims: { decoded: true, tenantOk: true, issOk: true, expOk: true, aud: 'x' } });
  const fetchImpl = async () => new Response(JSON.stringify({ data: { status: 'disabled' } }), { status: 200 });
  const code = await phaseKill({ ...KC(), a: T, b: 'dc-b-1', publicBase: 'https://stamp.example.test', cpUrl: 'https://cp.example.test', cpToken: 'cp', issuerPath: '/auth' },
    { exec, mintToken, fetchImpl, now: () => T0, sleep: async () => {}, out: (s) => out.push(s) });
  return { code, out, invoked: seen.filter((s) => s.startsWith('aks command invoke')) };
};

test('phaseKill fails CLOSED when the token lifetime is unknown: exit 2, UNMEASURED named, no load Job invoked; a 300 s expires_in proceeds at a 100 s cadence', async () => {
  const u = await phaseKillWith(undefined);
  assert.equal(u.code, 2);
  assert.ok(u.out.some((l) => /UNMEASURED: token lifetime unknown/.test(l)), u.out.join('\n'));
  assert.equal(u.invoked.length, 0, 'the load must not start on an assumed lifetime (the pre-fix runner assumed 1200 s and started)');
  const k = await phaseKillWith(300);
  assert.ok(k.out.some((l) => /token life 300 s .*refreshed every 100 s/.test(l)), `positive control: a known lifetime reaches setup: ${k.out.join('\n')}`);
  assert.ok(k.invoked.length >= 1, 'with a known lifetime the setup invoke is attempted');
});

test('phaseKill stops waiting when a refresh sample shows the load done=1 (fail-fast abort): final is invoked after ONE 100 s sleep, not after the 200-minute window', async () => {
  const DONE = 'KILL abort reason=zero_ok attempts=50\nKILL loadstatus 500=50\nKILL load attempts=50 ok=0 fail=50 first_ok=0 last_ok=0 last_status=500 done=1';
  const LOGS = { setup: 'KILL setup ok image=acr.example/pg:1', refresh: `KILL refresh ok\n${DONE}`, final: `KILL final complete=yes\nKILL pod uid=${POD} restarts=0\n${DONE}`, cleanup: 'KILL cleanup ok' };
  let clock = T0; const slept = []; const actions = []; const out = [];
  const exec = async (cmd, args) => {
    if (args[1] === 'maintenanceconfiguration') return { code: 0, stdout: '[]', stderr: '' };
    const action = /^sh kill\.sh (\w+)$/.exec(args[args.indexOf('--command') + 1] ?? '')?.[1];
    actions.push(action);
    return { code: 0, stdout: JSON.stringify({ provisioningState: 'Succeeded', exitCode: 0, logs: LOGS[action] ?? '' }), stderr: '' };
  };
  const mintToken = async (a) => ({ accessToken: `tok-${a.tenant}`, clientId: `fc-${a.tenant}`, scope: '', expiresIn: 300, claims: { decoded: true, tenantOk: true, issOk: true, expOk: true, aud: 'x' } });
  const fetchImpl = async () => new Response(JSON.stringify({ data: { status: 'disabled' } }), { status: 200 });
  const code = await phaseKill({ ...KC(), a: T, b: 'dc-b-1', publicBase: 'https://stamp.example.test', cpUrl: 'https://cp.example.test', cpToken: 'cp', issuerPath: '/auth' },
    { exec, mintToken, fetchImpl, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; }, out: (s) => out.push(s) });
  assert.deepEqual(actions, ['setup', 'refresh', 'final', 'cleanup'], out.join('\n'));
  // Without the early stop the loop keeps refreshing to the end of the 12000 s window and then sleeps the rest: total slept ~12000000 ms.
  assert.deepEqual(slept, [100_000], `one refresh interval only; the mutant (no early stop) sleeps ${KC().durationMin * 60_000} ms in total`);
  assert.ok(out.some((l) => /the load Job finished at \+100 s \(aborted: 0 of 50 succeeded\)/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => /step load FAIL aborted early: 0 of 50 succeeded/.test(l)), 'positive: the final sample was judged');
  assert.equal(code, 1, 'an aborted load is a FAIL');
});

/**
 * Run the RENDERED load.sh (not a transcription of it) under sh with stub curl/sleep. Only its absolute mount paths are re-pointed at a temp dir; the UID
 * expression, the client invocation, the counters and the KILL lines are the shipped text. `plan` is an ORDERED list of [status, sh case pattern over
 * the attempt n] (an object would reorder numeric keys); a status of 000 makes the stub behave like curl with no HTTP answer (prints 000, exits 7).
 * `binary` splices the REAL stowTemplate parts (multipart header + 128-byte zero preamble) instead of text markers.
 * The stub curl keeps the exact bytes `--data-binary @file` would send. A stub wget models BusyBox wget --post-file, which reads the file and sends
 * strlen() of it (networking/wget.c), i.e. the bytes up to the first NUL: it exists so a regression back to wget is measured at the byte count it causes.
 */
const runLoad = (t, { plan, dur, binary = false }) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) { t.skip('no sh on this host'); return undefined; }
  const d = mkdtempSync(join(tmpdir(), 'dcp-l-')); t.after(() => rmSync(d, { recursive: true, force: true }));
  const dp = d.replace(/\\/g, '/');
  const node = process.execPath.replace(/\\/g, '/');
  for (const x of ['tpl', 'bodies']) spawnSync('mkdir', ['-p', `${dp}/${x}`]);
  const tpl = stowTemplate({ study: STUDY, series: SERIES, date: '20261202' });
  const parts = binary ? [tpl.p0, tpl.p1, tpl.p2] : ['<P0>', '<P1>', '<P2>'].map((s) => Buffer.from(s));
  parts.forEach((b, i) => writeFileSync(join(d, 'tpl', `p${i}`), b));
  writeFileSync(join(d, 'hdr'), 'Authorization: Bearer t');
  // A third plan element is curl's exit code for that attempt; a 000 without one exits 7, anything else 0.
  const cases = plan.map(([st, range, rc]) => `  ${range}) st=${st}; rc=${rc ?? (String(st) === '000' ? 7 : 0)} ;;`).join('\n');
  const head = `#!/bin/sh
n=$(( $(cat "${dp}/count" 2>/dev/null || echo 0) + 1 )); echo $n > "${dp}/count"
printf '%s\\n' "$*" >> "${dp}/args"
st=500; rc=0
case $n in
${cases}
esac
`;
  writeFileSync(join(d, 'curl'), `${head}while [ $# -gt 0 ]; do [ "$1" = --data-binary ] && cp "\${2#@}" "${dp}/bodies/$n"; shift; done
printf '%s' "$st"
[ "$rc" = 0 ] || echo "curl: ($rc) STUB-STDERR-MUST-NOT-BE-ECHOED" >&2
exit $rc
`, { mode: 0o755 });
  writeFileSync(join(d, 'wget'), `${head}while [ $# -gt 0 ]; do [ "$1" = --post-file ] && "${node}" -e "const fs=require('fs');const b=fs.readFileSync(process.argv[1]);const z=b.indexOf(0);fs.writeFileSync(process.argv[2],z<0?b:b.subarray(0,z))" "$2" "${dp}/bodies/$n"; shift; done
case "$st" in 2??) exit 0 ;; esac
exit 1
`, { mode: 0o755 });
  writeFileSync(join(d, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // A counting clock: load.sh reads only `date +%s` (once for END, twice per attempt), so DUR=2 is ~19 attempts on ANY host. A wall clock made the
  // attempt count depend on process-spawn speed: on a slow Windows host DUR=2 s ran 2 attempts and a plan's n=3 case was never reached.
  writeFileSync(join(d, 'date'), `#!/bin/sh\nc=$(( $(cat "${dp}/dcount" 2>/dev/null || echo 0) + 1 )); echo $c > "${dp}/dcount"\necho $(( 1796790000 + c / 20 ))\n`, { mode: 0o755 });
  const script = renderLoadScript().replaceAll('/tpl/', `${dp}/tpl/`).replaceAll('/tok/hdr', `${dp}/hdr`);
  writeFileSync(join(d, 'load.sh'), script);
  // A load that never aborts (the fail-fast mutant) would run to DUR=100000 s; the timeout kills it so the abort assertion fails instead of the suite hanging.
  const r = spawnSync('sh', ['load.sh'], { cwd: d, encoding: 'utf8', timeout: 90000, env: { ...process.env, PATH: `${dp}:${process.env.PATH}`, TMPDIR: dp, DUR: String(dur), PFX: tpl.prefix, CT: 'x', GW: 'http://gw' } });
  const count = Number(readFileSync(join(d, 'count'), 'utf8').trim());
  const bodies = []; const uids = [];
  for (let i = 1; i <= count; i++) {
    const b = readFileSync(join(d, 'bodies', String(i)));
    bodies.push(b);
    if (binary) continue;
    const m = /^<P0>(.*)<P1>(.*)<P2>$/s.exec(b.toString('latin1'));
    assert.ok(m, `body ${i} is not p0 uid p1 uid p2: ${b.toString('latin1').slice(0, 120)}`);
    assert.equal(m[1], m[2], 'both splice points must carry the same UID');
    uids.push(m[1]);
  }
  return { r, uids, bodies, tpl, prefix: tpl.prefix, args: readFileSync(join(d, 'args'), 'utf8'), dp, parsed: parseKillLogs(r.stdout) };
};

test('load.sh sends the WHOLE binary STOW body (NULs included): every received body is byte-identical to the STOW body for its UID; truncation at the first NUL (BusyBox wget) breaks it', (t) => {
  const x = runLoad(t, { plan: [[200, '*']], dur: 2, binary: true });
  if (!x) return;
  const firstNul = x.tpl.p0.indexOf(0);
  assert.ok(firstNul > 0 && firstNul < x.tpl.p0.length, 'positive control: the template really carries a NUL before the first UID splice (the DICOM preamble)');
  assert.ok(x.bodies.length >= 1, x.r.stderr);
  for (const b of x.bodies) {
    const full = x.tpl.p0.length + x.tpl.p1.length + x.tpl.p2.length + 2 * (SOP_UID_LEN);
    assert.equal(b.length, full, `received ${b.length} bytes; the full body is ${full}; BusyBox wget --post-file sends only ${firstNul} (cut at the first NUL)`);
    const sop = b.subarray(x.tpl.p0.length, x.tpl.p0.length + SOP_UID_LEN).toString('latin1');
    assert.ok(sop.startsWith(x.prefix), `the spliced UID ${sop} sits right after p0`);
    assert.ok(b.equals(stowBody(buildDicom({ study: STUDY, series: SERIES, sop, date: '20261202' }))), 'the received bytes must equal the STOW body built directly for that UID');
  }
  assert.match(x.args, new RegExp(`-H @${x.dp}/hdr`), 'the token goes to curl as a header FILE');
  assert.doesNotMatch(x.args, /Bearer/, 'and never as an argument');
});

test('load.sh SOP UID (run from the rendered script): 48 chars, last component 20 digits with no leading zero, accepted by the gateway grammar, unique per attempt; the pre-fix printf %020d form is rejected', (t) => {
  const x = runLoad(t, { plan: [[200, '*']], dur: 2 });
  if (!x) return;
  const re = gwUid();
  assert.ok(x.uids.length >= 2, `need >= 2 attempts to check uniqueness, got ${x.uids.length}: ${x.r.stderr}`);
  for (const u of x.uids) {
    assert.equal(u.length, SOP_UID_LEN, `${u}: stowTemplate splices exactly ${SOP_UID_LEN} chars`);
    const last = u.slice(x.prefix.length);
    assert.match(last, /^[1-9][0-9]{19}$/, `${u}: the last component must be 20 digits starting non-zero; the pre-#5555 load printed printf '%020d' (now*100000+n) = 00000<15 digits>, which breaks this`);
    assert.ok(re.test(u), `${u} must pass the gateway UID grammar (the zero-padded load UID failed it on every one of 2384 STOWs in run 47982744625)`);
  }
  assert.equal(new Set(x.uids).size, x.uids.length, 'every attempt must carry a fresh SOP UID');
  // positive control: the OLD shape (a 20-char last component with a leading zero, which is what printf '%020d' of a 15-digit value gives) is rejected by
  // the same grammar, so this test can fail. Built in JS: handing a leading-zero literal back to sh printf risks an octal read.
  const old = `0${x.uids[0].slice(x.prefix.length + 1)}`;
  assert.equal(old.length, 20); assert.equal(old[0], '0');
  assert.equal(re.test(`${x.prefix}${old}`), false, `${x.prefix}${old} (the %020d form) must be REJECTED`);
});

test(`load.sh fail-fast: zero successes after ${LOAD_ABORT_AT} attempts aborts with an abort line, per-status counts, status changes and a done=1 summary`, (t) => {
  const x = runLoad(t, { plan: [[500, '[1-9]|[12][0-9]|30'], [401, '*']], dur: 100000 });
  if (!x) return;
  const p = x.parsed;
  assert.deepEqual(p.abort, { reason: 'zero_ok', attempts: LOAD_ABORT_AT }, `no abort line: ${x.r.stdout.slice(-400)} ${x.r.stderr}`);
  assert.deepEqual(p.load, { attempts: LOAD_ABORT_AT, ok: 0, fail: LOAD_ABORT_AT, firstOk: 0, lastOk: 0, lastStatus: '401', done: true }, 'the final summary must still match the K.load grammar with done=1');
  assert.deepEqual(p.loadStatus, [{ status: '500', count: 30 }, { status: '401', count: 20 }], 'a count that ignores the flip at n=31 (all 500 or all 401) breaks this');
  assert.deepEqual(p.statusChanges.map((c) => [c.n, c.from, c.to]), [[1, 'start', '500'], [31, '500', '401']]);
  const v = kv({ fin: { ...p, complete: true, pods: [{ uid: POD, restarts: 0 }] }, before: before(), crons });
  assert.equal(v.load.verdict, 'fail'); assert.match(v.load.note, new RegExp(`aborted early: 0 of ${LOAD_ABORT_AT} succeeded`));
  assert.equal(v.stow_failures.verdict, 'fail'); assert.match(v.stow_failures.note, /failures by status: 500=30 401=20; status changes: n=1 start->500, n=31 500->401/);
  assert.equal(overallCode(Object.values(v)), 1, 'an aborted run is a FAIL, never unmeasured or pass');
});

test('load.sh status from curl %{http_code}: no answer reads 000 (distinct from any HTTP status), 202 counts as ok (2xx), 401 is a failure', (t) => {
  const x = runLoad(t, { plan: [['000', '1'], [202, '2'], [401, '3'], [200, '*']], dur: 2 });
  if (!x) return;
  const p = x.parsed;
  assert.deepEqual(p.failLines.map((f) => [f.n, f.status]), [[1, '000'], [3, '401']], `000 must stay 000 (a parse that maps it to none/500 breaks this) and 202 must not fail (a 200-only ok breaks this): ${x.r.stdout}`);
  assert.deepEqual(p.loadStatus, [{ status: '000', count: 1 }, { status: '401', count: 1 }]);
  assert.deepEqual(p.statusChanges.slice(0, 3).map((c) => [c.n, c.from, c.to]), [[1, 'start', '000'], [2, '000', 'ok'], [3, 'ok', '401']], `the 202 at n=2 is ok: ${x.r.stdout}`);
  assert.equal(p.load.firstOk > 0, true, 'positive: first_ok was stamped by the 202');
});

test('load.sh does NOT abort once any STOW succeeded (one early 500, then 200s): no abort line, done=1, the 500 is still counted', (t) => {
  const x = runLoad(t, { plan: [[500, '1'], [200, '*']], dur: 3 });
  if (!x) return;
  const p = x.parsed;
  assert.equal(p.abort, undefined, 'a run with successes must run to END (a fail-fast on any failure would break this)');
  assert.equal(p.load.done, true); assert.ok(p.load.ok >= 1, x.r.stdout);
  assert.deepEqual(p.loadStatus, [{ status: '500', count: 1 }]);
});

/** kill.sh setup under a stub kubectl. `podImage` is what `kubectl get pod <self>` prints; undefined makes that call fail. Returns stdout + the Job YAML. */
const runSetup = (t, { podImage, hostname = 'command-5f2a9c' }) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) { t.skip('no sh on this host'); return undefined; }
  const d = mkdtempSync(join(tmpdir(), 'dcp-s-')); t.after(() => rmSync(d, { recursive: true, force: true }));
  const dp = d.replace(/\\/g, '/');
  writeFileSync(join(d, 'kubectl'), `#!/bin/sh
echo "$*" >> "${dp}/calls"
case "$*" in
  "get ns aks-command -o name") echo namespace/aks-command ;;
  "get pod ${hostname} -n aks-command -o jsonpath={.spec.containers[0].image}") ${podImage === undefined ? 'echo "Error from server (Forbidden)" >&2; exit 1' : `printf '%s' '${podImage}'`} ;;
  *"--dry-run=client"*) echo 'kind: x' ;;
  "apply --server-side --force-conflicts -f "*) f=$(echo "$*" | sed 's/.* -f //'); case "$f" in *.job) cp "$f" "${dp}/job.yaml" ;; esac ;;
  "delete job"*) ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(d, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(d, 'kill.sh'), renderKillScript({ tenant: T, durationS: 12000 }));
  for (const f of ['load.sh', 'p0', 'p1', 'p2', 'hdrA']) writeFileSync(join(d, f), 'x');
  const r = spawnSync('sh', ['kill.sh', 'setup'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${dp}:${process.env.PATH}`, TMPDIR: dp, HOSTNAME: hostname } });
  let job = ''; try { job = readFileSync(join(d, 'job.yaml'), 'utf8'); } catch { /* not applied */ }
  return { r, job, parsed: parseKillLogs(r.stdout), calls: readFileSync(join(d, 'calls'), 'utf8') };
};

test('kill.sh setup runs the load in the command pod\'s OWN image (read from its pod spec), never the refresher busybox image', (t) => {
  const img = 'mcr.microsoft.com/aks/command/runtime:2026.12.01';
  const x = runSetup(t, { podImage: img });
  if (!x) return;
  assert.deepEqual(x.parsed.setup, { ok: true, image: img }, x.r.stdout + x.r.stderr);
  // Exact line compare (no regex built from the image string): breaks if the Job's image line is any other image, e.g. the refresher's.
  assert.ok(x.job.split('\n').some((l) => l.trim() === `image: ${img}`), `the Job must run exactly ${img}: ${x.job}`);
  assert.doesNotMatch(x.calls, /initContainers\[0\].image/, 'the refresher CronJob image is no longer consulted');
});

test('kill.sh setup with an unreadable command-pod image emits `KILL setup error=no_command_image` and applies NO Job (no silent fallback); the runner reads it as not started', (t) => {
  const x = runSetup(t, { podImage: undefined });
  if (!x) return;
  assert.deepEqual(x.parsed.setup, { ok: false, error: 'no_command_image' }, x.r.stdout + x.r.stderr);
  assert.equal(x.job, '', 'no Job may be applied when the image is unknown');
  assert.doesNotMatch(x.calls, /initContainers\[0\].image/, 'and the busybox refresher image is not a fallback');
  const bad = runSetup(t, { podImage: 'evil;image' });
  assert.deepEqual(bad.parsed.setup, { ok: false, error: 'no_command_image' }, 'an image string outside [A-Za-z0-9./:@_-] is refused too');
  assert.deepEqual(parseKillLogs('KILL setup error=no_tool_curl\nKILL setup error=no_tool_wget').setup, { ok: false, error: 'no_tool_curl' }, 'tool errors parse; an unknown tool is dropped');
});

test('parseKillLogs: loadstatus / abort / statuschange are read strictly; forged trailing text or an unknown reason is dropped', () => {
  const p = parseKillLogs(['KILL loadstatus 500=123 401=2261 none=1', 'KILL loadstatus 500=1 token=SECRET', 'KILL abort reason=zero_ok attempts=50',
    'KILL abort reason=whatever attempts=50', 'KILL statuschange n=31 t=1765200000 from=500 to=401', 'KILL statuschange n=1 t=1 from=500 to=$(id)'].join('\n'));
  assert.deepEqual(p.loadStatus, [{ status: '500', count: 123 }, { status: '401', count: 2261 }, { status: 'none', count: 1 }]);
  assert.deepEqual(p.abort, { reason: 'zero_ok', attempts: 50 });
  assert.deepEqual(p.statusChanges, [{ n: 31, t: 1765200000, from: '500', to: '401' }]);
});

test('judgeKill: no abort line keeps the plain zero-success note; an abort with ok=0 names it; absent status counts are stated as not reported', () => {
  const l0 = { attempts: 2384, ok: 0, fail: 2384, firstOk: 0, lastOk: 0, lastStatus: '401', done: true };
  let v = kv({ fin: fin({ load: l0 }), before: before(), crons });
  assert.equal(v.load.verdict, 'fail'); assert.doesNotMatch(v.load.note, /aborted/); assert.match(v.load.note, /2384 attempt\(s\) and 0 succeeded/);
  assert.match(v.stow_failures.note, /failures by status: not reported/);
  v = kv({ fin: fin({ load: { ...l0, attempts: 50, fail: 50 }, abort: { reason: 'zero_ok', attempts: 50 } }), before: before(), crons });
  assert.equal(v.load.verdict, 'fail'); assert.match(v.load.note, /^aborted early: 0 of 50 succeeded/);
});

test('kill.sh sample forwards the load Job abort, loadstatus and statuschange lines (else the runner never sees them)', (t) => {
  if (spawnSync('sh', ['-c', 'true']).status !== 0) return t.skip('no sh on this host');
  const d = mkdtempSync(join(tmpdir(), 'dcp-f-')); t.after(() => rmSync(d, { recursive: true, force: true }));
  writeFileSync(join(d, 'kubectl'), `#!/bin/sh
case "$*" in
  *"logs -n aks-command job/"*) printf 'KILL noanswer n=1 rc=7\\nKILL statuschange n=1 t=5 from=start to=500\\nKILL abort reason=zero_ok attempts=50\\nKILL loadstatus 500=50\\nKILL load attempts=50 ok=0 fail=50 first_ok=0 last_ok=0 last_status=500 done=1\\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(d, 'kill.sh'), renderKillScript({ tenant: T, durationS: 600 }));
  const r = spawnSync('sh', ['kill.sh', 'sample'], { cwd: d, encoding: 'utf8', env: { ...process.env, PATH: `${d.replace(/\\/g, '/')}:${process.env.PATH}`, TMPDIR: d } });
  const p = parseKillLogs(r.stdout);
  assert.deepEqual(p.abort, { reason: 'zero_ok', attempts: 50 }, r.stdout + r.stderr);
  assert.deepEqual(p.loadStatus, [{ status: '500', count: 50 }]);
  assert.deepEqual(p.statusChanges, [{ n: 1, t: 5, from: 'start', to: '500' }]);
  assert.deepEqual(p.noAnswer, [{ n: 1, rc: 7 }], 'the noanswer line must be forwarded too (a collector without its case drops it: [])');
  assert.equal(p.load.done, true);
});

// ---- #5675: a 000 explains itself; the cadence follows every re-mint ------------------------------------------------------------

import { CURL_RC_WORDS, LOAD_NOANSWER_SHOWN, noAnswerCauses } from '../../measure/health/lhds-dicom-probe-run.mjs';

test('load.sh records curl\'s exit code behind each 000 (first 5 only); the stow_failures note names the causes in words; curl stderr is never echoed', (t) => {
  // n=1-3 refused (7), n=4-5 timeout (28), n=6-7 refused again (past the cap of 5), then 200s. The breaking value is the pre-#5675 line
  // `2>/dev/null) || true`, which records no exit code: every noanswer line would read rc=0 and the note would name no cause.
  const x = runLoad(t, { plan: [['000', '[1-3]', 7], ['000', '[45]', 28], ['000', '[67]', 7], [200, '*']], dur: 2 });
  if (!x) return;
  const p = x.parsed;
  assert.equal(LOAD_NOANSWER_SHOWN, 5);
  assert.deepEqual(p.noAnswer, [{ n: 1, rc: 7 }, { n: 2, rc: 7 }, { n: 3, rc: 7 }, { n: 4, rc: 28 }, { n: 5, rc: 28 }], `${x.r.stdout}`);
  assert.deepEqual(p.loadStatus, [{ status: '000', count: 7 }], 'positive: all seven 000s are still counted; only the noanswer lines are capped');
  assert.equal(x.r.stdout.includes('STUB-STDERR'), false, 'curl stderr must never reach the KILL output');
  assert.ok(x.r.stdout.split('\n').every((l) => l === '' || l.startsWith('KILL ')), `load.sh prints KILL lines only: ${x.r.stdout}`);
  const v = kv({ fin: { ...p, complete: true, pods: [{ uid: POD, restarts: 0 }] }, before: before(), crons });
  assert.equal(v.stow_failures.verdict, 'fail');
  const want = 'failures by status: 000=7; 000 causes: rc=7 x3 (connection refused), rc=28 x2 (timeout) (first 5 logged of 7); status changes:';
  assert.ok(v.stow_failures.note.includes(want), `want "${want}" in: ${v.stow_failures.note}`);
});

test('noAnswerCauses: unmapped codes print the number only; 000s with no noanswer line say "not reported"; no 000 at all adds nothing (existing notes unchanged)', () => {
  assert.equal(noAnswerCauses({ noAnswer: [{ n: 1, rc: 77 }, { n: 2, rc: 6 }], loadStatus: [{ status: '000', count: 2 }] }), `000 causes: rc=77 x1, rc=6 x1 (${CURL_RC_WORDS[6]})`);
  assert.equal(noAnswerCauses({ noAnswer: [], loadStatus: [{ status: '000', count: 3 }] }), '000 causes: not reported');
  assert.equal(noAnswerCauses({ noAnswer: [], loadStatus: [{ status: '500', count: 3 }] }), '', 'a run with no 000 must keep the pre-#5675 note byte-for-byte');
  assert.deepEqual(parseKillLogs('KILL noanswer n=3 rc=28\nKILL noanswer n=4 rc=28 curl: (28) secret\nKILL noanswer n=5 rc=$(id)').noAnswer, [{ n: 3, rc: 28 }], 'strict: trailing text or a non-number is dropped');
});

/**
 * phaseKill under stubs where the i-th mint returns ttls[i] as expires_in and the k-th refresh returns logs(k). Returns sleeps, kill.sh actions, output.
 */
const phaseKillSeq = async (ttls, refreshLogs) => {
  let clock = T0; const slept = []; const actions = []; const out = []; let mints = 0; let refreshes = 0;
  const DONE = 'KILL loadstatus 500=0\nKILL load attempts=60 ok=60 fail=0 first_ok=1 last_ok=2 last_status=none done=1';
  const exec = async (cmd, args) => {
    if (args[1] === 'maintenanceconfiguration') return { code: 0, stdout: '[]', stderr: '' };
    const action = /^sh kill\.sh (\w+)$/.exec(args[args.indexOf('--command') + 1] ?? '')?.[1];
    actions.push(action);
    const logs = action === 'setup' ? 'KILL setup ok image=acr.example/pg:1' : action === 'refresh' ? `KILL refresh ok\n${refreshLogs(++refreshes)}`
      : action === 'final' ? `KILL final complete=yes\nKILL pod uid=${POD} restarts=0\n${DONE}` : action === 'cleanup' ? 'KILL cleanup ok' : '';
    return { code: 0, stdout: JSON.stringify({ provisioningState: 'Succeeded', exitCode: 0, logs }), stderr: '' };
  };
  const mintToken = async (a) => ({ accessToken: `tok-${a.tenant}-${mints}`, clientId: `fc-${a.tenant}`, scope: '', expiresIn: ttls[Math.min(mints++, ttls.length - 1)], claims: { decoded: true, tenantOk: true, issOk: true, expOk: true, aud: 'x' } });
  const fetchImpl = async () => new Response(JSON.stringify({ data: { status: 'disabled' } }), { status: 200 });
  const code = await phaseKill({ ...KC(), a: T, b: 'dc-b-1', publicBase: 'https://stamp.example.test', cpUrl: 'https://cp.example.test', cpToken: 'cp', issuerPath: '/auth' },
    { exec, mintToken, fetchImpl, now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; }, out: (s) => out.push(String(s).replace(/^lhds-dicom-probe: /, '')) });
  return { code, slept, actions, out };
};
const DONE_LINE = 'KILL load attempts=60 ok=60 fail=0 first_ok=1 last_ok=2 last_status=none done=1';

test('phaseKill re-derives the cadence from EACH re-mint: 300 s then 240 s expires_in sleeps 100 s then 80 s (a cadence fixed at the first mint sleeps 100 s twice)', async () => {
  const x = await phaseKillSeq([300, 240], (k) => (k >= 2 ? DONE_LINE : 'KILL load attempts=20 ok=20 fail=0 first_ok=1 last_ok=2 last_status=none done=0'));
  // killRefreshCadence(240) = max(30, min(900, 90, 80)) = 80; the mutant (refreshS never reassigned) gives [100000, 100000].
  assert.deepEqual(x.slept, [100_000, 80_000], x.out.join('\n'));
  assert.ok(x.out.includes('re-mint at +100 s: token life 240 s; refresh cadence 100 s -> 80 s'), x.out.join('\n'));
  assert.deepEqual(x.actions, ['setup', 'refresh', 'refresh', 'final', 'cleanup']);
});

test('phaseKill: an unknown lifetime on a re-mint BEFORE any success stops fail-closed (UNMEASURED, exit 2, no final, cleanup still runs)', async () => {
  const x = await phaseKillSeq([300, undefined], () => 'KILL load attempts=20 ok=0 fail=20 first_ok=0 last_ok=0 last_status=500 done=0');
  assert.equal(x.code, 2, x.out.join('\n'));
  assert.deepEqual(x.actions, ['setup', 'cleanup'], 'no refresh with an unproven token and no final sample; cleanup must still run (ignoring the unknown ttl breaks this: refresh follows)');
  assert.ok(x.out.some((l) => l.startsWith('UNMEASURED: re-mint at +100 s: token lifetime unknown')), x.out.join('\n'));
  assert.equal(x.out.at(-1), 'VERDICT UNMEASURED');
});

test('phaseKill: an unknown lifetime on a re-mint AFTER successes keeps the run at the last proven cadence and discloses it beside the verdict', async () => {
  const x = await phaseKillSeq([300, 300, undefined], (k) => (k >= 2 ? DONE_LINE : 'KILL load attempts=20 ok=20 fail=0 first_ok=1 last_ok=2 last_status=none done=0'));
  assert.deepEqual(x.slept, [100_000, 100_000], x.out.join('\n'));
  assert.deepEqual(x.actions, ['setup', 'refresh', 'refresh', 'final', 'cleanup'], 'a run with 20 successes is not discarded');
  assert.ok(x.out.some((l) => l.startsWith('re-mint at +200 s: token lifetime unknown') && l.includes('20 STOW(s) had already succeeded')), x.out.join('\n'));
  assert.ok(x.out.some((l) => l.startsWith('disclosure: 1 re-mint(s) had no usable token lifetime (+200 s (lifetime unknown))')), `never silently ignored: ${x.out.join('\n')}`);
});
