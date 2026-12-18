import { BinaryCodecError } from './errors.js';
import { defaultDecodeLimits, validateDecodeLimits, type DecodeLimits } from './reader.js';
import { decodeFast, decodeFastMany, encodeFast, encodeFastMany } from './codec.js';
import { Writer } from './writer.js';

export { BinaryCodecError, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> {
  omitFieldNames?: boolean;
}
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

function validateEncodeOptions(options?: EncodeOptions<object>): void {
  if (options?.omitFieldNames === true) {
    throw new BinaryCodecError('omitFieldNames is not supported by the field-header format');
  }
}

function validateManyOptions(options?: EncodeManyOptions<object>): void {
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
const T_NULL = 7;
const T_UNDEFINED = 8;
const T_BIGINT = 9;
const T_SYMBOL = 10;
const T_DATE = 11;
const T_MAP = 12;
const T_SET = 13;
const T_TYPED_ARRAY = 14;
const MAX_TYPE_TAG = T_TYPED_ARRAY;
const TYPED_ARRAY_WIDTHS = [1, 1, 1, 2, 2, 4, 4, 4, 8, 8, 8];
const WELL_KNOWN_SYMBOL_COUNT = 15;

function typesHavePayload(types: readonly number[]): boolean {
  for (const type of types) {
    if (type !== T_NULL && type !== T_UNDEFINED) return true;
  }
  return false;
}

function applyDecodeLimits(input: ArrayBuffer | Uint8Array, limits: Partial<DecodeLimits>, many: boolean): void {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const l: DecodeLimits = { ...defaultDecodeLimits, ...limits };
  validateDecodeLimits(l);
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

  function scanHeader(): number[] { // NOSONAR: scanner state machine
    const types: number[] = [];
    for (;;) {
      need(1);
      const type = u8[pos++]!;
      if (type === 0) break;
      if (type > MAX_TYPE_TAG) throw new BinaryCodecError(`Unknown field type: ${type}`);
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

  function scanValue(type: number, depth: number): void { // NOSONAR: scanner type dispatch
    if (type === T_BOOL) {
      need(1);
      if (u8[pos]! > 1) throw new BinaryCodecError('Invalid boolean value');
      pos += 1;
      return;
    }
    if (type === T_I32) { need(4); pos += 4; return; }
    if (type === T_F64) { need(8); pos += 8; return; }
    if (type === T_NULL || type === T_UNDEFINED) return;
    if (type === T_BIGINT) {
      need(3);
      const sign = u8[pos]!;
      if (sign > 1) throw new BinaryCodecError('Invalid BigInt value');
      const n = u8[pos + 1]! | (u8[pos + 2]! << 8);
      pos += 3;
      need(n);
      if (n === 0) {
        if (sign !== 0) throw new BinaryCodecError('Invalid BigInt value');
      } else if (u8[pos] === 0) {
        throw new BinaryCodecError('Invalid BigInt value');
      }
      pos += n;
      return;
    }
    if (type === T_SYMBOL) {
      need(3);
      const kind = u8[pos]!;
      if (kind > 3) throw new BinaryCodecError('Invalid symbol value');
      const n = u8[pos + 1]! | (u8[pos + 2]! << 8);
      pos += 3;
      if (n > l.maxStringBytes) throw new BinaryCodecError('String too long (maxStringBytes)');
      need(n);
      if ((kind === 1 && n !== 0) || (kind === 3 && n !== 1)) {
        throw new BinaryCodecError('Invalid symbol value');
      }
      if (kind === 3 && u8[pos]! >= WELL_KNOWN_SYMBOL_COUNT) {
        throw new BinaryCodecError('Invalid symbol value');
      }
      pos += n;
      return;
    }
    if (type === T_DATE) { need(8); pos += 8; return; }
    if (type === T_TYPED_ARRAY) {
      need(5);
      const subtype = u8[pos]!;
      if (subtype > 10) throw new BinaryCodecError('Invalid typed array subtype');
      const byteLength = (u8[pos + 1]! | (u8[pos + 2]! << 8) | (u8[pos + 3]! << 16) | (u8[pos + 4]! << 24)) >>> 0;
      const width = TYPED_ARRAY_WIDTHS[subtype]!;
      if (byteLength % width !== 0) throw new BinaryCodecError('Invalid typed array byte length');
      if (byteLength / width > l.maxCollectionLength) throw new BinaryCodecError('Collection length exceeds limit');
      pos += 5;
      need(byteLength);
      pos += byteLength;
      return;
    }
    if (type === T_MAP) { scanMap(depth); return; }
    if (type === T_SET) { scanSet(depth); return; }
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

  function scanAnyValue(depth: number): void {
    need(1);
    const type = u8[pos++]!;
    if (type === 0 || type > MAX_TYPE_TAG) throw new BinaryCodecError(`Unknown value type: ${type}`);
    scanValue(type, depth);
  }

  function scanMap(depth: number): void {
    if (depth > l.maxDepth) throw new BinaryCodecError('Maximum depth exceeded (maxDepth)');
    const count = readCount();
    if (count * 2 > len - pos) throw new BinaryCodecError('Collection length exceeds remaining input');
    for (let i = 0; i < count; i++) {
      scanAnyValue(depth + 1);
      scanAnyValue(depth + 1);
    }
  }

  function scanSet(depth: number): void {
    if (depth > l.maxDepth) throw new BinaryCodecError('Maximum depth exceeded (maxDepth)');
    const count = readCount();
    if (count > len - pos) throw new BinaryCodecError('Collection length exceeds remaining input');
    for (let i = 0; i < count; i++) scanAnyValue(depth + 1);
  }

  function scanObject(depth: number): void {
    if (depth > l.maxDepth) throw new BinaryCodecError('Maximum depth exceeded (maxDepth)');
    const types = scanHeader();
    for (const type of types) scanValue(type, depth + 1);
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

  function scanArray(depth: number): void { // NOSONAR: scanner state machine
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
      if (count > 0 && !typesHavePayload(types)) {
        throw new BinaryCodecError('Non-empty object array requires a payload-bearing field; collection count exceeds remaining input');
      }
      for (let r = 0; r < count; r++) {
        for (const type of types) scanValue(type, depth + 1);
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
      for (const type of types) scanValue(type, 1);
    }
  } else {
    scanObject(0);
  }
  if (pos !== len) throw new BinaryCodecError('Unexpected trailing bytes');
}

function asRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>;
}

/** Encodes a single object into a caller-owned Writer and returns a zero-copy view. */
export function encodeTo<T extends object>(value: T, writer: Writer, options?: EncodeOptions<T>): Uint8Array {
  validateEncodeOptions(options);
  writer.bytes(encodeFast(asRecord(value)));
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

/** Encodes a single object with the field-header format into an independent Uint8Array view. */
export function encode<T extends object>(value: T, options?: EncodeOptions<T>): Uint8Array {
  validateEncodeOptions(options);
  return copyToSlab(encodeFast(asRecord(value)));
}

/** Decodes a single object from the field-header format. */
export function decode<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options?: { limits?: Partial<DecodeLimits> },
): T {
  if (options?.limits !== undefined) applyDecodeLimits(input, options.limits, false);
  return decodeFast(input) as T;
}

/** Encodes a collection into a caller-owned Writer and returns a zero-copy view. */
export function encodeManyTo<T extends object>(
  values: readonly T[],
  writer: Writer,
  options?: EncodeManyOptions<T>,
): Uint8Array {
  validateManyOptions(options);
  writer.bytes(encodeFastMany(values as readonly Record<string, unknown>[]));
  return writer.writtenBytes();
}

/** Encodes a collection with the field-header format into an exact-sized ArrayBuffer. */
export function encodeMany<T extends object>(values: readonly T[], options?: EncodeManyOptions<T>): ArrayBuffer {
  validateManyOptions(options);
  const copy = encodeFastMany(values as readonly Record<string, unknown>[]).slice();
  return copy.buffer as ArrayBuffer;
}

/** Decodes a collection from the field-header format. */
export function decodeMany<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits> } = {},
): T[] {
  if (options.limits !== undefined) applyDecodeLimits(input, options.limits, true);
  return decodeFastMany(input) as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
export { encodeFast, decodeFast, encodeFastMany, decodeFastMany } from './codec.js';
