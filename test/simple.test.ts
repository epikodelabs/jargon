/// <reference types="jasmine" />
jasmine.DEFAULT_TIMEOUT_INTERVAL = 60_000;

// Simple schema-per-message format:
//   header:  [type][utf8 name][0] ... [0]
//   payload: values in header order
// Type 0 terminates the field list, so every field type is non-zero.
const enum T {
  BOOL = 1,
  I32 = 2,
  F64 = 3,
  STR = 4,
  OBJECT = 5,
  ARRAY = 6,
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ASCII_CHARS = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));

function readStr(u8: Uint8Array, start: number, length: number, td: TextDecoder): string {
  if (length === 0) return '';
  if (length <= 64) {
    let out = '';
    let p = start;
    const end = start + length;
    let valid = true;
    while (p < end) {
      const b0 = u8[p++]!;
      if (b0 < 0x80) {
        out += ASCII_CHARS[b0]!;
      } else if (b0 >= 0xc2 && b0 <= 0xdf) {
        if (p >= end) { valid = false; break; }
        const b1 = u8[p++]!;
        if ((b1 & 0xc0) !== 0x80) { valid = false; break; }
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      } else if (b0 >= 0xe0 && b0 <= 0xef) {
        if (p + 1 >= end) { valid = false; break; }
        const b1 = u8[p++]!;
        const b2 = u8[p++]!;
        if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) { valid = false; break; }
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) { valid = false; break; }
        out += String.fromCharCode(cp);
      } else if (b0 >= 0xf0 && b0 <= 0xf4) {
        if (p + 2 >= end) { valid = false; break; }
        const b1 = u8[p++]!;
        const b2 = u8[p++]!;
        const b3 = u8[p++]!;
        if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
          valid = false; break;
        }
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        if (cp < 0x10000 || cp > 0x10ffff) { valid = false; break; }
        const offset = cp - 0x10000;
        out += String.fromCharCode(0xd800 | (offset >> 10), 0xdc00 | (offset & 0x3ff));
      } else {
        valid = false;
        break;
      }
    }
    if (valid) return out;
  }
  return td.decode(u8.subarray(start, start + length));
}

const MAX_STRING_BYTES = 0xffff;
const MAX_CACHED_SHAPES = 256;
const MAX_CACHED_DECODERS = 256;
const MAX_FIELDS = 4096;
const MAX_COLLECTION_LENGTH = 1_000_000;

interface EncodeState {
  buf: Uint8Array;
  dv: DataView;
  pos: number;
}

const initialBuffer = new Uint8Array(1024);
const state: EncodeState = {
  buf: initialBuffer,
  dv: new DataView(initialBuffer.buffer),
  pos: 0,
};

type GeneratedEncoder = (value: Record<string, unknown>) => boolean;
type GeneratedManyEncoder = (rows: readonly Record<string, unknown>[]) => boolean;

interface Shape {
  readonly keys: readonly string[];
  readonly types: readonly number[];
  readonly header: Uint8Array;
  readonly composite: boolean;
  readonly bodyMinBytes: number;
  encode: GeneratedEncoder | null;
  encodeMany: GeneratedManyEncoder | null;
  uses: number;
}

const shapeSlots = new Array<Shape | null>(MAX_CACHED_SHAPES).fill(null);
let lastShape: Shape | null = null;

function valueType(value: unknown): number {
  const type = typeof value;
  if (type === 'boolean') return T.BOOL;
  if (type === 'string') return T.STR;
  if (type === 'number') {
    return ((value as number) | 0) === value && !Object.is(value, -0) ? T.I32 : T.F64;
  }
  if (value !== null && type === 'object') return Array.isArray(value) ? T.ARRAY : T.OBJECT;
  throw new TypeError(`Unsupported value type: ${type}`);
}

function grow(written: number, required: number): void {
  let capacity = state.buf.byteLength * 2;
  while (capacity < required) capacity *= 2;
  const next = new Uint8Array(capacity);
  next.set(state.buf.subarray(0, written));
  state.buf = next;
  state.dv = new DataView(next.buffer);
}

function writeUtf8(text: string, out: Uint8Array, offset: number): number {
  let p = offset;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) throw new TypeError('Field names must not contain NUL');
    if (code < 0x80) {
      out[p++] = code;
    } else if (code < 0x800) {
      out[p++] = 0xc0 | (code >> 6);
      out[p++] = 0x80 | (code & 0x3f);
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length &&
               text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      const point = 0x10000 + ((code - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
      out[p++] = 0xf0 | (point >> 18);
      out[p++] = 0x80 | ((point >> 12) & 0x3f);
      out[p++] = 0x80 | ((point >> 6) & 0x3f);
      out[p++] = 0x80 | (point & 0x3f);
    } else {
      const point = code >= 0xd800 && code <= 0xdfff ? 0xfffd : code;
      out[p++] = 0xe0 | (point >> 12);
      out[p++] = 0x80 | ((point >> 6) & 0x3f);
      out[p++] = 0x80 | (point & 0x3f);
    }
  }
  return p;
}

function writeUtf8Text(text: string, start: number, out: Uint8Array, offset: number): number {
  let p = offset;
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      out[p++] = code;
    } else if (code < 0x800) {
      out[p++] = 0xc0 | (code >> 6);
      out[p++] = 0x80 | (code & 0x3f);
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        const point = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        out[p++] = 0xf0 | (point >> 18);
        out[p++] = 0x80 | ((point >> 12) & 0x3f);
        out[p++] = 0x80 | ((point >> 6) & 0x3f);
        out[p++] = 0x80 | (point & 0x3f);
        continue;
      }
      const replacement = 0xfffd;
      out[p++] = 0xe0 | (replacement >> 12);
      out[p++] = 0x80 | ((replacement >> 6) & 0x3f);
      out[p++] = 0x80 | (replacement & 0x3f);
    } else {
      const point = code >= 0xd800 && code <= 0xdfff ? 0xfffd : code;
      out[p++] = 0xe0 | (point >> 12);
      out[p++] = 0x80 | ((point >> 6) & 0x3f);
      out[p++] = 0x80 | (point & 0x3f);
    }
  }
  return p;
}

function buildShape(keys: readonly string[], types: readonly number[]): Shape {
  let asciiLength = 1;
  let allAscii = true;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    asciiLength += 2 + key.length;
    if (allAscii) {
      for (let j = 0; j < key.length; j++) {
        const code = key.charCodeAt(j);
        if (code === 0) throw new TypeError('Field names must not contain NUL');
        if (code > 0x7f) { allAscii = false; break; }
      }
    }
  }
  let bodyMinBytes = 0;
  for (const type of types) {
    if (type === T.BOOL) bodyMinBytes += 1;
    else if (type === T.I32) bodyMinBytes += 4;
    else if (type === T.F64) bodyMinBytes += 8;
    else if (type === T.STR) bodyMinBytes += 2;
  }
  let composite = false;
  for (const type of types) if (type === T.OBJECT || type === T.ARRAY) composite = true;
  if (allAscii) {
    const header = new Uint8Array(asciiLength);
    let p = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      header[p++] = types[i]!;
      for (let j = 0; j < key.length; j++) header[p++] = key.charCodeAt(j);
      header[p++] = 0;
    }
    header[p] = 0;
    return { keys, types, header, composite, bodyMinBytes, encode: null, encodeMany: null, uses: 0 };
  }
  let maxLength = 1;
  for (const key of keys) maxLength += 2 + key.length * 3;
  const buffer = new Uint8Array(maxLength);
  let p = 0;
  for (let i = 0; i < keys.length; i++) {
    buffer[p++] = types[i]!;
    p = writeUtf8(keys[i]!, buffer, p);
    buffer[p++] = 0;
  }
  buffer[p] = 0;
  return {
    keys, types, header: buffer.subarray(0, p + 1), composite, bodyMinBytes,
    encode: null, encodeMany: null, uses: 0,
  };
}

