/**
 * The file check for Delta tables that Synapse Serverless reads with
 * `OPENROWSET(BULK '<table>', FORMAT = 'DELTA')`: every data file that the
 * table's log names is inside the table's folder.
 *
 * `assertDeltaTables` finds the tables in a statement (also inside the text of an
 * `EXEC('...')`) and reads each `_delta_log`: the JSON commits here, and the
 * Parquet checkpoints with a query on the same Serverless connection. A log that
 * cannot be read or names a file elsewhere refuses the statement. Log files do
 * not change once written, so a file that passed is not read again while its etag
 * is the same.
 *
 * A location given relative to an external `DATA_SOURCE` is not resolved here.
 */
import { downloadFile, KNOWN_CONTAINERS, listPaths, pathToHttpsUrlFor } from './adls-client';
import { EndpointRefusedError, storageAccountOf } from './endpoint-host-policy';
import { escapeSqlLiteral } from '@/lib/sql/quoting';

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

interface SqlPart { kind: 'word' | 'string' | 'mark'; value: string }

/** Words, strings and punctuation of T-SQL, without comments. */
function partsOf(sql: string): SqlPart[] {
  const out: SqlPart[] = [];
  const quoted = (start: number, close: string): [string, number] => {
    let value = '';
    let i = start + 1;
    while (i < sql.length) {
      if (sql[i] === close) {
        if (sql[i + 1] !== close) return [value, i + 1];
        i += 1;
      }
      value += sql[i];
      i += 1;
    }
    return [value, i];
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
    } else if (c === "'") {
      const [value, end] = quoted(i, "'");
      out.push({ kind: 'string', value });
      i = end;
    } else if (c === '[' || c === '"') {
      i = quoted(i, c === '[' ? ']' : '"')[1];
      out.push({ kind: 'mark', value: 'name' });
    } else if (/[A-Za-z0-9_@#$]/.test(c)) {
      const start = i;
      while (i < sql.length && /[A-Za-z0-9_@#$]/.test(sql[i])) i += 1;
      // N'...' is a string too.
      if (!(i - start === 1 && /n/i.test(c) && sql[i] === "'")) out.push({ kind: 'word', value: sql.slice(start, i).toUpperCase() });
    } else {
      if (!/\s/.test(c)) out.push({ kind: 'mark', value: c });
      i += 1;
    }
  }
  return out;
}

/** `DELTA`, or a value with other letters, which the server may compare as equal to it. */
const maybeDelta = (format: string | undefined) => format !== undefined && (format.trim().toUpperCase() === 'DELTA' || /[^\x20-\x7e]/.test(format));

/** The locations that a statement reads with `FORMAT = 'DELTA'`. */
export function deltaLocations(sql: string, depth = 0): string[] {
  if (!/openrowset/i.test(sql) || !/delta|[^\x00-\x7f]/i.test(sql)) return [];
  const parts = partsOf(sql);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    if (p.kind === 'string' && depth < 4) out.push(...deltaLocations(p.value, depth + 1));
    if (p.kind !== 'word' || p.value !== 'OPENROWSET') continue;
    const args: SqlPart[] = [];
    let open = 0;
    for (let j = i + 1; j < parts.length; j += 1) {
      if (parts[j].kind === 'mark' && parts[j].value === '(') open += 1;
      if (parts[j].kind === 'mark' && parts[j].value === ')') open -= 1;
      if (open <= 0) break;
      args.push(parts[j]);
    }
    const option = (name: string) => args.findIndex((a, k) => a.kind === 'word' && a.value === name && args[k + 1]?.value === '=');
    const format = option('FORMAT');
    if (format < 0 || !maybeDelta(args[format + 2]?.value) || option('DATA_SOURCE') >= 0) continue;
    // `( BULK 'a'` or `( BULK ( 'a', 'b' )`: the strings before the first option.
    for (const a of args.slice(args[2]?.value === '(' ? 3 : 2)) {
      if (a.kind === 'string') out.push(a.value);
      else if (a.value !== ',') break;
    }
  }
  return out;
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
  return `SELECT TOP ${MAX_CANDIDATES + 1} r.p FROM OPENROWSET(BULK '${escapeSqlLiteral(url)}', FORMAT = 'PARQUET') `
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

/** Refuse a statement that reads a Delta table whose log names a file outside it. */
export async function assertDeltaTables(sql: string, read: CheckpointReader): Promise<void> {
  for (const location of new Set(deltaLocations(sql))) {
    const folders = foldersOf(location);
    if (!folders) {
      throw new EndpointRefusedError(
        `'${location}' is not the address of a Delta table folder. Use https://<account>.dfs.<cloud suffix>/<container>/<folder>, without wildcards.`, 400,
      );
    }
    for (const folder of folders) await checkFolder(folder, read);
  }
}
