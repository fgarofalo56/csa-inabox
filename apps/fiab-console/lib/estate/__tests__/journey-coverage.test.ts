/** Synthetic-monitor coverage accounting. Each case names the input that breaks it. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error -- plain .mjs shared with the unattended runner
import { SYNTHETIC_JOURNEYS, summarizeJourneys, judgeCoverage } from '../../../e2e/_lib/journey-coverage.mjs';

const root = path.resolve(__dirname, '../../..');
const ALL = ['login-msal', 'create-item', 'editor-primary-action', 'query-data', 'marketplace-subscribe', 'git-promotion'];
const v = (feature: string, notes = 'PASS: ok', status = 'pass') => JSON.stringify({ feature, notes, status });
const run = (rows: string[], playwrightFail = 0, realFails = 0) =>
  judgeCoverage(summarizeJourneys(rows.join('\n')), { playwrightFail, realFails });

describe('journey coverage', () => {
  it('lists the same journeys the spec declares (breaks on a journey added to one side)', () => {
    const spec = readFileSync(path.join(root, 'e2e/synthetic-journeys.uat.ts'), 'utf-8');
    expect([...spec.matchAll(/await journey\('([a-z-]+)'/g)].map((m) => m[1])).toEqual(ALL);
    expect([...SYNTHETIC_JOURNEYS]).toEqual(ALL);
  });

  it('names each gated journey and why, without failing the run', () => {
    const rows = ALL.map((n) => {
      if (n === 'query-data') return v(n, 'GATE: estate paused, not evaluated');
      if (n === 'login-msal') return v(n, 'SKIP: no credential', 'skip');
      return v(n);
    });
    const r = run(rows);
    expect(r.red).toEqual([]);
    expect(r.lines).toEqual([
      'UAT_COVERAGE journeys=6 evaluated=4 gated=2 failed=0 notRun=0',
      'UAT_GATED synthetic J1 login-msal :: SKIP: no credential',
      'UAT_GATED synthetic J4 query-data :: GATE: estate paused, not evaluated',
    ]);
  });

  it('every journey gated is not a pass (breaks if gated counts as evaluated)', () => {
    expect(run(ALL.map((n) => v(n, 'GATE: 503'))).red).toEqual(['no journey was evaluated (all gated or not run)']);
  });

  it('a run with no verdicts is not a pass: the beforeAll timeout that exited 0', () => {
    expect(run([], 1, 0).red).toEqual([
      'no journey was evaluated (all gated or not run)',
      '6 journey(s) recorded no verdict',
      'Playwright reported a failure that no journey verdict accounts for',
    ]);
  });

  it('one missing journey is not a pass', () => {
    expect(run(ALL.slice(0, 5).map((n) => v(n))).red).toEqual(['1 journey(s) recorded no verdict']);
  });

  it('a failed journey stays failed when a later line passes it', () => {
    const s = summarizeJourneys([v('query-data', 'CRASH=[query-data] x', 'fail'), v('query-data')].join('\n'));
    expect(s.failed).toEqual(['query-data']);
    expect(s.evaluated).toEqual([]);
  });

  it('the runner exits non-zero on a red coverage and the workflow asks for the lines', () => {
    const runner = readFileSync(path.join(root, 'e2e/run-uat-unattended.mjs'), 'utf-8');
    expect(runner).toMatch(/if \(floorViolation \|\| sparkCleanupFailed \|\| coverage\?\.red\.length\) \{\s+process\.exit\(1\)/);
    const wf = readFileSync(path.join(root, '../../.github/workflows/loom-synthetic-monitor.yml'), 'utf-8');
    expect(wf).toContain("'UAT_COVERAGE', 'UAT_GATED', 'UAT_NOT_RUN', 'UAT_NO_COVERAGE'");
  });
});
