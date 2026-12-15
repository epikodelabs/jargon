import { BinaryCodecError } from './errors.js';
import { planForFields, readStructHeader } from './plan.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';
import { readUtf8String, writeUtf8String } from './strings.js';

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

export function writeValue(value: unknown, writer: Writer, depth = 0): void {
  if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  const type = typeof value;
  if (type === 'number') {
    const n = value as number;
    if (Object.is(n, -0)) { writer.u8(Tag.Float); writer.f64(n); return; }
    if ((n | 0) === n) {
      writer.u8(Tag.Integer);
      writer.varuint(((n << 1) ^ (n >> 31)) >>> 0);
      return;
    }
    if (Number.isSafeInteger(n)) {
      writer.u8(Tag.Integer);
      // The common 53-bit-safe zigzag range fits Number exactly; avoid BigInt
      // construction and BigInt shifts for these values.
      if (n >= ZIGZAG_MIN && n <= ZIGZAG_MAX) {
        writer.varuint(n >= 0 ? n * 2 : -n * 2 - 1);
      } else {
        const integer = BigInt(n);
        const zigzag = integer >= 0n ? integer * 2n : (-integer * 2n) - 1n;
        writer.varuintBigInt(zigzag);
      }
    } else { writer.u8(Tag.Float); writer.f64(n); }
    return;
  }
  if (type === 'string') { writer.u8(Tag.String); writeUtf8String(value as string, writer); return; }
  if (type === 'boolean') { writer.u8(value ? Tag.True : Tag.False); return; }
  if (type === 'object') {
    if (value === null) { writer.u8(Tag.Null); return; }
    if (Array.isArray(value)) {
      const len = value.length;
      if (len === 0) {
        writer.u8(Tag.Array);
        writer.varuint(0);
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
            writer.u8(Tag.IntArray);
            writer.varuint(len);
            for (let i = 0; i < len; i++) writeZigzagInt(value[i] as number, writer);
          } else {
            writer.u8(Tag.Float64Array);
            writer.varuint(len);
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
          writer.u8(Tag.StringArray);
          writer.varuint(len);
          for (let i = 0; i < len; i++) writer.writeUtf8(value[i] as string);
          return;
        }
      } else if (t0 === 'boolean') {
        let allBools = true;
        for (let i = 1; i < len; i++) {
          if (typeof value[i] !== 'boolean') { allBools = false; break; }
        }
        if (allBools) {
          writer.u8(Tag.BoolArray);
          writer.varuint(len);
          for (let i = 0; i < len; i += 8) {
            let byte = 0;
            const end = i + 8 < len ? i + 8 : len;
            for (let b = i; b < end; b++) {
              if (value[b]) byte |= 1 << (b - i);
            }
            writer.u8(byte);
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
              const plan = planForFields(fields);
              const nextDepth = depth + 1;
              if (nextDepth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
              writer.u8(Tag.StructArray);
              writer.bytes(plan.structHeaderBytes);
              writer.varuint(len);
              for (let i = 0; i < len; i++) {
                plan.encodeRow(value[i] as Record<string, unknown>, writer, nextDepth);
              }
              return;
            }
          }
        }
      }
      // Fallback for heterogeneous / custom arrays: each element encodes its own header/tag.
      const nextDepth = depth + 1;
      writer.u8(Tag.Array); writer.varuint(len);
      for (let i = 0; i < len; i++) writeValue(value[i], writer, nextDepth);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const keys = Object.keys(value as object);
      const plan = planForFields(keys);
      writer.u8(Tag.Object);
      writer.bytes(plan.structHeaderBytes);
      plan.encodeRow(value as Record<string, unknown>, writer, depth + 1);
      return;
    }
    if (value instanceof Date) {
      const time = value.getTime(); if (!Number.isFinite(time)) throw new BinaryCodecError('Invalid Date');
      writer.u8(Tag.Date); writer.f64(time); return;
    }
    if (value instanceof ArrayBuffer) {
      writer.u8(Tag.Bytes); writer.varuint(value.byteLength); writer.bytes(new Uint8Array(value)); return;
    }
    if (ArrayBuffer.isView(value)) {
      writer.u8(Tag.Bytes); const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      writer.varuint(bytes.byteLength); writer.bytes(bytes); return;
    }
    throw new BinaryCodecError('Only plain objects are supported as nested objects');
  }
  if (type === 'undefined') { writer.u8(Tag.Undefined); return; }
  if (type === 'bigint') {
    const big = value as bigint;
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
    writer.u8(Tag.BigInt);
    writer.u8(negative ? 1 : 0);
    writer.varuint(count);
    if (count > 0) writer.bytesFrom(bigintScratch, 0, count);
    return;
  }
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
    case Tag.String: return readUtf8String(reader, 'String exceeds maxStringBytes', 'Invalid UTF-8 string');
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
        result[i] = readUtf8String(reader, 'String exceeds maxStringBytes', 'Invalid UTF-8 string');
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
