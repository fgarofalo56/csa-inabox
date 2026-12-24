/**
 * The data files of an Iceberg table's current snapshot, for a read that names
 * each file.
 *
 * Iceberg metadata holds full addresses, so an engine that is given a table
 * folder reads whatever the metadata names. Here Loom reads the metadata itself
 * (table metadata, manifest list, manifests), requires every address to be a file
 * inside the table's own folder, and gives the engine that list of Parquet files
 * (`buildIcebergFilesSql` in `duckdb-client.ts`). The engine does not read the
 * metadata, so a later change to it does not change which files are read.
 *
 * A table that a plain Parquet read would show wrongly is refused with the
 * reason: row-level deletes, columns that were renamed or changed type, format
 * version 3, or data files that are not Parquet.
 */
import { EndpointRefusedError, storageAccountOf } from './endpoint-host-policy';
import { isInsideTable } from './delta-log-check';
import { downloadFile, listPaths } from './adls-client';
import { readAvro } from './avro-read';

export interface IcebergTableFiles {
  /** Paths in the container. Empty for a table without rows. */
  files: string[];
  /** The columns of the current schema, in order. */
  columns: string[];
}

const MAX_METADATA_ENTRIES = 20_000;
const MAX_DATA_FILES = 5_000;
const MAX_METADATA_BYTES = 128 * 1024 * 1024;
const PARALLEL = 8;

interface Field { id: number; name: string; type: unknown }
interface TableMetadata {
  'format-version'?: number;
  'current-schema-id'?: number;
  schemas?: { 'schema-id'?: number; fields?: Field[] }[];
  schema?: { fields?: Field[] };
  'partition-specs'?: { fields?: unknown[] }[];
  'current-snapshot-id'?: number | null;
  snapshots?: { 'snapshot-id': number; 'manifest-list'?: string }[];
  properties?: Record<string, string>;
}

const refuse = (message: string, status: 400 | 403 | 503 = 400) => new EndpointRefusedError(message, status);

/** The path in `container` of an address in the metadata, or null when it is not a file in the table's folder. */
export function icebergFileInTable(address: string, account: string, container: string, table: string): string | null {
  const sep = address.indexOf('://');
  if (sep < 0) return null;
  const scheme = address.slice(0, sep).toLowerCase();
  const rest = address.slice(sep + 3);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const authority = rest.slice(0, slash);
  let path = rest.slice(slash + 1);
  let host = authority;
  let named = '';
  if (['abfss', 'abfs', 'wasbs', 'wasb'].includes(scheme)) {
    const at = authority.indexOf('@');
    if (at < 0) return null;
    named = authority.slice(0, at);
    host = authority.slice(at + 1);
  } else if (scheme === 'https' || scheme === 'azure') {
    const next = path.indexOf('/');
    if (next < 0) return null;
    named = path.slice(0, next);
    path = path.slice(next + 1);
  } else {
    return null;
  }
  if (storageAccountOf(host.toLowerCase()) !== account.toLowerCase() || named !== container || !path.startsWith(`${table}/`)) return null;
  const inside = path.slice(table.length + 1);
  // The engine would take these for a pattern, or for the end of the path.
  for (const c of inside) if ('*?[]{}#'.includes(c) || c < ' ') return null;
  return isInsideTable(inside) && !inside.split('/').includes('') ? path : null;
}

/** `v7.metadata.json` and `00007-<uuid>.metadata.json` are both version 7. */
function versionOf(name: string): number | null {
  if (!name.endsWith('.metadata.json')) return null;
  let digits = '';
  for (const c of name.startsWith('v') ? name.slice(1) : name) {
    if (c < '0' || c > '9') break;
    digits += c;
  }
  return digits && digits.length < 15 ? Number(digits) : null;
}

/** The columns to read by name, when a name means the same column in every file. */
function columnsOf(meta: TableMetadata): string[] {
  const schemas = meta.schemas?.length ? meta.schemas : meta.schema ? [{ ...meta.schema, 'schema-id': meta['current-schema-id'] }] : [];
  const current = schemas.length === 1 ? schemas[0] : schemas.find((s) => s['schema-id'] === meta['current-schema-id']);
  if (!current?.fields?.length) throw refuse('The Iceberg metadata of this table has no current schema, so it was not read.');
  const byId = new Map<number, string>();
  const byName = new Map<string, string>();
  for (const f of schemas.flatMap((s) => s.fields ?? [])) {
    const type = typeof f.type === 'string' ? 'simple' : JSON.stringify(f.type);
    const column = JSON.stringify([f.id, f.name, type]);
    if ((byId.get(f.id) ?? column) !== column || (byName.get(f.name.toLowerCase()) ?? column) !== column) {
      throw refuse(`The column '${f.name}' of this Iceberg table was renamed or replaced, so its files cannot be read by name here. Open the table in a notebook, or ask a tenant admin.`);
    }
    byId.set(f.id, column);
    byName.set(f.name.toLowerCase(), column);
  }
  if (meta.properties?.['schema.name-mapping.default'] && meta['partition-specs']?.some((s) => s.fields?.length)) {
    throw refuse('The files of this partitioned Iceberg table may lack its partition columns, so it cannot be read here. If it is also a Delta table, choose the Delta format.');
  }
  return current.fields.map((f) => f.name);
}

