// LHDS W2-5: the log-scrub test.
//
//   node --test tests/health/log-scrub.test.mjs                 # fixture mode (no Docker)
//   LHDS_SCRUB_LIVE=1 node --test tests/health/log-scrub.test.mjs   # real HAPI in Docker, ~1 min
//
// Runner: node:test (zero dependencies, matches apps/loom-health-fhir/tests/*.test.mjs;
// the scrubber is plain ESM and needs no TS toolchain or vitest install). The PRP names
// `log-scrub.test.ts`; the PRP's own validation block allows the runner to be chosen here.
//
// WHAT IS UNDER TEST. The real scrubber CLI (a child process, `src/cli.mjs`) is fed output
// captured from the REAL pinned HAPI image running under the OTel Java agent after
// create / read / search / $everything / delete / an invalid create carrying the sentinel.
// Fixture mode replays a committed capture of exactly that; live mode re-captures.
//
// assertion-design.md: every test states the input that breaks it ("BREAKS when").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { closeSync, createWriteStream, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scrubLine, scrubQueryText, scrubAttributes, scrubMetricLabels, scrubOtlp,
  createScrubTransform, MAX_LINE_BYTES, OVERLONG_MARKER, ERROR_MARKER, CONTINUATION_MARKER,
} from '../../apps/loom-health-scrubber/src/scrub.mjs';
import { SENTINEL, captureHapi } from '../../apps/loom-health-scrubber/scripts/capture-hapi.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = join(ROOT, 'apps', 'loom-health-scrubber');
const CLI = join(APP, 'src', 'cli.mjs');
const LIVE = process.env.LHDS_SCRUB_LIVE === '1';

// Any rendering of the sentinel a scrubber could leave behind: case-folded, url-encoded
// hyphens, or just the distinctive stem.
const SENTINEL_ANY = /zz[-_%\s]*(?:2d)?[-_]?sentinel/i;

// ---- capture ------------------------------------------------------------------------
let capture;
async function getCapture() {
  if (capture) return capture;
  if (LIVE) {
    const c = await captureHapi({ workDir: join(ROOT, 'temp', 'scrub-capture') });
    capture = { log: c.log, ops: c.ops, source: 'live HAPI' };
  } else {
    const dir = join(APP, 'fixtures');
    capture = {
      log: readFileSync(join(dir, 'capture.txt'), 'utf8'),
      ops: JSON.parse(readFileSync(join(dir, 'ops.json'), 'utf8')).ops,
      source: 'fixture (real HAPI output, captured earlier)',
    };
  }
  return capture;
}

const channelOf = (line) =>
  line.includes('fhirtest.access') ? 'access-log'
    : line.includes('LoggingSpanExporter') ? 'trace'
      : line.includes('LoggingMetricExporter') ? 'metric'
        : line.includes('Failure during REST processing') ? 'exception'
          : 'other';
const byChannel = (log) => {
  const m = { 'access-log': [], trace: [], metric: [], exception: [], other: [] };
  for (const l of log.split('\n').filter(Boolean)) m[channelOf(l)].push(l);
  return m;
};

function pipe(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(r.status, 0, `${cmd} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}
// The "bypass" is a plain byte copy, not the CLI with a flag: the CLI has no off switch.
const bypass = (input) => pipe(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], input);
const scrubbed = (input) => pipe(process.execPath, [CLI], input);

// ---- 1. the sentinel test, with its positive control ------------------------------------
test('capture exercised create/read/search/$everything/delete, and the delete took effect', async () => {
  // BREAKS when: the harness skips an operation class (an operation missing from the access
  // log), or delete silently no-ops (read-after-delete would return 200 instead of 410).
  const { log, ops } = await getCapture();
  const status = Object.fromEntries(ops.map((o) => [o.op, o.status]));
  assert.deepEqual(
    status,
    { create: 201, read: 200, search: 200, everything: 200, delete: 200, 'read-after-delete': 410, 'invalid-create': 400 },
  );
  for (const op of ['Operation[create  Patient', 'Operation[read  Patient/', 'Operation[search-type  Patient', 'Operation[extended-operation-instance $everything Patient/', 'Operation[delete  Patient/']) {
    assert.ok(log.includes(op), `no access-log record of operation "${op}": the operation never reached the logged path`);
  }
});

test('POSITIVE CONTROL: with the scrubber bypassed the sentinel is visible in log, trace, metric and exception output', async () => {
  // BREAKS when: the capture stops containing the sentinel in any channel (a harness that
  // no longer sends it, a server that stops logging it). Then "sentinel absent after
  // scrubbing" below would be vacuously true, which is exactly what this guards against.
  const { log, source } = await getCapture();
  console.log(`# log-scrub capture source: ${source}`);
  const raw = bypass(log);
  assert.equal(raw, log, 'bypass must be a byte-identical copy');
  const ch = byChannel(raw);
  for (const name of ['access-log', 'trace', 'metric', 'exception']) {
    const hits = ch[name].filter((l) => l.includes(SENTINEL)).length;
    assert.ok(hits >= 1, `unscrubbed ${name} output never shows ${SENTINEL}: the control cannot see the leak`);
  }
});

