import type { Reader } from './reader.js';
import { readValue, writeValue } from './values.js';
import type { Writer } from './writer.js';

type Row = Record<string, unknown>;
/** Structural view of a schema (ObjectSchema<T> is assignable to this). */
export interface SchemaLike { readonly fields: readonly string[]; readonly version: number; }

/**
 * Precompiled field access for a fixed field layout.
 *
 * When dynamic code generation is available (the normal case), row reads and
 * writes use functions with literal property names so the engine sees a stable
 * hidden class and inline caches instead of dynamic `row[field]` lookups.
 * Environments that forbid `new Function` (e.g. strict CSP) fall back to
 * generic closures with identical behavior.
 */
export interface LayoutPlan {
  readonly fields: readonly string[];
  readonly fieldSet: ReadonlySet<string>;
  readonly encodeRow: (row: Row, writer: Writer) => void;
  readonly decodeRow: (reader: Reader, row: Row) => void;
  readonly getters: readonly ((row: Row) => unknown)[];
  readonly setters: readonly ((row: Row, value: unknown) => void)[];
}

const plans = new Map<string, LayoutPlan>();
const schemaPlans = new WeakMap<SchemaLike, LayoutPlan>();
const MAX_CACHED_PLANS = 512;

function compile(fields: readonly string[]): LayoutPlan {
  const frozenFields = Object.freeze([...fields]);
  const fieldSet: ReadonlySet<string> = new Set(frozenFields);
  const literal = (field: string): string => JSON.stringify(field);
  let encodeRow: LayoutPlan['encodeRow'];
  let decodeRow: LayoutPlan['decodeRow'];
  let getters: LayoutPlan['getters'];
  let setters: LayoutPlan['setters'];
  try {
    const encodeSource = frozenFields.map((field) => `  writeValue(row[${literal(field)}], writer);`).join('\n');
    encodeRow = new Function('writeValue', `"use strict"; return function encodeRow(row, writer) {\n${encodeSource}\n};`)(writeValue) as LayoutPlan['encodeRow'];
    const decodeSource = frozenFields.map((field) => `  row[${literal(field)}] = readValue(reader);`).join('\n');
    decodeRow = new Function('readValue', `"use strict"; return function decodeRow(reader, row) {\n${decodeSource}\n};`)(readValue) as LayoutPlan['decodeRow'];
    const getterSource = frozenFields.map((field) => `function (row) { return row[${literal(field)}]; }`).join(', ');
    getters = new Function(`"use strict"; return [${getterSource}];`)() as LayoutPlan['getters'];
    const setterSource = frozenFields.map((field) => `function (row, value) { row[${literal(field)}] = value; }`).join(', ');
    setters = new Function(`"use strict"; return [${setterSource}];`)() as LayoutPlan['setters'];
  } catch {
    encodeRow = (row, writer) => { for (const field of frozenFields) writeValue(row[field], writer); };
    decodeRow = (reader, row) => { for (const field of frozenFields) row[field] = readValue(reader); };
    getters = frozenFields.map((field) => (row: Row) => row[field]);
    setters = frozenFields.map((field) => (row: Row, value: unknown) => { row[field] = value; });
  }
  return { fields: frozenFields, fieldSet, encodeRow, decodeRow, getters, setters };
}

/** Returns the cached plan for an explicit field list. */
export function planForFields(fields: readonly string[]): LayoutPlan {
  const key = JSON.stringify(fields);
  let plan = plans.get(key);
  if (!plan) {
    plan = compile(fields);
    if (plans.size >= MAX_CACHED_PLANS) plans.clear();
    plans.set(key, plan);
  }
  return plan;
}

/** Returns the cached plan for a schema, keyed by object identity. */
export function planForSchema(schema: SchemaLike): LayoutPlan {
  let plan = schemaPlans.get(schema);
  if (!plan) {
    plan = planForFields(schema.fields);
    schemaPlans.set(schema, plan);
  }
  return plan;
}
