import { BinaryCodecError } from './errors.js';
import { BodyMode, readHeader, writeHeader, type FrameHeader } from './format.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, inferFields, type ObjectSchema } from './schema.js';
import { planForFields, planForSchema, type LayoutPlan } from './plan.js';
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

function acquireWriter(): Writer {
  return writerPool.pop() ?? new Writer();
}

function releaseWriter(writer: Writer): void {
  writer.reset();
  if (writerPool.length < 4 && writer.capacity <= MAX_POOLED_WRITER_CAPACITY) writerPool.push(writer);
}

/** Encodes a single object into a caller-owned Writer and returns a zero-copy view. */
export function encodeTo<T extends object>(value: T, writer: Writer, options: EncodeOptions<T> = {}): Uint8Array {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BinaryCodecError('encode() expects a non-null object');
  }
  const omitFieldNames = options.omitFieldNames === true;
  if (omitFieldNames && !options.schema) {
    throw new BinaryCodecError('omitFieldNames requires an explicit schema');
  }

  const plan = options.schema
    ? planForSchema(options.schema)
    : planForFields(inferFields(value));
  if (options.schema) {
    const extra = plan.firstExtraKey(value as Record<string, unknown>);
    if (extra !== null) throw new BinaryCodecError(`Object has field not present in schema: ${extra}`);
  }

  writeHeader(writer, BodyMode.Object, options.schema?.version ?? options.schemaVersion ?? 1, plan.fields, omitFieldNames);
  plan.encodeRow(value as Record<string, unknown>, writer);
  return writer.writtenBytes();
}

export function encode<T extends object>(value: T, options: EncodeOptions<T> = {}): ArrayBuffer {
  const writer = acquireWriter();
  try {
    encodeTo(value, writer, options);
    return writer.finish();
  } finally {
    releaseWriter(writer);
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
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');
  if (header.omitFieldNames && !options.schema) {
    throw new BinaryCodecError('Cannot decode frame with omitted field names without a schema');
  }

  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema) assertSchemaMatches(header, options.schema, plan);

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

/** Encodes a collection into a caller-owned Writer and returns a zero-copy view. */
export function encodeManyTo<T extends object>(
  values: readonly T[],
  writer: Writer,
  options: EncodeManyOptions<T> = {},
): Uint8Array {
  const mode = options.mode ?? 'tuples';
  if (mode !== 'tuples' && mode !== 'columns') throw new BinaryCodecError(`Unknown collection mode: ${String(mode)}`);
  const omitFieldNames = options.omitFieldNames === true;
  if (omitFieldNames && !options.schema) {
    throw new BinaryCodecError('omitFieldNames requires an explicit schema');
  }

  const first = values[0];
  const inferredFields = first ? inferFields(first) : [];
  const plan = options.schema ? planForSchema(options.schema) : planForFields(inferredFields);
  const useTypedColumns = mode === 'columns' && values.length >= 4;
  const bodyMode = mode === 'tuples'
    ? BodyMode.Tuples
    : (useTypedColumns ? BodyMode.TypedColumns : BodyMode.Columns);

  writeHeader(
    writer,
    bodyMode,
    options.schema?.version ?? options.schemaVersion ?? 1,
    plan.fields,
    omitFieldNames,
  );
  writer.varuint(values.length);

  if (mode === 'tuples') {
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new BinaryCodecError('encodeMany() expects objects');
      }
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
  return writer.writtenBytes();
}

export function encodeMany<T extends object>(values: readonly T[], options: EncodeManyOptions<T> = {}): ArrayBuffer {
  const writer = acquireWriter();
  try {
    encodeManyTo(values, writer, options);
    return writer.finish();
  } finally {
    releaseWriter(writer);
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
