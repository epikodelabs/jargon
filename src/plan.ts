import { BinaryCodecError } from './errors.js';
import { schemaFingerprint } from './format.js';
import type { Reader } from './reader.js';
import { readValue, writeValue, writeZigzagInt } from './values.js';
import { Writer } from './writer.js';
import { utf8Encoder } from './strings.js';

type Row = Record<string, unknown>;
/** Structural view of a schema (ObjectSchema<T> is assignable to this). */
export interface SchemaLike { readonly fields: readonly string[]; readonly version: number; }

const enum ColumnKind {
  Mixed = 0,
  Boolean = 1,
  VarInt = 2,
  Float64 = 3,
  String = 4,
  Date = 5,
}

export function readTypedColumn(reader: Reader, count: number): unknown[] {
  const kind = reader.u8();
  switch (kind) {
    case ColumnKind.Mixed: {
      reader.collectionLength(count, 1);
      const col = new Array<unknown>(count);
      for (let i = 0; i < count; i++) col[i] = readValue(reader);
      return col;
    }
    case ColumnKind.Boolean: {
      const byteCount = (count + 7) >>> 3;
      const bytes = reader.bytes(byteCount);
      const col = new Array<boolean>(count);
      for (let i = 0; i < count; i++) {
        col[i] = ((bytes[i >>> 3]! >>> (i & 7)) & 1) !== 0;
      }
      return col;
    }
    case ColumnKind.VarInt: {
      reader.collectionLength(count, 1);
      const col = new Array<number>(count);
      for (let i = 0; i < count; i++) col[i] = reader.zigzagInt();
      return col;
    }
    case ColumnKind.Float64: {
      reader.collectionLength(count, 8);
      const floats = reader.f64Array(count);
      const col = new Array<number>(count);
      for (let i = 0; i < count; i++) col[i] = floats[i]!;
      return col;
    }
    case ColumnKind.String: {
      reader.collectionLength(count, 1);
      const col = new Array<string>(count);
      for (let i = 0; i < count; i++) {
        col[i] = reader.readUtf8String('String exceeds maxStringBytes', 'Invalid UTF-8 string');
      }
      return col;
    }
    case ColumnKind.Date: {
      reader.collectionLength(count, 8);
      const floats = reader.f64Array(count);
      const col = new Array<Date>(count);
      for (let i = 0; i < count; i++) col[i] = new Date(floats[i]!);
      return col;
    }
    default:
      throw new BinaryCodecError('Unknown column encoding kind');
  }
}

/**
 * Field layout plan with lazy, threshold-gated compilation.
 *
 * Cold calls execute direct loops without `new Function()` JIT compilation cost.
 * Once a plan becomes hot (repeated calls or collections), each accessor compiles
 * itself individually on demand using literal property names.
 */
export type FastObjectEncoder = (row: Row, writer: Writer, depth: number) => boolean;
/** Writes a complete frame, tagged struct, or row directly into a buffer; returns new offset or -1 to fall back. */
export type FastBufferEncoder = (row: Row, buf: Uint8Array, pos: number, dv: DataView, limit: number, depth: number) => number;

export interface LayoutPlan {
  readonly fields: readonly string[];
  readonly fieldSet: ReadonlySet<string>;
  readonly schemaHash: number;
  readonly structHeaderBytes: Uint8Array;
  readonly encodeStruct: FastObjectEncoder | null;
  readonly encodeFrame: FastObjectEncoder | null;
  readonly fastRow: FastBufferEncoder | null;
  readonly fastStruct: FastBufferEncoder | null;
  readonly fastFrame: FastBufferEncoder | null;
  encodeRow: (row: Row, writer: Writer, depth?: number) => void;
  createRow: (reader: Reader, depth?: number) => Row;
  encodeColumns: (rows: readonly Row[], writer: Writer) => void;
  decodeColumns: (reader: Reader, count: number) => Row[];
  encodeTypedColumns: (rows: readonly Row[], writer: Writer) => void;
  decodeTypedColumns: (reader: Reader, count: number) => Row[];
  firstExtraKey: (row: Row) => string | null;
}

interface PlanTrieNode {
  children: Map<string, PlanTrieNode> | null;
  plan: LayoutPlan | null;
}

let trieRoot: PlanTrieNode = { children: null, plan: null };
let cachedPlanCount = 0;
const schemaPlans = new WeakMap<SchemaLike, LayoutPlan>();
const fieldArrayPlans = new WeakMap<readonly string[], LayoutPlan>();
let lastSchema: SchemaLike | null = null;
let lastSchemaPlan: LayoutPlan | null = null;
let lastFields: readonly string[] | null = null;
let lastFieldsPlan: LayoutPlan | null = null;
const MAX_CACHED_PLANS = 512;
const JIT_THRESHOLD = 4;

