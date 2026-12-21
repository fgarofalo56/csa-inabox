/**
 * classify-reindex-result self-test (#2929, freshness half).
 *
 * The reindex step exists to stop copilot-quality-evals measuring a STALE
 * index. Its pass/warn/FAIL decision therefore has to be fail-LOUD and pinned,
 * not a bash `case` nobody exercises — a classifier that cannot fail is the same
 * "measures nothing" defect the repo's guards exist to catch.
 *
 * MUTATION-PROVEN: flip the 401 branch to 'tolerate' and the "401 fails loud"
 * test goes RED; flip the 000 branch to 'fail' and the "unreachable is
 * tolerated" test goes RED. So neither an over-loud nor an over-lax classifier
 * survives.
 *
 * Run: node --test scripts/ci/__tests__/classify-reindex-result.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyReindexResult, classifyReindexPoll, formatAnnotation } from '../classify-reindex-result.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, '..', 'classify-reindex-result.mjs');

test('200 ok:true (AI Search) → ok, exit 0', () => {
  const r = classifyReindexResult({
    code: 200,
    body: JSON.stringify({ ok: true, backend: 'ai-search', totalChunks: 49593, uploaded: 49593, mode: 'full' }),
  });
  assert.equal(r.verdict, 'ok');
  assert.match(r.message, /backend=ai-search/);
});

test('200 ok:true on the Cosmos fallback (no AI Search) → ok, honest-gate note', () => {
  const r = classifyReindexResult({
    code: 200,
    body: JSON.stringify({
      ok: true,
      backend: 'cosmos',
      totalChunks: 100,
      uploaded: 100,
      warnings: ['LOOM_AI_SEARCH_SERVICE not set — using Cosmos substring fallback.'],
    }),
  });
  assert.equal(r.verdict, 'ok');
  assert.match(r.message, /AI Search not configured/i);
});

test('401 (token missing/mismatched) → fail loud (the stale-index bug)', () => {
  const r = classifyReindexResult({ code: 401, body: JSON.stringify({ ok: false, error: 'unauthenticated' }) });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.level, 'error');
  assert.match(r.message, /LOOM_INTERNAL_TOKEN/);
});

test('403 → fail loud', () => {
  assert.equal(classifyReindexResult({ code: 403, body: '' }).verdict, 'fail');
});

test('502 real reindex failure → fail loud', () => {
  const r = classifyReindexResult({
    code: 502,
    body: JSON.stringify({ ok: false, backend: 'ai-search', error: 'Upload batch 0: 503 service busy' }),
  });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NOT refreshed/i);
});

test('5xx honest "not configured" gate → tolerate (warning), exit 0', () => {
  const r = classifyReindexResult({
    code: 503,
    body: JSON.stringify({ ok: false, error: 'AI Search not provisioned in this deployment' }),
  });
  assert.equal(r.verdict, 'tolerate');
  assert.equal(r.level, 'warning');
});

test('000 unreachable over Front Door → tolerate (transient), exit 0', () => {
  const r = classifyReindexResult({ code: '000', body: '' });
  assert.equal(r.verdict, 'tolerate');
  assert.match(r.message, /internal network|TRANSIENT/i);
});

test('2xx but ok:false is a contract violation → fail', () => {
  assert.equal(classifyReindexResult({ code: 200, body: JSON.stringify({ ok: false }) }).verdict, 'fail');
});

test('404 (route absent / wrong URL) → fail loud', () => {
  assert.equal(classifyReindexResult({ code: 404, body: 'Not Found' }).verdict, 'fail');
});

test('CLI exit codes: fail → 1, ok/tolerate → 0', () => {
  const fail = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, HTTP_CODE: '401', RESP_BODY: '{"ok":false}' },
  });
  assert.equal(fail.status, 1);
  assert.match(fail.stdout, /::error::/);

  const ok = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, HTTP_CODE: '200', RESP_BODY: '{"ok":true,"backend":"ai-search","totalChunks":10,"uploaded":10}' },
  });
  assert.equal(ok.status, 0);

  const transient = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, HTTP_CODE: '000', RESP_BODY: '' },
  });
  assert.equal(transient.status, 0);
  assert.match(transient.stdout, /::warning::/);
});

// ─────────────────────────────────────────────────────────────────────────────
// #2929, 2026-08-04 — the empty-corpus 502 and the async 202 + poll contract.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * THE REGRESSION THIS PINS. copilot-quality-evals run 30937670794 got
 * HTTP 502 `{"ok":false,"backend":"none","totalChunks":0,…,"error":"No corpus
 * chunks discovered — check that docs/ and PRPs/ exist relative to cwd"}` back
 * in ~160ms — a hard failure (the console image shipped without its staged
 * corpus), not a timeout and not an infra gate. But `no corpus chunks` was in
 * NOT_CONFIGURED_RE, so the classifier called it an honest gate, exited 0, and
 * the eval measured a STALE index while reporting hit-rates as if fresh.
 *
 * MUTATION-PROOF: put `|no corpus chunks` back into NOT_CONFIGURED_RE (or drop
 * the NO_CORPUS_RE branch that precedes it) and this test goes RED.
 */
test('empty corpus (502) is a REAL failure, never an honest gate', () => {
  const r = classifyReindexResult({
    code: 502,
    body: JSON.stringify({
      ok: false,
      backend: 'none',
      totalChunks: 0,
      uploaded: 0,
      byKind: {},
      warnings: [],
      error: 'No corpus chunks discovered — check that docs/ and PRPs/ exist relative to cwd',
    }),
  });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.level, 'error');
  assert.match(r.message, /NO CORPUS/i);
  assert.match(r.message, /stage-copilot-corpus\.sh/);
});

test('empty corpus fails via the CLI too (exit 1)', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HTTP_CODE: '502',
      RESP_BODY: '{"ok":false,"backend":"none","totalChunks":0,"error":"No corpus chunks discovered — check that docs/ and PRPs/ exist relative to cwd"}',
    },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /::error::/);
});

test('202 Accepted is NOT a completion — verdict "accepted", exit 0', () => {
  const r = classifyReindexResult({
    code: 202,
    body: JSON.stringify({ ok: true, accepted: true, jobId: 'abc-123', state: 'running' }),
  });
  assert.equal(r.verdict, 'accepted');
  assert.notEqual(r.verdict, 'ok'); // must not be mistaken for a finished refresh
  assert.match(r.message, /poll/i);
});

test('202 with ok:false is a contract violation → fail', () => {
  assert.equal(
    classifyReindexResult({ code: 202, body: JSON.stringify({ ok: false, error: 'nope' }) }).verdict,
    'fail',
  );
});

