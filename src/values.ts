import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';

const enum Tag {
  Undefined = 0, Null = 1, False = 2, True = 3, Integer = 4, Float = 5,
  String = 6, Array = 7, Object = 8, Bytes = 9, Date = 10, BigInt = 11,
}
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function writeString(value: string, writer: Writer): void {
  const bytes = encoder.encode(value); writer.varuint(bytes.byteLength); writer.bytes(bytes);
}
function readString(reader: Reader): string {
  const length = reader.varuint();
  if (length > reader.limits.maxStringBytes) throw new BinaryCodecError('String exceeds maxStringBytes');
  try { return decoder.decode(reader.bytes(length)); }
  catch { throw new BinaryCodecError('Invalid UTF-8 string'); }
}

export function writeValue(value: unknown, writer: Writer, depth = 0): void {
  if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  if (value === undefined) { writer.u8(Tag.Undefined); return; }
  if (value === null) { writer.u8(Tag.Null); return; }
  if (value === false) { writer.u8(Tag.False); return; }
  if (value === true) { writer.u8(Tag.True); return; }
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) {
      writer.u8(Tag.Integer);
      const integer = BigInt(value);
      const zigzag = integer >= 0n ? integer * 2n : (-integer * 2n) - 1n;
      writer.varuintBigInt(zigzag);
    } else { writer.u8(Tag.Float); writer.f64(value); }
    return;
  }
  if (typeof value === 'bigint') {
    writer.u8(Tag.BigInt);
    const negative = value < 0n; let n = negative ? -value : value;
    const bytes: number[] = [];
    while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
    writer.u8(negative ? 1 : 0); writer.varuint(bytes.length); writer.bytes(Uint8Array.from(bytes));
    return;
  }
  if (typeof value === 'string') { writer.u8(Tag.String); writeString(value, writer); return; }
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
  if (Array.isArray(value)) {
    writer.u8(Tag.Array); writer.varuint(value.length);
    for (const item of value) writeValue(item, writer, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new BinaryCodecError('Only plain objects are supported as nested objects');
    const entries = Object.entries(value as Record<string, unknown>);
    writer.u8(Tag.Object); writer.varuint(entries.length);
    for (const [key, item] of entries) { writeString(key, writer); writeValue(item, writer, depth + 1); }
    return;
  }
  throw new BinaryCodecError(`Unsupported value type: ${typeof value}`);
}

export function readValue(reader: Reader, depth = 0): unknown {
  if (depth > reader.limits.maxDepth) throw new BinaryCodecError('Maximum decode depth exceeded');
  switch (reader.u8()) {
    case Tag.Undefined: return undefined;
    case Tag.Null: return null;
    case Tag.False: return false;
    case Tag.True: return true;
    case Tag.Integer: {
      const n = reader.varuintBigInt();
      const value = n % 2n === 0n ? n / 2n : -((n + 1n) / 2n);
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new BinaryCodecError('Decoded integer exceeds safe integer range');
      return number;
    }
    case Tag.Float: return reader.f64();
    case Tag.String: return readString(reader);
    case Tag.Array: {
      const length = reader.varuint();
      reader.collectionLength(length, 1);
      const result = new Array<unknown>(length);
      for (let i = 0; i < length; i++) result[i] = readValue(reader, depth + 1);
      return result;
    }
    case Tag.Object: {
      const length = reader.varuint();
      if (length > reader.limits.maxFields) throw new BinaryCodecError('Nested object exceeds maxFields');
      reader.collectionLength(length, 2);
      const result: Record<string, unknown> = {};
      for (let i = 0; i < length; i++) {
        const key = readString(reader);
        if (Object.hasOwn(result, key)) throw new BinaryCodecError(`Duplicate object key: ${key}`);
        const item = readValue(reader, depth + 1);
        // Define explicitly so an own '__proto__' key is data, not a prototype setter.
        Object.defineProperty(result, key, { value: item, enumerable: true, configurable: true, writable: true });
      }
      return result;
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
    default: throw new BinaryCodecError('Unknown value tag');
  }
}
