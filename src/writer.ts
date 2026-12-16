import { BinaryCodecError } from './errors.js';

export interface WriterOptions {
  /** Initial allocation. Defaults to 1 KiB. */
  initialCapacity?: number;
  /** Hard upper bound for the encoded frame. Defaults to 64 MiB. */
  maxBytes?: number;
}

const DEFAULT_CAPACITY = 1024;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_U64 = (1n << 64n) - 1n;
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const f32Scratch = new ArrayBuffer(4);
const f32Value = new Float32Array(f32Scratch);
const f32Bits = new Uint32Array(f32Scratch);
const f64Scratch = new ArrayBuffer(8);
const f64Value = new Float64Array(f64Scratch);
const f64Bits = new Uint32Array(f64Scratch);
const utf8Encoder = new TextEncoder();

interface NodeBufferLike {
  utf8Write(str: string, offset: number): number;
}
interface BufferConstructorLike {
  from(arrayBuffer: ArrayBufferLike): NodeBufferLike;
}
const BufferCtor = (globalThis as { Buffer?: BufferConstructorLike }).Buffer;
const HAS_UTF8_WRITE = typeof BufferCtor?.from === 'function';

/** Number of LEB128 bytes needed to encode a non-negative safe integer. */
function varuintSize(value: number): number {
  let size = 1;
  let limit = 0x80;
  while (value >= limit && size < 8) {
    size++;
    limit *= 128;
  }
  return size;
}

/**
 * Append-only little-endian binary writer.
 *
 * The writer owns its backing buffer. `finish()` returns an exact-sized,
 * independent ArrayBuffer; `writtenBytes()` is a view valid until the writer
 * grows or is reset. A finished writer is not implicitly sealed.
 */
function assertSchemaVersion(version: number): void {
  if (!Number.isInteger(version) || version < 0 || version > 0xffff) {
    throw new BinaryCodecError('Schema version must be uint16');
  }
}

export class Writer {
  private data: Uint8Array;
  private words: Uint32Array;
  private view: DataView | null = null;
  private nodeBuf: NodeBufferLike | null = null;
  private payloadWriter: Writer | null = null;
  private offset = 0;
  private readonly maxBytes: number;

