/**
 * The private (pull) route of the Snowflake copy-in.
 *
 * Real: the route, copy plan, copy engine, the pull driver, the reader client,
 * snowflake-reader (so the JWT is really signed) and the connections store.
 * Faked: session, Cosmos (with etags and IfMatch), Key Vault, ADF, the ADLS
 * helpers and the reader's HTTP answers.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const OID = 'user-oid';
const TID = 'tenant-tid';
const ADMIN2 = 'other-admin-oid';
const READER = 'http://loom-migrate.internal';
const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

const h = vi.hoisted(() => ({
  jobs: new Map<string, { json: string; etag: number }>(),
  /** Every version of a job document ever stored. */
  writes: [] as string[],
  connections: new Map<string, any>(),
  audit: [] as any[],
  events: [] as any[],
  session: { current: null as any },
  probe: { current: null as any },
  upsertPipeline: vi.fn(async () => ({})),
  sasFolders: [] as string[],
  replaceFails: 0,
  kvFails: false,
}));

vi.mock('@/lib/auth/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSession: () => h.session.current,
}));
vi.mock('@/lib/admin/runtime-flags', () => ({ runtimeFlag: async () => true }));
vi.mock('@/lib/admin/audit-stream', () => ({ emitAuditEvent: (e: any) => { h.events.push(e); } }));
vi.mock('@/lib/azure/adf-client', () => ({
  adfConfigGate: () => null,
  adfCdcConfigGate: () => null,
  upsertLinkedService: async () => ({}),
  upsertDataset: async () => ({}),
  upsertPipeline: h.upsertPipeline,
  runPipeline: async () => ({ runId: 'run-1' }),
  getLinkedService: async (name: string) => {
    if (name !== 'loom_mirror_staging_blob') return { properties: { type: 'SnowflakeV2' } };
    if (typeof h.probe.current === 'number') throw Object.assign(new Error('arm'), { status: h.probe.current });
    return { properties: { type: h.probe.current } };
  },
  listActivityRuns: async () => [],
}));
vi.mock('@/lib/azure/cosmos-client', () => {
  const put = (doc: any) => {
    const etag = (h.jobs.get(doc.id)?.etag ?? 0) + 1;
    const json = JSON.stringify(doc);
    h.jobs.set(doc.id, { json, etag });
    h.writes.push(json);
  };
  return {
    auditLogContainer: async () => ({ items: { create: async (row: any) => { h.audit.push(row); return {}; } } }),
    migrationCopyJobsContainer: async () => ({
      items: { upsert: async (d: any) => { put(d); return { resource: d }; } },
      item: (id: string, pk: string) => ({
        read: async () => {
          const row = h.jobs.get(id);
          const doc = row ? JSON.parse(row.json) : undefined;
          return { resource: doc && doc.tenantId === pk ? { ...doc, _etag: String(row!.etag) } : undefined };
        },
        replace: async (d: any, o?: any) => {
          if (h.replaceFails > 0) { h.replaceFails -= 1; throw Object.assign(new Error('cosmos down'), { code: 503 }); }
          if (o?.accessCondition?.condition !== String(h.jobs.get(id)?.etag)) {
            throw Object.assign(new Error('precondition'), { code: 412 });
          }
          put(d);
          return { resource: d };
        },
      }),
    }),
    connectionsContainer: async () => ({
      item: (id: string, pk: string) => ({ read: async () => ({ resource: h.connections.get(`${pk}/${id}`) }) }),
    }),
  };
});
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  vaultUrl: () => 'https://kv.vault.azure.net',
  getKeyVaultSecretValue: async () => {
    if (h.kvFails) throw new Error('Key Vault answered 503');
    return PEM;
  },
}));
vi.mock('@/lib/azure/adls-client', () => ({
  getAccountName: () => 'stloomtest',
  pathToHttpsUrl: (c: string, p: string) => `https://stloomtest.dfs.core.windows.net/${c}/${p}`,
  generateDirectoryWriteSas: async (_c: string, folder: string) => {
    h.sasFolders.push(folder);
    return { sas: `sv=2025-01-05&sr=d&sp=cw&sig=NOTAREALSIG${h.sasFolders.length}x`, expiresAt: '' };
  },
}));