const POLL_FRESH = JSON.stringify({
  ok: true,
  backend: 'ai-search',
  job: { state: 'succeeded' },
  freshness: { state: 'fresh', indexedChunkCount: 49593 },
});

test('poll: freshness fresh → ok', () => {
  const r = classifyReindexPoll({ outcome: 'fresh', body: POLL_FRESH });
  assert.equal(r.verdict, 'ok');
  assert.match(r.message, /FRESH index/i);
});

test('poll: job failed → fail loud', () => {
  const r = classifyReindexPoll({
    outcome: 'failed',
    body: JSON.stringify({ ok: true, job: { state: 'failed', error: 'AI Search upload failed: 403' }, freshness: { state: 'stale' } }),
  });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NOT refreshed/i);
});

/**
 * #4498 round 5 — THE ANNOTATION IS ITS OWN PUBLICATION SURFACE.
 *
 * `lastRun.error` is REMOTE-SUPPLIED: whatever the failing console replica chose
 * to store in the durable record. This module embeds it in a `::error::`
 * workflow annotation, which lands in a PUBLIC Actions log in a PUBLIC repo.
 *
 * This test exists because round 5's FIRST redaction attempt missed this path
 * entirely. It redacted the shell's `$LAST_ERROR` echo and stopped there, on the
 * reasoning that both consumers print "the same string" — they do not, they are
 * two independent readers of the same remote field, and the end-to-end test in
 * `reindex-loom-docs.test.mjs` caught this one still emitting the raw value.
 * That test covers both paths through the shell; this one pins the classifier
 * directly, so the guard cannot be lost by a change to the shell alone.
 *
 * MUTATION-PROOF: make `redactVerdict()` in the module under test return its
 * argument unchanged and the first two assertions go RED. Round 5 pinned this
 * to a `redactSecrets(...)` wrapper on the `why` assignment in the
 * `rebuild_failed` arm; round 6 removed that wrapper, because redacting one
 * field by hand is what left the other eight sites raw.
 *
 * Two-sided on purpose. Redaction that ate the diagnosis would be its own
 * defect: this arm exists to tell an operator WHY the rebuild failed, and a
 * message reduced to `[redacted]` sends the next investigation nowhere.
 */
test('#4498 round 5 — a credential in the remote error is redacted out of the ::error:: annotation, and the diagnosis survives', () => {
  const sig = 'YW5ub3RhdGlvbi1zaWduYXR1cmUtbXVzdC1ub3QtcHVibGlzaA';
  const key = 'QW5ub3RhdGlvbkFjY291bnRLZXlEb05vdFB1Ymxpc2g9PQ';
  const r = classifyReindexPoll({
    outcome: 'rebuild_failed',
    body: JSON.stringify({
      ok: true,
      freshness: {
        state: 'stale',
        lastRun: {
          jobId: 'j-1',
          finishedAt: '2026-09-14T00:00:00Z',
          error: `manifest PUT to https://loomstg.blob.core.windows.net/help/manifest.json?sig=${sig} failed: 403 Forbidden (AccountKey=${key})`,
        },
      },
    }),
  });

  assert.equal(r.verdict, 'fail');
  // The credentials are GONE.
  assert.ok(!r.message.includes(sig), `SAS signature reached the annotation: ${r.message}`);
  assert.ok(!r.message.includes(key), `account key reached the annotation: ${r.message}`);
  assert.match(r.message, /sig=\[redacted\]/);
  assert.match(r.message, /AccountKey=\[redacted\]/);
  // The diagnosis SURVIVES — host, status, and operation all still readable.
  // Exact-substring, not a regex: CodeQL #1053 read the partial host pattern as
  // an incomplete-URL-sanitization sink, and the full URL is the stronger
  // assertion anyway — it pins the path, not just the domain.
  assert.ok(
    r.message.includes('https://loomstg.blob.core.windows.net/help/manifest.json'),
    r.message,
  );
  assert.match(r.message, /403 Forbidden/);
  assert.match(r.message, /manifest PUT/);
  // And this is still the durable-record arm, not some other branch.
  assert.match(r.message, /reindex FAILED on the replica that ran it/);
});

/**
 * #4498 round 6 — THE BOUNDARY, NOT THE FIELD.
 *
 * Round 5 redacted exactly ONE of the sites that interpolate a remote string
 * into a verdict message, and the same edit ADDED another raw one: it began
 * printing `freshness.reason` — a console-supplied string — in the `timeout`
 * arm's `unknown` branch, with no redaction. Neither arm exercised here carries
 * a `redactSecrets` call of its own; both are covered because `redactVerdict()`
 * wraps the exported contract, the way `deploy-retry.mjs` redacts at its write
 * boundary rather than per field.
 *
 * MUTATION-PROOF: make `redactVerdict()` return its argument unchanged and BOTH
 * cases go RED — as does the round-5 test above. That is the point of moving
 * the redaction: one boundary now carries every site, so one mutation kills
 * every redaction assertion in this file rather than one arm's.
 *
 * Two-sided, like the round-5 test: a redaction that ate the diagnosis would be
 * its own defect, so each case also asserts the operator-actionable part of the
 * message survived.
 */
test('#4498 round 6 — the arms round 5 left raw are redacted by the boundary, and their diagnoses survive', () => {
  // The same allowlisted fixtures the round-5 test uses. They decode to English
  // sentences saying they must not be published; reusing them keeps this file's
  // `.gitleaks.toml` allowlist to the four literals already justified there.
  const sig = 'YW5ub3RhdGlvbi1zaWduYXR1cmUtbXVzdC1ub3QtcHVibGlzaA';
  const key = 'QW5ub3RhdGlvbkFjY291bnRLZXlEb05vdFB1Ymxpc2g9PQ';

  // (a) `job.error`, the `failed` arm. Remote-supplied, never redacted by round 5.
  const failed = classifyReindexPoll({
    outcome: 'failed',
    body: JSON.stringify({
      ok: true,
      job: {
        state: 'failed',
        error: `manifest PUT to https://loomstg.blob.core.windows.net/help/manifest.json?sig=${sig} failed: 403 Forbidden (AccountKey=${key})`,
      },
      freshness: { state: 'stale' },
    }),
  });
  assert.equal(failed.verdict, 'fail');
  assert.ok(!failed.message.includes(sig), `SAS signature reached the annotation: ${failed.message}`);
  assert.ok(!failed.message.includes(key), `account key reached the annotation: ${failed.message}`);
  assert.match(failed.message, /sig=\[redacted\]/);
  assert.match(failed.message, /AccountKey=\[redacted\]/);
  // The diagnosis survives, and it is still the reindex-failed arm.
  assert.match(failed.message, /403 Forbidden/);
  assert.match(failed.message, /loom-docs reindex FAILED/);

  // (b) `freshness.reason`, the `timeout` arm's `unknown` branch — the site
  // round 5's OWN fix introduced, unredacted, in the file where it closed one.
  const timedOut = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 600,
    body: JSON.stringify({
      ok: true,
      job: { state: 'idle' },
      freshness: {
        state: 'unknown',
        reason: `manifest HEAD failed: 403 Forbidden (AccountKey=${key}) via ?sig=${sig}`,
      },
    }),
  });
  assert.equal(timedOut.verdict, 'fail');
  assert.ok(!timedOut.message.includes(sig), `SAS signature reached the annotation: ${timedOut.message}`);
  assert.ok(!timedOut.message.includes(key), `account key reached the annotation: ${timedOut.message}`);
  assert.match(timedOut.message, /sig=\[redacted\]/);
  assert.match(timedOut.message, /AccountKey=\[redacted\]/);
  // The reason still reaches the operator, and this is still the unknown branch.
  assert.match(timedOut.message, /manifest HEAD failed/);
  assert.match(timedOut.message, /COULD NOT READ ITS OWN MANIFEST/);
});

