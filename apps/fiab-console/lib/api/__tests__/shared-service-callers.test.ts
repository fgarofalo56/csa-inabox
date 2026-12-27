/**
 * Copilot tools, schedules, the operations copilot and fine-tuning items apply
 * the same roles as the pages that make the same change. The real routes and
 * clients run; the session, item lookup, stores and network are stubs.
 *
 * What breaks a refused row: removing that caller's check, so the request is in `sent`.
 * What breaks an allowed row: a check that refuses the role the rule names.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    LOOM_SUBSCRIPTION_ID: '00000000-0000-0000-0000-000000000001', LOOM_DLZ_RG: 'rg-dlz', LOOM_ADMIN_RG: 'rg-admin',
    LOOM_ADF_NAME: 'adf-default', LOOM_SYNAPSE_WORKSPACE: 'syn-a', LOOM_SYNAPSE_DEDICATED_POOL: 'pool1',
    LOOM_KUSTO_CLUSTER_NAME: 'adx1', LOOM_AOAI_ACCOUNT: 'aoai-env', LOOM_FOUNDRY_RG: 'rg-foundry',
    LOOM_KUSTO_CLUSTER_URI: 'https://adx.test', LOOM_SYNAPSE_SPARK_POOL: 'sp1', LOOM_AML_SPARK: 'aml-a', LOOM_AML_REGION: 'eastus',
    LOOM_COSMOS_ENDPOINT: 'https://cosmos.test', LOOM_INTERNAL_TOKEN: 'fixture-not-a-token', SESSION_SECRET: 'x'.repeat(48),
    LOOM_TENANT_ADMIN_OID: 'aaaaaaaa-0000-0000-0000-000000000001', LOOM_TENANT_ADMIN_GROUP_ID: 'g-admins',
  });
  for (const k of ['LOOM_ARM_ENDPOINT', 'AZURE_CLOUD', 'AZURE_ARM_HOST', 'LOOM_ADF_SUB', 'LOOM_ADF_RG', 'LOOM_ADF_FACTORY', 'LOOM_DLZ_SUB',
    'LOOM_AOAI_RG', 'LOOM_AOAI_SUB', 'LOOM_FOUNDRY_SUB', 'LOOM_KUSTO_SUB', 'LOOM_KUSTO_RG', 'LOOM_SYNAPSE_SUB', 'LOOM_SYNAPSE_RG',
    'LOOM_INTERNAL_ALLOWED_OIDS', 'LOOM_FINE_TUNE_BACKEND']) delete process.env[k];
  return {
    oid: '' as string | null, groups: undefined as string[] | undefined, via: undefined as string | undefined, dlz: false, groupAdmins: [] as string[], fixes: [] as string[], notified: 0, busyClaims: 0,
    items: {} as Record<string, { editors: string[]; viewers?: string[]; state?: Record<string, unknown> }>,
    schedules: {} as Record<string, any>, runs: [] as any[], intentions: {} as Record<string, any>, ft: {} as any, open: '',
  };
});
const ADMIN = 'aaaaaaaa-0000-0000-0000-000000000001';
const EDITOR = 'bbbbbbbb-0000-0000-0000-000000000002';
const OTHER = 'cccccccc-0000-0000-0000-000000000003';
const SUB = process.env.LOOM_SUBSCRIPTION_ID!;

vi.mock('next/headers', () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers(h.open ? { 'x-loom-item': h.open } : {}) }));
vi.mock('@azure/identity', () => {
  class C { getToken = async () => ({ token: 't', expiresOnTimestamp: Date.now() + 3_600_000 }); }
  return { ChainedTokenCredential: C, DefaultAzureCredential: C, ManagedIdentityCredential: C };
});
vi.mock('@/lib/azure/aca-managed-identity', () => ({ AcaManagedIdentityCredential: class { getToken = async () => ({ token: 't' }); } }));
vi.mock('@/lib/auth/session', async (orig) => ({ ...(await orig<object>()), getSession: () => (h.oid ? { claims: { oid: h.oid, tid: 't', upn: 'u@t.com', groups: h.groups }, exp: 9e9, authVia: h.via } : null) }));
vi.mock('@/lib/auth/item-access', () => ({
  resolveItemAccessByOid: async (s: any, id: string, type: string) => {
    const it = h.items[`${type}/${id}`];
    const canWrite = !!it?.editors.includes(s.claims.oid);
    return it && (canWrite || it.viewers?.includes(s.claims.oid)) ? { item: { id, itemType: type, state: it.state ?? {} }, canWrite } : null;
  },
}));
vi.mock('@/lib/auth/workspace-access', async (orig) => ({ ...(await orig<object>()), resolveWorkspaceAccessByOid: async () => ({ canWrite: true }) }));
vi.mock('@/lib/azure/workspace-roles-client', async (orig) => ({ ...(await orig<object>()), userTransitiveGroupMembership: async (oid: string) => (h.groupAdmins.includes(oid) ? 'member' : 'not-member') }));
vi.mock('@/lib/auth/dlz-gate', () => ({ denyIfNoDlzAccess: async () => (h.dlz ? null : NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })) }));
vi.mock('@/lib/azure/rate-limiter', () => ({ enforceRateLimit: async () => null }));
vi.mock('@/lib/azure/object-claims', () => ({ withObjectClaim: async (_ref: string, work: (held: () => Promise<void>) => Promise<unknown>) => (h.busyClaims > 0 && h.busyClaims-- ? { busy: true } : { busy: false, value: await work(async () => undefined) }) }));
vi.mock('@/lib/admin/self-audit', async (orig) => ({ ...(await orig<object>()), applyFix: async (id: string) => { h.fixes.push(id); return { ok: true }; } }));
vi.mock('@/lib/azure/aml-spark-client', async (orig) => ({
  ...(await orig<object>()),
  submitAmlSparkCell: async () => { sent.push('POST aml-job'); throw new Error('stop here'); },
}));
vi.mock('@/lib/scheduler/notify', () => ({ notifyFailure: async () => { h.notified++; return {}; } }));
vi.mock('@/lib/azure/scheduler-store', async (orig) => ({
  ...(await orig<object>()),
  getSchedule: async (_t: string, id: string) => h.schedules[id] ?? null,
  upsertSchedule: async (d: any) => { h.schedules[d.id] = d; return d; },
  recordRun: async (r: any) => { h.runs.push(r); return r; },
  listAllEnabledSchedules: async () => Object.values(h.schedules).filter((s) => s.enabled),
}));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  copilotSessionsContainer: async () => ({ item: (id: string) => ({ read: async () => ({ resource: h.intentions[id] }), replace: async (d: any) => { h.intentions[id] = d; return {}; } }) }),
  workspacesContainer: async () => ({
    item: (_w: string, t: string) => ({ read: async () => ({ resource: { tenantId: t } }) }),
    items: { create: async (d: any) => { sent.push('COSMOS workspace'); return { resource: d }; } },
  }),
  itemsContainer: async () => ({
    // Every Data Factory object belongs to the item `mine`.
    items: { query: (q: { query: string }) => ({ fetchAll: async () => ({ resources: q.query.includes('sharedObjectsCreated') ? [{ id: 'mine', itemType: 'data-pipeline', workspaceId: 'ws', state: {} }] : [h.ft] }) }) },
    item: (id: string) => (id === 'mine' ? { read: async () => ({ resource: { id, state: {} } }), replace: async (d: any) => ({ resource: d }) } : { replace: async (d: any) => { h.ft = d; return { resource: d }; } }),
  }),
}));

let sent: string[] = [];
const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
  const u = new URL(String(url));
  const method = init?.method ?? 'GET';
  sent.push(`${method} ${u.pathname}`);
  const account = { id: `/subscriptions/${SUB}/resourceGroups/rg-foundry/providers/Microsoft.CognitiveServices/accounts/aoai-env`, name: 'aoai-env', kind: 'OpenAI', location: 'eastus', properties: { endpoint: 'https://aoai.test' } };
  if (/\/accounts\/?$/.test(u.pathname)) return Response.json({ value: [account] });
  if (/\/accounts\/aoai-env$/.test(u.pathname)) return Response.json(account);
  return Response.json({ value: [], properties: {}, id: 'x', name: 'n', runId: 'r1', status: 'cancelled' });
});
/** Requests that change something: not a read, nor the run-status query. */
const changes = () => sent.filter((s) => !s.startsWith('GET ') && !s.endsWith('/queryPipelineRuns'));