import { GET, POST } from '@/app/api/migrate/copy/route';
import { claimPullJob, drivePullJob, PULL_LEASE_MS } from '@/lib/migrate/copy-pull';

const CONN = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444', tenantId: OID, name: 'Sales', type: 'snowflake',
  authMethod: 'key-pair', host: 'myorg-acct1', database: 'analytics', warehouse: 'WH', username: 'loom',
  secretRef: 'loom-conn-x',
};
const table = (name: string) => ({
  sourceType: 'snowflake', sourceKind: 'relational-table', name, schema: 'SALES', database: 'ANALYTICS',
  loomItemType: 'lakehouse', effort: 'needs-review',
});
const REPORT = (...names: string[]) => ({ sourceType: 'snowflake', objects: names.map(table) });

/* ── the fake reader ───────────────────────────────────────────────────── */

const requests: any[] = [];
let answer: (req: any, n: number) => unknown;
const done = (rows: number, extra: Record<string, unknown> = {}) =>
  ({ ok: true, state: 'done', cursor: null, rows, totalRows: rows, files: 1, notes: [], ...extra });
const running = (cursor: unknown, rows = 1) =>
  ({ ok: true, state: 'running', cursor, rows, totalRows: 10, files: 1, notes: [] });
const refused = (code: string, error = `refused: ${code}`) => ({ ok: false, code, error });

const logs: string[] = [];
const ENV = { ...process.env };

const admin = (oid = OID) => ({ claims: { oid, tid: TID, upn: `${oid}@contoso.com` }, exp: Date.now() / 1000 + 3600 });