  constructor(options: WriterOptions = {}) {
    const initial = options.initialCapacity ?? DEFAULT_CAPACITY;
    const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(initial) || initial < 0) throw new BinaryCodecError('Invalid initialCapacity');
    if (!Number.isSafeInteger(max) || max < 0) throw new BinaryCodecError('Invalid maxBytes');
    if (initial > max) throw new BinaryCodecError('initialCapacity exceeds maxBytes');
    this.maxBytes = max;
    const buffer = new ArrayBuffer(initial);
    this.data = new Uint8Array(buffer);
    this.words = new Uint32Array(buffer, 0, initial >>> 2);
  }

  private getView(): DataView {
    this.view ??= new DataView(this.data.buffer);
    return this.view;
  }

  private getNodeBuf(): NodeBufferLike {
    this.nodeBuf ??= BufferCtor!.from(this.data.buffer);
    return this.nodeBuf;
  }

  get length(): number { return this.offset; }
  get capacity(): number { return this.data.byteLength; }
  get remainingCapacity(): number { return this.data.byteLength - this.offset; }

  /** Ensure room for `size` additional bytes. */
  reserve(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0) throw new BinaryCodecError('Invalid write size');
    if (size > this.maxBytes - this.offset) throw new BinaryCodecError('Encoded value exceeds maxBytes');
    const required = this.offset + size;
    if (required <= this.data.byteLength) return;

    // Grow geometrically, but never beyond the configured frame limit.
    let capacity = Math.min(this.maxBytes, Math.max(16, this.data.byteLength));
    while (capacity < required) {
      const grown = capacity * 2;
      capacity = Math.min(this.maxBytes, Number.isSafeInteger(grown) ? grown : this.maxBytes);
      if (capacity < required && capacity === this.maxBytes) {
        throw new BinaryCodecError('Encoded value exceeds maxBytes');
      }
    }

    const buffer = new ArrayBuffer(capacity);
    const next = new Uint8Array(buffer);
    next.set(this.data.subarray(0, this.offset));
    this.data = next;
    this.words = new Uint32Array(buffer, 0, capacity >>> 2);
    this.view = null;
    this.nodeBuf = null;
  }

  u8(value: number): void {
    if ((value & 0xff) !== value) throw new BinaryCodecError('u8 out of range');
    const offset = this.offset;
    if (offset >= this.data.byteLength) this.reserve(1);
    this.data[offset] = value;
    this.offset = offset + 1;
  }

  /** Appends a single byte without range validation (for internal Tag constants). */
  tag(value: number): void {
    const offset = this.offset;
    if (offset >= this.data.byteLength) this.reserve(1);
    this.data[offset] = value;
    this.offset = offset + 1;
  }

  u16(value: number): void {
    if ((value & 0xffff) !== value) throw new BinaryCodecError('u16 out of range');
    const offset = this.offset;
    if (offset + 2 > this.data.byteLength) this.reserve(2);
    const data = this.data;
    data[offset] = value;
    data[offset + 1] = value >>> 8;
    this.offset = offset + 2;
  }

  u32(value: number): void {
    if ((value >>> 0) !== value) throw new BinaryCodecError('u32 out of range');
    const offset = this.offset;
    if (offset + 4 > this.data.byteLength) this.reserve(4);
    if (HOST_LITTLE_ENDIAN && (offset & 3) === 0) {
      this.words[offset >>> 2] = value;
    } else {
      this.getView().setUint32(offset, value, true);
    }
    this.offset = offset + 4;
  }

  i32(value: number): void {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw new BinaryCodecError('i32 out of range');
    const offset = this.offset;
    if (offset + 4 > this.data.byteLength) this.reserve(4);
    if (HOST_LITTLE_ENDIAN && (offset & 3) === 0) {
      this.words[offset >>> 2] = value;
    } else {
      this.getView().setInt32(offset, value, true);
    }
    this.offset = offset + 4;
  }

  f32(value: number): void {
    const offset = this.offset;
    if (offset + 4 > this.data.byteLength) this.reserve(4);
    if (HOST_LITTLE_ENDIAN && (offset & 3) === 0) {
      f32Value[0] = value;
      this.words[offset >>> 2] = f32Bits[0]!;
    } else {
      this.getView().setFloat32(offset, value, true);
    }
    this.offset = offset + 4;
  }

  f64(value: number): void {
    const offset = this.offset;
    if (offset + 8 > this.data.byteLength) this.reserve(8);
    if (HOST_LITTLE_ENDIAN && (offset & 3) === 0) {
      f64Value[0] = value;
      const word = offset >>> 2;
      this.words[word] = f64Bits[0]!;
      this.words[word + 1] = f64Bits[1]!;
    } else {
      this.getView().setFloat64(offset, value, true);
    }
    this.offset = offset + 8;
  }

  /**
   * Append a Uint32Array in wire-format little-endian order. The source is
   * copied; subsequent source mutations cannot change the encoded bytes.
   */
  u32Array(values: Uint32Array): void {
    const byteLength = values.length * 4;
    this.reserve(byteLength);
    if (HOST_LITTLE_ENDIAN) {
      this.data.set(new Uint8Array(values.buffer, values.byteOffset, byteLength), this.offset);
    } else {
      const view = this.getView();
      for (let i = 0; i < values.length; i++) view.setUint32(this.offset + i * 4, values[i]!, true);
    }
    this.offset += byteLength;
  }

  /** Append an Int32Array in wire-format little-endian order. */
  i32Array(values: Int32Array): void {
    const byteLength = values.length * 4;
    this.reserve(byteLength);
    if (HOST_LITTLE_ENDIAN) {
      this.data.set(new Uint8Array(values.buffer, values.byteOffset, byteLength), this.offset);
    } else {
      const view = this.getView();
      for (let i = 0; i < values.length; i++) view.setInt32(this.offset + i * 4, values[i]!, true);
    }
    this.offset += byteLength;
  }

  /** Append a Float32Array in wire-format little-endian order. */
  f32Array(values: Float32Array): void {
    const byteLength = values.length * 4;
    this.reserve(byteLength);
    if (HOST_LITTLE_ENDIAN) {
      this.data.set(new Uint8Array(values.buffer, values.byteOffset, byteLength), this.offset);
    } else {
      const view = this.getView();
      for (let i = 0; i < values.length; i++) view.setFloat32(this.offset + i * 4, values[i]!, true);
    }
    this.offset += byteLength;
  }

  /** Append a Float64Array in wire-format little-endian order. */
  f64Array(values: Float64Array): void {
    const byteLength = values.length * 8;
    this.reserve(byteLength);
    if (HOST_LITTLE_ENDIAN) {
      this.data.set(new Uint8Array(values.buffer, values.byteOffset, byteLength), this.offset);
    } else {
      const view = this.getView();
      for (let i = 0; i < values.length; i++) view.setFloat64(this.offset + i * 8, values[i]!, true);
    }
    this.offset += byteLength;
  }

  /** Append a JS number array as contiguous little-endian float64 values. */
  f64Values(values: readonly number[]): void {
    const len = values.length;
    const byteLength = len * 8;
    this.reserve(byteLength);
    const view = this.getView();
    let offset = this.offset;
    for (let i = 0; i < len; i++) {
      view.setFloat64(offset, values[i]!, true);
      offset += 8;
    }
    this.offset = offset;
  }

  /** Writes bytes without taking ownership of or retaining the source view. */
  bytes(value: Uint8Array): void {
    const length = value.byteLength;
    const offset = this.offset;
    const required = offset + length;
    if (required > this.data.byteLength) this.reserve(length);
    this.data.set(value, offset);
    this.offset = required;
  }

  /** Writes a byte range without first creating a subarray. */
  bytesFrom(source: Uint8Array, start = 0, end = source.byteLength): void {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > source.byteLength) {
      throw new BinaryCodecError('Invalid source byte range');
    }
    const length = end - start;
    const offset = this.offset;
    if (offset + length > this.data.byteLength) this.reserve(length);
    this.data.set(start === 0 && end === source.byteLength ? source : source.subarray(start, end), offset);
    this.offset = offset + length;
  }

  /** Writes a 1-byte tag followed by an unsigned safe-integer varint in a single check. */
  tagVaruint(tag: number, value: number): void {
    const offset = this.offset;
    if (value < 0x80) {
      if (offset + 2 > this.data.byteLength) this.reserve(2);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = value;
      this.offset = offset + 2;
      return;
    }
    if (value < 0x4000) {
      if (offset + 3 > this.data.byteLength) this.reserve(3);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = (value & 0x7f) | 0x80;
      data[offset + 2] = value >>> 7;
      this.offset = offset + 3;
      return;
    }
    if (value < 0x200000) {
      if (offset + 4 > this.data.byteLength) this.reserve(4);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = (value & 0x7f) | 0x80;
      data[offset + 2] = ((value >>> 7) & 0x7f) | 0x80;
      data[offset + 3] = value >>> 14;
      this.offset = offset + 4;
      return;
    }
    if (value < 0x10000000) {
      if (offset + 5 > this.data.byteLength) this.reserve(5);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = (value & 0x7f) | 0x80;
      data[offset + 2] = ((value >>> 7) & 0x7f) | 0x80;
      data[offset + 3] = ((value >>> 14) & 0x7f) | 0x80;
      data[offset + 4] = value >>> 21;
      this.offset = offset + 5;
      return;
    }
    if (value <= 0xffffffff) {
      if (offset + 6 > this.data.byteLength) this.reserve(6);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = (value & 0x7f) | 0x80;
      data[offset + 2] = ((value >>> 7) & 0x7f) | 0x80;
      data[offset + 3] = ((value >>> 14) & 0x7f) | 0x80;
      data[offset + 4] = ((value >>> 21) & 0x7f) | 0x80;
      data[offset + 5] = value >>> 28;
      this.offset = offset + 6;
      return;
    }
    this.u8(tag);
    this.varuint(value);
  }

  /** Writes a 1-byte tag followed by a float64 in a single check. */
  tagFloat64(tag: number, value: number): void {
    const offset = this.offset;
    if (offset + 9 > this.data.byteLength) this.reserve(9);
    this.data[offset] = tag;
    this.getView().setFloat64(offset + 1, value, true);
    this.offset = offset + 9;
  }

  /** Writes a 1-byte tag followed by varuint byte length + UTF-8 bytes. */
  tagUtf8(tag: number, value: string): void {
    const len = value.length;
    if (len === 0) {
      const offset = this.offset;
      if (offset + 2 > this.data.byteLength) this.reserve(2);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = 0;
      this.offset = offset + 2;
      return;
    }
    if (len < 48) {
      const offset = this.offset;
      if (offset + 2 + len > this.data.byteLength) this.reserve(2 + len);
      const data = this.data;
      data[offset] = tag;
      let pos = offset + 2;
      for (let i = 0; i < len; i++) {
        const code = value.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
        if (code > 0x7f) {
          this.offset = pos;
          this.finishNonAscii(value, i, offset + 1, pos, 1);
          return;
        }
        data[pos++] = code;
      }
      data[offset + 1] = len;
      this.offset = pos;
      return;
    }
    this.u8(tag);
    this.writeUtf8(value);
  }

  /** Writes the 7-byte v1 frame header + field count in one reservation. */
  writeFramePrefix(schemaVersion: number, mode: number, fieldCount: number): void {
    assertSchemaVersion(schemaVersion);
    const offset = this.offset;
    if (fieldCount < 0x80) {
      if (offset + 8 > this.data.byteLength) this.reserve(8);
      const data = this.data;
      data[offset] = 0x42; // 'B'
      data[offset + 1] = 0x58; // 'X'
      data[offset + 2] = 1; // FORMAT_VERSION
      data[offset + 3] = 0; // flags
      data[offset + 4] = schemaVersion;
      data[offset + 5] = schemaVersion >>> 8;
      data[offset + 6] = mode;
      data[offset + 7] = fieldCount;
      this.offset = offset + 8;
      return;
    }
    if (offset + 7 > this.data.byteLength) this.reserve(7);
    const data = this.data;
    data[offset] = 0x42;
    data[offset + 1] = 0x58;
    data[offset + 2] = 1;
    data[offset + 3] = 0;
    data[offset + 4] = schemaVersion;
    data[offset + 5] = schemaVersion >>> 8;
    data[offset + 6] = mode;
    this.offset = offset + 7;
    this.varuint(fieldCount);
  }

  private writeKeysInline(keys: readonly string[], startOffset: number): void {
    const keyCount = keys.length;
    let offset = startOffset;
    let data = this.data;
    let cap = data.byteLength;
    for (let i = 0; i < keyCount; i++) {
      const s = keys[i]!;
      const slen = s.length;
      if (slen < 48 && offset + 1 + slen <= cap) {
        const lenPos = offset;
        let pos = offset + 1;
        let ascii = true;
        for (let j = 0; j < slen; j++) {
          const c = s.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
          if (c > 0x7f) { ascii = false; break; }
          data[pos++] = c;
        }
        if (ascii) {
          data[lenPos] = slen;
          offset = pos;
          continue;
        }
      }
      this.offset = offset;
      this.writeUtf8(s);
      offset = this.offset;
      data = this.data;
      cap = data.byteLength;
    }
    this.offset = offset;
  }

  /** Writes the 7-byte v1 frame header, field count, and UTF-8 field names in one batched pass. */
  writeFrameAndKeys(schemaVersion: number, mode: number, keys: readonly string[]): void {
    assertSchemaVersion(schemaVersion);
    const fieldCount = keys.length;
    let offset = this.offset;
    if (fieldCount < 0x80) {
      if (offset + 8 > this.data.byteLength) this.reserve(8);
      const data = this.data;
      data[offset] = 0x42;
      data[offset + 1] = 0x58;
      data[offset + 2] = 1;
      data[offset + 3] = 0;
      data[offset + 4] = schemaVersion;
      data[offset + 5] = schemaVersion >>> 8;
      data[offset + 6] = mode;
      data[offset + 7] = fieldCount;
      offset += 8;
    } else {
      if (offset + 7 > this.data.byteLength) this.reserve(7);
      const data = this.data;
      data[offset] = 0x42;
      data[offset + 1] = 0x58;
      data[offset + 2] = 1;
      data[offset + 3] = 0;
      data[offset + 4] = schemaVersion;
      data[offset + 5] = schemaVersion >>> 8;
      data[offset + 6] = mode;
      this.offset = offset + 7;
      this.varuint(fieldCount);
      offset = this.offset;
    }
    if (fieldCount > 0) this.writeKeysInline(keys, offset);
    else this.offset = offset;
  }

  /** Writes a 1-byte struct/array tag, field count, and UTF-8 field names in one batched pass. */
  writeStructAndKeys(tag: number, keys: readonly string[]): void {
    const fieldCount = keys.length;
    let offset = this.offset;
    if (fieldCount < 0x80) {
      if (offset + 2 > this.data.byteLength) this.reserve(2);
      const data = this.data;
      data[offset] = tag;
      data[offset + 1] = fieldCount;
      offset += 2;
    } else {
      this.tag(tag);
      this.varuint(fieldCount);
      offset = this.offset;
    }
    if (fieldCount > 0) this.writeKeysInline(keys, offset);
    else this.offset = offset;
  }

  private writeWideCount(countPos: number, hp: number, count: number): number {
    const size = varuintSize(count);
    const extra = size - 1;
    if (hp + extra > this.data.byteLength) {
      this.offset = hp;
      this.reserve(extra);
    }
    const data = this.data;
    data.copyWithin(countPos + size, countPos + 1, hp);
    let n = count;
    let cp = countPos;
    while (n >= 0x80) {
      data[cp++] = (n % 0x80) | 0x80;
      n = Math.floor(n / 0x80);
    }
    data[cp] = n;
    return hp + extra;
  }

  /**
   * Single-pass encoder for plain objects (`Object.prototype` or `null` proto).
   * Streams keys directly into this writer and tagged values into a per-depth
   * scratch writer, eliminating `Object.keys()` and `Object.values()` arrays.
   * Returns a non-zero 32-bit key-layout fingerprint for repetition detection.
   */
  private writePlainObjectBody( // NOSONAR: single-pass frame encoder
    countPos: number,
    startHp: number,
    value: Record<string, unknown>,
    depth: number,
    writeComplex: (value: unknown, writer: Writer, depth: number) => void,
  ): number {
    let pw = this.payloadWriter;
    if (pw === null) {
      pw = new Writer({ initialCapacity: Math.min(256, this.maxBytes), maxBytes: this.maxBytes });
      this.payloadWriter = pw;
    }
    let data = this.data;
    let cap = data.byteLength;
    let hp = startHp;
    let pdata = pw.data;
    let pcap = pdata.byteLength;
    let pp = 0;
    let count = 0;
    let hash = 0x811c9dc5;

    for (const key in value) {
      count++;
      const kl = key.length;
      hash = ((hash << 5) - hash + kl) | 0; // NOSONAR: 32-bit hash wrap
      if (kl < 48 && hp + 1 + kl <= cap) {
        let pos = hp + 1;
        let ascii = true;
        for (let j = 0; j < kl; j++) {
          const c = key.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
          if (c > 0x7f) { ascii = false; break; }
          data[pos++] = c;
          hash = ((hash << 5) - hash + c) | 0; // NOSONAR: 32-bit hash wrap
        }
        if (ascii) {
          data[hp] = kl;
          hp = pos;
        } else {
          for (let j = 0; j < kl; j++) hash = ((hash << 5) - hash + key.charCodeAt(j)) | 0; // NOSONAR: UTF-16 code-unit loop
          this.offset = hp;
          this.writeUtf8(key);
          hp = this.offset;
          data = this.data;
          cap = data.byteLength;
        }
      } else {
        for (let j = 0; j < kl; j++) hash = ((hash << 5) - hash + key.charCodeAt(j)) | 0; // NOSONAR: UTF-16 code-unit loop
        this.offset = hp;
        this.writeUtf8(key);
        hp = this.offset;
        data = this.data;
        cap = data.byteLength;
      }

      const v = value[key];
      const tv = typeof v;
      if (tv === 'string') {
        const s = v as string;
        const sl = s.length;
        if (sl < 48 && pp + 2 + sl <= pcap) {
          pdata[pp] = 6; // Tag.String
          let pos = pp + 2;
          let ascii = true;
          for (let j = 0; j < sl; j++) {
            const c = s.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
            if (c > 0x7f) { ascii = false; break; }
            pdata[pos++] = c;
          }
          if (ascii) {
            pdata[pp + 1] = sl;
            pp = pos;
            continue;
          }
        }
        pw.offset = pp;
        pw.tagUtf8(6, s);
        pp = pw.offset;
        pdata = pw.data;
        pcap = pdata.byteLength;
      } else if (tv === 'number') {
        const n = v as number;
        if ((n | 0) === n && (n !== 0 || 1 / n > 0)) { // NOSONAR: int32 range test fast path
          const zz = ((n << 1) ^ (n >> 31)) >>> 0;
          if (zz < 0x80 && pp + 2 <= pcap) {
            pdata[pp] = 4; // Tag.Integer
            pdata[pp + 1] = zz;
            pp += 2;
            continue;
          }
          if (zz < 0x4000 && pp + 3 <= pcap) {
            pdata[pp] = 4;
            pdata[pp + 1] = (zz & 0x7f) | 0x80;
            pdata[pp + 2] = zz >>> 7;
            pp += 3;
            continue;
          }
          if (zz < 0x200000 && pp + 4 <= pcap) {
            pdata[pp] = 4;
            pdata[pp + 1] = (zz & 0x7f) | 0x80;
            pdata[pp + 2] = ((zz >>> 7) & 0x7f) | 0x80;
            pdata[pp + 3] = zz >>> 14;
            pp += 4;
            continue;
          }
          pw.offset = pp;
          pw.tagVaruint(4, zz);
        } else if (!Number.isSafeInteger(n) || Object.is(n, -0)) {
          if (pp + 9 <= pcap) {
            pdata[pp] = 5; // Tag.Float
            (pw.view ?? pw.getView()).setFloat64(pp + 1, n, true);
            pp += 9;
            continue;
          }
          pw.offset = pp;
          pw.tagFloat64(5, n);
        } else {
          pw.offset = pp;
          writeComplex(n, pw, depth);
        }
        pp = pw.offset;
        pdata = pw.data;
        pcap = pdata.byteLength;
      } else if (tv === 'boolean') {
        if (pp >= pcap) { pw.offset = pp; pw.reserve(1); pdata = pw.data; pcap = pdata.byteLength; }
        pdata[pp++] = v ? 3 : 2;
      } else if (v === null) {
        if (pp >= pcap) { pw.offset = pp; pw.reserve(1); pdata = pw.data; pcap = pdata.byteLength; }
        pdata[pp++] = 1;
      } else if (tv === 'undefined') {
        if (pp >= pcap) { pw.offset = pp; pw.reserve(1); pdata = pw.data; pcap = pdata.byteLength; }
        pdata[pp++] = 0;
      } else {
        pw.offset = pp;
        writeComplex(v, pw, depth);
        pp = pw.offset;
        pdata = pw.data;
        pcap = pdata.byteLength;
      }
    }

    if (count < 0x80) {
      data[countPos] = count;
    } else {
      hp = this.writeWideCount(countPos, hp, count);
      data = this.data;
      cap = data.byteLength;
    }

    if (pp > 0) {
      if (hp + pp > cap) {
        this.offset = hp;
        this.reserve(pp);
        data = this.data;
      }
      if (pp <= 28) {
        for (let i = 0; i < pp; i++) data[hp + i] = pdata[i]!;
      } else {
        data.set(pdata.subarray(0, pp), hp);
      }
    }
    this.offset = hp + pp;
    if (pcap > 65536) this.payloadWriter = null;
    return ((hash ^ count) | 1);
  }

  /** Writes a complete v1 single-object frame for a plain object in one pass. */
  writeFrameObject(
    schemaVersion: number,
    mode: number,
    value: Record<string, unknown>,
    writeComplex: (value: unknown, writer: Writer, depth: number) => void,
  ): number {
    assertSchemaVersion(schemaVersion);
    const offset = this.offset;
    if (offset + 8 > this.data.byteLength) this.reserve(8);
    const data = this.data;
    data[offset] = 0x42; // 'B'
    data[offset + 1] = 0x58; // 'X'
    data[offset + 2] = 1; // FORMAT_VERSION
    data[offset + 3] = 0; // flags
    data[offset + 4] = schemaVersion;
    data[offset + 5] = schemaVersion >>> 8;
    data[offset + 6] = mode;
    return this.writePlainObjectBody(offset + 7, offset + 8, value, 0, writeComplex);
  }

  /** Writes a tagged nested plain object `[tag][fieldCount][keys][values]` in one pass. */
  writeStructObject(
    tag: number,
    value: Record<string, unknown>,
    depth: number,
    writeComplex: (value: unknown, writer: Writer, depth: number) => void,
  ): number {
    if (depth > 128) throw new BinaryCodecError('Maximum encode depth exceeded');
    const offset = this.offset;
    if (offset + 2 > this.data.byteLength) this.reserve(2);
    this.data[offset] = tag;
    return this.writePlainObjectBody(offset + 1, offset + 2, value, depth, writeComplex);
  }

  private finishNonAscii(value: string, index: number, lengthPos: number, pos: number, initialWidth: 1 | 2): void {
    const len = value.length;
    const maxRemaining = (len - index) * 3 + 1;
    if (maxRemaining > this.maxBytes - pos) {
      // Fall back to exact sizing when near maxBytes limit.
      this.offset = lengthPos;
      const encoded = utf8Encoder.encode(value);
      this.varuint(encoded.byteLength);
      this.bytes(encoded);
      return;
    }
    if (pos + maxRemaining > this.data.byteLength) this.reserve(maxRemaining);
    const data = this.data;
    const { written } = utf8Encoder.encodeInto(value.slice(index), data.subarray(pos));
    const totalBytes = index + written;
    if (initialWidth === 1) {
      if (totalBytes < 128) {
        data[lengthPos] = totalBytes;
        this.offset = pos + written;
      } else {
        data.copyWithin(lengthPos + 2, lengthPos + 1, lengthPos + 1 + totalBytes);
        data[lengthPos] = (totalBytes & 0x7f) | 0x80;
        data[lengthPos + 1] = totalBytes >>> 7;
        this.offset = lengthPos + 2 + totalBytes;
      }
      return;
    }
    if (totalBytes < 16384) {
      data[lengthPos] = (totalBytes & 0x7f) | 0x80;
      data[lengthPos + 1] = totalBytes >>> 7;
      this.offset = pos + written;
    } else {
      data.copyWithin(lengthPos + 3, lengthPos + 2, lengthPos + 2 + totalBytes);
      data[lengthPos] = (totalBytes & 0x7f) | 0x80;
      data[lengthPos + 1] = ((totalBytes >>> 7) & 0x7f) | 0x80;
      data[lengthPos + 2] = totalBytes >>> 14;
      this.offset = lengthPos + 3 + totalBytes;
    }
  }

  /** Writes a varuint byte length followed by UTF-8 bytes directly into the buffer. */
  writeUtf8(value: string): void { // NOSONAR: UTF-8 scanner/encoder state machine
    const len = value.length;
    if (len === 0) {
      this.u8(0);
      return;
    }
    if (len < 48) {
      const offset = this.offset;
      if (offset + 1 + len > this.data.byteLength) this.reserve(1 + len);
      const data = this.data;
      let pos = offset + 1;
      for (let i = 0; i < len; i++) {
        const code = value.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
        if (code > 0x7f) {
          this.offset = pos;
          this.finishNonAscii(value, i, offset, pos, 1);
          return;
        }
        data[pos++] = code;
      }
      data[offset] = len;
      this.offset = pos;
      return;
    }
    if (len < 128) {
      const maxSize = 1 + len * 3;
      if (maxSize <= this.maxBytes - this.offset) {
        const offset = this.offset;
        if (offset + maxSize > this.data.byteLength) this.reserve(maxSize);
        const data = this.data;
        const written = HAS_UTF8_WRITE
          ? this.getNodeBuf().utf8Write(value, offset + 1)
          : utf8Encoder.encodeInto(value, data.subarray(offset + 1)).written;
        if (written < 128) {
          data[offset] = written;
          this.offset = offset + 1 + written;
        } else {
          data.copyWithin(offset + 2, offset + 1, offset + 1 + written);
          data[offset] = (written & 0x7f) | 0x80;
          data[offset + 1] = written >>> 7;
          this.offset = offset + 2 + written;
        }
        return;
      }
    } else if (len < 5461) {
      // Since UTF-8 bytes >= UTF-16 length >= 128 and <= 5460 * 3 = 16380 < 16384,
      // the varuint byte-length is guaranteed to be exactly 2 bytes.
      const maxSize = 2 + len * 3;
      if (maxSize <= this.maxBytes - this.offset) {
        const offset = this.offset;
        if (offset + maxSize > this.data.byteLength) this.reserve(maxSize);
        const data = this.data;
        const written = HAS_UTF8_WRITE
          ? this.getNodeBuf().utf8Write(value, offset + 2)
          : utf8Encoder.encodeInto(value, data.subarray(offset + 2)).written;
        data[offset] = (written & 0x7f) | 0x80;
        data[offset + 1] = written >>> 7;
        this.offset = offset + 2 + written;
        return;
      }
    }
    // Large strings: size exactly, reserve the final frame space, then let
    // the native encoder write directly into the writer's backing buffer.
    // This avoids the temporary Uint8Array returned by encode().
    let byteLength = 0;
    for (let i = 0; i < len; i++) {
      const code = value.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
      if (code <= 0x7f) byteLength++;
      else if (code <= 0x7ff) byteLength += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = value.charCodeAt(i + 1); // NOSONAR: UTF-16 code-unit loop
        if (next >= 0xdc00 && next <= 0xdfff) {
          byteLength += 4;
          i++;
        } else byteLength += 3;
      } else byteLength += 3;
    }

    const prefixSize = varuintSize(byteLength);
    this.reserve(prefixSize + byteLength);
    this.varuint(byteLength);
    const offset = this.offset;
    const written = HAS_UTF8_WRITE
      ? this.getNodeBuf().utf8Write(value, offset)
      : utf8Encoder.encodeInto(value, this.data.subarray(offset)).written;
    if (written !== byteLength) throw new BinaryCodecError('UTF-8 byte length mismatch');
    this.offset = offset + written;
  }

  /** Unsigned LEB128, restricted to JavaScript's exact integer range. */
  varuint(value: number): void { // NOSONAR: aligned LEB128 fast paths
    let offset = this.offset;
    if ((value >>> 0) === value) {
      if (value < 0x80) {
        if (offset >= this.data.byteLength) this.reserve(1);
        this.data[offset] = value;
        this.offset = offset + 1;
        return;
      }
      if (value < 0x4000) {
        if (offset + 2 > this.data.byteLength) this.reserve(2);
        const data = this.data;
        data[offset] = (value & 0x7f) | 0x80;
        data[offset + 1] = value >>> 7;
        this.offset = offset + 2;
        return;
      }
      if (value < 0x200000) {
        if (offset + 3 > this.data.byteLength) this.reserve(3);
        const data = this.data;
        data[offset] = (value & 0x7f) | 0x80;
        data[offset + 1] = ((value >>> 7) & 0x7f) | 0x80;
        data[offset + 2] = value >>> 14;
        this.offset = offset + 3;
        return;
      }
      if (value < 0x10000000) {
        if (offset + 4 > this.data.byteLength) this.reserve(4);
        const data = this.data;
        data[offset] = (value & 0x7f) | 0x80;
        data[offset + 1] = ((value >>> 7) & 0x7f) | 0x80;
        data[offset + 2] = ((value >>> 14) & 0x7f) | 0x80;
        data[offset + 3] = value >>> 21;
        this.offset = offset + 4;
        return;
      }
      if (offset + 5 > this.data.byteLength) this.reserve(5);
      const data = this.data;
      data[offset] = (value & 0x7f) | 0x80;
      data[offset + 1] = ((value >>> 7) & 0x7f) | 0x80;
      data[offset + 2] = ((value >>> 14) & 0x7f) | 0x80;
      data[offset + 3] = ((value >>> 21) & 0x7f) | 0x80;
      data[offset + 4] = value >>> 28;
      this.offset = offset + 5;
      return;
    }
    if (!Number.isSafeInteger(value) || value < 0) throw new BinaryCodecError('Expected a non-negative safe integer');

    // Reserve the exact encoded width once instead of calling reserve() for
    // every continuation byte.
    this.reserve(varuintSize(value));
    let n = value;
    while (n >= 0x80) {
      this.data[offset++] = (n % 0x80) | 0x80;
      n = Math.floor(n / 0x80);
    }
    this.data[offset++] = n;
    this.offset = offset;
  }

  /** Unsigned LEB128 for an unsigned 64-bit integer. */
  varuintBigInt(value: bigint): void {
    if (value < 0n || value > MAX_U64) throw new BinaryCodecError('Expected an unsigned 64-bit bigint');
    let n = value;
    while (n >= 0x80n) {
      this.u8(Number(n & 0x7fn) | 0x80);
      n >>= 7n;
    }
    this.u8(Number(n));
  }

  /** @internal Invokes a compiled single-buffer encoder directly against this writer's backing array. */
  _writeRaw(
    value: Record<string, unknown>,
    fn: (row: Record<string, unknown>, buf: Uint8Array, pos: number, dv: DataView, limit: number, depth: number) => number,
  ): boolean {
    const next = fn(value, this.data, this.offset, this.getView(), this.data.byteLength, 0);
    if (next < 0) return false;
    this.offset = next;
    return true;
  }

  /** A zero-copy view of written bytes. Invalidated by a later growth/reset. */
  writtenBytes(): Uint8Array {
    return this.data.subarray(0, this.offset);
  }

  /** Return an exact-sized independent ArrayBuffer. */
  finish(): ArrayBuffer {
    const offset = this.offset;
    if (offset === 0) return new ArrayBuffer(0);
    if (offset <= 4096) {
      const out = new ArrayBuffer(offset);
      new Uint8Array(out).set(this.data.subarray(0, offset));
      return out;
    }
    return this.data.slice(0, offset).buffer;
  }

  /** Reset for reuse without releasing the current allocation. */
  reset(): void {
    this.offset = 0;
    if (this.payloadWriter !== null && this.payloadWriter.data.byteLength > 65536) {
      this.payloadWriter = null;
    }
  }
}
