/**
 * The file check for Delta tables that Synapse Serverless reads with
 * `OPENROWSET(BULK '<table>', FORMAT = 'DELTA')`: every data file that the
 * table's log names is inside the table's folder.
 *
 * `assertDeltaTables` finds the tables in a statement (`delta-sql-scan.ts`) and
 * reads each `_delta_log`: the JSON commits here, and the Parquet checkpoints with
 * a query on the same Serverless connection. A log that cannot be read or names a
 * file elsewhere refuses the statement. Log files do not change once written, so
 * a file that passed is not read again while its etag is the same.
 *
 * With the database of the connection it also follows the names in the statement:
 * views, functions and procedures by their definition, external tables by their
 * location, and an external `DATA_SOURCE` by its address. The Console reads the
 * log with its own identity, so a table behind another credential is refused
 * unless that identity can read the account too. A statement that cannot be
 * followed is refused: dynamic SQL that is not one literal, a name the catalog
 * does not have, a synonym, or an object the same batch creates.
 */
import { deltaLocations, maybeDelta, scanSql, type NamedObject, type SqlScan } from './delta-sql-scan';
import { downloadFile, KNOWN_CONTAINERS, listPaths, pathToHttpsUrlFor } from './adls-client';
import { EndpointRefusedError, storageAccountOf } from './endpoint-host-policy';
import { bracket, escapeSqlLiteral } from '@/lib/sql/quoting';

/** The folder of a Delta table that holds its log. */
export const DELTA_LOG_FOLDER = '_delta_log';

/** Does a storage path point at a Delta log folder or into one? */
export function isDeltaLogPath(path: string): boolean {
  return path.split(/[\\/]/).some((s) => s.toLowerCase() === DELTA_LOG_FOLDER);
}

/** Why a file may not be written at this container and path, or null when it may. */
export function lakeWriteRefusal(container: unknown, path: unknown): string | null {
  if (!KNOWN_CONTAINERS.some((c) => c === container)) return `The container is one of ${KNOWN_CONTAINERS.join(', ')}.`;
  return isDeltaLogPath(String(path ?? '')) ? 'Loom does not write files in a _delta_log folder.' : null;
}

/** Is `path`, as a Delta log writes it (percent-encoded), a file inside the table's folder? */
export function isInsideTable(path: string): boolean {
  let p = path;
  for (let round = 0; round < 5; round += 1) {
    if (!p || p.startsWith('/') || p.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(p)) return false;
    if (p.split('/').some((s) => s === '.' || s === '..')) return false;
    let next: string;
    try { next = decodeURIComponent(p); } catch { return !/%(?:2e|2f|5c|25)/i.test(p); }
    if (next === p) return true;
    p = next;
  }
  return false;
}

/**
 * The `path` values of the action in one line. A repeated key counts each time.
 * A deletion vector stored by absolute path (`storageType: "p"`) counts as `/`.
 */
function pathsIn(line: string): string[] {
  const out: string[] = [];
  let key: string | null = null;
  let depth = 0;
  for (const m of line.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (m[0] === '{') { depth += 1; key = null; continue; }
    if (m[0] === '}') { depth -= 1; continue; }
    const raw = m[1] === undefined ? m[0] : m[0].slice(0, m[0].length - m[1].length);
    const value = JSON.parse(raw) as string;
    if (m[1] !== undefined) key = value.toLowerCase();
    // Deeper down, `path` is a partition column or a tag.
    else {
      if (key === 'path' && depth === 2) out.push(value);
      if (key === 'storagetype' && depth === 3 && value === 'p') out.push('/');
      key = null;
    }
  }
  return out;
}

/** Does every data file that a JSON commit names sit inside the table? */
export function commitStaysInside(text: string): boolean {
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let action: unknown;
    try { action = JSON.parse(line); } catch { return false; }
    if (!action || typeof action !== 'object') return false;
    const names = Object.keys(action).map((k) => k.toLowerCase());
    if (!names.some((k) => k === 'add' || k === 'cdc' || k === 'sidecar')) continue;
    if (!pathsIn(line).every(isInsideTable)) return false;
  }
  return true;
}