/**
 * MUTATION-PROOF (the load-bearing one). Make the poller treat a timeout as
 * success — i.e. change the 'timeout' branch to `verdict:'ok'` (or to
 * 'tolerate') — and this test goes RED. A timeout is a refusal: silently
 * proceeding is precisely how the eval ends up measuring the stale index this
 * whole step exists to prevent.
 */
test('poll: timeout is a REFUSAL, never a pass', () => {
  const r = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 600,
    body: JSON.stringify({ ok: true, job: { state: 'running' }, freshness: { state: 'stale' } }),
  });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.level, 'error');
  assert.match(r.message, /600s/);
  assert.match(r.message, /REFUSAL/i);
});

/**
 * #4498 — AN UNREADABLE BODY IS NOT A STALE INDEX (deploy-integrity R7).
 *
 * `freshness.state` falls back to 'unknown' when no poll returned a body the
 * classifier could parse it out of. The timeout branch used to read that as
 * `job=unknown` → idle and emit «this is "the index is stale and no rebuild was
 * seen"» — a claim about the CORPUS assembled from having read nothing, which
 * points the reader at the rebuild when the defect is in the poll path.
 *
 * MUTATION-PROOF: delete the `unreadable` branch and the old stale-index
 * sentence comes back, so the negative assertion below goes RED. Keep BOTH
 * halves — the positive one alone would survive a branch that also asserted
 * staleness, and the refusal assertion keeps "we do not know" from softening
 * into a pass.
 */
test('poll: timeout on an UNREADABLE body does not claim the index is stale', () => {
  const r = classifyReindexPoll({ outcome: 'timeout', waitedSeconds: 900, body: '' });
  assert.equal(r.verdict, 'fail'); // not knowing is still a refusal
  assert.match(r.message, /REFUSAL/);
  assert.match(r.message, /FRESHNESS STATE WAS NEVER READ/);
  assert.doesNotMatch(r.message, /the index is stale/i);
  assert.doesNotMatch(r.message, /measure a STALE index/i);
  assert.doesNotMatch(r.message, /NOTHING WAS OBSERVED RUNNING/);
});

/** The counterfactual: a body that DID carry `stale` still gets the stale
 *  sentence. Without this, deleting the idle branch entirely would pass. */
test('poll: timeout on a body that READ stale/idle keeps the stale-index finding', () => {
  const r = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 900,
    body: JSON.stringify({ ok: true, job: { state: 'idle' }, freshness: { state: 'stale' } }),
  });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NOTHING WAS OBSERVED RUNNING/);
  assert.match(r.message, /the index is stale/i);
  assert.match(r.message, /measure a STALE index/i);
  assert.doesNotMatch(r.message, /FRESHNESS STATE WAS NEVER READ/);
});

/**
 * #4498 round 4 — THE ROUND-3 FIX WAS ITSELF AN R7 VIOLATION, ON AN INPUT
 * NEITHER TEST ABOVE COULD PRODUCE.
 *
 * Round 3 discriminated on the VALUE `'unknown'`. That value has two producers:
 * the `?? 'unknown'` fallback (nothing parsed — the test above) and a fully
 * parsed body whose `freshness.state` IS `'unknown'`, which is what
 * `evaluateFreshness` returns when `manifestError` is set — a branch THIS SAME
 * PR added. The two tests above use `body: ''` and a `stale` body, so both stay
 * GREEN with the defect present: 42/42 passed while a real poll would print
 * "no poll returned a body carrying a `freshness.state`" on the same line as
 * `indexedChunks=51079 backend=ai-search`.
 *
 * MUTATION-PROOF: revert `neverRead` to `state === 'unknown'` and this goes RED
 * on the NEVER-READ assertion. The `AI Search 503` assertion is the second half
 * and it is not redundant — a branch that correctly stayed quiet about the poll
 * path but still dropped `freshness.reason` would pass the first assertion
 * alone, and the reason is the only string naming what actually broke.
 */
test('poll: timeout on a PARSED body whose freshness.state is literally unknown blames the manifest store, not the poll', () => {
  const r = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 900,
    attempts: 60,
    body: JSON.stringify({
      backend: 'ai-search',
      job: { state: 'idle' },
      freshness: {
        state: 'unknown',
        reason: 'The corpus manifest could not be READ (AI Search 503 on help-corpus-manifest).',
        indexedChunkCount: 51079,
      },
    }),
  });
  assert.equal(r.verdict, 'fail'); // not knowing is still a refusal
  assert.match(r.message, /REFUSAL/);
  // The body WAS read. Saying otherwise is the R7 defect.
  assert.doesNotMatch(r.message, /NEVER READ/i);
  assert.doesNotMatch(r.message, /no poll returned a body/i);
  // It must carry the cause it was handed, not discard it.
  assert.match(r.message, /AI Search 503/);
  assert.match(r.message, /COULD NOT READ ITS OWN MANIFEST/);
  // …and must not manufacture a corpus claim it never established.
  assert.doesNotMatch(r.message, /the index is stale/i);
  assert.doesNotMatch(r.message, /measure a STALE index/i);
});

/**
 * #4498 round 4, adjacent R7 case: a `never-indexed` corpus is not a STALE one.
 * The idle arm printed "the index is stale and no rebuild was seen" over a body
 * that said the index had never been built — and round 3's own test pinned that
 * wording by asserting `/the index is stale/i` for this very input class.
 */
