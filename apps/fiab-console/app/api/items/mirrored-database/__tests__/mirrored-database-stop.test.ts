/**
 * Stop for `mirrored-database`, on BOTH routes (/lifecycle and /state).
 *
 * A Snowflake mirror re-runs on a Data Factory trigger. Stop used to save
 * `Stopped` without touching it, so the copy kept running.
 *
 * Azure is faked at the client seam only (`adf-client`, Cosmos, ADLS,
 * connections store). The routes, `mirror-stop`, the disarm in
 * `mirror-adf-copy`, the engine and the authorization ladder run for real; the
 * one stubbed authorization input is who the caller is on the workspace.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

/** Every ADF call, in order, with the resource name. */
const adfCalls: string[] = [];
/** The factory's trigger, or null when none exists. */
let trigger: { runtimeState: string } | null = null;
const failure = (label: string, status: number) =>
  Object.assign(new Error(`${label} failed ${status}: fake`), { status });

const adf = vi.hoisted(() => ({}) as Record<string, import('vitest').Mock<(...a: any[]) => any>>);
vi.mock('@/lib/azure/adf-client', () => {
  const names = [
    'upsertAdfCdc', 'startAdfCdc', 'statusAdfCdc', 'upsertDataset', 'upsertPipeline', 'runPipeline',
    'upsertTrigger', 'startTrigger', 'stopTrigger', 'getPipeline', 'getTrigger', 'upsertLinkedService',
    'getLinkedService', 'getPipelineRun', 'listActivityRuns', 'listPipelineRuns', 'getDefaultFactory',
  ];
  for (const n of names) adf[n] = vi.fn();
  return {
    ...Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => adf[n](...a)])),
    adfConfigGate: () => (process.env.LOOM_ADF_NAME ? null : { missing: 'LOOM_ADF_NAME' }),
    adfCdcConfigGate: () => (process.env.LOOM_ADF_NAME ? null : { missing: 'LOOM_ADF_NAME' }),
  };
});

vi.mock('@azure/identity', () => {
  class Cred { async getToken() { return { token: 'tk', expiresOnTimestamp: Date.now() + 3600_000 }; } }
  return { DefaultAzureCredential: Cred, ManagedIdentityCredential: Cred, ChainedTokenCredential: Cred };
});
vi.mock('@/lib/azure/connections-store', () => ({
  loadConnection: vi.fn(async () => ({
    id: 'C1', tenantId: 'oid-caller', name: 'demo snowflake', type: 'snowflake', authMethod: 'entra-mi',
    host: 'fakeorg-fakeacct999', database: 'SALES_DB', warehouse: 'WH', role: 'R', username: 'U',
    secretRef: 'fake-ref', createdAt: '', updatedAt: '',
  })),
}));
vi.mock('@/lib/azure/kv-secrets-client', () => ({
  vaultUrl: () => 'https://kv.example.test',
  getKeyVaultSecretValue: vi.fn(async () => { throw new Error('tests must never resolve a secret value'); }),
}));
vi.mock('@/lib/azure/adls-client', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAccountName: () => 'acct',
  pathToHttpsUrl: (c: string, p: string) => `https://acct.dfs.core.windows.net/${c}/${p}`,
  listPaths: vi.fn(async () => []),
  uploadFile: vi.fn(async () => {}),
}));

const getSession = vi.fn();
vi.mock('@/lib/auth/session', () => ({
  getSession: () => getSession(),
  tenantScopeId: (s: any) => s?.claims?.tid || s?.claims?.oid,
}));
const resolveWorkspaceAccessByOid = vi.fn();
vi.mock('@/lib/auth/workspace-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/workspace-access')>()),
  resolveWorkspaceAccessByOid: (...a: unknown[]) => resolveWorkspaceAccessByOid(...a),
}));

let doc: any;
/** `mirroringStatus` of every document handed to Cosmos `replace()`. */
const saved: string[] = [];
vi.mock('@/lib/azure/cosmos-client', () => ({
  itemsContainer: async () => ({
    items: { query: () => ({ fetchAll: async () => ({ resources: [{ workspaceId: 'ws-1' }] }) }) },
    item: () => ({
      read: async () => ({ resource: structuredClone(doc) }),
      replace: async (next: any) => { doc = structuredClone(next); saved.push(next.state.mirroringStatus); },
    }),
  }),
}));

