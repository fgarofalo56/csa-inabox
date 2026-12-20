import { describe, expect, it } from 'vitest';
import { pricesInForce } from '../in-force';
import type { PriceRow } from '../types';

const r = (o: Partial<PriceRow>): PriceRow => ({ id: 'a', cloud: 'AzureCloud', model: 'm', deploymentType: 'Standard', billing: 'token', inputPer1M: 1, effectiveFrom: '2025-01-01', sourceId: 's', layer: 'seed', ...o });

describe('pricesInForce', () => {
  it('keeps one row per key: the latest on or before the date; a later row is excluded until its date', () => {
    const rows = [r({ id: 'a' }), r({ id: 'b', effectiveFrom: '2026-01-01', inputPer1M: 2 })];
    expect(pricesInForce(rows, '2025-06-01').map((x) => x.id)).toEqual(['a']);
    expect(pricesInForce(rows, '2026-06-01').map((x) => x.id)).toEqual(['b']);
    expect(pricesInForce(rows, '2024-01-01')).toEqual([]);
  });
  it('an admin version outranks the seed row, as in matchPrice', () => {
    const rows = [r({ id: 'seed', effectiveFrom: '2026-01-01' }), r({ id: 'adm', layer: 'admin', effectiveFrom: '2025-02-01' })];
    expect(pricesInForce(rows, '2026-06-01').map((x) => x.id)).toEqual(['adm']);
  });
});