test('poll: timeout on a NEVER-INDEXED body does not call the corpus stale', () => {
  const r = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 900,
    body: JSON.stringify({ job: { state: 'idle' }, freshness: { state: 'never-indexed' } }),
  });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NOTHING WAS OBSERVED RUNNING/); // still the idle finding
  assert.match(r.message, /NEVER been indexed/i);
  assert.doesNotMatch(r.message, /the index is stale/i);
  assert.doesNotMatch(r.message, /measure a STALE index/i);
  assert.doesNotMatch(r.message, /NEVER READ/i); // it WAS read
});

/** The detail line carried the same conflation: an unparsed body printed
 *  `freshness=unknown`, which reads as "the body said unknown". */
test('poll: detail distinguishes a body that was never read from one that said unknown', () => {
  const never = classifyReindexPoll({ outcome: 'timeout', waitedSeconds: 900, body: '' });
  assert.match(never.message, /freshness=<never-read>/);
  const said = classifyReindexPoll({
    outcome: 'timeout',
    waitedSeconds: 900,
    body: JSON.stringify({ freshness: { state: 'unknown' }, job: { state: 'idle' } }),
  });
  assert.match(said.message, /freshness=unknown\b/);
});

test('poll: unreachable over Front Door → tolerate (transient)', () => {
  const r = classifyReindexPoll({ outcome: 'unreachable', body: '' });
  assert.equal(r.verdict, 'tolerate');
  assert.match(r.message, /internal network|TRANSIENT/i);
});

/** An outcome the poll loop never emits must not silently pass. */
test('poll: unknown outcome → fail (no assumed success)', () => {
  assert.equal(classifyReindexPoll({ outcome: 'maybe?', body: '' }).verdict, 'fail');
  assert.equal(classifyReindexPoll({ outcome: '', body: '' }).verdict, 'fail');
});

test('poll CLI: MODE=poll routes to the poll classifier and exits 1 on timeout', () => {
  const timeout = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, MODE: 'poll', POLL_OUTCOME: 'timeout', POLL_WAITED_S: '900', POLL_BODY: '{}' },
  });
  assert.equal(timeout.status, 1);
  assert.match(timeout.stdout, /::error::/);

  const fresh = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, MODE: 'poll', POLL_OUTCOME: 'fresh', POLL_BODY: POLL_FRESH },
  });
  assert.equal(fresh.status, 0);
  assert.match(fresh.stdout, /FRESH index/i);
});

// ── gateway 5xx: INDETERMINATE, not a verdict (#3396) ────────────────────────
//
// Measured on copilot-quality-evals 2026-08-13: 4 of 12 runs red on
// `reindex POST … -> HTTP 504` with a Front Door HTML body, ~30s in — including
// on `push` to main. The POST handler cannot be the slow party: it does an auth
// check, a stat-only corpus count, fires the job and returns 202. So the edge
// answered for the console and we do NOT know whether a replica saw the request.
// Failing asserts it did not; tolerating asserts it did. Neither was measured.

/** A real Front Door edge error page — HTML, not the console's JSON. */
const FD_EDGE_HTML =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN"' +
  '"http://www.w3.org/TR/html4/strict.dtd">\n<HTML><HEAD><TITLE>The request timed out.</TITLE>';

test('504 with a gateway HTML body → poll (indeterminate), never a bare pass', () => {
  const r = classifyReindexResult({ code: 504, body: FD_EDGE_HTML });
  assert.equal(r.verdict, 'poll');
  assert.equal(r.level, 'warning');
  // R7: it must say it does not know, not assert an outcome in either direction.
  assert.match(r.message, /UNKNOWN/);
  assert.match(r.message, /not asserting either way/i);
  assert.doesNotMatch(r.message, /index (was|is) refreshed/i);
});

test('502 and 503 gateway bodies poll too (same edge class)', () => {
  for (const code of [502, 503]) {
    assert.equal(classifyReindexResult({ code, body: '<html>edge</html>' }).verdict, 'poll');
  }
});

// The narrowing that keeps this from becoming a hole. If the CONSOLE answered,
// its answer IS the measurement — polling past it would let the app fail quietly.
test('a 5xx the CONSOLE answered (parseable JSON) still fails loud', () => {
  const r = classifyReindexResult({ code: 502, body: JSON.stringify({ ok: false, error: 'kaboom' }) });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NOT refreshed/i);
});

test('500 is NEVER indeterminate — it is the app’s own code', () => {
  assert.equal(classifyReindexResult({ code: 500, body: '<html>whatever</html>' }).verdict, 'fail');
});

test('the empty-corpus 502 outranks the gateway branch even with an HTML-ish body', () => {
  const r = classifyReindexResult({ code: 502, body: '<html>No corpus chunks discovered</html>' });
  assert.equal(r.verdict, 'fail');
  assert.match(r.message, /NO CORPUS/);
});

test('CLI exit code for the indeterminate verdict is 75, distinct from 0 and 1', () => {
  const gw = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, MODE: 'post', HTTP_CODE: '504', RESP_BODY: FD_EDGE_HTML },
  });
  // 0 would skip the poll and pass silently; 1 would fail on an unmeasured
  // premise. Both are the bugs this exit code exists to avoid.
  assert.equal(gw.status, 75);
  assert.match(gw.stdout, /::warning::/);
});

// ── trigger_refused: a REFUSED trigger is not a SLOW rebuild (#3472) ─────────
//
// Measured on copilot-quality-evals run 33472611043 (2026-09-01): a gateway 504
// on the POST, then 57 polls over 904s every one of which read
// `freshness=stale job=idle`, then a red whose message was "did not reach a
// fresh state within 904s". That message is true and useless — it describes the
// rebuild's duration when the rebuild was never accepted. The poll loop now
// recognises that shape and hands the classifier its own outcome.
//
// It is a RENAME of `timeout` applied after the same ceiling, not an early
// exit: the first revision of this change DID end the wait on the streak, and a
// real-server counterfactual showed that turning a run which exits 0 at head
// (fresh at poll 9) into exit 1 at poll 8. Nothing here may imply the wait was
// shortened.

/** The body every one of those 57 polls returned. */
const POLL_STALE_IDLE = JSON.stringify({
  ok: true,
  backend: 'ai-search',
  job: { state: 'idle', jobId: null, error: null },
  freshness: { state: 'stale', indexedChunkCount: 49593 },
});