const BOUND = { pipelineName: 'nightly' };
const REMOTE = { factory: 'adf-far', factoryResourceGroup: 'rg-far', factorySubscriptionId: SUB };
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  sent = [];
  Object.assign(h, { oid: EDITOR, dlz: false, groupAdmins: [], fixes: [], notified: 0, schedules: {}, runs: [], intentions: {}, open: '' });
  h.items = {
    'data-pipeline/mine': { editors: [EDITOR], viewers: [OTHER], state: { ...BOUND } },
    'data-pipeline/legacy': { editors: [EDITOR], state: { adfPipelineName: 'nightly' } },
    'data-pipeline/unbound': { editors: [EDITOR] },
    'data-pipeline/claims': { editors: [EDITOR], state: { ...BOUND, ...REMOTE } },
    'data-pipeline/joined': { editors: [EDITOR], state: { ...BOUND, ...REMOTE, adfFactoryBinding: `${SUB}/rg-far/adf-far` } },
    'notebook/nb': { editors: [EDITOR], viewers: [OTHER] },
    'kql-database/kql': { editors: [EDITOR], viewers: [OTHER], state: { provisioning: { status: 'created', secondaryIds: { database: 'sales' } } } },
    // Holds the same names as the items above, so only its type can refuse it.
    'report/r1': { editors: [EDITOR], state: { ...BOUND, provisioning: { status: 'created', secondaryIds: { database: 'sales' } } } },
  };
  h.ft = { id: 'i1', itemType: 'fine-tuning-job', workspaceId: 'w', state: {} };
});
afterEach(() => { vi.unstubAllGlobals(); });