interface CachedStructHeader {
  bytes: Uint8Array;
  plan: LayoutPlan;
  maxFieldNameBytes: number;
}
const MAX_STRUCT_HEADER_CACHE = 32;
const structHeaderReadCache: CachedStructHeader[] = [];

function encodeStructHeader(fields: readonly string[]): Uint8Array {
  const writer = new Writer({ initialCapacity: Math.max(16, fields.length * 12) });
  writer.varuint(fields.length);
  for (let i = 0; i < fields.length; i++) {
    writer.writeUtf8(fields[i]!);
  }
  return new Uint8Array(writer.finish());
}

/** Reads a recursive struct header `[fieldCount, ...fieldNames]` and returns its cached LayoutPlan. */
export function readStructHeader(reader: Reader): LayoutPlan {
  for (let i = 0; i < structHeaderReadCache.length; i++) {
    const entry = structHeaderReadCache[i]!;
    if (reader.matchesNext(entry.bytes)) {
      const fieldCount = entry.plan.fields.length;
      if (fieldCount > reader.limits.maxFields ||
          fieldCount > reader.limits.maxCollectionLength ||
          entry.maxFieldNameBytes > reader.limits.maxStringBytes) {
        break;
      }
      reader.skip(entry.bytes.length);
      if (i > 0) {
        structHeaderReadCache.splice(i, 1);
        structHeaderReadCache.unshift(entry);
      }
      return entry.plan;
    }
  }

  const startPosition = reader.position;
  const fieldCount = reader.varuint();
  if (fieldCount > reader.limits.maxFields) throw new BinaryCodecError('Nested object exceeds maxFields');
  reader.collectionLength(fieldCount, 2);
  const fields: string[] = new Array(fieldCount);
  let maxFieldNameBytes = 0;
  for (let i = 0; i < fieldCount; i++) {
    const field = reader.readKeyString('String exceeds maxStringBytes', 'Invalid UTF-8 string');
    fields[i] = field;
    const nameBytes = utf8Encoder.encode(field).byteLength;
    if (nameBytes > maxFieldNameBytes) maxFieldNameBytes = nameBytes;
  }
  if (fieldCount === 2) {
    if (fields[0] === fields[1]) throw new BinaryCodecError(`Duplicate object key: ${fields[0]!}`);
  } else if (fieldCount > 2) {
    const seen = new Set<string>();
    for (let i = 0; i < fieldCount; i++) {
      const f = fields[i]!;
      if (seen.has(f)) throw new BinaryCodecError(`Duplicate object key: ${f}`);
      seen.add(f);
    }
  }

  const plan = planForFields(fields);
  const bytes = reader.viewAt(startPosition, reader.position - startPosition).slice();
  structHeaderReadCache.unshift({ bytes, plan, maxFieldNameBytes });
  if (structHeaderReadCache.length > MAX_STRUCT_HEADER_CACHE) structHeaderReadCache.pop();
  return plan;
}

function compileFactory(parameters: string, body: string): (...args: unknown[]) => unknown {
  return new Function(parameters, body) as (...args: unknown[]) => unknown; // NOSONAR
}

function buildInlineFieldWrites(fields: readonly string[], literal: (f: string) => string): string {
  return fields.map((field) => {
    const prop = literal(field);
    return `  v = row[${prop}];
  if (typeof v === 'string') writer.tagUtf8(6, v);
  else if (typeof v === 'number') { if ((v | 0) === v && (v !== 0 || 1 / v > 0)) writer.tagVaruint(4, ((v << 1) ^ (v >> 31)) >>> 0); else if (!Number.isSafeInteger(v) || Object.is(v, -0)) writer.tagFloat64(5, v); else writeValue(v, writer, d); }
  else if (typeof v === 'boolean') writer.tag(v ? 3 : 2);
  else writeValue(v, writer, d);`;
  }).join('\n');
}

function compileGuardedObjectEncoder(
  fields: readonly string[],
  header: Uint8Array,
  literal: (f: string) => string,
): FastObjectEncoder | null {
  if (fields.length > 16) return null;
  const exact = fields.length === 0
    ? 'keys.length !== 0'
    : `keys.length !== ${fields.length} || ${fields.map((f, i) => `keys[${i}] !== ${literal(f)}`).join(' || ')}`;
  const body = fields.length === 0 ? '' : `  let v;\n${buildInlineFieldWrites(fields, literal)}\n`;
  try {
    return compileFactory(
      'writeValue, header',
      `"use strict"; return function encodeGuarded(row, writer, d) {\n  const keys = Object.keys(row);\n  if (${exact}) return false;\n  writer.bytes(header);\n${body}  return true;\n};`,
    )(writeValue, header) as FastObjectEncoder;
  } catch {
    return null;
  }
}