test('poll: trigger_refused is a FAIL, and names the request path — not the rebuild', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 8,
    postCode: 504,
    postAttempts: 2,
  });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.level, 'error');
  assert.match(r.message, /TRIGGER REFUSED/);
  // The whole point of the separate verdict: a reader must be pointed at the
  // edge/origin path, not told the rebuild was slow.
  assert.match(r.message, /REQUEST-PATH problem, not a slow rebuild/i);
  assert.match(r.message, /originResponseTimeoutSeconds/);
  // It must report the evidence it actually had.
  assert.match(r.message, /2 POST attempt\(s\)/);
  assert.match(r.message, /HTTP 504/);
  assert.match(r.message, /8 poll\(s\) over 128s/);
});

/**
 * MUTATION-PROOF, and the reason this verdict is allowed to exist at all
 * (deploy-integrity R7). `job.state` is the ANSWERING REPLICA's view and the
 * corpus manifest is written only at the END of a rebuild, so neither "idle"
 * nor "chunk count unchanged" proves that nothing ran. Delete either caveat
 * from the message and this goes RED: the verdict would then be asserting two
 * things the poll loop cannot observe.
 */
test('poll: trigger_refused states its CAVEATS and never claims "no job ran"', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 8,
    postCode: 504,
    postAttempts: 2,
  });
  assert.match(r.message, /ANSWERING replica/i, 'must disclose the replica-scope caveat');
  assert.match(r.message, /does not prove no job started anywhere/i);
  assert.match(r.message, /written only at the END of a rebuild/i, 'must disclose the manifest caveat');
  // The claims it may NOT make.
  assert.doesNotMatch(r.message, /no (job|rebuild) (ran|started)\b(?! anywhere)/i);
  assert.doesNotMatch(r.message, /nothing ran/i);
  assert.match(r.message, /never OBSERVED/i, 'the positive claim must be scoped to observation');
});

/** A RENAME of `timeout`, produced after the same ceiling. It must never soften
 *  the EXIT CODE, and it must not claim it shortened anything. */
test('poll CLI: trigger_refused exits 1 (fail-closed intact)', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MODE: 'poll',
      POLL_OUTCOME: 'trigger_refused',
      POLL_BODY: POLL_STALE_IDLE,
      POLL_WAITED_S: '128',
      POLL_ATTEMPTS: '8',
      POST_CODE: '504',
      POST_ATTEMPTS: '2',
    },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /::error::/);
  assert.match(res.stdout, /TRIGGER REFUSED/);
  assert.match(res.stdout, /RENAME, not a shortcut/);
});

/**
 * R7 on the message's own inputs. With no POST_CODE plumbed through, the message
 * may not invent one.
 */
test('poll: trigger_refused with no postCode does not invent a status code', () => {
  const r = classifyReindexPoll({ outcome: 'trigger_refused', body: POLL_STALE_IDLE, attempts: 8 });
  assert.match(r.message, /no application body/);
  assert.doesNotMatch(r.message, /HTTP \d/);
});

/**
 * R7 on the message's own inputs, second half — and a defect the reviewer of
 * PR #4373 MEASURED at the first revision of this file: with no POST_ATTEMPTS
 * the message read "All 2 POST attempt(s) were answered by the EDGE" over a run
 * whose attempt count was never handed over. Two is not a floor either — the
 * shell makes ONE attempt when POST_RETRIES=0 or when its pre-retry probe skips
 * the retry. An invented count is a measurement claim that was not measured.
 *
 * MUTATION-PROOF: restore the `: 2` fallback and this goes RED.
 */
test('poll: trigger_refused with no postAttempts does not invent an attempt COUNT', () => {
  const r = classifyReindexPoll({ outcome: 'trigger_refused', body: POLL_STALE_IDLE, attempts: 8 });
  assert.doesNotMatch(r.message, /All \d+ POST attempt/);
  assert.match(r.message, /Every POST attempt\(s\) were answered by the EDGE/);
});

/** A ONE-attempt run says one. The count is evidence, so it must be the real one. */
test('poll: trigger_refused reports a SINGLE POST attempt as 1, not 2', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    attempts: 8,
    postCode: 504,
    postAttempts: 1,
  });
  assert.match(r.message, /All 1 POST attempt\(s\)/);
  assert.doesNotMatch(r.message, /All 2 POST attempt/);
});

/**
 * R7 on the POLL count — the #4373 review's second blocking finding, MEASURED
 * against the real harness at 10 claimed / 8 observed.
 *
 * The clause asserts a `freshness=stale job=idle` reading with an unchanged
 * chunk count. Only the TRAILING streak established that; `attempts` is every
 * poll the loop made, including unreachable ones and any that read something
 * else before the streak began. The two numbers must not be conflated.
 *
 * MUTATION-PROOF: make the message print `attempts` where it prints `idleStreak`
 * and the first assertion goes RED (it would read "the LAST 10 of 10").
 */
test('poll: trigger_refused claims the TRAILING streak, not every poll', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 10,
    idleStreak: 8,
    postCode: 504,
    postAttempts: 2,
  });
  assert.match(r.message, /Of the 10 poll\(s\) over 128s that followed, the LAST 8 read freshness=stale/);
  // The refuted sentence: the total presented as the polls that did the reading.
  assert.doesNotMatch(r.message, /10 poll\(s\) over 128s since then read freshness=stale/);
  assert.doesNotMatch(r.message, /the LAST 10/);
});

/**
 * Same rule as the attempt count: with no streak handed over, do not invent one.
 * The message drops the number and says "the TRAILING" instead.
 */
test('poll: trigger_refused with no idleStreak does not invent a poll COUNT for the reading', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 10,
    postCode: 504,
    postAttempts: 2,
  });
  assert.match(r.message, /the TRAILING ones read freshness=stale/);
  assert.doesNotMatch(r.message, /the LAST \d+ read/);
});

/**
 * PER-ATTEMPT STATUS CODES (#4373 review §4). `postCode` is the LAST attempt's
 * status and the sentence is plural, so naming it alone attributed one sample to
 * every attempt: "All 2 POST attempt(s) were answered by the EDGE (HTTP 502…)"
 * when attempt 1 was a 504. With `postCodes` the message names each in order.
 *
 * MUTATION-PROOF: drop the `postCodes` branch and this reads "(HTTP 502 on the
 * LAST attempt…)" — RED on the first assertion.
 */
test('poll: trigger_refused names EVERY attempt\'s status when it has them', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 8,
    idleStreak: 8,
    postCode: 502,
    postCodes: '504,502',
    postAttempts: 2,
  });
  assert.match(r.message, /HTTP 504 then 502, one per attempt, no application body/);
  assert.doesNotMatch(r.message, /\(HTTP 502, no application body\)/);
});

/**
 * And with only the LAST code available it must SAY that is what it is, rather
 * than letting the plural sentence imply it covered them all.
 */