import { POST as lifecyclePOST } from '../[id]/lifecycle/route';
import { POST as statePOST } from '../[id]/state/route';
import { STOP_CONFIRM, STOP_TELEMETRY_CAP_MS } from '@/lib/azure/mirror-stop';
import { disarmExistingCopyPipeline } from '@/lib/azure/mirror-adf-copy';
import { CLIENT_FETCH_TIMEOUT_MS } from '@/lib/client-fetch';

const ID = 'abcd1234-ef';
const TRIGGER = 'loom_copy_abcd1234_trg';

const snowflake = (over: Record<string, unknown> = {}) => ({
  sourceType: 'Snowflake', server: 'fakeorg-fakeacct999', database: 'SALES_DB', connectionId: 'C1',
  tables: [{ schema: 'PUBLIC', table: 'ORDERS' }], mirroringStatus: 'Running', ...over,
});
const setState = (state: Record<string, unknown>) => {
  doc = { id: ID, workspaceId: 'ws-1', itemType: 'mirrored-database', displayName: 'Sales', state };
};

const savedEnv = { ...process.env };
beforeEach(() => {
  adfCalls.length = 0;
  saved.length = 0;
  trigger = { runtimeState: 'Started' };
  setState(snowflake());
  getSession.mockReturnValue({ user: 'u', claims: { oid: 'oid-caller', tid: 'tid-1', upn: 'u@example.test' } });
  resolveWorkspaceAccessByOid.mockResolvedValue({ workspace: { id: 'ws-1' }, role: 'Owner', via: 'owner', canWrite: true });
  delete process.env.LOOM_TENANT_ADMIN_OID;
  delete process.env.LOOM_TENANT_ADMIN_GROUP_ID;
  process.env.LOOM_ADF_NAME = 'adf-loom';
  process.env.LOOM_BRONZE_URL = 'https://acct.dfs.core.windows.net/bronze';
  process.env.LOOM_MIRROR_ADLS_LINKED_SERVICE = 'ls-adls';
  process.env.LOOM_MIRROR_STAGING_BLOB_LINKED_SERVICE = 'ls-stage-blob';
  delete process.env.LOOM_MIRROR_STAGING_ACCOUNT;
  delete process.env.LOOM_MIRROR_SNOWFLAKE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_SOURCE_LINKED_SERVICE;
  delete process.env.LOOM_MIRROR_COPY_CADENCE;

  const impl: Record<string, (...a: any[]) => Promise<unknown>> = {
    getTrigger: async (n) => {
      if (!trigger) throw failure(`getTrigger(${n})`, 404);
      return { name: n, properties: { ...trigger } };
    },
    stopTrigger: async () => { trigger = { runtimeState: 'Stopped' }; },
    upsertTrigger: async () => { trigger = { runtimeState: 'Stopped' }; return {}; },
    startTrigger: async () => { trigger = { runtimeState: 'Started' }; },
    getDefaultFactory: async () => ({ name: 'adf-loom' }),
    getPipeline: async (n) => { throw failure(`getPipeline(${n})`, 404); },
    getLinkedService: async (n) => ({
      name: n, properties: { type: n === 'ls-stage-blob' ? 'AzureBlobStorage' : 'SnowflakeV2' },
    }),
    upsertLinkedService: async (n) => ({ name: n, properties: { type: 'SnowflakeV2' } }),
    upsertDataset: async (n) => ({ name: n }),
    upsertPipeline: async (n) => ({ name: n }),
    runPipeline: async () => ({ runId: 'run-1' }),
    getPipelineRun: async () => ({ runId: 'run-1', pipelineName: 'p', status: 'Succeeded' }),
    listActivityRuns: async () => [],
    listPipelineRuns: async () => [],
  };
  for (const [n, fn] of Object.entries(adf)) {
    fn.mockReset();
    fn.mockImplementation(async (...a: any[]) => {
      adfCalls.push(`${n}:${typeof a[0] === 'string' ? a[0] : ''}`);
      return impl[n]?.(...a);
    });
  }
});
afterEach(() => { process.env = { ...savedEnv }; });

const ROUTES = [
  ['lifecycle', lifecyclePOST],
  ['state', statePOST],
] as const;