test('SENTINEL TEST: the sentinel appears in NO log line, trace attribute or metric label after scrubbing', async () => {
  // BREAKS when: the CLI stops applying the scrubber (the sandbox mutation that replaces the
  // transform with a pass-through turns this red), or any single rule stops covering its
  // channel. Checked per channel so the failure names the sink.
  const { log } = await getCapture();
  const out = scrubbed(log);
  const ch = byChannel(out);
  for (const name of ['access-log', 'trace', 'metric', 'exception', 'other']) {
    const leaked = ch[name].filter((l) => SENTINEL_ANY.test(l));
    assert.equal(leaked.length, 0, `${name}: ${leaked.length} line(s) still carry the sentinel, first: ${(leaked[0] ?? '').slice(0, 160)}`);
  }
  assert.equal(SENTINEL_ANY.test(out), false);
});

test('the scrubber redacts rather than deletes: same line count, operational fields intact', async () => {
  // BREAKS when: an implementation "passes" by emitting nothing or by blanking every line.
  // Pairs with the absence test above (assertion-design.md #4).
  const { log } = await getCapture();
  const out = scrubbed(log);
  assert.equal(out.split('\n').length, log.split('\n').length, 'line count changed');
  assert.ok(out.includes('Operation[search-type  Patient]'), 'access-log operation name was lost');
  assert.ok(out.includes('url.path=/fhir/Patient'), 'span url.path was lost');
  assert.ok(out.includes('_count=5'), 'allow-listed _count value was lost');
  assert.match(out, /family=\[REDACTED\]/, 'the query key must survive with its value redacted');
  assert.match(out, /InvalidRequestException: HAPI-0450:/, 'exception class and HAPI code must survive');
  assert.ok(out.includes('LoggingMetricExporter') && out.includes('http.server.request.duration'), 'metric names were lost');
});

test('scrubbing is idempotent over every captured line', async () => {
  // BREAKS when: a replacement token (e.g. [REDACTED]) is itself matched by a rule and
  // rewritten, which would make a pipeline of two scrubbers corrupt the output.
  const { log } = await getCapture();
  for (const l of log.split('\n').filter(Boolean)) {
    const once = scrubLine(l);
    assert.equal(scrubLine(once), once, `not idempotent on: ${l.slice(0, 120)}`);
  }
});

// ---- 2. rule units (each names its breaking input) ------------------------------------------
test('query: only allow-listed keys with a constrained value survive; the rest fail closed', () => {
  // BREAKS when: the rule becomes a deny-list (then `mothersmaidenname=Smith` or
  // `zzfuture=X` would stay) or the _count value shape is dropped (then `_count=<name>` passes).
  assert.equal(scrubQueryText('family=ZZ-SENTINEL-LHDS&_count=5'), 'family=[REDACTED]&_count=5');
  assert.equal(scrubQueryText('mothersmaidenname=Smith&zzfuture=X'), 'mothersmaidenname=[REDACTED]&zzfuture=[REDACTED]');
  assert.equal(scrubQueryText('_count=ZZ-SENTINEL-LHDS'), '_count=[REDACTED]');
  assert.equal(scrubQueryText('_count=5&_sort=-birthdate'), '_count=5&_sort=-birthdate');
});

test('query: modifiers, url-encoding and bare tokens do not slip past', () => {
  // BREAKS when: keys are compared without decoding/lowercasing (`Family%3Aexact` would be
  // an "unknown" key that is still redacted, but `%5Fcount=ZZ` decoding to an allowed key
  // with a bad value must be redacted by the value shape), or a token with no `=` is kept.
  assert.equal(scrubQueryText('name%3Acontains=Smith'), 'name:contains=[REDACTED]');
  assert.equal(scrubQueryText('%5Fcount=ZZ-SENTINEL-LHDS'), '_count=[REDACTED]');
  assert.equal(scrubQueryText('ZZ-SENTINEL-LHDS'), '[REDACTED]');
  assert.equal(scrubQueryText('identifier=urn%3Amrn%7C12345'), 'identifier=[REDACTED]');
});

