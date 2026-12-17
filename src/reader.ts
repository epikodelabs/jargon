import { BinaryCodecError } from './errors.js';

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const f64ScratchBuf = new ArrayBuffer(8);
const f64ScratchU8 = new Uint8Array(f64ScratchBuf);
const f64ScratchF64 = new Float64Array(f64ScratchBuf);
const f64ScratchDv = new DataView(f64ScratchBuf);

export interface DecodeLimits {
  maxBytes: number;
  maxDepth: number;
  maxCollectionLength: number;
  maxStringBytes: number;
  maxFields: number;
}

export const defaultDecodeLimits: DecodeLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDepth: 128,
  maxCollectionLength: 1_000_000,
  maxStringBytes: 16 * 1024 * 1024,
  maxFields: 4096,
};

const DECODE_LIMIT_NAMES: readonly (keyof DecodeLimits)[] = [
  'maxBytes', 'maxDepth', 'maxCollectionLength', 'maxStringBytes', 'maxFields',
];

export function validateDecodeLimits(limits: DecodeLimits): void {
  for (const name of DECODE_LIMIT_NAMES) {
    const value = limits[name];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BinaryCodecError(`Invalid ${name} limit`);
    }
  }
}


const ASCII_CHARS = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i));

function decodeUtf8Fallback(data: Uint8Array, offset: number, end: number, invalidMessage: string): string {
  try { return utf8Decoder.decode(data.subarray(offset, end)); }
  catch { throw new BinaryCodecError(invalidMessage); }
}

function decodeShortAscii(data: Uint8Array, offset: number, length: number): string | null {
  switch (length) {
    case 1: { const b0 = data[offset]!; return b0 < 0x80 ? ASCII_CHARS[b0]! : null; }
    case 2: { const b0 = data[offset]!, b1 = data[offset + 1]!; return ((b0 | b1) & 0x80) === 0 ? String.fromCharCode(b0, b1) : null; }
    case 3: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!; return ((b0 | b1 | b2) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2) : null; }
    case 4: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!; return ((b0 | b1 | b2 | b3) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3) : null; }
    case 5: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!; return ((b0 | b1 | b2 | b3 | b4) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4) : null; }
    case 6: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!; return ((b0 | b1 | b2 | b3 | b4 | b5) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5) : null; }
    case 7: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6) : null; }
    case 8: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7) : null; }
    case 9: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8) : null; }
    case 10: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9) : null; }
    case 11: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10) : null; }
    case 12: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!, b11 = data[offset + 11]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11) : null; }
    case 13: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!, b11 = data[offset + 11]!, b12 = data[offset + 12]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11 | b12) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12) : null; }
    case 14: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!, b11 = data[offset + 11]!, b12 = data[offset + 12]!, b13 = data[offset + 13]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11 | b12 | b13) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13) : null; }
    case 15: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!, b11 = data[offset + 11]!, b12 = data[offset + 12]!, b13 = data[offset + 13]!, b14 = data[offset + 14]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11 | b12 | b13 | b14) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13, b14) : null; }
    case 16: { const b0 = data[offset]!, b1 = data[offset + 1]!, b2 = data[offset + 2]!, b3 = data[offset + 3]!, b4 = data[offset + 4]!, b5 = data[offset + 5]!, b6 = data[offset + 6]!, b7 = data[offset + 7]!, b8 = data[offset + 8]!, b9 = data[offset + 9]!, b10 = data[offset + 10]!, b11 = data[offset + 11]!, b12 = data[offset + 12]!, b13 = data[offset + 13]!, b14 = data[offset + 14]!, b15 = data[offset + 15]!; return ((b0 | b1 | b2 | b3 | b4 | b5 | b6 | b7 | b8 | b9 | b10 | b11 | b12 | b13 | b14 | b15) & 0x80) === 0 ? String.fromCharCode(b0, b1, b2, b3, b4, b5, b6, b7, b8, b9, b10, b11, b12, b13, b14, b15) : null; }
    default: return null;
  }
}