const params = (p: Record<string, string>) => ({ params: Object.assign(Promise.resolve(p), p) }) as any;
const request = (method: string, body?: unknown, headers: Record<string, string> = {}, query = '') => new NextRequest(`https://loom.test/api/x${query}`, {
  method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});

describe('Copilot tools', () => {
  const invoke = async (name: string, args: Record<string, unknown>) => (await import('@/app/api/copilot/tools/[name]/invoke/route')).POST(request('POST', { args }), params({ name }));
  /** What the Console sends to the agent runtime for a signed-in user. */
  const signed = async (oid: string, groups: string[] = [], via?: string) => {
    Object.assign(h, { oid, groups, via });
    const token = (await import('@/lib/copilot/asker-token')).signedAsker(oid);
    Object.assign(h, { oid: null, groups: undefined, via: undefined });
    return token;
  };
  /** The path of the agent runtime: a trust token, an oid and the signed claims of that user, no session. */
  const invokeInternal = async (name: string, args: Record<string, unknown>, oid: string, passed?: unknown) => {
    const asker = passed === undefined ? await signed(oid) : passed;
    h.oid = null;
    return (await import('@/app/api/internal/copilot/tools/[name]/invoke/route')).POST(
      request('POST', { args, asker }, { 'x-loom-internal-token': 'fixture-not-a-token', 'x-user-oid': oid }), params({ name }));
  };
  const code = async (r: Response) => (await r.json()).result?.code;

  const TOOLS: [string, Record<string, unknown>, RegExp][] = [
    ['adf_run_pipeline', { name: 'nightly' }, /^POST .*\/factories\/adf-default\/pipelines\/nightly\/createRun$/],
    ['adf_delete_pipeline', { name: 'nightly', confirm: true }, /^DELETE .*\/factories\/adf-default\/pipelines\/nightly$/],
    ['adf_remove_factory_object', { objectType: 'dataset', name: 'd1', confirm: true }, /^DELETE .*\/factories\/adf-default\/datasets\/d1$/],
  ];
  it.each(TOOLS)('%s needs edit access to the item', async (name, args, call) => {
    for (const item of [undefined, 'data-pipeline/missing', 'report/r1', 'data-pipeline/../mine']) {
      expect({ code: await code(await invoke(name, { ...args, item })), sent }).toEqual({ code: 'forbidden', sent: [] });
    }
    h.oid = OTHER; // a viewer of `mine`
    expect({ code: await code(await invoke(name, { ...args, item: 'data-pipeline/mine' })), sent }).toEqual({ code: 'forbidden', sent: [] });
    expect({ code: await code(await invokeInternal(name, { ...args, item: 'data-pipeline/mine' }, OTHER)), sent }).toEqual({ code: 'forbidden', sent: [] });

    await invokeInternal(name, { ...args, item: 'data-pipeline/mine' }, EDITOR);
    expect(changes()).toEqual([expect.stringMatching(call)]);
    sent = []; h.oid = EDITOR;
    await invoke(name, { ...args, item: 'adf-pipeline/mine' });
    expect(changes()).toEqual([expect.stringMatching(call)]);
    sent = []; h.oid = ADMIN;
    await invoke(name, args);
    expect(changes()).toEqual([expect.stringMatching(call)]);
  });

  it.each(TOOLS)('%s works in the open item when no item is named', async (name, args, call) => {
    // Breaking inputs: read only the argument; skip the access check for the open item.
    const from = async (item: string) => (await import('@/app/api/copilot/tools/[name]/invoke/route')).POST(request('POST', { args }, { 'x-loom-item': item }), params({ name }));
    const open = async (item: string) => { h.open = item; return code(await from(item)); };
    expect({ code: await open('report/r1'), sent }).toEqual({ code: 'forbidden', sent: [] });
    h.oid = OTHER;
    expect({ code: await open('data-pipeline/mine'), sent }).toEqual({ code: 'forbidden', sent: [] });
    h.oid = EDITOR;
    await open('data-pipeline/mine');
    expect(changes()).toEqual([expect.stringMatching(call)]);
  });

  it('a run needs the item bound to that pipeline, in a factory it is connected to', async () => {
    for (const args of [{ name: 'other', item: 'data-pipeline/mine' }, { name: 'nightly', item: 'data-pipeline/unbound' }, { name: 'nightly', item: 'data-pipeline/claims' }]) {
      expect({ code: await code(await invoke('adf_run_pipeline', args)), sent }).toEqual({ code: 'forbidden', sent: [] });
    }
    await invoke('adf_run_pipeline', { name: 'nightly', item: 'data-pipeline/joined' });
    expect(changes()).toEqual([expect.stringMatching(/\/resourceGroups\/rg-far\/.*\/factories\/adf-far\/pipelines\/nightly\/createRun$/)]);
  });

  const ENDPOINT = { objectType: 'managed-private-endpoint', name: 'pe1', confirm: true };
  it('removing a managed private endpoint needs a tenant admin, in the console and the pipeline copilot', async () => {
    const { buildPipelineRegistry } = await import('@/lib/azure/copilot-personas-pipeline');
    const pane = (oid: string, args: Record<string, unknown>) => buildPipelineRegistry('adf', 'nightly', {} as never)
      .get('pipeline_remove_factory_object')!.handler(args, { userOid: oid, session: { claims: { oid } } });
    for (const objectType of ['managed-private-endpoint', 'Managed Private Endpoint']) {
      expect(await code(await invoke('adf_remove_factory_object', { ...ENDPOINT, objectType, item: 'data-pipeline/mine' }))).toBe('forbidden');
      expect(await pane(EDITOR, { ...ENDPOINT, objectType })).toMatchObject({ code: 'forbidden' });
    }
    expect(sent).toEqual([]);
    await pane(EDITOR, { objectType: 'dataset', name: 'd1', confirm: true });
    expect(changes()).toHaveLength(1);
    sent = []; h.oid = ADMIN;
    await invoke('adf_remove_factory_object', ENDPOINT);
    await pane(ADMIN, ENDPOINT);
    expect(changes()).toEqual([1, 2].map(() => expect.stringMatching(/^DELETE .*\/managedPrivateEndpoints\/pe1$/)));
  });

  it('loom_heal needs a tenant admin', async () => {
    expect(await code(await invoke('loom_heal', { fixId: 'f' }))).toBe('forbidden');
    expect(await code(await invokeInternal('loom_heal', { fixId: 'f' }, EDITOR))).toBe('forbidden');
    expect(h.fixes).toEqual([]);
    h.oid = ADMIN;
    await invoke('loom_heal', { fixId: 'f' });
    expect(h.fixes).toEqual(['f']);
  });

  it('a call without a session needs the claims that the Console signed for that user', async () => {
    const run = (asker: unknown, oid = EDITOR) => { sent = []; return invokeInternal('adf_run_pipeline', { name: 'nightly', item: 'data-pipeline/mine' }, oid, asker); };
    const good = (await signed(EDITOR))!;
    const [payload, mac] = good.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const packed = (c: object) => Buffer.from(JSON.stringify(c)).toString('base64url');
    const { createHmac } = await import('node:crypto');
    // Breaking inputs: no signature check; a key that the agent runtime can derive; no comparison with the oid.
    const ownKey = `${payload}.${createHmac('sha256', process.env.LOOM_INTERNAL_TOKEN!).update(payload).digest('base64url')}`;
    for (const asker of [null, '', claims, payload, `${payload}.`, `${packed({ ...claims, groups: ['g-admins'] })}.${mac}`, `${good}.x`, ownKey, await signed(OTHER)]) {
      const r = await run(asker);
      expect({ asker, status: r.status, sent }).toEqual({ asker, status: 403, sent: [] });
    }
    // Breaking input: no check of the time.
    vi.spyOn(Date, 'now').mockReturnValue(claims.exp * 1000);
    expect((await run(good)).status).toBe(403);
    vi.mocked(Date.now).mockRestore();
    for (const via of [undefined, 'device_code']) {
      expect((await run(await signed(EDITOR, [], via))).status).toBe(200);
      expect(changes()).toEqual([expect.stringMatching(/\/pipelines\/nightly\/createRun$/)]);
    }
    // Breaking input: drop the groups on the way.
    expect(await code(await invokeInternal('loom_heal', { fixId: 'f' }, OTHER, await signed(OTHER, ['g-other'])))).toBe('forbidden');
    await invokeInternal('loom_heal', { fixId: 'f' }, OTHER, await signed(OTHER, ['g-admins']));
    expect(h.fixes).toEqual(['f']);
  });

  it('claims that were passed on count only when all of them are there', async () => {
    h.oid = null;
    const { askerSession } = await import('@/lib/copilot/asker-session');
    const of = (asker: unknown) => askerSession({ userOid: EDITOR, asker } as never);
    const claims = { tid: 't', groups: [] as unknown[], authVia: null as unknown };
    for (const asker of [null, {}, { ...claims, tid: undefined }, { ...claims, tid: '' }, { ...claims, groups: undefined }, { ...claims, groups: [1] }, { tid: 't', groups: [] }, { ...claims, authVia: 'other' }]) {
      expect({ asker, session: of(asker) }).toEqual({ asker, session: null });
    }
    expect(of({ ...claims, authVia: 'device_code' })).toMatchObject({ claims: { oid: EDITOR, tid: 't' }, authVia: 'device_code' });
  });

  it('listing pipelines stays open to signed-in users', async () => {
    await invoke('adf_list_pipelines', {});
    expect(sent).toEqual([expect.stringMatching(/^GET .*\/factories\/adf-default\/pipelines$/)]);
  });
});