async function call(route: (typeof ROUTES)[number], action: string) {
  const req = new NextRequest(`http://localhost/api/items/mirrored-database/${ID}/${route[0]}?workspaceId=ws-1`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
  });
  const res = await route[1](req, { params: Promise.resolve({ id: ID }) } as any);
  return { status: res.status, body: await res.json() };
}

describe.each(ROUTES)('Stop via /%s', (...route) => {
  it('stops a running Snowflake trigger, then saves Stopped', async () => {
    let savedAtStop: number | undefined;
    adf.stopTrigger.mockImplementation(async (n: string) => {
      adfCalls.push(`stopTrigger:${n}`);
      savedAtStop = saved.length;
      trigger = { runtimeState: 'Stopped' };
    });
    const r = await call(route, 'stop');
    // Fails if no stop is issued (the original defect).
    expect(adfCalls).toContain(`stopTrigger:${TRIGGER}`);
    // Fails (1) if Stopped is saved before the trigger stop.
    expect(savedAtStop).toBe(0);
    expect(saved).toEqual(['Stopped']);
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    // Fails if the note stops disclosing an in-flight run.
    expect(r.body.note).toContain('schedule was stopped');
    expect(r.body.note).toContain('already started is not cancelled and may still finish');
  });

  it.each([
    ['ADF refuses the stop', () => adf.stopTrigger.mockRejectedValue(failure('stopTrigger', 403))],
    ['the trigger can be neither read nor stopped', () => {
      adf.getTrigger.mockRejectedValue(failure('getTrigger', 500));
      adf.stopTrigger.mockRejectedValue(failure('stopTrigger', 500));
    }],
  ])('does not save Stopped when %s', async (_why, arrange) => {
    arrange();
    const r = await call(route, 'stop');
    // Each fails if a failed or unknown outcome is treated as stopped.
    expect(saved).toEqual([]);
    expect(doc.state.mirroringStatus).toBe('Running');
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('Stop did not complete');
    expect(r.body.error).toContain(TRIGGER);
    // The editor treats a `status` key on a failure as "accepted".
    expect(r.body.status).toBeUndefined();
  });

  it('does not save Stopped when no factory is configured to check', async () => {
    delete process.env.LOOM_ADF_NAME;
    const r = await call(route, 'stop');
    // Fails if `not-checked` is treated as "no trigger".
    expect(saved).toEqual([]);
    expect(r.status).toBe(503);
    expect(r.body.error).toContain('LOOM_ADF_NAME');
  });

  it('succeeds when there was never a trigger', async () => {
    trigger = null;
    const r = await call(route, 'stop');
    // Fails if a 404 is treated as a failed stop.
    expect(r.status).toBe(200);
    expect(saved).toEqual(['Stopped']);
    expect(r.body.note).toContain('It has no Data Factory schedule');
    expect(adfCalls.filter((c) => c.startsWith('stopTrigger'))).toEqual([]);
  });

  it('still stops the schedule after the source type was edited away from Snowflake', async () => {
    setState(snowflake({ sourceType: 'AzureSqlDatabase', lastRun: { engine: 'adf-copy' } }));
    await call(route, 'stop');
    // Fails if only the current source type is consulted.
    expect(adfCalls).toContain(`stopTrigger:${TRIGGER}`);
  });

  it.each([
    ['a caller with no role', null],
    ['a read-only Viewer', { workspace: { id: 'ws-1' }, role: 'Viewer', via: 'acl', canWrite: false }],
  ])('makes no Data Factory call for %s', async (_who, access) => {
    resolveWorkspaceAccessByOid.mockResolvedValue(access);
    const r = await call(route, 'stop');
    // Fails if the disarm runs before, or without, the write-scoped check.
    expect(r.status).toBe(404);
    expect(adfCalls).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('makes no Data Factory write for a non-Snowflake mirror', async () => {
    setState(snowflake({ sourceType: 'AzureSqlDatabase' }));
    const r = await call(route, 'stop');
    // Fails if every source type is disarmed. (/lifecycle's own run telemetry
    // is a read, listPipelineRuns, and is excluded.)
    expect(adfCalls.filter((c) => !c.startsWith('listPipelineRuns'))).toEqual([]);
    expect(saved).toEqual(['Stopped']);
    expect(r.body.note).toContain('New source changes are not replicated while stopped.');
  });

  it('does not claim replication ended for a change-data-capture mirror', async () => {
    setState(snowflake({ sourceType: 'AzureSqlDatabase', lastRun: { engine: 'adf-cdc', cdcName: 'fake_cdc' } }));
    const r = await call(route, 'stop');
    // Fails if the generic "not replicated" sentence is sent for ADF CDC.
    expect(r.body.note).toContain('does not stop Data Factory change data capture');
    expect(r.body.note).toContain('fake_cdc');
    expect(r.body.note).not.toContain('not replicated');
  });

  it('turns the schedule back on at the next Start', async () => {
    await call(route, 'stop');
    expect(trigger).toEqual({ runtimeState: 'Stopped' });
    const r = await call(route, 'start');
    // Fails if Start leaves the stopped trigger stopped.
    expect(r.body.ok).toBe(true);
    expect(adfCalls).toContain(`startTrigger:${TRIGGER}`);
    expect(trigger).toEqual({ runtimeState: 'Started' });
    expect(doc.state.mirroringStatus).toBe('Running');
  });
});

const never = () => new Promise<never>(() => {});

/** Drive the fake clock until the route answers; `ms` is the fake time it took. */
async function timed(route: (typeof ROUTES)[number]) {
  const began = Date.now();
  let done: Awaited<ReturnType<typeof call>> | undefined;
  let ms = 0;
  const pending = call(route, 'stop').then((r) => { done = r; ms = Date.now() - began; });
  while (!done && Date.now() - began < CLIENT_FETCH_TIMEOUT_MS * 3) await vi.advanceTimersByTimeAsync(250);
  expect(done, 'the route never answered').toBeDefined();
  await pending;
  return { ...done!, ms };
}

/** Answered with this much of the browser's limit to spare. */
const MARGIN_MS = 4_000;

describe('the Stop time limits', () => {
  it('fit inside the browser fetch limit', () => {
    // Fails if either bound is raised, or the browser limit lowered, until they
    // no longer leave the margin.
    expect(STOP_CONFIRM.finishWithinMs + STOP_TELEMETRY_CAP_MS).toBeLessThanOrEqual(CLIENT_FETCH_TIMEOUT_MS - MARGIN_MS);
    expect(STOP_CONFIRM.confirmWithinMs).toBeLessThan(STOP_CONFIRM.finishWithinMs);
  });
});

describe.each(ROUTES)('Stop confirmation via /%s', (...route) => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const notConfirmed = (r: { status: number; body: any }) => {
    expect(saved).toEqual([]);
    expect(doc.state.mirroringStatus).toBe('Running');
    expect(r.status).toBe(502);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toContain('Stop did not complete');
    expect(r.body.error).toContain('a stop was requested');
    expect(r.body.error).toContain('not confirmed');
    expect(r.body.status).toBeUndefined();
  };

  // `stopTrigger` resolves the same way for a 200 and a 202, so one fake covers
  // both: the request is accepted and the trigger is left Started.
  it('does not save Stopped when the stop is accepted (200 or 202) and the trigger stays Started', async () => {
    adf.stopTrigger.mockImplementation(async () => {});
    const r = await timed(route);
    // Fails if an accepted request is saved as Stopped.
    notConfirmed(r);
    expect(r.body.error).toContain('it still read Started');
    expect(r.ms).toBeLessThanOrEqual(CLIENT_FETCH_TIMEOUT_MS - MARGIN_MS);
  });

  it('succeeds when the trigger reads Stopped only on a later read', async () => {
    let reads = 0;
    adf.stopTrigger.mockImplementation(async () => {});
    adf.getTrigger.mockImplementation(async () => ({ properties: { runtimeState: ++reads < 4 ? 'Started' : 'Stopped' } }));
    const r = await timed(route);
    // Fails if only one read-back is made.
    expect(r.status).toBe(200);
    expect(saved).toEqual(['Stopped']);
    expect(reads).toBe(4);
  });

  it.each([
    ['errors', async () => { throw failure('getTrigger', 500); }, 'could not be read back'],
    ['lacks runtimeState', async () => ({ properties: {} }), 'no runtimeState'],
    ['is a 404', async () => { throw failure('getTrigger', 404); }, 'could not be read back'],
  ])('does not save Stopped when the read-back %s', async (_why, readBack, says) => {
    adf.getTrigger.mockImplementation(readBack);
    adf.getTrigger.mockImplementationOnce(async () => ({ properties: { runtimeState: 'Started' } }));
    const r = await timed(route);
    // Each fails if an unreadable state counts as off.
    notConfirmed(r);
    expect(r.body.error).toContain(says);
  });

  it.each([
    ['ResourceGroupNotFound'],
    ['ParentResourceNotFound (factory)'],
  ])('does not save Stopped on a 404 from %s', async (code) => {
    const gone = async () => { throw failure(code, 404); };
    adf.getTrigger.mockImplementation(gone);
    adf.getDefaultFactory.mockImplementation(gone);
    adf.getPipeline.mockImplementation(gone);
    const r = await timed(route);
    // Fails if any 404 is read as "no schedule".
    expect(saved).toEqual([]);
    expect(r.status).toBe(502);
    expect(r.body.error).toContain('could not read the factory itself');
    expect(r.body.error).toContain(code);
    // Fails if the same 404 is reported as "no pipeline exists".
    expect(r.body.error).not.toContain('no previously provisioned pipeline');
  });

  // Fails if a pipeline 404 is taken as proof of absence while the factory never answered.
  it('does not claim there is no pipeline when the trigger read failed and the pipeline read is a 404', async () => {
    adf.getTrigger.mockImplementation(async () => { throw failure('getTrigger', 500); });
    adf.stopTrigger.mockImplementation(async () => { throw failure('stopTrigger', 500); });
    adf.getPipeline.mockImplementation(async () => { throw failure('getPipeline', 404); });
    const outcome = await disarmExistingCopyPipeline('mirror-404');
    expect(outcome.trigger).toBe('unreadable');
    expect(outcome.pipeline).toBe('unreadable');
    expect(outcome.summary).toContain('the stored pipeline could NOT be read');
    expect(outcome.summary).not.toContain('no previously provisioned pipeline exists');
  });

  it('stops a trigger that the second read finds', async () => {
    // The first 404 came from a wrong factory address that the factory read corrects.
    adf.getTrigger.mockImplementationOnce(async () => { throw failure('getTrigger', 404); });
    const r = await timed(route);
    // Fails if `absent` is accepted without reading the trigger again.
    expect(adf.stopTrigger).toHaveBeenCalledTimes(1);
    expect(r.body.note).toContain('schedule was stopped');
    expect(saved).toEqual(['Stopped']);
  });

  it('succeeds for a missing trigger once the factory has answered', async () => {
    trigger = null;
    const r = await timed(route);
    // Fails if a genuine missing trigger is no longer accepted, or is accepted
    // without the factory read and the second trigger read.
    expect(r.status).toBe(200);
    expect(saved).toEqual(['Stopped']);
    expect(adfCalls.filter((c) => c.startsWith('getDefaultFactory'))).toHaveLength(1);
    expect(adfCalls.filter((c) => c === `getTrigger:${TRIGGER}`)).toHaveLength(2);
  });

  it.each([
    ['every Data Factory call', ['getTrigger', 'stopTrigger', 'getDefaultFactory', 'getPipeline', 'listPipelineRuns']],
    ['the stop request', ['stopTrigger']],
    ['the trigger read', ['getTrigger']],
  ])('answers inside the limit when %s never settles', async (_which, names) => {
    for (const n of names) adf[n].mockImplementation(never);
    // With only the stop request hung, the trigger is left Started.
    const r = await timed(route);
    // Fails (no answer, or too late) if any of these calls is awaited unbounded.
    expect(r.ms).toBeLessThanOrEqual(CLIENT_FETCH_TIMEOUT_MS - MARGIN_MS);
    expect(saved).toEqual([]);
    expect(r.status).toBe(502);
  });

  it.each([
    ['the pipeline read', 'getPipeline'],
    ['run telemetry', 'listPipelineRuns'],
  ])('still reports a confirmed stop when %s never settles', async (_which, name) => {
    adf[name].mockImplementation(never);
    const r = await timed(route);
    // Fails if a slow call after the confirmation delays or reverses the result.
    expect(r.ms).toBeLessThanOrEqual(CLIENT_FETCH_TIMEOUT_MS - MARGIN_MS);
    expect(r.status).toBe(200);
    expect(saved).toEqual(['Stopped']);
  });
});