const EMPTY_HEADER = new Uint8Array(0);
const getProto = Object.getPrototypeOf;
const objProto = Object.prototype;
const isArr = Array.isArray;

function resolveNestedFast(value: Row): FastBufferEncoder | null {
  return planForFields(Object.keys(value)).fastStruct;
}

function buildInlineHeaderWrites(header: Uint8Array): string {
  const len = header.byteLength;
  if (len === 0) return '';
  if (len > 128) return '  buf.set(header, p); p += ' + len + ';';
  const lines: string[] = [];
  let i = 0;
  while (i + 4 <= len) {
    const word = (header[i]! | (header[i + 1]! << 8) | (header[i + 2]! << 16) | (header[i + 3]! << 24)) >>> 0;
    lines.push(`  dv.setUint32(p + ${i}, ${word}, true);`);
    i += 4;
  }
  if (i + 2 <= len) {
    const half = header[i]! | (header[i + 1]! << 8);
    lines.push(`  dv.setUint16(p + ${i}, ${half}, true);`);
    i += 2;
  }
  if (i < len) lines.push(`  buf[p + ${i}] = ${header[i]!};`);
  lines.push(`  p += ${len};`);
  return lines.join('\n');
}

function buildFastBufferFieldWrites(fields: readonly string[], literal: (f: string) => string): { decls: string; body: string } {
  const decls: string[] = [];
  const body: string[] = [];
  for (let idx = 0; idx < fields.length; idx++) {
    const prop = literal(fields[idx]!);
    decls.push(`let n${idx} = null, nm${idx} = 0;`);
    body.push(`  v = row[${prop}];
  if (typeof v === 'string') {
    const sl = v.length;
    if (sl >= 48 || p + 2 + sl > limit) return -1;
    buf[p] = 6; buf[p + 1] = sl; p += 2;
    for (let i = 0; i < sl; i++) { const c = v.charCodeAt(i); if (c > 0x7f) return -1; buf[p++] = c; }
  } else if (typeof v === 'number') {
    if ((v | 0) === v && (v !== 0 || 1 / v > 0)) {
      const zz = ((v << 1) ^ (v >> 31)) >>> 0;
      if (p + 6 > limit) return -1;
      buf[p++] = 4;
      if (zz < 0x80) buf[p++] = zz;
      else if (zz < 0x4000) { buf[p++] = (zz & 0x7f) | 0x80; buf[p++] = zz >>> 7; }
      else if (zz < 0x200000) { buf[p++] = (zz & 0x7f) | 0x80; buf[p++] = ((zz >>> 7) & 0x7f) | 0x80; buf[p++] = zz >>> 14; }
      else if (zz < 0x10000000) { buf[p++] = (zz & 0x7f) | 0x80; buf[p++] = ((zz >>> 7) & 0x7f) | 0x80; buf[p++] = ((zz >>> 14) & 0x7f) | 0x80; buf[p++] = zz >>> 21; }
      else { buf[p++] = (zz & 0x7f) | 0x80; buf[p++] = ((zz >>> 7) & 0x7f) | 0x80; buf[p++] = ((zz >>> 14) & 0x7f) | 0x80; buf[p++] = ((zz >>> 21) & 0x7f) | 0x80; buf[p++] = zz >>> 28; }
    } else if (!Number.isSafeInteger(v) || Object.is(v, -0)) {
      if (p + 9 > limit) return -1;
      buf[p++] = 5; dv.setFloat64(p, v, true); p += 8;
    } else return -1;
  } else if (typeof v === 'boolean') {
    if (p >= limit) return -1;
    buf[p++] = v ? 3 : 2;
  } else if (v === null) {
    if (p >= limit) return -1;
    buf[p++] = 1;
  } else if (v === undefined) {
    if (p >= limit) return -1;
    buf[p++] = 0;
  } else if (isArr(v)) {
    const al = v.length;
    if (al === 0) {
      if (p + 2 > limit) return -1;
      buf[p++] = 7; buf[p++] = 0;
    } else if (al < 64 && typeof v[0] === 'string') {
      if (p + 2 > limit) return -1;
      buf[p++] = 14; buf[p++] = al;
      for (let i = 0; i < al; i++) {
        const s = v[i];
        if (typeof s !== 'string') return -1;
        const sl = s.length;
        if (sl >= 48 || p + 1 + sl > limit) return -1;
        buf[p++] = sl;
        for (let j = 0; j < sl; j++) { const c = s.charCodeAt(j); if (c > 0x7f) return -1; buf[p++] = c; }
      }
    } else return -1;
  } else if (typeof v === 'object') {
    if (depth >= 8) return -1;
    const pr = getProto(v);
    if (pr !== objProto && pr !== null) return -1;
    if (n${idx} !== null) {
      p = n${idx}(v, buf, p, dv, limit, depth + 1);
      if (p < 0) { if (++nm${idx} >= 4) n${idx} = null; return -1; }
      nm${idx} = 0;
    } else if (nm${idx} < 4) {
      const fn = resolveNestedFast(v);
      if (fn === null) { nm${idx}++; return -1; }
      n${idx} = fn;
      p = fn(v, buf, p, dv, limit, depth + 1);
      if (p < 0) return -1;
    } else return -1;
  } else return -1;`);
  }
  return { decls: decls.join('\n'), body: body.join('\n') };
}

