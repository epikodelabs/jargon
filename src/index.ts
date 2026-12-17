import { BinaryCodecError } from './errors.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, type ObjectSchema } from './schema.js';
import { decodeSimple, decodeSimpleMany, encodeSimple, encodeSimpleMany } from './simple.js';
import { Writer } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> {
  schema?: ObjectSchema<T>;
  schemaVersion?: number;
  omitFieldNames?: boolean;
}
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

interface ValidatableOptions {
  readonly schema?: { readonly version: number };
  readonly schemaVersion?: number;
  readonly omitFieldNames?: boolean;
}

function assertSchemaVersion(version: number): void {
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) {
    throw new BinaryCodecError('Schema version must be uint16');
  }
}

function validateEncodeOptions(options?: ValidatableOptions): void {
  if (options === undefined) return;
  if (options.schema !== undefined) assertSchemaVersion(options.schema.version);
  if (options.schemaVersion !== undefined) assertSchemaVersion(options.schemaVersion);
  if (options.omitFieldNames === true) {
    throw new BinaryCodecError('omitFieldNames is not supported by the simple format');
  }
}

function validateManyOptions(options?: ValidatableOptions & { readonly mode?: CollectionMode }): void {
  validateEncodeOptions(options);
  if (options?.mode !== undefined && options.mode !== 'tuples' && options.mode !== 'columns') {
    throw new BinaryCodecError(`Unknown collection mode: ${String(options.mode)}`);
  }
}

const T_BOOL = 1;
const T_I32 = 2;
const T_F64 = 3;
const T_STR = 4;
const T_OBJECT = 5;
const T_ARRAY = 6;

function applyDecodeLimits(input: ArrayBuffer | Uint8Array, limits: Partial<DecodeLimits>, many: boolean): void {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const l: DecodeLimits = { ...defaultDecodeLimits, ...limits };
  if (!Number.isSafeInteger(l.maxBytes) || l.maxBytes < 0) {
    throw new BinaryCodecError('Invalid maxBytes limit');
  }
  if (u8.byteLength > l.maxBytes) throw new BinaryCodecError('Input exceeds maxBytes');
  const len = u8.byteLength;
  let pos = 0;

  const need = (n: number): void => {
    if (pos + n > len) throw new BinaryCodecError('Truncated payload');
  };

  function readCount(): number {
    need(4);
    const count = (u8[pos]! | (u8[pos + 1]! << 8) | (u8[pos + 2]! << 16) | (u8[pos + 3]! << 24)) >>> 0;
    pos += 4;
    if (count > l.maxCollectionLength) throw new BinaryCodecError('Collection length exceeds limit');
    return count;
  }

  function scanHeader(): number[] {
    const types: number[] = [];
    for (;;) {
      need(1);
      const type = u8[pos++]!;
      if (type === 0) break;
      if (type > T_ARRAY) throw new BinaryCodecError(`Unknown field type: ${type}`);
      const nameStart = pos;
      while (pos < len && u8[pos] !== 0) pos++;
      if (pos >= len) throw new BinaryCodecError('Unterminated field name');
      if (pos - nameStart > l.maxStringBytes) {
        throw new BinaryCodecError('String too long (maxStringBytes)');
      }
      pos++;
      types.push(type);
      if (types.length > l.maxFields) throw new BinaryCodecError('Too many fields (maxFields)');
      if (types.length > l.maxCollectionLength) {
        throw new BinaryCodecError('Collection length exceeds limit');
      }
    }
    return types;
  }

  function scanValue(type: number, depth: number): void {
    if (type === T_BOOL) { need(1); pos += 1; return; }
    if (type === T_I32) { need(4); pos += 4; return; }
    if (type === T_F64) { need(8); pos += 8; return; }
    if (type === T_STR) {
      need(2);
      const n = u8[pos]! | (u8[pos + 1]! << 8);
      pos += 2;
      if (n > l.maxStringBytes) throw new BinaryCodecError('String too long (maxStringBytes)');
      need(n);
      pos += n;
      return;
    }
    if (type === T_OBJECT) { scanObject(depth); return; }
    if (type === T_ARRAY) { scanArray(depth); return; }
    throw new BinaryCodecError(`Unknown value type: ${type}`);
  }

  function scanObject(depth: number): void {
    if (depth > l.maxDepth) throw new BinaryCodecError('Maximum depth exceeded (maxDepth)');
    const types = scanHeader();
    for (let i = 0; i < types.length; i++) scanValue(types[i]!, depth + 1);
  }

  function scanPrimitiveArray(type: number, count: number): void {
    if (type === T_BOOL) { need(count); pos += count; return; }
    if (type === T_I32) { need(count * 4); pos += count * 4; return; }
    if (type === T_F64) { need(count * 8); pos += count * 8; return; }
    if (type === T_STR) {
      for (let i = 0; i < count; i++) {
        need(2);
        const n = u8[pos]! | (u8[pos + 1]! << 8);
        pos += 2;
        if (n > l.maxStringBytes) throw new BinaryCodecError('String too long (maxStringBytes)');
        need(n);
        pos += n;
      }
      return;
    }
    throw new BinaryCodecError(`Unknown primitive array type: ${type}`);
  }

  function scanArray(depth: number): void {
    if (depth > l.maxDepth) throw new BinaryCodecError('Maximum depth exceeded (maxDepth)');
    need(1);
    const kind = u8[pos++]!;
    if (kind === 3) {
      need(1);
      const type = u8[pos++]!;
      if (type < T_BOOL || type > T_STR) throw new BinaryCodecError(`Unknown primitive array type: ${type}`);
      const count = readCount();
      scanPrimitiveArray(type, count);
      return;
    }
    if (kind === 1) {
      const types = scanHeader();
      const count = readCount();
      for (let r = 0; r < count; r++) {
        for (let i = 0; i < types.length; i++) scanValue(types[i]!, depth + 1);
      }
      return;
    }
    const count = readCount();
    if (kind === 2) {
      for (let i = 0; i < count; i++) scanObject(depth + 1);
      return;
    }
    if (kind === 0) {
      for (let i = 0; i < count; i++) {
        need(1);
        scanValue(u8[pos++]!, depth + 1);
      }
      return;
    }
    throw new BinaryCodecError(`Unknown array kind: ${kind}`);
  }

  if (many && len >= 2 && u8[0] === 0 && u8[1] === 0xfe) {
    pos = 2;
    scanArray(0);
  } else if (many) {
    const types = scanHeader();
    const count = readCount();
    for (let r = 0; r < count; r++) {
      for (let i = 0; i < types.length; i++) scanValue(types[i]!, 1);
    }
  } else {
    scanObject(0);
  }
  if (pos !== len) throw new BinaryCodecError('Unexpected trailing bytes');
}

