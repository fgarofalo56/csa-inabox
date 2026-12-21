/**
 * Unit coverage for check-empty-claim-read-evidence.mjs (#3281).
 *
 * The guard already runs six embedded fixtures on EVERY invocation, so this
 * suite deliberately does NOT re-test those. It covers the shapes the fixtures
 * do not reach, and it pins the two properties the rule's credibility rests on:
 *
 *   1. Population membership does not depend on the fix. A component that
 *      adopted the safe pattern is still judged, and a NEW defect beside the
 *      fixed claim is still caught. (The controls prove this for one file
 *      shape; here it is proved for the early-return spelling of the fix.)
 *   2. UNKNOWN is never reported as safe.
 *
 * Discovered and run by scripts/ci/check-node-test-suites.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, '..', 'check-empty-claim-read-evidence.mjs');

// Import the analyser without running its CLI.
const source = readFileSync(GUARD, 'utf8').replace(/\nmain\(\);\s*$/, '\n');
const {
  judgeSource, e6Norm, E6_SHAPE_L, E6_SHAPE_W_QUERYFN, E6_SHAPE_W_HELPER, E6_SHAPE_W_WRAPPER, escapeRegExp, e6FixAdvice,
} = await import(
  `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`
);

const verdicts = (src) => judgeSource(src, '<test>').claims.map((c) => c.verdict);
const reasons = (src) => judgeSource(src, '<test>').claims.map((c) => c.why);

test('early return on the error state gates the claim (E2 through a dominating return)', () => {
  const src = `'use client';
export function Panel() {
  const [rows, setRows] = useState<Row[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    clientFetch('/api/rows').then((r) => r.json()).then((j) => setRows(j.rows || []))
      .catch((e) => setErr(e?.message || String(e)));
  }, []);
  if (err) return <MessageBar intent="error">{err}</MessageBar>;
  return <div>{rows.length === 0 && <EmptyState title="No rows" />}</div>;
}
`;
  assert.deepEqual(verdicts(src), ['safe']);
  assert.match(String(reasons(src)[0]), /^E2/);
});

test('a SIBLING component in the same fixed file is still judged on its own merits', () => {
  const src = `'use client';
export function Panel() {
  const [rows, setRows] = useState<Row[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    clientFetch('/api/rows').then((r) => r.json()).then((j) => setRows(j.rows || []))
      .catch((e) => setErr(e?.message || String(e)));
  }, []);
  if (err) return <MessageBar intent="error">{err}</MessageBar>;
  return <div>{rows.length === 0 && <EmptyState title="No rows" />}</div>;
}

export function AuditPanel() {
  const [audits, setAudits] = useState<Row[]>([]);
  useEffect(() => {
    clientFetch('/api/audits').then((r) => r.json()).then((j) => setAudits(j.rows || []))
      .catch(() => {});
  }, []);
  return <div>{audits.length === 0 && <EmptyState title="No audit events" />}</div>;
}
`;
  // Panel adopted the fix; AuditPanel swallowed its read error. Adoption in one
  // component must never make the file stop being judged — this is the #3281
  // trap, tested across a component boundary rather than within one.
  assert.deepEqual(verdicts(src), ['safe', 'unguarded']);
});

test('a claim in a component with no read of its own is NOT judged', () => {
  const src = `'use client';
export function RowsTable({ rows }: { rows: Row[] }) {
  return <div>{rows.length === 0 && <EmptyState title="No rows" />}</div>;
}
`;
  const r = judgeSource(src, '<test>');
  assert.deepEqual(r.claims, []);
  assert.equal(r.noReadClaims, 1);
});

test('a component that reads but holds no useState is UNKNOWN, never safe', () => {
  const src = `'use client';
export function Panel() {
  const rows = useSomeCustomHook(() => clientFetch('/api/rows'));
  return <div>{rows.length === 0 && <EmptyState title="No rows" />}</div>;
}
`;
  assert.deepEqual(verdicts(src), ['unknown']);
});

test('a file the analyser cannot bracket-balance is UNKNOWN, never silently clean', () => {
  // A deliberately unbalanced source: the analyser must not report "no
  // violations here" on something it failed to parse.
  const src = `'use client';
export function Panel() {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => { clientFetch('/api/rows'); }, []);
  return <div>{rows.length === 0 && <EmptyState title="No rows" />}</div>;
`;
  assert.deepEqual(verdicts(src), ['unknown']);
});

test('an apostrophe in JSX prose does not open a phantom string', () => {
  // foundry-sub-editors.tsx: `a field's <em>Vector profile</em>` ran a phantom
  // string 900 lines to the next apostrophe and destroyed every scope boundary.
  const src = `'use client';
export function Panel() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    clientFetch('/api/rows').then((r) => r.json()).then((j) => setRows(j.rows || []))
      .catch((e) => setErr(String(e)));
  }, []);
  return (
    <div>
      <Caption1>Bind to a field's <em>Vector profile</em> in the Fields tab.</Caption1>
      {rows && rows.length === 0 && <EmptyState title="No rows" />}
    </div>
  );
}
`;
  assert.deepEqual(verdicts(src), ['safe']);
  assert.match(String(reasons(src)[0]), /^E1/);
});

test('a URL in JSX prose is not read as a line comment', () => {
  // airflow-job-editor.tsx: `<code>https://airflow.contoso.com</code>)` blanked
  // the rest of the line, including a closing paren.
  const src = `'use client';
export function Panel() {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => { clientFetch('/api/rows').then((r) => r.json()).then((j) => setRows(j.rows || [])); }, []);
  return (
    <div>
      <Caption1>Point it at <code>https://airflow.contoso.com</code> (any reachable host).</Caption1>
      {rows.length === 0 && <EmptyState title="No rows" />}
    </div>
  );
}
`;
  assert.deepEqual(verdicts(src), ['unguarded']);
});

// ---------------------------------------------------------------------------
// E6 — a react-query outcome as read evidence (#4771).
//
// Every negative below is ONE edit away from a SAFE base, and `variant()`
// throws if the edit did not apply — so no negative can silently be the base
// itself and pass for the wrong reason. Each names the guard condition whose
// removal turns it RED; the mutation run is in the PR body.
// ---------------------------------------------------------------------------

// The bases (WRAPPED, LOUD) and the review's acceptance set live in ONE module,
// so this suite and the round-6 comparison harness judge the same text.
import {
  variant, WRAPPED, LOUD, FIXTURES, REVIEW_IDS, ROUND7_IDS, ROUND8_IDS, ROUND9_IDS, ROUND10_IDS, COCKPIT_GETJSON, COCKPIT_READSTATE,
} from './_empty-claim-e6-acceptance.mjs';

test('E6 POSITIVE: a folded react-query outcome gates the claim (the finops cockpit shape)', () => {
  // Breaks if E6 stops recognising `W(Q).isError`, the fold, or the derived `rows`.
  assert.deepEqual(verdicts(WRAPPED), ['safe']);
  assert.match(String(reasons(WRAPPED)[0]), /^E6 !readState\(rowsQ\)\.isError$/);
});

/**
 * WRAPPED with the emptiness test reading `rowsQ.data` DIRECTLY instead of via
 * the derived `rows`. The negatives built on it are the ones where the data
 * link HOLDS, so the condition they target is the only thing that can stop
 * them — measured: on WRAPPED, three of them were also stopped by the data
 * link and their own mutation arm stayed green.
 */