test('line: HAPI access log, OTel url.query (quoted and bare) and url.full are all covered', () => {
  // BREAKS when: one of the three introducers (`Params[?`, `url.query=`, a `?` in a URL) is removed from QUERY_SEGMENT.
  const a = scrubLine(`Params[?_count=5&family=${SENTINEL}] ResponseEncoding[]`);
  const b = scrubLine(`url.path=/fhir/Patient, url.query="family=${SENTINEL}&_count=5", x=1`);
  const c = scrubLine(`url.query=family=${SENTINEL}&_count=5, url.path=/fhir/Patient`);
  const d = scrubLine(`url.full=http://h/fhir/Patient?given=${SENTINEL} next=1`);
  for (const s of [a, b, c, d]) assert.equal(SENTINEL_ANY.test(s), false, s);
  assert.equal(a, 'Params[?_count=5&family=[REDACTED]] ResponseEncoding[]');
  assert.equal(b, 'url.path=/fhir/Patient, url.query="family=[REDACTED]&_count=5", x=1');
  assert.equal(c, 'url.query=family=[REDACTED]&_count=5, url.path=/fhir/Patient');
  assert.equal(d, 'url.full=http://h/fhir/Patient?given=[REDACTED] next=1');
});

test('line: JSON fragments of a resource lose name/identifier/DOB/address values but keep the key', () => {
  // BREAKS when: a PHI key is removed from PHI_JSON_KEYS or the array form `"given":["A","B"]` stops matching.
  const s = scrubLine(`echo {"family":"${SENTINEL}","given":["Ann","Bo"],"birthDate":"1970-01-01","city":"Reno","status":"active"}`);
  assert.equal(
    s,
    'echo {"family":"[REDACTED]","given":"[REDACTED]","birthDate":"[REDACTED]","city":"[REDACTED]","status":"active"}',
  );
});

test('line: a HAPI exception keeps its class and code but never its message', () => {
  // BREAKS when: the REST_FAILURE rule is removed (HAPI echoes `Invalid attribute value "<x>"`),
  // or when it also eats the HAPI code an operator needs to triage.
  const line = `WARN x : Failure during REST processing: ca.uhn.fhir.rest.server.exceptions.InvalidRequestException: HAPI-0450: Invalid attribute value "${SENTINEL}"`;
  assert.equal(
    scrubLine(line),
    'WARN x : Failure during REST processing: ca.uhn.fhir.rest.server.exceptions.InvalidRequestException: HAPI-0450: [REDACTED-MESSAGE]',
  );
  // the same echo outside that prefix is caught by the HAPI-code rule
  const bare = scrubLine(`HAPI-1821: [element="gender"] Invalid attribute value "${SENTINEL}"`);
  assert.equal(bare, 'HAPI-1821: [REDACTED-MESSAGE]');
});

test('line: SSN, e-mail, MRN, DOB and DICOM patient tags', () => {
  // BREAKS when: any SHAPE_RULES entry is removed. Each input is distinct so one rule cannot hide another.
  assert.equal(scrubLine('ssn 123-45-6789 end'), 'ssn [REDACTED-SSN] end');
  assert.equal(scrubLine('mail jane.doe@example.org end'), 'mail [REDACTED-EMAIL] end');
  assert.equal(scrubLine('id MRN-ZZ-0001 end'), 'id [REDACTED-MRN] end');
  assert.equal(scrubLine('DOB: 1970-01-01 end'), '[REDACTED-DOB] end');
  assert.equal(scrubLine('(0010,0010) PN [DOE^JOHN]'), '[REDACTED-DICOM-TAG]');
  assert.equal(scrubLine('PatientID=ABC123 x'), 'PatientID=[REDACTED] x');
  assert.equal(scrubLine('SeriesDescription=Chest CT'), 'SeriesDescription=Chest CT', 'non-PHI DICOM keywords must be left alone');
});

// ---- 2b. error shapes of the 9.0.0 engine (validation on, PostgreSQL); values are synthetic ------
const EX = 'ca.uhn.fhir.rest.server.exceptions';
test('line: a rejected value quoted under "Exception thrown by interceptor" is dropped, class and code kept', () => {
  // BREAKS when: EXCEPTION_MESSAGE_RULE is removed and HAPI_ECHO_RULE goes back to a phrase list (the engine writes
  // "The value provided ('<x>') was not found" and "Not a valid date format", which the old list did not name).
  for (const [msg, cls] of [
    [`The value provided ('${SENTINEL}') was not found in the value set 'AdministrativeGender'`, 'UnprocessableEntityException'],
    [`Not a valid date format: '${SENTINEL}'`, 'UnprocessableEntityException'],
    [`Resource Patient/${SENTINEL} not found, specified in path: Observation.subject`, 'InvalidRequestException'],
  ]) {
    const head = `2026-01-01T00:00:00.000Z ERROR [t] x : Exception thrown by interceptor for pointcut P: ${EX}.${cls}:`;
    assert.equal(scrubLine(`${head} HAPI-0330: ${msg}`), `${head} HAPI-0330: [REDACTED-MESSAGE]`);
    assert.equal(scrubLine(`Caused by: ${EX}.${cls}: ${msg}`), `Caused by: ${EX}.${cls}: [REDACTED-MESSAGE]`);
  }
  assert.equal(scrubLine(`x : HAPI-9999: a new wording about ${SENTINEL}`), 'x : HAPI-9999: [REDACTED-MESSAGE]');
});