/** Compiles a guarded single-buffer encoder with a fixed header prefix (returns -1 to fall back). */
export function compileFastBufferEncoder(fields: readonly string[], header: Uint8Array): FastBufferEncoder | null {
  if (fields.length > 16 || fields.includes('__proto__')) return null;
  const literal = (field: string): string => JSON.stringify(field)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const exact = fields.length === 0
    ? 'keys.length !== 0'
    : `keys.length !== ${fields.length} || ${fields.map((f, i) => `keys[${i}] !== ${literal(f)}`).join(' || ')}`;
  const headerWrite = buildInlineHeaderWrites(header);
  const { decls, body } = buildFastBufferFieldWrites(fields, literal);
  const minBytes = header.byteLength + fields.length;
  const source = `"use strict";
${decls}
return function encodeFast(row, buf, pos, dv, limit, depth) {
  const keys = Object.keys(row);
  if (${exact}) return -1;
  if (pos + ${minBytes} > limit) return -1;
  let p = pos;
${headerWrite}
  let v;
${body}
  return p;
};`;
  try {
    return compileFactory('header, isArr, getProto, objProto, resolveNestedFast', source)(
      header, isArr, getProto, objProto, resolveNestedFast,
    ) as FastBufferEncoder;
  } catch {
    return null;
  }
}

function writeTypedColumnFallback(rows: readonly Row[], field: string, writer: Writer): void {
  const len = rows.length;
  if (len === 0) return;
  const v0 = rows[0]![field];
  let kind = ColumnKind.Mixed;
  if (typeof v0 === 'boolean') {
    kind = ColumnKind.Boolean;
    for (let i = 1; i < len; i++) {
      if (typeof rows[i]![field] !== 'boolean') { kind = ColumnKind.Mixed; break; }
    }
  } else if (typeof v0 === 'number') {
    let allInt = Number.isSafeInteger(v0) && !Object.is(v0, -0);
    kind = ColumnKind.VarInt;
    for (let i = 1; i < len; i++) {
      const v = rows[i]![field];
      if (typeof v !== 'number') { kind = ColumnKind.Mixed; break; }
      if (allInt && (!Number.isSafeInteger(v) || Object.is(v, -0))) allInt = false;
    }
    if (kind === ColumnKind.VarInt && !allInt) kind = ColumnKind.Float64;
  } else if (typeof v0 === 'string') {
    kind = ColumnKind.String;
    for (let i = 1; i < len; i++) {
      if (typeof rows[i]![field] !== 'string') { kind = ColumnKind.Mixed; break; }
    }
  } else if (v0 instanceof Date && Number.isFinite(v0.getTime())) {
    kind = ColumnKind.Date;
    for (let i = 1; i < len; i++) {
      const d = rows[i]![field];
      if (!(d instanceof Date) || !Number.isFinite(d.getTime())) { kind = ColumnKind.Mixed; break; }
    }
  }

  writer.u8(kind);
  switch (kind) {
    case ColumnKind.Boolean: {
      for (let i = 0; i < len; i += 8) {
        let byte = 0;
        const end = i + 8 < len ? i + 8 : len;
        for (let b = i; b < end; b++) {
          if (rows[b]![field]) byte |= 1 << (b - i);
        }
        writer.u8(byte);
      }
      break;
    }
    case ColumnKind.VarInt:
      for (let i = 0; i < len; i++) writeZigzagInt(rows[i]![field] as number, writer);
      break;
    case ColumnKind.Float64:
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i]![field] as number);
      break;
    case ColumnKind.String:
      for (let i = 0; i < len; i++) writer.writeUtf8(rows[i]![field] as string);
      break;
    case ColumnKind.Date:
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64((rows[i]![field] as Date).getTime());
      break;
    default:
      for (let i = 0; i < len; i++) writeValue(rows[i]![field], writer);
  }
}

