/**
 * The file list of an Iceberg table: every address in the metadata is a file in
 * the table's folder, or nothing is read.
 *
 * What would break these: an address checked in only one of the four places
 * (snapshot, manifest list, manifest, data file), a prefix taken for a folder, or
 * a table whose rows a plain Parquet read would show wrongly.
 */
import { deflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ files: {} as Record<string, Buffer>, read: [] as string[], listError: null as any }));
vi.mock('@/lib/azure/adls-client', () => ({
  getAccountName: () => 'lake',
  listPaths: async (_c: string, prefix: string) => {
    if (h.listError) throw h.listError;
    return Object.keys(h.files).filter((n) => n.startsWith(`${prefix}/`)).map((name) => ({ name, isDirectory: false, size: h.files[name].length }));
  },
  downloadFile: async (_c: string, path: string, account: string) => {
    h.read.push(`${account}:${path}`);
    return { body: h.files[path], size: h.files[path].length };
  },
}));

import { readAvro } from '../avro-read';
import { buildIcebergFilesSql } from '../duckdb-client';
import { icebergFileInTable, icebergTableFiles } from '../iceberg-table-files';

/** A minimal Avro writer: enough for the shapes that Iceberg writes. */
function long(n: number): Buffer {
  let z = n < 0 ? -2 * n - 1 : 2 * n;
  const out: number[] = [];
  do { const b = z % 128; z = Math.floor(z / 128); out.push(z ? b | 0x80 : b); } while (z);
  return Buffer.from(out);
}
const text = (s: string) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([long(b.length), b]); };
function encode(schema: any, v: any): Buffer {
  if (Array.isArray(schema)) return v === null || v === undefined ? long(0) : Buffer.concat([long(1), encode(schema[1], v)]);
  const type = typeof schema === 'string' ? schema : schema.type;
  if (type === 'long' || type === 'int') return long(v);
  if (type === 'string') return text(v);
  if (type === 'bytes') return Buffer.concat([long(v.length), v]);
  if (type === 'array') return v.length ? Buffer.concat([long(v.length), ...v.map((x: any) => encode(schema.items, x)), long(0)]) : long(0);
  if (type === 'record') return Buffer.concat(schema.fields.map((f: any) => encode(f.type, v[f.name])));
  throw new Error(type);
}
const SYNC = Buffer.alloc(16, 7);
function avro(schema: any, rows: any[], codec = 'deflate'): Buffer {
  const body = Buffer.concat(rows.map((r) => encode(schema, r)));
  const packed = codec === 'deflate' ? deflateRawSync(body) : body;
  return Buffer.concat([
    Buffer.from('Obj\x01', 'latin1'), long(2), text('avro.schema'), text(JSON.stringify(schema)), text('avro.codec'), text(codec), long(0), SYNC,
    ...(rows.length ? [long(rows.length), long(packed.length), packed, SYNC] : []),
  ]);
}
const LIST = { type: 'record', name: 'manifest_file', fields: [{ name: 'manifest_path', type: 'string' }, { name: 'manifest_length', type: 'long' }] };
const STATS = { type: 'array', items: { type: 'record', name: 'k117_v118', fields: [{ name: 'key', type: 'int' }, { name: 'value', type: 'bytes' }] } };
const MANIFEST = {
  type: 'record', name: 'manifest_entry', fields: [
    { name: 'status', type: 'int' }, { name: 'snapshot_id', type: ['null', 'long'] },
    { name: 'data_file', type: { type: 'record', name: 'r2', fields: [
      { name: 'content', type: 'int' }, { name: 'file_path', type: 'string' }, { name: 'file_format', type: 'string' },
      { name: 'lower_bounds', type: ['null', STATS] },
    ] } },
  ],
};

const TABLE = 'lh/Tables/t';
const ROOT = `abfss://bronze@lake.dfs.core.windows.net/${TABLE}`;
const entry = (path: string, over: any = {}, status = 1) => ({
  status, snapshot_id: null, data_file: { content: 0, file_path: path, file_format: 'PARQUET', lower_bounds: [{ key: 1, value: Buffer.from('ab') }], ...over },
});
const FIELDS = [{ id: 1, name: 'id', type: 'long' }, { id: 2, name: 'Name "x"', type: 'string' }];