test('poll: trigger_refused with only postCode scopes it to the LAST attempt', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 8,
    idleStreak: 8,
    postCode: 502,
    postAttempts: 2,
  });
  assert.match(r.message, /HTTP 502 on the LAST attempt, no application body/);
});

/** One attempt, one code: no "then", no "LAST attempt" hedge — it IS all of them. */
test('poll: trigger_refused with a single collected code names it plainly', () => {
  const r = classifyReindexPoll({
    outcome: 'trigger_refused',
    body: POLL_STALE_IDLE,
    waitedSeconds: 128,
    attempts: 8,
    idleStreak: 8,
    postCodes: '504',
    postAttempts: 1,
  });
  assert.match(r.message, /\(HTTP 504, no application body\)/);
  assert.doesNotMatch(r.message, /HTTP 504 then/);
  assert.doesNotMatch(r.message, /LAST attempt/);
});

/*
 * ── POST_CODE / POST_CODES ARE WHITELISTED AT THE ENV BOUNDARY ──────────────
 *
 * Both are read from the environment and interpolated into a message written to
 * stdout, which CodeQL flags as `js/clear-text-logging` (alerts 1034/1035). The
 * values the caller actually produces are `curl -w '%{http_code}'` outputs, so
 * the alert is a false positive on them — but that is a claim about a producer
 * this script cannot see. `statusCodesOnly` makes it true at the boundary
 * instead of merely likely.
 *
 * These drive the CLI rather than the exported function, because the whitelist
 * IS the env boundary: testing the function would step over the thing under
 * test. The first case is the CONTROL — it proves the assertion can see a code
 * at all, so the "dropped" cases below are not passing vacuously.
 */
test('poll CLI: real curl status codes pass through the whitelist untouched', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MODE: 'poll',
      POLL_OUTCOME: 'trigger_refused',
      POLL_BODY: POLL_STALE_IDLE,
      POLL_WAITED_S: '128',
      POLL_ATTEMPTS: '8',
      POST_CODES: '504,502',
      POST_ATTEMPTS: '2',
    },
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /HTTP 504 then 502, one per attempt/);
});

test('poll CLI: a POST_CODE that is not a status code is dropped, not echoed', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MODE: 'poll',
      POLL_OUTCOME: 'trigger_refused',
      POLL_BODY: POLL_STALE_IDLE,
      POLL_WAITED_S: '128',
      POLL_ATTEMPTS: '8',
      POST_CODE: 'NOT-A-CODE-9f2a',
      POST_ATTEMPTS: '2',
    },
  });
  assert.equal(res.status, 1);
  assert.doesNotMatch(res.stdout, /NOT-A-CODE-9f2a/);
  // R7: having dropped it, the message must not invent a code either.
  assert.match(res.stdout, /\(no application body\)/);
  assert.doesNotMatch(res.stdout, /LAST attempt/);
});

test('poll CLI: a malformed POST_CODES list is dropped whole, not partially echoed', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MODE: 'poll',
      POLL_OUTCOME: 'trigger_refused',
      POLL_BODY: POLL_STALE_IDLE,
      POLL_WAITED_S: '128',
      POLL_ATTEMPTS: '8',
      POST_CODES: '504,NOT-A-CODE-9f2a',
      POST_ATTEMPTS: '2',
    },
  });
  assert.equal(res.status, 1);
  assert.doesNotMatch(res.stdout, /NOT-A-CODE-9f2a/);
  // Whitelisting is all-or-nothing on the list: a partially-valid list is not
  // silently trimmed to its valid prefix, which would report FEWER attempts
  // than were made and understate the failure.
  assert.doesNotMatch(res.stdout, /HTTP 504, no application body/);
  assert.match(res.stdout, /\(no application body\)/);
});

// ─────────────────────────────────────────────────────────────────────────────
// #4498 round 6 — `formatAnnotation`, the publication boundary.
//
// These exist because the two `console.log` calls this replaced were INVISIBLE
// to the structural guard in `_publication-surfaces.mjs`: run over this script
// beforehand, `streamWrites` enumerated ZERO, so `unboundedWrites` reported
// "no unbounded writes" over an empty population. The conversion is what makes
// the file enrollable in `publication-surface-bypasses.test.mjs`; these pin the
// two properties that enrollment does NOT check — the exact bytes, and that a
// remote-supplied newline cannot open a line this script did not write.
// ─────────────────────────────────────────────────────────────────────────────

test('#4498 formatAnnotation emits the same bytes the console.log pair did', () => {
  // `console.log(s)` wrote `s` plus one `\n`. `reindex-loom-docs.sh` never
  // captures this stdout (it reads only the exit code), so no consumer would
  // have caught a drift here — which is exactly why it is pinned.
  assert.equal(formatAnnotation('notice', 'reindex accepted'), 'reindex accepted\n');
  assert.equal(formatAnnotation('error', 'it failed'), '::error::it failed\n');
  assert.equal(formatAnnotation('warning', 'slow'), '::warning::slow\n');
});

test('#4498 a newline in the message cannot FORGE a second annotation', () => {
  // The runner parses `::error::` at the start of a log line. A remote string
  // containing a newline could therefore emit a workflow command this script
  // never issued.
  const out = formatAnnotation('notice', 'all good\n::error::the index is corrupt');
  assert.equal(out.indexOf('\n'), out.length - 1, `more than one line: ${JSON.stringify(out)}`);
  assert.match(out, /%0A::error::/);
});

test('#4498 every line-break flavour collapses to exactly one %0A', () => {
  // CRLF must not become two escapes, and a lone CR must not survive: a bare
  // `\r` lets a terminal renderer overwrite the line already printed.
  assert.equal(formatAnnotation('error', 'a\r\nb'), '::error::a%0Ab\n');
  assert.equal(formatAnnotation('error', 'a\rb'), '::error::a%0Ab\n');
  assert.equal(formatAnnotation('error', 'a\nb'), '::error::a%0Ab\n');
});

test('#4498 round 8 `%` is escaped FIRST, so the encoding is INJECTIVE', () => {
  // TWO ordering mistakes, and they need DIFFERENT witnesses. Escaping `%`
  // LAST turns `a\nb` into `a%250Ab` — the exact-equality assertions above
  // already kill that. Not escaping `%` AT ALL is invisible to every one of
  // them, because no fixture above contains a literal `%`, so they pass
  // unchanged under that mutant. This one does not: without the escape the
  // three characters `%0A` in a REMOTE string emerge byte-identical to a real
  // newline. That cannot forge a command — the runner splits stdout into lines
  // before it decodes — but it can still open a line break inside an annotation
  // this script did not write, which is the claim the boundary exists to make
  // false.
  assert.equal(formatAnnotation('error', '%0A'), '::error::%250A\n');
  assert.equal(formatAnnotation('error', '%25'), '::error::%2525\n');
  // The bare arm has NO decoder, so escaping there would corrupt a real `%`.
  assert.equal(formatAnnotation('notice', 'chunks 50% rebuilt'), 'chunks 50% rebuilt\n');
});

