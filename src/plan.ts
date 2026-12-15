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
const fieldArrayPlans = new WeakMap<readonly string[], LayoutPlan>();
const MAX_CACHED_PLANS = 512;

/**
 * Builds the factory function that returns compiled accessors. Field names are
 * embedded exclusively as JSON.stringify string literals and the parameter list
 * is a constant, so generated source never contains caller-controlled code.
 */
function compileFactory(parameters: string, body: string): (...args: unknown[]) => unknown {
  return new Function(parameters, body) as (...args: unknown[]) => unknown; // NOSONAR
}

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
    encodeRow = compileFactory('writeValue', `"use strict"; return function encodeRow(row, writer) {\n${encodeSource}\n};`)(writeValue) as LayoutPlan['encodeRow'];
    const decodeSource = frozenFields.map((field) => field === '__proto__'
      ? `  Object.defineProperty(row, ${literal(field)}, { value: readValue(reader), enumerable: true, configurable: true, writable: true });`
      : `  row[${literal(field)}] = readValue(reader);`).join('\n');
    decodeRow = compileFactory('readValue', `"use strict"; return function decodeRow(reader, row) {\n${decodeSource}\n};`)(readValue) as LayoutPlan['decodeRow'];
    const getterSource = frozenFields.map((field) => `function (row) { return row[${literal(field)}]; }`).join(', ');
    getters = compileFactory('', `"use strict"; return [${getterSource}];`)() as LayoutPlan['getters'];
    const setterSource = frozenFields.map((field) => field === '__proto__'
      ? `function (row, value) { Object.defineProperty(row, ${literal(field)}, { value, enumerable: true, configurable: true, writable: true }); }`
      : `function (row, value) { row[${literal(field)}] = value; }`).join(', ');
    setters = compileFactory('', `"use strict"; return [${setterSource}];`)() as LayoutPlan['setters'];
  } catch {
    const assign = (row: Row, field: string, value: unknown): void => {
      if (field === '__proto__') Object.defineProperty(row, field, { value, enumerable: true, configurable: true, writable: true });
      else row[field] = value;
    };
    encodeRow = (row, writer) => { for (const field of frozenFields) writeValue(row[field], writer); };
    decodeRow = (reader, row) => { for (const field of frozenFields) assign(row, field, readValue(reader)); };
    getters = frozenFields.map((field) => (row: Row) => row[field]);
    setters = frozenFields.map((field) => (row: Row, value: unknown) => { assign(row, field, value); });
  }
  return { fields: frozenFields, fieldSet, encodeRow, decodeRow, getters, setters };
}

/** Returns the cached plan for an explicit field list. */
export function planForFields(fields: readonly string[]): LayoutPlan {
  const byIdentity = fieldArrayPlans.get(fields);
  if (byIdentity) return byIdentity;
  const key = JSON.stringify(fields);
  let plan = plans.get(key);
  if (!plan) {
    plan = compile(fields);
    if (plans.size >= MAX_CACHED_PLANS) plans.clear();
    plans.set(key, plan);
  }
  fieldArrayPlans.set(fields, plan);
  return plan;
}

/** Returns the cached plan for a schema, keyed by object identity. */
export function planForSchema(schema: SchemaLike): LayoutPlan {
  let plan = schemaPlans.get(schema);
  if (!plan) {
    plan = fieldArrayPlans.get(schema.fields) ?? planForFields(schema.fields);
    schemaPlans.set(schema, plan);
  }
  return plan;
}