describe('schedules', () => {
  const input = (item = 'data-pipeline/mine', pipelineName = 'nightly') => ({
    displayName: 'n', itemRef: { type: item.split('/')[0], id: item.split('/')[1] }, jobKind: 'adf-pipeline', jobConfig: { pipelineName },
    cron: '* * * * *', timezone: 'UTC', enabled: true, notify: { onFailure: true },
  });
  const stored = (over: Record<string, unknown> = {}) => { h.schedules.s1 = { ...input(), id: 's1', tenantId: 't', createdBy: EDITOR, createdAt: 'x', updatedAt: 'x', ...over }; };
  const save = async (b: unknown) => (await import('@/app/api/scheduler/route')).POST(request('POST', b), params({}));
  const patch = async (b: unknown) => (await import('@/app/api/scheduler/[id]/route')).PATCH(request('PATCH', b), params({ id: 's1' }));
  const runNow = async () => (await import('@/app/api/scheduler/[id]/run/route')).POST(request('POST'), params({ id: 's1' }));
  const tick = async () => (await import('@/app/api/internal/scheduler/tick/route')).POST(request('POST', {}, { 'x-loom-internal-token': 'fixture-not-a-token' }));
  const RUN = [expect.stringMatching(/\/factories\/adf-default\/pipelines\/nightly\/createRun$/)];

  it('is saved only for a pipeline the caller may run', async () => {
    for (const b of [input('data-pipeline/missing'), input('data-pipeline/unbound'), input('data-pipeline/mine', 'other'), input('data-pipeline/claims'), input('report/r1')]) {
      expect((await save(b)).status).toBe(403);
    }
    h.oid = OTHER;
    expect((await save(input())).status).toBe(403);
    expect(Object.keys(h.schedules)).toEqual([]);
    h.oid = EDITOR;
    for (const item of ['data-pipeline/mine', 'adf-pipeline/mine', 'data-pipeline/legacy']) expect((await save(input(item))).status).toBe(200);
    h.oid = ADMIN;
    expect((await save(input('data-pipeline/missing', 'other'))).status).toBe(200);
    expect(Object.keys(h.schedules)).toHaveLength(4);
  });

  it('is edited or enabled only by someone who may run the pipeline; anyone may disable it', async () => {
    stored({ enabled: false });
    h.oid = OTHER;
    expect((await patch({ enabled: true })).status).toBe(403);
    expect((await patch(input())).status).toBe(403);
    expect(h.schedules.s1).toMatchObject({ enabled: false, updatedAt: 'x' });
    expect((await patch({ enabled: false })).status).toBe(200);
    h.oid = EDITOR;
    expect((await patch({ enabled: true })).status).toBe(200);
    expect(h.schedules.s1.savedBy).toBeUndefined();
  });

  it('Run now needs the caller\'s right, whoever saved the schedule', async () => {
    stored();
    h.oid = OTHER;
    expect({ status: (await runNow()).status, sent, runs: h.runs }).toEqual({ status: 403, sent: [], runs: [] });
    h.oid = EDITOR;
    expect((await runNow()).status).toBe(200);
    expect(changes()).toEqual(RUN);
  });

  it('a tick starts it while the owner may run it, and records a failed run after that', async () => {
    h.oid = null;
    stored();
    await tick();
    expect(changes()).toEqual(RUN);
    expect(h.runs.map((r) => r.status)).toEqual(['running']);

    sent = []; h.runs = [];
    h.items['data-pipeline/mine'].editors = [];
    stored();
    expect((await tick()).status).toBe(200);
    expect(sent).toEqual([]);
    expect(h.runs).toMatchObject([{ status: 'failed', trigger: 'scheduled', error: expect.stringContaining('was not started') }]);
    expect(h.schedules.s1).toMatchObject({ enabled: true, lastStatus: 'failed' });
    expect(h.notified).toBe(1);
  });

  it('a tick tries a run once more when the factory was busy, and then records it as failed', async () => {
    h.oid = null;
    stored();
    await tick(); // load the modules while the clock is real
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const after = async (busyClaims: number) => {
      stored();
      Object.assign(h, { busyClaims, runs: [], notified: 0 });
      sent = [];
      const done = tick();
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await done).status).toBe(200);
      return { started: changes(), runs: h.runs.map((r) => r.status), notified: h.notified };
    };
    try {
      // One turn asks 20 times. Breaking inputs: no second try; a third one.
      expect(await after(20)).toEqual({ started: RUN, runs: ['running'], notified: 0 });
      expect(await after(1000)).toEqual({ started: [], runs: ['failed'], notified: 1 });
      expect(h.busyClaims).toBe(960);
      expect(h.runs[0].error).toContain('still finishing another change');
    } finally { vi.useRealTimers(); h.busyClaims = 0; }
  });

  // Breaking inputs: check pipelines only; check on save but not on a run; judge the item by its id alone.
  const SPARK = (jobKind: string, item = 'notebook/nb') => ({ ...input(item), jobKind, jobConfig: { code: 'print(1)' } });
  const ADX = (database = 'sales', item = 'kql-database/kql') => ({ ...input(item), jobKind: 'adx-command', jobConfig: { database, command: 'T | count' } });
  const OTHER_JOBS: [string, Record<string, unknown>, object[]][] = [
    ['Synapse Spark code', SPARK('synapse-livy'), [SPARK('synapse-livy', 'notebook/missing'), SPARK('synapse-livy', 'report/r1')]],
    ['Azure ML Spark code', SPARK('aml-spark'), [SPARK('aml-spark', 'notebook/missing'), SPARK('aml-spark', 'report/r1')]],
    ['an ADX command', ADX(), [ADX('payroll'), ADX('sales', 'kql-database/missing'), ADX('sales', 'report/r1')]],
  ];
  it.each(OTHER_JOBS)('%s needs edit access to its item to save, enable and run', async (_n, job, refused) => {
    for (const b of refused) expect((await save(b)).status).toBe(403);
    h.oid = OTHER; // a viewer of the item
    expect((await save(job)).status).toBe(403);
    stored({ ...job, enabled: false });
    expect((await patch({ enabled: true })).status).toBe(403);
    expect({ status: (await runNow()).status, sent, runs: h.runs }).toEqual({ status: 403, sent: [], runs: [] });
    expect((await patch({ enabled: false })).status).toBe(200);
    h.oid = EDITOR;
    expect((await patch({ enabled: true })).status).toBe(200);
    expect((await save(job)).status).toBe(200);
  });
  it.each(OTHER_JOBS)('a tick does not start %s for someone who may no longer run it', async (_n, job) => {
    h.oid = null;
    for (const createdBy of [OTHER, undefined]) {
      Object.assign(h, { runs: [], notified: 0 });
      stored({ ...job, createdBy });
      expect((await tick()).status).toBe(200);
      expect({ sent, notified: h.notified }).toEqual({ sent: [], notified: 1 });
      expect(h.runs).toMatchObject([{ status: 'failed', trigger: 'scheduled', error: expect.stringContaining('was not started') }]);
    }
  });
  it.each(OTHER_JOBS)('a tick sends %s for an editor of its item', async (_n, job) => {
    h.oid = null;
    stored(job);
    await tick();
    expect(sent.length).toBeGreaterThan(0); // breaks when the job is refused
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0].error ?? '').not.toContain('was not started');
  });

  it('a tick acts for the last person who saved the job', async () => {
    stored({ createdBy: OTHER });
    await patch(input());
    expect(h.schedules.s1.savedBy).toBe(EDITOR);
    h.oid = null;
    await tick();
    expect(changes()).toEqual(RUN); // breaks when the tick uses createdBy
  });

  it('a tick recognizes a tenant admin by oid or by group, and nobody without an owner', async () => {
    h.oid = null;
    for (const [owner, starts] of [[ADMIN, 1], [OTHER, 1], [EDITOR, 0], [undefined, 0]] as const) {
      sent = [];
      h.groupAdmins = [OTHER];
      stored({ createdBy: owner, itemRef: { type: 'data-pipeline', id: 'missing' } });
      await tick();
      expect({ owner, starts: changes().length }).toEqual({ owner, starts });
    }
  });

  it('runs in the factory the item is connected to', async () => {
    stored({ itemRef: { type: 'data-pipeline', id: 'joined' } });
    await runNow();
    expect(changes()).toEqual([expect.stringContaining('/resourceGroups/rg-far/')]);
  });
});