test('line: a failed SQL batch loses its bound values and PostgreSQL error text, keeping verb and table', () => {
  // BREAKS when: SQL_BATCH_RULE is removed (the resource JSON sits in the bound values; "valueString" is not a
  // listed JSON key, so no other rule would take it) or DB_ERROR_RULE is removed (the Detail line names the id).
  const sql = `WARN [t] org.hibernate.orm.jdbc.error : Batch entry 0 insert into hfj_res_ver (res_text_vc) values (('{"valueString":"${SENTINEL}"}')) was aborted: ERROR: duplicate key`;
  assert.equal(scrubLine(sql), 'WARN [t] org.hibernate.orm.jdbc.error : Batch entry 0 insert into hfj_res_ver [REDACTED-SQL]');
  assert.equal(scrubLine(`  Detail: Key (res_type, fhir_id)=(Patient, ${SENTINEL}) already exists.`), '  Detail: [REDACTED-MESSAGE]');
  assert.equal(scrubLine(`x org.hibernate.orm.jdbc.error : ERROR: invalid input syntax: "${SENTINEL}"`), 'x org.hibernate.orm.jdbc.error : ERROR: [REDACTED-MESSAGE]');
  assert.equal(scrubLine('x org.hibernate.orm.jdbc.error : HHH000247: ErrorCode: 0, SQLState: 23505'), 'x org.hibernate.orm.jdbc.error : HHH000247: ErrorCode: 0, SQLState: 23505');
});

test('stream: the rest of a multi-line rejected value is withheld; stack lines and the next record are kept', async () => {
  // BREAKS when: the stream scrubs each line alone (the second line has no rule and the sentinel passes), or when it
  // withholds too much (the stack frame or the following record disappears).
  const rec = `2026-01-01T00:00:00.000Z WARN [t] x : Failure during REST processing: ${EX}.InvalidRequestException: HAPI-0450: bad 'a`;
  const frame = '\tat ca.uhn.fhir.parser.JsonParser.doParse(JsonParser.java:10)';
  const next = '2026-01-01T00:00:01.000Z INFO [t] x : next record';
  const out = await through(createScrubTransform(), [`${rec}\n${SENTINEL}' tail\n${frame}\n${SENTINEL} again\n${next}\nplain\n`]);
  assert.equal(out, [
    `2026-01-01T00:00:00.000Z WARN [t] x : Failure during REST processing: ${EX}.InvalidRequestException: HAPI-0450: [REDACTED-MESSAGE]`,
    CONTINUATION_MARKER, frame, CONTINUATION_MARKER, next, 'plain', '',
  ].join('\n'));
});

// ---- 3. structured telemetry ----------------------------------------------------------------
test('attributes: body/header/exception-message keys are dropped, url.query scrubbed, route kept', () => {
  // BREAKS when: DROP_KEY stops matching `http.request.body`/`...header.authorization`, the
  // exception.message drop is removed (HAPI puts the offending value there), or the bare PHI
  // key `family` is no longer redacted. `thread.name` must NOT be redacted (false-positive guard).
  const out = scrubAttributes({
    'http.request.body': `{"family":"${SENTINEL}"}`,
    'http.request.header.authorization': 'Bearer abc',
    'exception.message': `bad value ${SENTINEL}`,
    'exception.type': 'InvalidRequestException',
    'url.query': `family=${SENTINEL}&_count=5`,
    'http.route': '/fhir/*',
    family: SENTINEL,
    'thread.name': 'http-nio-8080-exec-5',
    given: ['A', 'B'],
  });
  assert.deepEqual(out, {
    'exception.type': 'InvalidRequestException',
    'url.query': 'family=[REDACTED]&_count=5',
    'http.route': '/fhir/*',
    family: '[REDACTED]',
    'thread.name': 'http-nio-8080-exec-5',
    given: ['[REDACTED]', '[REDACTED]'],
  });
});

