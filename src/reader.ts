import { BinaryCodecError } from './errors.js';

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

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
// 2^(7 * i) for the first seven varint byte positions (up to 49 bits, always exact).
const POW2_7: readonly number[] = [1, 128, 16384, 2097152, 268435456, 34359738368, 4398046511104];

export class Reader {
  private readonly view: DataView;
  private offset = 0;
  constructor(readonly data: Uint8Array, readonly limits: DecodeLimits = defaultDecodeLimits) {
    if (data.byteLength > limits.maxBytes) throw new BinaryCodecError('Input exceeds maxBytes');
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  get remaining(): number { return this.data.byteLength - this.offset; }
  private truncated(): never { throw new BinaryCodecError('Truncated input'); }
  u8(): number {
    const offset = this.offset;
    if (offset >= this.data.byteLength) this.truncated();
    this.offset = offset + 1;
    return this.data[offset]!;
  }
  u16(): number {
    const offset = this.offset;
    if (offset + 2 > this.data.byteLength) this.truncated();
    this.offset = offset + 2;
    return this.view.getUint16(offset, true);
  }
  u32(): number {
    const offset = this.offset;
    if (offset + 4 > this.data.byteLength) this.truncated();
    this.offset = offset + 4;
    return this.view.getUint32(offset, true);
  }
  f64(): number {
    const offset = this.offset;
    if (offset + 8 > this.data.byteLength) this.truncated();
    this.offset = offset + 8;
    return this.view.getFloat64(offset, true);
  }
  bytes(length: number): Uint8Array {
    const offset = this.offset;
    if (length < 0 || offset + length > this.data.byteLength) this.truncated();
    this.offset = offset + length;
    return this.data.subarray(offset, offset + length);
  }
  varuint(): number {
    const data = this.data;
    const start = this.offset;
    const byteLength = data.byteLength;
    let value = 0;
    for (let i = 0; i < 7; i++) {
      const position = start + i;
      if (position >= byteLength) this.truncated();
      const byte = data[position]!;
      value += (byte & 0x7f) * POW2_7[i]!;
      if (byte < 0x80) { this.offset = position + 1; return value; }
    }
    // Eight or more bytes: fall back to bigint arithmetic from the start.
    const big = this.varuintBigInt();
    if (big > MAX_SAFE_BIGINT) throw new BinaryCodecError('Varint exceeds safe integer range');
    return Number(big);
  }
  /** Reads a zig-zag encoded signed integer without bigint allocation on the common path. */
  zigzagInt(): number {
    const data = this.data;
    const start = this.offset;
    const byteLength = data.byteLength;
    let value = 0;
    for (let i = 0; i < 7; i++) {
      const position = start + i;
      if (position >= byteLength) this.truncated();
      const byte = data[position]!;
      value += (byte & 0x7f) * POW2_7[i]!;
      if (byte < 0x80) {
        this.offset = position + 1;
        return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
      }
    }
    const big = this.varuintBigInt();
    const integer = big % 2n === 0n ? big / 2n : -((big + 1n) / 2n);
    const number = Number(integer);
    if (!Number.isSafeInteger(number)) throw new BinaryCodecError('Decoded integer exceeds safe integer range');
    return number;
  }
  varuintBigInt(): bigint {
    let value = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = this.u8();
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
      shift += 7n;
    }
    throw new BinaryCodecError('Invalid or oversized varint');
  }
  assertFinished(): void { if (this.remaining !== 0) throw new BinaryCodecError('Unexpected trailing bytes'); }
}
