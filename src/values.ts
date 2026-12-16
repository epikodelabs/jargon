import { BinaryCodecError } from './errors.js';
import { planForFields, readStructHeader, type FastObjectEncoder } from './plan.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';

const enum Tag {
  Undefined = 0, Null = 1, False = 2, True = 3, Integer = 4, Float = 5,
  String = 6, Array = 7, Object = 8, Bytes = 9, Date = 10, BigInt = 11,
  Float64Array = 12, IntArray = 13, StringArray = 14, BoolArray = 15,
  StructArray = 16,
}

const ZIGZAG_MIN = -(2 ** 52);
const ZIGZAG_MAX = 2 ** 52 - 1;
let bigintScratch = new Uint8Array(64);

/** Encodes a safe integer as zig-zag varuint without a value tag. */
export function writeZigzagInt(n: number, writer: Writer): void {
  if ((n | 0) === n) {
    writer.varuint(((n << 1) ^ (n >> 31)) >>> 0);
    return;
  }
  if (n >= ZIGZAG_MIN && n <= ZIGZAG_MAX) {
    writer.varuint(n >= 0 ? n * 2 : -n * 2 - 1);
    return;
  }
  const integer = BigInt(n);
  const zigzag = integer >= 0n ? integer * 2n : (-integer * 2n) - 1n;
  writer.varuintBigInt(zigzag);
}

function keysMatchOrder(row: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(row);
  if (keys.length !== fields.length) return false;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i] !== fields[i]) return false;
  }
  return true;
}

