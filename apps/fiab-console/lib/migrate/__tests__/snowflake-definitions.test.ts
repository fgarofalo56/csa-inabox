/** How the assessment reads the reader's definition flags, and where conditions may appear. */
import { describe, expect, it } from 'vitest';
import { assessInventory, assessObject, type SourceObject } from '@/lib/migrate/assessment';
import { translateArtifact } from '@/lib/migrate/translate';

const GROUPED = 'SELECT country, COUNT(*) AS n FROM t GROUP BY country';
const view = (meta: Record<string, unknown>, rawType = 'VIEW'): SourceObject =>
  ({ kind: 'sql-view', name: 'v', rawType, meta });
const judge = (o: SourceObject) => assessObject(o, 'snowflake');

describe('view definitions from the reader', () => {
  it.each([
    ['a NULL definition', { ddl: null, ddlMissing: 'Snowflake returned no definition text for this view.' }],
    ['an empty string', { ddl: '', ddlMissing: 'Snowflake returned no definition text for this view.' }],
  ])('%s is never auto-convertible and says why', (_label, meta) => {
    const r = judge(view(meta));
    // Red if the missing text is converted as if it were a definition.
    expect(r.verdict).toBe('needs-review');
    expect(r.definitionRead).toBe(false);
    expect(r.verdictReasons).toEqual(['Loom could not read the definition. Snowflake returned no definition text for this view.']);
  });

  it.each([
    ['secure', view({ ddl: GROUPED, secure: true }), 'secure view'],
    ['materialized', view({ ddl: GROUPED }, 'MATERIALIZED VIEW'), 'materialized view'],
  ])('a %s view whose text does not say so still needs review, with no conditions', (_label, obj, words) => {
    // The control: the same text on a plain view converts, with a condition.
    expect(judge(view({ ddl: GROUPED })).conditions?.length).toBeGreaterThan(0);
    const r = judge(obj as SourceObject);
    // Red if the listing's flag is ignored: auto-convertible.
    expect(r.verdict).toBe('needs-review');
    expect(r.conditions).toBeUndefined();
    expect(r.verdictReasons.join(' ')).toContain(words as string);
  });

  it("carries the reader's notes into the report, and no key when there are none", () => {
    const inventory = { sourceType: 'snowflake' as const, objects: [] };
    expect(assessInventory({ ...inventory, notes: ['cut off'] }).notes).toEqual(['cut off']);
    expect('notes' in assessInventory(inventory)).toBe(false);
  });
});

describe('conditions in translation', () => {
  it('are attached to a supported view and not to a needs-review routine', () => {
    expect(translateArtifact({ kind: 'sql-view', name: 'v', sql: GROUPED }).conditions?.length).toBeGreaterThan(0);
    const routine = translateArtifact({ kind: 'stored-routine', name: 'r', sql: GROUPED });
    expect(routine.status).toBe('needs-review');
    // Red if conditions follow the SQL rather than the artifact's status.
    expect(routine.conditions).toBeUndefined();
  });
});