test('#4498 formatAnnotation redacts through the SHARED module, not a private copy', () => {
  // MUTATION-PROOF. Swap `redactSecrets` here for an identity function and this
  // goes RED. The fixture is the allowlisted #4498 literal — it decodes to an
  // English sentence saying it must not be published.
  const sig = 'Zm9yYmlkZGVuLXNpZ25hdHVyZS12YWx1ZS1kby1ub3QtcHVibGlzaA';
  const out = formatAnnotation('error', `manifest PUT failed: https://loomstg.blob.core.windows.net/c/m.json?sig=${sig}`);
  assert.ok(!out.includes(sig), `SAS signature reached the annotation: ${out}`);
  assert.match(out, /sig=\[redacted\]/);
  // Two-sided: the operator still has to be able to act on it.
  //
  // Exact substring rather than a host regex. CodeQL raised **alert #1055**,
  // rule **`js/regex/missing-regexp-anchor`** ("Missing regular expression
  // anchor"), HIGH, on the `/loomstg\.blob\.core\.windows\.net/` form that was
  // here — "arbitrary hosts may come before or after it".
  //
  // The rule id matters and an earlier version of this comment got it wrong: it
  // said `js/incomplete-url-substring-sanitization`, which is a real but
  // DIFFERENT rule, so anyone grepping the alert id to find out whether it had
  // been handled would have come up empty. Round 10 measured the recorded id
  // off the alert itself.
  //
  // This is an assertion, not a sanitiser, so the alert is a false positive in
  // substance — but this is a public repo, a new HIGH is not worth carrying,
  // and `includes` of the full URL is strictly more specific than the host
  // regex it replaces. Same fix and same reason as
  // `reindex-loom-docs.test.mjs:1200-1206`.
  assert.ok(
    out.includes('https://loomstg.blob.core.windows.net/c/m.json'),
    `expected the manifest URL to survive redaction, got: ${out}`,
  );
});

test('#4498 a newline in the REMOTE freshness.reason reaches stdout as one line', () => {
  // The site this closes is `:390`: `freshness.reason` is written by the failing
  // console replica and was `.trim()`ed only — never passed through
  // `firstLine()` like every other remote interpolation on this path. End to
  // end through the real CLI, because the unit assertions above would still pass
  // if `main()` bypassed the boundary.
  const res = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MODE: 'poll',
      POLL_OUTCOME: 'timeout',
      POLL_BODY: JSON.stringify({
        freshness: { state: 'unknown', reason: 'manifest unreadable\n::error::FORGED ANNOTATION' },
      }),
      POLL_WAITED_S: '900',
      POLL_ATTEMPTS: '30',
    },
  });
  const lines = res.stdout.split('\n').filter((l) => l !== '');
  assert.equal(lines.length, 1, `the remote reason opened a line: ${JSON.stringify(res.stdout)}`);
  assert.doesNotMatch(res.stdout, /\n::error::FORGED/);
  // The text still arrives — contained, not dropped. Losing the operator's one
  // string naming the cause would trade an R7 defect for a different one.
  assert.match(res.stdout, /manifest unreadable%0A::error::FORGED ANNOTATION/);
});

test('#4498 round 16 B1 — a credential straddling the 300 bound must not survive the truncation', () => {
  // TRUNCATE-THEN-REDACT PUBLISHES A SECRET. It does not merely publish less.
  //
  // `firstLine()` bounded at 300 with no redaction, and the redaction ran later
  // over the assembled message. A credential CUT by that bound leaves a
  // fragment too short for the rule that would have caught it, and the fragment
  // reaches the log verbatim. The `code=` rule needs {20,} characters, so a cut
  // to 18 disarms it exactly.
  //
  // The fixture is positioned arithmetically rather than by eyeball, because
  // the whole defect is an off-by-boundary:
  //
  //   indices    0..275  padding                        (276 chars)
  //   index         276   a SPACE                        (1 char)
  //   indices  277..281  "code="                        (5 chars)
  //   indices  282..321  the 40-char credential
  //   slice(0, 300) keeps 0..299  ->  282..299 = 18 credential characters
  //
  // 18 < 20, so before the fix those 18 characters were published. Redacting
  // BEFORE the slice sees the full 40-character value, matches, and replaces it.
  //
  // THE SPACE AT 276 IS LOAD-BEARING and the first draft omitted it. The rule is
  // `(?<![A-Za-z0-9_])(code=)…` — a deliberate negative lookbehind so that
  // `errorcode=`/`statuscode=` are NOT treated as a key. With `x` padding butted
  // straight against it, `xcode=` never matched, and the test failed WITH the
  // fix applied while appearing to prove the fix was broken. The fixture was
  // wrong, not the remedy. A probe that lifts the rule and tests both sides is
  // what separated those two readings.
  const SECRET = 'A1b2C3d4E5f6G7h8J9k0L1m2N3o4P5q6R7s8T9u0';
  assert.equal(SECRET.length, 40, 'the fixture must span the bound as computed');
  const LEAKED_IF_BROKEN = SECRET.slice(0, 18);
  const error = `${'x'.repeat(276)} code=${SECRET}`;
  assert.equal(error.indexOf(SECRET), 282, 'the credential must start at 282');

  const r = classifyReindexPoll({
    // `rebuild_failed` is the ONLY outcome that reaches the `lastRun.error`
    // read. Stated because the first draft of this test used `timeout`, PASSED
    // against the broken code, and would have shipped as a test that witnesses
    // nothing — the exact failure this suite exists to refuse, inside the test
    // written to refuse it. Probed every outcome; only this one reproduces it.
    outcome: 'rebuild_failed',
    body: JSON.stringify({
      freshness: { state: 'stale', lastRun: { error, finishedAt: '2026-09-15T00:00:00Z' } },
      job: { state: 'idle' },
    }),
    waitedSeconds: 600,
    attempts: 4,
  });

  // The precise claim: no fragment of the credential survives anywhere in the
  // published message. Asserting on the 18-character prefix rather than the
  // whole value is what makes this a witness — the whole value never appeared
  // even before the fix, because it was cut.
  assert.doesNotMatch(
    r.message,
    new RegExp(LEAKED_IF_BROKEN),
    'a credential fragment survived the 300-char truncation — this is redact-AFTER-truncate',
  );
  assert.doesNotMatch(r.message, new RegExp(SECRET), 'the whole credential must not appear either');
});

