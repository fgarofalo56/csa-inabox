/**
 * POST /api/connections — a Snowflake connection is bound to Data Factory at
 * create time (W1.4).
 *
 * Real: the route, the connections store, `snowflake-adf`, the sink ensure and
 * the provisioner. Faked: the session, Cosmos, Key Vault and the ADF client.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const state = vi.hoisted(() => ({
  docs: new Map<string, any>(),
  vaultUrl: 'https://kv.vault.azure.net' as string,
  adfGate: null as null | { missing: string },
  upsert: vi.fn(async (_name: string, _spec: any) => ({} as any)),
}));

vi.mock('@/lib/auth/session', () => ({
  getSession: () => ({ claims: { oid: 'owner-1', tid: 't1', groups: [] }, exp: Date.now() / 1000 + 3600 }),
}));
vi.mock('@/lib/azure/cosmos-client', () => ({
  connectionsContainer: async () => ({
    items: {
      create: async (doc: any) => { state.docs.set(`${doc.tenantId}/${doc.id}`, doc); return { resource: doc }; },
    },
    item: (id: string, pk: string) => ({ read: async () => ({ resource: state.docs.get(`${pk}/${id}`) }) }),
  }),
  itemsContainer: async () => ({ items: { query: () => ({ fetchAll: async () => ({ resources: [] }) }) } }),
}));
let secretValue = '';
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  kvSecretsConfigGate: () => null,
  vaultUrl: () => state.vaultUrl,
  putKeyVaultSecret: async (name: string, value: string) => { secretValue = value; return { name }; },
  getKeyVaultSecretValue: async () => secretValue,
  deleteKeyVaultSecret: async () => {},
}));
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => state.adfGate,
  adfCdcConfigGate: () => state.adfGate,
  upsertLinkedService: state.upsert,
}));

import { POST } from '../route';
import { snowflakeLinkedServiceName } from '@/lib/azure/snowflake-adf';
import { bindSnowflakeConnection, SNOWFLAKE_BIND_TIMEOUT_MS } from '@/lib/install/provisioners/snowflake-connection';
import { CLIENT_FETCH_TIMEOUT_MS } from '@/lib/client-fetch';

const SECRET = 'Zq9-DISTINCTIVE-secret-7f3a';
const ENV = { ...process.env };
let output: string[] = [];

function create(overrides: Record<string, unknown> = {}) {
  const body = {
    name: 'Sales Snowflake', type: 'snowflake', authMethod: 'sql-password',
    host: 'myorg-acct1', database: 'ANALYTICS', warehouse: 'WH', username: 'loom', secret: SECRET,
    ...overrides,
  };
  return POST(
    { json: async () => body, nextUrl: new URL('http://x/api/connections'), headers: new Headers() } as any,
    { params: Promise.resolve({}) } as any,
  );
}

const upsertedNames = () => state.upsert.mock.calls.map((c) => c[0] as string);

beforeEach(() => {
  state.docs.clear();
  state.vaultUrl = 'https://kv.vault.azure.net';
  state.adfGate = null;
  state.upsert.mockReset();
  state.upsert.mockImplementation(async () => ({}));
  process.env.LOOM_BRONZE_URL = 'https://stloomtest.dfs.core.windows.net/bronze';
  delete process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_ADLS_LINKED_SERVICE;
  delete process.env.LOOM_PURVIEW_ACCOUNT;
  output = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { output.push(a.map(String).join(' ')); });
  }
});
afterEach(() => { process.env = { ...ENV }; vi.restoreAllMocks(); });

describe('POST /api/connections binds Snowflake at create time', () => {
  it('two connections get two linked services, each named after its connection', async () => {
    // Fails if the name ignores the connection id: both are called "Sales Snowflake".
    const a = await (await create()).json();
    const b = await (await create()).json();
    expect(a.binding.status).toBe('bound');
    expect(a.binding.source).toBe('auto-bound');
    expect(a.binding.linkedServiceName).toBe(snowflakeLinkedServiceName(a.connection));
    expect(b.binding.linkedServiceName).toBe(snowflakeLinkedServiceName(b.connection));
    expect(a.binding.linkedServiceName).not.toBe(b.binding.linkedServiceName);
    expect(upsertedNames()).toContain(a.binding.linkedServiceName);
    expect(upsertedNames()).toContain(b.binding.linkedServiceName);
    // Fails if the sink is left for the first mirror run.
    expect(a.binding.sink).toEqual({ status: 'bound', linkedServiceName: 'loom_mirror_sink_adls' });
    expect(upsertedNames()).toContain('loom_mirror_sink_adls');
  });

  it('makes NO ADF call for a non-Snowflake connection', async () => {
    // Fails (call count > 0, `binding` present) if the type check is dropped.
    const res = await create({ type: 'generic-sql', host: 'db.example.com' });
    expect(res.status).toBe(201);
    expect((await res.json()).binding).toBeUndefined();
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it('keeps the connection and answers 201 pending when ADF fails', async () => {
    // Fails with a 4xx/5xx if the ADF error is allowed to propagate.
    state.upsert.mockRejectedValue(Object.assign(new Error('upsert failed 403: {"error":{"code":"AuthorizationFailed"}}'), { status: 403 }));
    const res = await create();
    const j = await res.json();
    expect(res.status).toBe(201);
    expect(j.ok).toBe(true);
    expect(state.docs.size).toBe(1);
    expect(j.binding.status).toBe('pending');
    expect(j.binding.linkedServiceName).toBeUndefined();
    expect(j.binding.reason).toContain('HTTP 403 (AuthorizationFailed)');
    expect(j.binding.sink.status).toBe('pending');
  });

  it.each([
    ['Key Vault reference', 'https://kv.vault.azure.net'],
    ['inline SecureString', ''],
  ])('never puts the secret in the response or the console (%s)', async (_label, vault) => {
    // ADF echoes the request body back. Fails if the raw error message is
    // returned or logged: in the inline case that body holds the secret.
    state.vaultUrl = vault;
    state.upsert.mockImplementation(async (name: string, spec: any) => {
      throw Object.assign(new Error(`upsert ${name} failed 400: ${JSON.stringify(spec)}`), { status: 400 });
    });
    const res = await create();
    const text = await res.text();
    expect(res.status).toBe(201);
    if (!vault) expect(JSON.stringify(state.upsert.mock.calls)).toContain(SECRET); // control: it did travel
    expect(text).not.toContain(SECRET);
    expect(output.join('\n')).toContain('HTTP 400'); // control: console output is captured
    expect(output.join('\n')).not.toContain(SECRET);
  });

  it('writes nothing to ADF when the override is set, and says so', async () => {
    // Fails (an upsert of any name) if the override is ignored or overwritten.
    process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE = 'hand_tuned_ls';
    const j = await (await create()).json();
    expect(j.binding).toMatchObject({ status: 'bound', source: 'override', linkedServiceName: 'hand_tuned_ls' });
    expect(j.binding.reason).toMatch(/did not create, change or check/);
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it('reports an unconfigured Data Factory as pending, not as an error', async () => {
    // Fails if ADF is called anyway, or the create is rejected.
    state.adfGate = { missing: 'LOOM_ADF_NAME' };
    const res = await create();
    const j = await res.json();
    expect(res.status).toBe(201);
    expect(j.binding.status).toBe('pending');
    expect(j.binding.reason).toContain('LOOM_ADF_NAME');
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it('names the missing coordinate when the connection cannot be bound', async () => {
    // Fails if a connection with no warehouse is reported bound.
    const j = await (await create({ warehouse: '' })).json();
    expect(j.binding.status).toBe('pending');
    expect(j.binding.reason).toContain('warehouse');
  });

  it('gives up waiting when Data Factory does not answer', async () => {
    // Without the bound this test times out: the upsert never settles.
    const j = await (await create({ warehouse: '' })).json();
    const doc = state.docs.get(`owner-1/${j.connection.id}`);
    doc.warehouse = 'WH';
    state.upsert.mockImplementation(() => new Promise(() => {}));
    const out = await bindSnowflakeConnection('owner-1', doc.id, { timeoutMs: 20 });
    expect(out.status).toBe('pending');
    expect(out.reason).toContain('outcome is not known');
    expect(out.sink?.status).toBe('pending');
  });

  it('waits at most half of the browser fetch budget', () => {
    // Fails for any cap above CLIENT_FETCH_TIMEOUT_MS / 2, e.g. the 20 s it had.
    expect(SNOWFLAKE_BIND_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SNOWFLAKE_BIND_TIMEOUT_MS).toBeLessThanOrEqual(CLIENT_FETCH_TIMEOUT_MS / 2);
  });

  it('answers 201 pending, before the browser gives up, when a binding call never settles', async () => {
    // Fails (no response yet) with a cap above half the browser budget or none;
    // fails on the reason if an unfinished binding is reported as a failed one.
    state.upsert.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      let res: Response | undefined;
      void Promise.resolve(create()).then((r: Response) => { res = r; });
      await vi.waitFor(() => expect(state.upsert).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(CLIENT_FETCH_TIMEOUT_MS / 2);
      expect(res?.status).toBe(201);
      const j = await res!.json();
      expect(state.docs.size).toBe(1);
      for (const b of [j.binding, j.binding.sink]) {
        expect(b.status).toBe('pending');
        expect(b.reason).toContain('did not finish within');
        expect(b.reason).toContain('outcome is not known');
        expect(b.reason).not.toMatch(/fail|was not created/i);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['entra-mi', 'connection-string'])(
    'does not report a "%s" connection as bound',
    async (authMethod) => {
      // Fails if it is `bound` (with credential `none` for entra-mi), or if a
      // linked service that cannot sign in is written.
      const j = await (await create({ authMethod })).json();
      expect(j.binding.status).toBe('pending');
      expect(j.binding.linkedServiceName).toBeUndefined();
      expect(j.binding.reason).toContain('cannot be used for a copy');
      expect(upsertedNames().filter((n) => n.startsWith('LS_Loom_'))).toEqual([]);
    },
  );

  it("does not bind another user's connection", async () => {
    // Fails if the lookup is not partitioned by the owner's oid.
    const j = await (await create()).json();
    state.upsert.mockClear();
    const out = await bindSnowflakeConnection('owner-2', j.connection.id);
    expect(out.status).toBe('pending');
    expect(upsertedNames().filter((n) => n.startsWith('LS_Loom_'))).toEqual([]);
  });
});

describe('the override stays empty in the shipped params', () => {
  const bicep = path.resolve(__dirname, '../../../../../../platform/fiab/bicep');
  const files = fs.readdirSync(path.join(bicep, 'params')).filter((f) => f.endsWith('.bicepparam'));

  it.each(files)('%s gives the Snowflake linked-service override no value', (file) => {
    // Fails on any `param loomMirrorSnowflakeLinkedService = <not ''>`, or on
    // the env var being set directly.
    const src = fs.readFileSync(path.join(bicep, 'params', file), 'utf8');
    const values = [...src.matchAll(/^\s*param\s+loomMirrorSnowflakeLinkedService\s*=\s*(.*?)\s*$/gm)].map((m) => m[1]);
    for (const v of values) expect(v).toBe("''");
    expect(src).not.toMatch(/name:\s*'LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE'/);
  });

  it('has param files to check, and the template default is empty', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const t of ['main.bicep', 'modules/admin-plane/main.bicep']) {
      expect(fs.readFileSync(path.join(bicep, t), 'utf8')).toMatch(/^param loomMirrorSnowflakeLinkedService string = ''/m);
    }
  });
});
