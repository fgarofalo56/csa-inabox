import { describe, expect, it } from 'vitest';
import { apply } from '../apply';
import { rollback, rollbackRun } from '../rollback';
import { acquireWriteLock, lockId, releaseWriteLock, renewWriteLock } from '../lease';
import { recoverInterruptedRun } from '../recovery';
import { boundError } from '../registry';
import type { ApiplaneRepo, PlanDoc, RunDoc, StepResult, WriteLockDoc } from '../../types';
import { GW_ID, SPEC, TENANT, harness, publicationDesired } from './fixtures';

const ALL = ['backend:loom-be-gpt4o', 'fragment:loom-pub-gpt4o', 'api:loom-api-gpt4o', 'apiPolicy:loom-api-gpt4o', 'product:loom-prod-gpt4o', 'productApi:loom-prod-gpt4o/loom-api-gpt4o'];

describe('apply(): guards', () => {
  it('no plan id is refused 409 planRequired and nothing is written', async () => {
    const h = harness();
    const r = await apply(h.deps, { tenantId: TENANT, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'planRequired' });
    expect(h.gw.log).toEqual([]);
  });

  it('LOOM_APIPLANE_ENABLED=false refuses (503) and writes nothing; unset runs', async () => {
    const h = harness();
    const p = await h.plan();
    const off = await apply({ ...h.deps, env: { LOOM_APIPLANE_ENABLED: 'false' } }, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(off).toMatchObject({ ok: false, status: 503, code: 'disabled' });
    expect(h.gw.writes()).toEqual([]);
    const on = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(on.ok).toBe(true);
  });

  it('a gateway in observe mode is refused and the APIM double records ZERO writes (breaks if any write lands)', async () => {
    const h = harness({ gateway: { managementMode: 'observe' } });
    const p = await h.plan();
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'observeMode' });
    expect(h.gw.log).toEqual([]);
    expect(h.gw.store.size).toBe(0);
  });

  it('a gateway the Console identity cannot write to is refused 403', async () => {
    const h = harness();
    const p = await h.plan();
    h.gateways.set(GW_ID, { ...h.gateways.get(GW_ID)!, access: { ...h.gateways.get(GW_ID)!.access, canWrite: false } });
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 403, code: 'noWriteAccess' });
    expect(h.gw.log).toEqual([]);
  });

  it('a stale digest is refused: a product created between plan and apply makes apply stop with ZERO writes (breaks if apply proceeds)', async () => {
    const h = harness();
    const p = await h.plan();
    expect(p.steps.find((s) => s.resourceType === 'product')?.action).toBe('create');
    h.gw.seed('product:loom-prod-gpt4o');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'stalePlan' });
    expect(h.gw.writes()).toEqual([]);
    expect(await h.runs()).toEqual([]);
    // the lock was released: a fresh plan applies
    const p2 = await h.plan();
    expect((await apply(h.deps, { tenantId: TENANT, planId: p2.id, actor: 'a' })).ok).toBe(true);
  });

  it('a reviewed digest that is not the stored digest is refused', async () => {
    const h = harness();
    const p = await h.plan();
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, reviewedDigest: 'f'.repeat(64), actor: 'a' });
    expect(r).toMatchObject({ ok: false, code: 'stalePlan' });
    expect(h.gw.writes()).toEqual([]);
  });

  it('a plan cannot be applied twice', async () => {
    const h = harness();
    const p = await h.plan();
    expect((await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' })).ok).toBe(true);
    const again = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(again).toMatchObject({ ok: false, code: 'planConsumed' });
  });
});

