import { BinaryCodecError } from './errors.js';
import { BodyMode, getHeaderBytes, readHeader, writeHeader, type FrameHeader } from './format.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, inferFields, type ObjectSchema } from './schema.js';
import { compileFastBufferEncoder, planForFields, planForSchema, type FastBufferEncoder, type FastObjectEncoder, type LayoutPlan } from './plan.js';
import { writeComplexValue, writeValuesArray } from './values.js';
import { Writer } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> {
  schema?: ObjectSchema<T>;
  schemaVersion?: number;
  omitFieldNames?: boolean;
}
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

function createReader(input: ArrayBuffer | Uint8Array, limits?: Partial<DecodeLimits>): Reader {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new Reader(bytes, limits ? { ...defaultDecodeLimits, ...limits } : defaultDecodeLimits);
}

const writerPool: Writer[] = [];
const MAX_POOLED_WRITER_CAPACITY = 1 << 20;
let cachedWriter: Writer | null = new Writer();

const SLAB_SIZE = 8192;
const SLAB_MAX_POOLED = SLAB_SIZE >> 1;
const SLAB_MIN_HEADROOM = 512;
let slab = new Uint8Array(SLAB_SIZE);
let slabDv: DataView | null = null;
let slabPos = 0;
let fastBusy = false;

function copyToSlab(src: Uint8Array): Uint8Array {
  const len = src.byteLength;
  if (len === 0) return new Uint8Array(0);
  if (fastBusy || len > SLAB_MAX_POOLED) return src.slice();
  if (slabPos + len > SLAB_SIZE) {
    slab = new Uint8Array(SLAB_SIZE);
    slabDv = null;
    slabPos = 0;
  }
  const start = slabPos;
  const out = slab.subarray(start, start + len);
  slabPos = (start + len + 7) & ~7;
  out.set(src);
  return out;
}

interface SchemaFastEntry {
  full: FastBufferEncoder | null | undefined;
  omit: FastBufferEncoder | null | undefined;
  fullCalls: number;
  omitCalls: number;
  fullVersion: number;
  omitVersion: number;
}
const schemaFastCache = new WeakMap<object, SchemaFastEntry>();
let lastSchemaFastKey: object | null = null;
let lastSchemaFastOmit = false;
let lastSchemaFastVersion = -1;
let lastSchemaFastFn: FastBufferEncoder | null = null;

function assertSchemaVersion(version: number): void {
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) {
    throw new BinaryCodecError('Schema version must be uint16');
  }
}

let lastFrameEncoder: FastObjectEncoder | null = null;
let lastPlainFastFn: FastBufferEncoder | null = null;
let lastFrameMisses = 0;
let prevFrameHash = 0;

function acquireWriter(): Writer {
  return writerPool.pop() ?? new Writer();
}

function getSchemaFastEncoder(schema: ObjectSchema<object>, omitFieldNames: boolean, fields: readonly string[]): FastBufferEncoder | null {
  assertSchemaVersion(schema.version);
  if (schema === lastSchemaFastKey && omitFieldNames === lastSchemaFastOmit &&
      lastSchemaFastVersion === schema.version && lastSchemaFastFn !== null) {
    return lastSchemaFastFn;
  }
  let entry = schemaFastCache.get(schema);
  if (!entry) {
    entry = {
      full: undefined, omit: undefined, fullCalls: 0, omitCalls: 0,
      fullVersion: -1, omitVersion: -1,
    };
    schemaFastCache.set(schema, entry);
  }
  if (omitFieldNames) {
    if (entry.omitVersion !== schema.version) {
      entry.omit = undefined;
      entry.omitCalls = 0;
      entry.omitVersion = schema.version;
    }
    if (entry.omit === undefined) {
      if (++entry.omitCalls < 2) return null;
      const header = getHeaderBytes(BodyMode.Object, schema.version, fields, true);
      entry.omit = compileFastBufferEncoder(fields, header);
    }
    if (entry.omit !== null) {
      lastSchemaFastKey = schema;
      lastSchemaFastOmit = true;
      lastSchemaFastVersion = schema.version;
      lastSchemaFastFn = entry.omit;
    }
    return entry.omit;
  }
  if (entry.fullVersion !== schema.version) {
    entry.full = undefined;
    entry.fullCalls = 0;
    entry.fullVersion = schema.version;
  }
  if (entry.full === undefined) {
    if (++entry.fullCalls < 2) return null;
    const header = getHeaderBytes(BodyMode.Object, schema.version, fields, false);
    entry.full = compileFastBufferEncoder(fields, header);
  }
  if (entry.full !== null) {
    lastSchemaFastKey = schema;
    lastSchemaFastOmit = false;
    lastSchemaFastVersion = schema.version;
    lastSchemaFastFn = entry.full;
  }
  return entry.full;
}

