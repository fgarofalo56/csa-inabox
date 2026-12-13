/**
 * #5614 - which tables of the SHARED workspace database belong to ONE KQL item,
 * and what to call them. Pure and client-safe (no Azure client, no node:crypto):
 * the BFF routes use it to filter, the editors use it to label.
 *
 * Real names carry the item's id-derived prefix (`t<12 hex>_`); the editor shows
 * the FRIENDLY name (prefix stripped) but every query, insert and command uses
 * the REAL name - `displayName` is a label, never an identifier.
 */

/** The slice of a placement the filter needs (mirrors `KqlPlacement`). */
export interface TableScope {
  mode: 'shared' | 'dedicated' | 'legacy' | 'unresolved';
  tablePrefix: string;
  folder: string;
}

export interface ScopableTable {
  name: string;
  folder?: string;
}

const ITEM_PREFIX_RE = /^t[0-9a-f]{12}_/;

/** True when `name` carries SOME item's id-derived prefix. */
export function hasItemTablePrefix(name: string): boolean {
  return ITEM_PREFIX_RE.test(name);
}

/** The label for a real table name: the prefix stripped when it is this item's, else the name as-is. */
export function friendlyTableLabel(scope: Pick<TableScope, 'tablePrefix'>, real: string): string {
  return scope.tablePrefix && real.startsWith(scope.tablePrefix) && real.length > scope.tablePrefix.length
    ? real.slice(scope.tablePrefix.length)
    : real;
}

/**
 * Does a table / function / view of the shared database belong in THIS item's
 * list? Yes when it carries this item's prefix. No when it carries ANOTHER
 * item's prefix, or sits in another item's folder. Otherwise (a table made by
 * hand with no prefix and no folder, or in this item's folder) yes - the
 * database is shared by the workspace and a hand-made table must not vanish
 * from the item that made it.
 */
export function belongsToItem(entity: ScopableTable, scope: Pick<TableScope, 'tablePrefix' | 'folder'>): boolean {
  if (scope.tablePrefix && entity.name.startsWith(scope.tablePrefix)) return true;
  if (hasItemTablePrefix(entity.name)) return false;
  if (entity.folder && entity.folder !== scope.folder) return false;
  return true;
}

/**
 * Keep only THIS item's tables of a shared database (see {@link belongsToItem}).
 * For a dedicated / legacy database the whole list is the item's.
 * Every result carries `displayName` (the friendly label); `name` stays real.
 */
export function scopeTablesToItem<T extends ScopableTable>(
  tables: readonly T[],
  scope: TableScope,
): Array<T & { displayName: string }> {
  if (scope.mode !== 'shared') return tables.map((t) => ({ ...t, displayName: t.name }));
  const out: Array<T & { displayName: string }> = [];
  for (const t of tables) {
    if (typeof t?.name !== 'string') continue;
    if (belongsToItem(t, scope)) out.push({ ...t, displayName: friendlyTableLabel(scope, t.name) });
  }
  return out;
}

/** Client-side narrowing of a plain list of real table names (pickers fed by routes that list the whole database). */
export function scopeTableNames(names: readonly string[], scope: Partial<TableScope> | null | undefined): string[] {
  if (!scope || scope.mode !== 'shared' || !scope.tablePrefix) return [...names];
  const s = { tablePrefix: scope.tablePrefix, folder: scope.folder || '' };
  return names.filter((n) => typeof n === 'string' && belongsToItem({ name: n }, s));
}
