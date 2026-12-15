import { BinaryCodecError } from './errors.js';
import { schemaFingerprint } from './format.js';
import type { Reader } from './reader.js';
import { readValue, writeValue, writeZigzagInt } from './values.js';
import type { Writer } from './writer.js';

type Row = Record<string, unknown>;
/** Structural view of a schema (ObjectSchema<T> is assignable to this). */
export interface SchemaLike { readonly fields: readonly string[]; readonly version: number; }

const enum ColumnKind {
  Mixed = 0,
  Boolean = 1,
  VarInt = 2,
  Float64 = 3,
  String = 4,
  Date = 5,
}

export function readTypedColumn(reader: Reader, count: number): unknown[] {
  const kind = reader.u8();
  switch (kind) {
    case ColumnKind.Mixed: {
      reader.collectionLength(count, 1);
      const col = new Array<unknown>(count);
      for (let i = 0; i < count; i++) col[i] = readValue(reader);
      return col;
    }
    case ColumnKind.Boolean: {
      const byteCount = (count + 7) >>> 3;
      const bytes = reader.bytes(byteCount);
      const col = new Array<boolean>(count);
      for (let i = 0; i < count; i++) {
        col[i] = ((bytes[i >>> 3]! >>> (i & 7)) & 1) !== 0;
      }
      return col;
    }
    case ColumnKind.VarInt: {
      reader.collectionLength(count, 1);
      const col = new Array<number>(count);
      for (let i = 0; i < count; i++) col[i] = reader.zigzagInt();
      return col;
    }
    case ColumnKind.Float64: {
      reader.collectionLength(count, 8);
      const floats = reader.f64Array(count);
      const col = new Array<number>(count);
      for (let i = 0; i < count; i++) col[i] = floats[i]!;
      return col;
    }
    case ColumnKind.String: {
      reader.collectionLength(count, 1);
      const col = new Array<string>(count);
      for (let i = 0; i < count; i++) {
        col[i] = reader.readUtf8String('String exceeds maxStringBytes', 'Invalid UTF-8 string');
      }
      return col;
    }
    case ColumnKind.Date: {
      reader.collectionLength(count, 8);
      const floats = reader.f64Array(count);
      const col = new Array<Date>(count);
      for (let i = 0; i < count; i++) col[i] = new Date(floats[i]!);
      return col;
    }
    default:
      throw new BinaryCodecError('Unknown column encoding kind');
  }
}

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
  readonly schemaHash: number;
  readonly encodeRow: (row: Row, writer: Writer) => void;
  readonly createRow: (reader: Reader) => Row;
  readonly encodeColumns: (rows: readonly Row[], writer: Writer) => void;
  readonly decodeColumns: (reader: Reader, count: number) => Row[];
  readonly encodeTypedColumns: (rows: readonly Row[], writer: Writer) => void;
  readonly decodeTypedColumns: (reader: Reader, count: number) => Row[];
  readonly firstExtraKey: (row: Row) => string | null;
}

interface PlanTrieNode {
  children: Map<string, PlanTrieNode> | null;
  plan: LayoutPlan | null;
}

let trieRoot: PlanTrieNode = { children: null, plan: null };
let cachedPlanCount = 0;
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

