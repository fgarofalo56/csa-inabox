/**
 * Self-test for scripts/measure/health/lhds-dicom-probe-run.mjs (#5555, LHDS W3-4): the verdict logic of the DICOM receipt and of the ADR-002
 * kill-criterion run. Every test names the value that would break it. Nothing here touches a cluster.
 *
 * Mutation record (sandbox copy of the runner, never the tracked tree; see the PR body): flipping `>= REQUIRED_EXPIRIES` to `>`, deleting the
 * restartCount comparison, and swapping the two SOP UID splice points each turned the tests named below RED.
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
