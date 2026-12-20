/**
 * Breaking values: deleting `general` returning 200 (must be 409 builtIn); a duplicate code differing only in case
 * accepted; removeMember that never calls the grants port (access survives); a locked revoke that clears the
 * recheck entry; recheck that clears while the port still reports locked.
 */
import { describe, expect, it } from 'vitest';
import { addMember, createCostCenter, deleteCostCenter, ensureGeneral, recheckGrants, removeMember, setTenantDefault, updateCostCenter } from '../service';
import { ACTOR, T, fakeGrants, makeDeps } from './fixtures';
import { GENERAL_ID } from '../types';

describe('built-in general and deletion blockers', () => {
  it('seeds general once, as the tenant default', async () => {
    const d = makeDeps();
    const a = await ensureGeneral(d, T);
    const b = await ensureGeneral(d, T);
    expect(a.centers.map((c) => c.code)).toEqual(['general']);
    expect(b.centers).toHaveLength(1);
    expect(b.settings.defaultCostCenterId).toBe(GENERAL_ID);
  });
  it('DELETE general is 409 builtIn, not 200', async () => {
    const d = makeDeps();
    await ensureGeneral(d, T);
    const r = await deleteCostCenter(d, T, ACTOR, GENERAL_ID);
    expect(r).toMatchObject({ ok: false, status: 409, code: 'builtIn' });
    expect((await ensureGeneral(d, T)).centers).toHaveLength(1);
  });
  it('general can be renamed but its code cannot change', async () => {
    const d = makeDeps();
    await ensureGeneral(d, T);
    const r = await updateCostCenter(d, T, ACTOR, GENERAL_ID, { name: 'Everyone' });
    expect(r.ok && r.data.costCenter).toMatchObject({ name: 'Everyone', code: 'general' });
  });
  it('blocks deleting the tenant default, a center with grants, and a center whose workspace exists; allows the rest', async () => {
    const d = makeDeps({ grants: fakeGrants({ count: 2 }), workspaceExists: async (w) => w === 'ws-live' });
    const plain = await createCostCenter(d, T, ACTOR, { code: 'plain' });
    const live = await createCostCenter(d, T, ACTOR, { code: 'live', workspaceId: 'ws-live' });
    if (!plain.ok || !live.ok) throw new Error('setup');
    expect(await deleteCostCenter(d, T, ACTOR, plain.data.costCenter.id)).toMatchObject({ ok: false, status: 409, reasons: ['hasGrants'] });
    expect(await deleteCostCenter(d, T, ACTOR, live.data.costCenter.id)).toMatchObject({ ok: false, reasons: ['hasGrants', 'workspaceBound'] });
    await setTenantDefault(d, T, ACTOR, plain.data.costCenter.id);
    expect(await deleteCostCenter(d, T, ACTOR, plain.data.costCenter.id)).toMatchObject({ ok: false, reasons: expect.arrayContaining(['tenantDefault']) });
    const free = makeDeps();
    const c = await createCostCenter(free, T, ACTOR, { code: 'free' });
    if (!c.ok) throw new Error('setup');
    expect(await deleteCostCenter(free, T, ACTOR, c.data.costCenter.id)).toMatchObject({ ok: true });
  });
});

describe('create validation and audit', () => {
  it('rejects a code that differs only by case, and a bad code', async () => {
    const d = makeDeps();
    expect((await createCostCenter(d, T, ACTOR, { code: 'Sales' })).ok).toBe(true);
    expect(await createCostCenter(d, T, ACTOR, { code: 'sALES' })).toMatchObject({ ok: false, status: 409, code: 'duplicate_code' });
    expect(await createCostCenter(d, T, ACTOR, { code: 'bad code' })).toMatchObject({ ok: false, status: 400 });
    expect(await createCostCenter(d, T, ACTOR, { code: 'x', limits: { perPersonDefaults: { tokensPerMinute: -5 } } })).toMatchObject({ ok: false, code: 'invalid_limits' });
  });
  it('audits create under apiplane.costcenter.create', async () => {
    const d = makeDeps();
    await createCostCenter(d, T, ACTOR, { code: 'aud' });
    expect(d.audits.map((a) => a.kind)).toContain('apiplane.costcenter.create');
  });
});

describe('membership removal revokes dependent access', () => {
  it('calls the grants port for the removed principal and reports what it revoked', async () => {
    const grants = fakeGrants({ revoked: 3 });
    const d = makeDeps({ grants });
    const c = await createCostCenter(d, T, ACTOR, { code: 'team', members: [{ id: 'u1', type: 'user' }, { id: 'u2', type: 'user' }] });
    if (!c.ok) throw new Error('setup');
    const r = await removeMember(d, T, ACTOR, c.data.costCenter.id, 'u1');
    expect(grants.calls).toEqual(['u1']);
    expect(r.ok && r.data.revoke).toEqual({ revoked: 3, pending: 0, grantsAvailable: true });
    expect(r.ok && r.data.costCenter.members.map((m) => m.id)).toEqual(['u2']);
    expect(r.ok && r.data.costCenter.recheckPending).toEqual([]);
  });
  it('a revoke blocked by a lock leaves Recheck pending; Check grants again clears it only once the lock is gone', async () => {
    const state = { locked: 1 };
    const grants = { calls: [] as string[], async countForCostCenter() { return 0; }, async revokeForMember() { return { revoked: 0, locked: state.locked }; } };
    const d = makeDeps({ grants });
    const c = await createCostCenter(d, T, ACTOR, { code: 'team', members: [{ id: 'u1', type: 'user' }] });
    if (!c.ok) throw new Error('setup');
    const id = c.data.costCenter.id;
    const rm = await removeMember(d, T, ACTOR, id, 'u1');
    expect(rm.ok && rm.data.revoke.pending).toBe(1);
    expect(rm.ok && rm.data.costCenter.recheckPending.map((e) => e.principalId)).toEqual(['u1']);
    const still = await recheckGrants(d, T, ACTOR, id);
    expect(still.ok && still.data.stillPending).toBe(1);
    state.locked = 0;
    const done = await recheckGrants(d, T, ACTOR, id);
    expect(done.ok && done.data.stillPending).toBe(0);
    expect(done.ok && done.data.costCenter.recheckPending).toEqual([]);
  });
  it('a port that throws counts as pending, never as revoked', async () => {
    const d = makeDeps({ grants: fakeGrants({ throws: true }) });
    const c = await createCostCenter(d, T, ACTOR, { code: 'team', members: [{ id: 'u1', type: 'user' }] });
    if (!c.ok) throw new Error('setup');
    const rm = await removeMember(d, T, ACTOR, c.data.costCenter.id, 'u1');
    expect(rm.ok && rm.data.revoke).toMatchObject({ revoked: 0, pending: 1 });
  });
  it('adding the member back clears its pending entry; a non-member is 404', async () => {
    const d = makeDeps({ grants: fakeGrants({ locked: 1 }) });
    const c = await createCostCenter(d, T, ACTOR, { code: 'team', members: [{ id: 'u1', type: 'user' }] });
    if (!c.ok) throw new Error('setup');
    const id = c.data.costCenter.id;
    await removeMember(d, T, ACTOR, id, 'u1');
    const back = await addMember(d, T, ACTOR, id, { id: 'u1', type: 'user' });
    expect(back.ok && back.data.costCenter.recheckPending).toEqual([]);
    expect(await removeMember(d, T, ACTOR, id, 'nobody')).toMatchObject({ ok: false, status: 404 });
  });
});