beforeEach(() => {
  h.jobs.clear(); h.writes.length = 0; h.audit.length = 0; h.events.length = 0; h.sasFolders.length = 0;
  h.replaceFails = 0; h.kvFails = false;
  h.upsertPipeline.mockClear();
  h.connections.clear();
  h.connections.set(`${OID}/${CONN.id}`, { ...CONN });
  h.probe.current = 404;
  h.session.current = admin();
  requests.length = 0; logs.length = 0;
  answer = () => done(3);
  process.env.LOOM_TENANT_ADMIN_OID = OID;
  process.env.LOOM_BRONZE_URL = 'https://stloomtest.dfs.core.windows.net/bronze';
  process.env.LOOM_MIGRATE_URL = READER;
  delete process.env.LOOM_CLOUD;
  delete process.env.AZURE_CLOUD;
  delete process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_ADLS_LINKED_SERVICE;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    if (url !== `${READER}/copy`) throw new Error(`unexpected fetch ${url}`);
    const body = JSON.parse(init.body);
    requests.push(body);
    const out = await answer(body, requests.length);
    return new Response(JSON.stringify(out), { status: (out as any).ok ? 200 : 400 });
  }));
  for (const level of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
  }
});
afterEach(() => { process.env = { ...ENV }; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const call = async (method: 'GET' | 'POST', body?: unknown, id?: string) => {
  const url = `http://local/api/migrate/copy${id ? `?migrationId=${id}` : ''}`;
  const req = new Request(url, {
    method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  }) as any;
  req.nextUrl = new URL(url);
  const res = await (method === 'GET' ? GET : POST)(req, { params: Promise.resolve({}) } as any);
  return { status: res.status, json: (await res.json()) as any };
};
const start = (report: unknown = REPORT('ORDERS'), extra: Record<string, unknown> = { connectionId: CONN.id }) =>
  call('POST', { action: 'start', report, migrationId: 'mig1', ...extra });
const stored = () => JSON.parse(h.jobs.get('copy:mig1')!.json);
const settled = () => vi.waitFor(() => { expect(stored().status).not.toBe('running'); });
const finishAudits = () => h.audit.filter((r) => r.action === 'migrate.copy.finish');
const never = () => new Promise<never>(() => {});

/** A running pull job as a killed replica leaves it. */
function seed(over: { lease?: string; cursor?: unknown; holder?: string } = {}) {
  const doc = {
    id: 'copy:mig1', tenantId: TID, docType: 'migration-copy-job', migrationId: 'mig1', sourceType: 'snowflake',
    status: 'running', route: 'pull', startedBy: `${OID}@contoso.com`, startedAt: '', updatedAt: '', schemaVersion: 1,
    totals: { objects: 1, succeeded: 0, failed: 0, rows: 4 },
    pull: {
      connectionId: CONN.id, ownerOid: OID,
      lease: { holder: over.holder ?? 'dead', expiresAt: over.lease ?? new Date(Date.now() - 1000).toISOString() },
    },
    objects: [{
      source: 'ANALYTICS.SALES.ORDERS', targetTable: 'orders', targetKind: 'lakehouse', status: 'running', rows: 4,
      activityName: '',
      pull: {
        database: 'ANALYTICS', schema: 'SALES', table: 'ORDERS', segment: 'ANALYTICS.SALES.ORDERS',
        folder: 'migrations/mig1/ANALYTICS.SALES.ORDERS/run-abc', cursor: over.cursor ?? { at: 'SAVEDCURSOR' },
      },
    }],
  };
  h.jobs.set(doc.id, { json: JSON.stringify(doc), etag: 1 });
}

describe('which route the copy takes', () => {
  it('pulls when the staging linked service is absent, and authors nothing in Data Factory', async () => {
    const res = await start();
    expect(res.json.job.route).toBe('pull');
    await settled();
    expect(requests).toHaveLength(1);
    expect(h.upsertPipeline).not.toHaveBeenCalled();
  });

  it('keeps the Data Factory copy when staging exists', async () => {
    h.probe.current = 'AzureBlobStorage';
    const res = await start();
    expect(res.json.job).toMatchObject({ adfRunId: 'run-1', status: 'running' });
    expect(res.json.job.route).toBeUndefined();
    expect(h.upsertPipeline).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);
  });

  it.each([
    [403, 'staging-linked-service-unreadable'],
    ['AzureBlobFS', 'staging-linked-service-wrong-type'],
  ])('keeps the gate when the probe says %s', async (probe, missing) => {
    h.probe.current = probe;
    const res = await start();
    expect(res.json.gate.missing).toEqual([missing]);
    expect(h.jobs.size).toBe(0);
    expect(requests).toEqual([]);
  });

  it('tells a password connection to use a key pair', async () => {
    h.connections.set(`${OID}/${CONN.id}`, { ...CONN, authMethod: 'sql-password' });
    const res = await start();
    expect(res.json.gate.remediation).toMatch(/key pair/);
    expect(res.json.gate.fixItHref).toBe('/connections');
    expect(h.jobs.size).toBe(0);
  });

  it("does not open another person's connection", async () => {
    h.connections.clear();
    h.connections.set(`${ADMIN2}/${CONN.id}`, { ...CONN, tenantId: ADMIN2 });
    const res = await start();
    expect(res.json.gate.remediation).toMatch(/not found among yours/);
    expect(h.jobs.size).toBe(0);
  });

  it('gates, truthfully, with no saved connection', async () => {
    const res = await start(REPORT('ORDERS'), {});
    expect(res.json.gate.remediation).toMatch(/Pick a Snowflake connection/);
    expect(res.json.gate.remediation).not.toMatch(/Data Factory linked service/);
    expect(h.jobs.size).toBe(0);
  });

  it('gates when the reader is not deployed', async () => {
    delete process.env.LOOM_MIGRATE_URL;
    const res = await start();
    expect(res.json.gate.missing).toEqual(['LOOM_MIGRATE_URL']);
    expect(h.jobs.size).toBe(0);
  });
});

describe('the reader contract', () => {
  it('sends the documented body and returns a running job before the first step ends', async () => {
    answer = never;
    const res = await start();
    expect(res.json.job.status).toBe('running');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const sent = requests[0];
    expect(Object.keys(sent).sort()).toEqual(['connection', 'cursor', 'sink', 'source']);
    expect(Object.keys(sent.connection).sort()).toEqual(['host', 'token', 'tokenType', 'warehouse']);
    expect(sent.connection.tokenType).toBe('KEYPAIR_JWT');
    expect(sent.source).toEqual({ database: 'ANALYTICS', schema: 'SALES', table: 'ORDERS' });
    expect(sent.cursor).toBeNull();
    expect(sent.sink.sas).not.toMatch(/^\?/);
    expect(sent.sink.folderUrl).toMatch(
      /^https:\/\/stloomtest\.blob\.core\.windows\.net\/bronze\/migrations\/mig1\/ANALYTICS\.SALES\.ORDERS\/run-[0-9a-f]{16}$/,
    );
    // The SAS is for exactly the folder that is sent.
    expect(sent.sink.folderUrl.endsWith(`/bronze/${h.sasFolders[0]}`)).toBe(true);
    // The Delta step reads the same run folder.
    expect(res.json.job.objects[0].landingPath).toBe(
      `https://stloomtest.dfs.core.windows.net/bronze/${h.sasFolders[0]}/`,
    );
  });

  it('uses the Government blob host in GCC-High', async () => {
    process.env.LOOM_CLOUD = 'GCC-High';
    await start();
    await settled();
    expect(new URL(requests[0].sink.folderUrl).host).toBe('stloomtest.blob.core.usgovcloudapi.net');
  });

  it('keeps "orders" and ORDERS in separate folders, and a rerun in a new one', async () => {
    const report = REPORT('ORDERS', 'orders', 'my/tab le');
    await start(report);
    await settled();
    await start(report);
    await vi.waitFor(() => expect(requests).toHaveLength(6));
    await settled();
    expect(new Set(h.sasFolders).size).toBe(6);
    // A slash in a table name must not add a directory level.
    expect(h.sasFolders[2].split('/')).toHaveLength(4);
  });

  it('sends the cursor back unchanged, mints a new SAS per step, and records one finish event', async () => {
    const cursor = { statementHandle: 'SAVEDCURSOR', partition: 1 };
    answer = (_r, n) => (n === 1 ? running(cursor) : done(10, { notes: ['AMOUNT: NUMBER(38,0) narrowed'] }));
    await start();
    await settled();
    expect(requests[1].cursor).toEqual(cursor);
    expect(requests[1].sink.sas).not.toBe(requests[0].sink.sas);
    expect(stored().objects[0]).toMatchObject({ status: 'succeeded', rows: 10, notes: ['AMOUNT: NUMBER(38,0) narrowed'] });
    expect(stored().pull.lease).toBeUndefined();
    await vi.waitFor(() => expect(finishAudits()).toHaveLength(1));
    expect(finishAudits()[0]).toMatchObject({ outcome: 'success', succeeded: 1, rows: 10 });
  });

  it('does not report done when fewer rows were written than Snowflake counted', async () => {
    answer = () => done(9, { totalRows: 10 });
    await start();
    await settled();
    expect(stored().objects[0].status).toBe('failed');
    expect(stored().status).toBe('failed');
  });
});

describe('secrets', () => {
  it('keeps the SAS, JWT, cursor and lease out of responses, audit rows and logs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    answer = async (req, n) => {
      if (n === 1) return running({ c: 'SAVEDCURSOR' });
      await gate;
      // A reader that echoes what it was given.
      return refused('sink_rejected', `PUT ${req.sink.folderUrl}?${req.sink.sas} with ${req.connection.token} failed`);
    };
    const responses = [await start()];
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    responses.push(await call('GET', undefined, 'mig1'), await call('POST', { action: 'status', migrationId: 'mig1' }));
    release();
    await settled();
    responses.push(await call('GET', undefined, 'mig1'));

    const jwt = requests[0].connection.token as string;
    expect(jwt.split('.')).toHaveLength(3);
    const secrets = [jwt, requests[1].connection.token, 'NOTAREALSIG'];
    const outward = JSON.stringify([responses, h.audit, h.events]) + logs.join('\n');
    const kept = h.writes.join('\n');
    for (const s of secrets) {
      expect(outward).not.toContain(s);
      expect(kept).not.toContain(s);
    }
    expect(outward).not.toContain('SAVEDCURSOR');
    expect(outward).not.toMatch(/"lease"|"cursor"|"ownerOid"|"pull":\{/);
    // Positive control: the cursor and the lease really were stored, and the error was kept, redacted.
    expect(kept).toContain('SAVEDCURSOR');
    expect(kept).toContain('"lease"');
    expect(stored().objects[0].note).toMatch(/\[redacted\].*\(sink_rejected\)/);
    // The finish event carries counts, never the source's error text.
    await vi.waitFor(() => expect(finishAudits()).toHaveLength(1));
    expect(JSON.stringify(finishAudits())).not.toContain('PUT ');
  });

  it('does not save a cursor that holds the token', async () => {
    answer = (req, n) => (n === 1 ? running({ echoed: req.connection.token }) : done(3));
    await start();
    await settled();
    expect(h.writes.join('\n')).not.toContain(requests[0].connection.token);
    expect(stored().objects[0].status).toBe('failed');
  });
});

