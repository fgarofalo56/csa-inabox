/**
 * Attempt source (W7-2).
 *
 * Breaking values (assertion-design.md):
 *  - a 403 is `forbidden` with the role to grant, NEVER an ok result with zero records (which the health view would
 *    show as noData / "no traffic"). A reader that maps every non-200 to an empty list fails the first case.
 *  - the URL is `<host>/v1<apim resource id>/query`: compared by exact string, not substring.
 */
import { describe, expect, it } from 'vitest';
import { readAttempts, type AttemptSourcePorts } from '../log-source';

const GW = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.ApiManagement/service/apim-test';
const ports = (res: { status: number; body: unknown } | Error, seen: { url?: string; body?: unknown } = {}): AttemptSourcePorts => ({
  host: () => 'https://la.example.test',
  token: async () => 'tok',
  post: async (url, _t, body) => { seen.url = url; seen.body = body; if (res instanceof Error) throw res; return res; },
});

describe('readAttempts', () => {
  it('posts the resource-centric query to the exact URL and parses the table', async () => {
    const seen: { url?: string; body?: { query: string; timespan: string } } = {};
    const r = await readAttempts(ports({ status: 200, body: { tables: [{ columns: [{ name: 'TimeGenerated' }, { name: 'ApiId' }, { name: 'CorrelationId' }, { name: 'Message' }], rows: [['2026-12-21T00:00:00Z', 'loom-pool-x', 'c1', 'loom-attempt v=1 g=gw-1 p=x n=1 s=200 m=-']] }] } }, seen as never), GW, ['loom-pool-x'], 24);
    expect(r.ok && r.parsed.records).toHaveLength(1);
    expect(seen.url).toBe(`https://la.example.test/v1${GW}/query`);
    expect(seen.body?.timespan).toBe('PT24H');
    expect(seen.body?.query).toContain("'loom-pool-x'");
  });

  it('a 403 is forbidden and names Monitoring Reader; it is not an empty success', async () => {
    const r = await readAttempts(ports({ status: 403, body: {} }), GW, ['loom-pool-x'], 24);
    expect(r).toMatchObject({ ok: false, code: 'forbidden', status: 403 });
    expect((r as { reason: string }).reason).toContain('Monitoring Reader');
  });

  it('a missing trace table is no_table with the diagnostic setting to enable', async () => {
    const r = await readAttempts(ports({ status: 400, body: { error: { message: "Failed to resolve table or column expression named 'ApiManagementGatewayLogs'" } } }), GW, ['a'], 1);
    expect(r).toMatchObject({ ok: false, code: 'no_table' });
    expect((r as { reason: string }).reason).toContain('GatewayLogs');
  });

  it('a 200 with no tables is an empty successful read (the health view turns it into noData)', async () => {
    const r = await readAttempts(ports({ status: 200, body: { tables: [] } }), GW, ['a'], 1);
    expect(r).toMatchObject({ ok: true, parsed: { records: [], skipped: 0, truncated: false } });
  });

  it('a thrown request and a 500 are query_failed with the status, never ok', async () => {
    expect(await readAttempts(ports(new Error('socket hang up')), GW, ['a'], 1)).toMatchObject({ ok: false, code: 'query_failed' });
    expect(await readAttempts(ports({ status: 500, body: { error: { message: 'boom' } } }), GW, ['a'], 1)).toMatchObject({ ok: false, code: 'query_failed', reason: 'Log Analytics answered HTTP 500: boom.' });
  });

  it('a token failure is token_failed', async () => {
    const p = { ...ports({ status: 200, body: {} }), token: async () => { throw new Error('no cred'); } };
    expect(await readAttempts(p, GW, ['a'], 1)).toMatchObject({ ok: false, code: 'token_failed' });
  });
});