describe('operations copilot', () => {
  const execute = async () => (await import('@/app/api/admin/ops-copilot/execute/route')).POST(request('POST', { intentionId: 'o1' }), params({}));
  const stage = (intention: unknown) => { h.intentions.o1 = { id: 'o1', kind: 'ops-intention', userOid: h.oid, status: 'pending', intention }; };

  it.each([
    ['pool size', { action: 'scale_sql_pool', pool: 'pool1', targetSku: 'DW200c' }],
    ['ADX size', { action: 'scale_adx', targetSku: 'Standard_E2a_v4' }],
  ])('%s needs the Scale role', async (_n, intention) => {
    stage(intention);
    const r = await execute();
    expect({ status: r.status, gate: typeof (await r.json()).roleGate, sent, state: h.intentions.o1.status }).toEqual({ status: 403, gate: 'string', sent: [], state: 'pending' });
    h.dlz = true;
    await execute();
    expect(changes().length).toBeGreaterThan(0);
  });

  it('workspace network access needs a tenant admin', async () => {
    h.dlz = true;
    stage({ action: 'toggle_oap', workspace: 'syn-a', enable: true });
    expect({ status: (await execute()).status, sent }).toEqual({ status: 403, sent: [] });
    h.oid = ADMIN;
    stage({ action: 'toggle_oap', workspace: 'syn-a', enable: true });
    await execute();
    expect(changes()).toEqual([expect.stringMatching(/^PATCH .*\/workspaces\/syn-a$/)]);
  });

  it('a new workspace stays open to signed-in users', async () => {
    stage({ action: 'workspace_create', name: 'w' });
    expect((await execute()).status).toBe(200);
    expect(sent).toEqual(['COSMOS workspace']);
  });
});