describe('apply(): execution', () => {
  it('writes in dependency order, records created outcomes, and reads each resource back (breaks if backend is not first)', async () => {
    const h = harness();
    const p = await h.plan();
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(h.gw.writes()).toEqual(ALL.map((k) => `put ${k}`));
    expect(r.run.results.map((x) => x.outcome)).toEqual(Array(6).fill('created'));
    expect(r.run.state).toBe('succeeded');
    expect(r.run.ownership).toEqual([...ALL].sort());
    // the fragment on the gateway holds the XML the plan promised
    expect(h.gw.store.get('fragment:loom-pub-gpt4o')?.xml).toContain('<fragment>');
    expect(await h.repo.get(TENANT, p.id)).toMatchObject({ status: 'applied' });
  });

  it('ownership is MERGED across applies, not replaced (breaks if the prior list is dropped)', async () => {
    const h = harness();
    const first = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    h.gw.seed('product:loom-extra');
    const more = publicationDesired().concat([{ resourceType: 'subscription', name: 'loom-sub-1', facets: { kind: 'subscription' }, payload: { displayName: 's', product: 'loom-prod-gpt4o' } }]);
    const second = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan(more, first.run.ownership)).id, actor: 'a' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.run.ownership).toEqual([...ALL, 'subscription:loom-sub-1'].sort());
    expect(second.run.results.find((x) => x.resourceType === 'backend')?.outcome).toBe('found');
  });

  it('a create whose resource appears AFTER the digest check is refused 409, not overwritten (breaks if the per-step re-read is skipped)', async () => {
    const h = harness();
    const p = await h.plan();
    // reads of the product: 1 plan, 2 digest check, 3 step pre-read -> the resource appears at the step pre-read.
    h.gw.inject = { key: 'product:loom-prod-gpt4o', atRead: 3, entry: { body: { owner: 'someone-else' } } };
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'existsRefused' });
    expect(h.gw.writes()).not.toContain('put product:loom-prod-gpt4o');
    expect(h.gw.store.get('product:loom-prod-gpt4o')?.body).toEqual({ owner: 'someone-else' });
    // earlier creations of THIS run were rolled back; the injected product was not touched
    expect(h.gw.deletes()).not.toContain('delete product:loom-prod-gpt4o');
    expect(h.gw.store.has('backend:loom-be-gpt4o')).toBe(false);
  });

  it('a fragment PUT that is accepted and then 404s immediately fails the step and rolls back (async drop, immediate)', async () => {
    const h = harness();
    const p = await h.plan();
    h.gw.drop.set('loom-pub-gpt4o', 'immediate');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, code: 'stepFailed' });
    if (r.ok) return;
    expect(r.message).toContain('fragment:loom-pub-gpt4o');
    expect(r.message).toContain('not readable');
    expect(r.run?.state).toBe('rolledBack');
    expect(h.gw.store.has('backend:loom-be-gpt4o')).toBe(false); // created earlier in this run, rolled back
    expect(h.gw.writes()).not.toContain('put api:loom-api-gpt4o'); // nothing after the failed step ran
  });

  it('a fragment that reads fine once and 404s after the settle delay is still caught (async drop, delayed)', async () => {
    const h = harness();
    const p = await h.plan();
    h.gw.drop.set('loom-pub-gpt4o', 'delayed');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, code: 'stepFailed' });
    if (r.ok) return;
    expect(r.message).toContain('dropped it');
    expect(r.run?.results.at(-1)).toMatchObject({ resourceId: 'fragment:loom-pub-gpt4o', outcome: 'failed' });
  });

  it('a failed run deletes ONLY what it created: the pre-existing product survives (breaks if rollback deletes by name)', async () => {
    const h = harness();
    h.gw.seed('product:loom-prod-gpt4o');
    const p = await h.plan();
    h.gw.drop.set('loom-pub-gpt4o', 'immediate');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r.ok).toBe(false);
    expect(h.gw.deletes()).toEqual(['delete backend:loom-be-gpt4o']);
    expect(h.gw.store.has('product:loom-prod-gpt4o')).toBe(true);
  });

  it('a write that throws is bounded: status + short message, no response body (breaks if the body leaks)', async () => {
    const h = harness();
    const p = await h.plan();
    h.gw.failWrite.add('api:loom-api-gpt4o');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 502, code: 'stepFailed' });
    if (r.ok) return;
    expect(r.message).toContain('APIM 500: boom writing api:loom-api-gpt4o');
    const stored = JSON.stringify(await h.runs());
    expect(stored).not.toContain('"secret":"must-not-leak"}');
    expect(stored).toContain('APIM 500');
  });

  it('a create that LANDED before the step failed is recorded as created and rolled back (no orphan)', async () => {
    const h = harness();
    const p = await h.plan();
    // the fragment write lands in the store, then the read-back is made to fail by dropping it in the second read
    h.gw.drop.set('loom-pub-gpt4o', 'delayed');
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r.ok).toBe(false);
    expect(h.gw.store.has('fragment:loom-pub-gpt4o')).toBe(false);
  });

  it('refuses to delete a resource the plan does not own, even if a step says delete', async () => {
    const h = harness();
    h.gw.seed('product:loom-prod-gpt4o');
    const desired = publicationDesired().filter((d) => d.resourceType === 'product').map((d) => ({ ...d, mode: 'absent' as const }));
    const p = await h.plan(desired, ['product:loom-prod-gpt4o'], 'unpublish');
    expect(p.steps[0].action).toBe('delete');
    await h.repo.upsert({ ...p, priorOwnership: [], steps: p.steps } as PlanDoc); // forge: ownership removed after planning
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    // DISCLOSED equivalent arm: ownership is part of what the digest re-plans from, so a forged list trips the
    // stale-digest check first and the per-step ownership guard in executeStep is defence in depth that no
    // legitimately produced plan can reach. This test proves the outcome (nothing deleted), not which guard fired.
    expect(r).toMatchObject({ ok: false, code: 'stalePlan' });
    expect(h.gw.deletes()).toEqual([]);
    expect(h.gw.store.has('product:loom-prod-gpt4o')).toBe(true);
  });

  it('unpublish deletes in reverse order and drops the ids from ownership', async () => {
    const h = harness();
    const first = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    if (!first.ok) throw new Error('setup failed');
    const down = publicationDesired().map((d) => ({ ...d, mode: 'absent' as const }));
    const r = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan(down, first.run.ownership, 'unpublish')).id, actor: 'a' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(h.gw.deletes()).toEqual(['productApi:loom-prod-gpt4o/loom-api-gpt4o', 'product:loom-prod-gpt4o', 'apiPolicy:loom-api-gpt4o', 'api:loom-api-gpt4o', 'fragment:loom-pub-gpt4o', 'backend:loom-be-gpt4o'].map((k) => `delete ${k}`));
    expect(r.run.ownership).toEqual([]);
    expect(h.gw.store.size).toBe(0);
  });

  it('an inline secret named value never travels in a plan: the step fails and nothing is written for it', async () => {
    const h = harness();
    const d = [{ resourceType: 'namedValue', name: 'loom-key', facets: { kind: 'namedValue' }, payload: { displayName: 'loom-key', value: 'hunter2', secret: true } }];
    const r = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan(d)).id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, code: 'stepFailed' });
    expect(h.gw.writes()).toEqual([]);
    expect(JSON.stringify(await h.runs())).not.toContain('hunter2');
  });
});

