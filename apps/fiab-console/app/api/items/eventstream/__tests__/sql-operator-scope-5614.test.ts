/**
 * #5614 B1 - the SQL operator and the generic ASA query editor cannot replace
 * a shared-hub eventstream's item-filtered query with an unscoped one.
 *
 * Boundaries replaced: Cosmos (`kusto-client`), the ASA ARM client and the
 * ARM GET that lists a job's inputs (`arm-client.armGet`). The scope builder,
 * the reference check, the input reader and both routes run for real.
 *
 * Breaking inputs (`.claude/rules/assertion-design.md`):
 *   - drop the raw-input check -> `FROM [input-eh]` is pushed (saveTransformation
 *     called, 200) and test 1 goes red;
 *   - push the user's text without the server WITH step -> test 2's prefix
 *     assertion goes red;
 *   - read the job from the body again -> test 3 sees 'asa-loom-victim0';
 *   - drop the generic route's input check -> test 5 gets 200 and a PUT.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/auth/session', () => ({ getSession: vi.fn(() => ({ claims: { oid: 'o' } })) }));
const store = vi.hoisted(() => ({ item: null as any }));
vi.mock('@/lib/azure/kusto-client', () => {
  class KustoError extends Error { status = 500; }
  return {
    KustoError,
    loadKustoItem: vi.fn(async () => store.item),
    saveItemState: vi.fn(async (_i: any, p: any) => ({ state: p })),
  };
});
// Which hubs an item may use is pinned in lib/api/__tests__/shared-service-access.test.ts.
vi.mock('@/lib/api/messaging-entity-access', async (orig) => ({ ...(await orig<object>()), denyItemHub: vi.fn(async () => null) }));
// Who owns a job is covered by lib/api/__tests__/shared-object-use-rules.test.ts; here no item records one.
vi.mock('@/lib/azure/created-objects', async (orig) => ({ ...(await orig<object>()), itemsRecording: async () => [] }));
vi.mock('@/lib/azure/stream-analytics-client', () => {
  class AsaNotConfiguredError extends Error { missing: string[] = []; }
  class AsaTestNotAvailableError extends Error { hint = ''; }
  return {
    AsaNotConfiguredError,
    AsaTestNotAvailableError,
    readAsaConfig: vi.fn(() => ({ subscriptionId: 'sub1', resourceGroup: 'rgAsa' })),
    saveTransformation: vi.fn(async () => undefined),
    compileQuery: vi.fn(async () => ({ ok: true, errors: [], warnings: [], inputs: [], outputs: [], functions: [] })),
    testTransformation: vi.fn(async () => ({ status: 'Succeeded', outputRows: [] })),
    createOrUpdateOutput: vi.fn(async () => ({ id: 'out' })),
    createOrUpdateInput: vi.fn(async () => ({ id: 'in' })),
    deleteInput: vi.fn(),
    getJobTags: vi.fn(async () => null),
  };
});
const arm = vi.hoisted(() => ({ inputs: [] as any[], fail: false }));
vi.mock('@/lib/azure/arm-client', () => ({
  armGet: vi.fn(async () => {
    if (arm.fail) throw new Error('ARM GET failed 403: AuthorizationFailed');
    return { value: arm.inputs };
  }),
}));

import { saveTransformation, compileQuery, createOrUpdateOutput, createOrUpdateInput } from '@/lib/azure/stream-analytics-client';
import { saveItemState } from '@/lib/azure/kusto-client';
import { armGet } from '@/lib/azure/arm-client';
import { POST as sqlPOST } from '../[id]/sql-operator/route';
import { PUT as queryPUT } from '../../stream-analytics-job/[name]/query/route';
import { PUT as inputsPUT } from '../../stream-analytics-job/[name]/inputs/route';

const ID = 'es0a1b2c-0000-4000-8000-000000000001';
const JOB = 'asa-loom-es0a1b2c';
const ctx = { params: Promise.resolve({ id: ID }) } as any;
const req = (body: unknown) => ({ json: async () => body, headers: new Headers() }) as any;
const ehInput = (name: string, hub: string) => ({ name, properties: { type: 'Stream', datasource: { type: 'Microsoft.EventHub/EventHub', properties: { eventHubName: hub } } } });

const save = saveTransformation as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  // A tenant admin: the job's hubs are checked for everyone.
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'o');
  arm.fail = false;
  arm.inputs = [ehInput('input-eh', 'loom-ws-w')];
  // A SHARED item (no recorded own hub, no dedicated opt-in) with a provisioned job.
  store.item = { id: ID, workspaceId: 'w', itemType: 'eventstream', displayName: 'Orders', state: { asaJobId: `/x/${JOB}`, asaJobName: JOB } };
});

describe('SQL operator save on a shared-hub item (#5614 B1)', () => {
  it('SELECT * INTO [x] FROM [input-eh] -> 400 saql_scope_violation; saveTransformation and the Cosmos save never run', async () => {
    const res = await sqlPOST(req({ action: 'save', query: 'SELECT * INTO [x] FROM [input-eh]' }), ctx);
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.code).toBe('saql_scope_violation');
    expect(body.error).toContain('[input-eh]');
    expect(save).not.toHaveBeenCalled();
    expect(saveItemState).not.toHaveBeenCalled();
  });

  it.each([
    ['unbracketed, other case', 'SELECT * INTO [x] FROM INPUT-EH'],
    ['hidden after a comment-looking token in a literal', "SELECT 'a' AS c INTO [x] FROM loomScoped; SELECT * INTO [y] FROM [Input-Eh]"],
    ['a second stream input the job lists', 'SELECT * INTO [x] FROM [side-in]'],
    ['a user-supplied WITH loomScoped', 'WITH loomScoped AS (SELECT * FROM [other]) SELECT * INTO [x] FROM loomScoped'],
  ])('refuses %s (400, no push)', async (_label, query) => {
    arm.inputs = [ehInput('input-eh', 'loom-ws-w'), ehInput('side-in', 'loom-ws-w')];
    const res = await sqlPOST(req({ action: 'save', query }), ctx);
    expect(res.status).toBe(400);
    expect(save).not.toHaveBeenCalled();
  });

  it("a valid query over loomScoped -> the pushed text STARTS with the server WITH step carrying this item's id", async () => {
    const user = 'SELECT * INTO [hot] FROM loomScoped WHERE amount > 1';
    const res = await sqlPOST(req({ action: 'save', query: user }), ctx);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.asaPushed).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    const [job, text] = save.mock.calls[0];
    expect(job).toBe(JOB);
    expect(text).toBe(
      'WITH loomScoped AS (\n  SELECT * FROM [input-eh] TIMESTAMP BY EventEnqueuedUtcTime\n'
      + `  WHERE GetMetadataPropertyValue([input-eh], '[User].[loomItemId]') = '${ID}'\n)\n${user}`,
    );
  });

  it("a body asaJobName naming another job is IGNORED: the push goes to this item's own job", async () => {
    await sqlPOST(req({ action: 'save', query: 'SELECT * INTO [hot] FROM loomScoped', asaJobName: 'asa-loom-victim0' }), ctx);
    expect(save.mock.calls.map((c) => c[0])).toEqual([JOB]);
    // The input read was for this item's job too, not the body's.
    expect(String((armGet as any).mock.calls[0][0])).toContain(`/streamingjobs/${JOB}/inputs`);
  });

  it('apply-sinks ignores a body asaJobName as well', async () => {
    await sqlPOST(req({ action: 'apply-sinks', asaJobName: 'asa-loom-victim0', sinks: [{ alias: 'k', kind: 'kusto', table: 'T', kustoClusterUrl: 'https://own.eastus2.kusto.windows.net' }] }), ctx);
    expect((createOrUpdateOutput as any).mock.calls.map((c: any[]) => c[0])).toEqual([JOB]);
  });

  it('a tampered placement (state.transportHub set to an own-hub name) is still scoped because the job reads loom-ws-w', async () => {
    store.item.state.transportHub = 'my-own-hub';
    const res = await sqlPOST(req({ action: 'save', query: 'SELECT * INTO [x] FROM [input-eh]' }), ctx);
    expect(res.status).toBe(400);
    expect(save).not.toHaveBeenCalled();
  });

  it('inputs unreadable -> nothing pushed (fail closed), and the hint says why', async () => {
    arm.fail = true;
    const res = await sqlPOST(req({ action: 'save', query: 'SELECT * INTO [x] FROM loomScoped' }), ctx);
    const body = await res.json();
    expect(body.asaPushed).toBe(false);
    expect(body.hint).toContain('could not be read');
    expect(save).not.toHaveBeenCalled();
  });

  it('compile on a shared item compiles the scoped text (the WITH step included)', async () => {
    await sqlPOST(req({ action: 'compile', query: 'SELECT * INTO [x] FROM loomScoped' }), ctx);
    expect(String((compileQuery as any).mock.calls[0][0])).toMatch(/^WITH loomScoped AS \(/);
  });
});

describe('generic stream-analytics-job query editor (#5614 B1e)', () => {
  const qctx = { params: Promise.resolve({ name: 'asa-unmapped' }) } as any;

  it('a job whose input reads a loom-ws- hub and maps to no item -> 409, no PUT', async () => {
    arm.inputs = [ehInput('in1', 'loom-ws-abc')];
    const res = await queryPUT(req({ query: 'SELECT * INTO [o] FROM [in1]' }), qctx);
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.code).toBe('shared_hub_query_refused');
    expect(save).not.toHaveBeenCalled();
  });

  it('inputs unreadable -> 502 and no PUT (fail closed)', async () => {
    arm.fail = true;
    const res = await queryPUT(req({ query: 'SELECT 1' }), qctx);
    expect(res.status).toBe(502);
    expect(save).not.toHaveBeenCalled();
  });

  it('the generic inputs route refuses an ASA input on a loom-ws- hub (409, no createOrUpdateInput) and allows an own hub', async () => {
    const base = { name: 'in1', inputType: 'Stream', datasourceType: 'Microsoft.EventHub/EventHub', serialization: 'Json' };
    const refused = await inputsPUT(req({ ...base, eventHubName: 'loom-ws-abc' }), qctx);
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('shared_hub_input_refused');
    expect(createOrUpdateInput).not.toHaveBeenCalled();
    // Positive control: breaks if the refusal became unconditional.
    const ok = await inputsPUT(req({ ...base, eventHubName: 'es-orders' }), qctx);
    expect(ok.status).toBe(200);
    expect(createOrUpdateInput).toHaveBeenCalledTimes(1);
  });

  it('positive control: a job on an own hub saves the query verbatim', async () => {
    arm.inputs = [ehInput('in1', 'es-orders')];
    const res = await queryPUT(req({ query: 'SELECT * INTO [o] FROM [in1]' }), qctx);
    expect(res.status).toBe(200);
    expect(save.mock.calls).toEqual([['asa-unmapped', 'SELECT * INTO [o] FROM [in1]']]);
  });
});