/** Write a table. Each option replaces one part. */
function table({ meta = {}, list = [`${ROOT}/metadata/m1.avro`], entries = [entry(`${ROOT}/data/a.parquet`)] as any[], codec = 'deflate' }: any = {}) {
  h.files = {
    [`${TABLE}/metadata/v3.metadata.json`]: Buffer.from(JSON.stringify({
      'format-version': 2, 'current-schema-id': 1, schemas: [{ 'schema-id': 0, fields: FIELDS.slice(0, 1) }, { 'schema-id': 1, fields: FIELDS }],
      'current-snapshot-id': 9, snapshots: [{ 'snapshot-id': 9, 'manifest-list': `${ROOT}/metadata/snap-9.avro` }], ...meta,
    })),
    [`${TABLE}/metadata/v2.metadata.json`]: Buffer.from('{}'),
    [`${TABLE}/metadata/snap-9.avro`]: avro(LIST, list.map((manifest_path: string) => ({ manifest_path, manifest_length: 1 })), codec),
    [`${TABLE}/metadata/m1.avro`]: avro(MANIFEST, entries, codec),
  };
}
const run = () => icebergTableFiles('lake', 'bronze', TABLE);
beforeEach(() => { h.read = []; h.listError = null; table(); });

describe('icebergTableFiles', () => {
  it.each(['deflate', 'null'])('lists the live files of the current snapshot, once each (%s)', async (codec) => {
    table({ codec, entries: [
      entry(`${ROOT}/data/b.parquet`), entry(`https://lake.blob.core.windows.net/bronze/${TABLE}/data/ts=1%3A0/a.parquet`, {}, 0),
      entry(`${ROOT}/data/b.parquet`), entry(`${ROOT}/data/removed.parquet`, {}, 2),
    ] });
    expect(await run()).toEqual({ files: [`${TABLE}/data/b.parquet`, `${TABLE}/data/ts=1%3A0/a.parquet`], columns: ['id', 'Name "x"'] });
    expect(h.read).toEqual(['v3.metadata.json', 'snap-9.avro', 'm1.avro'].map((n) => `lake:${TABLE}/metadata/${n}`));
  });

  const OUTSIDE = [
    'abfss://bronze@lake.dfs.core.windows.net/lh/Tables/other/a.parquet', // another table
    `abfss://bronze@lake.dfs.core.windows.net/${TABLE}_old/a.parquet`, // the same start
    `abfss://silver@lake.dfs.core.windows.net/${TABLE}/a.parquet`, `abfss://bronze@other.dfs.core.windows.net/${TABLE}/a.parquet`,
    `abfss://bronze@lake.example.com/${TABLE}/a.parquet`, `s3://bronze/${TABLE}/a.parquet`, `${TABLE}/data/a.parquet`, '/etc/passwd',
    `${ROOT}/../other/a.parquet`, `${ROOT}/data/%2e%2e/%2e%2e/other/a.parquet`, `${ROOT}/data/*.parquet`, `${ROOT}/data/a?.parquet`, `${ROOT}/data//a.parquet`,
  ];
  it.each(OUTSIDE)('reads nothing when a data file is %s', async (path) => {
    table({ entries: [entry(`${ROOT}/data/a.parquet`), entry(path)] });
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 403 });
  });
  it.each(OUTSIDE)('opens no manifest at %s', async (path) => {
    table({ list: [path] });
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 403 });
    table({ meta: { snapshots: [{ 'snapshot-id': 9, 'manifest-list': path }] } });
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 403 });
    expect(h.read.filter((r) => r.endsWith('m1.avro'))).toEqual([]);
  });
  it('opens no metadata file outside the listing of the metadata folder', async () => {
    // The same path in another container is not the listed file.
    table({ list: [`${ROOT.replace('bronze', 'silver')}/metadata/m1.avro`] });
    await expect(run()).rejects.toMatchObject({ status: 403 });
    table({ list: [`${ROOT}/data/m1.avro`] });
    await expect(run()).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ['row-level deletes', { entries: [entry(`${ROOT}/data/a.parquet`), entry(`${ROOT}/data/d.parquet`, { content: 1 })] }, /delete files/],
    ['another file format', { entries: [entry(`${ROOT}/data/a.orc`, { file_format: 'ORC' })] }, /not Parquet/],
    ['a renamed column', { meta: { schemas: [{ 'schema-id': 0, fields: [{ id: 1, name: 'key', type: 'long' }] }, { 'schema-id': 1, fields: FIELDS }] } }, /renamed/],
    ['a name used for another column', { meta: { schemas: [{ 'schema-id': 0, fields: [{ id: 7, name: 'ID', type: 'long' }] }, { 'schema-id': 1, fields: FIELDS }] } }, /renamed/],
    ['partition columns that the files may lack', { meta: { properties: { 'schema.name-mapping.default': '[]' }, 'partition-specs': [{ fields: [{}] }] } }, /partition columns/],
    ['format version 3', { meta: { 'format-version': 3 } }, /version 3/],
    ['no manifest list', { meta: { snapshots: [{ 'snapshot-id': 9 }] } }, /no manifest list/],
    ['no schema', { meta: { schemas: [] } }, /no current schema/],
  ])('refuses %s', async (_n, options, message) => {
    table(options);
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 400, message: expect.stringMatching(message) });
  });

  it('follows the version hint, and needs one current metadata file', async () => {
    h.files[`${TABLE}/metadata/00004-abc.metadata.json`] = h.files[`${TABLE}/metadata/v3.metadata.json`];
    expect((await run()).files).toHaveLength(1);
    expect(h.read[0]).toContain('00004-abc');
    h.files[`${TABLE}/metadata/00004-def.metadata.json`] = Buffer.from('{}');
    await expect(run()).rejects.toMatchObject({ status: 400, message: expect.stringContaining('more than one') });
    h.files[`${TABLE}/metadata/version-hint.text`] = Buffer.from('3\n');
    h.read = [];
    expect((await run()).files).toHaveLength(1);
    expect(h.read[1]).toContain('v3.metadata.json');
  });

  it('gives no files for a table without a snapshot', async () => {
    for (const id of [null, -1]) {
      table({ meta: { 'current-snapshot-id': id } });
      expect(await run()).toEqual({ files: [], columns: ['id', 'Name "x"'] });
    }
  });

  it('refuses when the metadata cannot be read', async () => {
    h.files[`${TABLE}/metadata/m1.avro`] = h.files[`${TABLE}/metadata/m1.avro`].subarray(0, -20);
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 503 });
    h.listError = Object.assign(new Error('denied'), { statusCode: 403 });
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 503 });
    h.listError = Object.assign(new Error('gone'), { statusCode: 404 });
    await expect(run()).rejects.toMatchObject({ code: 'endpoint_refused', status: 400 });
  });

  it('keeps every spelling of the account and container apart', () => {
    expect(icebergFileInTable(`wasbs://bronze@lake.blob.core.windows.net/${TABLE}/data/a.parquet`, 'lake', 'bronze', TABLE)).toBe(`${TABLE}/data/a.parquet`);
    for (const a of [`abfss://lake.dfs.core.windows.net/bronze/${TABLE}/a`, `abfss://x@bronze@lake.dfs.core.windows.net/${TABLE}/a`, `https://lake.dfs.core.windows.net/${TABLE}/a`, 'abfss://', '']) {
      expect(icebergFileInTable(a, 'lake', 'bronze', TABLE)).toBeNull();
    }
  });
});