describe('create-only PUT (If-None-Match: *)', () => {
  it('a foreign product that appears between the read and the PUT is refused 409 existsRefused, NOT recorded as created, and rollback leaves it alone (breaks if the PUT overwrites or the 412 is counted as created)', async () => {
    const h = harness();
    const p = await h.plan();
    h.gw.foreignOnPut = { key: 'product:loom-prod-gpt4o', entry: { body: { owner: 'someone-else' } } };
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'existsRefused' });
    if (r.ok) return;
    const prod = r.run!.results.find((x) => x.resourceType === 'product')!;
    expect(prod.outcome).toBe('failed');
    expect(r.run!.results.filter((x) => x.outcome === 'created').map((x) => x.resourceType)).toEqual(['backend', 'fragment', 'api', 'apiPolicy']);
    expect(h.gw.store.get('product:loom-prod-gpt4o')?.body).toEqual({ owner: 'someone-else' });
    expect(h.gw.deletes()).not.toContain('delete product:loom-prod-gpt4o');
    expect(r.run!.ownership).not.toContain('product:loom-prod-gpt4o');
  });
});

describe('rollback()', () => {
  const res = (type: string, name: string, outcome: StepResult['outcome'], runId = 'run-1'): StepResult =>
    ({ stepId: `${type}:${name}`, resourceId: `${type}:${name}`, resourceType: type, name, outcome, runId });

  it('deletes only `created` results of THIS run; found, updated and another run\'s creations are untouched (breaks if it deletes by name)', async () => {
    const h = harness();
    ['product:p-found', 'backend:b-created', 'api:a-other-run', 'fragment:f-updated'].forEach((k) => h.gw.seed(k));
    const report = await rollback({ client: h.gw, registry: h.registry }, {
      id: 'run-1',
      results: [res('product', 'p-found', 'found'), res('backend', 'b-created', 'created'), res('api', 'a-other-run', 'created', 'run-0'), res('fragment', 'f-updated', 'updated')],
    });
    expect(report.deleted).toEqual(['backend:b-created']);
    expect(h.gw.deletes()).toEqual(['delete backend:b-created']);
    expect(h.gw.store.has('product:p-found')).toBe(true);
    expect(h.gw.store.has('api:a-other-run')).toBe(true);
    expect(h.gw.store.has('fragment:f-updated')).toBe(true);
  });

  it('reports what remains when a delete does not take effect', async () => {
    const h = harness();
    h.gw.seed('backend:stuck');
    const stuck = h.gw as unknown as { deleteBackend: (id: string) => Promise<void> };
    stuck.deleteBackend = async () => { /* accepted, nothing deleted */ };
    const report = await rollback({ client: h.gw, registry: h.registry }, { id: 'run-1', results: [res('backend', 'stuck', 'created')] });
    expect(report.remaining).toEqual(['backend:stuck']);
    expect(report.deleted).toEqual([]);
  });

  it('rollbackRun of a finished run records the report and removes only the deleted ids from ownership', async () => {
    const h = harness();
    const ok = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    if (!ok.ok) throw new Error('setup failed');
    const r = await rollbackRun({ client: h.gw, registry: h.registry, repo: h.repo as unknown as ApiplaneRepo<RunDoc>, locks: h.locks, now: h.deps.now }, TENANT, ok.run.id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.run.state).toBe('rolledBack');
    expect(r.run.ownership).toEqual([]);
    expect(h.gw.store.size).toBe(0);
    expect(await rollbackRun({ client: h.gw, registry: h.registry, repo: h.repo as unknown as ApiplaneRepo<RunDoc>, locks: h.locks, now: h.deps.now }, TENANT, ok.run.id)).toMatchObject({ ok: false, status: 409 });
  });
});