export interface DeltaFolder { account: string; container: string; path: string }

/** The storage folders a location may mean: as written and percent-decoded. */
function foldersOf(location: string): DeltaFolder[] | null {
  const text = location.trim();
  let host: string;
  let rest: string;
  const abfss = /^abfss:\/\/([^@/]+)@([^/]+)\/(.*)$/i.exec(text);
  const https = /^https:\/\/([^/]+)\/(.*)$/i.exec(text);
  if (abfss) { host = abfss[2]; rest = `${abfss[1]}/${abfss[3]}`; }
  else if (https) { host = https[1]; rest = https[2]; }
  else return null;
  const account = storageAccountOf(host.toLowerCase());
  if (!account) return null;
  const spellings = new Set([rest]);
  try { spellings.add(decodeURIComponent(rest)); } catch { /* read as written */ }
  const out: DeltaFolder[] = [];
  for (const s of spellings) {
    const [container, ...segments] = s.split('/').filter(Boolean);
    if (!container || !segments.length || /[*?#\\]/.test(s) || segments.some((x) => x === '.' || x === '..')) return null;
    out.push({ account, container, path: segments.join('/') });
  }
  return out;
}

const MAX_LOG_FILES = 20_000;
const PARALLEL = 16;
const passed = new Set<string>();

/** Test hook: forget which log files passed. */
export function resetDeltaLogCache(): void {
  passed.clear();
}

/** Rows (one path each) of the checkpoint paths that need a closer look. */
export type CheckpointReader = (sql: string) => Promise<unknown[][]>;
const MAX_CANDIDATES = 1000;

/** A checkpoint's paths with a character that could leave the folder; `isInsideTable` decides. */
export function checkpointSql(url: string): string {
  // The characters as written, percent-encoded once, or twice (`%252E`).
  const odd = ['%..%', '/%', '[%]%', '%\\%', '%:%', '%[%]2[eE]%', '%[%]252[eE]%', '%[%]5[cC]%', '%[%]255[cC]%', '%[%]2525%', '%[%]3[aA]/%'];
  return `SELECT TOP ${MAX_CANDIDATES + 1} r.p FROM OPENROWSET(BULK N'${escapeSqlLiteral(url)}', FORMAT = 'PARQUET') `
    + `WITH (p VARCHAR(MAX) '$.add.path') AS r WHERE ${odd.map((o) => `r.p LIKE '${o}'`).join(' OR ')}`;
}

async function checkFolder(folder: DeltaFolder, read: CheckpointReader): Promise<void> {
  const { account, container, path } = folder;
  const shown = `${container}/${path}`;
  const cannot = (e: unknown) => new EndpointRefusedError(
    `Loom could not check the files of the Delta table ${shown} (${e instanceof Error ? e.message : String(e)}), so it was not read.`, 503,
  );
  let entries: Awaited<ReturnType<typeof listPaths>>;
  try {
    entries = await listPaths(container, `${path}/${DELTA_LOG_FOLDER}`, MAX_LOG_FILES + 1, account);
  } catch (e) {
    // Without a log there is nothing to follow, and the engine reports that itself.
    if ((e as { statusCode?: number })?.statusCode === 404) return;
    throw cannot(e);
  }
  if (entries.length > MAX_LOG_FILES) throw cannot(`its log has more than ${MAX_LOG_FILES} files`);
  const key = (f: { name: string; etag?: string }) => `${account}/${container}/${f.name}|${f.etag}`;
  const files = entries.filter((f) => !f.isDirectory && /\.(?:json|parquet)$/i.test(f.name) && !(f.etag && passed.has(key(f))));
  const checkOne = async (f: (typeof files)[number]) => {
    let inside: boolean;
    try {
      if (/\.json$/i.test(f.name)) {
        inside = commitStaysInside((await downloadFile(container, f.name, account)).body.toString('utf8'));
      } else {
        const rows = await read(checkpointSql(pathToHttpsUrlFor(account, container, f.name)));
        inside = rows.length <= MAX_CANDIDATES && rows.every((r) => isInsideTable(String(r[0] ?? '')));
      }
    } catch (e) {
      throw cannot(e);
    }
    if (!inside) {
      throw new EndpointRefusedError(`The log of the Delta table ${shown} has an entry that is not a file inside the table's folder, so the table was not read.`);
    }
    if (f.etag) {
      if (passed.size > 200_000) passed.clear();
      passed.add(key(f));
    }
  };
  for (let i = 0; i < files.length; i += PARALLEL) await Promise.all(files.slice(i, i + PARALLEL).map(checkOne));
}

const MAX_ROUNDS = 12;
const inList = (names: Iterable<string>) => [...names].map((n) => `N'${escapeSqlLiteral(n)}'`).join(', ');

type Cell = string | null;

/** Rows of a catalog query, or a refusal when they cannot be read in full. */
async function catalogRows(read: CheckpointReader, sql: string): Promise<Cell[][]> {
  let rows: unknown[][];
  try {
    rows = await read(sql);
  } catch (e) {
    throw new EndpointRefusedError(`Loom could not check which files this statement reads (${e instanceof Error ? e.message : String(e)}), so it was not run.`, 503);
  }
  if (rows.length >= 5000) throw new EndpointRefusedError('This statement names too many tables to check, so it was not run.', 400);
  return rows.map((r) => r.map((v) => (v === null || v === undefined ? null : String(v))));
}

/** `path` under the address `base` of an external data source. */
function under(base: Cell | undefined, path: Cell | undefined, what: string): string {
  if (!base || typeof path !== 'string' || path.includes('://')) {
    throw new EndpointRefusedError(`Loom could not find the folder that ${what} reads, so the statement was not run.`, 400);
  }
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end -= 1;
  return `${base.slice(0, end)}/${path}`;
}

/** Object types whose files are known: by their definition, and by the external table's location. */
const MODULE_TYPES = new Set(['V', 'P', 'FN', 'IF', 'TF']);
const TABLE_TYPES = new Set(['U', 'ET']);

/** A name as the server may compare it: without case, accents, width and trailing spaces. */
const comparable = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').trimEnd().toLowerCase();

const notFollowed = (why: string) => new EndpointRefusedError(`Loom could not follow what this statement reads, so it was not run. ${why}`, 400);

/** Does the batch create or change something that it also reads? */
function readsWhatItCreates(creates: string[], used: Set<string>): string | undefined {
  const names = new Set([...used].map(comparable));
  return creates.find((c) => names.has(comparable(c)) || (names.size > 0 && /[^\x20-\x7e]/.test(comparable(c))));
}

/** The Delta locations that a statement reads through a data source, a view, or an external table, however deep. */
async function namedLocations(first: SqlScan, database: string, read: CheckpointReader): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  /** What the statement creates, and the names it uses. */
  const creates: string[] = [];
  const used = new Set<string>();
  /** What to look at next: a scan, and the database its names belong to. */
  let todo: { scan: SqlScan; home: string }[] = [{ scan: first, home: database }];
  /** `[database, name]` of what the catalog lists. */
  const found = new Set<string>();
  for (let round = 0; todo.length; round += 1) {
    if (round >= MAX_ROUNDS) throw new EndpointRefusedError('This statement goes through too many views to check, so it was not run.', 400);
    const names = new Map<string, Set<string>>();
    /** Names the catalog has to know, each with the databases it may be in. */
    const needed: { name: string; in: string[] }[] = [];
    for (const { scan, home } of todo) {
      if (scan.refusals.length) throw notFollowed(scan.refusals[0]);
      creates.push(...scan.creates);
      const homes = [home, ...scan.databases];
      const want = (o: NamedObject) => {
        const dbs = o.database ? [o.database] : homes;
        if (o.mustExist) {
          used.add(o.name);
          needed.push({ name: o.name, in: dbs });
        }
        for (const db of dbs) {
          const key = JSON.stringify([db, o.name]);
          if (seen.has(key)) continue;
          seen.add(key);
          names.set(db, (names.get(db) ?? new Set<string>()).add(o.name));
        }
      };
      scan.objects.forEach(want);
      for (const r of scan.reads) {
        if (r.source === undefined) {
          out.push(r.location);
          continue;
        }
        used.add(r.source);
        const what = `the external data source '${r.source}'`;
        const found = (await Promise.all(homes.map((db) => catalogRows(
          read, `SELECT ds.name AS n, ds.location AS l FROM ${bracket(db)}.sys.external_data_sources ds WHERE ds.name = N'${escapeSqlLiteral(r.source!)}'`,
        )))).flat();
        if (!found.length) under(null, null, what);
        for (const [, location] of found) out.push(under(location, r.location, what));
      }
    }
    const next: typeof todo = [];
    await Promise.all([...names].map(async ([db, set]) => {
      const from = `${bracket(db)}.sys`;
      const [objects, tables] = await Promise.all([
        catalogRows(read, `SELECT o.name AS n, m.definition AS d, RTRIM(o.type) AS t FROM ${from}.objects o `
          + `LEFT JOIN ${from}.sql_modules m ON m.object_id = o.object_id WHERE o.name IN (${inList(set)})`),
        catalogRows(read, `SELECT t.name AS n, t.location AS p, s.location AS b, f.format_type AS f, s.name AS s FROM ${from}.external_tables t `
          + `LEFT JOIN ${from}.external_data_sources s ON s.data_source_id = t.data_source_id `
          + `LEFT JOIN ${from}.external_file_formats f ON f.file_format_id = t.file_format_id WHERE t.name IN (${inList(set)})`),
      ]);
      const located = new Set(tables.map(([name]) => String(name).toLowerCase()));
      for (const [name, definition, type] of objects) {
        // A synonym, a table that is not external, or a module without text.
        if (MODULE_TYPES.has(type ?? '') ? !definition : !TABLE_TYPES.has(type ?? '') || !located.has(String(name).toLowerCase())) under(null, null, `'${name}'`);
        found.add(JSON.stringify([db, String(name).toLowerCase()]));
        if (definition) next.push({ scan: scanSql(definition, true), home: db });
      }
      for (const [name, path, base, format, source] of tables) {
        found.add(JSON.stringify([db, String(name).toLowerCase()]));
        if (source) used.add(source);
        // Without a format it may be Delta, which takes no wildcard.
        const delta = format === null ? !/[*?]/.test(path ?? '') : maybeDelta(format);
        if (delta) out.push(under(base, path, `the external table '${name}'`));
      }
    }));
    const missing = needed.find((n) => !n.in.some((db) => found.has(JSON.stringify([db, n.name.toLowerCase()]))));
    if (missing) {
      const system = /^(?:sys|sp_|xp_|fn_|dm_)/i.test(missing.name);
      throw new EndpointRefusedError(
        system ? `'${missing.name}' is not listed by database ${missing.in.map((d) => `'${d}'`).join(' or ')}, or is a system object that is not followed here. The statement was not run.`
          : `Invalid object name '${missing.name}': database ${missing.in.map((d) => `'${d}'`).join(' or ')} does not list it, so the statement was not run.`, 400,
      );
    }
    todo = next;
  }
  const own = readsWhatItCreates(creates, used);
  if (own) {
    throw new EndpointRefusedError(`This statement creates '${own}' and reads in the same batch, so it was not run. Create it first, then read it in a second statement.`, 400);
  }
  return out;
}

/**
 * Refuse a statement that reads a Delta table whose log names a file outside it.
 * `database` is the Serverless database the statement runs in; without it only
 * the locations written in the statement are checked.
 */
export async function assertDeltaTables(sql: string, read: CheckpointReader, database?: string): Promise<void> {
  const scan = scanSql(sql);
  if (database === undefined && (scan.locationRefused || (scan.unreadable && /openrowset/i.test(sql)))) throw notFollowed(scan.refusals[0]);
  const locations = database === undefined ? deltaLocations(sql) : await namedLocations(scan, database, read);
  for (const location of new Set(locations)) {
    const folders = foldersOf(location);
    if (!folders) {
      throw new EndpointRefusedError(
        `'${location}' is not the address of a Delta table folder. Use https://<account>.dfs.<cloud suffix>/<container>/<folder>, without wildcards.`, 400,
      );
    }
    for (const folder of folders) await checkFolder(folder, read);
  }
}
