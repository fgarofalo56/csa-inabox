/**
 * SQL by table name over one lakehouse: each name becomes a query of the WITH
 * clause that reads the files of the Delta table with that name. The caller can
 * open the lakehouse. The result is only text: it runs through
 * `runOverWorkspaceLakehouses`, which decides which files may be read.
 */
import { lakehouseStorageWithheldFields, resolveLakehouseStorage } from '@/lib/azure/lakehouse-abfss';
import { isDeltaFolder, listTableFolders, type LakehouseRoot, type TableFolder } from '@/lib/azure/synapse-catalog-client';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';
import { lexTsql, type TsqlToken } from '@/lib/sql/tsql-lexer';
import { tsqlNamedTables } from '@/lib/sql/tsql-named-tables';
import type { WorkspaceItem } from '@/lib/types/workspace';

type Lakehouse = Pick<WorkspaceItem, 'id' | 'workspaceId' | 'displayName'>;
type Failed = { error: string; status: 404 | 409 | 502 };
const lower = (s: string) => s.trim().toLowerCase();
/** How many tables a text names. */
const MAX_NAMES = 50;

interface TableList { at: LakehouseRoot; folders: TableFolder[] }

/** `work` over the storage of `lakehouse`, or that the storage did not answer. */
async function reading<T>(lakehouse: Lakehouse, work: () => Promise<T>): Promise<T | Failed> {
  try {
    return await work();
  } catch (e) {
    return { status: 502, error: `Loom could not list the tables of the lakehouse "${lakehouse.displayName}": ${String((e as Error)?.message ?? e).slice(0, 200)}` };
  }
}

/** The table folders in the storage of `lakehouse`. */
export async function tablesOf(lakehouse: Lakehouse): Promise<TableList | Failed> {
  const found = await resolveLakehouseStorage(lakehouse.id, lakehouse.workspaceId);
  if (!found.ok) return { status: 409, error: lakehouseStorageWithheldFields(found.reason)?.error ?? 'Loom found no storage for this lakehouse.' };
  const { container, root, abfss } = found.bound;
  const at = { container, root, account: /@([^./]+)\./.exec(abfss)?.[1] };
  return reading(lakehouse, async () => ({ at, folders: await listTableFolders(at) }));
}

/** Names of the Delta tables among the first folders, and whether there are more folders. */
export async function someDeltaTables(lakehouse: Lakehouse): Promise<{ names: string[]; more: boolean } | Failed> {
  const list = await tablesOf(lakehouse);
  if ('error' in list) return list;
  const first = list.folders.slice(0, MAX_NAMES);
  return reading(lakehouse, async () => {
    const delta = await Promise.all(first.map((t) => isDeltaFolder(list.at, t)));
    return { names: first.filter((_, i) => delta[i]).map((t) => t.name), more: list.folders.length > MAX_NAMES };
  });
}

/** A SELECT of all rows of `table`. */
export const selectDelta = (table: Pick<TableFolder, 'bulkUrl'>): string =>
  `SELECT * FROM OPENROWSET(BULK N'${escapeSqlLiteral(table.bulkUrl)}', FORMAT = 'DELTA') AS r`;

/** The one Delta table for which `matches` holds; only folders that match are read. `name` is for the refusal. */
export async function deltaTableWhere(list: TableList, name: string, lakehouse: Lakehouse, matches: (t: TableFolder) => boolean): Promise<TableFolder | Failed> {
  const near = list.folders.filter(matches);
  const delta = await reading(lakehouse, () => Promise.all(near.map((t) => isDeltaFolder(list.at, t))));
  if ('error' in delta) return delta;
  const found = near.filter((_, i) => delta[i]);
  if (found.length === 1) return found[0];
  if (found.length) return { status: 409, error: `The lakehouse "${lakehouse.displayName}" has more than one Delta table "${name}".` };
  const known = list.folders.map((t) => t.name).slice(0, MAX_NAMES).join(', ') || 'none';
  return { status: 404, error: `The lakehouse "${lakehouse.displayName}" has no Delta table "${name}". Its table folders: ${known}. Name a table without a schema.` };
}

