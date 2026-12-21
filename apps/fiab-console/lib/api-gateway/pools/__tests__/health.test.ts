/**
 * Pool health, suggestions and attempt telemetry (W7-2).
 *
 * Breaking values (assertion-design.md):
 *  - no traces: `noData`, with no request counts at all. A rollup that returns `{ requests: 0, state: 'healthy' }` fails.
 *  - suggestions: ONE endpoint hosting a deployment yields no suggestion; TWO yield one. A grouping that suggests a
 *    pool for a single endpoint fails the first, one that never groups fails the second.
 *  - failover: a request with attempts n=1 (429) and n=2 (200) is a failover and NOT a final failure.
 */
import { describe, expect, it } from 'vitest';
import { computePoolHealth, suggestPools } from '../health';
import { ATTEMPT_QUERY_ROW_CAP, attemptsQuery, parseAttemptMessage, parseAttemptRows, type AttemptRecord } from '../../telemetry/attempts';
import { deployment, endpoint, epId } from './fixtures';

const rec = (corr: string, n: number, status: number, member: string | null = 'a.example.test'): AttemptRecord => ({
  correlationId: corr, gateway: 'gw-1', pool: 'gpt4o', n, status, member,
});

describe('computePoolHealth', () => {
  it('no traces is noData with the reason, and carries no counts', () => {
    const h = computePoolHealth([], 24);
    expect(h.state).toBe('noData');
    expect(h).not.toHaveProperty('requests');
    expect((h as { reason: string }).reason).toContain('24 h');
  });

  it('all first-attempt 2xx is healthy with the counts (paired positive for noData)', () => {
    const h = computePoolHealth([rec('r1', 1, 200), rec('r2', 1, 200)], 24);
    expect(h).toMatchObject({ state: 'healthy', requests: 2, attempts: 2, failedOver: 0, finalFailures: 0 });
  });

  it('a 429 then a 200 on the next member is a failover, not a failure', () => {
    const h = computePoolHealth([rec('r1', 1, 429, 'a.example.test'), rec('r1', 2, 200, 'b.example.test')], 24);
    expect(h).toMatchObject({ state: 'degraded', requests: 1, attempts: 2, failedOver: 1, finalFailures: 0 });
    if (h.state !== 'noData') {
      expect(h.byMember).toEqual([
        { member: 'a.example.test', attempts: 1, throttled: 1, serverErrors: 0 },
        { member: 'b.example.test', attempts: 1, throttled: 0, serverErrors: 0 },
      ]);
    }
  });

  it('a request whose last attempt is 429 is a final failure; half or more failing is `failing`', () => {
    const h = computePoolHealth([rec('r1', 1, 429), rec('r1', 2, 429), rec('r2', 1, 200)], 24);
    expect(h).toMatchObject({ state: 'failing', requests: 2, finalFailures: 1 });
  });

  it('attempts that name no member count as unattributed and never become a member row', () => {
    const h = computePoolHealth([rec('r1', 1, 200, null)], 24);
    expect(h).toMatchObject({ state: 'healthy', unattributed: 1, byMember: [] });
  });

  it('rows without a correlation id are each their own request', () => {
    const rows: AttemptRecord[] = [{ gateway: 'g', pool: 'p', n: 1, status: 200, member: null }, { gateway: 'g', pool: 'p', n: 1, status: 200, member: null }];
    expect(computePoolHealth(rows, 1)).toMatchObject({ requests: 2 });
  });
});

