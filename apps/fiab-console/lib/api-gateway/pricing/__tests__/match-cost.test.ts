/**
 * Breaking values: matchPrice applying a token row to a Provisioned deployment (or the reverse); a wildcard beating
 * an exact model; a Commercial row priced onto a Government endpoint; a later-dated row not winning; a future-dated
 * row applying early; two equal-rank rows with different prices not flagged tie; 0 shown for an unpriced model.
 */
import { describe, expect, it } from 'vitest';
import { matchPrice } from '../match';
import { provisionedCost, splitByTokenShare, tokenCost, wholeDays } from '../cost';
import { cloudFromHost, resolveCloud } from '../clouds';
import { PRICE_FILE, seedRows } from '../seed';
import type { PriceRow } from '../types';

const row = (o: Partial<PriceRow>): PriceRow => ({
  id: 'r', cloud: 'AzureCloud', model: 'gpt-4o', deploymentType: 'GlobalStandard', billing: 'token', inputPer1M: 2.5, outputPer1M: 10,
  effectiveFrom: '2024-01-01', sourceId: 's', layer: 'seed', ...o,
});
const q = { cloud: 'AzureCloud' as const, model: 'gpt-4o', deploymentType: 'GlobalStandard', at: '2026-12-20' };

describe('matchPrice', () => {
  it('exact model beats wildcard even when the wildcard is newer', () => {
    const m = matchPrice([row({ id: 'wild', model: '*', effectiveFrom: '2026-01-01', inputPer1M: 99 }), row({ id: 'exact' })], q);
    expect(m.ok && m.price.id).toBe('exact');
  });
  it('a token deployment never matches a ptu row, and a Provisioned deployment never matches a token row', () => {
    const ptu = row({ id: 'ptu', model: '*', deploymentType: 'GlobalProvisionedManaged', billing: 'ptu', inputPer1M: undefined, outputPer1M: undefined, ptuPerHour: 1 });
    const tok = row({ id: 'tok', deploymentType: 'GlobalProvisionedManaged' });
    expect(matchPrice([ptu], q)).toEqual({ ok: false, reason: 'no-price' });
    expect(matchPrice([tok], { ...q, deploymentType: 'GlobalProvisionedManaged' })).toEqual({ ok: false, reason: 'no-price' });
    const m = matchPrice([ptu, tok], { ...q, deploymentType: 'GlobalProvisionedManaged' });
    expect(m.ok && m.price.id).toBe('ptu');
  });
  it('never crosses clouds', () => {
    expect(matchPrice([row({})], { ...q, cloud: 'AzureUSGovernment' })).toEqual({ ok: false, reason: 'no-price' });
    const gov = row({ id: 'gov', cloud: 'AzureUSGovernment', inputPer1M: 3 });
    const m = matchPrice([row({}), gov], { ...q, cloud: 'AzureUSGovernment' });
    expect(m.ok && m.price.id).toBe('gov');
  });
  it('latest effectiveFrom on or before the date wins; a future row does not apply', () => {
    const rows = [row({ id: 'old', effectiveFrom: '2024-01-01' }), row({ id: 'new', effectiveFrom: '2026-06-01' }), row({ id: 'future', effectiveFrom: '2027-01-01' })];
    const m = matchPrice(rows, q);
    expect(m.ok && m.price.id).toBe('new');
    const early = matchPrice(rows, { ...q, at: '2025-01-01' });
    expect(early.ok && early.price.id).toBe('old');
  });
  it('an admin-recorded version beats a seed row of equal rank', () => {
    const m = matchPrice([row({ id: 'seed' }), row({ id: 'adm', layer: 'admin', inputPer1M: 1 })], q);
    expect(m.ok && m.price.id).toBe('adm');
  });
  it('flags a tie only when equal-rank rows disagree on the amount', () => {
    const disagree = matchPrice([row({ id: 'a' }), row({ id: 'b', inputPer1M: 3 })], q);
    expect(disagree.ok && disagree.tie).toBe(true);
    expect(disagree.ok && disagree.price.id).toBe('a'); // lowest id, deterministic
    const agree = matchPrice([row({ id: 'a' }), row({ id: 'b' })], q);
    expect(agree.ok && agree.tie).toBe(false);
  });
  it('an unknown model has no price (never 0); a known one has its price', () => {
    const unknown = matchPrice(seedRows(), { cloud: 'AzureCloud', model: 'gpt-9-imaginary', deploymentType: 'GlobalStandard', at: '2026-12-20' });
    expect(unknown).toEqual({ ok: false, reason: 'no-price' });
    const known = matchPrice(seedRows(), { cloud: 'AzureCloud', model: 'gpt-4o', deploymentType: 'GlobalStandard', at: '2026-12-20' });
    expect(known.ok && known.price.inputPer1M).toBe(2.5);
    expect(known.ok && known.price.outputPer1M).toBe(10);
  });
});

