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
export class Writer {
  private data: Uint8Array;
  private view: DataView;
  private offset = 0;
  private readonly maxBytes: number;

  constructor(options: WriterOptions = {}) {
    const initial = options.initialCapacity ?? DEFAULT_CAPACITY;
    const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(initial) || initial < 0) throw new BinaryCodecError('Invalid initialCapacity');
    if (!Number.isSafeInteger(max) || max < 0) throw new BinaryCodecError('Invalid maxBytes');
    if (initial > max) throw new BinaryCodecError('initialCapacity exceeds maxBytes');
    this.maxBytes = max;
    this.data = new Uint8Array(initial);
    this.view = new DataView(this.data.buffer);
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

    const next = new Uint8Array(capacity);
    next.set(this.data.subarray(0, this.offset));
    this.data = next;
    this.view = new DataView(next.buffer);
  }

  u8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new BinaryCodecError('u8 out of range');
    this.reserve(1);
    this.data[this.offset++] = value;
  }

  u16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new BinaryCodecError('u16 out of range');
    this.reserve(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
  }

  u32(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new BinaryCodecError('u32 out of range');
    this.reserve(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
  }

  i32(value: number): void {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw new BinaryCodecError('i32 out of range');
    this.reserve(4);
    this.view.setInt32(this.offset, value, true);
    this.offset += 4;
  }

  f32(value: number): void {
    this.reserve(4);
    this.view.setFloat32(this.offset, value, true);
    this.offset += 4;
  }

  f64(value: number): void {
    this.reserve(8);
    this.view.setFloat64(this.offset, value, true);
    this.offset += 8;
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
      for (let i = 0; i < values.length; i++) this.view.setUint32(this.offset + i * 4, values[i]!, true);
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
      for (let i = 0; i < values.length; i++) this.view.setInt32(this.offset + i * 4, values[i]!, true);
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
      for (let i = 0; i < values.length; i++) this.view.setFloat32(this.offset + i * 4, values[i]!, true);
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
      for (let i = 0; i < values.length; i++) this.view.setFloat64(this.offset + i * 8, values[i]!, true);
    }
    this.offset += byteLength;
  }

  /** Writes bytes without taking ownership of or retaining the source view. */
  bytes(value: Uint8Array): void {
    this.reserve(value.byteLength);
    this.data.set(value, this.offset);
    this.offset += value.byteLength;
  }

  /** Writes a byte range without first creating a subarray. */
  bytesFrom(source: Uint8Array, start = 0, end = source.byteLength): void {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > source.byteLength) {
      throw new BinaryCodecError('Invalid source byte range');
    }
    const length = end - start;
    this.reserve(length);
    this.data.set(source.subarray(start, end), this.offset);
    this.offset += length;
  }

  /** Unsigned LEB128, restricted to JavaScript's exact integer range. */
  varuint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new BinaryCodecError('Expected a non-negative safe integer');

    // Reserve the exact encoded width once instead of calling reserve() for
    // every continuation byte.
    this.reserve(varuintSize(value));

    // One- and two-byte lengths/counts dominate ordinary object frames.
    if (value < 0x80) {
      this.data[this.offset++] = value;
      return;
    }
    if (value < 0x4000) {
      this.data[this.offset++] = (value & 0x7f) | 0x80;
      this.data[this.offset++] = value >>> 7;
      return;
    }

    let n = value;
    let offset = this.offset;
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

  /** A zero-copy view of written bytes. Invalidated by a later growth/reset. */
  writtenBytes(): Uint8Array {
    return this.data.subarray(0, this.offset);
  }

  /** Return an exact-sized independent ArrayBuffer. */
  finish(): ArrayBuffer {
    return this.data.slice(0, this.offset).buffer;
  }

  /** Reset for reuse without releasing the current allocation. */
  reset(): void { this.offset = 0; }
}
