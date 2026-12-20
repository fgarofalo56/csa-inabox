/**
 * Breaking values: a recorded price version overwritten by a second record with the same id (must be 409);
 * an unknown deployment shown with a price of 0 instead of null/"No price"; an unpriced reason that is empty.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryApiplaneRepo } from '../../__tests__/repos/in-memory-repo';
import { allPrices, recordPrice, setCloudOverrides, getCloudOverrides } from '../service';
import { priceDeployments } from '../unpriced';
import { seedRows } from '../seed';
import type { PricingDeps, PricingDoc, PricingStore } from '../types';

const A = { who: 'a@x.com', oid: 'o1', capability: 'tenant-admin' as const };
function deps() {
  const repo = new InMemoryApiplaneRepo<PricingDoc>();
  const audits: string[] = [];
  const store: PricingStore = {
    list: (t, d) => repo.list(t, d),
    get: (t, id) => repo.get(t, id),
    create: async (doc) => { if (await repo.get(doc.tenantId, doc.id)) return false; await repo.upsert(doc); return true; },
    upsert: async (doc) => { await repo.upsert(doc); },
  };
  const d: PricingDeps = { store, writeAudit: async (r) => { audits.push(r.kind); }, now: () => new Date('2026-12-20T00:00:00Z') };
  return { d, audits };
}

describe('recordPrice', () => {
  it('records once, audits pricerecorded, and a repeat is 409 without changing the first', async () => {
    const { d, audits } = deps();
    const input = { cloud: 'AzureUSGovernment' as const, model: 'gpt-4o', deploymentType: 'GlobalStandard', effectiveFrom: '2026-12-01', inputPer1M: 3, outputPer1M: 12, sourceId: 'gov-price-sheet' };
    const first = await recordPrice(d, 't1', A, input);
    expect(first.ok).toBe(true);
    const second = await recordPrice(d, 't1', A, { ...input, inputPer1M: 99 });
    expect(second).toMatchObject({ ok: false, status: 409, code: 'version_exists' });
    const rows = await allPrices(d, 't1');
    const gov = rows.filter((r) => r.layer === 'admin');
    expect(gov).toHaveLength(1);
    expect(gov[0]?.inputPer1M).toBe(3);
    expect(audits).toEqual(['apiplane.pricing.pricerecorded']);
  });
  it('rejects bad dates, non-positive prices and unknown clouds', async () => {
    const { d } = deps();
    const ok = { cloud: 'AzureCloud' as const, model: 'm', deploymentType: 'Standard', effectiveFrom: '2026-01-01', inputPer1M: 1 };
    expect(await recordPrice(d, 't', A, { ...ok, effectiveFrom: '2026-13-45' })).toMatchObject({ ok: false, code: 'invalid_date' });
    expect(await recordPrice(d, 't', A, { ...ok, inputPer1M: 0 })).toMatchObject({ ok: false, code: 'invalid_price' });
    expect(await recordPrice(d, 't', A, { ...ok, cloud: 'Mars' as never })).toMatchObject({ ok: false, code: 'invalid_cloud' });
    expect(await recordPrice(d, 't', A, { ...ok, deploymentType: 'ProvisionedManaged', inputPer1M: undefined })).toMatchObject({ ok: false, code: 'invalid_price' });
  });
  it('versions are tenant-scoped', async () => {
    const { d } = deps();
    await recordPrice(d, 't1', A, { cloud: 'AzureCloud', model: 'm', deploymentType: 'Standard', effectiveFrom: '2026-01-01', inputPer1M: 1 });
    expect((await allPrices(d, 't2')).filter((r) => r.layer === 'admin')).toHaveLength(0);
  });
  it('stores cloud overrides lower-cased and rejects an unknown cloud', async () => {
    const { d } = deps();
    await setCloudOverrides(d, 't', A, { 'Acct.Openai.Azure.com': 'AzureUSGovernment' });
    expect(await getCloudOverrides(d, 't')).toEqual({ 'acct.openai.azure.com': 'AzureUSGovernment' });
    expect(await setCloudOverrides(d, 't', A, { h: 'Mars' })).toMatchObject({ ok: false, code: 'invalid_override' });
  });
});

describe('priceDeployments', () => {
  const dep = (o: object) => ({ endpointId: 'e', endpointName: 'E', host: 'a.openai.azure.com', endpointCloud: 'AzureCloud', deployment: 'd', ...o });
  it('renders No price (null + reason) for an unknown model, next to a priced row with its price', () => {
    const [priced, unknown, govHost, noSku] = priceDeployments([
      dep({ model: 'gpt-4o', deploymentType: 'GlobalStandard' }),
      dep({ model: 'mystery-model', deploymentType: 'GlobalStandard' }),
      dep({ host: 'g.openai.azure.us', model: 'gpt-4o', deploymentType: 'GlobalStandard' }),
      dep({ model: 'gpt-4o' }),
    ], seedRows(), {}, '2026-12-20');
    expect(priced?.price?.inputPer1M).toBe(2.5);
    expect(unknown?.price).toBeNull();
    expect(unknown?.why).toMatch(/No price row for mystery-model/);
    expect(govHost?.price).toBeNull(); // Commercial price must not be applied to a Government host
    expect(govHost?.cloud).toBe('AzureUSGovernment');
    expect(noSku?.why).toMatch(/deployment type/);
  });
  it('an override lets a vanity host price on the right cloud', () => {
    const [r] = priceDeployments([dep({ host: 'vanity.example.org', model: 'gpt-4o', deploymentType: 'Standard' })], seedRows(), { 'vanity.example.org': 'AzureCloud' }, '2026-12-20');
    expect(r?.price?.inputPer1M).toBe(2.75);
  });
});