function writeTypedColumnFallback(rows: readonly Row[], field: string, writer: Writer): void {
  const len = rows.length;
  if (len === 0) return;
  const v0 = rows[0]![field];
  let kind = ColumnKind.Mixed;
  if (typeof v0 === 'boolean') {
    kind = ColumnKind.Boolean;
    for (let i = 1; i < len; i++) {
      if (typeof rows[i]![field] !== 'boolean') { kind = ColumnKind.Mixed; break; }
    }
  } else if (typeof v0 === 'number') {
    let allInt = Number.isSafeInteger(v0);
    kind = ColumnKind.VarInt;
    for (let i = 1; i < len; i++) {
      const v = rows[i]![field];
      if (typeof v !== 'number') { kind = ColumnKind.Mixed; break; }
      if (allInt && !Number.isSafeInteger(v)) allInt = false;
    }
    if (kind === ColumnKind.VarInt && !allInt) kind = ColumnKind.Float64;
  } else if (typeof v0 === 'string') {
    kind = ColumnKind.String;
    for (let i = 1; i < len; i++) {
      if (typeof rows[i]![field] !== 'string') { kind = ColumnKind.Mixed; break; }
    }
  } else if (v0 instanceof Date && Number.isFinite(v0.getTime())) {
    kind = ColumnKind.Date;
    for (let i = 1; i < len; i++) {
      const d = rows[i]![field];
      if (!(d instanceof Date) || !Number.isFinite(d.getTime())) { kind = ColumnKind.Mixed; break; }
    }
  }

  writer.u8(kind);
  switch (kind) {
    case ColumnKind.Boolean: {
      for (let i = 0; i < len; i += 8) {
        let byte = 0;
        const end = i + 8 < len ? i + 8 : len;
        for (let b = i; b < end; b++) {
          if (rows[b]![field]) byte |= 1 << (b - i);
        }
        writer.u8(byte);
      }
      break;
    }
    case ColumnKind.VarInt:
      for (let i = 0; i < len; i++) writeZigzagInt(rows[i]![field] as number, writer);
      break;
    case ColumnKind.Float64:
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i]![field] as number);
      break;
    case ColumnKind.String:
      for (let i = 0; i < len; i++) writer.writeUtf8(rows[i]![field] as string);
      break;
    case ColumnKind.Date:
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64((rows[i]![field] as Date).getTime());
      break;
    default:
      for (let i = 0; i < len; i++) writeValue(rows[i]![field], writer);
  }
}

