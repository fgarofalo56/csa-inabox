/**
 * POST /api/migrate/snowflake, with the real route, snowflake-reader,
 * migrate-client and connections-store. Faked: the session, Cosmos (with real
 * partition-key behaviour), Key Vault, and `fetch` to the reader.
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const OWNER = 'admin-oid';
const OTHER = 'other-tenant-oid';

const getSessionMock = vi.fn();
vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSession: () => getSessionMock(),
}));

const runtimeFlagMock = vi.fn(async (_id: string) => true);
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: (id: string) => runtimeFlagMock(id) }));

/** Cosmos: a point read returns a document only under its own partition key. */
let docs: Array<Record<string, unknown>> = [];
const auditCreate = vi.fn(async (_row: any) => ({}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  auditLogContainer: async () => ({ items: { create: auditCreate } }),
  connectionsContainer: async () => ({
    item: (id: string, pk: string) => ({
      read: async () => ({ resource: docs.find((d) => d.id === id && d.tenantId === pk) }),
    }),
  }),
  itemsContainer: async () => ({}),
}));
const emitAuditEventMock = vi.fn();
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: (e: any) => emitAuditEventMock(e) }));

let secret = '';
const getSecretMock = vi.fn(async (_name: string, _purpose: string) => secret);
vi.mock('@/lib/azure/kv-secrets-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKeyVaultSecretValue: (n: string, p: string) => getSecretMock(n, p),
}));

// Generated per run. No key is committed.
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const fetchMock = vi.fn();