interface KeyCacheEntry {
  bytes: Uint8Array;
  key: string;
}

const KEY_CACHE_SIZE = 256;
const KEY_CACHE_MASK = KEY_CACHE_SIZE - 1;
const keyCache = new Array<KeyCacheEntry | undefined>(KEY_CACHE_SIZE);

/**
 * Bounds-checked reader over an existing byte range. Reads are little-endian;
 * `bytes()` returns a zero-copy view, while `copyBytes()` makes an owned copy.
 */
export class Reader {
  private view: DataView | null = null;
  private offset = 0;
  private readonly startOffset: number;

  constructor(
    readonly data: Uint8Array,
    readonly limits: DecodeLimits = defaultDecodeLimits,
    start = 0,
    end = data.byteLength,
  ) {
    validateDecodeLimits(limits);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > data.byteLength) {
      throw new BinaryCodecError('Invalid reader range');
    }
    if (end - start > limits.maxBytes) throw new BinaryCodecError('Input exceeds maxBytes');
    this.offset = start;
    this.startOffset = start;
    this.endOffset = end;
  }

  private getView(): DataView {
    return this.view ??= new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
  }

  private readonly endOffset: number;
  get position(): number { return this.offset - this.startOffset; }
  get remaining(): number { return this.endOffset - this.offset; }
  get consumed(): number { return this.offset - this.startOffset; }

  private need(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) {
      throw new BinaryCodecError('Truncated input');
    }
  }

  skip(size: number): void { this.need(size); this.offset += size; }

  u8(): number {
    const offset = this.offset;
    if (offset >= this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 1;
    return this.data[offset]!;
  }

  u16(): number {
    const offset = this.offset;
    if (offset + 2 > this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 2;
    return this.data[offset]! | (this.data[offset + 1]! << 8);
  }

  u32(): number {
    const offset = this.offset;
    if (offset + 4 > this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 4;
    const data = this.data;
    return (data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24)) >>> 0;
  }

  i32(): number {
    const offset = this.offset;
    if (offset + 4 > this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 4;
    const data = this.data;
    return data[offset]! | (data[offset + 1]! << 8) | (data[offset + 2]! << 16) | (data[offset + 3]! << 24);
  }

  f32(): number {
    const offset = this.offset;
    if (offset + 4 > this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 4;
    return this.getView().getFloat32(offset, true);
  }

  f64(): number {
    const offset = this.offset;
    if (offset + 8 > this.endOffset) throw new BinaryCodecError('Truncated input');
    this.offset = offset + 8;
    if (this.view !== null || this.endOffset - this.startOffset >= 512) {
      return this.getView().getFloat64(offset, true);
    }
    const data = this.data;
    f64ScratchU8[0] = data[offset]!;
    f64ScratchU8[1] = data[offset + 1]!;
    f64ScratchU8[2] = data[offset + 2]!;
    f64ScratchU8[3] = data[offset + 3]!;
    f64ScratchU8[4] = data[offset + 4]!;
    f64ScratchU8[5] = data[offset + 5]!;
    f64ScratchU8[6] = data[offset + 6]!;
    f64ScratchU8[7] = data[offset + 7]!;
    return HOST_LITTLE_ENDIAN ? f64ScratchF64[0]! : f64ScratchDv.getFloat64(0, true);
  }

  /**
   * Read a little-endian Uint32Array. Returns a zero-copy view when the input
   * is aligned and the host is little-endian; otherwise returns an owned copy.
   */
  u32Array(length: number): Uint32Array {
    const byteLength = this.arrayByteLength(length, 4);
    this.need(byteLength);
    const absolute = this.data.byteOffset + this.offset;
    let result: Uint32Array;
    if (HOST_LITTLE_ENDIAN && absolute % 4 === 0) {
      result = new Uint32Array(this.data.buffer, absolute, length);
    } else {
      const view = this.getView();
      result = new Uint32Array(length);
      for (let i = 0; i < length; i++) result[i] = view.getUint32(this.offset + i * 4, true);
    }
    this.offset += byteLength;
    return result;
  }

  /** Read an Int32Array; see u32Array() for view/copy semantics. */
  i32Array(length: number): Int32Array {
    const byteLength = this.arrayByteLength(length, 4);
    this.need(byteLength);
    const absolute = this.data.byteOffset + this.offset;
    let result: Int32Array;
    if (HOST_LITTLE_ENDIAN && absolute % 4 === 0) {
      result = new Int32Array(this.data.buffer, absolute, length);
    } else {
      const view = this.getView();
      result = new Int32Array(length);
      for (let i = 0; i < length; i++) result[i] = view.getInt32(this.offset + i * 4, true);
    }
    this.offset += byteLength;
    return result;
  }

  /** Read a Float32Array; see u32Array() for view/copy semantics. */
  f32Array(length: number): Float32Array {
    const byteLength = this.arrayByteLength(length, 4);
    this.need(byteLength);
    const absolute = this.data.byteOffset + this.offset;
    let result: Float32Array;
    if (HOST_LITTLE_ENDIAN && absolute % 4 === 0) {
      result = new Float32Array(this.data.buffer, absolute, length);
    } else {
      const view = this.getView();
      result = new Float32Array(length);
      for (let i = 0; i < length; i++) result[i] = view.getFloat32(this.offset + i * 4, true);
    }
    this.offset += byteLength;
    return result;
  }

  /** Read a Float64Array; see u32Array() for view/copy semantics. */
  f64Array(length: number): Float64Array {
    const byteLength = this.arrayByteLength(length, 8);
    this.need(byteLength);
    const absolute = this.data.byteOffset + this.offset;
    let result: Float64Array;
    if (HOST_LITTLE_ENDIAN && absolute % 8 === 0) {
      result = new Float64Array(this.data.buffer, absolute, length);
    } else {
      const view = this.getView();
      result = new Float64Array(length);
      for (let i = 0; i < length; i++) result[i] = view.getFloat64(this.offset + i * 8, true);
    }
    this.offset += byteLength;
    return result;
  }

  private arrayByteLength(length: number, bytesPerElement: number): number {
    if (!Number.isSafeInteger(length) || length < 0 || length > Math.floor(Number.MAX_SAFE_INTEGER / bytesPerElement)) {
      throw new BinaryCodecError('Invalid typed-array length');
    }
    return length * bytesPerElement;
  }

  /** Zero-copy byte view into the original input. */
  bytes(length: number): Uint8Array {
    const offset = this.offset;
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > this.endOffset) {
      throw new BinaryCodecError('Truncated input');
    }
    this.offset = offset + length;
    return this.data.subarray(offset, offset + length);
  }

  /** Zero-copy view of the next `length` bytes without advancing the cursor. */
  peekBytes(length: number): Uint8Array {
    const offset = this.offset;
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > this.endOffset) {
      throw new BinaryCodecError('Truncated input');
    }
    return this.data.subarray(offset, offset + length);
  }

  /**
   * Reads a varuint byte length followed by UTF-8 bytes and decodes the string.
   * Short ASCII payloads are decoded inline; longer payloads use native TextDecoder.
   */
  readUtf8String(tooLongMessage: string, invalidMessage: string): string {
    const length = this.varuint();
    if (length > this.limits.maxStringBytes) throw new BinaryCodecError(tooLongMessage);
    if (length === 0) return '';
    const offset = this.offset;
    const end = offset + length;
    if (end > this.endOffset) throw new BinaryCodecError('Truncated input');
    const data = this.data;
    this.offset = end;
    if (length <= 16) {
      const ascii = decodeShortAscii(data, offset, length);
      if (ascii !== null) return ascii;
      return decodeUtf8Fallback(data, offset, end, invalidMessage);
    }
    if (length <= 32) {
      let result = '';
      for (let i = offset; i < end; i++) {
        const byte = data[i]!;
        if (byte >= 0x80) return decodeUtf8Fallback(data, offset, end, invalidMessage);
        result += ASCII_CHARS[byte]!;
      }
      return result;
    }
    return decodeUtf8Fallback(data, offset, end, invalidMessage);
  }

  /**
   * Reads an object key string, interning repeated short ASCII keys in a
   * bounded direct-mapped cache to avoid repeated decoding and allocation.
   */
  readKeyString(tooLongMessage: string, invalidMessage: string): string {
    const length = this.varuint();
    if (length > this.limits.maxStringBytes) throw new BinaryCodecError(tooLongMessage);
    if (length === 0) return '';
    const offset = this.offset;
    const end = offset + length;
    if (end > this.endOffset) throw new BinaryCodecError('Truncated input');
    const data = this.data;
    this.offset = end;

    if (length <= 32) {
      let hash = length;
      let ascii = true;
      for (let i = offset; i < end; i++) {
        const byte = data[i]!;
        if (byte >= 0x80) { ascii = false; break; }
        hash = ((hash * 31) + byte) | 0;
      }
      if (ascii) {
        const slot = hash & KEY_CACHE_MASK;
        const entry = keyCache[slot];
        if (entry !== undefined && entry.bytes.length === length) {
          let match = true;
          for (let i = 0; i < length; i++) {
            if (entry.bytes[i] !== data[offset + i]) { match = false; break; }
          }
          if (match) return entry.key;
        }
        let key = '';
        for (let i = offset; i < end; i++) key += ASCII_CHARS[data[i]!]!;
        keyCache[slot] = { bytes: data.slice(offset, end), key };
        return key;
      }
    }

    try { return utf8Decoder.decode(data.subarray(offset, end)); }
    catch { throw new BinaryCodecError(invalidMessage); }
  }

  /** True when the next bytes equal `expected`; does not advance the cursor. */
  matchesNext(expected: Uint8Array): boolean {
    const length = expected.length;
    const offset = this.offset;
    if (offset + length > this.endOffset) return false;
    const data = this.data;
    for (let i = 0; i < length; i++) if (data[offset + i] !== expected[i]) return false;
    return true;
  }

  /** Zero-copy view of bytes at `position` (relative to the reader start) without moving the cursor. */
  viewAt(position: number, length: number): Uint8Array {
    if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 ||
        position + length > this.endOffset - this.startOffset) {
      throw new BinaryCodecError('Invalid reader range');
    }
    const start = this.startOffset + position;
    return this.data.subarray(start, start + length);
  }

  /** Owned copy for values that must outlive or be independent of the frame. */
  copyBytes(length: number): Uint8Array { return this.bytes(length).slice(); }

  /** Create a bounded child reader and advance this reader by its full range. */
  subReader(length: number): Reader {
    this.need(length);
    const start = this.offset;
    this.offset += length;
    return new Reader(this.data, this.limits, start, start + length);
  }

  /**
   * Fast unsigned LEB128 path for JavaScript safe integers. Avoids BigInt
   * allocation/conversion on the common length/count path.
   */
  varuint(): number {
    let offset = this.offset;
    const end = this.endOffset;
    if (offset >= end) throw new BinaryCodecError('Truncated input');
    const first = this.data[offset++]!;
    if (first < 0x80) {
      this.offset = offset;
      return first;
    }
    let value = first & 0x7f;
    let multiplier = 0x80;
    for (let i = 1; i < 8; i++) {
      if (offset >= end) throw new BinaryCodecError('Truncated input');
      const byte = this.data[offset++]!;
      const payload = byte & 0x7f;
      if (i === 7 && payload > 0x0f) throw new BinaryCodecError('Varint exceeds safe integer range');
      value += payload * multiplier;
      if ((byte & 0x80) === 0) {
        if (payload === 0) throw new BinaryCodecError('Non-canonical varint');
        this.offset = offset;
        return value;
      }
      multiplier *= 0x80;
    }
    throw new BinaryCodecError('Varint exceeds safe integer range');
  }

  /**
   * Reads a zig-zag encoded safe integer. One- and two-byte values take fast
   * bitwise paths; wider values decode with Number arithmetic or fall back to BigInt.
   */
  zigzagInt(): number {
    const data = this.data;
    let offset = this.offset;
    const end = this.endOffset;
    if (offset >= end) throw new BinaryCodecError('Truncated input');
    const b0 = data[offset++]!;
    if (b0 < 0x80) {
      this.offset = offset;
      return (b0 >>> 1) ^ -(b0 & 1);
    }
    if (offset >= end) throw new BinaryCodecError('Truncated input');
    const b1 = data[offset++]!;
    if (b1 < 0x80) {
      if (b1 === 0) throw new BinaryCodecError('Non-canonical varint');
      this.offset = offset;
      const zz = (b0 & 0x7f) | (b1 << 7);
      return (zz >>> 1) ^ -(zz & 1);
    }
    if (offset >= end) throw new BinaryCodecError('Truncated input');
    const b2 = data[offset++]!;
    if (b2 < 0x80) {
      if (b2 === 0) throw new BinaryCodecError('Non-canonical varint');
      this.offset = offset;
      const zz = (b0 & 0x7f) | ((b1 & 0x7f) << 7) | (b2 << 14);
      return (zz >>> 1) ^ -(zz & 1);
    }
    let value = (b0 & 0x7f) + (b1 & 0x7f) * 0x80 + (b2 & 0x7f) * 0x4000;
    let multiplier = 0x200000;
    for (let i = 3; i < 7; i++) {
      if (offset >= end) throw new BinaryCodecError('Truncated input');
      const byte = data[offset++]!;
      const payload = byte & 0x7f;
      value += payload * multiplier;
      if ((byte & 0x80) === 0) {
        if (payload === 0) throw new BinaryCodecError('Non-canonical varint');
        this.offset = offset;
        return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
      }
      multiplier *= 0x80;
    }
    const n = this.varuintBigInt();
    const integer = n % 2n === 0n ? n / 2n : -((n + 1n) / 2n);
    const number = Number(integer);
    if (!Number.isSafeInteger(number)) throw new BinaryCodecError('Decoded integer exceeds safe integer range');
    return number;
  }

  /**
   * Canonical unsigned 64-bit LEB128. Rejects overlong and >64-bit encodings,
   * preventing alternate encodings and oversized integer inputs.
   */
  varuintBigInt(): bigint {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = this.u8();
      const payload = byte & 0x7f;
      if (i === 9 && payload > 1) throw new BinaryCodecError('Varint exceeds unsigned 64-bit range');
      value |= BigInt(payload) << BigInt(i * 7);
      if ((byte & 0x80) === 0) {
        if (i > 0 && payload === 0) throw new BinaryCodecError('Non-canonical varint');
        return value;
      }
    }
    throw new BinaryCodecError('Invalid or oversized varint');
  }

  /** Check a decoded count before allocating an array or object collection. */
  collectionLength(value: number, minimumBytesPerItem = 1): number {
    if (!Number.isSafeInteger(value) || value < 0 || value > this.limits.maxCollectionLength) {
      throw new BinaryCodecError('Collection length exceeds limit');
    }
    if (!Number.isSafeInteger(minimumBytesPerItem) || minimumBytesPerItem < 1) {
      throw new BinaryCodecError('Invalid minimum item size');
    }
    // Every item must consume at least this many bytes. Prevents tiny frames
    // from triggering large eager allocations based on attacker-controlled counts.
    if (value > Math.floor(this.remaining / minimumBytesPerItem)) {
      throw new BinaryCodecError('Collection length exceeds remaining input');
    }
    return value;
  }

  assertFinished(): void {
    if (this.remaining !== 0) throw new BinaryCodecError('Unexpected trailing bytes');
  }
}