describe('readAvro', () => {
  it('stops at a limit, and at a file that is not whole', () => {
    const file = avro('long', [1, -2, 3000000000]);
    expect(readAvro(file, 3)).toEqual([1, -2, 3000000000]);
    expect(() => readAvro(file, 2)).toThrow(/more than 2/);
    expect(() => readAvro(file.subarray(0, -1), 3)).toThrow(/too early/);
    expect(() => readAvro(Buffer.from('PAR1....'), 3)).toThrow(/not an Avro/);
    expect(() => readAvro(avro('long', [1], 'snappy'), 3)).toThrow(/snappy/);
  });
});

describe('buildIcebergFilesSql', () => {
  const source = { container: 'bronze', path: TABLE, format: 'iceberg' as const, limit: 5 };
  it('names each file and column, and gives the engine no folder', () => {
    expect(buildIcebergFilesSql('lake', source, { files: ["lh/Tables/t/data/o'a.parquet", 'lh/Tables/t/data/b.parquet'], columns: ['id', 'Name "x"'] })).toBe(
      `SELECT "id", "Name ""x""" FROM read_parquet(['${ROOT}/data/o''a.parquet', '${ROOT}/data/b.parquet'], union_by_name=true, hive_partitioning=false) LIMIT 5`,
    );
  });
  it('reads no file for a table without rows', () => {
    expect(buildIcebergFilesSql('lake', source, { files: [], columns: ['id'] })).toBe('SELECT NULL AS "id" LIMIT 0');
  });
});
