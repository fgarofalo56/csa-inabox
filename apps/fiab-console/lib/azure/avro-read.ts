/**
 * Reads the records of an Avro object container file, with the schema the file
 * carries. Enough of Avro 1.11 for Iceberg manifests: every type, and the `null`
 * and `deflate` codecs. Integers are JavaScript numbers, so a 64-bit id is
 * approximate; `bytes` and `fixed` are skipped (null).
 *
 * The file is input from a lake, so all sizes are bounded.
 */
import { inflateRawSync } from 'node:zlib';

type Schema = string | Schema[] | { type: Schema; name?: string; namespace?: string; fields?: { name: string; type: Schema }[]; items?: Schema; values?: Schema; size?: number; symbols?: string[] };

const MAX_VALUES = 20_000_000;
const MAX_BLOCK_BYTES = 128 * 1024 * 1024;
const MAX_DEPTH = 32;

class Cursor {
  at = 0;
  constructor(readonly buf: Buffer) {}

  take(n: number): Buffer {
    if (!Number.isSafeInteger(n) || n < 0 || this.at + n > this.buf.length) throw new Error('the Avro file ends too early');
    const out = this.buf.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  /** A zig-zag variable-length `int` or `long`. */
  long(): number {
    let raw = 0;
    let scale = 1;
    for (let i = 0; i < 10; i += 1) {
      const b = this.take(1)[0];
      raw += (b & 0x7f) * scale;
      if (b < 0x80) return raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2;
      scale *= 128;
    }
    throw new Error('the Avro file has a number that is too long');
  }

  text(): string {
    return this.take(this.long()).toString('utf8');
  }
}

/** Every record of the file. Throws when the file is not valid, or has more than `maxRecords`. */
export function readAvro(file: Buffer, maxRecords: number): Record<string, unknown>[] {
  const c = new Cursor(file);
  if (!c.take(4).equals(Buffer.from('Obj\x01', 'latin1'))) throw new Error('the file is not an Avro file');
  const meta = new Map<string, Buffer>();
  blocks(c, () => { const key = c.text(); meta.set(key, c.take(c.long())); });
  const sync = c.take(16);
  const codec = meta.get('avro.codec')?.toString('utf8') || 'null';
  if (codec !== 'null' && codec !== 'deflate') throw new Error(`the Avro codec '${codec}' is not supported`);
  const schema = JSON.parse(meta.get('avro.schema')?.toString('utf8') ?? '') as Schema;
  const decode = decoder(schema);

  const out: Record<string, unknown>[] = [];
  while (c.at < file.length) {
    const count = c.long();
    const packed = c.take(c.long());
    if (count < 0 || out.length + count > maxRecords) throw new Error(`the Avro file has more than ${maxRecords} records`);
    const block = new Cursor(codec === 'null' ? packed : inflateRawSync(packed, { maxOutputLength: MAX_BLOCK_BYTES }));
    for (let i = 0; i < count; i += 1) out.push(decode(block) as Record<string, unknown>);
    if (block.at !== block.buf.length || !c.take(16).equals(sync)) throw new Error('the Avro file is damaged');
  }
  return out;
}

/** The blocks of an array or a map: `one` reads one item. */
function blocks(c: Cursor, one: () => void): void {
  for (let n = c.long(); n !== 0; n = c.long()) {
    if (n < 0) c.long();
    for (let i = Math.abs(n); i > 0; i -= 1) one();
  }
}

function decoder(root: Schema): (c: Cursor) => unknown {
  const named = new Map<string, Schema>();
  let values = 0;
  const register = (s: Schema, depth = 0): void => {
    if (depth > MAX_DEPTH) throw new Error('the Avro schema is too deep');
    if (Array.isArray(s)) s.forEach((x) => register(x, depth + 1));
    else if (typeof s === 'object' && s) {
      if (s.name) {
        named.set(s.name, s);
        if (s.namespace) named.set(`${s.namespace}.${s.name}`, s);
      }
      s.fields?.forEach((f) => register(f.type, depth + 1));
      for (const inner of [s.items, s.values, s.type]) if (typeof inner === 'object') register(inner, depth + 1);
    }
  };
  register(root);

  const read = (s: Schema, c: Cursor, depth: number): unknown => {
    values += 1;
    if (values > MAX_VALUES || depth > MAX_DEPTH) throw new Error('the Avro file is too large to read here');
    if (Array.isArray(s)) {
      const branch = s[c.long()];
      if (branch === undefined) throw new Error('the Avro file is damaged');
      return read(branch, c, depth + 1);
    }
    const type = typeof s === 'string' ? s : s.type;
    if (typeof type !== 'string') return read(type, c, depth + 1);
    switch (type) {
      case 'null': return null;
      case 'boolean': return c.take(1)[0] === 1;
      case 'int': case 'long': return c.long();
      case 'float': return c.take(4).readFloatLE(0);
      case 'double': return c.take(8).readDoubleLE(0);
      case 'string': return c.text();
      case 'bytes': c.take(c.long()); return null;
    }
    if (typeof s === 'object') {
      switch (type) {
        case 'fixed': c.take(s.size ?? -1); return null;
        case 'enum': return s.symbols?.[c.long()];
        case 'array': {
          const out: unknown[] = [];
          blocks(c, () => { out.push(read(s.items!, c, depth + 1)); });
          return out;
        }
        case 'map': {
          const out = new Map<string, unknown>();
          blocks(c, () => { const k = c.text(); out.set(k, read(s.values!, c, depth + 1)); });
          return out;
        }
        case 'record': {
          const out: Record<string, unknown> = Object.create(null);
          for (const f of s.fields ?? []) out[f.name] = read(f.type, c, depth + 1);
          return out;
        }
      }
    }
    const known = named.get(type);
    if (!known || known === s) throw new Error(`the Avro type '${type}' is not known`);
    return read(known, c, depth + 1);
  };
  return (c) => read(root, c, 0);
}