function compile(fields: readonly string[]): LayoutPlan {
  const frozenFields = Object.freeze([...fields]);
  const fieldSet: ReadonlySet<string> = new Set(frozenFields);
  const schemaHash = schemaFingerprint(frozenFields);
  const literal = (field: string): string => JSON.stringify(field);
  const hasProtoField = frozenFields.includes('__proto__');

  let encodeRow: LayoutPlan['encodeRow'];
  let createRow: LayoutPlan['createRow'];
  let encodeColumns: LayoutPlan['encodeColumns'];
  let decodeColumns: LayoutPlan['decodeColumns'];
  let encodeTypedColumns: LayoutPlan['encodeTypedColumns'];
  let decodeTypedColumns: LayoutPlan['decodeTypedColumns'];
  let firstExtraKey: LayoutPlan['firstExtraKey'];

  try {
    const encodeSource = frozenFields.map((field) => `  writeValue(row[${literal(field)}], writer);`).join('\n');
    encodeRow = compileFactory('writeValue', `"use strict"; return function encodeRow(row, writer) {\n${encodeSource}\n};`)(writeValue) as LayoutPlan['encodeRow'];

    if (frozenFields.length === 0) {
      createRow = () => ({});
      encodeColumns = () => {};
      encodeTypedColumns = () => {};
      decodeColumns = (_reader, count) => {
        const rows = new Array<Row>(count);
        for (let i = 0; i < count; i++) rows[i] = {};
        return rows;
      };
      decodeTypedColumns = decodeColumns;
    } else if (!hasProtoField) {
      const literalProps = frozenFields.map((field) => `${literal(field)}: readValue(reader)`).join(', ');
      createRow = compileFactory('readValue', `"use strict"; return function createRow(reader) { return { ${literalProps} }; };`)(readValue) as LayoutPlan['createRow'];

      const encodeColLoops = frozenFields.map((field) =>
        `  for (let i = 0; i < len; i++) writeValue(rows[i][${literal(field)}], writer);`
      ).join('\n');
      encodeColumns = compileFactory('writeValue', `"use strict"; return function encodeColumns(rows, writer) {\n  const len = rows.length;\n${encodeColLoops}\n};`)(writeValue) as LayoutPlan['encodeColumns'];

      const colDecls = frozenFields.map((_, idx) =>
        `  const c${idx} = new Array(count);\n  for (let i = 0; i < count; i++) c${idx}[i] = readValue(reader);`
      ).join('\n');
      const rowProps = frozenFields.map((field, idx) => `${literal(field)}: c${idx}[i]`).join(', ');
      decodeColumns = compileFactory('readValue', `"use strict"; return function decodeColumns(reader, count) {\n  const rows = new Array(count);\n${colDecls}\n  for (let i = 0; i < count; i++) rows[i] = { ${rowProps} };\n  return rows;\n};`)(readValue) as LayoutPlan['decodeColumns'];

      const typedEncodeColBlocks = frozenFields.map((field) => {
        const prop = literal(field);
        return `  {
    const v0 = rows[0][${prop}];
    let k = 0;
    if (typeof v0 === 'boolean') {
      k = 1;
      for (let i = 1; i < len; i++) { if (typeof rows[i][${prop}] !== 'boolean') { k = 0; break; } }
    } else if (typeof v0 === 'number') {
      let allInt = Number.isSafeInteger(v0);
      k = 2;
      for (let i = 1; i < len; i++) {
        const v = rows[i][${prop}];
        if (typeof v !== 'number') { k = 0; break; }
        if (allInt && !Number.isSafeInteger(v)) allInt = false;
      }
      if (k === 2 && !allInt) k = 3;
    } else if (typeof v0 === 'string') {
      k = 4;
      for (let i = 1; i < len; i++) { if (typeof rows[i][${prop}] !== 'string') { k = 0; break; } }
    } else if (v0 instanceof Date && Number.isFinite(v0.getTime())) {
      k = 5;
      for (let i = 1; i < len; i++) {
        const d = rows[i][${prop}];
        if (!(d instanceof Date) || !Number.isFinite(d.getTime())) { k = 0; break; }
      }
    }
    writer.u8(k);
    if (k === 1) {
      for (let i = 0; i < len; i += 8) {
        let byte = 0;
        const end = i + 8 < len ? i + 8 : len;
        for (let b = i; b < end; b++) { if (rows[b][${prop}]) byte |= 1 << (b - i); }
        writer.u8(byte);
      }
    } else if (k === 2) {
      for (let i = 0; i < len; i++) writeZigzagInt(rows[i][${prop}], writer);
    } else if (k === 3) {
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i][${prop}]);
    } else if (k === 4) {
      for (let i = 0; i < len; i++) writer.writeUtf8(rows[i][${prop}]);
    } else if (k === 5) {
      writer.reserve(len * 8);
      for (let i = 0; i < len; i++) writer.f64(rows[i][${prop}].getTime());
    } else {
      for (let i = 0; i < len; i++) writeValue(rows[i][${prop}], writer);
    }
  }`;
      }).join('\n');
      encodeTypedColumns = compileFactory('writeValue, writeZigzagInt', `"use strict"; return function encodeTypedColumns(rows, writer) {\n  const len = rows.length;\n  if (len === 0) return;\n${typedEncodeColBlocks}\n};`)(writeValue, writeZigzagInt) as LayoutPlan['encodeTypedColumns'];

      const typedColDecls = frozenFields.map((_, idx) => `  const c${idx} = readTypedColumn(reader, count);`).join('\n');
      decodeTypedColumns = compileFactory('readTypedColumn', `"use strict"; return function decodeTypedColumns(reader, count) {\n  const rows = new Array(count);\n${typedColDecls}\n  for (let i = 0; i < count; i++) rows[i] = { ${rowProps} };\n  return rows;\n};`)(readTypedColumn) as LayoutPlan['decodeTypedColumns'];
    } else {
      const decodeLines = frozenFields.map((field) => field === '__proto__'
        ? `  Object.defineProperty(row, ${literal(field)}, { value: readValue(reader), enumerable: true, configurable: true, writable: true });`
        : `  row[${literal(field)}] = readValue(reader);`).join('\n');
      createRow = compileFactory('readValue', `"use strict"; return function createRow(reader) {\n  const row = {};\n${decodeLines}\n  return row;\n};`)(readValue) as LayoutPlan['createRow'];

      const encodeColLoops = frozenFields.map((field) =>
        `  for (let i = 0; i < len; i++) writeValue(rows[i][${literal(field)}], writer);`
      ).join('\n');
      encodeColumns = compileFactory('writeValue', `"use strict"; return function encodeColumns(rows, writer) {\n  const len = rows.length;\n${encodeColLoops}\n};`)(writeValue) as LayoutPlan['encodeColumns'];

      const decodeColLoops = frozenFields.map((field) => field === '__proto__'
        ? `  for (let i = 0; i < count; i++) Object.defineProperty(rows[i], ${literal(field)}, { value: readValue(reader), enumerable: true, configurable: true, writable: true });`
        : `  for (let i = 0; i < count; i++) rows[i][${literal(field)}] = readValue(reader);`).join('\n');
      decodeColumns = compileFactory('readValue', `"use strict"; return function decodeColumns(reader, count) {\n  const rows = new Array(count);\n  for (let i = 0; i < count; i++) rows[i] = {};\n${decodeColLoops}\n  return rows;\n};`)(readValue) as LayoutPlan['decodeColumns'];

      encodeTypedColumns = (rows, writer) => {
        for (const field of frozenFields) writeTypedColumnFallback(rows, field, writer);
      };
      decodeTypedColumns = (reader, count) => {
        const rows = new Array<Row>(count);
        for (let i = 0; i < count; i++) rows[i] = {};
        for (const field of frozenFields) {
          const col = readTypedColumn(reader, count);
          if (field === '__proto__') {
            for (let i = 0; i < count; i++) {
              Object.defineProperty(rows[i]!, field, { value: col[i], enumerable: true, configurable: true, writable: true });
            }
          } else {
            for (let i = 0; i < count; i++) rows[i]![field] = col[i];
          }
        }
        return rows;
      };
    }

    if (frozenFields.length === 0) {
      firstExtraKey = (row: Row): string | null => {
        const keys = Object.keys(row);
        return keys.length > 0 ? keys[0]! : null;
      };
    } else if (frozenFields.length <= 16) {
      const checks = frozenFields.map((field) => `k !== ${literal(field)}`).join(' && ');
      firstExtraKey = compileFactory('', `"use strict"; return function firstExtraKey(row) {\n  const keys = Object.keys(row);\n  for (let i = 0; i < keys.length; i++) {\n    const k = keys[i];\n    if (${checks}) return k;\n  }\n  return null;\n};`)() as LayoutPlan['firstExtraKey'];
    } else {
      firstExtraKey = (row: Row): string | null => {
        const keys = Object.keys(row);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]!;
          if (!fieldSet.has(k)) return k;
        }
        return null;
      };
    }
  } catch {
    const assign = (row: Row, field: string, value: unknown): void => {
      if (field === '__proto__') Object.defineProperty(row, field, { value, enumerable: true, configurable: true, writable: true });
      else row[field] = value;
    };
    encodeRow = (row, writer) => { for (const field of frozenFields) writeValue(row[field], writer); };
    createRow = (reader) => {
      const row: Row = {};
      for (const field of frozenFields) assign(row, field, readValue(reader));
      return row;
    };
    encodeColumns = (rows, writer) => {
      for (const field of frozenFields) {
        for (let i = 0; i < rows.length; i++) writeValue(rows[i]![field], writer);
      }
    };
    decodeColumns = (reader, count) => {
      const rows = new Array<Row>(count);
      for (let i = 0; i < count; i++) rows[i] = {};
      for (const field of frozenFields) {
        for (let i = 0; i < count; i++) assign(rows[i]!, field, readValue(reader));
      }
      return rows;
    };
    encodeTypedColumns = (rows, writer) => {
      for (const field of frozenFields) writeTypedColumnFallback(rows, field, writer);
    };
    decodeTypedColumns = (reader, count) => {
      const rows = new Array<Row>(count);
      for (let i = 0; i < count; i++) rows[i] = {};
      for (const field of frozenFields) {
        const col = readTypedColumn(reader, count);
        for (let i = 0; i < count; i++) assign(rows[i]!, field, col[i]);
      }
      return rows;
    };
    firstExtraKey = (row) => {
      const keys = Object.keys(row);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (!fieldSet.has(k)) return k;
      }
      return null;
    };
  }

  return {
    fields: frozenFields,
    fieldSet,
    schemaHash,
    encodeRow,
    createRow,
    encodeColumns,
    decodeColumns,
    encodeTypedColumns,
    decodeTypedColumns,
    firstExtraKey,
  };
}

/** Returns the cached plan for an explicit field list without JSON.stringify allocation. */
export function planForFields(fields: readonly string[]): LayoutPlan {
  const byIdentity = fieldArrayPlans.get(fields);
  if (byIdentity) return byIdentity;

  let node = trieRoot;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    let children = node.children;
    if (!children) {
      children = new Map();
      node.children = children;
    }
    let next = children.get(field);
    if (!next) {
      next = { children: null, plan: null };
      children.set(field, next);
    }
    node = next;
  }

  let plan = node.plan;
  if (!plan) {
    plan = compile(fields);
    if (cachedPlanCount >= MAX_CACHED_PLANS) {
      trieRoot = { children: null, plan: null };
      cachedPlanCount = 0;
      let curr = trieRoot;
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i]!;
        const children = curr.children ?? (curr.children = new Map());
        const next: PlanTrieNode = { children: null, plan: null };
        children.set(field, next);
        curr = next;
      }
      curr.plan = plan;
    } else {
      node.plan = plan;
    }
    cachedPlanCount++;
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