const WRAPPED_DIRECT = variant(WRAPPED,
  'rows.length ? <Chart rows={rows} /> : (',
  '(rowsQ.data?.rows || []).length ? <Chart rows={rowsQ.data.rows} /> : (');

test('E6 POSITIVE: the same gate with the emptiness test reading the query data directly', () => {
  assert.deepEqual(verdicts(WRAPPED_DIRECT), ['safe']);
  assert.match(String(reasons(WRAPPED_DIRECT)[0]), /^E6 /);
});

test('E6 NEGATIVE (round 8): bare isError over a helper that throws on not-ok is not an allow-listed shape', () => {
  // Round 7 called this SAFE, and it is honest code. But no real E6 claim reads
  // a bare isError through a same-file helper, so the allow-list refuses it: a
  // DISCLOSED false negative (guard header), not a finding. Breaks if a bare
  // isError is ever accepted over `() => H(URL)`, i.e. if Shape L stops
  // requiring the loud read to be the queryFn itself.
  const loudHelper = variant(
    variant(WRAPPED, '  const json = await res.json().catch(() => ({}));',
      "  if (!res.ok) throw new Error('HTTP ' + res.status);\n  const json = await res.json().catch(() => ({}));"),
    'readState(rowsQ).isError ? null :', 'rowsQ.isError ? null :');
  assert.deepEqual(verdicts(loudHelper), ['unguarded']);
  // Paired positive: the unedited base is SAFE, so the refusal is the edit's.
  assert.deepEqual(verdicts(WRAPPED), ['safe']);
});

