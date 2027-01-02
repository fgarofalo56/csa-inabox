/**
 * POST /api/migrate/assess over a saved Snowflake connection, with the real
 * route, snowflake-reader, migrate-client, connections-store and assessment
 * engine. Faked: the session, Cosmos (with real partition-key behaviour), Key
 * Vault, and `fetch` to the reader.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const OWNER = 'admin-oid';
const OTHER = 'other-user-oid';

const getSessionMock = vi.fn();
vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSession: () => getSessionMock(),
}));
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: async () => true }));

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
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const fetchMock = vi.fn();
const reader = (body: unknown, status = 200) => fetchMock.mockImplementation(
  async () => new Response(JSON.stringify(body), { status }),
);
const sentToReader = () => JSON.parse(fetchMock.mock.calls[0][1].body);

const CONNECTION = {
  id: 'conn-1', tenantId: OWNER, name: 'Sales Snowflake', type: 'snowflake', authMethod: 'key-pair',
  host: 'myorg-acct1', username: 'loom_reader', database: 'sales', warehouse: 'wh', role: 'r', secretRef: 'loom-conn-1',
};

const view = (name: string, meta: Record<string, unknown>) =>
  ({ kind: 'sql-view', name, schema: 'S', database: 'SALES', rawType: 'VIEW', meta });

const INVENTORY = {
  sourceType: 'snowflake',
  notes: ['Not every view definition was read: it stopped at a limit.'],
  objects: [
    view('PLAIN', { ddl: 'CREATE VIEW plain AS SELECT a FROM t' }),
    view('GROUPED', { ddl: 'CREATE VIEW grouped AS SELECT country, COUNT(*) AS n FROM t GROUP BY country' }),
    view('REVIEW', { ddl: 'CREATE VIEW review AS SELECT a FROM t LIMIT 1' }),
    view('NOMATCH', { ddl: 'CREATE VIEW nomatch AS SELECT partitions_scanned FROM snowflake.account_usage.query_history' }),
    view('HIDDEN', { ddlMissing: 'It is a secure view.', secure: true }),
  ],
};

function session(claims: Record<string, unknown> = {}) {
  getSessionMock.mockReturnValue({
    claims: { oid: OWNER, upn: 'admin@contoso.com', tid: 'tenant-a', ...claims },
    exp: Date.now() / 1000 + 3600,
  });
}

async function post(body: unknown) {
  const { POST } = await import('@/app/api/migrate/assess/route');
  const req = new Request('http://local/api/migrate/assess', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }) as any;
  const res = await POST(req, { params: Promise.resolve({}) } as any);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as any };
}

const ask = (connectionId = 'conn-1', extra: Record<string, unknown> = {}) =>
  post({ sourceType: 'snowflake', connectionId, ...extra });

let logged: string[] = [];

beforeEach(() => {
  session();
  process.env.LOOM_TENANT_ADMIN_OID = OWNER;
  process.env.LOOM_MIGRATE_URL = 'https://loom-migrate.internal';
  docs = [{ ...CONNECTION }, { ...CONNECTION, id: 'conn-b', tenantId: OTHER, name: 'Someone elses warehouse' }];
  secret = PEM;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  reader({ ok: true, inventory: INVENTORY });
  auditCreate.mockClear();
  emitAuditEventMock.mockClear();
  getSecretMock.mockClear();
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.LOOM_TENANT_ADMIN_OID;
  delete process.env.LOOM_MIGRATE_URL;
});

describe('POST /api/migrate/assess with a saved Snowflake connection', () => {
  it("refuses a connection the caller does not own, with no secret read and no reader call", async () => {
    // Red if the lookup ignores the owner or takes it from the body: conn-b exists.
    const res = await ask('conn-b', { ownerId: OTHER });
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('Someone elses');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emitAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'denied' }));
  });

  it('refuses a session with no tid, even for its own connection', async () => {
    session({ tid: undefined });
    // Red if the route falls back to oid as the tenant: this would be a 200.
    const res = await ask();
    expect(res.status).toBe(403);
    expect(res.json.code).toBe('tenant_required');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the connection's own database, and a typed one folded as Snowflake folds it", async () => {
    await ask();
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://loom-migrate.internal/enumerate');
    expect(sentToReader().connection).toMatchObject({ catalog: 'SALES', tokenType: 'KEYPAIR_JWT', warehouse: 'WH' });
    fetchMock.mockClear();
    await ask('conn-1', { database: '"mixedDb"' });
    expect(sentToReader().connection.catalog).toBe('mixedDb');
  });

  it('gates on a missing database before calling the reader', async () => {
    docs = [{ ...CONNECTION, database: undefined }];
    const res = await ask();
    expect(res.json.gate.missing).toEqual(['database']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tells a password connection what it needs, and reads nothing', async () => {
    docs = [{ ...CONNECTION, authMethod: 'sql-password' }];
    const res = await ask();
    expect(res.json.gated).toBe(true);
    expect(res.json.gate.remediation).toContain('signs in with a password');
    expect(res.json.gate.remediation).toContain('key pair');
    expect(res.json.gate.fixItHref).toBe('/connections');
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports all three verdicts, conditions and the unread view', async () => {
    const res = await ask();
    expect(res.status).toBe(200);
    const by = (n: string) => res.json.report.objects.find((o: any) => o.name === n);
    expect(by('PLAIN').verdict).toBe('auto-convertible');
    expect(by('PLAIN').conditions.map((c: any) => c.code)).toEqual(['attached-policies']);
    expect(by('GROUPED').conditions.map((c: any) => c.code)).toContain('text-equality');
    expect(by('REVIEW').verdict).toBe('needs-review');
    expect(by('NOMATCH').verdict).toBe('cannot-match');
    // Red if a missing definition is read as an empty or converted one.
    expect(by('HIDDEN')).toMatchObject({ verdict: 'needs-review', definitionRead: false });
    expect(by('HIDDEN').verdictReasons[0]).toBe('Loom could not read the definition. It is a secure view.');
    expect(res.json.report.verdictTotals).toEqual({ 'auto-convertible': 2, 'needs-review': 2, 'cannot-match': 1 });
    expect(res.json.report.notes).toEqual(INVENTORY.notes);
  });

  it('keeps the private key and the bearer out of the response, logs and audit rows', async () => {
    // A reader that echoes the bearer back, and an audit write that fails (so
    // something is logged). Red if the token is forwarded in any of them.
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const token = JSON.parse(init.body).connection.token;
      return new Response(JSON.stringify({ ok: false, error: `bad bearer ${token}` }), { status: 502 });
    });
    auditCreate.mockImplementationOnce(async () => { throw new Error('cosmos down'); });
    const res = await ask();
    expect(res.status).toBe(502);
    expect(res.text).toContain('[redacted]');
    const token = sentToReader().connection.token as string;
    const keyLine = PEM.split('\n')[2];
    expect(token.length).toBeGreaterThan(100);
    const everything = [
      res.text, ...logged, JSON.stringify(auditCreate.mock.calls), JSON.stringify(emitAuditEventMock.mock.calls),
    ].join('\n');
    expect(logged.length).toBeGreaterThan(0);
    expect(everything).not.toContain(token);
    expect(everything).not.toContain(keyLine);
    expect(everything).not.toContain('PRIVATE KEY');
  });

  it.each([
    ['a refusal from the reader', () => reader({ ok: false, error: 'Numeric value SSN-987-65-4320 is not recognized' }, 502)],
    ['a transport failure', () => fetchMock.mockImplementation(async () => { throw new Error('reset near SSN-987-65-4320'); })],
  ])("records %s as a code and status, never Snowflake's text", async (_label, arrange) => {
    arrange();
    // A failing audit write, so that something is logged.
    auditCreate.mockImplementationOnce(async () => { throw new Error('cosmos down'); });
    const res = await ask();
    // The caller still sees it.
    expect(res.text).toContain('SSN-987-65-4320');
    // Red if the route stores the message in the event, the row or a log line.
    const kept = [...logged, JSON.stringify(auditCreate.mock.calls), JSON.stringify(emitAuditEventMock.mock.calls)].join('\n');
    expect(logged.length).toBeGreaterThan(0);
    expect(kept).not.toContain('SSN-987-65-4320');
    expect(emitAuditEventMock.mock.calls[0][0]).toMatchObject({
      outcome: 'failure', detail: { code: 'reader_error', status: 502 },
    });
    expect(auditCreate.mock.calls[0][0]).toMatchObject({ code: 'reader_error', status: 502 });
  });

  it('does not quote a secret that is not a key', async () => {
    secret = 'DISTINCTIVE-not-a-pem-7f3a9';
    const res = await ask();
    expect(res.json.gate.missing).toEqual(['private key']);
    const everything = [res.text, ...logged, JSON.stringify(auditCreate.mock.calls), JSON.stringify(emitAuditEventMock.mock.calls)].join('\n');
    expect(everything).not.toContain('DISTINCTIVE-not-a-pem');
  });
});
