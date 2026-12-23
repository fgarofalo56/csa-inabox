/**
 * What the synthetic monitor actually evaluated (imported by run-uat-unattended.mjs).
 *
 * A gated journey passes in Playwright, so the pass count alone reads as full coverage. And a
 * run that died before any journey recorded a verdict (a `beforeAll` timeout) had no
 * "real failure" either, so it exited 0 having measured nothing.
 */

/** The names `journey()` is called with in e2e/synthetic-journeys.uat.ts, J1..J6. */
export const SYNTHETIC_JOURNEYS = Object.freeze([
  'login-msal',
  'create-item',
  'editor-primary-action',
  'query-data',
  'marketplace-subscribe',
  'git-promotion',
]);

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 240);

/** @param {string} ndjson contents of verdicts.ndjson ('' when absent) */
export function summarizeJourneys(ndjson, expected = SYNTHETIC_JOURNEYS) {
  const seen = new Map();
  for (const line of String(ndjson).split('\n')) {
    let v;
    try { v = JSON.parse(line); } catch { continue; }
    if (!expected.includes(v?.feature)) continue;
    const notes = String(v.notes || '');
    const kind = v.status === 'fail' ? 'failed' : /^(GATE|SKIP):/.test(notes) ? 'gated' : 'evaluated';
    // A failure is never overwritten by a later verdict for the same journey.
    if (seen.get(v.feature)?.kind !== 'failed') seen.set(v.feature, { kind, reason: oneLine(notes) });
  }
  const of = (kind) => expected.filter((n) => seen.get(n)?.kind === kind);
  return {
    total: expected.length,
    evaluated: of('evaluated'),
    failed: of('failed'),
    gated: of('gated').map((name) => ({ name, reason: seen.get(name).reason })),
    notRun: expected.filter((n) => !seen.has(n)),
  };
}

/**
 * The log lines for a run, and why it must exit non-zero (empty = coverage does not fail it).
 * A journey that failed already fails the run through realFails.
 */
export function judgeCoverage(summary, { playwrightFail, realFails }) {
  const label = (n) => `synthetic J${SYNTHETIC_JOURNEYS.indexOf(n) + 1} ${n}`;
  const lines = [
    `UAT_COVERAGE journeys=${summary.total} evaluated=${summary.evaluated.length} ` +
      `gated=${summary.gated.length} failed=${summary.failed.length} notRun=${summary.notRun.length}`,
    ...summary.gated.map((g) => `UAT_GATED ${label(g.name)} :: ${g.reason}`),
    ...summary.notRun.map((n) => `UAT_NOT_RUN ${label(n)} :: no verdict was recorded`),
  ];
  const red = [];
  if (summary.evaluated.length + summary.failed.length === 0) red.push('no journey was evaluated (all gated or not run)');
  if (summary.notRun.length > 0) red.push(`${summary.notRun.length} journey(s) recorded no verdict`);
  if (playwrightFail > 0 && realFails === 0) red.push('Playwright reported a failure that no journey verdict accounts for');
  for (const why of red) lines.push(`UAT_NO_COVERAGE ${why}`);
  return { lines, red };
}
