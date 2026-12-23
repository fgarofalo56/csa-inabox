/**
 * POST /api/items/postgres-flexible-server — the credential-minting path.
 *
 * This is the only new code in the console-ui-w2 wave that mints a live
 * credential, and it shipped with no coverage at all (independent re-review,
 * 2026-09-07, should-fix 5). Four contracts are asserted here, and each one is
 * a thing that has actually gone wrong somewhere in this repo:
 *
 *   1. THE PASSWORD NEVER LEAVES THE FUNCTION. Not in a success body, not in a
 *      failure body, not in the 409 or the 503. The route's whole reason for
 *      existing is that the operator no longer types one; putting it in an
 *      HTTP response would reinstate the exposure in a worse place.
 *   2. NOTHING IS PROVISIONED BEHIND A GATE. The Key Vault gate, the existence
 *      check and the collision refusal each return before `putKeyVaultSecret`
 *      AND before `createServer` — asserted as "not called", because a gate
 *      that returns 503 after the write has already happened is not a gate.
 *   3. KEY VAULT BEFORE ARM, and only for a name that is free.
 *   4. THE FAILURE TEXT SAYS ONLY WHAT WAS ESTABLISHED (`deploy-integrity.md`
 *      R7). The blocking defect this file was written for: the route wrote
 *      `pg-admin-<name>` unconditionally, so a POST reusing an existing
 *      server's name overwrote that LIVE server's password and then told the
 *      operator the secret "belongs to no server" — a claim the code had
 *      checked nothing about.
 *   5. A PARTIAL LIST IS NOT A LOOKUP. Added after the re-review of 2026-09-07:
 *      the pre-check's `listServers()` read one ARM page, so a server on page 2+
 *      was invisible to it and took the "free" branch — the same overwrite, one
 *      layer down, with the same false subscription-wide claim on top. Only
 *      `truncatedBy: null` licenses the write; every other value is refused with
 *      `existence_check_failed`, in a message that names the paging ceiling
 *      rather than a missing resource.
 *
 * MUTATION RECEIPT (measured 2026-09-07, each mutation applied alone, reverted
 * after; `npx vitest run app/api/items/postgres-flexible-server/__tests__/`):
 *   - delete the `listServers()` pre-check and the `hit` refusal → RC=1, the
 *     three "name already in use" cases fail: `putKeyVaultSecret` is called
 *     with `pg-admin-pg1` and the status is 502 instead of 409.
 *   - swallow the lookup failure (`existing = await listServers().catch(() =>
 *     [])`) → RC=1, the fail-closed case fails: 502 instead of 503 and the
 *     secret is written after absence was never established.
 *   - restore the old "it belongs to no server" sentence → RC=1, the R7 case
 *     fails on `expected '… belongs to no server …' not to contain 'belongs to
 *     no server'`.
 *   - drop the `lookup.truncatedBy` branch (read only `lookup.servers`, the
 *     single-page semantics) → RC=1, 3 failed / 17 passed: all three truncation
 *     cases return 201 instead of 503, i.e. the credential was minted and
 *     written over a list that was never whole. The paging walk itself is
 *     measured in `lib/azure/__tests__/postgres-flex-paging.test.ts`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const UPN = 'owner@loom.test';
const getSessionMock = vi.fn(() => ({ claims: { oid: 'oid-1', upn: UPN, tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 }) as any);
vi.mock('@/lib/auth/session', () => ({ getSession: () => getSessionMock() }));

class PostgresError extends Error {
  status: number;
  constructor(m: string, s: number) { super(m); this.status = s; }
}
class KeyVaultError extends Error {
  status: number;
  constructor(m: string, s: number) { super(m); this.status = s; }
}

const listServersMock = vi.fn(async (..._a: any[]) => [] as any[]);
/**
 * The route resolves the name through `listServersResult()`, not `listServers()`
 * — it needs the third state (`truncatedBy`) that a plain array cannot carry.
 * The default mirrors a COMPLETE walk: rows, `truncatedBy: null`.
 */
