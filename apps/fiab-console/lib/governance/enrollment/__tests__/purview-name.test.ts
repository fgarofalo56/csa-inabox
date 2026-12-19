import { describe, expect, it } from 'vitest';
import { PURVIEW_NAME_MAX, PURVIEW_NAME_MIN, PURVIEW_NAME_RE, purviewName } from '../purview-name';

describe('purviewName', () => {
  it('turns "My Lakehouse (x)" into the exact sanitised name (breaks if spaces/parens/underscore survive)', () => {
    expect(purviewName('source', 'My Lakehouse (x)', 'id1')).toBe('My-Lakehouse-x');
  });

  it('never emits an underscore, double hyphen or edge hyphen (Learn: letters, digits, single hyphens)', () => {
    for (const raw of ['a__b', '--a--b--', 'a - b', 'Café Données', 'x_y z']) {
      const n = purviewName('scan', raw, 'id');
      expect(n, raw).toMatch(PURVIEW_NAME_RE);
    }
    expect(purviewName('scan', 'Café Données', 'id')).toBe('Cafe-Donnees');
  });

  it('cuts a 64-char input to <=63 (a 64-char return fails)', () => {
    const n = purviewName('source', 'a'.repeat(64), 'id');
    expect(n.length).toBe(63);
    expect(n.length).toBeLessThanOrEqual(PURVIEW_NAME_MAX);
  });

  it('does not leave a trailing hyphen when the cut lands on one', () => {
    const raw = 'a'.repeat(62) + ' b'; // sanitised 'aaa...a-b' (64): cut at 63 ends in '-'
    const n = purviewName('source', raw, 'id');
    expect(n).toBe('a'.repeat(62));
    expect(n).toMatch(PURVIEW_NAME_RE);
  });

  it('gives a colliding second input a deterministic suffix and keeps it <=63', () => {
    const taken = new Map([['a'.repeat(63), 'owner-1']]);
    const first = purviewName('source', 'a'.repeat(70), 'owner-2', taken);
    const again = purviewName('source', 'a'.repeat(70), 'owner-2', taken);
    expect(first).toBe(again);
    expect(first).not.toBe('a'.repeat(63));
    expect(first.length).toBeLessThanOrEqual(PURVIEW_NAME_MAX);
    expect(first).toMatch(/-[0-9a-f]{6}$/);
    // the owner of the plain name keeps it: no suffix when the id matches
    expect(purviewName('source', 'a'.repeat(70), 'owner-1', taken)).toBe('a'.repeat(63));
  });

  it('suffixes only on collision (an uncontended name carries no suffix)', () => {
    expect(purviewName('source', 'Sales', 'id', new Map([['Other', 'x']]))).toBe('Sales');
  });

  it('falls back to kind + suffix for names with nothing sanitisable or under 3 chars', () => {
    for (const raw of ['', '   ', '!!!', '日本語', 'ab']) {
      const n = purviewName('collection', raw, 'id9');
      expect(n.length, raw).toBeGreaterThanOrEqual(PURVIEW_NAME_MIN);
      expect(n, raw).toMatch(PURVIEW_NAME_RE);
      expect(n.startsWith('collection-'), raw).toBe(true);
    }
  });
});
