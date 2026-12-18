/// <reference types="jasmine" />

import {
  BinaryCodecError,
  decode,
  decodeMany,
  decodeFast,
  decodeFastMany,
  defaultDecodeLimits,
  encode,
  encodeMany,
  encodeFast,
  encodeFastMany,
} from '../src/index.js';

describe('boundary values and limits', () => {
  it('enforces string byte-length boundaries', () => {
    for (const value of ['a'.repeat(65535), 'é'.repeat(32767) + 'a', '😀'.repeat(16383) + 'abc']) {
      const bytes = new TextEncoder().encode(value).byteLength;
      expect(bytes).toBeLessThanOrEqual(65535);
      expect(decode<{ s: string }>(encode({ s: value })).s).toBe(value);
    }
    expect(() => encode({ s: 'a'.repeat(65536) })).toThrowError(/uint16/);
    expect(() => encode({ s: 'é'.repeat(32768) })).toThrowError(/uint16/);
    expect(() => encode({ s: '😀'.repeat(16384) })).toThrowError(/uint16/);
    expect(() => encode({ s: 'a'.repeat(655535) })).toThrowError(/uint16/);
  });

  it('enforces BigInt magnitude boundaries', () => {
    const max = (1n << (65535n * 8n)) - 1n;
    expect(max.toString(16).length).toBe(65535 * 2);
    expect(decode<{ v: bigint }>(encode({ v: max })).v).toBe(max);
    expect(decode<{ v: bigint }>(encode({ v: -max })).v).toBe(-max);
    expect(() => encode({ v: 1n << (65535n * 8n) })).toThrowError(/uint16/);
    expect(() => encode({ v: -(1n << (65535n * 8n)) })).toThrowError(/uint16/);
  });

  it('enforces object field-count boundaries', () => {
    const maxFields: Record<string, number> = {};
    for (let i = 0; i < 4096; i++) maxFields[`f${i}`] = i;
    const decoded = decode<Record<string, number>>(encode(maxFields));
    expect(Object.keys(decoded)).toHaveSize(4096);
    expect(decoded.f4095).toBe(4095);

    const tooMany = { ...maxFields, overflow: 1 };
    expect(() => encode(tooMany)).toThrowError(/maxFields/);
    expect(() => encodeFast(tooMany)).toThrowError(/maxFields/);
  });

  it('enforces collection and typed-array item boundaries', () => {
    expect(() => encode({ a: new Array(1_000_001).fill(0) })).toThrowError(/limit/);
    expect(() => encodeFast({ a: new Array(1_000_001).fill(0) })).toThrowError(/limit/);
    expect(() => encode({ t: new Uint8Array(1_000_001) })).toThrowError(/limit/);
    expect(() => encode({ t: new Float64Array(1_000_001) })).toThrowError(/limit/);
    const oneMillion = decode<{ t: Uint8Array }>(encode({ t: new Uint8Array(1_000_000) })).t;
    expect(oneMillion).toHaveSize(1_000_000);
    expect(() => decodeFastMany(new Uint8Array([0, 0x40, 0x42, 0x0f, 0x00])))
      .toThrowError(/remaining input/i);
  });

  it('enforces encode/decode depth boundaries', () => {
    const buildAlternating = (levels: number): unknown => {
      let value: unknown = 1;
      for (let i = levels - 1; i >= 0; i--) value = i % 2 === 0 ? { v: value } : [value];
      return value;
    };
    const within = decodeFast(encodeFast({ root: buildAlternating(300) })) as { root: unknown };
    expect(within.root).toBeDefined();
    expect(() => encode({ root: buildAlternating(600) })).toThrowError(/Maximum encode depth exceeded/);

    const nested = encode({ a: { b: { c: 1 } } });
    expect(() => decode(nested, { limits: { maxDepth: 0 } })).toThrowError(/maxDepth/);
    expect(() => decode(nested, { limits: { maxDepth: 1 } })).toThrowError(/maxDepth/);
    expect(decode(nested, { limits: { maxDepth: 4 } })).toEqual({ a: { b: { c: 1 } } });
  });

  it('enforces decode-limit boundaries', () => {
    expect(defaultDecodeLimits).toEqual({
      maxBytes: 64 * 1024 * 1024,
      maxDepth: 128,
      maxCollectionLength: 1_000_000,
      maxStringBytes: 16 * 1024 * 1024,
      maxFields: 4096,
    });
    const bytes = encode({ s: 'abc', a: [1, 2] });
    expect(decode(bytes, { limits: { maxBytes: bytes.byteLength } })).toEqual({ s: 'abc', a: [1, 2] });
    expect(() => decode(bytes, { limits: { maxBytes: bytes.byteLength - 1 } })).toThrowError(/maxBytes/);
    expect(() => decode(bytes, { limits: { maxStringBytes: 2 } })).toThrowError(/maxStringBytes|too long/i);
    expect(() => decode(bytes, { limits: { maxCollectionLength: 1 } })).toThrowError(/limit/i);
    expect(() => decode(bytes, { limits: { maxFields: 1 } })).toThrowError(/maxFields/);
    expect(() => decode(bytes, { limits: { maxDepth: Number.NaN } })).toThrowError(BinaryCodecError);
    expect(() => decodeMany(encodeMany([{ a: 1 }]), { limits: { maxBytes: Number.POSITIVE_INFINITY } }))
      .toThrowError(BinaryCodecError);
  });
});