function shapeHash(keys: readonly string[], types: readonly number[]): number {
  let hash = keys.length * 33 + 1;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    hash = (hash * 33 + types[i]!) | 0;
    hash = (hash * 33 + key.length) | 0;
    if (key.length > 0) {
      hash = (hash * 33 + key.charCodeAt(0)) | 0;
      hash = (hash * 33 + key.charCodeAt(key.length - 1)) | 0;
      hash = (hash * 33 + key.charCodeAt(key.length >> 1)) | 0;
    }
  }
  return hash;
}

function sameShape(shape: Shape, keys: readonly string[], types: readonly number[]): boolean {
  if (shape.keys.length !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (shape.keys[i] !== keys[i] || shape.types[i] !== types[i]) return false;
  }
  return true;
}

function getShapeWithTypes(keys: readonly string[], types: readonly number[]): Shape {
  const slot = shapeHash(keys, types) & (MAX_CACHED_SHAPES - 1);
  let shape = shapeSlots[slot];
  if (shape === null || !sameShape(shape, keys, types)) {
    shape = buildShape(keys, types);
    shapeSlots[slot] = shape;
  }
  // Avoid compiling a specialized function for one-off layouts. The generic
  // writer is cheaper for cold schemas; specialize only after reuse.
  shape.uses++;
  if (shape.uses === 2 && shape.encode === null && !shape.composite) {
    shape.encode = compileEncoder(shape);
  }
  lastShape = shape;
  return shape;
}

function getShape(value: Record<string, unknown>, keys: string[]): Shape {
  const types = new Array<number>(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    types[i] = valueType(value[key]);
  }
  return getShapeWithTypes(keys, types);
}

interface FieldCode {
  readonly code: string;
  readonly fixedBytes: number;
  readonly stringCount: number;
}

function buildFieldCode(keys: readonly string[], types: readonly number[], validate: boolean): FieldCode {
  let fixedBytes = 0;
  let stringCount = 0;
  const minBytes = types.map((type) => (type === T.BOOL ? 1 : type === T.I32 ? 4 : type === T.F64 ? 8 : 2));
  const tailMinBytes = new Array<number>(types.length);
  let runningMin = 0;
  for (let i = types.length - 1; i >= 0; i--) {
    tailMinBytes[i] = runningMin;
    runningMin += minBytes[i]!;
  }
  const fields = types.map((type, i) => {
    const prop = `o[${JSON.stringify(keys[i]!)}]`;
    if (type === T.BOOL) {
      fixedBytes += 1;
      if (!validate) return `  v = ${prop};\n  buf[p++] = v ? 1 : 0;`;
      return `  v = ${prop};
  if (typeof v !== "boolean") return false;
  buf[p++] = v ? 1 : 0;`;
    }
    if (type === T.I32) {
      fixedBytes += 4;
      if (!validate) return `  v = ${prop};\n  dv.setInt32(p, v, true); p += 4;`;
      return `  v = ${prop};
  if (typeof v !== "number" || (v | 0) !== v || Object.is(v, -0)) return false;
  dv.setInt32(p, v, true); p += 4;`;
    }
    if (type === T.F64) {
      fixedBytes += 8;
      if (!validate) return `  v = ${prop};\n  dv.setFloat64(p, v, true); p += 8;`;
      return `  v = ${prop};
  if (typeof v !== "number") return false;
  dv.setFloat64(p, v, true); p += 8;`;
    }
    stringCount++;
    const tail = tailMinBytes[i]!;
    const body = `  {
    const s = v;
    const len = s.length;
    if (len > 65535) throw new RangeError('String exceeds uint16 byte length');
    const start = p;
    let q = start + 2;
    if (q + len + ${tail} > buf.byteLength) { grow(start, q + len + ${tail}); buf = state.buf; dv = state.dv; }
    let i = 0;
    for (; i < len; i++) {
      const c = s.charCodeAt(i);
      if (c > 0x7f) break;
      buf[q++] = c;
    }
    if (i === len) {
      buf[start] = len & 0xff;
      buf[start + 1] = len >>> 8;
      p = q;
    } else {
      const maxB = len * 3;
      if (start + 2 + maxB + ${tail} > buf.byteLength) { grow(q, start + 2 + maxB + ${tail}); buf = state.buf; dv = state.dv; }
      const written = writeUtf8Text(s, i, buf, q) - q + i;
      if (written > 65535) throw new RangeError('String exceeds uint16 byte length');
      buf[start] = written & 0xff;
      buf[start + 1] = written >>> 8;
      p = start + 2 + written;
    }
  }`;
    if (!validate) return `  v = ${prop};\n${body}`;
    return `  v = ${prop};
  if (typeof v !== "string") return false;
${body}`;
  }).join('\n');
  return { code: fields, fixedBytes, stringCount };
}

function compileEncoder(shape: Shape): GeneratedEncoder | null {
  const { keys, types, header } = shape;
  if (shape.composite) return null;
  const { code: fields, fixedBytes, stringCount } = buildFieldCode(keys, types, true);
  const minTotal = header.byteLength + fixedBytes + stringCount * 2;
  const source = `"use strict"; return function encode(o) {
  const actual = Object.keys(o);
  if (actual.length !== keys.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (actual[i] !== keys[i]) return false;
  }
  let buf = state.buf;
  let dv = state.dv;
  if (${minTotal} > buf.byteLength) { grow(0, ${minTotal}); buf = state.buf; dv = state.dv; }
  buf.set(header, 0);
  let p = ${header.byteLength};
  let v;
${fields}
  state.pos = p;
  return true;
};`;
  try {
    return new Function('state', 'grow', 'writeUtf8Text', 'header', 'keys', source)( // NOSONAR: field names are escaped
      state, grow, writeUtf8Text, header, shape.keys,
    ) as GeneratedEncoder;
  } catch {
    // Runtime forbids new Function: fall back to the generic encoder path.
    return null;
  }
}

function compileManyEncoder(shape: Shape): GeneratedManyEncoder | null {
  const { header } = shape;
  if (shape.composite) return null;
  const { code: fields, fixedBytes, stringCount } = buildFieldCode(shape.keys, shape.types, false);
  const base = header.byteLength + 4;
  const minRow = fixedBytes + stringCount * 2;
  const source = `"use strict"; return function encodeMany(rows) {
  const count = rows.length;
  let buf = state.buf;
  let dv = state.dv;
  if (${base} > buf.byteLength) { grow(0, ${base}); buf = state.buf; dv = state.dv; }
  buf.set(header, 0);
  dv.setUint32(${header.byteLength}, count, true);
  let p = ${base};
  let v;
  for (let r = 0; r < count; r++) {
    const o = rows[r];
    if (${minRow} > 0 && p + ${minRow} > buf.byteLength) { grow(p, p + ${minRow}); buf = state.buf; dv = state.dv; }
${fields}
  }
  state.pos = p;
  return true;
};`;
  try {
    return new Function('state', 'grow', 'writeUtf8Text', 'header', source)( // NOSONAR: field names are escaped
      state, grow, writeUtf8Text, header,
    ) as GeneratedManyEncoder;
  } catch {
    // Runtime forbids new Function: fall back to the generic collection encoder.
    return null;
  }
}

function ensure(extra: number): void {
  const needed = state.pos + extra;
  if (needed <= state.buf.byteLength) return;
  grow(state.pos, needed);
}

