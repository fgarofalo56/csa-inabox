/** Synthetic-monitor pause recognition: each case names the input that breaks it. */
import { describe, it, expect } from 'vitest';
import { classifyWarehouseQuery, readPauseRecord, type EstatePauseReading } from '../estate-paused-recognition';
import { resolveMonitorTenantId, tenantIdFromToken } from '../../../e2e/_lib/monitor-tenant';

const PAUSED: EstatePauseReading = { kind: 'paused', note: 'pause record state=PAUSED' };
const RUNNING: EstatePauseReading = { kind: 'not-paused', note: 'the pause record does not say the estate is paused' };
const UNKNOWN: EstatePauseReading = { kind: 'unknown', note: 'estate pause state unknown (x)' };
/** The body measured on run 51238897576. */
const POOL_PAUSED = { ok: false, error: 'Warehouse compute is Paused. Resume it ...', state: 'Paused', sku: 'DW200c' };

describe('readPauseRecord', () => {
  it('is paused only for a 200 record saying PAUSING/PAUSED', () => {
    expect(readPauseRecord(200, { ok: true, paused: true, state: 'PAUSED' }).kind).toBe('paused');
    expect(readPauseRecord(200, { ok: true, paused: true, state: 'PAUSING' }).kind).toBe('paused');
    expect(readPauseRecord(200, { ok: true, paused: true, state: 'RESUMING' }).kind).toBe('not-paused');
    expect(readPauseRecord(200, { ok: true, paused: false }).kind).toBe('not-paused');
  });

  it('an unreadable record is unknown, never running or paused', () => {
    const cases: Array<[number, unknown]> = [
      [503, { ok: false }],
      [401, null],
      [200, {}],
      [200, { ok: true }],
      [500, { ok: true, paused: true, state: 'PAUSED' }],
    ];
    for (const [status, body] of cases) expect(readPauseRecord(status, body).kind).toBe('unknown');
  });
});

describe('classifyWarehouseQuery', () => {
  it('gates the paused-pool 409 only when the record says the estate is paused', () => {
    expect(classifyWarehouseQuery(409, POOL_PAUSED, PAUSED).outcome).toBe('gate');
    expect(classifyWarehouseQuery(409, POOL_PAUSED, RUNNING).outcome).toBe('fail');
    const unknown = classifyWarehouseQuery(409, POOL_PAUSED, UNKNOWN);
    expect(unknown.outcome).toBe('fail');
    expect(unknown.note).toContain('estate pause state unknown');
  });

  it('gates a paused pool in a running estate only when the deployment says it pauses when idle', () => {
    expect(classifyWarehouseQuery(409, POOL_PAUSED, RUNNING, true).outcome).toBe('gate');
    expect(classifyWarehouseQuery(409, POOL_PAUSED, RUNNING, false).outcome).toBe('fail');
    // The setting excuses a pause, not a pool that is stuck or a query that breaks.
    expect(classifyWarehouseQuery(409, { error: 'x', state: 'Resuming' }, RUNNING, true).outcome).toBe('fail');
    expect(classifyWarehouseQuery(409, { error: 'x' }, RUNNING, true).outcome).toBe('fail');
  });

  it('a 409 with another cause fails even while paused, whatever its text says', () => {
    expect(classifyWarehouseQuery(409, { error: 'compute is paused' }, PAUSED).outcome).toBe('fail');
    expect(classifyWarehouseQuery(409, { error: 'disabled', state: 'Scaling' }, PAUSED).outcome).toBe('fail');
    expect(classifyWarehouseQuery(409, { error: 'x', state: 'Resuming' }, PAUSED).outcome).toBe('fail');
  });

  it('keeps the wake-guard refusal, passes a 2xx and leaves other statuses to the caller', () => {
    expect(classifyWarehouseQuery(409, { code: 'ESTATE_PAUSED' }, UNKNOWN).outcome).toBe('gate');
    expect(classifyWarehouseQuery(200, { ok: true }, PAUSED).outcome).toBe('pass');
    expect(classifyWarehouseQuery(502, POOL_PAUSED, PAUSED).outcome).toBe('other');
  });
});

describe('monitor tenant id', () => {
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const env = { IDENTITY_ENDPOINT: 'http://localhost:42356/msi/token', IDENTITY_HEADER: 'h' };
  const answer = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it('reads tid from the managed-identity token', async () => {
    expect(tenantIdFromToken(jwt({ tid: 't-1' }))).toBe('t-1');
    expect(tenantIdFromToken(jwt({ oid: 'o' }))).toBeNull();
    expect(tenantIdFromToken('not-a-jwt')).toBeNull();
    const got = await resolveMonitorTenantId(env, answer(200, { access_token: jwt({ tid: 't-1' }) }));
    expect(got).toEqual({ ok: true, tid: 't-1' });
  });

  it('reports failure instead of reading without a tid', async () => {
    expect((await resolveMonitorTenantId(env, answer(400, {}))).ok).toBe(false);
    expect((await resolveMonitorTenantId(env, answer(200, { access_token: jwt({}) }))).ok).toBe(false);
    expect((await resolveMonitorTenantId({}, answer(200, {}))).ok).toBe(false);
  });
});