function writeSingleObject<T extends object>(value: T, writer: Writer, options?: EncodeOptions<T>): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BinaryCodecError('encode() expects a non-null object');
  }
  if (options !== undefined) {
    const omitFieldNames = options.omitFieldNames === true;
    if (omitFieldNames && !options.schema) {
      throw new BinaryCodecError('omitFieldNames requires an explicit schema');
    }
    const schema = options.schema;
    if (schema) {
      assertSchemaVersion(schema.version);
      const plan = planForSchema(schema);
      const fast = getSchemaFastEncoder(schema as ObjectSchema<object>, omitFieldNames, plan.fields);
      if (fast !== null && writer._writeRaw(value as Record<string, unknown>, fast)) return;
      const extra = plan.firstExtraKey(value as Record<string, unknown>);
      if (extra !== null) throw new BinaryCodecError(`Object has field not present in schema: ${extra}`);
      writeHeader(writer, BodyMode.Object, schema.version, plan.fields, omitFieldNames);
      plan.encodeRow(value as Record<string, unknown>, writer);
      return;
    }
  }

  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const schemaVersion = options?.schemaVersion ?? 1;
    assertSchemaVersion(schemaVersion);
    const obj = value as Record<string, unknown>;
    if (schemaVersion === 1) {
      if (lastPlainFastFn !== null && writer._writeRaw(obj, lastPlainFastFn)) {
        lastFrameMisses = 0;
        return;
      }
      if (lastFrameEncoder !== null) {
        if (lastFrameEncoder(obj, writer, 0)) {
          lastFrameMisses = 0;
          return;
        }
        if (++lastFrameMisses >= 2) {
          lastFrameEncoder = null;
          lastPlainFastFn = null;
        }
      } else if (lastPlainFastFn !== null && ++lastFrameMisses >= 2) {
        lastPlainFastFn = null;
      }
    }
    const hash = writer.writeFrameObject(schemaVersion, BodyMode.Object, obj, writeComplexValue);
    if (schemaVersion === 1) {
      if (hash === prevFrameHash) {
        const plan = planForFields(Object.keys(obj));
        const enc = plan.encodeFrame;
        if (enc !== null) {
          lastFrameEncoder = enc;
          lastPlainFastFn = plan.fastFrame;
          lastFrameMisses = 0;
        }
      } else {
        prevFrameHash = hash;
      }
    }
    return;
  }
  const keys = Object.keys(value);
  const vals = Object.values(value);
  writer.writeFrameAndKeys(options?.schemaVersion ?? 1, BodyMode.Object, keys);
  writeValuesArray(vals, writer, 0);
}

/** Encodes a single object into a caller-owned Writer and returns a zero-copy view. */
export function encodeTo<T extends object>(value: T, writer: Writer, options?: EncodeOptions<T>): Uint8Array {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (options === undefined) {
      if (lastPlainFastFn !== null) {
        const proto = Object.getPrototypeOf(value);
        if ((proto === Object.prototype || proto === null) && writer._writeRaw(value as Record<string, unknown>, lastPlainFastFn)) {
          lastFrameMisses = 0;
          return writer.writtenBytes();
        }
      }
    } else if (options.schema !== undefined) {
      assertSchemaVersion(options.schema.version);
      if (lastSchemaFastFn !== null
          && options.schema === lastSchemaFastKey
          && options.schema.version === lastSchemaFastVersion
          && (options.omitFieldNames === true) === lastSchemaFastOmit
          && writer._writeRaw(value as Record<string, unknown>, lastSchemaFastFn)) {
        return writer.writtenBytes();
      }
    }
  }
  writeSingleObject(value, writer, options);
  return writer.writtenBytes();
}