const listServersResultMock = vi.fn(async (..._a: any[]) => ({ servers: [] as any[], truncatedBy: null as any, pagesFetched: 1 }));
/** The route also asks ARM for this exact server; by default it is absent. */
const getServerMock = vi.fn(async (..._a: any[]): Promise<any> => { throw new PostgresError('not found', 404); });
const createServerMock = vi.fn(async (..._a: any[]) => ({ ok: true, id: '/subscriptions/s/…/flexibleServers/pg1', provisioningState: 'Ready' }) as any);
vi.mock('@/lib/azure/postgres-flex-client', () => ({
  listServers: (...a: any[]) => listServersMock(...a),
  listServersResult: (...a: any[]) => listServersResultMock(...a),
  createServer: (...a: any[]) => createServerMock(...a),
  getServer: (...a: any[]) => getServerMock(...a),
  PostgresError,
}));

/** Set the pre-check to a COMPLETE walk that found `servers`. */
const lookupFound = (servers: any[]) =>
  listServersResultMock.mockResolvedValue({ servers, truncatedBy: null, pagesFetched: 1 });

const kvGateMock = vi.fn(() => null as { missing: string; detail: string } | null);
const putKeyVaultSecretMock = vi.fn(async (name: string, _value?: string) => ({ name }));
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  kvSecretsConfigGate: () => kvGateMock(),
  putKeyVaultSecret: (...a: any[]) => putKeyVaultSecretMock(...(a as [string, string])),
  KeyVaultError,
}));

const BASE = 'http://localhost/api/items/postgres-flexible-server';
const VALID = {
  name: 'pg1', resourceGroup: 'rg-loom', location: 'eastus',
  administratorLogin: 'loomadmin', skuName: 'Standard_B1ms', tier: 'Burstable',
};
const postReq = (body: unknown) => new NextRequest(BASE, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
/**
 * The route now goes through `withSession`, whose exported handler is a
 * `RouteHandler` — `(req, ctx)`, both required. This collection route has no
 * `[id]` segment, so its params resolve empty; passing it keeps every call site
 * typed against the signature it actually exercises.
 */
const NO_PARAMS = { params: Promise.resolve({}) } as any;

/** Every string this response could carry, so a leak anywhere is caught. */
const bodyText = async (r: Response) => JSON.stringify(await r.json());

/**
 * WARM THE MODULE GRAPH OFF THE PER-TEST CLOCK.
 *
 * Every case here does `await import('../route')`. The FIRST one pays for
 * transforming the route and everything it pulls in (`next/server`, the session
 * middleware, the ARM clients behind the `vi.mock` factories); the rest hit the
 * ESM cache and cost ~1ms. Charging that one-time cost to a case's 30s
 * `testTimeout` makes the case's result a function of machine load rather than
 * of its subject.
 *
 * MEASURED 2026-09-07 at this branch's head, before this hook: with another
 * full vitest run occupying the box, `satisfies the four Azure PostgreSQL
 * complexity classes` — 200 draws of a function that is `randomBytes(24)` plus
 * four `randomInt` calls — timed out at 30000ms twice, at 32.7s and 33.3s, RC=1
 * with the other 19 cases passing. `does not repeat — 500 draws` sat right
 * behind it at 13.9s, which is the same import cost bleeding into the second
 * case, not 500 draws being slow. Same failure mode as the one fixed in
 * `console-ui-w2-drained-surfaces.test.tsx`: a required-context red produced by
 * scheduling, on a file whose assertions never ran into trouble.
 *
 * The import is not otherwise moved — each case still imports what it needs, so
 * nothing here depends on hook ordering.
 */
beforeAll(async () => { await import('../route'); }, 300_000);

beforeEach(() => {
  vi.clearAllMocks();
  getSessionMock.mockReturnValue({ claims: { oid: 'oid-1', upn: UPN, tid: 'tid-1' }, exp: Date.now() / 1000 + 3600 } as any);
  // These requests carry no itemId, which is a tenant admin's create.
  process.env.LOOM_TENANT_ADMIN_OID = 'oid-1';
  delete process.env.LOOM_TENANT_ADMIN_GROUP_ID;
  process.env.LOOM_SUBSCRIPTION_ID = 'sub-1';
  kvGateMock.mockReturnValue(null);
  listServersMock.mockResolvedValue([]);
  listServersResultMock.mockResolvedValue({ servers: [], truncatedBy: null, pagesFetched: 1 });
  createServerMock.mockResolvedValue({ ok: true, id: '/subscriptions/s/x/flexibleServers/pg1', provisioningState: 'Ready' });
  getServerMock.mockImplementation(async () => { throw new PostgresError('not found', 404); });
  putKeyVaultSecretMock.mockImplementation(async (name: string) => ({ name }));
});
afterEach(() => { vi.clearAllMocks(); });

describe('mintAdminPassword — the value the operator no longer invents', () => {
  it('satisfies the four Azure PostgreSQL complexity classes, every time', async () => {
    const { mintAdminPassword } = await import('../route');
    for (let i = 0; i < 200; i++) {
      const pw = mintAdminPassword();
      expect(pw.length).toBeGreaterThanOrEqual(8);
      expect(pw.length).toBeLessThanOrEqual(128);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[^A-Za-z0-9]/);
    }
  });

  it('does not repeat — 500 draws, 500 distinct values', async () => {
    const { mintAdminPassword } = await import('../route');
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(mintAdminPassword());
    expect(seen.size).toBe(500);
  });

  it('names the secret after the server it belongs to', async () => {
    const { adminSecretNameFor } = await import('../route');
    expect(adminSecretNameFor('pg1')).toBe('pg-admin-pg1');
  });
});

