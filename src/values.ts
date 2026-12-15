import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { readUtf8String, writeUtf8String } from './strings.js';
import { Writer } from './writer.js';

const enum Tag {
  Undefined = 0, Null = 1, False = 2, True = 3, Integer = 4, Float = 5,
  String = 6, Array = 7, Object = 8, Bytes = 9, Date = 10, BigInt = 11,
}

export function writeValue(value: unknown, writer: Writer, depth = 0): void {
  if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
  const type = typeof value;
  if (type === 'number') {
    if (Number.isSafeInteger(value)) {
      writer.u8(Tag.Integer);
      writer.zigzagInt(value as number);
    } else { writer.u8(Tag.Float); writer.f64(value as number); }
    return;
  }
  if (type === 'string') { writer.u8(Tag.String); writeUtf8String(value as string, writer); return; }
  if (type === 'boolean') { writer.u8(value ? Tag.True : Tag.False); return; }
  if (type === 'object') {
    if (value === null) { writer.u8(Tag.Null); return; }
    if (Array.isArray(value)) {
      writer.u8(Tag.Array); writer.varuint(value.length);
      for (let i = 0; i < value.length; i++) writeValue(value[i], writer, depth + 1);
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const keys = Object.keys(value as object);
      const record = value as Record<string, unknown>;
      writer.u8(Tag.Object); writer.varuint(keys.length);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        writeUtf8String(key, writer);
        writeValue(record[key], writer, depth + 1);
      }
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
    writer.u8(Tag.BigInt);
    const big = value as bigint;
    const negative = big < 0n; let n = negative ? -big : big;
    const bytes: number[] = [];
    while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
    writer.u8(negative ? 1 : 0); writer.varuint(bytes.length); writer.bytes(Uint8Array.from(bytes));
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
    case Tag.Integer: return reader.zigzagInt();
    case Tag.Float: return reader.f64();
    case Tag.String: return readUtf8String(reader, 'String exceeds maxStringBytes', 'Invalid UTF-8 string');
    case Tag.Array: {
      const length = reader.varuint();
      if (length > reader.limits.maxCollectionLength) throw new BinaryCodecError('Array exceeds maxCollectionLength');
      const result = new Array<unknown>(length);
      for (let i = 0; i < length; i++) result[i] = readValue(reader, depth + 1);
      return result;
    }
    case Tag.Object: {
      const length = reader.varuint();
      if (length > reader.limits.maxFields) throw new BinaryCodecError('Nested object exceeds maxFields');
      const result: Record<string, unknown> = Object.create(null);
      for (let i = 0; i < length; i++) {
        const key = readUtf8String(reader, 'String exceeds maxStringBytes', 'Invalid UTF-8 string');
        if (Object.hasOwn(result, key)) throw new BinaryCodecError(`Duplicate object key: ${key}`);
        result[key] = readValue(reader, depth + 1);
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
