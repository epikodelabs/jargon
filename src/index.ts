import { BinaryCodecError } from './errors.js';
import { BodyMode, readHeader, writeHeader } from './format.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, inferFields, type ObjectSchema } from './schema.js';
import { planForFields, planForSchema } from './plan.js';
import { readValue } from './values.js';
import { Writer } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> { schema?: ObjectSchema<T>; schemaVersion?: number; }
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

function createReader(input: ArrayBuffer | Uint8Array, limits?: Partial<DecodeLimits>): Reader {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new Reader(bytes, { ...defaultDecodeLimits, ...limits });
}

export function encode<T extends object>(value: T, options: EncodeOptions<T> = {}): ArrayBuffer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BinaryCodecError('encode() expects a non-null object');
  }

  const plan = options.schema
    ? planForSchema(options.schema)
    : planForFields(inferFields(value));
  if (options.schema) {
    for (const key of Object.keys(value)) {
      if (!plan.fieldSet.has(key)) throw new BinaryCodecError(`Object has field not present in schema: ${key}`);
    }
  }

  const writer = new Writer();
  writeHeader(writer, BodyMode.Object, options.schema?.version ?? options.schemaVersion ?? 1, plan.fields);
  plan.encodeRow(value as Record<string, unknown>, writer);
  return writer.finish();
}

export function decode<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');

  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema && (header.schemaVersion !== options.schema.version || header.fields.length !== plan.fields.length ||
      header.fields.some((field, index) => field !== plan.fields[index]))) {
    throw new BinaryCodecError('Frame schema does not match supplied schema');
  }

  const result: Record<string, unknown> = Object.create(null);
  plan.decodeRow(reader, result);
  reader.assertFinished();
  return result as T;
}

export function encodeMany<T extends object>(values: readonly T[], options: EncodeManyOptions<T> = {}): ArrayBuffer {
  const mode = options.mode ?? 'tuples';
  if (mode !== 'tuples' && mode !== 'columns') throw new BinaryCodecError(`Unknown collection mode: ${String(mode)}`);

  const first = values[0];
  const plan = options.schema
    ? planForSchema(options.schema)
    : planForFields(first ? inferFields(first) : []);

  for (const value of values) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new BinaryCodecError('encodeMany() expects objects');
    }
    for (const key of Object.keys(value)) {
      if (!plan.fieldSet.has(key)) throw new BinaryCodecError('Collection contains a field outside the selected layout');
    }
  }

  const writer = new Writer();
  writeHeader(writer, mode === 'columns' ? BodyMode.Columns : BodyMode.Tuples,
    options.schema?.version ?? options.schemaVersion ?? 1, plan.fields);
  writer.varuint(values.length);

  if (mode === 'tuples') {
    for (const value of values) plan.encodeRow(value as Record<string, unknown>, writer);
  } else {
    for (let fieldIndex = 0; fieldIndex < plan.getters.length; fieldIndex++) {
      const get = plan.getters[fieldIndex]!;
      for (const value of values) {
        // The getter is compiled with a literal property name and cached with the layout.
        const item = get(value as Record<string, unknown>);
        // Reuse the value writer through the precompiled one-field accessor.
        plan.encodeValueAt(fieldIndex, item, writer);
      }
    }
  }
  return writer.finish();
}

export function decodeMany<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T[] {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader);
  if (header.mode === BodyMode.Object) throw new BinaryCodecError('Frame contains a single object, not a collection');

  const count = reader.collectionLength(reader.varuint(), 1);
  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema && (header.schemaVersion !== options.schema.version || header.fields.length !== plan.fields.length ||
      header.fields.some((field, index) => field !== plan.fields[index]))) {
    throw new BinaryCodecError('Frame schema does not match supplied schema');
  }

  const rows = Array.from({ length: count }, () => Object.create(null) as Record<string, unknown>);
  if (header.mode === BodyMode.Tuples) {
    for (const row of rows) plan.decodeRow(reader, row);
  } else {
    for (let fieldIndex = 0; fieldIndex < plan.setters.length; fieldIndex++) {
      const set = plan.setters[fieldIndex]!;
      for (const row of rows) set(row, readValue(reader));
    }
  }
  reader.assertFinished();
  return rows as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