/**
 * The files to read for the Iceberg table in the folder `table`, which the caller
 * has shown the user may read. Throws {@link EndpointRefusedError}.
 */
export async function icebergTableFiles(account: string, container: string, table: string): Promise<IcebergTableFiles> {
  const shown = `${container}/${table}`;
  const cannot = (e: unknown) => (e instanceof EndpointRefusedError ? e : refuse(
    `Loom could not read the Iceberg metadata of ${shown} (${e instanceof Error ? e.message : String(e)}), so the table was not read.`, 503,
  ));
  let entries: Awaited<ReturnType<typeof listPaths>>;
  try {
    entries = await listPaths(container, `${table}/metadata`, MAX_METADATA_ENTRIES + 1, account);
  } catch (e) {
    if ((e as { statusCode?: number })?.statusCode === 404) throw refuse(`${shown} is not an Iceberg table: it has no metadata folder.`);
    throw cannot(e);
  }
  const sizes = new Map(entries.filter((f) => !f.isDirectory).map((f) => [f.name, f.size ?? 0]));
  if (entries.length > MAX_METADATA_ENTRIES) throw refuse(`The Iceberg table ${shown} has more than ${MAX_METADATA_ENTRIES} metadata files. Expire old snapshots and retry.`);

  let budget = MAX_METADATA_BYTES;
  /** A file of the metadata folder, which must be in the listing. */
  const load = async (path: string): Promise<Buffer> => {
    const size = sizes.get(path);
    if (size === undefined) throw refuse(`The Iceberg metadata of ${shown} names '${path}', which is not in its metadata folder, so the table was not read.`, 403);
    budget -= size;
    if (budget < 0) throw refuse(`The Iceberg metadata of ${shown} is too large to read here. Rewrite its manifests and retry.`);
    return (await downloadFile(container, path, account)).body;
  };
  const inTable = (address: unknown): string => {
    const path = typeof address === 'string' ? icebergFileInTable(address, account, container, table) : null;
    if (!path) throw refuse(`The Iceberg metadata of ${shown} has an address that is not a file inside the table's folder, so the table was not read.`, 403);
    return path;
  };

  try {
    const versions = [...sizes.keys()].map((path) => ({ path, version: versionOf(path.slice(path.lastIndexOf('/') + 1)) }))
      .filter((v): v is { path: string; version: number } => v.version !== null);
    const hint = `${table}/metadata/version-hint.text`;
    const hinted = sizes.has(hint) ? Number((await load(hint)).toString('utf8').trim()) : NaN;
    const version = Number.isInteger(hinted) ? hinted : Math.max(...versions.map((v) => v.version));
    const found = versions.filter((v) => v.version === version);
    if (found.length !== 1) {
      throw refuse(found.length
        ? `The Iceberg table ${shown} has more than one metadata file for its last version, so Loom cannot tell which one is current.`
        : `Loom found no Iceberg metadata file for the current version of ${shown}.`);
    }
    const meta = JSON.parse((await load(found[0].path)).toString('utf8')) as TableMetadata;
    if (meta['format-version'] !== 1 && meta['format-version'] !== 2) {
      throw refuse(`${shown} uses Iceberg format version ${meta['format-version']}. Loom reads versions 1 and 2 here.`);
    }
    const columns = columnsOf(meta);
    const snapshotId = meta['current-snapshot-id'];
    if (snapshotId === undefined || snapshotId === null || snapshotId === -1) return { files: [], columns };
    const snapshot = meta.snapshots?.find((s) => s['snapshot-id'] === snapshotId);
    if (!snapshot?.['manifest-list']) throw refuse(`The Iceberg metadata of ${shown} has no manifest list for its current snapshot, so the table was not read.`);

    const manifests = readAvro(await load(inTable(snapshot['manifest-list'])), MAX_METADATA_ENTRIES).map((m) => inTable(m.manifest_path));
    const files = new Set<string>();
    const readManifest = async (path: string) => {
      for (const entry of readAvro(await load(path), 1_000_000)) {
        if (entry.status === 2) continue; // removed from the table
        const file = entry.data_file as Record<string, unknown> | undefined;
        if (!file) throw new Error('a manifest entry has no file');
        if (file.content) {
          throw refuse(`${shown} has rows that were deleted with Iceberg delete files, which a plain file read would show again. Compact the table (rewrite_data_files) and retry, or ask a tenant admin.`);
        }
        if (String(file.file_format).toUpperCase() !== 'PARQUET') throw refuse(`${shown} has data files that are not Parquet, which Loom does not read here.`);
        files.add(inTable(file.file_path));
        if (files.size > MAX_DATA_FILES) throw refuse(`${shown} has more than ${MAX_DATA_FILES} data files. Compact the table (rewrite_data_files) and retry.`);
      }
    };
    for (let i = 0; i < manifests.length; i += PARALLEL) await Promise.all(manifests.slice(i, i + PARALLEL).map(readManifest));
    return { files: [...files].sort(), columns };
  } catch (e) {
    throw cannot(e);
  }
}