function writeRaw(bytes: Uint8Array): void {
  ensure(bytes.byteLength);
  state.buf.set(bytes, state.pos);
  state.pos += bytes.byteLength;
}

function writeHeader(keys: readonly string[], types: readonly number[]): Uint8Array {
  return getShapeWithTypes(keys, types).header;
}

function inferObjectSchema(value: Record<string, unknown>): { keys: string[]; types: number[] } {
  const keys = Object.keys(value);
  return { keys, types: keys.map((key) => valueType(value[key])) };
}

function compatibleObjectSchema(
  a: { keys: string[]; types: number[] }, b: { keys: string[]; types: number[] },
): boolean {
  if (a.keys.length !== b.keys.length || a.keys.some((key, i) => key !== b.keys[i])) return false;
  return a.types.every((type, i) => type === b.types[i] ||
    ((type === T.I32 || type === T.F64) && (b.types[i] === T.I32 || b.types[i] === T.F64)));
}

function writeObjectPayload(value: Record<string, unknown>, keys: readonly string[], types: readonly number[]): void {
  for (let i = 0; i < keys.length; i++) writeValue(value[keys[i]!], types[i]!);
}

function writeObject(value: Record<string, unknown>): void {
  const schema = inferObjectSchema(value);
  writeRaw(writeHeader(schema.keys, schema.types));
  writeObjectPayload(value, schema.keys, schema.types);
}

function writeArray(value: readonly unknown[]): void {
  if (value.length > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  if (value.length > 0 && value.every((item) =>
    item === null || (typeof item !== 'object'))) {
    const types = value.map(valueType);
    let type = types[0]!;
    const compatible = types.every((itemType) => {
      if (itemType === type) return true;
      if ((itemType === T.I32 || itemType === T.F64) && (type === T.I32 || type === T.F64)) {
        type = T.F64; return true;
      }
      return false;
    });
    if (compatible) {
      writeRaw(Uint8Array.of(3, type));
      ensure(4); state.dv.setUint32(state.pos, value.length, true); state.pos += 4;
      for (const item of value) writeValue(item, type);
      return;
    }
  }
  const allObjects = value.length > 0 && value.every((item) =>
    item !== null && typeof item === 'object' && !Array.isArray(item));
  if (allObjects) {
    const schemas = value.map((item) => inferObjectSchema(item as Record<string, unknown>));
    const first = schemas[0]!;
    const homogeneous = schemas.every((schema) => compatibleObjectSchema(first, schema));
    if (homogeneous) {
      const types = [...first.types];
      for (const schema of schemas) {
        for (let i = 0; i < types.length; i++) {
          if (schema.types[i] === T.F64) types[i] = T.F64;
        }
      }
      writeRaw(Uint8Array.of(1));
      writeRaw(writeHeader(first.keys, types));
      ensure(4); state.dv.setUint32(state.pos, value.length, true); state.pos += 4;
      for (const item of value) writeObjectPayload(item as Record<string, unknown>, first.keys, types);
      return;
    }
    writeRaw(Uint8Array.of(2));
    ensure(4); state.dv.setUint32(state.pos, value.length, true); state.pos += 4;
    for (const item of value) writeObject(item as Record<string, unknown>);
    return;
  }
  writeRaw(Uint8Array.of(0));
  ensure(4); state.dv.setUint32(state.pos, value.length, true); state.pos += 4;
  for (const item of value) {
    const type = valueType(item);
    writeRaw(Uint8Array.of(type));
    writeValue(item, type);
  }
}

function writeValue(value: unknown, type: number): void {
  if (type === T.OBJECT) { writeObject(value as Record<string, unknown>); return; }
  if (type === T.ARRAY) { writeArray(value as unknown[]); return; }
  if (type === T.BOOL) {
    ensure(1); state.buf[state.pos++] = (value as boolean) ? 1 : 0; return;
  }
  if (type === T.I32) {
    ensure(4); state.dv.setInt32(state.pos, value as number, true); state.pos += 4; return;
  }
  if (type === T.F64) {
    ensure(8); state.dv.setFloat64(state.pos, value as number, true); state.pos += 8; return;
  }
  const string = value as string;
  const len = string.length;
  if (len > MAX_STRING_BYTES) throw new RangeError('String exceeds uint16 byte length');
  let ascii = true;
  for (let i = 0; i < len; i++) {
    if (string.charCodeAt(i) > 0x7f) { ascii = false; break; }
  }
  if (ascii) {
    ensure(2 + len);
    const start = state.pos;
    state.buf[start] = len & 0xff;
    state.buf[start + 1] = len >>> 8;
    let q = start + 2;
    for (let i = 0; i < len; i++) state.buf[q++] = string.charCodeAt(i);
    state.pos = q;
    return;
  }
  const maxBytes = len * 3;
  ensure(2 + maxBytes);
  const start = state.pos;
  const end = writeUtf8Text(string, 0, state.buf, start + 2);
  const written = end - start - 2;
  if (written > MAX_STRING_BYTES) throw new RangeError('String exceeds uint16 byte length');
  state.buf[start] = written & 0xff;
  state.buf[start + 1] = written >>> 8;
  state.pos = end;
}
function writeFlatPayload(values: readonly unknown[], types: readonly number[], headerLength: number, bodyMinBytes: number): void {
  let buf = state.buf;
  let dv = state.dv;
  let p = headerLength;
  let remainingMin = bodyMinBytes;
  for (let i = 0; i < types.length; i++) {
    const type = types[i]!;
    if (type === T.BOOL) {
      buf[p++] = values[i] ? 1 : 0;
      remainingMin -= 1;
    } else if (type === T.I32) {
      dv.setInt32(p, values[i] as number, true);
      p += 4;
      remainingMin -= 4;
    } else if (type === T.F64) {
      dv.setFloat64(p, values[i] as number, true);
      p += 8;
      remainingMin -= 8;
    } else {
      const string = values[i] as string;
      const len = string.length;
      if (len > MAX_STRING_BYTES) throw new RangeError('String exceeds uint16 byte length');
      const tail = remainingMin - 2;
      const required = p + 2 + len * 3 + tail;
      if (required > buf.byteLength) {
        grow(p, required);
        buf = state.buf;
        dv = state.dv;
      }
      let q = p + 2;
      let j = 0;
      for (; j < len; j++) {
        const code = string.charCodeAt(j);
        if (code > 0x7f) break;
        buf[q++] = code;
      }
      if (j === len) {
        buf[p] = len & 0xff;
        buf[p + 1] = len >>> 8;
        p = q;
      } else {
        const total = writeUtf8Text(string, j, buf, q) - q + j;
        if (total > MAX_STRING_BYTES) throw new RangeError('String exceeds uint16 byte length');
        buf[p] = total & 0xff;
        buf[p + 1] = total >>> 8;
        p = p + 2 + total;
      }
      remainingMin -= 2;
    }
  }
  state.pos = p;
}

/**
 * Encodes an object, recursively supporting nested objects and arrays. The returned view aliases an internal reusable buffer
 * and is valid until the next encodeSimple() call; copy it to retain it.
 */
export function encodeSimple(value: Record<string, unknown>): Uint8Array {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a plain object');
  }
  const cached = lastShape;
  if (cached !== null && cached.encode !== null && cached.encode(value)) {
    return state.buf.subarray(0, state.pos);
  }
  const keys = Object.keys(value);
  const values = new Array<unknown>(keys.length);
  const types = new Array<number>(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const fieldValue = value[keys[i]!];
    values[i] = fieldValue;
    types[i] = valueType(fieldValue);
  }
  const shape = getShapeWithTypes(keys, types);
  if (shape.encode !== null && shape.encode(value)) {
    return state.buf.subarray(0, state.pos);
  }
  if (shape.composite) {
    state.pos = 0; writeRaw(shape.header); writeObjectPayload(value, shape.keys, shape.types);
    return state.buf.subarray(0, state.pos);
  }
  state.pos = 0;
  ensure(shape.header.byteLength + shape.bodyMinBytes);
  state.buf.set(shape.header, 0);
  writeFlatPayload(values, shape.types, shape.header.byteLength, shape.bodyMinBytes);
  return state.buf.subarray(0, state.pos);
}