function reader(status: number, body: unknown) {
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

const CONNECTION = {
  id: 'conn-1',
  tenantId: OWNER,
  name: 'Sales Snowflake',
  type: 'snowflake',
  authMethod: 'key-pair',
  host: 'myorg-sales_eu',
  username: 'loom_reader',
  database: 'sales',
  warehouse: 'wh',
  role: '"mixedCase"',
  secretRef: 'loom-conn-1',
};

function session(claims: Record<string, unknown> = {}) {
  getSessionMock.mockReturnValue({
    claims: { oid: OWNER, upn: 'admin@contoso.com', tid: 'tenant-a', ...claims },
    exp: Date.now() / 1000 + 3600,
  });
}

async function post(body: unknown) {
  const { POST } = await import('@/app/api/migrate/snowflake/route');
  const req = new Request('http://local/api/migrate/snowflake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as any;
  const res = await POST(req, { params: Promise.resolve({}) } as any);
  return { status: res.status, json: (await res.json()) as any };
}

const sentToReader = () => JSON.parse(fetchMock.mock.calls[0][1].body);

beforeEach(() => {
  session();
  runtimeFlagMock.mockResolvedValue(true);
  process.env.LOOM_TENANT_ADMIN_OID = OWNER;
  process.env.LOOM_MIGRATE_URL = 'https://loom-migrate.internal';
  docs = [{ ...CONNECTION }, { ...CONNECTION, id: 'conn-b', tenantId: OTHER, name: 'Tenant B warehouse' }];
  secret = PEM;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  reader(200, { ok: true, data: { columns: [], rows: [['SALES']] }, truncated: false });
  auditCreate.mockClear();
  emitAuditEventMock.mockClear();
  getSecretMock.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.LOOM_TENANT_ADMIN_OID;
  delete process.env.LOOM_MIGRATE_URL;
});

describe('POST /api/migrate/snowflake — who may read which connection', () => {
  it("refuses another tenant's connection exactly as it refuses a missing one", async () => {
    // Red if the lookup takes its partition from the request, or ignores it:
    // conn-b exists, and the body names its owner.
    const foreign = await post({ connectionId: 'conn-b', op: 'databases', tenantId: OTHER, ownerId: OTHER });
    const missing = await post({ connectionId: 'nope', op: 'databases' });
    expect(foreign.status).toBe(404);
    expect(foreign.json).toEqual(missing.json);
    expect(JSON.stringify(foreign.json)).not.toContain('Tenant B');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a session with no tid, even for its own connection', async () => {
    session({ tid: undefined });
    // Red if the route falls back to oid as the tenant: this would be a 200.
    const res = await post({ connectionId: 'conn-1', op: 'databases' });
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('tenant_required');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('401 signed out, 403 for a non-admin, 503 with the flag off', async () => {
    getSessionMock.mockReturnValue(null);
    expect((await post({ connectionId: 'conn-1', op: 'databases' })).status).toBe(401);
    session();
    delete process.env.LOOM_TENANT_ADMIN_OID;
    expect((await post({ connectionId: 'conn-1', op: 'databases' })).status).toBe(403);
    process.env.LOOM_TENANT_ADMIN_OID = OWNER;
    runtimeFlagMock.mockResolvedValue(false);
    expect((await post({ connectionId: 'conn-1', op: 'databases' })).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gates with the env var named when the reader is not wired', async () => {
    delete process.env.LOOM_MIGRATE_URL;
    const res = await post({ connectionId: 'conn-1', op: 'databases' });
    expect(res.status).toBe(503);
    expect(res.json.gate.id).toBe('svc-loom-migrate');
  });
});

describe('POST /api/migrate/snowflake — what is sent to the reader', () => {
  it('sends a JWT that verifies with the public key, and never the private key', async () => {
    const before = Math.floor(Date.now() / 1000);
    const res = await post({ connectionId: 'conn-1', op: 'tables', schema: 'PUBLIC', extra: 'dropped' });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, data: { columns: [], rows: [['SALES']] }, truncated: false });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://loom-migrate.internal/snowflake');
    expect(init.redirect).toBe('error');
    expect(init.body).not.toContain('PRIVATE KEY');
    const sent = sentToReader();
    expect(sent.params).toEqual({ schema: 'PUBLIC' });
    expect(sent.connection).toMatchObject({
      host: 'https://myorg-sales-eu.snowflakecomputing.com',
      tokenType: 'KEYPAIR_JWT',
      database: 'SALES',
      warehouse: 'WH',
      role: 'mixedCase',
    });

    const [header, claims, signature] = sent.connection.token.split('.');
    // Red if signed with another key, or the signing input differs.
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), pair.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    const payload = JSON.parse(Buffer.from(claims, 'base64url').toString());
    const der = createPublicKey(PEM).export({ type: 'spki', format: 'der' });
    const fingerprint = createHash('sha256').update(der).digest('base64');
    expect(payload.sub).toBe('MYORG-SALES_EU.LOOM_READER');
    expect(payload.iss).toBe(`MYORG-SALES_EU.LOOM_READER.SHA256:${fingerprint}`);
    // Red at a lifetime of an hour or more.
    expect(payload.exp - payload.iat).toBeLessThan(3600);
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(getSecretMock).toHaveBeenCalledWith('loom-conn-1', 'connection-secret');
  });

  it('drops the region from an account locator in the claims, not in the host', async () => {
    docs = [{ ...CONNECTION, host: 'https://xy12345.us-east-1.aws.snowflakecomputing.com/' }];
    await post({ connectionId: 'conn-1', op: 'databases' });
    const sent = sentToReader().connection;
    expect(sent.host).toBe('https://xy12345.us-east-1.aws.snowflakecomputing.com');
    const payload = JSON.parse(Buffer.from(sent.token.split('.')[1], 'base64url').toString());
    expect(payload.sub).toBe('XY12345.LOOM_READER');
  });

  it('accepts a PEM whose line breaks were lost on the way in', async () => {
    secret = PEM.replace(/\n/g, ' ');
    expect((await post({ connectionId: 'conn-1', op: 'databases' })).status).toBe(200);
  });

  it('gates a password connection without reading its secret', async () => {
    docs = [{ ...CONNECTION, authMethod: 'sql-password' }];
    const res = await post({ connectionId: 'conn-1', op: 'databases' });
    expect(res.json).toMatchObject({ ok: false, gated: true, gate: { missing: ['key-pair'] } });
    expect(res.json.gate.remediation).toContain('key pair');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gates an unreadable key without quoting it', async () => {
    secret = 'not-a-key-SENTINEL';
    const res = await post({ connectionId: 'conn-1', op: 'databases' });
    expect(res.json).toMatchObject({ ok: false, gated: true });
    expect(JSON.stringify(res.json)).not.toContain('SENTINEL');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/migrate/snowflake — what comes back', () => {
  it('passes a cap through', async () => {
    reader(200, { ok: true, data: { columns: [], rows: [] }, truncated: true, cappedBy: 'maxRows' });
    const res = await post({ connectionId: 'conn-1', op: 'query', sql: 'SELECT 1' });
    expect(res.json).toMatchObject({ truncated: true, cappedBy: 'maxRows' });
  });

  it("keeps a failed statement a failure, with Snowflake's words", async () => {
    reader(502, { ok: false, error: 'Snowflake returned an error (HTTP 422): nope', code: 'snowflake_error' });
    const res = await post({ connectionId: 'conn-1', op: 'databases' });
    // Red if a reader failure is turned into a 200 with empty data.
    expect(res.status).toBe(502);
    expect(res.json).toMatchObject({ ok: false, code: 'reader_error', readerCode: 'snowflake_error' });
    expect(res.json.error).toContain('HTTP 422');
    expect(res.json.data).toBeUndefined();
    expect(emitAuditEventMock.mock.calls[0][0].outcome).toBe('failure');
  });

  it.each([
    ['a failed statement', () => reader(502, { ok: false, error: "Numeric value 'SSN-987-65-4320' is not recognized", code: 'snowflake_error' })],
    ['a transport failure', () => fetchMock.mockRejectedValue(new Error("reset near 'SSN-987-65-4320'"))],
  ])("records %s without Snowflake's text", async (_label, arrange) => {
    arrange();
    const logged: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); }));
    // A failing audit write, so that something is logged.
    auditCreate.mockImplementationOnce(async () => { throw new Error('cosmos down'); });
    const res = await post({ connectionId: 'conn-1', op: 'query', sql: 'SELECT 1' });
    spies.forEach((s) => s.mockRestore());
    expect(res.json.error).toContain('SSN-987-65-4320');
    // Red if the route stores the message in the event, the row or a log line.
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify([logged, auditCreate.mock.calls, emitAuditEventMock.mock.calls])).not.toContain('SSN-987-65-4320');
    expect(auditCreate.mock.calls[0][0]).toMatchObject({ outcome: 'failure', code: 'reader_error', status: 502 });
    expect(emitAuditEventMock.mock.calls[0][0].detail).toMatchObject({ code: 'reader_error', status: 502 });
  });

  it('fails on a reader answer with no result', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 200 }));
    expect((await post({ connectionId: 'conn-1', op: 'databases' })).status).toBe(502);
  });

  it('audits the statement as a hash, not as text', async () => {
    const sql = "SELECT * FROM t WHERE ssn = 'SENTINEL'";
    await post({ connectionId: 'conn-1', op: 'query', sql });
    const event = emitAuditEventMock.mock.calls[0][0];
    expect(event).toMatchObject({ action: 'migrate.snowflake', tenantId: 'tenant-a', outcome: 'success' });
    expect(event.detail.sqlSha256).toBe(createHash('sha256').update(sql).digest('hex'));
    expect(JSON.stringify([event, auditCreate.mock.calls])).not.toContain('SENTINEL');
    expect(auditCreate).toHaveBeenCalledTimes(1);
  });
});
