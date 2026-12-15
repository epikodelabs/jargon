import { BinaryCodecError } from './errors.js';
import { BodyMode, readHeader, writeHeader } from './format.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, inferFields, type ObjectSchema } from './schema.js';
import { planForFields, planForSchema, type LayoutPlan } from './plan.js';
import { readValue, writeValue } from './values.js';
import { Writer } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> { schema?: ObjectSchema<T>; schemaVersion?: number; }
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

/** Returns the first own enumerable key that is not part of the layout, or null. */
function firstExtraKey(value: object, fieldSet: ReadonlySet<string>): string | null {
  for (const key of Object.keys(value)) {
    if (!fieldSet.has(key)) return key;
  }
  return null;
}

export function encode<T extends object>(value: T, options: EncodeOptions<T> = {}): ArrayBuffer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new BinaryCodecError('encode() expects a non-null object');
  }

  const plan = options.schema
    ? planForSchema(options.schema)
    : planForFields(inferFields(value));
  if (options.schema) {
    const extra = firstExtraKey(value, plan.fieldSet);
    if (extra !== null) throw new BinaryCodecError(`Object has field not present in schema: ${extra}`);
  }

  const writer = acquireWriter();
  try {
    writeHeader(writer, BodyMode.Object, options.schema?.version ?? options.schemaVersion ?? 1, plan.fields);
    plan.encodeRow(value as Record<string, unknown>, writer);
    return writer.finish();
  } finally {
    releaseWriter(writer);
  }
}

export function decode<T extends object = Record<string, unknown>>(
  input: ArrayBuffer | Uint8Array,
  options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {},
): T {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');

  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema) assertSchemaMatches(header, options.schema, plan);

  const result: Record<string, unknown> = {};
  plan.decodeRow(reader, result);
  reader.assertFinished();
  return result as T;
}

function validateCollectionRows(values: readonly unknown[], fieldSet: ReadonlySet<string>): void {
  for (const value of values) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new BinaryCodecError('encodeMany() expects objects');
    }
    if (firstExtraKey(value, fieldSet) !== null) {
      throw new BinaryCodecError('Collection contains a field outside the selected layout');
    }
  }
}

function writeCollectionBody(values: readonly object[], writer: Writer, plan: LayoutPlan, mode: CollectionMode): void {
  if (mode === 'tuples') {
    for (const value of values) plan.encodeRow(value as Record<string, unknown>, writer);
    return;
  }
  for (const get of plan.getters) {
    for (const value of values) {
      // The getter is compiled with a literal property name and cached with the layout.
      writeValue(get(value as Record<string, unknown>), writer);
    }
  }
}

function assertSchemaMatches(header: { schemaVersion: number; fields: readonly string[] }, schema: { version: number }, plan: { fields: readonly string[] }): void {
  const matches = header.schemaVersion === schema.version &&
    header.fields.length === plan.fields.length &&
    header.fields.every((field, index) => field === plan.fields[index]);
  if (!matches) throw new BinaryCodecError('Frame schema does not match supplied schema');
}

export function encodeMany<T extends object>(values: readonly T[], options: EncodeManyOptions<T> = {}): ArrayBuffer {
  const mode = options.mode ?? 'tuples';
  if (mode !== 'tuples' && mode !== 'columns') throw new BinaryCodecError(`Unknown collection mode: ${String(mode)}`);

  const first = values[0];
  const inferredFields = first ? inferFields(first) : [];
  const plan = options.schema ? planForSchema(options.schema) : planForFields(inferredFields);
  validateCollectionRows(values, plan.fieldSet);

  const writer = acquireWriter();
  try {
    writeHeader(writer, mode === 'columns' ? BodyMode.Columns : BodyMode.Tuples,
      options.schema?.version ?? options.schemaVersion ?? 1, plan.fields);
    writer.varuint(values.length);
    writeCollectionBody(values, writer, plan, mode);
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

  const count = reader.collectionLength(reader.varuint(), 1);
  const plan = options.schema ? planForSchema(options.schema) : planForFields(header.fields);
  if (options.schema) assertSchemaMatches(header, options.schema, plan);

  const rows: Record<string, unknown>[] = new Array(count);
  for (let i = 0; i < count; i++) rows[i] = {};
  if (header.mode === BodyMode.Tuples) {
    for (const row of rows) plan.decodeRow(reader, row);
  } else {
    for (const set of plan.setters) {
      for (const row of rows) set(row, readValue(reader));
    }
  }
  reader.assertFinished();
  return rows as T[];
}

// Low-level primitives are public for protocol-specific encoders and benchmarks.
export { Writer } from './writer.js';
export { Reader } from './reader.js';
