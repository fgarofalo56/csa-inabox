/**
 * /api/internal/governance/reconcile (W5a). The sweep itself is covered in
 * lib/azure/__tests__/governance-reconcile.test.ts; this file pins the AUTH contract and the wiring:
 * the route is reachable only with the internal service token, never with a user session cookie.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const { sweep } = vi.hoisted(() => ({ sweep: vi.fn() }));

vi.mock('@/lib/azure/governance-reconcile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/azure/governance-reconcile')>()),
  runGovernanceSweep: sweep,
}));

const TOKEN = 'gov-reconcile-test-token';

function post(headers: Record<string, string> = {}, body: unknown = {}) {
  return new NextRequest('http://x/api/internal/governance/reconcile', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
async function call(req: NextRequest) {
  return (await import('../route')).POST(req);
}

beforeEach(() => {
  vi.resetModules();
  sweep.mockReset();
  sweep.mockResolvedValue({ trigger: 'sweep', phase: 'items', nextCursor: null });
  process.env.LOOM_INTERNAL_TOKEN = TOKEN;
  process.env.LOOM_PURVIEW_ACCOUNT = 'acct';
  delete process.env.LOOM_GOVERNANCE_ENROLL;
});
afterEach(() => {
  delete process.env.LOOM_INTERNAL_TOKEN;
  delete process.env.LOOM_PURVIEW_ACCOUNT;
});

describe('authentication: service identity only', () => {
  it('401 with no credential, and the sweep is never started', async () => {
    const res = await call(post());
    expect(res.status).toBe(401);
    expect(sweep, 'a sweep ran without authentication').not.toHaveBeenCalled();
  });

  it('401 with the wrong token (bearer and header forms)', async () => {
    expect((await call(post({ authorization: 'Bearer wrong' }))).status).toBe(401);
    expect((await call(post({ 'x-loom-internal-token': 'wrong' }))).status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('a signed-in USER SESSION cookie is not a credential', async () => {
    // Whatever the cookie holds, a user must not be able to start a sweep that enumerates
    // workspaces they do not own. The route never reads cookies; this pins it.
    const res = await call(post({ cookie: 'loom_session=anything-a-signed-in-user-has; next-auth.session-token=x' }));
    expect(res.status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('a user cookie ALONGSIDE a wrong token is still refused', async () => {
    const res = await call(post({ cookie: 'loom_session=valid', authorization: 'Bearer nope' }));
    expect(res.status).toBe(401);
  });

  it('fails CLOSED when LOOM_INTERNAL_TOKEN is unset, even for an empty or guessed token', async () => {
    delete process.env.LOOM_INTERNAL_TOKEN;
    expect((await call(post({ authorization: 'Bearer ' }))).status).toBe(401);
    expect((await call(post({ authorization: 'Bearer undefined' }))).status).toBe(401);
    expect(sweep).not.toHaveBeenCalled();
  });

  it('200 with the token (bearer and header forms) and the sweep runs once', async () => {
    const a = await call(post({ authorization: `Bearer ${TOKEN}` }));
    expect(a.status).toBe(200);
    const b = await call(post({ 'x-loom-internal-token': TOKEN }));
    expect(b.status).toBe(200);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(await a.json()).toMatchObject({ ok: true, status: 'ok', phase: 'items', nextCursor: null });
  });
});

describe('contract', () => {
  it('passes cursor, limit and trigger through; ignores a non-string cursor and a non-numeric limit', async () => {
    await call(post({ authorization: `Bearer ${TOKEN}` }, { cursor: 'abc', limit: 7, trigger: 'manual' }));
    expect(sweep).toHaveBeenLastCalledWith({ cursor: 'abc', limit: 7, trigger: 'manual' });
    await call(post({ authorization: `Bearer ${TOKEN}` }, { cursor: 5, limit: '7', trigger: 'whatever' }));
    expect(sweep).toHaveBeenLastCalledWith({ cursor: undefined, limit: undefined, trigger: 'sweep' });
  });

  it('a bad cursor is a 400 with a code, not a 500 and not a restart', async () => {
    const { CursorError } = await import('@/lib/azure/governance-reconcile');
    sweep.mockRejectedValueOnce(new CursorError('cursor is not valid'));
    const res = await call(post({ authorization: `Bearer ${TOKEN}` }, { cursor: 'junk' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, code: 'bad_cursor' });
  });

  it('reports disabled (no sweep) when Purview is unset or enrollment is off', async () => {
    delete process.env.LOOM_PURVIEW_ACCOUNT;
    const a = await (await call(post({ authorization: `Bearer ${TOKEN}` }))).json();
    expect(a).toMatchObject({ ok: true, status: 'disabled' });
    process.env.LOOM_PURVIEW_ACCOUNT = 'acct';
    process.env.LOOM_GOVERNANCE_ENROLL = 'off';
    const b = await (await call(post({ authorization: `Bearer ${TOKEN}` }))).json();
    expect(b).toMatchObject({ ok: true, status: 'disabled' });
    expect(sweep).not.toHaveBeenCalled();
  });

  it('an internal failure is a 500 that does not echo the error text', async () => {
    sweep.mockRejectedValueOnce(new Error('secret-bearing detail xyz'));
    const res = await call(post({ authorization: `Bearer ${TOKEN}` }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret-bearing detail xyz');
  });
});
