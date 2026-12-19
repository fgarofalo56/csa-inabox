import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BACKING_STORE_BY_SLUG, FABRIC_ITEM_TYPES } from '@/lib/catalog/fabric-item-types';
import { BACKING_KEYS, BACKED_WITHOUT_DOCUMENTED_KEY } from '@/lib/governance/backing-resolver';

describe('backingStore coverage', () => {
  it('every catalog slug has an explicit backingStore (an undefined slug fails, naming it)', () => {
    const missing = FABRIC_ITEM_TYPES.filter((t) => !t.backingStore).map((t) => t.slug);
    expect(missing, `slugs with no backingStore treatment: ${missing.join(', ')}`).toEqual([]);
  });

  it('the map holds no stale slug that left the catalog', () => {
    const slugs = new Set(FABRIC_ITEM_TYPES.map((t) => t.slug));
    const stale = Object.keys(BACKING_STORE_BY_SLUG).filter((s) => !slugs.has(s));
    expect(stale).toEqual([]);
  });

  it('the catalog size is read from the slice sources, so a dropped slug cannot hide', () => {
    const dir = path.resolve(__dirname, '../../catalog/item-types');
    let n = 0;
    for (const f of readdirSync(dir)) {
      if (f === 'types.ts') continue;
      n += (readFileSync(path.join(dir, f), 'utf8').match(/^\s*\{ slug: '/gm) ?? []).length;
    }
    expect(n).toBeGreaterThan(100); // positive control: the pattern matches the real files
    expect(FABRIC_ITEM_TYPES.length).toBe(n);
    expect(Object.keys(BACKING_STORE_BY_SLUG).length).toBe(n);
  });

  it('kind `none` pairs with treatment N and only N (a mismatch fails)', () => {
    for (const t of FABRIC_ITEM_TYPES) {
      const b = t.backingStore!;
      expect(b.kind === 'none', t.slug).toBe(b.treatment === 'N');
    }
  });

  it('agrees with the W0 resolver: every type with a documented backing key is not N, and a gap type is not N', () => {
    const by = new Map(FABRIC_ITEM_TYPES.map((t) => [t.slug, t.backingStore!]));
    for (const slug of [...Object.keys(BACKING_KEYS), ...Object.keys(BACKED_WITHOUT_DOCUMENTED_KEY)]) {
      expect(by.get(slug), `resolver knows ${slug} but catalog lacks it`).toBeDefined();
      expect(by.get(slug)!.treatment, `${slug} has a backing store in the resolver but is N here`).not.toBe('N');
    }
  });

  it('pins the DESIGN s5.4 anchors', () => {
    const b = (s: string) => BACKING_STORE_BY_SLUG[s];
    expect(b('lakehouse')).toEqual({ kind: 'adls', treatment: 'S' });
    expect(b('warehouse')).toEqual({ kind: 'synapse-sql', treatment: 'S' });
    expect(b('kql-database')).toEqual({ kind: 'adx', treatment: 'S' });
    expect(b('eventstream')).toEqual({ kind: 'eventhubs', treatment: 'A' });
    expect(b('data-product')).toEqual({ kind: 'purview-uc', treatment: 'E' });
  });
});
