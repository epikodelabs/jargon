import { BinaryCodecError } from './errors.js';

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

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


/**
 * Bounds-checked reader over an existing byte range. Reads are little-endian;
 * `bytes()` returns a zero-copy view, while `copyBytes()` makes an owned copy.
 */
export class Reader {
  private readonly view: DataView;
  private offset = 0;
  private readonly startOffset: number;

  constructor(
    readonly data: Uint8Array,
    readonly limits: DecodeLimits = defaultDecodeLimits,
    start = 0,
    end = data.byteLength,
  ) {
    if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0) throw new BinaryCodecError('Invalid maxBytes limit');
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > data.byteLength) {
      throw new BinaryCodecError('Invalid reader range');
    }
    if (end - start > limits.maxBytes) throw new BinaryCodecError('Input exceeds maxBytes');
    this.offset = start;
    this.startOffset = start;
    this.endOffset = end;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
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

  u8(): number { this.need(1); return this.data[this.offset++]!; }

  u16(): number {
    this.need(2);
    const n = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return n;
  }

  u32(): number {
    this.need(4);
    const n = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return n;
  }

  i32(): number {
    this.need(4);
    const n = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return n;
  }

  f32(): number {
    this.need(4);
    const n = this.view.getFloat32(this.offset, true);
    this.offset += 4;
    return n;
  }

  f64(): number {
    this.need(8);
    const n = this.view.getFloat64(this.offset, true);
    this.offset += 8;
    return n;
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
      result = new Uint32Array(length);
      for (let i = 0; i < length; i++) result[i] = this.view.getUint32(this.offset + i * 4, true);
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
      result = new Int32Array(length);
      for (let i = 0; i < length; i++) result[i] = this.view.getInt32(this.offset + i * 4, true);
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
      result = new Float32Array(length);
      for (let i = 0; i < length; i++) result[i] = this.view.getFloat32(this.offset + i * 4, true);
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
      result = new Float64Array(length);
      for (let i = 0; i < length; i++) result[i] = this.view.getFloat64(this.offset + i * 8, true);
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
    this.need(length);
    const result = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return result;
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
    let value = 0;
    let multiplier = 1;
    for (let i = 0; i < 8; i++) {
      if (this.offset >= this.endOffset) throw new BinaryCodecError('Truncated input');
      const byte = this.data[this.offset++]!;
      const payload = byte & 0x7f;
      if (i === 7 && payload > 0x0f) throw new BinaryCodecError('Varint exceeds safe integer range');
      value += payload * multiplier;
      if ((byte & 0x80) === 0) {
        if (i > 0 && payload === 0) throw new BinaryCodecError('Non-canonical varint');
        return value;
      }
      multiplier *= 0x80;
    }
    throw new BinaryCodecError('Varint exceeds safe integer range');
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