test('metric labels: deny by default; unknown and PHI-bearing labels are dropped', () => {
  // BREAKS when: the label filter becomes a deny-list (url.query and patient.family would
  // pass), or the length cap is removed (a 200-char value would pass).
  const out = scrubMetricLabels({
    'http.route': '/fhir/*',
    'http.response.status_code': 200,
    'url.query': `family=${SENTINEL}`,
    'patient.family': SENTINEL,
    'fhir.operation': 'x'.repeat(200),
  });
  assert.deepEqual(out, { 'http.route': '/fhir/*', 'http.response.status_code': 200, 'fhir.operation': '[REDACTED]' });
});

test('OTLP JSON: span attributes, data-point labels and exemplar attributes are scrubbed; resource attributes are not label-filtered', () => {
  // SYNTHETIC document (the stamp's OTLP path is not exercised locally; see README). BREAKS
  // when: exemplar `filteredAttributes` (where HAPI's url.query lands in metrics) are skipped,
  // or resource attributes are run through the label allow-list (host.name would vanish).
  const kv = (key, stringValue) => ({ key, value: { stringValue } });
  const doc = {
    resourceSpans: [{
      resource: { attributes: [kv('host.name', 'pod-1')] },
      scopeSpans: [{ spans: [{ name: 'GET /fhir/*', attributes: [kv('url.query', `family=${SENTINEL}&_count=5`), kv('http.route', '/fhir/*'), kv('http.request.body', SENTINEL)] }] }],
    }],
    resourceMetrics: [{
      resource: { attributes: [kv('host.name', 'pod-1')] },
      scopeMetrics: [{ metrics: [{ name: 'http.server.request.duration', histogram: { dataPoints: [{
        attributes: [kv('http.route', '/fhir/*'), kv('url.query', SENTINEL)],
        exemplars: [{ filteredAttributes: [kv('url.query', `family=${SENTINEL}`)] }],
      }] } }] }],
    }],
  };
  const out = scrubOtlp(doc);
  assert.equal(SENTINEL_ANY.test(JSON.stringify(out)), false);
  const span = out.resourceSpans[0].scopeSpans[0].spans[0];
  assert.deepEqual(span.attributes, [kv('url.query', 'family=[REDACTED]&_count=5'), kv('http.route', '/fhir/*')]);
  assert.deepEqual(out.resourceSpans[0].resource.attributes, [kv('host.name', 'pod-1')]);
  assert.deepEqual(out.resourceMetrics[0].resource.attributes, [kv('host.name', 'pod-1')]);
  const dp = out.resourceMetrics[0].scopeMetrics[0].metrics[0].histogram.dataPoints[0];
  assert.deepEqual(dp.attributes, [kv('http.route', '/fhir/*')]);
  assert.deepEqual(dp.exemplars[0].filteredAttributes, []);
});

test('OTLP JSON: a kvlistValue attribute is scrubbed, an unknown value type is DROPPED (fail closed)', () => {
  // BREAKS when: a value type the scrubber cannot read passes through (the original defect:
  // kvlistValue and non-string array elements were returned untouched, so the nested
  // `family` below survived), or a nested key is exempt from the PHI-key rule.
  const sv = (s) => ({ stringValue: s });
  const doc = { attributes: [
    { key: 'x', value: { kvlistValue: { values: [{ key: 'family', value: sv(SENTINEL) }] } } },
    { key: 'raw', value: { bytesValue: Buffer.from(SENTINEL).toString('base64') } },
    { key: 'mixed', value: { arrayValue: { values: [sv('ok'), { bytesValue: 'WlotU0VOVElORUwtTEhEUw==' }] } } },
    { key: 'future', value: { someNewValue: SENTINEL } },
    { key: 'n', value: { intValue: '7' } },
    { key: 'tags', value: { arrayValue: { values: [sv('a'), sv('b')] } } },
  ] };
  const out = scrubOtlp(doc);
  assert.equal(SENTINEL_ANY.test(JSON.stringify(out)), false, JSON.stringify(out));
  assert.deepEqual(out.attributes, [
    { key: 'x', value: { kvlistValue: { values: [{ key: 'family', value: sv('[REDACTED]') }] } } },
    { key: 'n', value: { intValue: '7' } },
    { key: 'tags', value: { arrayValue: { values: [sv('a'), sv('b')] } } },
  ]);
});