function inferManyShape(rows: readonly Record<string, unknown>[]): { keys: string[]; types: number[] } {
  const first = rows[0]!;
  const keys = Object.keys(first);
  const types = new Array<number>(keys.length).fill(0);
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('encodeSimpleMany() expects plain objects');
    const actual = Object.keys(row);
    if (actual.length !== keys.length || actual.some((key, i) => key !== keys[i])) {
      throw new TypeError('heterogeneous');
    }
    for (let i = 0; i < keys.length; i++) {
      const type = valueType(row[keys[i]!]), current = types[i]!;
      if (!current) types[i] = type;
      else if (current !== type) {
        if ((current === T.I32 || current === T.F64) && (type === T.I32 || type === T.F64)) types[i] = T.F64;
        else throw new TypeError('heterogeneous');
      }
    }
  }
  return { keys, types };
}

export function encodeSimpleMany(values: readonly Record<string, unknown>[]): Uint8Array {
  if (!Array.isArray(values)) throw new TypeError('encodeSimpleMany() expects an array');
  if (values.length > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  state.pos = 0;
  if (values.length === 0) {
    ensure(5); state.buf[0] = 0; state.dv.setUint32(1, 0, true); state.pos = 5;
    return state.buf.subarray(0, state.pos);
  }
  let schema: { keys: string[]; types: number[] } | null = null;
  try { schema = inferManyShape(values); } catch (error) {
    if (!(error instanceof TypeError) || error.message !== 'heterogeneous') throw error;
  }
  const shape = schema !== null ? getShapeWithTypes(schema.keys, schema.types) : null;
  if (shape !== null && !shape.composite) {
    if (shape.encodeMany === null) shape.encodeMany = compileManyEncoder(shape);
    if (shape.encodeMany !== null) shape.encodeMany(values);
    else {
      writeRaw(shape.header); ensure(4); state.dv.setUint32(state.pos, values.length, true); state.pos += 4;
      for (const row of values) writeObjectPayload(row, schema!.keys, schema!.types);
    }
  } else {
    // Keep the many-frame API distinct from an empty-schema primitive frame,
    // then reuse the recursive object-array format (shared or per-row header).
    writeRaw(Uint8Array.of(0, 0xfe));
    writeArray(values);
  }
  return state.buf.subarray(0, state.pos);
}

interface CompiledDecoder {
  readonly header: Uint8Array;
  readonly headerLength: number;
  readonly decode: (dv: DataView, u8: Uint8Array, td: TextDecoder) => Record<string, unknown>;
}

interface HeaderField {
  readonly type: number;
  readonly name: string;
}

function headerEnd(u8: Uint8Array): number {
  let p = 0;
  const length = u8.byteLength;
  for (;;) {
    if (p >= length) throw new Error('Unterminated header');
    const type = u8[p]!;
    if (type === 0) return p + 1;
    if (type > T.ARRAY) throw new Error(`Unknown field type: ${type}`);
    p++;
    while (p < length && u8[p] !== 0) p++;
    if (p >= length) throw new Error('Unterminated field name');
    p++;
  }
}

function headerHasComposite(u8: Uint8Array, end: number): boolean {
  let p = 0;
  while (p < end - 1) {
    const type = u8[p++]!;
    if (type === T.OBJECT || type === T.ARRAY) return true;
    while (p < end && u8[p] !== 0) p++;
    p++;
  }
  return false;
}

function parseHeader(u8: Uint8Array, end: number): HeaderField[] {
  const fields: HeaderField[] = [];
  const seen = new Set<string>();
  let p = 0;
  while (p < end - 1) {
    const type = u8[p++]!;
    const start = p;
    while (u8[p] !== 0) p++;
    let name: string;
    try {
      name = utf8Decoder.decode(u8.subarray(start, p));
    } catch {
      throw new Error('Invalid UTF-8 field name');
    }
    p++;
    if (seen.has(name)) throw new Error(`Duplicate field name: ${name}`);
    seen.add(name);
    if (fields.length >= MAX_FIELDS) throw new Error('Too many fields');
    fields.push({ type, name });
  }
  return fields;
}

function readU32(dv: DataView, p: number): number {
  if (p + 4 > dv.byteLength) throw new Error('Truncated uint32');
  return dv.getUint32(p, true);
}

function readPrimitive(dv: DataView, u8: Uint8Array, type: number, cursor: { p: number }): unknown {
  const p = cursor.p;
  if (type === T.BOOL) { if (p + 1 > dv.byteLength) throw new Error('Truncated boolean'); cursor.p++; return dv.getUint8(p) === 1; }
  if (type === T.I32) { if (p + 4 > dv.byteLength) throw new Error('Truncated int32'); cursor.p += 4; return dv.getInt32(p, true); }
  if (type === T.F64) { if (p + 8 > dv.byteLength) throw new Error('Truncated float64'); cursor.p += 8; return dv.getFloat64(p, true); }
  if (type === T.STR) {
    if (p + 2 > dv.byteLength) throw new Error('Truncated string length');
    const n = dv.getUint16(p, true); cursor.p += 2;
    if (n > dv.byteLength - cursor.p) throw new Error('Truncated string');
    const value = readStr(u8, cursor.p, n, utf8Decoder); cursor.p += n; return value;
  }
  throw new Error(`Unknown value type: ${type}`);
}

function defineDecoded(out: Record<string, unknown>, name: string, value: unknown): void {
  if (name === '__proto__') Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true });
  else out[name] = value;
}

function readObjectAt(dv: DataView, u8: Uint8Array, cursor: { p: number }): Record<string, unknown> {
  const end = cursor.p + headerEnd(u8.subarray(cursor.p));
  const fields = parseHeader(u8.subarray(cursor.p, end), end - cursor.p);
  cursor.p = end;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    let value: unknown;
    if (field.type === T.OBJECT) value = readObjectAt(dv, u8, cursor);
    else if (field.type === T.ARRAY) value = readArrayAt(dv, u8, cursor);
    else value = readPrimitive(dv, u8, field.type, cursor);
    defineDecoded(out, field.name, value);
  }
  return out;
}