function writeBigIntValue(big: bigint, writer: Writer): void {
  const negative = big < 0n;
  let n = negative ? -big : big;
  let count = 0;
  while (n > 0n) {
    if (count >= bigintScratch.byteLength) {
      const next = new Uint8Array(bigintScratch.byteLength * 2);
      next.set(bigintScratch);
      bigintScratch = next;
    }
    bigintScratch[count++] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (count > 1024) throw new BinaryCodecError('BigInt is too large');
  writer.tag(Tag.BigInt);
  writer.tag(negative ? 1 : 0);
  writer.varuint(count);
  if (count > 0) writer.bytesFrom(bigintScratch, 0, count);
}

function writeSpecialObject(value: object, writer: Writer, depth: number): void {
  if (Array.isArray(value)) {
    const len = value.length;
    if (len === 0) {
      writer.tagVaruint(Tag.Array, 0);
      return;
    }
    const v0 = value[0];
    const t0 = typeof v0;
    if (t0 === 'number') {
      let allNumbers = true;
      let allInt = Number.isSafeInteger(v0) && !Object.is(v0, -0);
      for (let i = 1; i < len; i++) {
        const item = value[i];
        if (typeof item !== 'number') { allNumbers = false; break; }
        if (allInt && (!Number.isSafeInteger(item) || Object.is(item, -0))) allInt = false;
      }
      if (allNumbers) {
        if (allInt) {
          writer.tagVaruint(Tag.IntArray, len);
          for (let i = 0; i < len; i++) writeZigzagInt(value[i] as number, writer);
        } else {
          writer.tagVaruint(Tag.Float64Array, len);
          writer.f64Values(value as readonly number[]);
        }
        return;
      }
    } else if (t0 === 'string') {
      let allStrings = true;
      for (let i = 1; i < len; i++) {
        if (typeof value[i] !== 'string') { allStrings = false; break; }
      }
      if (allStrings) {
        writer.writeStructAndKeys(Tag.StringArray, value as readonly string[]);
        return;
      }
    } else if (t0 === 'boolean') {
      let allBools = true;
      for (let i = 1; i < len; i++) {
        if (typeof value[i] !== 'boolean') { allBools = false; break; }
      }
      if (allBools) {
        writer.tagVaruint(Tag.BoolArray, len);
        for (let i = 0; i < len; i += 8) {
          let byte = 0;
          const end = i + 8 < len ? i + 8 : len;
          for (let b = i; b < end; b++) {
            if (value[b]) byte |= 1 << (b - i);
          }
          writer.tag(byte);
        }
        return;
      }
    } else if (v0 !== null && t0 === 'object' && !Array.isArray(v0)) {
      const proto0 = Object.getPrototypeOf(v0);
      if (proto0 === Object.prototype || proto0 === null) {
        const fields = Object.keys(v0 as object);
        if (fields.length > 0) {
          let sameShape = true;
          for (let i = 1; i < len; i++) {
            const el = value[i];
            if (el === null || typeof el !== 'object' || Array.isArray(el)) { sameShape = false; break; }
            const proto = Object.getPrototypeOf(el);
            if (proto !== Object.prototype && proto !== null) { sameShape = false; break; }
            if (!keysMatchOrder(el as Record<string, unknown>, fields)) { sameShape = false; break; }
          }
          if (sameShape) {
            const nextDepth = depth + 1;
            if (nextDepth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
            if (len >= 16) {
              const plan = planForFields(fields);
              writer.tag(Tag.StructArray);
              writer.bytes(plan.structHeaderBytes);
              writer.varuint(len);
              for (let i = 0; i < len; i++) {
                plan.encodeRow(value[i] as Record<string, unknown>, writer, nextDepth);
              }
            } else {
              writer.writeStructAndKeys(Tag.StructArray, fields);
              writer.varuint(len);
              for (let i = 0; i < len; i++) {
                writeValuesArray(Object.values(value[i] as object), writer, nextDepth);
              }
            }
            return;
          }
        }
      }
    }
    // Fallback for heterogeneous / custom arrays: each element encodes its own header/tag.
    writer.tagVaruint(Tag.Array, len);
    writeValuesArray(value, writer, depth + 1);
    return;
  }
  if (value instanceof Date) {
    const time = value.getTime(); if (!Number.isFinite(time)) throw new BinaryCodecError('Invalid Date');
    writer.tagFloat64(Tag.Date, time); return;
  }
  if (value instanceof ArrayBuffer) {
    writer.tagVaruint(Tag.Bytes, value.byteLength); writer.bytes(new Uint8Array(value)); return;
  }
  if (ArrayBuffer.isView(value)) {
    writer.tagVaruint(Tag.Bytes, value.byteLength);
    writer.bytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return;
  }
  throw new BinaryCodecError('Only plain objects are supported as nested objects');
}

function writeNonI32Number(n: number, writer: Writer): void {
  if (Object.is(n, -0)) { writer.tagFloat64(Tag.Float, n); return; }
  if (Number.isSafeInteger(n)) {
    if (n >= ZIGZAG_MIN && n <= ZIGZAG_MAX) {
      writer.tagVaruint(Tag.Integer, n >= 0 ? n * 2 : -n * 2 - 1);
    } else {
      writer.tag(Tag.Integer);
      const integer = BigInt(n);
      const zigzag = integer >= 0n ? integer * 2n : (-integer * 2n) - 1n;
      writer.varuintBigInt(zigzag);
    }
  } else {
    writer.tagFloat64(Tag.Float, n);
  }
}

let lastNestedEncoder: FastObjectEncoder | null = null;
let lastNestedMisses = 0;
let prevNestedHash = 0;

function writeNestedPlainObject(obj: Record<string, unknown>, writer: Writer, nextDepth: number): void {
  if (nextDepth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  if (lastNestedEncoder !== null) {
    if (lastNestedEncoder(obj, writer, nextDepth)) return;
    if (++lastNestedMisses >= 2) lastNestedEncoder = null;
  }
  const hash = writer.writeStructObject(Tag.Object, obj, nextDepth, writeComplexValue);
  if (hash === prevNestedHash) {
    const enc = planForFields(Object.keys(obj)).encodeStruct;
    if (enc !== null) {
      lastNestedEncoder = enc;
      lastNestedMisses = 0;
    }
  } else {
    prevNestedHash = hash;
  }
}

/** Callback used by Writer's single-pass plain-object encoder for non-inline values. */
export function writeComplexValue(value: unknown, writer: Writer, depth: number): void {
  const type = typeof value;
  if (type === 'object') {
    const obj = value as object;
    if (!Array.isArray(obj)) {
      const prototype = Object.getPrototypeOf(obj);
      if (prototype === Object.prototype || prototype === null) {
        writeNestedPlainObject(obj as Record<string, unknown>, writer, depth + 1);
        return;
      }
    }
    writeSpecialObject(obj, writer, depth);
    return;
  }
  if (type === 'number') { writeNonI32Number(value as number, writer); return; }
  if (type === 'bigint') { writeBigIntValue(value as bigint, writer); return; }
  throw new BinaryCodecError(`Unsupported value type: ${type}`);
}

export function writeValuesArray(values: readonly unknown[], writer: Writer, depth: number): void {
  if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  const len = values.length;
  for (let i = 0; i < len; i++) {
    const value = values[i];
    const type = typeof value;
    if (type === 'number') {
      const n = value as number;
      if ((n | 0) === n && (n !== 0 || 1 / n > 0)) writer.tagVaruint(Tag.Integer, ((n << 1) ^ (n >> 31)) >>> 0);
      else writeNonI32Number(n, writer);
    } else if (type === 'string') {
      writer.tagUtf8(Tag.String, value as string);
    } else if (type === 'boolean') {
      writer.tag(value ? Tag.True : Tag.False);
    } else if (value === null) {
      writer.tag(Tag.Null);
    } else if (type === 'object') {
      if (!Array.isArray(value)) {
        const obj = value as object;
        const prototype = Object.getPrototypeOf(obj);
        if (prototype === Object.prototype || prototype === null) {
          writeNestedPlainObject(obj as Record<string, unknown>, writer, depth + 1);
          continue;
        }
      }
      writeSpecialObject(value as object, writer, depth);
    } else if (type === 'undefined') {
      writer.tag(Tag.Undefined);
    } else if (type === 'bigint') {
      writeBigIntValue(value as bigint, writer);
    } else {
      throw new BinaryCodecError(`Unsupported value type: ${type}`);
    }
  }
}

export function writeValue(value: unknown, writer: Writer, depth = 0): void {
  if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  const type = typeof value;
  if (type === 'number') {
    const n = value as number;
    if ((n | 0) === n && (n !== 0 || 1 / n > 0)) {
      writer.tagVaruint(Tag.Integer, ((n << 1) ^ (n >> 31)) >>> 0);
      return;
    }
    writeNonI32Number(n, writer);
    return;
  }
  if (type === 'string') { writer.tagUtf8(Tag.String, value as string); return; }
  if (type === 'boolean') { writer.tag(value ? Tag.True : Tag.False); return; }
  if (type === 'object') {
    if (value === null) { writer.tag(Tag.Null); return; }
    if (!Array.isArray(value)) {
      const obj = value as object;
      const prototype = Object.getPrototypeOf(obj);
      if (prototype === Object.prototype || prototype === null) {
        writeNestedPlainObject(obj as Record<string, unknown>, writer, depth + 1);
        return;
      }
    }
    writeSpecialObject(value as object, writer, depth);
    return;
  }
  if (type === 'undefined') { writer.tag(Tag.Undefined); return; }
  if (type === 'bigint') { writeBigIntValue(value as bigint, writer); return; }
  throw new BinaryCodecError(`Unsupported value type: ${type}`);
}

export function readValue(reader: Reader, depth = 0): unknown {
  if (depth > reader.limits.maxDepth) throw new BinaryCodecError('Maximum decode depth exceeded');
  switch (reader.u8()) {
    case Tag.Undefined: return undefined;
    case Tag.Null: return null;
    case Tag.False: return false;
    case Tag.True: return true;
    case Tag.Integer: return reader.zigzagInt();
    case Tag.Float: return reader.f64();
    case Tag.String: return reader.readUtf8String('String exceeds maxStringBytes', 'Invalid UTF-8 string');
    case Tag.Array: {
      const length = reader.varuint();
      reader.collectionLength(length, 1);
      const result = new Array<unknown>(length);
      const nextDepth = depth + 1;
      for (let i = 0; i < length; i++) result[i] = readValue(reader, nextDepth);
      return result;
    }
    case Tag.Object: {
      const plan = readStructHeader(reader);
      return plan.createRow(reader, depth + 1);
    }
    case Tag.Bytes: {
      const length = reader.varuint();
      if (length > reader.limits.maxBytes) throw new BinaryCodecError('Byte array exceeds maxBytes');
      return reader.bytes(length).slice().buffer;
    }
    case Tag.Date: return new Date(reader.f64());
    case Tag.BigInt: {
      const sign = reader.u8(); if (sign > 1) throw new BinaryCodecError('Invalid bigint sign');
      const length = reader.varuint();
      if (length > 1024) throw new BinaryCodecError('BigInt is too large');
      const bytes = reader.bytes(length); let value = 0n;
      for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]!);
      return sign ? -value : value;
    }
    case Tag.Float64Array: {
      const length = reader.varuint();
      reader.collectionLength(length, 8);
      const floats = reader.f64Array(length);
      const result = new Array<number>(length);
      for (let i = 0; i < length; i++) result[i] = floats[i]!;
      return result;
    }
    case Tag.IntArray: {
      const length = reader.varuint();
      reader.collectionLength(length, 1);
      const result = new Array<number>(length);
      for (let i = 0; i < length; i++) result[i] = reader.zigzagInt();
      return result;
    }
    case Tag.StringArray: {
      const length = reader.varuint();
      reader.collectionLength(length, 1);
      const result = new Array<string>(length);
      for (let i = 0; i < length; i++) {
        result[i] = reader.readUtf8String('String exceeds maxStringBytes', 'Invalid UTF-8 string');
      }
      return result;
    }
    case Tag.BoolArray: {
      const length = reader.varuint();
      if (length > reader.limits.maxCollectionLength) throw new BinaryCodecError('Collection length exceeds limit');
      const byteCount = (length + 7) >>> 3;
      const bytes = reader.bytes(byteCount);
      const result = new Array<boolean>(length);
      for (let i = 0; i < length; i++) {
        result[i] = ((bytes[i >>> 3]! >>> (i & 7)) & 1) !== 0;
      }
      return result;
    }
    case Tag.StructArray: {
      const plan = readStructHeader(reader);
      const count = reader.collectionLength(reader.varuint(), Math.max(1, plan.fields.length));
      const rows = new Array<Record<string, unknown>>(count);
      const nextDepth = depth + 1;
      if (nextDepth > reader.limits.maxDepth) throw new BinaryCodecError('Maximum decode depth exceeded');
      for (let i = 0; i < count; i++) rows[i] = plan.createRow(reader, nextDepth);
      return rows;
    }
    default: throw new BinaryCodecError('Unknown value tag');
  }
}