/**
 * The one table that `name` means. A lakehouse has no schemas, so only
 * `dbo`, the container or the lakehouse may stand before the name.
 */
export function deltaTableNamed(list: TableList, name: string, lakehouse: Lakehouse): Promise<TableFolder | Failed> {
  const asked = lower(name);
  const databases = [lower(lakehouse.displayName ?? ''), lower(lakehouse.id)];
  return deltaTableWhere(list, name, lakehouse, (t) => {
    const own = lower(t.name);
    if (asked === own) return true;
    if (!asked.endsWith(`.${own}`)) return false;
    const schemas = ['dbo', lower(t.schema)];
    const before = asked.slice(0, -own.length - 1);
    return [...schemas, ...databases, ...databases.flatMap((db) => schemas.map((s) => `${db}.${s}`))].includes(before);
  });
}

const isName = (t: TsqlToken | undefined) => t?.kind === 'word' || t?.kind === 'quoted-ident';
const isDot = (t: TsqlToken | undefined) => t?.kind === 'punct' && t.text === '.';

const isPunct = (t: TsqlToken | undefined, text: string) => t?.kind === 'punct' && t.text === text;

/** The names that the WITH clause at the start of a query gives. */
function withNames(tokens: TsqlToken[]): string[] {
  const names: string[] = [];
  let at = 1;
  while (isName(tokens[at])) {
    names.push(lower(tokens[at].value));
    // The columns, when there are some, then AS and the query in parentheses.
    let depth = 0;
    let query = false;
    for (at += 1; at < tokens.length; at += 1) {
      const t = tokens[at];
      if (isPunct(t, '(')) depth += 1;
      else if (isPunct(t, ')')) depth -= 1;
      else if (!depth && lower(t.text) === 'as') query = true;
      if (query && !depth && isPunct(t, ')')) break;
    }
    if (!isPunct(tokens[at + 1], ',')) break;
    at += 2;
  }
  return names;
}

/** `sql` with the tables it names read from the files of `lakehouse`. */
export async function readTablesFromFiles(sql: string, lakehouse: Lakehouse): Promise<{ sql: string } | Failed> {
  const named = tsqlNamedTables(sql);
  const names = named.tables.filter((t) => !t.startsWith('information_schema.'));
  const lexed = lexTsql(sql);
  // The check before the run refuses a query that Loom cannot follow.
  if (named.problem || !names.length || !lexed.ok) return { sql };
  const list = await tablesOf(lakehouse);
  if ('error' in list) return list;

  const { tokens } = lexed;
  const ownWith = tokens[0].kind === 'word' && lower(tokens[0].text) === 'with';
  const own = ownWith ? withNames(tokens) : [];
  const tableOf = new Map<string, TableFolder>();
  for (const [i, table] of (await Promise.all(names.map((name) => deltaTableNamed(list, name, lakehouse)))).entries()) {
    if ('error' in table) return table;
    if (own.includes(lower(table.name))) {
      return { status: 409, error: `The WITH clause of the query uses the name "${table.name}", and the query also reads the table with that name. Use another name in the WITH clause.` };
    }
    tableOf.set(names[i], table);
  }

  // From the last token to the first, so that the positions before it stay right.
  let text = sql;
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    if (!isName(tokens[i]) || isDot(tokens[i - 1])) continue;
    let name = '';
    for (let at = i; isName(tokens[at]); at += 2) {
      name += tokens[at].value.toLowerCase();
      const table = at > i ? tableOf.get(name) : undefined;
      if (table) {
        text = text.slice(0, tokens[i].pos) + bracket(table.name) + text.slice(tokens[at].pos + tokens[at].text.length);
        break;
      }
      if (!isDot(tokens[at + 1])) break;
      name += '.';
    }
  }

  const files = [...new Set(tableOf.values())].map((t) => `${bracket(t.name)} AS (${selectDelta(t)})`).join(', ');
  const start = tokens[0].pos;
  return { sql: `WITH ${files}${ownWith ? `,${text.slice(start + 'with'.length)}` : ` ${text.slice(start)}`}` };
}