function readArrayAt(dv: DataView, u8: Uint8Array, cursor: { p: number }): unknown[] {
  if (cursor.p >= dv.byteLength) throw new Error('Truncated array kind');
  const kind = u8[cursor.p++]!;
  if (kind === 3) {
    if (cursor.p >= dv.byteLength) throw new Error('Truncated primitive array type');
    const type = u8[cursor.p++]!;
    if (type < T.BOOL || type > T.STR) throw new Error(`Unknown primitive array type: ${type}`);
    const count = readU32(dv, cursor.p); cursor.p += 4;
    if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
    const out: unknown[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = readPrimitive(dv, u8, type, cursor);
    return out;
  }
  if (kind === 1) {
    const end = cursor.p + headerEnd(u8.subarray(cursor.p));
    const fields = parseHeader(u8.subarray(cursor.p, end), end - cursor.p); cursor.p = end;
    const count = readU32(dv, cursor.p); cursor.p += 4;
    if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
    const out: unknown[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const row: Record<string, unknown> = {};
      for (const field of fields) {
        const value = field.type === T.OBJECT ? readObjectAt(dv, u8, cursor) :
          field.type === T.ARRAY ? readArrayAt(dv, u8, cursor) : readPrimitive(dv, u8, field.type, cursor);
        defineDecoded(row, field.name, value);
      }
      out[i] = row;
    }
    return out;
  }
  const count = readU32(dv, cursor.p); cursor.p += 4;
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  const out: unknown[] = new Array(count);
  if (kind === 2) {
    for (let i = 0; i < count; i++) out[i] = readObjectAt(dv, u8, cursor);
  } else if (kind === 0) {
    for (let i = 0; i < count; i++) {
      if (cursor.p >= dv.byteLength) throw new Error('Truncated array element type');
      const type = u8[cursor.p++]!;
      out[i] = type === T.OBJECT ? readObjectAt(dv, u8, cursor) :
        type === T.ARRAY ? readArrayAt(dv, u8, cursor) : readPrimitive(dv, u8, type, cursor);
    }
  } else throw new Error(`Unknown array kind: ${kind}`);
  return out;
}

function decodeRecursive(u8: Uint8Array): Record<string, unknown> {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const cursor = { p: 0 };
  const value = readObjectAt(dv, u8, cursor);
  if (cursor.p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
  return value;
}

function fieldKey(name: string): string {
  const backslash = String.fromCharCode(92);
  return JSON.stringify(name)
    .split(String.fromCharCode(0x2028)).join(backslash + 'u2028')
    .split(String.fromCharCode(0x2029)).join(backslash + 'u2029');
}

function compileClosureDecoder(fields: readonly HeaderField[], start: number): CompiledDecoder['decode'] {
  return (dv, u8, td) => {
    const out: Record<string, unknown> = {};
    let p = start;
    for (const { type, name } of fields) {
      let value: unknown;
      switch (type) {
        case T.BOOL:
          value = dv.getUint8(p++) === 1;
          break;
        case T.I32:
          value = dv.getInt32(p, true);
          p += 4;
          break;
        case T.F64:
          value = dv.getFloat64(p, true);
          p += 8;
          break;
        case T.STR: {
          const length = dv.getUint16(p, true);
          p += 2;
          if (length > dv.byteLength - p) throw new Error('Truncated string');
          value = readStr(u8, p, length, td);
          p += length;
          break;
        }
        default:
          throw new Error(`Unknown field type: ${type}`);
      }
      if (name === '__proto__') {
        Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true });
      } else {
        out[name] = value;
      }
    }
    if (p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
    return out;
  };
}

function decoderProperties(fields: readonly HeaderField[]): string {
  return fields.map(({ type, name }) => {
    const key = name === '__proto__' ? `[${fieldKey(name)}]` : fieldKey(name);
    switch (type) {
      case T.BOOL:
        return `${key}: (dv.getUint8(p++) === 1)`;
      case T.I32:
        return `${key}: (p += 4, dv.getInt32(p - 4, true))`;
      case T.F64:
        return `${key}: (p += 8, dv.getFloat64(p - 8, true))`;
      case T.STR:
        return `${key}: (n = dv.getUint16(p, true), p += 2, n > dv.byteLength - p ? (() => { throw new Error('Truncated string'); })() : (q = p, p += n, readStr(u8, q, n, td)))`;
      default:
        throw new Error(`Unknown field type: ${type}`);
    }
  }).join(',\n');
}

function compileDecoder(fields: readonly HeaderField[], start: number): CompiledDecoder['decode'] {
  const properties = decoderProperties(fields);

  const source = `"use strict"; return function decode(dv, u8, td) {
  let p = ${start};
  let n = 0;
  let q = 0;
  const out = {
${properties}
  };
  if (p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
  return out;
};`;
  try {
    return new Function('readStr', source)(readStr) as CompiledDecoder['decode']; // NOSONAR: field names are escaped
  } catch {
    // Runtime forbids new Function (for example under strict CSP): use closure decoder.
    return compileClosureDecoder(fields, start);
  }
}

interface CompiledManyDecoder {
  readonly header: Uint8Array;
  readonly headerLength: number;
  readonly decodeMany: (dv: DataView, u8: Uint8Array, td: TextDecoder) => Record<string, unknown>[];
}

function minRowBytes(fields: readonly HeaderField[]): number {
  let total = 0;
  for (const { type } of fields) {
    if (type === T.BOOL) total += 1;
    else if (type === T.I32) total += 4;
    else if (type === T.F64) total += 8;
    else if (type === T.STR) total += 2;
    else throw new Error(`Unknown field type: ${type}`);
  }
  return total;
}

function compileClosureManyDecoder(
  fields: readonly HeaderField[], start: number, minRow: number,
): CompiledManyDecoder['decodeMany'] {
  return (dv, u8, td) => {
    let p = start;
    if (p + 4 > dv.byteLength) throw new Error('Truncated collection count');
    const count = dv.getUint32(p, true);
    p += 4;
    if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
    if (minRow > 0 && count > Math.floor((dv.byteLength - p) / minRow)) {
      throw new Error('Collection length exceeds remaining input');
    }
    const out = new Array<Record<string, unknown>>(count);
    for (let r = 0; r < count; r++) {
      const row: Record<string, unknown> = {};
      for (const { type, name } of fields) {
        let value: unknown;
        switch (type) {
          case T.BOOL:
            value = dv.getUint8(p++) === 1;
            break;
          case T.I32:
            value = dv.getInt32(p, true);
            p += 4;
            break;
          case T.F64:
            value = dv.getFloat64(p, true);
            p += 8;
            break;
          case T.STR: {
            const length = dv.getUint16(p, true);
            p += 2;
            if (length > dv.byteLength - p) throw new Error('Truncated string');
            value = readStr(u8, p, length, td);
            p += length;
            break;
          }
          default:
            throw new Error(`Unknown field type: ${type}`);
        }
        if (name === '__proto__') {
          Object.defineProperty(row, name, { value, enumerable: true, configurable: true, writable: true });
        } else {
          row[name] = value;
        }
      }
      out[r] = row;
    }
    if (p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
    return out;
  };
}

function compileManyDecoder(
  fields: readonly HeaderField[], start: number, minRow: number,
): CompiledManyDecoder['decodeMany'] {
  const properties = decoderProperties(fields);
  const source = `"use strict"; return function decodeMany(dv, u8, td) {
  let p = ${start};
  let n = 0;
  let q = 0;
  if (p + 4 > dv.byteLength) throw new Error('Truncated collection count');
  const count = dv.getUint32(p, true);
  p += 4;
  if (count > ${MAX_COLLECTION_LENGTH}) throw new Error('Collection length exceeds limit');
  if (${minRow} > 0 && count > Math.floor((dv.byteLength - p) / ${minRow})) throw new Error('Collection length exceeds remaining input');
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = {
${properties}
    };
  }
  if (p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
  return out;
};`;
  try {
    return new Function('readStr', source)(readStr) as CompiledManyDecoder['decodeMany']; // NOSONAR: field names are escaped
  } catch {
    return compileClosureManyDecoder(fields, start, minRow);
  }
}

const decoderCache = new Map<string, CompiledDecoder>();
let lastDecoder: CompiledDecoder | null = null;

function headerKey(u8: Uint8Array, length: number): string {
  let key = '';
  for (let i = 0; i < length; i++) key += String.fromCharCode(u8[i]!);
  return key;
}

function matchesLastHeader(u8: Uint8Array, decoder: { readonly header: Uint8Array; readonly headerLength: number }): boolean {
  if (u8.byteLength < decoder.headerLength) return false;
  const header = decoder.header;
  for (let i = 0; i < header.byteLength; i++) {
    if (u8[i] !== header[i]) return false;
  }
  return true;
}

function resolveDecoder(u8: Uint8Array): CompiledDecoder {
  const end = headerEnd(u8);
  const key = headerKey(u8, end);
  let decoder = decoderCache.get(key);
  if (decoder === undefined) {
    const fields = parseHeader(u8, end);
    const decode = compileDecoder(fields, end);
    decoder = { header: u8.slice(0, end), headerLength: end, decode };
    if (decoderCache.size >= MAX_CACHED_DECODERS) {
      const oldest = decoderCache.keys().next().value;
      if (oldest !== undefined) decoderCache.delete(oldest);
    }
    decoderCache.set(key, decoder);
  }
  lastDecoder = decoder;
  return decoder;
}

export function decodeSimple(input: Uint8Array | ArrayBuffer): Record<string, unknown> {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const cached = lastDecoder;
  if (cached !== null && matchesLastHeader(u8, cached)) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    return cached.decode(dv, u8, utf8Decoder);
  }
  const end = headerEnd(u8);
  if (headerHasComposite(u8, end)) return decodeRecursive(u8);
  const decoder = resolveDecoder(u8);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return decoder.decode(dv, u8, utf8Decoder);
}

const manyDecoderCache = new Map<string, CompiledManyDecoder>();
let lastManyDecoder: CompiledManyDecoder | null = null;

function resolveManyDecoder(u8: Uint8Array): CompiledManyDecoder {
  const end = headerEnd(u8);
  const key = headerKey(u8, end);
  let decoder = manyDecoderCache.get(key);
  if (decoder === undefined) {
    const fields = parseHeader(u8, end);
    const rowBytes = fields.some((field) => field.type === T.OBJECT || field.type === T.ARRAY) ? 0 : minRowBytes(fields);
    const decodeMany = compileManyDecoder(fields, end, rowBytes);
    decoder = { header: u8.slice(0, end), headerLength: end, decodeMany };
    if (manyDecoderCache.size >= MAX_CACHED_DECODERS) {
      const oldest = manyDecoderCache.keys().next().value;
      if (oldest !== undefined) manyDecoderCache.delete(oldest);
    }
    manyDecoderCache.set(key, decoder);
  }
  lastManyDecoder = decoder;
  return decoder;
}

export function decodeSimpleMany(input: Uint8Array | ArrayBuffer): Record<string, unknown>[] {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const cached = lastManyDecoder;
  const decoder = cached !== null && matchesLastHeader(u8, cached) ? cached : resolveManyDecoder(u8);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (decoder.headerLength === 1 && u8.byteLength > 1 && u8[1] === 0xfe) {
    const cursor = { p: 2 };
    const out = readArrayAt(dv, u8, cursor);
    if (cursor.p !== dv.byteLength) throw new Error('Unexpected trailing bytes');
    if (!out.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))) {
      throw new Error('Collection frame does not contain objects');
    }
    return out as Record<string, unknown>[];
  }
  return decoder.decodeMany(dv, u8, utf8Decoder);
}