test('OTLP JSON: span name, status.message, and log-record body are scrubbed', () => {
  // BREAKS when: scrubOtlp leaves `name`, `status.message` or a log `body` untouched
  // (a span named from a URL, an error message echoing a value, a log body carrying a name).
  const doc = {
    resourceSpans: [{ scopeSpans: [{ spans: [{
      name: `GET /fhir/Patient?family=${SENTINEL}`,
      status: { code: 2, message: `Failure during REST processing: x.InvalidRequestException: HAPI-0450: bad ${SENTINEL}` },
    }] }] }],
    resourceLogs: [
      { scopeLogs: [{ logRecords: [{ body: { stringValue: `Params[?family=${SENTINEL}]` } }, { body: { bytesValue: 'eA==' } }] }] },
    ],
  };
  const out = scrubOtlp(doc);
  assert.equal(SENTINEL_ANY.test(JSON.stringify(out)), false, JSON.stringify(out));
  const span = out.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.name, 'GET /fhir/Patient?family=[REDACTED]');
  assert.equal(span.status.message, 'Failure during REST processing: x.InvalidRequestException: HAPI-0450: [REDACTED-MESSAGE]');
  assert.equal(span.status.code, 2);
  const [a, b] = out.resourceLogs[0].scopeLogs[0].logRecords;
  assert.deepEqual(a.body, { stringValue: 'Params[?family=[REDACTED]]' });
  assert.deepEqual(b.body, { stringValue: '[REDACTED]' }, 'an unknown body type is replaced, not passed');
});

test('metric labels: a non-scalar value on an allowed key is dropped', () => {
  // BREAKS when: an object/array value on an allow-listed label key passes through unscrubbed.
  assert.deepEqual(scrubMetricLabels({ 'http.route': { family: SENTINEL }, 'http.request.method': 'GET' }), { 'http.request.method': 'GET' });
});

test('stream: a multibyte character split across chunks does not corrupt the line', async () => {
  // Fixture arithmetic: U+00E9 is 2 bytes (0xC3 0xA9); the cut is between them. BREAKS when
  // chunks are decoded independently (each half becomes U+FFFD).
  const bytes = Buffer.from('café ok\n');
  const out = await through(createScrubTransform(), [bytes.subarray(0, 4), bytes.subarray(4)]);
  assert.equal(out, 'café ok\n');
});

// ---- 4. stream behaviour ---------------------------------------------------------------------
async function through(stream, chunks) {
  const out = [];
  stream.on('data', (d) => out.push(d.toString()));
  for (const c of chunks) stream.write(c);
  await new Promise((r) => { stream.end(); stream.on('end', r); stream.resume(); });
  return out.join('');
}

test('stream: a sentinel split across two chunks is still redacted (line assembly)', async () => {
  // Fixture arithmetic: the cut falls after "ZZ-SEN" (6 chars of the 16-char sentinel), so
  // each chunk alone holds an incomplete token. BREAKS when: the stream scrubs per chunk
  // instead of per line - then neither half matches and "ZZ-SEN" survives.
  const out = await through(createScrubTransform(), ['Params[?family=ZZ-SEN', 'TINEL-LHDS]\nnext\n']);
  assert.equal(out, 'Params[?family=[REDACTED]]\nnext\n');
  assert.equal(out.includes('ZZ-SEN'), false);
});

test('stream: a line the scrubber throws on is DROPPED, never passed through', async () => {
  // BREAKS when: the catch block emits the original line (fail-open).
  const boom = () => { throw new Error('rule bug'); };
  const out = await through(createScrubTransform(boom), [`secret ${SENTINEL}\n`]);
  assert.equal(out, `${ERROR_MARKER}\n`);
});

test('stream: an over-long line is dropped with a marker and does not poison the next line', async () => {
  // BREAKS when: the cap is removed (unbounded buffer) or the tail of the long line is emitted.
  const big = `${SENTINEL}${'a'.repeat(MAX_LINE_BYTES + 10)}`;
  const out = await through(createScrubTransform(), [big.slice(0, MAX_LINE_BYTES + 5), `${big.slice(MAX_LINE_BYTES + 5)}\n2026-01-01T00:00:00 ok\n`]);
  assert.equal(out, `${OVERLONG_MARKER}\n2026-01-01T00:00:00 ok\n`);
});

