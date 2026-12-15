/// <reference types="jasmine" />
import { BinaryCodecError } from '../src/errors.js';
import { Reader } from '../src/reader.js';
import { Writer } from '../src/writer.js';

describe('Writer / Reader', () => {
  it('round-trips little-endian primitives and varints', () => {
    const writer = new Writer();
    writer.u8(255); writer.u16(0x1234); writer.u32(0x12345678);
    writer.i32(-123); writer.f32(1.5); writer.f64(-Math.PI);
    writer.varuint(0); writer.varuint(127); writer.varuint(128); writer.varuint(Number.MAX_SAFE_INTEGER);
    writer.varuintBigInt(0xffff_ffff_ffff_ffffn);
    const reader = new Reader(new Uint8Array(writer.finish()));
    expect(reader.u8()).toBe(255);
    expect(reader.u16()).toBe(0x1234);
    expect(reader.u32()).toBe(0x12345678);
    expect(reader.i32()).toBe(-123);
    expect(reader.f32()).toBe(1.5);
    expect(reader.f64()).toBe(-Math.PI);
    expect(reader.varuint()).toBe(0);
    expect(reader.varuint()).toBe(127);
    expect(reader.varuint()).toBe(128);
    expect(reader.varuint()).toBe(Number.MAX_SAFE_INTEGER);
    expect(reader.varuintBigInt()).toBe(0xffff_ffff_ffff_ffffn);
    reader.assertFinished();
  });

  it('rejects out-of-range writes and maxBytes overflow', () => {
    expect(() => new Writer({ maxBytes: 1 }).bytes(new Uint8Array(2))).toThrowError(BinaryCodecError);
    expect(() => new Writer().u8(256)).toThrowError(BinaryCodecError);
    expect(() => new Writer().u16(-1)).toThrowError(BinaryCodecError);
  });

  it('rejects truncated and non-canonical varints', () => {
    expect(() => new Reader(new Uint8Array([0x80])).varuint()).toThrowError('Truncated input');
    expect(() => new Reader(new Uint8Array([0x80, 0x00])).varuint()).toThrowError('Non-canonical varint');
    expect(() => new Reader(new Uint8Array(10).fill(0xff)).varuintBigInt()).toThrowError();
  });

  it('supports bounded sub-readers and zero-copy byte views', () => {
    const input = new Uint8Array([9, 1, 2, 3, 8]);
    const reader = new Reader(input);
    expect(reader.u8()).toBe(9);
    const child = reader.subReader(3);
    const view = child.bytes(3);
    view[0] = 7;
    child.assertFinished();
    expect(input[1]).toBe(7);
    expect(reader.u8()).toBe(8);
    reader.assertFinished();
  });


  it('round-trips canonical varuint boundaries and rejects malformed encodings', () => {
    const values = [0, 1, 127, 128, 16_383, 16_384, 2_097_151, 2_097_152,
      268_435_455, 268_435_456, 34_359_738_367, 34_359_738_368,
      4_398_046_511_103, 4_398_046_511_104, 562_949_953_421_311,
      562_949_953_421_312, Number.MAX_SAFE_INTEGER];
    const writer = new Writer();
    for (const value of values) writer.varuint(value);
    const reader = new Reader(new Uint8Array(writer.finish()));
    for (const value of values) expect(reader.varuint()).toBe(value);
    reader.assertFinished();

    for (const malformed of [[0x80, 0x00], [0x81, 0x00],
      [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x10],
      [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]]) {
      expect(() => new Reader(new Uint8Array(malformed)).varuint()).toThrowError(BinaryCodecError);
    }
  });

  it('bulk-encodes and reads numeric typed arrays in little-endian order', () => {
    const u32 = Uint32Array.from([0, 1, 0x12345678, 0xffff_ffff]);
    const i32 = Int32Array.from([-1, 0, -123456, 0x7fff_ffff]);
    const f32 = Float32Array.from([0, -1.5, Math.PI, Infinity]);
    const f64 = Float64Array.from([0, -Math.PI, Number.MAX_VALUE, NaN]);
    const writer = new Writer();
    writer.u32Array(u32);
    writer.i32Array(i32);
    writer.f32Array(f32);
    writer.f64Array(f64);
    const bytes = new Uint8Array(writer.finish());
    const reader = new Reader(bytes);
    expect([...reader.u32Array(u32.length)]).toEqual([...u32]);
    expect([...reader.i32Array(i32.length)]).toEqual([...i32]);
    const actualF32 = [...reader.f32Array(f32.length)];
    f32.forEach((value, i) => expect(actualF32[i]).toBe(value));
    const actualF64 = [...reader.f64Array(f64.length)];
    f64.forEach((value, i) => {
      if (Number.isNaN(value)) expect(Number.isNaN(actualF64[i])).toBe(true);
      else expect(actualF64[i]).toBe(value);
    });
    reader.assertFinished();
  });

  it('copies bulk-array input and gives finish() independent ownership', () => {
    const source = new Uint32Array([10, 20]);
    const writer = new Writer({ initialCapacity: 8 });
    writer.u32Array(source);
    source[0] = 999;
    const finished = writer.finish();
    const finishedView = new Uint32Array(finished);
    expect([...finishedView]).toEqual([10, 20]);

    writer.reset();
    writer.u32(7);
    expect([...finishedView]).toEqual([10, 20]);
  });

  it('uses zero-copy typed-array reads when aligned and safe copies when unaligned', () => {
    const source = new Uint32Array([11, 22, 33]);
    const writer = new Writer({ initialCapacity: 32 });
    writer.u32Array(source);
    const bytes = new Uint8Array(writer.finish());
    const alignedReader = new Reader(bytes);
    const view = alignedReader.u32Array(3);
    view[0] = 99;
    expect(new DataView(bytes.buffer).getUint32(0, true)).toBe(99);

    const unaligned = new Uint8Array(bytes.length + 1);
    unaligned.set(bytes, 1);
    const unalignedReader = new Reader(unaligned, undefined, 1);
    const copy = unalignedReader.u32Array(3);
    copy[0] = 77;
    expect(new DataView(unaligned.buffer).getUint32(1, true)).toBe(99);
  });

  it('reuses its allocation after reset', () => {
    const writer = new Writer({ initialCapacity: 32 });
    writer.bytes(new Uint8Array([1, 2, 3]));
    const capacity = writer.capacity;
    writer.reset();
    writer.u8(4);
    expect(writer.capacity).toBe(capacity);
    expect([...writer.writtenBytes()]).toEqual([4]);
  });
});
