import { BinaryCodecError } from './errors.js';
import { BodyMode, readHeader, writeHeader } from './format.js';
import { planForFields, planForSchema, type LayoutPlan, type SchemaLike } from './plan.js';
import { defaultDecodeLimits, Reader, type DecodeLimits } from './reader.js';
import { defineSchema, type ObjectSchema } from './schema.js';
import { readValue, writeValue } from './values.js';
import { acquireWriter, releaseWriter } from './writer.js';

export { BinaryCodecError, defineSchema, type ObjectSchema, type DecodeLimits, defaultDecodeLimits };
export type CollectionMode = 'tuples' | 'columns';
export interface EncodeOptions<T extends object> {
  schema?: ObjectSchema<T>;
  schemaVersion?: number;
  /**
   * Omit field names from the frame (sets header flag bit 0). The decoder must
   * be given the same schema. Requires `schema`; defaults to false.
   */
  omitFieldNames?: boolean;
}
export interface EncodeManyOptions<T extends object> extends EncodeOptions<T> { mode?: CollectionMode; }

type Row = Record<string, unknown>;

function createReader(input: ArrayBuffer | Uint8Array, limits?: Partial<DecodeLimits>): Reader {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return new Reader(bytes, limits ? { ...defaultDecodeLimits, ...limits } : defaultDecodeLimits);
}
function sameFields(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function planForDecode(schema: SchemaLike | undefined, fields: readonly string[]): { plan: LayoutPlan; schemaFieldsMatch: boolean } {
  if (schema) {
    const schemaPlan = planForSchema(schema);
    if (sameFields(schemaPlan.fields, fields)) return { plan: schemaPlan, schemaFieldsMatch: true };
  }
  return { plan: planForFields(fields), schemaFieldsMatch: false };
}

export function encode<T extends object>(value: T, options: EncodeOptions<T> = {}): ArrayBuffer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BinaryCodecError('encode() expects a non-null object');
  const schema = options.schema;
  const omitFieldNames = options.omitFieldNames === true;
  if (omitFieldNames && !schema) throw new BinaryCodecError('omitFieldNames requires a schema');
  const record = value as unknown as Row;
  let plan: LayoutPlan;
  if (schema) {
    plan = planForSchema(schema);
    for (const key of Object.keys(record)) {
      if (!plan.fieldSet.has(key)) throw new BinaryCodecError(`Object has field not present in schema: ${key}`);
    }
  } else {
    plan = planForFields(Object.keys(record));
  }
  const writer = acquireWriter();
  try {
    writeHeader(writer, BodyMode.Object, schema?.version ?? options.schemaVersion ?? 1, plan.fields, omitFieldNames);
    plan.encodeRow(record, writer);
    return writer.finish();
  } finally {
    releaseWriter(writer);
  }
}

export function decode<T extends object = Record<string, unknown>>(input: ArrayBuffer | Uint8Array, options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {}): T {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader, options.schema);
  if (header.mode !== BodyMode.Object) throw new BinaryCodecError('Frame does not contain a single object');
  const { plan, schemaFieldsMatch } = planForDecode(options.schema, header.fields);
  const result: Row = Object.create(null);
  plan.decodeRow(reader, result);
  reader.assertFinished();
  if (options.schema && !schemaFieldsMatch) {
    for (const field of options.schema.fields) if (!Object.hasOwn(result, field)) result[field] = undefined;
  }
  return result as T;
}

export function encodeMany<T extends object>(values: readonly T[], options: EncodeManyOptions<T> = {}): ArrayBuffer {
  const mode = options.mode ?? 'tuples';
  const schema = options.schema;
  const omitFieldNames = options.omitFieldNames === true;
  if (omitFieldNames && !schema) throw new BinaryCodecError('omitFieldNames requires a schema');
  const first = values[0];
  const plan = schema ? planForSchema(schema) : planForFields(first ? Object.keys(first) : []);
  const fieldSet = plan.fieldSet;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new BinaryCodecError('encodeMany() expects objects');
    for (const key of Object.keys(value as Row)) {
      if (!fieldSet.has(key)) throw new BinaryCodecError('Collection contains a field outside the selected layout');
    }
  }
  const writer = acquireWriter();
  try {
    writeHeader(writer, mode === 'columns' ? BodyMode.Columns : BodyMode.Tuples, schema?.version ?? options.schemaVersion ?? 1, plan.fields, omitFieldNames);
    writer.varuint(values.length);
    if (mode === 'tuples') {
      const encodeRow = plan.encodeRow;
      for (let i = 0; i < values.length; i++) encodeRow(values[i] as unknown as Row, writer);
    } else {
      const getters = plan.getters;
      for (let f = 0; f < getters.length; f++) {
        const get = getters[f]!;
        for (let i = 0; i < values.length; i++) writeValue(get(values[i] as unknown as Row), writer);
      }
    }
    return writer.finish();
  } finally {
    releaseWriter(writer);
  }
}

export function decodeMany<T extends object = Record<string, unknown>>(input: ArrayBuffer | Uint8Array, options: { limits?: Partial<DecodeLimits>; schema?: ObjectSchema<T> } = {}): T[] {
  const reader = createReader(input, options.limits);
  const header = readHeader(reader, options.schema);
  if (header.mode === BodyMode.Object) throw new BinaryCodecError('Frame contains a single object, not a collection');
  const count = reader.varuint();
  if (count > reader.limits.maxCollectionLength) throw new BinaryCodecError('Object count exceeds maxCollectionLength');
  const rows: Row[] = new Array(count);
  for (let i = 0; i < count; i++) rows[i] = Object.create(null) as Row;
  const { plan, schemaFieldsMatch } = planForDecode(options.schema, header.fields);
  if (header.mode === BodyMode.Tuples) {
    const decodeRow = plan.decodeRow;
    for (let i = 0; i < count; i++) decodeRow(reader, rows[i]!);
  } else {
    const setters = plan.setters;
    for (let f = 0; f < setters.length; f++) {
      const set = setters[f]!;
      for (let i = 0; i < count; i++) set(rows[i]!, readValue(reader));
    }
  }
  reader.assertFinished();
  if (options.schema && !schemaFieldsMatch) {
    for (const row of rows) for (const field of options.schema.fields) if (!Object.hasOwn(row, field)) row[field] = undefined;
  }
  return rows as T[];
}