test('E6 POSITIVE: a queryFn that throws on a not-ok body makes bare q.isError evidence', () => {
  // Breaks if the loud-queryFn proof or the early-return `if (q.isError)` path is lost.
  assert.deepEqual(verdicts(LOUD), ['safe']);
  assert.match(String(reasons(LOUD)[0]), /^E6 !q\.isError$/);
});

test('E6 NEGATIVE: a claim gated on a DIFFERENT query\'s isError is unguarded', () => {
  // otherQ succeeding says nothing about rowsQ. Both spellings of the claim's
  // data are pinned: through the derived `rows` (RED if a const derived from
  // ANY query is accepted) and reading rowsQ.data directly (RED if ANY query's
  // data is accepted).
  const viaDerived = variant(WRAPPED, 'readState(rowsQ).isError ? null :', 'readState(otherQ).isError ? null :');
  assert.deepEqual(verdicts(viaDerived), ['unguarded']);
  const direct = variant(WRAPPED_DIRECT, 'readState(rowsQ).isError ? null :', 'readState(otherQ).isError ? null :');
  assert.deepEqual(verdicts(direct), ['unguarded']);
});

test('E6 NEGATIVE: a claim with no isError gate at all is unguarded', () => {
  // RED if E6 accepts the data link alone, without a required-false isError.
  const src = variant(WRAPPED, '        readState(rowsQ).isError ? null :\n', '');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a claim on the ERRORED side of the gate is unguarded (ternary)', () => {
  // "On error, and no rows, say empty" — the claim renders ONLY when the read
  // failed. The data link HOLDS (`rows.length` is on its path), so only the
  // polarity requirement can stop it: RED if E6 accepts a required-TRUE isError.
  const src = variant(WRAPPED,
    'readState(rowsQ).isError ? null :\n        rows.length ? <Chart rows={rows} /> : (\n          <EmptyState title="No rows" />\n        )',
    'readState(rowsQ).isError ? (rows.length ? null : <EmptyState title="No rows" />) : <Chart rows={rows} />');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a claim that IS the early return of `if (q.isError)` is unguarded', () => {
  // The claim is the returned value, so COND (`q.isError`) is required TRUE
  // (#4800). The data link HOLDS via the earlier `if (…length) return`, so only
  // the polarity of that literal stops E6: RED if it is read as required-false.
  const src = variant(LOUD,
    'if (q.isError) return <MessageBar intent="error">failed</MessageBar>;',
    'if ((q.data?.prompts || []).length) return <List items={q.data.prompts} />;\n  if (q.isError) return <EmptyState title="No prompts" />;');
  const got = judgeSource(src, '<test>').claims.sort((a, b) => a.line - b.line);
  assert.equal(got.length, 2);
  assert.equal(got[0].verdict, 'unguarded', `the errored-side claim must not be safe: ${JSON.stringify(got[0])}`);
});