function assertSchemaMatches(value: Record<string, unknown>, schema?: ObjectSchema<object>): void {
  if (schema === undefined) return;
  const fields = schema.fields;
  let i = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (i >= fields.length || key !== fields[i]) {
      throw new BinaryCodecError('Frame schema does not match supplied schema');
    }
    i++;
  }
  if (i !== fields.length) {
    throw new BinaryCodecError('Frame schema does not match supplied schema');
  }
}

function isHeterogeneousManyFrame(u8: Uint8Array): boolean {
  return u8.byteLength >= 2 && u8[0] === 0 && u8[1] === 0xfe && (u8.byteLength < 3 || u8[2] !== 1);
}

function assertManySchemaMatches(
  rows: readonly Record<string, unknown>[],
  frame: Uint8Array,
  schema?: ObjectSchema<object>,
): void {
  if (schema === undefined || rows.length === 0) return;
  // Homogeneous frames share one header across all rows, so checking row 0 covers all rows in O(1).
  if (!isHeterogeneousManyFrame(frame)) {
    assertSchemaMatches(rows[0]!, schema);
    return;
  }
  for (let i = 0; i < rows.length; i++) {
    assertSchemaMatches(rows[i]!, schema);
  }
}

function asRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** Encodes a single object into a caller-owned Writer and returns a zero-copy view. */
export function encodeTo<T extends object>(value: T, writer: Writer, options?: EncodeOptions<T>): Uint8Array {
  validateEncodeOptions(options);
  const record = asRecord(value);
  assertSchemaMatches(record, options?.schema as ObjectSchema<object> | undefined);
  writer.bytes(encodeSimple(record));
  return writer.writtenBytes();
}

const SLAB_SIZE = 8192;
let slab = new Uint8Array(SLAB_SIZE);
let slabPos = 0;

function copyToSlab(view: Uint8Array): Uint8Array {
  const len = view.byteLength;
  if (len === 0) return new Uint8Array(0);
  if (len > SLAB_SIZE) return view.slice();
  if (slabPos + len > SLAB_SIZE) {
    slab = new Uint8Array(SLAB_SIZE);
    slabPos = 0;
  }
  const start = slabPos;
  if (len <= 64) {
    for (let i = 0; i < len; i++) slab[start + i] = view[i]!;
  } else {
    slab.set(view, start);
  }
  slabPos = (start + len + 7) & ~7;
  return slab.subarray(start, start + len);
}

/** Encodes a single object with the simple schema-header format into an independent Uint8Array view. */
export function encode<T extends object>(value: T, options?: EncodeOptions<T>): Uint8Array {
  validateEncodeOptions(options);
  const record = asRecord(value);
  assertSchemaMatches(record, options?.schema as ObjectSchema<object> | undefined);
  return copyToSlab(encodeSimple(record));
}

/** Decodes a single object from the simple schema-header format. */
export function decode<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options?: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> },
): T {
  if (options?.limits !== undefined) applyDecodeLimits(input, options.limits, false);
  const result = decodeSimple(input);
  assertSchemaMatches(result, options?.schema as ObjectSchema<object> | undefined);
  return result as T;
}

/** Encodes a collection into a caller-owned Writer and returns a zero-copy view. */
export function encodeManyTo<T extends object>(
  values: readonly T[],
  writer: Writer,
  options?: EncodeManyOptions<T>,
): Uint8Array {
  validateManyOptions(options);
  const rows = values as readonly Record<string, unknown>[];
  const encoded = encodeSimpleMany(rows);
  assertManySchemaMatches(rows, encoded, options?.schema as ObjectSchema<object> | undefined);
  writer.bytes(encoded);
  return writer.writtenBytes();
}

/** Encodes a collection with the simple schema-header format into an exact-sized ArrayBuffer. */
export function encodeMany<T extends object>(values: readonly T[], options?: EncodeManyOptions<T>): ArrayBuffer {
  validateManyOptions(options);
  const rows = values as readonly Record<string, unknown>[];
  const encoded = encodeSimpleMany(rows);
  assertManySchemaMatches(rows, encoded, options?.schema as ObjectSchema<object> | undefined);
  const copy = encoded.slice();
  return copy.buffer as ArrayBuffer;
}

/** Decodes a collection from the simple schema-header format. */
export function decodeMany<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T[] {
  if (options.limits !== undefined) applyDecodeLimits(input, options.limits, true);
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const rows = decodeSimpleMany(u8);
  assertManySchemaMatches(rows, u8, options.schema as ObjectSchema<object> | undefined);
  return rows as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
export { encodeSimple, decodeSimple, encodeSimpleMany, decodeSimpleMany } from './simple.js';