describe('errors and retries', () => {
  const drive = async (sleeps: number[]) => drivePullJob(TID, 'mig1', 'me', { sleep: async (ms) => { sleeps.push(ms); } });

  it('tries a retryable code three times with backoff, then fails the table', async () => {
    seed({ holder: 'me' });
    answer = () => refused('rate_limited', 'slow down');
    const sleeps: number[] = [];
    await drive(sleeps);
    expect(requests).toHaveLength(3);
    expect(sleeps).toEqual([2000, 5000]);
    expect(requests.map((r) => r.cursor)).toEqual([{ at: 'SAVEDCURSOR' }, { at: 'SAVEDCURSOR' }, { at: 'SAVEDCURSOR' }]);
    expect(stored().objects[0]).toMatchObject({ status: 'failed', note: 'slow down (rate_limited)' });
  });

  it('does not retry any other code', async () => {
    seed({ holder: 'me' });
    answer = () => refused('table_changed');
    const sleeps: number[] = [];
    await drive(sleeps);
    expect(requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(stored().status).toBe('failed');
  });

  it('treats an unreachable reader, or an unreadable key vault, as retryable and then ends', async () => {
    seed({ holder: 'me' });
    answer = () => { throw new Error('ECONNRESET'); };
    await drive([]);
    expect(requests).toHaveLength(3);
    expect(stored().status).toBe('failed');

    seed({ holder: 'me' });
    h.kvFails = true;
    const sleeps: number[] = [];
    await drive(sleeps);
    expect(sleeps).toEqual([2000, 5000]);
    expect(stored().status).toBe('failed');
  });

  it('counts tries per step, not per table', async () => {
    seed({ holder: 'me' });
    const script = [refused('deadline'), refused('deadline'), running({ at: 2 }), refused('deadline'),
      refused('still_running'), done(10)];
    answer = (_r, n) => script[n - 1];
    await drive([]);
    expect(stored().objects[0].status).toBe('succeeded');
  });

  it('restarts an expired result once, from the beginning, in a new folder', async () => {
    seed({ holder: 'me' });
    answer = () => refused('result_expired');
    await drive([]);
    expect(requests).toHaveLength(2);
    expect(requests[1].cursor).toBeNull();
    expect(h.sasFolders[1]).not.toBe(h.sasFolders[0]);
    expect(h.sasFolders[1]).toMatch(/^migrations\/mig1\/ANALYTICS\.SALES\.ORDERS\/run-/);
    expect(stored().objects[0].landingPath).toContain(h.sasFolders[1]);
    expect(stored().objects[0].status).toBe('failed');
  });

  it('copies the next table after one fails', async () => {
    answer = (req) => (req.source.table === 'BIG' ? refused('table_too_large') : done(3));
    await start(REPORT('BIG', 'SMALL'));
    await settled();
    expect(stored().objects.map((o: any) => o.status)).toEqual(['failed', 'succeeded']);
    expect(stored().status).toBe('partial');
    await vi.waitFor(() => expect(finishAudits()[0]).toMatchObject({ outcome: 'failure', failed: 1 }));
  });

  it('leaves a resumable job, with an expiring lease, when saving fails', async () => {
    seed({ holder: 'me' });
    h.replaceFails = 1;
    await expect(drive([])).rejects.toThrow('cosmos down');
    expect(stored().status).toBe('running');
    expect(Date.parse(stored().pull.lease.expiresAt)).toBeLessThanOrEqual(Date.now() + PULL_LEASE_MS);
  });
});

describe('the lease and resume', () => {
  it('gives an expired lease to exactly one of two claimants', async () => {
    seed();
    const won = await Promise.all([claimPullJob(TID, 'mig1', 'a'), claimPullJob(TID, 'mig1', 'b')]);
    expect(won.filter(Boolean)).toHaveLength(1);
    expect(stored().pull.lease.holder).toBe(won[0] ? 'a' : 'b');
  });

  it('starts one driver when two status reads race', async () => {
    seed();
    answer = never;
    await Promise.all([call('GET', undefined, 'mig1'), call('GET', undefined, 'mig1')]);
    await new Promise((r) => setTimeout(r, 50));
    expect(requests).toHaveLength(1);
  });

  it('discards the result of a driver that lost its lease', async () => {
    seed({ holder: 'a' });
    answer = () => {
      // Another replica takes over while this step is in flight.
      const doc = stored();
      doc.pull.lease = { holder: 'b', expiresAt: new Date(Date.now() + PULL_LEASE_MS).toISOString() };
      h.jobs.set(doc.id, { json: JSON.stringify(doc), etag: 99 });
      return done(10);
    };
    await drivePullJob(TID, 'mig1', 'a');
    expect(requests).toHaveLength(1);
    expect(stored().objects[0]).toMatchObject({ status: 'running', rows: 4 });
    expect(stored().pull.lease.holder).toBe('b');
  });

  it('resumes from the saved cursor, in the same folder, for the person who started it', async () => {
    seed();
    const res = await call('GET', undefined, 'mig1');
    expect(res.json.job.paused).toBeUndefined();
    await settled();
    expect(requests[0].cursor).toEqual({ at: 'SAVEDCURSOR' });
    expect(requests[0].sink.folderUrl).toMatch(/\/run-abc$/);
    expect(stored().status).toBe('succeeded');
  });

  it('does not resume for another admin, and says why', async () => {
    seed();
    h.session.current = admin(ADMIN2);
    process.env.LOOM_TENANT_ADMIN_OID = ADMIN2;
    // A connection of the same id in the other admin's own partition must not be used.
    h.connections.set(`${ADMIN2}/${CONN.id}`, { ...CONN, tenantId: ADMIN2 });
    const res = await call('GET', undefined, 'mig1');
    expect(res.json.job.paused).toMatch(/paused.*user-oid@contoso\.com/);
    expect(res.json.job.status).toBe('running');
    await new Promise((r) => setTimeout(r, 50));
    expect(requests).toEqual([]);
    expect(stored().pull.lease.holder).toBe('dead');
  });

  it('leaves a job alone while its lease is live', async () => {
    seed({ lease: new Date(Date.now() + 60_000).toISOString() });
    const res = await call('GET', undefined, 'mig1');
    expect(res.json.job.paused).toBeUndefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(requests).toEqual([]);
  });

  it('still reads a job document written before the pull route existed', async () => {
    const old = {
      id: 'copy:mig1', tenantId: TID, docType: 'migration-copy-job', migrationId: 'mig1', adfRunId: 'run-9',
      status: 'running', schemaVersion: 1, totals: { objects: 1, succeeded: 0, failed: 0, rows: 0 },
      objects: [{ source: 'A.B.C', targetTable: 'c', targetKind: 'lakehouse', status: 'running', rows: null, activityName: 'Copy_c' }],
    };
    h.jobs.set(old.id, { json: JSON.stringify(old), etag: 1 });
    const res = await call('GET', undefined, 'mig1');
    expect(res.json.job).toMatchObject({ adfRunId: 'run-9', objects: old.objects });
    expect(requests).toEqual([]);
  });
});