function createLazyPlan(fields: readonly string[]): LayoutPlan {
  const frozenFields = Object.freeze([...fields]);
  const literal = (field: string): string => JSON.stringify(field);
  const hasProtoField = frozenFields.includes('__proto__');

  let cachedFieldSet: ReadonlySet<string> | null = null;
  let cachedSchemaHash = -1;
  let cachedStructHeader: Uint8Array | null = null;
  let cachedEncodeStruct: FastObjectEncoder | null | undefined;
  let cachedEncodeFrame: FastObjectEncoder | null | undefined;
  let cachedFastRow: FastBufferEncoder | null | undefined;
  let cachedFastStruct: FastBufferEncoder | null | undefined;
  let cachedFastFrame: FastBufferEncoder | null | undefined;

  let encodeCalls = 0;
  let decodeCalls = 0;
  let extraCalls = 0;
  let colEncodeCalls = 0;
  let colDecodeCalls = 0;
  let typedEncodeCalls = 0;
  let typedDecodeCalls = 0;

  const assign = (row: Row, field: string, value: unknown): void => {
    if (field === '__proto__') Object.defineProperty(row, field, { value, enumerable: true, configurable: true, writable: true });
    else row[field] = value;
  };

  const fallbackEncodeRow = (row: Row, writer: Writer, depth = 0): void => {
    for (let i = 0; i < frozenFields.length; i++) writeValue(row[frozenFields[i]!], writer, depth);
  };

  const fallbackCreateRow = (reader: Reader, depth = 0): Row => {
    const row: Row = {};
    for (let i = 0; i < frozenFields.length; i++) assign(row, frozenFields[i]!, readValue(reader, depth));
    return row;
  };

  const fallbackFirstExtraKey = (row: Row): string | null => {
    const keys = Object.keys(row);
    const n = frozenFields.length;
    if (keys.length === n) {
      let exact = true;
      for (let i = 0; i < n; i++) {
        if (keys[i] !== frozenFields[i]) { exact = false; break; }
      }
      if (exact) return null;
    }
    const set = plan.fieldSet;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (!set.has(k)) return k;
    }
    return null;
  };

  const fallbackEncodeColumns = (rows: readonly Row[], writer: Writer): void => {
    for (let f = 0; f < frozenFields.length; f++) {
      const field = frozenFields[f]!;
      for (let i = 0; i < rows.length; i++) writeValue(rows[i]![field], writer);
    }
  };

  const fallbackDecodeColumns = (reader: Reader, count: number): Row[] => {
    const rows = new Array<Row>(count);
    for (let i = 0; i < count; i++) rows[i] = {};
    for (let f = 0; f < frozenFields.length; f++) {
      const field = frozenFields[f]!;
      for (let i = 0; i < count; i++) assign(rows[i]!, field, readValue(reader));
    }
    return rows;
  };

  const fallbackEncodeTypedColumns = (rows: readonly Row[], writer: Writer): void => {
    for (let f = 0; f < frozenFields.length; f++) writeTypedColumnFallback(rows, frozenFields[f]!, writer);
  };

  const fallbackDecodeTypedColumns = (reader: Reader, count: number): Row[] => {
    const rows = new Array<Row>(count);
    for (let i = 0; i < count; i++) rows[i] = {};
    for (let f = 0; f < frozenFields.length; f++) {
      const field = frozenFields[f]!;
      const col = readTypedColumn(reader, count);
      for (let i = 0; i < count; i++) assign(rows[i]!, field, col[i]);
    }
    return rows;
  };

  const plan: LayoutPlan = {
    fields: frozenFields,
    get fieldSet(): ReadonlySet<string> {
      return cachedFieldSet ??= new Set(frozenFields);
    },
    get schemaHash(): number {
      if (cachedSchemaHash === -1) cachedSchemaHash = schemaFingerprint(frozenFields);
      return cachedSchemaHash;
    },
    get structHeaderBytes(): Uint8Array {
      return cachedStructHeader ??= encodeStructHeader(frozenFields);
    },
    get encodeStruct(): FastObjectEncoder | null {
      if (cachedEncodeStruct !== undefined) return cachedEncodeStruct;
      if (hasProtoField || frozenFields.length > 16) return (cachedEncodeStruct = null);
      const body = plan.structHeaderBytes;
      const tagged = new Uint8Array(1 + body.byteLength);
      tagged[0] = 8; // Tag.Object
      tagged.set(body, 1);
      return (cachedEncodeStruct = compileGuardedObjectEncoder(frozenFields, tagged, literal));
    },
    get encodeFrame(): FastObjectEncoder | null {
      if (cachedEncodeFrame !== undefined) return cachedEncodeFrame;
      if (hasProtoField || frozenFields.length > 16) return (cachedEncodeFrame = null);
      const body = plan.structHeaderBytes;
      const frame = new Uint8Array(7 + body.byteLength);
      frame[0] = 0x42; frame[1] = 0x58; frame[2] = 1; frame[3] = 0; frame[4] = 1; frame[5] = 0; frame[6] = 0;
      frame.set(body, 7);
      return (cachedEncodeFrame = compileGuardedObjectEncoder(frozenFields, frame, literal));
    },
    get fastRow(): FastBufferEncoder | null {
      if (cachedFastRow !== undefined) return cachedFastRow;
      if (hasProtoField || frozenFields.length > 16) return (cachedFastRow = null);
      return (cachedFastRow = compileFastBufferEncoder(frozenFields, EMPTY_HEADER));
    },
    get fastStruct(): FastBufferEncoder | null {
      if (cachedFastStruct !== undefined) return cachedFastStruct;
      if (hasProtoField || frozenFields.length > 16) return (cachedFastStruct = null);
      const body = plan.structHeaderBytes;
      const tagged = new Uint8Array(1 + body.byteLength);
      tagged[0] = 8; // Tag.Object
      tagged.set(body, 1);
      return (cachedFastStruct = compileFastBufferEncoder(frozenFields, tagged));
    },
    get fastFrame(): FastBufferEncoder | null {
      if (cachedFastFrame !== undefined) return cachedFastFrame;
      if (hasProtoField || frozenFields.length > 16) return (cachedFastFrame = null);
      const body = plan.structHeaderBytes;
      const frame = new Uint8Array(7 + body.byteLength);
      frame[0] = 0x42; frame[1] = 0x58; frame[2] = 1; frame[3] = 0; frame[4] = 1; frame[5] = 0; frame[6] = 0;
      frame.set(body, 7);
      return (cachedFastFrame = compileFastBufferEncoder(frozenFields, frame));
    },

    encodeRow(row: Row, writer: Writer, depth = 0): void {
      if (++encodeCalls >= JIT_THRESHOLD) {
        try {
          if (frozenFields.length === 0) {
            plan.encodeRow = () => {};
          } else {
            const encodeSource = buildInlineFieldWrites(frozenFields, literal);
            plan.encodeRow = compileFactory('writeValue', `"use strict"; return function encodeRow(row, writer, depth) {\n  const d = depth || 0;\n  let v;\n${encodeSource}\n};`)(writeValue) as LayoutPlan['encodeRow'];
          }
        } catch {
          plan.encodeRow = fallbackEncodeRow;
        }
        plan.encodeRow(row, writer, depth);
        return;
      }
      fallbackEncodeRow(row, writer, depth);
    },

    createRow(reader: Reader, depth = 0): Row {
      if (++decodeCalls >= JIT_THRESHOLD) {
        try {
          if (frozenFields.length === 0) {
            plan.createRow = () => ({});
          } else if (!hasProtoField) {
            const literalProps = frozenFields.map((field) => `${literal(field)}: readValue(reader, d)`).join(', ');
            plan.createRow = compileFactory('readValue', `"use strict"; return function createRow(reader, depth) { const d = depth || 0; return { ${literalProps} }; };`)(readValue) as LayoutPlan['createRow'];
          } else {
            const decodeLines = frozenFields.map((field) => field === '__proto__'
              ? `  Object.defineProperty(row, ${literal(field)}, { value: readValue(reader, d), enumerable: true, configurable: true, writable: true });`
              : `  row[${literal(field)}] = readValue(reader, d);`).join('\n');
            plan.createRow = compileFactory('readValue', `"use strict"; return function createRow(reader, depth) {\n  const d = depth || 0;\n  const row = {};\n${decodeLines}\n  return row;\n};`)(readValue) as LayoutPlan['createRow'];
          }
        } catch {
          plan.createRow = fallbackCreateRow;
        }
        return plan.createRow(reader, depth);
      }
      return fallbackCreateRow(reader, depth);
    },

    firstExtraKey(row: Row): string | null {
      if (++extraCalls >= JIT_THRESHOLD) {
        try {
          if (frozenFields.length === 0) {
            plan.firstExtraKey = (r: Row): string | null => {
              const keys = Object.keys(r);
              return keys.length > 0 ? keys[0]! : null;
            };
          } else if (frozenFields.length <= 16) {
            const exact = frozenFields.map((field, idx) => `keys[${idx}] === ${literal(field)}`).join(' && ');
            const checks = frozenFields.map((field) => `k !== ${literal(field)}`).join(' && ');
            plan.firstExtraKey = compileFactory('', `"use strict"; return function firstExtraKey(row) {\n  const keys = Object.keys(row);\n  if (keys.length === ${frozenFields.length} && ${exact}) return null;\n  for (let i = 0; i < keys.length; i++) {\n    const k = keys[i];\n    if (${checks}) return k;\n  }\n  return null;\n};`)() as LayoutPlan['firstExtraKey'];
          } else {
            plan.firstExtraKey = fallbackFirstExtraKey;
          }
        } catch {
          plan.firstExtraKey = fallbackFirstExtraKey;
        }
        return plan.firstExtraKey(row);
      }
      return fallbackFirstExtraKey(row);
    },

    encodeColumns(rows: readonly Row[], writer: Writer): void {
      if (++colEncodeCalls >= 2 || rows.length >= 16) {
        try {
          if (frozenFields.length === 0) {
            plan.encodeColumns = () => {};
          } else {
            const encodeColLoops = frozenFields.map((field) =>
              `  for (let i = 0; i < len; i++) writeValue(rows[i][${literal(field)}], writer);`
            ).join('\n');
            plan.encodeColumns = compileFactory('writeValue', `"use strict"; return function encodeColumns(rows, writer) {\n  const len = rows.length;\n${encodeColLoops}\n};`)(writeValue) as LayoutPlan['encodeColumns'];
          }
        } catch {
          plan.encodeColumns = fallbackEncodeColumns;
        }
        plan.encodeColumns(rows, writer);
        return;
      }
      fallbackEncodeColumns(rows, writer);
    },

    decodeColumns(reader: Reader, count: number): Row[] {
      if (++colDecodeCalls >= 2 || count >= 16) {
        try {
          if (frozenFields.length === 0) {
            plan.decodeColumns = (_r, c) => {
              const rows = new Array<Row>(c);
              for (let i = 0; i < c; i++) rows[i] = {};
              return rows;
            };
          } else if (!hasProtoField) {
            const colDecls = frozenFields.map((_, idx) =>
              `  const c${idx} = new Array(count);\n  for (let i = 0; i < count; i++) c${idx}[i] = readValue(reader);`
            ).join('\n');
            const rowProps = frozenFields.map((field, idx) => `${literal(field)}: c${idx}[i]`).join(', ');
            plan.decodeColumns = compileFactory('readValue', `"use strict"; return function decodeColumns(reader, count) {\n  const rows = new Array(count);\n${colDecls}\n  for (let i = 0; i < count; i++) rows[i] = { ${rowProps} };\n  return rows;\n};`)(readValue) as LayoutPlan['decodeColumns'];
          } else {
            plan.decodeColumns = fallbackDecodeColumns;
          }
        } catch {
          plan.decodeColumns = fallbackDecodeColumns;
        }
        return plan.decodeColumns(reader, count);
      }
      return fallbackDecodeColumns(reader, count);
    },

    encodeTypedColumns(rows: readonly Row[], writer: Writer): void {
      if (++typedEncodeCalls >= 2 || rows.length >= 16) {
        try {
          if (frozenFields.length === 0) {
            plan.encodeTypedColumns = () => {};
          } else if (!hasProtoField) {
            const typedEncodeColBlocks = frozenFields.map((field) => {
              const prop = literal(field);
              return `  {
    const v0 = rows[0][${prop}];
    let k = 0;
    if (typeof v0 === 'boolean') {
      k = 1;
      for (let i = 1; i < len; i++) { if (typeof rows[i][${prop}] !== 'boolean') { k = 0; break; } }
    } else if (typeof v0 === 'number') {
      let allInt = ((v0 | 0) === v0 || Number.isSafeInteger(v0)) && !Object.is(v0, -0);
      k = 2;
      for (let i = 1; i < len; i++) {
        const v = rows[i][${prop}];
        if (typeof v !== 'number') { k = 0; break; }
        if (allInt && (((v | 0) !== v && !Number.isSafeInteger(v)) || Object.is(v, -0))) allInt = false;
      }
      if (k === 2 && !allInt) k = 3;
    } else if (typeof v0 === 'string') {
      k = 4;
      for (let i = 1; i < len; i++) { if (typeof rows[i][${prop}] !== 'string') { k = 0; break; } }
    } else if (v0 instanceof Date && Number.isFinite(v0.getTime())) {
      k = 5;
      for (let i = 1; i < len; i++) {
        const d = rows[i][${prop}];
        if (!(d instanceof Date) || !Number.isFinite(d.getTime())) { k = 0; break; }
      }
    }
    writer.u8(k);
    if (k === 1) {
      for (let i = 0; i < len; i += 8) {
        let byte = 0;
        const end = i + 8 < len ? i + 8 : len;
        for (let b = i; b < end; b++) { if (rows[b][${prop}]) byte |= 1 << (b - i); }
        writer.u8(byte);
      }
    } else if (k === 2) {
      for (let i = 0; i < len; i++) writeZigzagInt(rows[i][${prop}], writer);
    } else if (k === 3) {
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i][${prop}]);
    } else if (k === 4) {
      for (let i = 0; i < len; i++) writer.writeUtf8(rows[i][${prop}]);
    } else if (k === 5) {
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i][${prop}].getTime());
    } else {
      for (let i = 0; i < len; i++) writeValue(rows[i][${prop}], writer);
    }
  }`;
            }).join('\n');
            plan.encodeTypedColumns = compileFactory('writeValue, writeZigzagInt', `"use strict"; return function encodeTypedColumns(rows, writer) {\n  const len = rows.length;\n  if (len === 0) return;\n${typedEncodeColBlocks}\n};`)(writeValue, writeZigzagInt) as LayoutPlan['encodeTypedColumns'];
          } else {
            plan.encodeTypedColumns = fallbackEncodeTypedColumns;
          }
        } catch {
          plan.encodeTypedColumns = fallbackEncodeTypedColumns;
        }
        plan.encodeTypedColumns(rows, writer);
        return;
      }
      fallbackEncodeTypedColumns(rows, writer);
    },

    decodeTypedColumns(reader: Reader, count: number): Row[] {
      if (++typedDecodeCalls >= 2 || count >= 16) {
        try {
          if (frozenFields.length === 0) {
            plan.decodeTypedColumns = (_r, c) => {
              const rows = new Array<Row>(c);
              for (let i = 0; i < c; i++) rows[i] = {};
              return rows;
            };
          } else if (!hasProtoField) {
            const rowProps = frozenFields.map((field, idx) => `${literal(field)}: c${idx}[i]`).join(', ');
            const typedColDecls = frozenFields.map((_, idx) => `  const c${idx} = readTypedColumn(reader, count);`).join('\n');
            plan.decodeTypedColumns = compileFactory('readTypedColumn', `"use strict"; return function decodeTypedColumns(reader, count) {\n  const rows = new Array(count);\n${typedColDecls}\n  for (let i = 0; i < count; i++) rows[i] = { ${rowProps} };\n  return rows;\n};`)(readTypedColumn) as LayoutPlan['decodeTypedColumns'];
          } else {
            plan.decodeTypedColumns = fallbackDecodeTypedColumns;
          }
        } catch {
          plan.decodeTypedColumns = fallbackDecodeTypedColumns;
        }
        return plan.decodeTypedColumns(reader, count);
      }
      return fallbackDecodeTypedColumns(reader, count);
    },
  };

  return plan;
}