describe('suggestPools', () => {
  const eps = [endpoint(1), endpoint(2), endpoint(3)];

  it('one endpoint hosting the deployment yields no suggestion', () => {
    expect(suggestPools(eps, [deployment(1)], [])).toEqual([]);
  });

  it('two endpoints hosting it yield one suggestion naming both, balanced when none is PTU', () => {
    const s = suggestPools(eps, [deployment(1), deployment(2)], []);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ publicName: 'gpt-4o', endpointIds: [epId(1), epId(2)], routing: 'breaker' });
  });

  it('a PTU deployment among them makes the suggestion preferential', () => {
    const s = suggestPools(eps, [deployment(1, 'gpt-4o', { skuName: 'ProvisionedManaged' }), deployment(2)], []);
    expect(s[0].routing).toBe('preferential');
  });

  it('a batch deployment does not count toward the two endpoints', () => {
    expect(suggestPools(eps, [deployment(1), deployment(2, 'gpt-4o', { skuName: 'GlobalBatch' })], [])).toEqual([]);
  });

  it('a pool that already covers both endpoints suppresses the suggestion', () => {
    const covered = [{ publicName: 'gpt-4o', members: [{ endpointId: epId(1) }, { endpointId: epId(2) }] }] as never;
    expect(suggestPools(eps, [deployment(1), deployment(2)], covered)).toEqual([]);
  });

  it('the same name on a different model is not grouped', () => {
    expect(suggestPools(eps, [deployment(1), deployment(2, 'gpt-4o', { model: 'gpt-4o-mini' })], [])).toEqual([]);
  });

  it('key-authenticated endpoints are not offered (not poolable yet)', () => {
    const mixed = [endpoint(1), endpoint(2, { auth: 'key' })];
    expect(suggestPools(mixed, [deployment(1), deployment(2)], [])).toEqual([]);
  });
});

describe('attempt telemetry', () => {
  it('parses a v=1 message and maps `-` to no member', () => {
    expect(parseAttemptMessage('loom-attempt v=1 g=gw-1 p=gpt4o n=2 s=429 m=a.example.test')).toEqual({ gateway: 'gw-1', pool: 'gpt4o', n: 2, status: 429, member: 'a.example.test' });
    expect(parseAttemptMessage('loom-attempt v=1 g=gw-1 p=gpt4o n=1 s=200 m=-')?.member).toBeNull();
  });

  it('refuses another version, a zero attempt and free text', () => {
    expect(parseAttemptMessage('loom-attempt v=2 g=gw-1 p=x n=1 s=200 m=-')).toBeNull();
    expect(parseAttemptMessage('loom-attempt v=1 g=gw-1 p=x n=0 s=200 m=-')).toBeNull();
    expect(parseAttemptMessage('hello')).toBeNull();
  });

  it('rows map to records and a malformed row is counted as skipped, never dropped silently', () => {
    const cols = ['TimeGenerated', 'ApiId', 'CorrelationId', 'Message'];
    const out = parseAttemptRows(cols, [
      ['2026-12-21T00:00:00Z', 'loom-pool-gpt4o', 'c1', 'loom-attempt v=1 g=gw-1 p=gpt4o n=1 s=200 m=-'],
      ['2026-12-21T00:00:01Z', 'loom-pool-gpt4o', 'c2', 'garbage'],
    ]);
    expect(out.records).toHaveLength(1);
    expect(out.skipped).toBe(1);
    expect(out.records[0]).toMatchObject({ correlationId: 'c1', apiId: 'loom-pool-gpt4o', at: '2026-12-21T00:00:00Z' });
    expect(out.truncated).toBe(false);
  });

  it('a result at the row cap is flagged truncated', () => {
    const row = ['2026-12-21T00:00:00Z', 'a', 'c', 'loom-attempt v=1 g=g p=p n=1 s=200 m=-'];
    expect(parseAttemptRows(['TimeGenerated', 'ApiId', 'CorrelationId', 'Message'], Array.from({ length: ATTEMPT_QUERY_ROW_CAP }, () => row)).truncated).toBe(true);
  });

  it('the query names the trace source and refuses an API id that could break out of the string', () => {
    const q = attemptsQuery({ apiIds: ['loom-pool-gpt4o'], hours: 24 });
    expect(q).toContain("tostring(tr.source) == 'loom-attempt'");
    expect(q).toContain("'loom-pool-gpt4o'");
    expect(() => attemptsQuery({ apiIds: ["x') | take 1 //"], hours: 24 })).toThrow('cannot be used');
    expect(() => attemptsQuery({ apiIds: ['a'], hours: 0 })).toThrow('hours');
  });
});