describe('seed file', () => {
  it('every price cites a listed source', () => {
    const ids = new Set(PRICE_FILE.sources.map((s) => s.id));
    expect(ids.size).toBeGreaterThan(0);
    for (const p of PRICE_FILE.prices) expect(ids.has(p.sourceId), `${p.id} cites unlisted source ${p.sourceId}`).toBe(true);
  });
  it('is dated, and each source has a URL and a read date', () => {
    expect(PRICE_FILE.readDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const s of PRICE_FILE.sources) { expect(s.url.startsWith('https://')).toBe(true); expect(s.readDate).toMatch(/^\d{4}-\d{2}-\d{2}$/); }
  });
  it('carries no Government rows (Commercial prices are not extrapolated)', () => {
    expect(PRICE_FILE.prices.every((p) => p.cloud === 'AzureCloud')).toBe(true);
  });
});

describe('cost at read time', () => {
  const p = row({});
  it('cached tokens are charged at the input rate', () => {
    const r = tokenCost(p, { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 500_000 });
    expect(r).toEqual({ ok: true, usd: 2.5 * 2 + 10 * 0.5 });
  });
  it('output tokens against a price with no output rate are unpriced, not free', () => {
    expect(tokenCost(row({ outputPer1M: null }), { inputTokens: 1, outputTokens: 5 })).toEqual({ ok: false, reason: 'no-output-price' });
    expect(tokenCost(row({ outputPer1M: null }), { inputTokens: 1_000_000, outputTokens: 0 })).toEqual({ ok: true, usd: 2.5 });
  });
  it('provisioned is whole days, split by token share, idle reported separately', () => {
    expect(wholeDays(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-04T23:59:00Z'))).toBe(3);
    const ptu = row({ billing: 'ptu', model: '*', deploymentType: 'ProvisionedManaged', ptuPerHour: 2, inputPer1M: undefined, outputPer1M: undefined });
    expect(provisionedCost(ptu, 50, 3)).toBe(50 * 2 * 24 * 3);
    expect(splitByTokenShare(100, { a: 75, b: 25 })).toEqual({ byKey: { a: 75, b: 25 }, idleUsd: 0 });
    expect(splitByTokenShare(100, {})).toEqual({ byKey: {}, idleUsd: 100 });
  });
});

describe('cloud inference', () => {
  it('infers from the host suffix and lets an override win', () => {
    expect(cloudFromHost('acct.openai.azure.com')).toBe('AzureCloud');
    expect(cloudFromHost('ACCT.openai.azure.us')).toBe('AzureUSGovernment');
    expect(cloudFromHost('example.org')).toBeUndefined();
    expect(resolveCloud('acct.openai.azure.com', { 'acct.openai.azure.com': 'AzureUSGovernment' })).toBe('AzureUSGovernment');
    expect(resolveCloud('example.org', {})).toBeUndefined();
  });
});