/** Returns the cached plan for an explicit field list without JSON.stringify allocation. */
export function planForFields(fields: readonly string[]): LayoutPlan {
  if (fields === lastFields && lastFieldsPlan !== null) return lastFieldsPlan;
  const byIdentity = fieldArrayPlans.get(fields);
  if (byIdentity) {
    lastFields = fields;
    lastFieldsPlan = byIdentity;
    return byIdentity;
  }

  let node = trieRoot;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    let children = node.children;
    if (!children) {
      children = new Map();
      node.children = children;
    }
    let next = children.get(field);
    if (!next) {
      next = { children: null, plan: null };
      children.set(field, next);
    }
    node = next;
  }

  let plan = node.plan;
  if (!plan) {
    plan = createLazyPlan(fields);
    if (cachedPlanCount >= MAX_CACHED_PLANS) {
      trieRoot = { children: null, plan: null };
      cachedPlanCount = 0;
      let curr = trieRoot;
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i]!;
        const children = curr.children ?? (curr.children = new Map());
        const next: PlanTrieNode = { children: null, plan: null };
        children.set(field, next);
        curr = next;
      }
      curr.plan = plan;
    } else {
      node.plan = plan;
    }
    cachedPlanCount++;
  }

  fieldArrayPlans.set(fields, plan);
  lastFields = fields;
  lastFieldsPlan = plan;
  return plan;
}

/** Returns the cached plan for a schema, keyed by object identity. */
export function planForSchema(schema: SchemaLike): LayoutPlan {
  if (schema === lastSchema && lastSchemaPlan !== null) return lastSchemaPlan;
  let plan = schemaPlans.get(schema);
  if (!plan) {
    plan = fieldArrayPlans.get(schema.fields) ?? planForFields(schema.fields);
    schemaPlans.set(schema, plan);
  }
  lastSchema = schema;
  lastSchemaPlan = plan;
  return plan;
}
