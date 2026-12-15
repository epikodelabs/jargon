import { BinaryCodecError } from './errors.js';
import { BodyMode, readHeader, writeHeader } from './format.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, inferFields, type ObjectSchema } from './schema.js';
import { readValue, writeValue } from './values.js';
import { Writer } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> { schema?: ObjectSchema<T>; schemaVersion?: number; }
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

function objectFields<T extends object>(value: T, schema?: ObjectSchema<T>): string[] {
  const fields = schema ? [...schema.fields] : inferFields(value);
  if (!schema) return fields;
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new BinaryCodecError(`Object has field not present in schema: ${key}`);
  return fields;
}
function createReader(input: ArrayBuffer | Uint8Array, limits?: Partial<DecodeLimits>): Reader {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new Reader(bytes, { ...defaultDecodeLimits, ...limits });
}

export function encode<T extends object>(value: T, options: EncodeOptions<T> = {}): ArrayBuffer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BinaryCodecError('encode() expects a non-null object');
  const fields = objectFields(value, options.schema); const writer = new Writer();
  writeHeader(writer, BodyMode.Object, options.schema?.version ?? options.schemaVersion ?? 1, fields);
  for (const field of fields) writeValue((value as Record<string, unknown>)[field], writer);
  return writer.finish();
}

export function decode<T extends object = Record<string, unknown>>(input: ArrayBuffer | Uint8Array, options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {}): T {
  const reader = createReader(input, options.limits); const header = readHeader(reader);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');
  const result: Record<string, unknown> = Object.create(null);
  for (const field of header.fields) result[field] = readValue(reader);
  reader.assertFinished();
  if (options.schema) {
    for (const field of options.schema.fields) if (!Object.hasOwn(result, field)) result[field] = undefined;
  }
  return result as T;
}

export function encodeMany<T extends object>(values: readonly T[], options: EncodeManyOptions<T> = {}): ArrayBuffer {
  const mode = options.mode ?? 'tuples';
  const first = values[0];
  const fields = options.schema ? [...options.schema.fields] : first ? inferFields(first) : [];
  for (const value of values) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BinaryCodecError('encodeMany() expects objects');
    const keys = Object.keys(value);
    if (keys.some(key => !fields.includes(key))) throw new BinaryCodecError('Collection contains a field outside the selected layout');
  }
  const writer = new Writer();
  writeHeader(writer, mode === 'columns' ? BodyMode.Columns : BodyMode.Tuples, options.schema?.version ?? options.schemaVersion ?? 1, fields);
  writer.varuint(values.length);
  if (mode === 'tuples') {
    for (const value of values) for (const field of fields) writeValue((value as Record<string, unknown>)[field], writer);
  } else {
    for (const field of fields) for (const value of values) writeValue((value as Record<string, unknown>)[field], writer);
  }
  return writer.finish();
}

export function decodeMany<T extends object = Record<string, unknown>>(input: ArrayBuffer | Uint8Array, options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {}): T[] {
  const reader = createReader(input, options.limits); const header = readHeader(reader);
  if (header.mode === BodyMode.Object) throw new BinaryCodecError('Frame contains a single object, not a collection');
  const count = reader.varuint();
  if (count > reader.limits.maxCollectionLength) throw new BinaryCodecError('Object count exceeds maxCollectionLength');
  const rows = Array.from({ length: count }, () => Object.create(null) as Record<string, unknown>);
  if (header.mode === BodyMode.Tuples) {
    for (const row of rows) for (const field of header.fields) row[field] = readValue(reader);
  } else {
    for (const field of header.fields) for (const row of rows) row[field] = readValue(reader);
  }
  reader.assertFinished();
  if (options.schema) for (const row of rows) for (const field of options.schema.fields) if (!Object.hasOwn(row, field)) row[field] = undefined;
  return rows as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