test('#4498 round 16 M2 — the sourceCommit 12-char bound must redact BEFORE it cuts', () => {
  // THE R2 FIX HAD ZERO TESTS AND A REVIEWER MEASURED THAT REVERTING IT
  // SURVIVED — 54/0 and 51/0. Their framing is the reason this test exists at
  // all: a security property that was defective one round ago and is now
  // covered by nothing is exactly the configuration that regresses, and on this
  // file that is not hypothetical.
  //
  // Same defect as B1, three lines up, in the same durable record.
  // `lastRun.sourceCommit` is bounded at 12 characters for display as a short
  // sha. Cutting BEFORE redaction leaves `code=` plus 7 survivors — far below
  // the rule's `{20,}` floor, so nothing downstream matches it:
  //
  //   "code=" (5) + 7 credential characters = the 12-char bound
  //
  // The field is MEANT to hold a build sha. That is not a control: the value
  // arrives in a remote response body, and a reviewer measured three of four
  // credential shapes publishing a fragment here (`AccountKey=` is contained
  // only because that rule has no length floor to fall below).
  const SECRET = 'A1b2C3d4E5f6G7h8J9k0L1m2N3o4P5q6R7s8T9u0';
  const LEAKED_IF_BROKEN = `code=${SECRET}`.slice(0, 12);
  assert.equal(LEAKED_IF_BROKEN, 'code=A1b2C3d', 'the fixture must span the 12-char bound');

  const r = classifyReindexPoll({
    // `rebuild_failed` is the only outcome that reads lastRun — same as B1.
    outcome: 'rebuild_failed',
    body: JSON.stringify({
      freshness: {
        state: 'stale',
        lastRun: { outcome: 'failed', sourceCommit: `code=${SECRET}`, finishedAt: '2026-09-15T00:00:00Z' },
      },
      job: { state: 'idle' },
    }),
    waitedSeconds: 600,
    attempts: 4,
  });

  assert.doesNotMatch(
    r.message,
    new RegExp(LEAKED_IF_BROKEN),
    'a credential fragment survived the sourceCommit 12-char cut — this is redact-AFTER-truncate',
  );

  // AND THE FIELD MUST STILL DO ITS JOB. A test that only asserts absence is
  // satisfied by deleting the feature, so pin the positive case too: a real
  // short sha still renders at 12 characters.
  const ok = classifyReindexPoll({
    outcome: 'rebuild_failed',
    body: JSON.stringify({
      freshness: {
        state: 'stale',
        lastRun: { outcome: 'failed', sourceCommit: 'abcdef0123456789abcdef', finishedAt: '2026-09-15T00:00:00Z' },
      },
      job: { state: 'idle' },
    }),
  });
  // ANCHORED ON THE CLOSING PAREN, and the first version was not — which made
  // the message a claim the assertion did not test. `/revision abcdef012345/`
  // matches a 12-character PREFIX, so widening the display bound from 12 to 40
  // SURVIVED at 55/0: the sha still rendered, just longer. Nothing unsafe
  // follows (redaction has already run), but an assertion whose message states
  // a property it does not check is the B2 shape one file over.
  assert.match(ok.message, /revision abcdef012345\)/, 'a genuine short sha must still render at EXACTLY 12 chars');
});

// ---------------------------------------------------------------------------
// #4392 -- an authenticated response body must not reach the Actions log.
//
// The reindex POST carries `Authorization: Bearer <internal token>`. If an
// endpoint echoes request headers into an error body (a reflecting 401/403
// handler, a proxy error page), `firstLine(raw)` / `summarize()` would publish
// them on a PUBLIC repo. Fixtures are built at runtime from a low-entropy seed.
//
// WHAT THESE TESTS CAN AND CANNOT KILL. They drive the exported classifier, which
// redacts at TWO layers (`firstLine()` and then `redactVerdict()` over the
// assembled message). Removing only ONE layer is an equivalent mutant at this
// seam: the other still redacts. Both layers removed turns the redaction tests
// below RED (mutation run recorded in the PR). The straddle tests above pin the
// ordering inside `firstLine()` itself.
//
// What was NOT observed: the live 401/403 body shape of the reindex endpoint.
// The 401/403 arm prints a fixed message and never interpolates the body, which
// the last test below pins.
// ---------------------------------------------------------------------------
const TOKEN = 'tok' + 'x'.repeat(14);
const JWT = 'eyJ' + 'a'.repeat(10) + '.' + 'b'.repeat(10) + '.' + 'c'.repeat(10);
const ECHO = `request rejected; Authorization: Bearer ${TOKEN} and bare ${JWT}`;

/** The credential-bearing values are gone, a marker is present, diagnostics survive. */
function assertEchoRedacted(message, arm) {
  assert.ok(!message.includes(TOKEN), `${arm}: the bearer token reached the log: ${message}`);
  assert.ok(!message.includes(JWT), `${arm}: the bare JWT reached the log: ${message}`);
  assert.ok(!message.includes('c'.repeat(10)), `${arm}: a JWT signature fragment survived: ${message}`);
  assert.match(
    message,
    /request rejected; Authorization: Bearer \[redacted\] and bare \[redacted-jwt\]/,
    `${arm}: redaction lost the surrounding diagnostic text`,
  );
}

test('#4392 5xx arm: an echoed bearer token and bare JWT are redacted, diagnostics kept', () => {
  const r = classifyReindexResult({ code: 500, body: ECHO });
  assert.equal(r.verdict, 'fail');
  assertEchoRedacted(r.message, '500');
});

test('#4392 unexpected-4xx arm (404): an echoed bearer token and bare JWT are redacted', () => {
  const r = classifyReindexResult({ code: 404, body: ECHO });
  assert.equal(r.verdict, 'fail');
  assertEchoRedacted(r.message, '404');
});

test('#4392 summarize() path: a JSON `error` carrying the echo is redacted', () => {
  const r = classifyReindexResult({ code: 502, body: JSON.stringify({ ok: false, backend: 'ai-search', error: ECHO }) });
  assert.match(r.message, /backend=ai-search/, 'summarize lost its non-secret fields');
  assertEchoRedacted(r.message, '502 JSON error');
});

test('#4392 401/403 arms never interpolate the response body', () => {
  for (const code of [401, 403]) {
    const r = classifyReindexResult({ code, body: ECHO });
    assert.ok(!r.message.includes(TOKEN) && !r.message.includes(JWT), `${code}: body text reached the message`);
    assert.match(r.message, new RegExp(`reindex rejected \\(HTTP ${code}\\)`), `${code}: the fixed diagnostic is gone`);
  }
});