describe('rollbackRun(): current ownership and later runs', () => {
  const deps = (h: ReturnType<typeof harness>) => ({ client: h.gw, registry: h.registry, repo: h.repo as unknown as ApiplaneRepo<RunDoc>, locks: h.locks, now: h.deps.now });

  it('a run-A create that a later run B updated is NOT deleted when A is rolled back (breaks if only the run-A result is consulted)', async () => {
    const h = harness();
    const a = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    if (!a.ok) throw new Error('setup failed');
    // Run B: same owner, changes the fragment (owned, content differs) -> `updated`.
    const changed = publicationDesired({ ...SPEC, limits: { tokensPerMinute: 900 } });
    h.clock.t += 60_000;
    const b = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan(changed, a.run.ownership)).id, actor: 'a' });
    expect(b.ok && b.run.results.find((x) => x.resourceType === 'fragment')?.outcome).toBe('updated');
    const r = await rollbackRun(deps(h), TENANT, a.run.id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.run.rollback?.skipped?.map((x) => x.resourceId)).toContain('fragment:loom-pub-gpt4o');
    expect(h.gw.store.has('fragment:loom-pub-gpt4o')).toBe(true);
    expect(h.gw.deletes()).not.toContain('delete fragment:loom-pub-gpt4o');
    // untouched-by-B resources of run A are still rolled back
    expect(h.gw.store.has('backend:loom-be-gpt4o')).toBe(false);
  });

  it('a name no longer in the owner\'s current ownership list is not deleted', async () => {
    const h = harness();
    const a = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    if (!a.ok) throw new Error('setup failed');
    await h.repo.upsert({ ...a.run, ownership: a.run.ownership.filter((x) => x !== 'product:loom-prod-gpt4o') });
    const r = await rollbackRun(deps(h), TENANT, a.run.id);
    expect(r.ok && r.run.rollback?.skipped?.map((x) => x.resourceId)).toEqual(['product:loom-prod-gpt4o']);
    expect(h.gw.store.has('product:loom-prod-gpt4o')).toBe(true);
  });

  it('rollbackRun is refused while another run holds the gateway write lock', async () => {
    const h = harness();
    const a = await apply(h.deps, { tenantId: TENANT, planId: (await h.plan()).id, actor: 'a' });
    if (!a.ok) throw new Error('setup failed');
    await h.locks.create({ id: lockId(GW_ID), tenantId: TENANT, docType: 'writeLock', gatewayId: GW_ID, runId: 'run-live', holder: 'x', acquiredAt: 'a', expiresAt: new Date(h.clock.t + 60_000).toISOString() });
    expect(await rollbackRun(deps(h), TENANT, a.run.id)).toMatchObject({ ok: false, status: 409 });
    expect(h.gw.deletes()).toEqual([]);
  });
});