// ---- 5. OTel config (a guard on the config file, not behaviour) ----------------------------------
test('GUARD (documentation of intent, not a behaviour test): otel.properties captures no headers and disables log forwarding', () => {
  // BREAKS when: someone sets a capture-*-headers list to a non-empty value or turns the
  // OTel log exporter on. It cannot detect a NEW capture setting it does not list.
  const p = join(ROOT, 'apps', 'loom-health-fhir', 'config', 'otel.properties');
  assert.ok(existsSync(p), 'otel.properties missing');
  const props = Object.fromEntries(readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  for (const k of ['server.capture-request-headers', 'server.capture-response-headers', 'client.capture-request-headers', 'client.capture-response-headers']) {
    assert.equal(props[`otel.instrumentation.http.${k}`], '', `${k} must be set and empty`);
  }
  assert.equal(props['otel.logs.exporter'], 'none');
  assert.equal(props['otel.instrumentation.common.db-statement-sanitizer.enabled'], 'true');
});

// ---- 6. FIFO sidecar mode (LHDS W2-5 wiring) ------------------------------------------------------------
// The engine writes its log to a named pipe on a memory-backed emptyDir; `cli.mjs --input <fifo>` is the only reader.
// POSIX only: a Windows checkout has no FIFOs (the CI runner is Linux).
const FIFO_OK = process.platform !== 'win32';
const fifoTest = (name, fn) => test(name, { skip: FIFO_OK ? false : 'no named pipes on win32' }, fn);

async function withFifo(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'lhds-fifo-'));
  const path = join(dir, 'engine.fifo');
  const mk = spawnSync('mkfifo', [path]);
  assert.equal(mk.status, 0, `mkfifo failed: ${mk.stderr}`);
  try { return await fn(path); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function startSidecar(path) {
  const child = spawn(process.execPath, [CLI, '--input', path], { stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { out: '', err: '', exited: null };
  child.stdout.on('data', (d) => { state.out += d; });
  child.stderr.on('data', (d) => { state.err += d; });
  child.on('exit', (code, sig) => { state.exited = { code, sig }; });
  return { child, state };
}
const until = async (pred, ms = 5000) => {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for the sidecar');
    await new Promise((r) => setTimeout(r, 20));
  }
};
// Write through a short-lived writer, as the engine's logging does; resolves once the writer is closed.
const writeOnce = (path, text) => new Promise((resolveWrite, rejectWrite) => {
  const w = createWriteStream(path);
  w.on('error', rejectWrite);
  w.end(text, resolveWrite);
});

fifoTest('fifo: lines written to the pipe come out scrubbed, and the sentinel is not in the sidecar output', async () => {
  // BREAKS when: the sidecar forwards the raw pipe bytes (a `cat`), because the sentinel then survives in state.out;
  // and when it emits nothing at all, because the exact-equality assertion needs the scrubbed line.
  await withFifo(async (path) => {
    const { child, state } = startSidecar(path);
    try {
      await writeOnce(path, `Params[?_count=5&family=${SENTINEL}] ResponseEncoding[]\n`);
      await until(() => state.out.includes('ResponseEncoding'));
      assert.equal(state.out, 'Params[?_count=5&family=[REDACTED]] ResponseEncoding[]\n');
      assert.equal(SENTINEL_ANY.test(state.out + state.err), false);
    } finally { child.kill('SIGKILL'); }
  });
});

fifoTest('fifo: the sidecar survives its writer closing (an engine restart) and scrubs the next writer', async () => {
  // BREAKS when: the pipe is opened read-only ('r'): the first writer closing is EOF, the process exits, and the
  // second line is never read (state.exited is set and the until() times out).
  await withFifo(async (path) => {
    const { child, state } = startSidecar(path);
    try {
      for (const n of [1, 2]) {
        await writeOnce(path, `Params[?_count=${n}&family=${SENTINEL}] end${n}\n`);
        await until(() => state.out.includes(`end${n}`));
      }
      assert.equal(state.exited, null, 'sidecar exited after the first writer closed');
      assert.equal(state.out, 'Params[?_count=1&family=[REDACTED]] end1\nParams[?_count=2&family=[REDACTED]] end2\n');
    } finally { child.kill('SIGKILL'); }
  });
});

fifoTest('fifo: when the scrubber DIES an open writer gets EPIPE promptly (no block, nothing lands at rest)', async () => {
  // Pins the kernel behaviour the engine design relies on: the engine's async log worker sees EPIPE and drops lines, and request
  // threads never block on the pipe. BREAKS when: the pipe were a regular file (the write would succeed with no reader: PHI at rest),
  // or the write blocked (the time bound fails).
  await withFifo(async (path) => {
    const { child, state } = startSidecar(path);
    const fd = openSync(path, 'w'); // a write-open blocks until a reader exists, so this also proves the reader is up
    try {
      writeSync(fd, `Params[?family=${SENTINEL}] alive\n`); // positive control: a live scrubber accepts the write
      await until(() => state.out.includes('alive'));
      child.kill('SIGKILL');
      await until(() => state.exited !== null);
      const t0 = Date.now();
      assert.throws(() => writeSync(fd, `Params[?family=${SENTINEL}] orphan\n`), (e) => e.code === 'EPIPE');
      assert.ok(Date.now() - t0 < 2000, 'the failed write must return promptly, not block');
      assert.equal(state.out.includes('orphan'), false);
    } finally { try { closeSync(fd); } catch { /* already closed */ } child.kill('SIGKILL'); }
  });
});

test('cli: an unknown argument or a bare --input exits 2 and never falls back to reading an idle stdin', () => {
  // BREAKS when: the unknown-argument branch is removed (the process would read the empty stdin and exit 0, not 2).
  for (const args of [['--no-scrub'], ['--input'], ['--input', '--other']]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { input: '', encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '');
  }
});

// Every rule treats every line separator alike. The plain space is the control: it must pass for the others to mean anything.
const SEPARATORS = { space: ' ', cr: '\r', ls: '\u2028', ps: '\u2029', nel: '\u0085', vt: '\v', ff: '\f' };
const SEPARATED = {
  restFailure: (s) => `ERROR Failure during REST processing: a.b.Broken: first${s}ZZVALUE`,
  exception: (s) => `WARN a.b.FooException: first${s}ZZVALUE`,
  hapiEcho: (s) => `WARN HAPI-0330: first${s}ZZVALUE`,
  sqlBatch: (s) => `ERROR Batch entry 0 insert into hfj_res_ver values first${s}ZZVALUE`,
  dbError: (s) => `WARN Detail: Key (fhir_id)=(first${s}ZZVALUE) already exists`,
  jsonArray: (s) => `WARN {"given":["first${s}ZZVALUE"]}`,
  jsonEscape: (s) => `WARN {"family":"first\\${s}ZZVALUE"}`,
};
for (const [rule, make] of Object.entries(SEPARATED)) {
  test(`separators: ${rule} redacts the value after any line separator as after a space`, () => {
    for (const [name, sep] of Object.entries(SEPARATORS)) {
      const out = scrubLine(make(sep));
      assert.equal(out.includes('ZZVALUE'), false, `${name}: ${JSON.stringify(out)}`);
      assert.match(out, /\[REDACTED/, `${name}: nothing was redacted`);
    }
  });
}

const atCap = (unit, head = '') => head + unit.repeat(Math.floor((MAX_LINE_BYTES - head.length) / unit.length));
// Each shape is tried at a sixteenth of the cap first, so a quadratic rule fails in seconds instead of running for hours.
test('cost: a worst-case line at the size cap is scrubbed in under 2 s (breaks if a rule rescans the line from each position)', () => {
  const worst = {
    dotted: atCap('a.'), dottedException: atCap('a.', 'x '), letters: atCap('a'), localRun: atCap('a.', 'x@'),
    domain: atCap('a.', 'x@y'), ats: atCap('a@'), openArray: atCap('"name":[ '), openString: atCap('"name":"\\'),
    spaces: atCap(' ', 'MRN'), hapi: atCap('HAPI-'), rest: atCap('Failure during REST processing: '), queries: atCap('?a'),
  };
  const sizes = Object.entries(worst).flatMap(([name, line]) => [[name, line.slice(0, MAX_LINE_BYTES / 16)], [name, line]]);
  for (const [name, line] of sizes) {
    const t0 = process.hrtime.bigint();
    scrubLine(line);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 2000, `${name}: ${Math.round(ms)} ms for ${line.length} characters`);
  }
});

test('cost: there is no length past which a value gets through (long class, package and address parts; unterminated JSON)', () => {
  const long = 'q'.repeat(100000);
  for (const line of [
    `WARN a.${long}.FooException: ZZVALUE`,
    `WARN a.b.F${long}Exception: ZZVALUE`,
    `WARN ZZVALUE${long}@example.org`,
    `WARN ZZVALUE@${long}.org`,
    `WARN x@${long}.ZZVALUE`,
    `WARN {"family":"${long} ZZVALUE`,
    `WARN {"given":["${long}", "ZZVALUE"`,
  ]) assert.equal(scrubLine(line).includes('ZZVALUE'), false, line.slice(0, 60));
});

test('e-mail scan: the same spans as the shape it replaces (breaks if the local or domain walk is off by one)', () => {
  assert.equal(scrubLine('to a.b+c@ex-ample.co.uk, ok'), 'to [REDACTED-EMAIL], ok');
  assert.equal(scrubLine('x@y.org@z.net'), '[REDACTED-EMAIL]@z.net');
  assert.equal(scrubLine('end a@b.io.'), 'end [REDACTED-EMAIL].');
  for (const keep of ['a@b', 'a@.io', '@b.io', 'a@b.c']) assert.equal(scrubLine(keep), keep);
});
