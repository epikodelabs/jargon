import { BinaryCodecError } from './errors.js';

export class Writer {
  private data = new Uint8Array(256);
  private view = new DataView(this.data.buffer);
  private offset = 0;

  get length(): number { return this.offset; }
  get capacity(): number { return this.data.length; }

  private grow(required: number): void {
    if (!Number.isSafeInteger(required)) throw new BinaryCodecError('Encoded value is too large');
    let capacity = this.data.length;
    while (capacity < required) capacity = Math.min(Number.MAX_SAFE_INTEGER, capacity * 2);
    const next = new Uint8Array(capacity);
    next.set(this.data.subarray(0, this.offset));
    this.data = next;
    this.view = new DataView(next.buffer);
  }

  /** Resets the write position so the instance can be reused. */
  reset(): void { this.offset = 0; }

  u8(value: number): void {
    const offset = this.offset;
    if (offset >= this.data.length) this.grow(offset + 1);
    this.data[offset] = value;
    this.offset = offset + 1;
  }
  u16(value: number): void {
    const offset = this.offset;
    if (offset + 2 > this.data.length) this.grow(offset + 2);
    this.view.setUint16(offset, value, true);
    this.offset = offset + 2;
  }
  u32(value: number): void {
    const offset = this.offset;
    if (offset + 4 > this.data.length) this.grow(offset + 4);
    this.view.setUint32(offset, value, true);
    this.offset = offset + 4;
  }
  f64(value: number): void {
    const offset = this.offset;
    if (offset + 8 > this.data.length) this.grow(offset + 8);
    this.view.setFloat64(offset, value, true);
    this.offset = offset + 8;
  }
  bytes(value: Uint8Array): void {
    const length = value.byteLength;
    const offset = this.offset;
    const required = offset + length;
    if (required > this.data.length) this.grow(required);
    this.data.set(value, offset);
    this.offset = required;
  }
  varuint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new BinaryCodecError('Expected a non-negative safe integer');
    const offset = this.offset;
    // A safe integer needs at most 8 varint bytes (53 bits / 7 bits per byte).
    if (offset + 8 > this.data.length) this.grow(offset + 8);
    const data = this.data;
    let position = offset;
    if (value <= 0xffffffff) {
      while (value >= 0x80) { data[position++] = (value & 0x7f) | 0x80; value >>>= 7; }
    } else {
      // Dividing by a power of two is exact for integers within the safe range.
      while (value >= 128) { const remainder = value % 128; data[position++] = remainder | 0x80; value = (value - remainder) / 128; }
    }
    data[position++] = value;
    this.offset = position;
  }
  varuintBigInt(value: bigint): void {
    if (value < 0n) throw new BinaryCodecError('Expected a non-negative bigint');
    let n = value;
    while (n >= 0x80n) { this.u8(Number(n & 0x7fn) | 0x80); n >>= 7n; }
    this.u8(Number(n));
  }
  /** Writes a safe integer as a zig-zag varint. */
  zigzagInt(value: number): void {
    if (value >= -4503599627370496 && value < 4503599627370496) {
      this.varuint(value >= 0 ? value * 2 : -value * 2 - 1);
      return;
    }
    const integer = BigInt(value);
    this.varuintBigInt(integer >= 0n ? integer * 2n : (-integer * 2n) - 1n);
  }
  finish(): ArrayBuffer { return this.data.slice(0, this.offset).buffer; }
}

const writerPool: Writer[] = [];
const MAX_POOLED_CAPACITY = 1 << 20;

export function acquireWriter(): Writer {
  return writerPool.pop() ?? new Writer();
}

export function releaseWriter(writer: Writer): void {
  writer.reset();
  if (writerPool.length < 8 && writer.capacity <= MAX_POOLED_CAPACITY) writerPool.push(writer);
}