describe('write lock and recovery', () => {
  it('a second run on the same gateway is refused while the first holds the lock', async () => {
    const h = harness();
    const p = await h.plan();
    await h.repo.upsert({ id: lockId(GW_ID), tenantId: TENANT, docType: 'writeLock', gatewayId: GW_ID, runId: 'run-other', holder: 'x', acquiredAt: 'a', expiresAt: new Date(h.clock.t + 60_000).toISOString() } as WriteLockDoc);
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'locked', interrupted: false });
    expect(h.gw.log).toEqual([]);
  });

  it('an EXPIRED lease is not taken over: it is reported as interrupted and nothing is written', async () => {
    const h = harness();
    const p = await h.plan();
    await h.repo.upsert({ id: lockId(GW_ID), tenantId: TENANT, docType: 'writeLock', gatewayId: GW_ID, runId: 'run-dead', holder: 'x', acquiredAt: 'a', expiresAt: new Date(h.clock.t - 1).toISOString() } as WriteLockDoc);
    const r = await apply(h.deps, { tenantId: TENANT, planId: p.id, actor: 'a' });
    expect(r).toMatchObject({ ok: false, code: 'locked', interrupted: true });
    expect(h.gw.log).toEqual([]);
  });

  it('release frees only the holder\'s own lock; atomic create lets exactly one of two racers win', async () => {
    const h = harness();
    const repo = h.locks;
    const lease = (runId: string) => ({ tenantId: TENANT, gatewayId: GW_ID, runId, holder: runId, ttlMs: 1000, now: () => h.clock.t });
    const [a, b] = await Promise.all([acquireWriteLock(repo, lease('A')), acquireWriteLock(repo, lease('B'))]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    const winner = a.ok ? 'A' : 'B';
    const loser = a.ok ? 'B' : 'A';
    expect(await releaseWriteLock(repo, TENANT, GW_ID, loser)).toBe(false);
    expect(await repo.get(TENANT, lockId(GW_ID))).toMatchObject({ runId: winner });
    expect(await releaseWriteLock(repo, TENANT, GW_ID, winner)).toBe(true);
  });

  it('renew by a non-holder fails and leaves the holder\'s expiry untouched; the holder renews (breaks if renew is a blind upsert)', async () => {
    const h = harness();
    const lease = (runId: string, ttlMs: number) => ({ tenantId: TENANT, gatewayId: GW_ID, runId, holder: runId, ttlMs, now: () => h.clock.t });
    expect((await acquireWriteLock(h.locks, lease('A', 1000))).ok).toBe(true);
    const before = (await h.locks.get(TENANT, lockId(GW_ID)))!.expiresAt;
    expect(await renewWriteLock(h.locks, lease('B', 999_000))).toBe(false);
    expect((await h.locks.get(TENANT, lockId(GW_ID)))!.expiresAt).toBe(before);
    // A rival that wins the race between the holder check and the write: the conditional replace refuses.
    const racing = { ...h.locks, replaceIfHolder: async () => false };
    expect(await renewWriteLock(racing, lease('A', 5000))).toBe(false);
    h.clock.t += 10;
    expect(await renewWriteLock(h.locks, lease('A', 5000))).toBe(true);
    expect(Date.parse((await h.locks.get(TENANT, lockId(GW_ID)))!.expiresAt)).toBe(h.clock.t + 5000);
  });

  it('recovery needs explicit confirmation, refuses a live lease, then marks the run failed, calls deny hooks and frees the lock', async () => {
    const h = harness({ leaseTtlMs: 5 });
    const hookCalls: string[] = [];
    h.registry.registerRecoveryHook(async ({ run }) => { hookCalls.push(run.id); });
    // Simulate a worker that died after creating the backend: run doc 'running' + a lock.
    const run: RunDoc = { id: 'run-dead', tenantId: TENANT, docType: 'publishRun', planId: 'plan-x', gatewayId: GW_ID, ownerKey: 'pub-1', state: 'running',
      results: [{ stepId: 'backend:b', resourceId: 'backend:b', resourceType: 'backend', name: 'b', outcome: 'created', runId: 'run-dead' }], ownership: ['backend:b'], startedAt: 's', startedBy: 'a' };
    await h.repo.upsert(run);
    await h.repo.upsert({ id: lockId(GW_ID), tenantId: TENANT, docType: 'writeLock', gatewayId: GW_ID, runId: 'run-dead', holder: 'a', acquiredAt: 'a', expiresAt: new Date(h.clock.t + 1000).toISOString() } as WriteLockDoc);

    expect(await recoverInterruptedRun(h.deps, { tenantId: TENANT, gatewayId: GW_ID, confirmWorkerStopped: false, actor: 'op' })).toMatchObject({ ok: false, code: 'confirmationRequired' });
    expect(await recoverInterruptedRun(h.deps, { tenantId: TENANT, gatewayId: GW_ID, confirmWorkerStopped: true, actor: 'op' })).toMatchObject({ ok: false, code: 'leaseLive' });
    expect(hookCalls).toEqual([]);

    h.clock.t += 2000;
    const r = await recoverInterruptedRun(h.deps, { tenantId: TENANT, gatewayId: GW_ID, confirmWorkerStopped: true, actor: 'op' });
    expect(r).toMatchObject({ ok: true, orphans: ['backend:b'] });
    expect(hookCalls).toEqual(['run-dead']);
    expect(await h.repo.get(TENANT, 'run-dead')).toMatchObject({ state: 'failed', recovered: { by: 'op' }, ownership: ['backend:b'] });
    expect(await h.repo.get(TENANT, lockId(GW_ID))).toBeUndefined();
  });

  it('a deny hook that fails keeps the lock (the gateway stays closed to new writes)', async () => {
    const h = harness();
    h.registry.registerRecoveryHook(async () => { throw new Error('cannot reach gateway'); });
    await h.repo.upsert({ id: 'run-dead', tenantId: TENANT, docType: 'publishRun', planId: 'p', gatewayId: GW_ID, ownerKey: 'o', state: 'running', results: [], ownership: [], startedAt: 's', startedBy: 'a' } as RunDoc);
    await h.repo.upsert({ id: lockId(GW_ID), tenantId: TENANT, docType: 'writeLock', gatewayId: GW_ID, runId: 'run-dead', holder: 'a', acquiredAt: 'a', expiresAt: new Date(h.clock.t - 1).toISOString() } as WriteLockDoc);
    const r = await recoverInterruptedRun(h.deps, { tenantId: TENANT, gatewayId: GW_ID, confirmWorkerStopped: true, actor: 'op' });
    expect(r).toMatchObject({ ok: false, code: 'denyFailed' });
    expect(await h.repo.get(TENANT, lockId(GW_ID))).toBeDefined();
  });
});

describe('boundError()', () => {
  it('prefixes the status for an ApimError-shaped error and cuts the message to 300 chars without the body', () => {
    const e = Object.assign(new Error('x'.repeat(500)), { status: 429, body: { leak: 'token-123' } });
    const out = boundError(e);
    expect(out.startsWith('APIM 429: ')).toBe(true);
    expect(out.length).toBe('APIM 429: '.length + 300);
    expect(out).not.toContain('token-123');
    expect(boundError(new Error('plain'))).toBe('plain');
  });
});
