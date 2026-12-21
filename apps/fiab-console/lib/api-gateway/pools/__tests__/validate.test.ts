/**
 * Pool validation (W7-1).
 *
 * Breaking values (assertion-design.md):
 *  - member counts: a linear pool of 11 is refused and 10 is accepted; a validator that checks `> 11` passes the 11 case
 *    and fails here, one that caps at 9 fails the 10 case.
 *  - batch: `GlobalBatch` makes the pool refuse; the same pool on `GlobalStandard` is accepted, so a validator that
 *    refuses every SKU, or none, fails one of the two.
 *  - capacity: a SKU containing `Provisioned` is PTU; `Standard` is not. Priority follows capacity for preferential.
 */
import { describe, expect, it } from 'vitest';
import { capacityOf, isBatchSku, validatePool } from '../validate';
import { endpoint, epId, lookupOf, memberInputs, poolInput } from './fixtures';

describe('member count', () => {
  it('a linear pool of 11 members is refused with too_many_members and names the cap', () => {
    const r = validatePool(poolInput(11, { routing: 'linear' }), lookupOf(11));
    expect(r).toMatchObject({ ok: false, code: 'too_many_members' });
    expect((r as { error: string }).error).toContain('at most 10');
  });

  it('a linear pool of exactly 10 is accepted and keeps the given order as priority 1..10', () => {
    const r = validatePool(poolInput(10, { routing: 'linear' }), lookupOf(10));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.members.map((m) => m.priority)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('a breaker pool of 11 is accepted (the 10-member cap is linear only)', () => {
    expect(validatePool(poolInput(11, { routing: 'breaker' }), lookupOf(11)).ok).toBe(true);
  });

  it('one member is refused: one endpoint needs no pool', () => {
    expect(validatePool(poolInput(1), lookupOf(1))).toMatchObject({ ok: false, code: 'too_few_members' });
  });
});

describe('batch deployments', () => {
  it('a GlobalBatch deployment cannot be a member and the refusal names the SKU and the member', () => {
    const lk = lookupOf(3, (i) => (i === 2 ? 'GlobalBatch' : 'GlobalStandard'));
    const r = validatePool(poolInput(3), lk);
    expect(r).toMatchObject({ ok: false, code: 'batch_deployment' });
    expect((r as { error: string }).error).toContain('Member 2');
    expect((r as { error: string }).error).toContain('GlobalBatch');
  });

  it('the same pool on GlobalStandard is accepted (positive pair for the batch refusal)', () => {
    expect(validatePool(poolInput(3), lookupOf(3, () => 'GlobalStandard')).ok).toBe(true);
  });

  it('isBatchSku matches DataZoneBatch and not DataZoneStandard', () => {
    expect(isBatchSku('DataZoneBatch')).toBe(true);
    expect(isBatchSku('DataZoneStandard')).toBe(false);
    expect(isBatchSku(undefined)).toBe(false);
  });
});

describe('capacity and priority', () => {
  it('capacityOf reads the SKU: provisioned = ptu, standard = standard, absent = unknown', () => {
    expect(capacityOf('GlobalProvisionedManaged')).toBe('ptu');
    expect(capacityOf('Standard')).toBe('standard');
    expect(capacityOf(undefined)).toBe('unknown');
  });

  it('preferential puts PTU at priority 1 and pay-as-you-go at 2 whatever the input order', () => {
    const lk = lookupOf(3, (i) => (i === 3 ? 'ProvisionedManaged' : 'Standard'));
    const r = validatePool(poolInput(3, { routing: 'preferential' }), lk);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.members.map((m) => [m.capacity, m.priority])).toEqual([['standard', 2], ['standard', 2], ['ptu', 1]]);
  });

  it('preferential with no PTU member warns that it routes like a balanced pool', () => {
    const r = validatePool(poolInput(2, { routing: 'preferential' }), lookupOf(2));
    expect(r.ok && r.value.warnings.some((w) => w.includes('No member is a provisioned-throughput'))).toBe(true);
  });
});

describe('membership rules', () => {
  it('two members on one endpoint are refused (they share quota)', () => {
    const lk = lookupOf(2);
    const members = [{ endpointId: epId(1), deployment: 'gpt-4o' }, { endpointId: epId(1), deployment: 'gpt-4o' }];
    expect(validatePool(poolInput(2, { members }), lk)).toMatchObject({ ok: false, code: 'duplicate_endpoint' });
  });

  it('a member whose deployment name differs from the public name is refused', () => {
    const members = [{ endpointId: epId(1), deployment: 'gpt-4o' }, { endpointId: epId(2), deployment: 'gpt-4o-eu' }];
    expect(validatePool(poolInput(2, { members }), lookupOf(2))).toMatchObject({ ok: false, code: 'deployment_name_mismatch' });
  });

  it('a deployment the last read did not see is refused with the re-read instruction', () => {
    const lk = lookupOf(2);
    lk.deployments.clear();
    const r = validatePool(poolInput(2), lk);
    expect(r).toMatchObject({ ok: false, code: 'deployment_not_found' });
    expect((r as { error: string }).error).toContain('Re-read');
  });

  it('a key-authenticated endpoint is refused with the reason and the way out', () => {
    const lk = lookupOf(2);
    lk.endpoints.set(epId(2), endpoint(2, { auth: 'key' }));
    const r = validatePool(poolInput(2), lk);
    expect(r).toMatchObject({ ok: false, code: 'key_endpoint_unsupported' });
    expect((r as { error: string }).error).toContain('resource id');
  });

  it('members resolving to different shapes are refused', () => {
    const lk = lookupOf(2);
    lk.endpoints.set(epId(2), endpoint(2, { host: 'acct2.services.ai.azure.com', baseUrl: 'https://acct2.services.ai.azure.com' }));
    lk.deployments.set(`${epId(2)}|gpt-4o`, { endpointId: epId(2), name: 'gpt-4o', skuName: 'Standard', model: 'mistral-large', format: 'Mistral' });
    expect(validatePool(poolInput(2), lk)).toMatchObject({ ok: false, code: 'mixed_shapes' });
  });

  it('a public name with a quote or space is refused (it lands in a URL path and a policy expression)', () => {
    expect(validatePool(poolInput(2, { publicName: 'gpt 4o"x' }), lookupOf(2))).toMatchObject({ ok: false, code: 'invalid_public_name' });
  });

  it('a weight of 0 or 1.5 is refused', () => {
    const members = (w: number) => memberInputs(2).map((m) => ({ ...m, weight: w }));
    expect(validatePool(poolInput(2, { members: members(0) }), lookupOf(2))).toMatchObject({ ok: false, code: 'invalid_weight' });
    expect(validatePool(poolInput(2, { members: members(1.5) }), lookupOf(2))).toMatchObject({ ok: false, code: 'invalid_weight' });
  });
});