/**
 * Encodes a single object into an independent, retainable `Uint8Array`.
 * Small frames may share an internal rolling slab (`byteOffset` may be non-zero);
 * call `bytes.slice().buffer` if you need a standalone transferable `ArrayBuffer`.
 */
export function encode<T extends object>(value: T, options?: EncodeOptions<T>): Uint8Array {
  if (!fastBusy && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    let fn: FastBufferEncoder | null = null;
    if (options === undefined) {
      if (lastPlainFastFn !== null) {
        const proto = Object.getPrototypeOf(value);
        if (proto === Object.prototype || proto === null) fn = lastPlainFastFn;
      }
    } else if (options.schema !== undefined) {
      assertSchemaVersion(options.schema.version);
      if (lastSchemaFastFn !== null
          && options.schema === lastSchemaFastKey
          && options.schema.version === lastSchemaFastVersion
          && (options.omitFieldNames === true) === lastSchemaFastOmit) {
        fn = lastSchemaFastFn;
      }
    }
    if (fn !== null) {
      if (SLAB_SIZE - slabPos < SLAB_MIN_HEADROOM) {
        slab = new Uint8Array(SLAB_SIZE);
        slabDv = null;
        slabPos = 0;
      }
      const curSlab = slab;
      const start = slabPos;
      const dv = slabDv ?? (slabDv = new DataView(curSlab.buffer));
      fastBusy = true;
      try {
        const end = fn(value as Record<string, unknown>, curSlab, start, dv, SLAB_SIZE, 0);
        if (end > start) {
          slabPos = (end + 7) & ~7;
          return curSlab.subarray(start, end);
        }
      } finally {
        fastBusy = false;
      }
    }
  }
  const writer = cachedWriter ?? acquireWriter();
  cachedWriter = null;
  try {
    writeSingleObject(value, writer, options);
    return copyToSlab(writer.writtenBytes());
  } finally {
    writer.reset();
    if (cachedWriter === null && writer.capacity <= MAX_POOLED_WRITER_CAPACITY) {
      cachedWriter = writer;
    } else if (writerPool.length < 4 && writer.capacity <= MAX_POOLED_WRITER_CAPACITY) {
      writerPool.push(writer);
    }
  }
}

function assertSchemaMatches(header: FrameHeader, schema: { version: number }, plan: LayoutPlan): void {
  if (header.schemaVersion !== schema.version) {
    throw new BinaryCodecError('Frame schema does not match supplied schema');
  }
  if (header.omitFieldNames) {
    if (header.schemaHash !== plan.schemaHash) {
      throw new BinaryCodecError('Frame schema does not match supplied schema');
    }
    return;
  }
  const headerFields = header.fields;
  const planFields = plan.fields;
  if (headerFields.length !== planFields.length) {
    throw new BinaryCodecError('Frame schema does not match supplied schema');
  }
  for (let i = 0; i < headerFields.length; i++) {
    if (headerFields[i] !== planFields[i]) {
      throw new BinaryCodecError('Frame schema does not match supplied schema');
    }
  }
}

export function decode<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options?: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> },
): T {
  const reader = createReader(input, options?.limits);
  const header = readHeader(reader);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');
  const schema = options?.schema;
  if (header.omitFieldNames && !schema) {
    throw new BinaryCodecError('Cannot decode frame with omitted field names without a schema');
  }

  const plan = schema ? planForSchema(schema) : planForFields(header.fields);
  if (schema) assertSchemaMatches(header, schema, plan);

  const result = plan.createRow(reader);
  reader.assertFinished();
  return result as T;
}

function validateCollectionRows(values: readonly unknown[], plan: LayoutPlan): void {
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new BinaryCodecError('encodeMany() expects objects');
    }
    if (plan.firstExtraKey(value as Record<string, unknown>) !== null) {
      throw new BinaryCodecError('Collection contains a field outside the selected layout');
    }
  }
}

