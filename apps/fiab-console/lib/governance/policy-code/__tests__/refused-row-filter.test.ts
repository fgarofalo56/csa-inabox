import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { compileAll } from '../compile';
import { normalizePolicyCodeSet, validatePolicyCodeSet, type PolicyCodeSet } from '../dsl';

const h = vi.hoisted(() => ({ set: null as unknown, cosmos: 0, sql: 0, snapshot: undefined as any, sent: [] as string[], fail: false, live: [] as { policyName: string }[] }));
vi.mock('@/lib/auth/session', () => ({ getSession: () => ({ claims: { oid: 'admin', tid: 't', upn: 'a@t.com' }, exp: 9e9 }) }));
vi.mock('../store', async (orig) => ({ ...(await orig<object>()), loadPolicySet: async () => ({ set: h.set, exists: true }) }));
vi.mock('@/lib/azure/cosmos-client', async (orig) => ({
  ...(await orig<object>()),
  auditLogContainer: async () => { h.cosmos += 1; throw new Error('no store'); },
  tenantSettingsContainer: async () => ({
    item: () => ({ read: async () => ({ resource: h.snapshot }) }), items: { upsert: async (d: unknown) => { h.snapshot = structuredClone(d); } },
  }),
}));
vi.mock('@/lib/azure/synapse-sql-client', async (orig) => ({ ...(await orig<object>()), executeQuery: async (_t: unknown, sql: string) => {
  h.sql += 1; h.sent.push(sql);
  if (h.fail) throw new Error('paused');
  return { columns: [], rows: [] };
} }));
vi.mock('@/lib/azure/synapse-permissions-client', async (orig) => ({ ...(await orig<object>()), listRlsPolicies: async () => h.live }));

const REFUSED = '[id] = "a" OR EXISTS (SELECT 1 FROM hr.salaries)';
const set = (rowFilter: string): PolicyCodeSet => normalizePolicyCodeSet({
  apiVersion: 'loom.governance/v1', name: 'n',
  statements: (['synapse', 'unity-catalog', 'trino'] as const).map((backend) => ({
    id: `s-${backend}`, principals: [{ kind: 'user', id: 'u1', name: 'alice@t.com' }],
    resources: [{ backend, object: 'main.sales.orders' }], actions: ['read'], condition: { rowFilter },
  })),
});
const ops = (s: PolicyCodeSet) => compileAll(s).artifacts.flatMap((a) => a.ops);

beforeEach(() => {
  h.cosmos = 0; h.sql = 0; h.snapshot = undefined; h.sent = []; h.fail = false; h.live = [];
  vi.stubEnv('LOOM_TENANT_ADMIN_OID', 'admin');
});

it('SQL that was applied with another text is shown by the preview, and applied again', async () => {
  const { reconcilePolicyCode } = await import('../reconcile');
  vi.stubEnv('LOOM_SYNAPSE_WORKSPACE', 'ws');
  vi.stubEnv('LOOM_SYNAPSE_DEDICATED_POOL', 'pool');
  const desired = { ...set('[id] = "CONTOSO\\ann"') };
  desired.statements = desired.statements.filter((s) => s.id === 's-synapse');
  const synapse = async (apply: boolean) => (await reconcilePolicyCode(desired, { apply, tenantId: 't', updatedBy: 'a' })).backends.find((b) => b.backend === 'synapse')!;
  await synapse(true);
  const policy = h.sent.join('\n').match(/CREATE SECURITY POLICY \[\w+\]\.\[(\w+)\]/)![1];
  h.live = [{ policyName: policy }];
  expect((await synapse(false)).drift).toBe(0);
  // The record of a run whose text had one backslash more.
  const old = h.snapshot.applied.synapse.find((o: any) => o.kind === 'rls');
  old.statement = old.statement.replace('CONTOSO\\ann', 'CONTOSO\\\\ann');
  expect(await synapse(false)).toMatchObject({ drift: 1, status: 'drift', detail: ['1 to apply, 0 to revoke'] });
  h.sent = []; h.fail = true;
  expect((await synapse(true)).errors).toBe(1);
  // Breaking input: a record that says the failed SQL is in place.
  h.sent = []; h.fail = false;
  expect((await synapse(true)).applied).toBe(1);
  expect(h.sent.join('\n')).toContain("N'CONTOSO\\ann'");
  expect((await synapse(false)).drift).toBe(0);
});

describe('a policy set with a row filter that cannot be compiled', () => {
  it('is refused by the validation, per backend', () => {
    // Breaking input: let the compilers copy the unknown words.
    expect(validatePolicyCodeSet(set('[id] = "a"')).errors).toEqual([]);
    const { ok, errors } = validatePolicyCodeSet(set(REFUSED));
    expect({ ok, n: errors.length }).toEqual({ ok: false, n: 3 });
    expect(errors[0]).toMatch(/s-synapse.*"EXISTS"/);
  });

  it('compiles to nothing, so no grant appears without its filter', () => {
    expect(ops(set('[id] = "a"')).length).toBeGreaterThan(3);
    // Breaking input: drop only the filter of the statement.
    expect(ops(set(REFUSED))).toEqual([]);
  });

  it('changes nothing in the backends', async () => {
    const { reconcilePolicyCode, PolicySetRefusedError } = await import('../reconcile');
    for (const apply of [false, true]) {
      const e = await reconcilePolicyCode(set(REFUSED), { apply, tenantId: 't', updatedBy: 'a' }).catch((x) => x);
      expect(e).toBeInstanceOf(PolicySetRefusedError);
      expect(e.message).toMatch(/"EXISTS".*rules already in place stay/);
    }
    expect({ cosmos: h.cosmos, sql: h.sql }).toEqual({ cosmos: 0, sql: 0 });
  });

  it('answers 422 with the reason to the page and to the query engine', async () => {
    h.set = set(REFUSED);
    const reconcile = await import('@/app/api/admin/policy-code/reconcile/route');
    const engine = await import('@/app/api/governance/policy-code/engine-rules/route');
    const at = (p: string) => new NextRequest(`http://localhost${p}`);
    const params = { params: Promise.resolve({}) } as never;
    for (const res of [await (reconcile.GET as any)(at('/api/admin/policy-code/reconcile'), params), await (engine.GET as any)(at('/api/governance/policy-code/engine-rules'), params)]) {
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'row_filter_refused', error: expect.stringMatching(/"EXISTS"/) });
    }
  });
});