describe('POST — nothing is provisioned behind a gate', () => {
  it('401s unauthenticated: no lookup, no secret, no server', async () => {
    getSessionMock.mockReturnValue(null as any);
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(401);
    expect(listServersResultMock).not.toHaveBeenCalled();
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it('400s a body missing a required field, before anything is minted', async () => {
    const { POST } = await import('../route');
    const r = await POST(postReq({ ...VALID, tier: '' }), NO_PARAMS);
    expect(r.status).toBe(400);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it('503s with kv_not_configured and provisions NOTHING', async () => {
    kvGateMock.mockReturnValue({ missing: 'LOOM_KEY_VAULT_URI', detail: 'set it' });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(503);
    expect((await r.json()).code).toBe('kv_not_configured');
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it('does not create the server when the Key Vault write fails', async () => {
    putKeyVaultSecretMock.mockRejectedValue(new KeyVaultError('forbidden', 403));
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe('secret_write_failed');
    expect(createServerMock).not.toHaveBeenCalled();
  });
});

describe('POST — the name is RESOLVED before the password is written (blocking review 2026-09-07)', () => {
  it('409s a name this subscription already uses, and does NOT overwrite its secret', async () => {
    lookupFound([
      { id: '/subscriptions/s/resourceGroups/rg-loom/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg1', name: 'pg1', location: 'eastus', fqdn: 'pg1.postgres.database.azure.com' },
    ]);
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(409);
    const j = JSON.parse(await bodyText(r));
    expect(j.code).toBe('server_exists');
    // THE DEFECT: the live server's password must survive the attempt.
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it('matches the existing name case-insensitively — ARM names are not case-sensitive', async () => {
    lookupFound([{ id: '/subscriptions/s/x/PG1', name: 'PG1', location: 'eastus', fqdn: 'pg1.x' }]);
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(409);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
  });

  it('FAILS CLOSED when the lookup itself fails — absence was never established', async () => {
    listServersResultMock.mockRejectedValue(new PostgresError('Resource Graph unavailable', 500));
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(503);
    const j = JSON.parse(await bodyText(r));
    expect(j.code).toBe('existence_check_failed');
    expect(j.error).toMatch(/Could not determine whether/);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it('propagates an AUTHORIZATION failure of the lookup as 403, still writing nothing', async () => {
    listServersResultMock.mockRejectedValue(new PostgresError('forbidden', 403));
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(403);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
  });

  it('CONTROL: a free name mints, writes Key Vault, THEN calls ARM — in that order', async () => {
    const order: string[] = [];
    putKeyVaultSecretMock.mockImplementation(async (name: string) => { order.push('kv'); return { name }; });
    createServerMock.mockImplementation(async () => { order.push('arm'); return { ok: true, id: '/x/pg1', provisioningState: 'Ready' }; });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(201);
    expect(order).toEqual(['kv', 'arm']);
    expect(putKeyVaultSecretMock.mock.calls[0][0]).toBe('pg-admin-pg1');
    // The minted value reaches ARM and Key Vault, and they agree.
    expect(createServerMock.mock.calls[0][0].administratorLoginPassword)
      .toBe(putKeyVaultSecretMock.mock.calls[0][1]);
  });
});

/**
 * The listing can miss a server, and a create on an existing one updates it, so
 * the name is also read by id. Only a 404 licenses the write.
 */
describe('POST — the exact server is read before anything is written', () => {
  it('409s a server the listing missed', async () => {
    getServerMock.mockImplementation(async (id: string) => ({ id, name: 'pg1' }));
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('server_exists');
    expect(getServerMock.mock.calls[0][0]).toMatch(/\/resourceGroups\/rg-loom\/providers\/Microsoft\.DBforPostgreSQL\/flexibleServers\/pg1$/);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });

  it.each([403, 429, 500])('refuses when that read fails with %s', async (status) => {
    getServerMock.mockImplementation(async () => { throw new PostgresError('unavailable', status); });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(503);
    expect((await r.json()).code).toBe('existence_check_failed');
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
    expect(createServerMock).not.toHaveBeenCalled();
  });
});

const noArm = () => {
  expect(listServersResultMock).not.toHaveBeenCalled();
  expect(getServerMock).not.toHaveBeenCalled();
  expect(createServerMock).not.toHaveBeenCalled();
  expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
};

describe('POST — path parts are validated before any ARM call', () => {
  const bad = ['a/b', '..', '.', 'rg?x=1', 'rg#frag', 'rg%2fx', '../../x', 'rg x'];

  // Breaks if either rule is dropped or loosened to admit a path character.
  it.each(bad)('400s the resource group %s', async (resourceGroup) => {
    const { POST } = await import('../route');
    expect((await POST(postReq({ ...VALID, resourceGroup }), NO_PARAMS)).status).toBe(400);
    noArm();
  });

  it.each(bad)('400s the server name %s', async (name) => {
    const { POST } = await import('../route');
    expect((await POST(postReq({ ...VALID, name }), NO_PARAMS)).status).toBe(400);
    noArm();
  });

  // Breaks if the rule is tighter than Azure's.
  it('accepts a resource group with dots, parentheses and underscores', async () => {
    const { POST } = await import('../route');
    expect((await POST(postReq({ ...VALID, resourceGroup: 'rg.loom_(1)' }), NO_PARAMS)).status).toBe(201);
  });
});

describe('POST — a create no item records needs a tenant admin', () => {
  it('403s anyone else, before any ARM call', async () => {
    process.env.LOOM_TENANT_ADMIN_OID = 'someone-else';
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe('admin_only');
    noArm();
  });
});

describe('POST — 409 and 503 carry neither ARM text nor an id the caller did not send', () => {
  const ARM_TEXT = 'arm-detail-7f3';
  const ID = '/subscriptions/s/resourceGroups/other-rg/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg1';
  const answer = async () => {
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    return { status: r.status, text: await bodyText(r) };
  };

  it.each<[string, number, () => void]>([
    ['the listing fails', 503, () => listServersResultMock.mockRejectedValue(new PostgresError(ARM_TEXT, 500))],
    ['the listing finds it', 409, () => lookupFound([{ id: ID, name: 'pg1' }])],
    ['the read finds it', 409, () => getServerMock.mockImplementation(async () => ({ id: ID, name: 'pg1' }))],
    ['the read fails', 503, () => getServerMock.mockImplementation(async () => { throw new PostgresError(ARM_TEXT, 500); })],
    ['the create conflicts', 409, () => createServerMock.mockResolvedValue({ ok: false, error: ARM_TEXT, status: 409 })],
    ['the create is unavailable', 503, () => createServerMock.mockResolvedValue({ ok: false, error: ARM_TEXT, status: 503 })],
  ])('when %s', async (_why, status, arrange) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    arrange();
    const got = await answer();
    expect(got.status).toBe(status);
    expect(got.text).not.toContain(ARM_TEXT);
    expect(got.text).not.toContain('other-rg');
  });
});

/**
 * TRUNCATED IS NOT ABSENT (independent re-review, 2026-09-07, blocking 1).
 *
 * The pre-check called a `listServers()` that read ONE ARM page, so "not in the
 * list" meant "not on page 1". A server on page 2+ took the FREE branch and its
 * live admin password was overwritten — the precise hazard the check exists to
 * prevent — and the response then asserted subscription-wide absence.
 *
 * `listServersResult()` now walks `nextLink` and reports `truncatedBy`, and this
 * route treats a truncated walk exactly like a thrown one: refuse, mint nothing,
 * write nothing. `truncatedBy: null` is the ONLY value that licenses the write.
 */
describe('POST — a truncated listing is refused, not read as absence', () => {
  it.each(['pages', 'time'] as const)(
    'refuses with existence_check_failed when the walk stopped on its %s budget',
    async (truncatedBy) => {
      listServersResultMock.mockResolvedValue({ servers: [], truncatedBy, pagesFetched: 50 });
      const { POST } = await import('../route');
      const r = await POST(postReq(VALID), NO_PARAMS);
      expect(r.status).toBe(503);
      const j = JSON.parse(await bodyText(r));
      expect(j.code).toBe('existence_check_failed');
      expect(j.truncatedBy).toBe(truncatedBy);
      // The whole point: no credential is minted or written over a partial list.
      expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
      expect(createServerMock).not.toHaveBeenCalled();
    },
  );

  it('names the reason as a paging ceiling, not a missing resource (R7)', async () => {
    listServersResultMock.mockResolvedValue({ servers: [], truncatedBy: 'pages', pagesFetched: 50 });
    const { POST } = await import('../route');
    const j = JSON.parse(await bodyText(await POST(postReq(VALID), NO_PARAMS)));
    expect(j.error).toMatch(/Could not determine whether/);
    expect(j.error).toMatch(/never read/);
    expect(j.error).toMatch(/LOOM_ARM_PAGING_MAX_PAGES/);
    // It must NOT claim the name is free.
    expect(j.error).not.toMatch(/no PostgreSQL flexible server named/i);
  });

  it('a name found on a LATER page is a 409, not a free name', async () => {
    // What the single-page read could not see: the walk reached page 3 and the
    // collision is in those rows.
    listServersResultMock.mockResolvedValue({
      servers: [
        { id: '/subscriptions/s/x/other-1', name: 'other-1', location: 'eastus', fqdn: 'o1.x' },
        { id: '/subscriptions/s/resourceGroups/rg-loom/providers/Microsoft.DBforPostgreSQL/flexibleServers/pg1', name: 'pg1', location: 'eastus', fqdn: 'pg1.x' },
      ],
      truncatedBy: null,
      pagesFetched: 3,
    });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(409);
    expect(putKeyVaultSecretMock).not.toHaveBeenCalled();
  });

  it('CONTROL: only a COMPLETE walk licenses the write', async () => {
    listServersResultMock.mockResolvedValue({ servers: [], truncatedBy: null, pagesFetched: 4 });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(201);
    expect(putKeyVaultSecretMock).toHaveBeenCalledTimes(1);
  });
});

describe('POST — the password never leaves the function, and the error text is true', () => {
  /** Everything written to the console during the call. */
  const logged = () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    return () => {
      const text = JSON.stringify(spies.flatMap((s) => s.mock.calls.map((c) => c.map(String))));
      spies.forEach((s) => s.mockRestore());
      return text;
    };
  };

  it('returns the secret NAME on success and never the value', async () => {
    const logs = logged();
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    expect(r.status).toBe(201);
    const text = await bodyText(r);
    const written = putKeyVaultSecretMock.mock.calls[0][1] as string;
    expect(text).toContain('pg-admin-pg1');
    expect(text).not.toContain(written);
    expect(logs()).not.toContain(written);
  });

  it('never leaks the value on an ARM failure either', async () => {
    const logs = logged();
    createServerMock.mockResolvedValue({ ok: false, error: 'NameAlreadyInUse', status: 409 });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    const text = await bodyText(r);
    const written = putKeyVaultSecretMock.mock.calls[0][1] as string;
    expect(text).not.toContain(written);
    expect(logs()).not.toContain(written);
  });

  /**
   * R7. The old text asserted the secret "belongs to no server", which the
   * route had established nothing about — and after a name collision it was
   * flatly false. The replacement may only claim the SCOPE that was checked.
   */
  it('scopes the post-failure claim to what the lookup actually established', async () => {
    createServerMock.mockResolvedValue({ ok: false, error: 'NameAlreadyInUse', status: 409 });
    const { POST } = await import('../route');
    const r = await POST(postReq(VALID), NO_PARAMS);
    const j = JSON.parse(await bodyText(r));
    expect(j.error).not.toContain('belongs to no server');
    expect(j.error).toMatch(/THIS subscription/);
    expect(j.error).toMatch(/another\s+subscription or tenant/);
    // Re-review 2026-09-07: the scope claimed must be the scope READ. A
    // single-page read cannot support "existed in THIS subscription", so the
    // sentence names the completeness of the walk and the identity it ran as.
    expect(j.error).toMatch(/every page ARM returned/);
    expect(j.error).toMatch(/cannot enumerate/);
    expect(j.adminSecretName).toBe('pg-admin-pg1');
  });
});