function writeCollection<T extends object>(
  values: readonly T[],
  writer: Writer,
  options?: EncodeManyOptions<T>,
): void {
  const mode = options?.mode ?? 'tuples';
  if (mode !== 'tuples' && mode !== 'columns') throw new BinaryCodecError(`Unknown collection mode: ${String(mode)}`);
  const omitFieldNames = options?.omitFieldNames === true;
  if (omitFieldNames && !options?.schema) {
    throw new BinaryCodecError('omitFieldNames requires an explicit schema');
  }

  const schema = options?.schema;
  const first = values[0];
  const inferredFields = schema ? undefined : (first ? inferFields(first) : []);
  const plan = schema ? planForSchema(schema) : planForFields(inferredFields!);
  const useTypedColumns = mode === 'columns' && values.length >= 4;
  const bodyMode = mode === 'tuples'
    ? BodyMode.Tuples
    : (useTypedColumns ? BodyMode.TypedColumns : BodyMode.Columns);
  const schemaVersion = schema?.version ?? options?.schemaVersion ?? 1;

  if (schema) {
    writeHeader(writer, bodyMode, schemaVersion, plan.fields, omitFieldNames);
  } else {
    writer.writeFrameAndKeys(schemaVersion, bodyMode, plan.fields);
  }
  writer.varuint(values.length);

  if (mode === 'tuples') {
    const fastRow = values.length >= 4 ? plan.fastRow : null;
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new BinaryCodecError('encodeMany() expects objects');
      }
      if (fastRow !== null && writer._writeRaw(value as Record<string, unknown>, fastRow)) continue;
      if (plan.firstExtraKey(value as Record<string, unknown>) !== null) {
        throw new BinaryCodecError('Collection contains a field outside the selected layout');
      }
      plan.encodeRow(value as Record<string, unknown>, writer);
    }
  } else {
    validateCollectionRows(values, plan);
    if (useTypedColumns) {
      plan.encodeTypedColumns(values as readonly Record<string, unknown>[], writer);
    } else {
      plan.encodeColumns(values as readonly Record<string, unknown>[], writer);
    }
  }
}

/** Encodes a collection into a caller-owned Writer and returns a zero-copy view. */
export function encodeManyTo<T extends object>(
  values: readonly T[],
  writer: Writer,
  options?: EncodeManyOptions<T>,
): Uint8Array {
  writeCollection(values, writer, options);
  return writer.writtenBytes();
}

export function encodeMany<T extends object>(values: readonly T[], options?: EncodeManyOptions<T>): ArrayBuffer {
  const writer = cachedWriter ?? acquireWriter();
  cachedWriter = null;
  try {
    writeCollection(values, writer, options);
    return writer.finish();
  } finally {
    writer.reset();
    if (cachedWriter === null && writer.capacity <= MAX_POOLED_WRITER_CAPACITY) {
      cachedWriter = writer;
    } else if (writerPool.length < 4 && writer.capacity <= MAX_POOLED_WRITER_CAPACITY) {
      writerPool.push(writer);
    }
  }
}

export function decodeMany<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T[] {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader);
  if (header.mode === BodyMode.Object) throw new BinaryCodecError('Frame contains a single object, not a collection');
  if (header.omitFieldNames && !options.schema) {
    throw new BinaryCodecError('Cannot decode frame with omitted field names without a schema');
  }

  const count = reader.collectionLength(reader.varuint(), 1);
  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema) assertSchemaMatches(header, options.schema, plan);

  let rows: Record<string, unknown>[];
  if (header.mode === BodyMode.Tuples) {
    rows = new Array<Record<string, unknown>>(count);
    for (let i = 0; i < count; i++) rows[i] = plan.createRow(reader);
  } else if (header.mode === BodyMode.TypedColumns) {
    rows = plan.decodeTypedColumns(reader, count);
  } else {
    rows = plan.decodeColumns(reader, count);
  }
  reader.assertFinished();
  return rows as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
export { encodeSimple, decodeSimple, encodeSimpleMany, decodeSimpleMany } from './simple.js';