describe('fine-tuning items', () => {
  const item = () => import('@/app/api/items/fine-tuning-job/[id]/route');
  const deploy = async () => (await import('@/app/api/items/fine-tuning-job/[id]/deploy/route')).POST(
    request('POST', { fineTunedModel: 'ft:m', deploymentName: 'd1' }), params({ id: 'i1' }));
  const cancel = async (job: string) => (await item()).DELETE(request('DELETE', undefined, {}, `?job=${job}`), params({ id: 'i1' }));
  const submit = async () => (await item()).POST(request('POST', { baseModel: 'm', trainingFileId: 'f1' }), params({ id: 'i1' }));
  const bind = async () => (await item()).PATCH(request('PATCH', { jobId: 'j-any' }), params({ id: 'i1' }));

  it('a deployment on the shared account needs a tenant admin', async () => {
    expect({ status: (await deploy()).status, sent }).toEqual({ status: 403, sent: [] });
    h.oid = ADMIN;
    expect((await deploy()).status).toBe(200);
    expect(changes()).toEqual([expect.stringMatching(/^PUT .*\/accounts\/aoai-env\/deployments\/d1$/)]);
    expect(h.ft.state.fineTuningDeployment).toEqual({ name: 'd1', deployable: false });
  });

  it('the deployment of an item is the one Loom recorded', async () => {
    // Breaking input: take the deployment, or its safety result, from a saved item body.
    const read = async () => (await (await item()).GET(request('GET'), params({ id: 'i1' }))).json();
    const check = async () => (await import('@/app/api/items/fine-tuning-job/[id]/safety-eval/route')).POST(request('POST', {}), params({ id: 'i1' }));
    h.ft.state = { deploymentName: 'theirs', deployable: true };
    expect((await read()).binding).toMatchObject({ deployable: false });
    expect({ status: (await check()).status, sent: changes() }).toEqual({ status: 409, sent: [] });
    h.ft.state = { fineTuningDeployment: { name: 'd1', deployable: true } };
    expect((await read()).binding).toMatchObject({ deploymentName: 'd1', deployable: true });
    const { persistFineTuningItem } = await import('@/lib/azure/fine-tuning-item');
    await persistFineTuningItem('i1', EDITOR, { deployable: false });
    expect(h.ft.state).toEqual({ fineTuningDeployment: { name: 'd1', deployable: false } });
    await persistFineTuningItem('i1', EDITOR, { deploymentName: '', deployable: false });
    expect(h.ft.state).toEqual({});
  });

  it('deploying again clears the safety result of the deployment before', async () => {
    // Breaking inputs: keep `deployable`; keep the stored evaluation.
    h.ft.state = { baseModel: 'm', fineTuningDeployment: { name: 'd1', deployable: true }, safetyEval: { passed: true } };
    h.oid = ADMIN;
    expect((await deploy()).status).toBe(200);
    expect(h.ft.state).toEqual({ baseModel: 'm', fineTunedModel: 'ft:m', fineTuningDeployment: { name: 'd1', deployable: false } });
  });

  it('starting or binding a job needs a tenant admin, who records it on the item', async () => {
    expect((await submit()).status).toBe(403);
    expect((await bind()).status).toBe(403);
    expect({ sent, state: h.ft.state }).toEqual({ sent: [], state: {} });
    h.oid = ADMIN;
    expect((await submit()).status).toBe(200);
    expect(changes()).toEqual([expect.stringMatching(/^POST .*\/fine_tuning\/jobs$/)]);
    expect(h.ft.state.fineTuningJob).toBe('x');
    expect((await bind()).status).toBe(200);
    expect(h.ft.state.fineTuningJob).toBe('j-any');
  });

  it('a new item never starts with a recorded job or deployment', async () => {
    const { stripCreateState } = await import('@/lib/azure/auto-bind');
    expect(stripCreateState('fine-tuning-job', { fineTuningJob: 'j-other', fineTuningDeployment: { name: 'd', deployable: true }, baseModel: 'm' })).toEqual({ baseModel: 'm' });
  });

  it('an editor cancels the recorded job; any other job needs a tenant admin', async () => {
    h.ft.state = { jobId: 'j-other', fineTuningJob: 'j-own' }; // `jobId` came from a saved item body
    expect({ status: (await cancel('j-other')).status, sent }).toEqual({ status: 403, sent: [] });
    expect((await cancel('j-own')).status).toBe(200);
    expect(changes()).toEqual([expect.stringMatching(/\/fine_tuning\/jobs\/j-own\/cancel$/)]);
    expect(h.ft.state).not.toHaveProperty('fineTuningJob');
    expect((await cancel('j-own')).status).toBe(403);
    sent = []; h.oid = ADMIN;
    expect((await cancel('j-other')).status).toBe(200);
    expect(changes()).toEqual([expect.stringMatching(/\/j-other\/cancel$/)]);
  });
});