describe('simple schema-header encoder', () => {
  it('round-trips supported types and shapes', () => {
    const samples: Record<string, unknown>[] = [
      {},
      { active: true, count: -42, score: 98.75, name: 'Ada Lovelace' },
      { min: -0x80000000, max: 0x7fffffff, big: 2 ** 40, neg: -0, nan: Number.NaN, inf: Infinity },
      { empty: '', unicode: 'héllo — 世界 🚀', emoji: '👩‍👩‍👧‍👦' },
    ];
    for (const sample of samples) {
      const decoded = decodeSimple(encodeSimple(sample));
      expect(Object.keys(decoded)).toEqual(Object.keys(sample));
      for (const key of Object.keys(sample)) {
        const expected = sample[key];
        if (typeof expected === 'number' && Number.isNaN(expected)) {
          expect(Number.isNaN(decoded[key])).toBe(true);
        } else {
          expect(Object.is(decoded[key], expected)).toBe(true);
        }
      }
    }
  });

  it('reuses cached shapes and handles value-dependent type changes', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: i,
      name: `user-${i}`,
      active: i % 2 === 0,
      score: i === 4 ? 1.5 : i,
    }));
    for (const row of rows) {
      expect(decodeSimple(encodeSimple(row))).toEqual(row);
    }
    const alternating = [{ id: 1 }, { id: 1.5 }, { id: 2 }, { id: 2.25 }, { id: 1 }];
    for (const row of alternating) {
      expect(decodeSimple(encodeSimple(row))).toEqual(row);
    }
  });

  it('round-trips nested objects with an independent header per object', () => {
    const payload = {
      id: 7,
      profile: {
        name: 'Ada',
        active: true,
        address: {
          city: 'London',
          coordinates: { latitude: 51.5072, longitude: -0.1276 },
        },
      },
      metadata: { created: '2026-12-15', revision: 3 },
    };

    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);
  });

  it('encodes arrays sequentially and gives objects inside arrays their own headers', () => {
    const payload = {
      tags: ['typescript', 'binary', 'codec'],
      scores: [1, 2.5, -3],
      users: [
        { id: 1, name: 'Ada', preferences: { theme: 'dark' } },
        { id: 2, name: 'Grace', preferences: { theme: 'light' } },
      ],
      groups: [
        [{ value: 1 }, { value: 2 }],
        [{ value: 3 }],
      ],
    };

    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);

    const heterogeneous = [
      { id: 1, name: 'Ada' },
      { name: 'Grace', active: true },
      { id: 3, name: 'Linus', score: 9.5 },
    ];
    expect(decodeSimple(encodeSimple({ heterogeneous }))).toEqual({ heterogeneous });
    expect(decodeSimple(encodeSimple({ mixed: [{ value: 1 }, { value: 'two' }] }))).toEqual({
      mixed: [{ value: 1 }, { value: 'two' }],
    });
  });

  it('keeps rejecting unsupported scalar values and NUL field names on encode', () => {
    expect(() => encodeSimple({ nil: null })).toThrowError(/Unsupported value type/);
    expect(() => encodeSimple({ missing: undefined })).toThrowError(/Unsupported value type/);
    expect(() => encodeSimple({ big: 1n })).toThrowError(/Unsupported value type/);
    expect(() => encodeSimple({ 'bad\0name': 1 })).toThrowError(/NUL/);
    expect(() => encodeSimple({ long: 'x'.repeat(65536) })).toThrowError(/uint16/);
    expect(() => encodeSimple({ long: 'é'.repeat(40000) })).toThrowError(/uint16/);
  });

  it('handles awkward and dangerous field names safely', () => {
    const payload: Record<string, unknown> = {
      'a"b': 1,
      'back\\slash': 'x',
      'line\nbreak': true,
      'ключ': 2.5,
      'constructor': 'ok',
    };
    Object.defineProperty(payload, '__proto__', {
      value: 'proto-data', enumerable: true, configurable: true, writable: true,
    });
    const encoded = encodeSimple(payload);
    const decoded = decodeSimple(encoded);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(Object.hasOwn(decoded, '__proto__')).toBe(true);
    expect(decoded['__proto__']).toBe('proto-data');
    expect(decoded['a"b']).toBe(1);
    expect(decoded['line\nbreak']).toBe(true);

    // Hand-crafted header with code-injection-looking field name must stay data.
    const injection = 'x"] = (globalThis.__simplePwned = true); //';
    const header = new Uint8Array([T.I32, ...utf8Encoder.encode(injection), 0, 0]);
    const frame = new Uint8Array(header.byteLength + 4);
    frame.set(header);
    new DataView(frame.buffer).setInt32(header.byteLength, 123, true);
    const result = decodeSimple(frame);
    expect((globalThis as Record<string, unknown>).__simplePwned).toBeUndefined();
    expect(result[injection]).toBe(123);
  });

  it('rejects malformed headers and truncated or trailing payloads', () => {
    expect(() => decodeSimple(new Uint8Array([]))).toThrowError(/Unterminated/);
    expect(() => decodeSimple(new Uint8Array([T.I32, 0x61]))).toThrowError(/Unterminated/);
    expect(() => decodeSimple(new Uint8Array([9, 0x61, 0, 0]))).toThrowError(/Unknown field type/);
    expect(() => decodeSimple(new Uint8Array([T.I32, 0x61, 0, 0]))).toThrowError();
    const valid = encodeSimple({ a: 1, s: 'ok' }).slice();
    expect(() => decodeSimple(valid.subarray(0, valid.byteLength - 1))).toThrowError();
    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid);
    expect(() => decodeSimple(trailing)).toThrowError(/trailing/);
    const duplicate = new Uint8Array([T.I32, 0x61, 0, T.I32, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(() => decodeSimple(duplicate)).toThrowError(/Duplicate/);
    // Invalid UTF-8 in a field name.
    expect(() => decodeSimple(new Uint8Array([T.I32, 0xff, 0, 0]))).toThrowError();
    // String length larger than remaining bytes.
    const badString = new Uint8Array([T.STR, 0x73, 0, 0, 0xff, 0xff, 0x61]);
    expect(() => decodeSimple(badString)).toThrowError();
  });

  it('grows buffers safely when a string is followed by fixed-size fields', () => {
    const payload = { text: 'x'.repeat(2000), count: 7, score: 2.5, flag: true };
    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);

    const rows = Array.from({ length: 20 }, (_, i) => ({
      text: `${i}-${'x'.repeat(150)}`,
      count: i,
      score: i + 0.5,
      flag: i % 2 === 0,
    }));
    expect(decodeSimpleMany(encodeSimpleMany(rows))).toEqual(rows);
  });

  it('preserves own enumerable property semantics when checking cached shapes', () => {
    const inherited = Object.create({ inherited: true }) as Record<string, unknown>;
    inherited.id = 1;
    const encoded = encodeSimple(inherited);
    const decoded = decodeSimple(encoded);
    expect(Object.keys(decoded)).toEqual(['id']);
    expect(decoded.id).toBe(1);
    expect(Object.hasOwn(decoded, 'inherited')).toBe(false);

    const sameKeysDifferentOrder = { name: 'Ada', id: 1 };
    const first = { id: 1, name: 'Ada' };
    encodeSimple(first);
    expect(decodeSimple(encodeSimple(sameKeysDifferentOrder))).toEqual(sameKeysDifferentOrder);
  });

  it('round-trips homogeneous collections in one frame', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      score: i % 5 === 0 ? i : i * 1.5,
      active: i % 2 === 0,
      label: i % 3 === 0 ? `значение-${i}` : `row-${i}`,
    }));
    const frame = encodeSimpleMany(rows).slice();
    expect(decodeSimpleMany(frame)).toEqual(rows);
    expect(Object.keys(decodeSimpleMany(frame)[0]!)).toEqual(['id', 'score', 'active', 'label']);

    expect(decodeSimpleMany(encodeSimpleMany([]))).toEqual([]);
    expect(decodeSimpleMany(encodeSimpleMany([{}, {}]))).toEqual([{}, {}]);

    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { a: 'x' }]))).toEqual([{ a: 1 }, { a: 'x' }]);
    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { b: 1 }]))).toEqual([{ a: 1 }, { b: 1 }]);
    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { a: 1, b: 2 }]))).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });

  it('rejects malformed collection frames', () => {
    const rows = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
    const frame = encodeSimpleMany(rows).slice();
    expect(() => decodeSimpleMany(frame.subarray(0, frame.byteLength - 1))).toThrowError();
    const trailing = new Uint8Array(frame.byteLength + 1);
    trailing.set(frame);
    expect(() => decodeSimpleMany(trailing)).toThrowError(/trailing/);
    // Count claims more rows than the payload can hold.
    const inflated = new Uint8Array(frame);
    // Header: [I32,'id',0] + [STR,'name',0] + final 0 = 11 bytes, then uint32 count.
    new DataView(inflated.buffer).setUint32(11, 1_000_000, true);
    expect(() => decodeSimpleMany(inflated)).toThrowError(/remaining input/);
  });

  it('benchmarks binary codec against JSON by workload category (informational)', () => {
    // This matrix intentionally measures the primitive fast paths.
    type FieldKind = 'ascii' | 'unicode' | 'numeric' | 'mixed';
    interface BenchRow {
      category: string;
      workload: string;
      items: number;
      'bin batch/s': number | string;
      'JSON batch/s': number | string;
      'bin obj/s': number | string;
      'JSON obj/s': number | string;
      speedup: string;
      'bin B/obj': number | string;
      'JSON B/obj': number | string;
    }
    const results: BenchRow[] = [];
    const ROUNDS = 5;

    const makeObject = (kind: FieldKind, fieldCount: number, index: number): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      for (let i = 0; i < fieldCount; i++) {
        const key = `f${i}`;
        if (kind === 'ascii') value[key] = `text-${index}-${i}`;
        else if (kind === 'unicode') value[key] = `значение-${index}-${i}-世界`;
        else if (kind === 'numeric') value[key] = i % 2 === 0 ? index * 31 + i : (index + i) * 1.25;
        else if (i % 4 === 0) value[key] = index % 2 === 0;
        else if (i % 4 === 1) value[key] = index * 13 + i;
        else if (i % 4 === 2) value[key] = (index + i) * 0.5;
        else value[key] = `row-${index}-${i}`;
      }
      return value;
    };

    const makeRows = (kind: FieldKind, fieldCount: number, rowCount: number): Record<string, unknown>[] =>
      Array.from({ length: rowCount }, (_, i) => makeObject(kind, fieldCount, i));

    let sink: unknown;
    const time = (fn: () => unknown, iterations: number): number => {
      const start = performance.now();
      let result: unknown;
      for (let i = 0; i < iterations; i++) result = fn();
      sink = result;
      return performance.now() - start;
    };

    const median = (values: number[]): number => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[sorted.length >> 1]!;
    };

    // Warm both callbacks, then alternate execution order across rounds.
    const measurePair = (binary: () => unknown, json: () => unknown, iterations: number): [number, number] => {
      const warmup = Math.min(500, Math.max(10, iterations));
      for (let i = 0; i < warmup; i++) {
        sink = binary();
        sink = json();
      }
      const binaryTimes: number[] = [];
      const jsonTimes: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        if (round % 2 === 0) {
          binaryTimes.push(time(binary, iterations));
          jsonTimes.push(time(json, iterations));
        } else {
          jsonTimes.push(time(json, iterations));
          binaryTimes.push(time(binary, iterations));
        }
      }
      return [median(binaryTimes), median(jsonTimes)];
    };

    const utf8Bytes = (text: string): number => utf8Encoder.encode(text).byteLength;

    const speedupText = (binaryOps: number, jsonOps: number): string => {
      const ratio = binaryOps / jsonOps;
      return ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
    };

    const report = (
      category: string, workload: string, items: number, iterations: number,
      binary: () => unknown, json: () => unknown, binaryBytes: number | null, jsonBytes: number | null,
    ): void => {
      const [binaryMs, jsonMs] = measurePair(binary, json, iterations);
      const binaryBatches = iterations * 1000 / binaryMs;
      const jsonBatches = iterations * 1000 / jsonMs;
      results.push({
        category,
        workload,
        items,
        'bin batch/s': Math.round(binaryBatches),
        'JSON batch/s': Math.round(jsonBatches),
        'bin obj/s': Math.round(binaryBatches * items),
        'JSON obj/s': Math.round(jsonBatches * items),
        speedup: speedupText(binaryBatches, jsonBatches),
        'bin B/obj': binaryBytes === null ? '-' : Number((binaryBytes / items).toFixed(2)),
        'JSON B/obj': jsonBytes === null ? '-' : Number((jsonBytes / items).toFixed(2)),
      });
    };

    const sizes = [3, 6, 12, 30];
    const singleCases: { label: string; kind: FieldKind; fields: number }[] = [
      ...sizes.map((fields) => ({ label: `${fields} mixed fields`, kind: 'mixed' as const, fields })),
      { label: '6 ascii fields', kind: 'ascii', fields: 6 },
      { label: '6 unicode fields', kind: 'unicode', fields: 6 },
      { label: '6 numeric fields', kind: 'numeric', fields: 6 },
    ];

    // 1. Single object: warm layout for each supported value category/size.
    for (const { label, kind, fields } of singleCases) {
      const sample = makeObject(kind, fields, 1);
      const encoded = encodeSimple(sample).slice();
      const json = JSON.stringify(sample);
      const binaryBytes = encoded.byteLength;
      const jsonBytes = utf8Bytes(json);
      expect(decodeSimple(encoded)).toEqual(sample);
      report('single object', `${label} encode`, 1, 2000,
        () => encodeSimple(sample), () => JSON.stringify(sample), binaryBytes, jsonBytes);
      report('single object', `${label} decode`, 1, 2000,
        () => decodeSimple(encoded), () => JSON.parse(json), binaryBytes, jsonBytes);
      report('single object', `${label} round trip`, 1, 2000,
        () => decodeSimple(encodeSimple(sample)), () => JSON.parse(JSON.stringify(sample)), binaryBytes, jsonBytes);
    }

    // 2. Repeated objects: independent frames with reusable layouts compared
    // against per-row JSON operations rather than one JSON array parse/stringify.
    const repeatedRows = makeRows('mixed', 6, 1000);
    const repeatedEncoded = repeatedRows.map((row) => encodeSimple(row).slice());
    const repeatedJsonStrings = repeatedRows.map((row) => JSON.stringify(row));
    const repeatedBinaryBytes = repeatedEncoded.reduce((sum, bytes) => sum + bytes.byteLength, 0);
    const repeatedJsonBytes = repeatedJsonStrings.reduce((sum, text) => sum + utf8Bytes(text), 0);
    report('repeated objects', '1000 rows encode (per-row frames)', 1000, 10,
      () => { for (const row of repeatedRows) encodeSimple(row); },
      () => { for (const row of repeatedRows) JSON.stringify(row); },
      repeatedBinaryBytes, repeatedJsonBytes);
    report('repeated objects', '1000 rows decode (per-row frames)', 1000, 10,
      () => repeatedEncoded.map((bytes) => decodeSimple(bytes)),
      () => repeatedJsonStrings.map((text) => JSON.parse(text)),
      repeatedBinaryBytes, repeatedJsonBytes);
    report('repeated objects', '1000 rows round trip (per-row)', 1000, 10,
      () => { for (const row of repeatedRows) decodeSimple(encodeSimple(row)); },
      () => { for (const row of repeatedRows) JSON.parse(JSON.stringify(row)); },
      repeatedBinaryBytes, repeatedJsonBytes);

    // 3. Collection: one binary collection frame vs one JSON array string.
    for (const fields of sizes) {
      const rows = makeRows('mixed', fields, 1000);
      const frame = encodeSimpleMany(rows).slice();
      const json = JSON.stringify(rows);
      const binaryBytes = frame.byteLength;
      const jsonBytes = utf8Bytes(json);
      expect(decodeSimpleMany(frame)).toEqual(rows);
      report('collection frame', `${fields} fields encode`, 1000, 10,
        () => encodeSimpleMany(rows), () => JSON.stringify(rows), binaryBytes, jsonBytes);
      report('collection frame', `${fields} fields decode`, 1000, 10,
        () => decodeSimpleMany(frame), () => JSON.parse(json), binaryBytes, jsonBytes);
      report('collection frame', `${fields} fields round trip`, 1000, 10,
        () => decodeSimpleMany(encodeSimpleMany(rows)), () => JSON.parse(JSON.stringify(rows)), binaryBytes, jsonBytes);
    }

    // 4. Retained output: copying the borrowed view into independent bytes.
    {
      const sample = makeObject('mixed', 6, 1);
      const retained = encodeSimple(sample).slice();
      const json = JSON.stringify(sample);
      report('retained output', 'single object encode + copy', 1, 2000,
        () => encodeSimple(sample).slice(), () => JSON.stringify(sample), retained.byteLength, utf8Bytes(json));
      report('retained output', 'single object retained round trip', 1, 2000,
        () => decodeSimple(encodeSimple(sample).slice()), () => JSON.parse(JSON.stringify(sample)), retained.byteLength, utf8Bytes(json));

      const rows = makeRows('mixed', 6, 1000);
      const frame = encodeSimpleMany(rows).slice();
      const jsonRows = JSON.stringify(rows);
      report('retained output', 'collection encode + copy', 1000, 10,
        () => encodeSimpleMany(rows).slice(), () => JSON.stringify(rows), frame.byteLength, utf8Bytes(jsonRows));
    }

    // 5. Cold encoding: a fresh layout each operation forces shape discovery
    // and generated-code compilation. No warmup is performed for this category.
    {
      const COLD_LAYOUTS = 2000;
      const coldSets = Array.from({ length: ROUNDS }, (_, round) =>
        Array.from({ length: COLD_LAYOUTS }, (_, i) => {
          const value: Record<string, unknown> = {};
          const seed = round * COLD_LAYOUTS + i;
          for (let f = 0; f < 6; f++) {
            const key = `c${seed}_f${f}`;
            if (f % 4 === 0) value[key] = seed % 2 === 0;
            else if (f % 4 === 1) value[key] = seed * 13 + f;
            else if (f % 4 === 2) value[key] = (seed + f) * 0.5;
            else value[key] = `row-${seed}-${f}`;
          }
          return value;
        }));
      const binaryTimes: number[] = [];
      const jsonTimes: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const set = coldSets[round]!;
        const orders = round % 2 === 0 ? ['binary', 'json'] : ['json', 'binary'];
        for (const order of orders) {
          const start = performance.now();
          if (order === 'binary') {
            for (let i = 0; i < set.length; i++) encodeSimple(set[i]!);
          } else {
            for (let i = 0; i < set.length; i++) JSON.stringify(set[i]);
          }
          const elapsed = performance.now() - start;
          (order === 'binary' ? binaryTimes : jsonTimes).push(elapsed);
        }
      }
      const binaryOps = COLD_LAYOUTS * 1000 / median(binaryTimes);
      const jsonOps = COLD_LAYOUTS * 1000 / median(jsonTimes);
      results.push({
        category: 'cold encode',
        workload: '6 mixed fields, fresh layout each op',
        items: 1,
        'bin batch/s': Math.round(binaryOps),
        'JSON batch/s': Math.round(jsonOps),
        'bin obj/s': Math.round(binaryOps),
        'JSON obj/s': Math.round(jsonOps),
        speedup: speedupText(binaryOps, jsonOps),
        'bin B/obj': '-',
        'JSON B/obj': '-',
      });
    }

    expect(sink).toBeDefined();
    console.table(results);
    console.log('Notes: batches/s count whole operations; obj/s = batches/s * items.');
    console.log('Warm caches unless marked cold. Row encode paths use zero-copy views except retained output.');
    console.log('Recursive values use the generic path; allocation/GC counts are not measured.');
  });
});