test('E6 NEGATIVE: readState over something that is NOT a useQuery result is unguarded', () => {
  // Built on WRAPPED_DIRECT so the data link holds — RED if E6 stops requiring
  // `const Q = useQuery(…)` in the same component.
  const src = variant(WRAPPED_DIRECT,
    "const rowsQ = useQuery({ queryKey: ['r', dimension], queryFn: () => getJson('/api/r') });",
    "const rowsQ = useCachedRead(['r', dimension], () => getJson('/api/r'));");
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: bare q.isError over a RESOLVING fetcher is unguarded', () => {
  // getJson resolves on a 504, so rowsQ.isError stays false — the exact C2 arm
  // in #4771. RED if E6 stops proving the queryFn rejects on failure.
  const src = variant(WRAPPED, 'readState(rowsQ).isError ? null :', 'rowsQ.isError ? null :');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a wrapper that DROPS the query\'s own isError is unguarded', () => {
  // A rejected fetch would then read as not-errored. RED if E6 stops requiring
  // `isError: <param>.isError || …`.
  const src = variant(WRAPPED, '    isError: q.isError || httpFailed,', '    isError: httpFailed,');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a wrapper with no HTTP fold, over a RESOLVING fetcher, is unguarded', () => {
  // `q.isError || false` adds nothing, and getJson resolves on a 504. RED if a
  // wrapper that only passes isError through is accepted without a loud queryFn.
  const src = variant(WRAPPED, '    isError: q.isError || httpFailed,', '    isError: q.isError || false,');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a wrapper whose status is NOT read from the query data is unguarded', () => {
  // The fold compares SOME status against 400, but not the response's. RED if
  // E6 stops tracing `status` back to `<param>.data`.
  const src = variant(WRAPPED,
    "const status = typeof q.data?.status === 'number' ? q.data.status : null;",
    'const status = Number(lastKnownStatus);');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: a loud queryFn whose catch SWALLOWS the failure is unguarded', () => {
  // The throw is caught and turned back into data. RED if the swallow check goes.
  const src = variant(LOUD,
    "      const r = await clientFetch('/api/p');\n      const j = await r.json();\n      if (!j?.ok) throw new Error(j?.error || 'load failed');\n      return j;",
    "      try {\n        const r = await clientFetch('/api/p');\n        const j = await r.json();\n        if (!j?.ok) throw new Error(j?.error || 'load failed');\n        return j;\n      } catch (e) { return { prompts: [] }; }");
  assert.deepEqual(verdicts(src), ['unguarded']);
});

test('E6 NEGATIVE: an emptiness test over a const that mixes in useState is unguarded', () => {
  // `dimension` is state, so `rows` is no longer PURELY rowsQ's data. RED if
  // derived consts stop refusing state in their initialiser.
  const src = variant(WRAPPED, 'const rows = rowsQ.data?.rows || [];', 'const rows = rowsQ.data?.rows || dimension;');
  assert.deepEqual(verdicts(src), ['unguarded']);
});

// ---------------------------------------------------------------------------
// The acceptance set from the #4771 re-review (5898687296). Round 5's E6 called
// 18 of these SAFE; the merge-base guard called none of them SAFE. Each row
// below goes RED if the rule it names is removed (arms in the PR body).
// ---------------------------------------------------------------------------

test('the acceptance set carries every fixture the review named, by id', () => {
  // A LITERAL list, not derived from FIXTURES: deleting a fixture from the
  // module turns this RED instead of silently shrinking the set.
  assert.deepEqual([...REVIEW_IDS].sort(), [
    '10', '11', '1a', '1b', '1c', '2b', '2c', '3a', '3b', '3c', '4a', '4b', '5a', '5b',
    '5c', '5d', '6a', '6b', '7a', '7b', '8a', '9a', '9b', 'N1', 'N2', 'P1', 'P2', 'U1',
  ]);
  // 80 fixtures: 28 review + 6 round-6 extras + 20 round-7 + 18 round-8 + 8
  // round-9. 75 unguarded = 80 minus 4 positive controls (P1, P2, R-S1b,
  // C-distinct-key) minus 1 unjudged (U1). Round 8 flipped P3, P4 and P5 to
  // unguarded (allow-list refusals). Adding a fixture without deciding its
  // class turns this RED.
  // ib-07 (ROUND10) adds 17: 13 unguarded, 2 safe, 2 gate. Totals: 97 fixtures,
  // 88 unguarded, 6 safe, 2 gate, 1 unjudged.
  assert.equal(FIXTURES.length, 97);
  assert.equal(FIXTURES.filter((f) => f.expect === 'unguarded').length, 88);
  assert.equal(FIXTURES.filter((f) => f.expect === 'gate').length, 2);
  assert.deepEqual(
    FIXTURES.filter((f) => f.expect === 'safe').map((f) => f.id).sort(),
    ['P1', 'P2', 'R-S1b', 'C-distinct-key', 'W-state-err-gate', 'K-invalidate-only'].sort(),
  );
});

test('the acceptance set carries every ib-07 shape (#4800, #4836, #4928), by id', () => {
  // LITERAL, as above.
  assert.deepEqual([...ROUND10_IDS].sort(), [
    'W-state-err-return', 'W-state-null-return', 'W-state-err-gate', 'Q-iserror-return',
    'K-defaults', 'K-alias', 'K-hydration', 'K-two-imports', 'K-client-handoff', 'K-invalidate-only',
    'G-enabled-gate', 'G-option-only', 'G-other-cond', 'G-and-cond', 'G-positive-flag', 'G-state-enabled', 'G-unrelated-const',
  ].sort());
});

test('the acceptance set carries every round-7 re-review shape, by id', () => {
  // LITERAL, as above. A = review 5903094729, B = review 5903102490.
  assert.deepEqual([...ROUND7_IDS].sort(), [
    '1d', '1e', '1e-404', '1f', '1g', '1g-open', '1h', '1h-timeout', '2d', '2e', '2f',
    '3f', '3g', '6c', 'P3', 'P4', 'P5', 'R-S1b', '1a-dead', '1b-dead',
  ].sort());
});

test('the acceptance set carries every round-8 re-review shape and witness, by id', () => {
  // LITERAL, as above. A = review 5904912205, B = review 5904901510.
  assert.deepEqual([...ROUND8_IDS].sort(), [
    'R-U4', 'R-U4b', 'R-U3', 'R-U6', 'R-U6-race', 'B-iife-arrow', 'B-iife-fn', 'B-decoy',
    'B-decoy-recv', 'L-narrow', 'M-slot', 'L-fetch-catch', 'S-cf', 'S-cf-import',
    'S-cf-commented', 'S-getJson', 'W-catch', 'W-qf-catch',
  ].sort());
});

test('the acceptance set carries every round-9 re-review shape and witness, by id', () => {
  // LITERAL, as above. A = review 5910871985, B = review 5910921069.
  assert.deepEqual([...ROUND9_IDS].sort(), [
    'C-dupkey', 'C-dupkey-generic', 'C-setdata', 'C-setqueries', 'C-key-unreadable', 'C-nokey', 'C-distinct-key', 'S-readState',
  ].sort());
});

// ---------------------------------------------------------------------------
// Round 9: cache provenance, the regex escape, and the failure advice.
// ---------------------------------------------------------------------------

/**
 * Every cache-writing name E6 refuses, as a LITERAL list (not read from the
 * guard's regex, so dropping a name from the guard turns its row RED).
 */
const CACHE_WRITERS = [
  'setQueryData', 'setQueriesData', 'fetchQuery', 'prefetchQuery', 'ensureQueryData', 'fetchInfiniteQuery',
  'prefetchInfiniteQuery', 'useQueries', 'useSuspenseQuery', 'useSuspenseQueries', 'useInfiniteQuery',
  'useSuspenseInfiniteQuery', 'usePrefetchQuery', 'usePrefetchInfiniteQuery',
];
const Q_OPEN = '  const q = useQuery({' + String.fromCharCode(10);
const beforeQ = (stmt) => variant(LOUD, Q_OPEN, stmt + String.fromCharCode(10) + Q_OPEN);

test('E6 cache provenance: any cache-writing call in the file refuses a Shape L claim', () => {
  // Paired positive: the unedited base is SAFE, so each refusal is the edit's.
  assert.deepEqual(verdicts(LOUD), ['safe']);
  for (const name of CACHE_WRITERS) {
    const src = beforeQ(`  const w = (qc: any) => qc.${name}(['p'], { ok: true, prompts: [] });`);
    // Breaks if `name` is dropped from E6_CACHE_WRITERS: the claim goes SAFE.
    assert.deepEqual(verdicts(src), ['unguarded'], `${name} must refuse E6`);
  }
  // A writer reached through a string key: breaks if the writers are matched
  // on the string-blanked text instead of the original source.
  assert.deepEqual(verdicts(beforeQ("  const w = (qc: any) => qc['setQueryData'](['p'], { ok: true, prompts: [] });")), ['unguarded']);
  // Positive controls: names that only CONTAIN a writer are not one. Each
  // breaks if the writer regex loses the boundary on that side. The last is a
  // real react-query call that re-runs the queryFn rather than writing data.
  assert.deepEqual(verdicts(beforeQ('  const w = (qc: any) => qc.unsetQueryData();')), ['safe'], 'left boundary');
  assert.deepEqual(verdicts(beforeQ('  const w = (qc: any) => qc.setQueryDataLog();')), ['safe'], 'right boundary');
  assert.deepEqual(verdicts(beforeQ("  const w = (qc: any) => qc.refetchQueries({ queryKey: ['p'] });")), ['safe']);
});

test('escapeRegExp: a name carrying each regex metacharacter matches only itself', () => {
  // A LITERAL list of the metacharacters (the last is one backslash). Breaks
  // if any one is dropped from the escape class: that name then throws in
  // new RegExp, or matches a decoy. The `u` flag matters: without it a lone
  // `{`, `}` or `]` is a literal (Annex B), so dropping those three from the
  // class would be invisible here.
  for (const ch of ['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', String.fromCharCode(92)]) {
    const name = `a${ch}b`;
    let re;
    assert.doesNotThrow(() => { re = new RegExp(`^${escapeRegExp(name)}$`, 'u'); }, `escape of ${JSON.stringify(ch)} left an invalid pattern`);
    assert.ok(re.test(name), `${JSON.stringify(ch)}: the name must match itself`);
    assert.ok(!re.test('aXb'), `${JSON.stringify(ch)}: the name must not match a decoy`);
    assert.ok(!re.test(`a${ch}${ch}b`), `${JSON.stringify(ch)}: the name must not match a repetition`);
    assert.ok(!re.test('ab'), `${JSON.stringify(ch)}: the name must not match with the character dropped`);
  }
  // Positive half for an identifier that needs no escape.
  assert.equal(escapeRegExp('readState'), 'readState');
});

test('e6FixAdvice names Shape L, Shape W and the six sites for a react-query claim, and nothing else', () => {
  const advice = e6FixAdvice(['!breakdownQ.isPending', '!readState(breakdownQ).isError']);
  // LITERAL list: every shape and site an author needs. Breaks if any is dropped.
  for (const want of ['Shape L', 'Shape W', 'prompt-registry-panel.tsx', 'search-quality-panel.tsx',
    'token-budget-panel.tsx', 'finops-cockpit-pane.tsx', 'anomaliesQ', 'breakdownQ', 'budgetsQ', 'setQueryData']) {
    assert.ok(advice.includes(want), `advice must name ${want}`);
  }
  assert.ok(e6FixAdvice(['!q.isPending', '!q.isError']).includes('Shape L'), 'a bare q.isError gets the advice too');
  // Breaks if every failure gets the react-query advice.
  assert.equal(e6FixAdvice(['!err', 'rows']), '');
  assert.equal(e6FixAdvice(undefined), '');
});

// ---------------------------------------------------------------------------
// The allow-list against the REAL sites it was lifted from (#4771 round 8).
// ---------------------------------------------------------------------------

const ADMIN = join(HERE, '..', '..', '..', 'apps', 'fiab-console', 'lib', 'components', 'admin');
/** The six real E6 claims, by file. A LITERAL list: the allow-list's whole reason to exist. */
const REAL_E6 = {
  'finops-cockpit-pane.tsx': ['E6 !readState(anomaliesQ).isError', 'E6 !readState(breakdownQ).isError', 'E6 !readState(budgetsQ).isError'],
  'prompt-registry-panel.tsx': ['E6 !q.isError'],
  'search-quality-panel.tsx': ['E6 !q.isError'],
  'token-budget-panel.tsx': ['E6 !q.isError'],
};

test('E6 REAL SITES: each of the six real E6 claims is SAFE on its allow-listed shape', () => {
  // Scope: the four files the shapes were lifted from; the full-tree numbers
  // (124/220/6) are the scan's job, this pins WHICH six. Breaks if a shape is
  // removed or narrowed so a real site stops matching (then that site reads
  // unguarded and drops out of `got`), or if the real code drifts off its
  // shape, which means the allow-list is stale, not that the code is wrong.
  for (const [file, want] of Object.entries(REAL_E6)) {
    const src = readFileSync(join(ADMIN, file), 'utf8');
    const got = judgeSource(src, file).claims
      .filter((c) => c.verdict === 'safe' && /^E6 /.test(String(c.why)))
      .map((c) => c.why).sort();
    assert.deepEqual(got, [...want].sort(), `${file}: E6-safe claims`);
  }
});

test('#4800 REAL SITES: the three early-return claims are gated on the not-errored side, so the baseline did not rise', () => {
  const EDITORS = join(ADMIN, '..', '..', 'editors');
  const aq = judgeSource(readFileSync(join(ADMIN, 'agent-quality-panel.tsx'), 'utf8'), 'aq').claims;
  const picks = aq.filter((c) => (c.literals || []).includes('!agent'));
  // Two "Select an agent" claims. Breaks if either loses its `if (err)` branch:
  // the claim is then unguarded and this list contains an unguarded verdict.
  assert.equal(picks.length, 2, 'the evaluations and traces "Select an agent" claims');
  assert.deepEqual(picks.map((c) => c.verdict), ['safe', 'safe'], JSON.stringify(picks));
  // The panel's unguarded count equals its baseline entry (1): breaks at 2 or more.
  assert.equal(aq.filter((c) => c.verdict === 'unguarded').length, 1);
  const dp = judgeSource(readFileSync(join(EDITORS, 'data-product-detail.tsx'), 'utf8'), 'dp').claims;
  // The load-error surface is no longer an EmptyState claim: breaks if it is put back
  // (the claim then renders on loadErr TRUE, which is unguarded).
  assert.deepEqual(dp.filter((c) => c.verdict !== 'safe'), [], JSON.stringify(dp));
});

test('#4928 REAL SITES: the runtime-flag gates are skipped, the real data claims beside them are still judged', () => {
  const EDITORS = join(ADMIN, '..', '..', 'editors');
  const sql = judgeSource(readFileSync(join(EDITORS, 'sql-lab-editor.tsx'), 'utf8'), 'sql');
  const duck = judgeSource(readFileSync(join(EDITORS, 'ducklake-catalog-editor.tsx'), 'utf8'), 'duck');
  // Breaks if the gate recognition is removed (sql-lab reads 1 unguarded, ducklake 3).
  assert.equal(sql.featureGates, 1);
  assert.equal(sql.claims.filter((c) => c.verdict === 'unguarded').length, 0);
  assert.equal(duck.featureGates, 1);
  // Breaks if the skip swallows the ducklake data claims too (they stay judged: 2).
  assert.equal(duck.claims.filter((c) => c.verdict === 'unguarded').length, 2);
});

test('the WRAPPED base carries the cockpit helper and fold verbatim', () => {
  // Breaks on ANY character of drift between finops-cockpit-pane.tsx and the
  // fixture bases, so the Shape W fixtures cannot quietly describe old code.
  const cockpit = readFileSync(join(ADMIN, 'finops-cockpit-pane.tsx'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(cockpit.includes(COCKPIT_GETJSON), 'getJson in the cockpit no longer matches COCKPIT_GETJSON');
  assert.ok(cockpit.includes(COCKPIT_READSTATE), 'readState in the cockpit no longer matches COCKPIT_READSTATE');
  assert.ok(WRAPPED.includes(COCKPIT_GETJSON) && WRAPPED.includes(COCKPIT_READSTATE), 'WRAPPED must embed both');
});

test('e6Norm keeps a space only between two word characters', () => {
  // Breaks if it drops the `const a` space (identifiers would fuse) or keeps
  // the ` = ` spaces (every shape regex would miss real formatting).
  assert.equal(e6Norm('const  a =\n  b ;\n return  j as T ;'), 'const a=b;return j as T;');
});

test('E6 shape regexes: each accepts its real text and refuses a one-token change', () => {
  const n = (s) => e6Norm(s);
  // Shape L: the prompt-registry queryFn with its template message and `as T`.
  const L = "async () => {\n  const r = await clientFetch('/api/admin/copilot-quality/prompts');\n  const j = await r.json();\n"
    + "  if (!j?.ok) throw new Error(j?.error || `load failed (${r.status})`);\n  return j as PromptsResponse;\n}";
  assert.ok(E6_SHAPE_L.test(n(L)), 'Shape L must accept the real queryFn');
  assert.ok(!E6_SHAPE_L.test(n(L.replace('if (!j?.ok)', 'if (!j?.ok && r.status >= 500)'))), 'narrowed not-ok test');
  assert.ok(!E6_SHAPE_L.test(n(L.replace('return j as PromptsResponse;', 'return { ...j, more: [] };'))), 'return is not J');
  assert.ok(!E6_SHAPE_L.test(n(L.replace('`load failed (${r.status})`', 'fmt(r)'))), 'MSG slot refuses a call');
  assert.ok(!E6_SHAPE_L.test(n(L.replace("clientFetch('/api/admin/copilot-quality/prompts')", "clientFetch(u).catch(() => null)"))), 'fetch takes one URL');
  // Shape W queryFn: a literal URL, or a template whose holes are identifiers.
  assert.ok(E6_SHAPE_W_QUERYFN.test(n("() => getJson('/api/admin/finops/budgets')")));
  assert.ok(E6_SHAPE_W_QUERYFN.test(n('() => getJson(`/api/b?d=${dimension}`)')));
  assert.ok(!E6_SHAPE_W_QUERYFN.test(n('() => getJson(`/api/b?d=${encodeURIComponent(d)}`)')), 'hole is a call');
  assert.ok(!E6_SHAPE_W_QUERYFN.test(n("() => getJson('/api/r').catch(() => ({}))")), 'a .catch after the helper');
  // Shape W helper and wrapper: the cockpit's own text, and one token off it.
  assert.ok(E6_SHAPE_W_HELPER.test(n(COCKPIT_GETJSON)), 'helper must accept the real getJson');
  assert.ok(!E6_SHAPE_W_HELPER.test(n(COCKPIT_GETJSON.replace('return { ...json, status: res.status };', 'return { status: res.status, ...json };'))), 'status merged first');
  assert.ok(E6_SHAPE_W_WRAPPER.test(n(COCKPIT_READSTATE)), 'wrapper must accept the real readState');
  assert.ok(!E6_SHAPE_W_WRAPPER.test(n(COCKPIT_READSTATE.replace('status >= 400;', 'status >= 500;'))), 'threshold moved');
});

for (const f of FIXTURES) {
  test(`acceptance ${f.id} (${f.klass}): ${f.expect} — ${f.rule}`, () => {
    const r = judgeSource(f.src, '<test>');
    if (f.expect === 'unjudged') {
      assert.deepEqual(r.claims, []);
      assert.equal(r.noReadClaims, 1);
      return;
    }
    if (f.expect === 'gate') {
      // Breaks if the gate is judged (claims non-empty) or not counted as a gate.
      assert.deepEqual(r.claims, [], `${f.id}: a feature gate must not be judged (stopped by: ${f.rule})`);
      assert.equal(r.featureGates, 1, `${f.id}: the gate must be counted`);
      return;
    }
    const got = [...r.claims].sort((a, b) => a.line - b.line);
    assert.ok(got.length >= 1, `${f.id}: no claim judged`);
    assert.equal(r.featureGates, 0, `${f.id}: no claim here is a feature gate`);
    const judged = f.firstClaimOnly ? [got[0]] : got;
    for (const c of judged) {
      assert.equal(c.verdict, f.expect, `${f.id} must be ${f.expect} (stopped by: ${f.rule}); got ${c.verdict} ${c.why || ''}`);
    }
    if (f.expect === 'safe') assert.match(String(got[0].why), f.whyMatch ?? /^E6 /);
  });
}
