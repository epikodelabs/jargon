import { describe, expect, it } from 'vitest';
import { decode, decodeMany, defineSchema, encode, encodeMany } from '../src/index.js';

type User = { id: number; name: string; active: boolean; extra?: unknown };
const schema = defineSchema<User>(['id', 'name', 'active']);

describe('binary object codec', () => {
  it('round-trips an object using an explicit schema', () => {
    const input: User = { id: 42, name: 'Alice', active: true };
    expect(decode<User>(encode(input, { schema }))).toEqual(input);
  });
  it('round-trips nested values and special primitives', () => {
    const input = { nil: null, missing: undefined, bigint: 12345678901234567890n, date: new Date(1234), list: [1, 'x', false], nested: { ok: true } };
    const output = decode(encode(input));
    expect(output).toEqual(input);
  });
  it('round-trips collections in tuple mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { schema }))).toEqual(input);
  });
  it('round-trips collections in column mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { schema, mode: 'columns' }))).toEqual(input);
  });
  it('supports empty collections with an explicit schema', () => {
    expect(decodeMany<User>(encodeMany([], { schema, mode: 'columns' }))).toEqual([]);
  });
  it('rejects truncated data', () => {
    const bytes = new Uint8Array(encode({ x: 1 }));
    expect(() => decode(bytes.subarray(0, bytes.length - 1))).toThrow();
  });

  it('keeps field names in every frame and validates the schema on decode', () => {
    const bytes = encode<User>({ id: 7, name: 'Ada', active: true }, { schema });
    expect(Buffer.from(bytes).includes(Buffer.from('name'))).toBe(true);
    expect(decode<User>(bytes)).toEqual({ id: 7, name: 'Ada', active: true });

    const other = defineSchema<User>(['id', 'name'], 1);
    expect(() => decode(bytes, { schema: other })).toThrow(/does not match/);
    const versioned = defineSchema<User>(['id', 'name', 'active'], 2);
    expect(() => decode(bytes, { schema: versioned })).toThrow(/does not match/);
  });

  it('round-trips repeated encodes with different schemas, versions and modes (header cache)', () => {
    const other = defineSchema<{ x: number; y: string }>(['x', 'y'], 3);
    for (let i = 0; i < 3; i++) {
      const a = encode<User>({ id: i, name: `n${i}`, active: i % 2 === 0 }, { schema });
      expect(Buffer.from(a).includes(Buffer.from('active'))).toBe(true);
      expect(decode<User>(a, { schema })).toEqual({ id: i, name: `n${i}`, active: i % 2 === 0 });
      const b = encode({ x: i, y: 'why' }, { schema: other, schemaVersion: 3 });
      expect(Buffer.from(b).includes(Buffer.from('y'))).toBe(true);
      expect(decode(b, { schema: other })).toEqual({ x: i, y: 'why' });
    }
  });

  describe('varint and zigzag boundaries', () => {
    const values = [
      0, 1, -1, 63, 64, -64, -65, 127, 128, -128, -129,
      2 ** 31 - 1, -(2 ** 31), 2 ** 32, -(2 ** 32),
      2 ** 52, -(2 ** 52), 2 ** 52 + 1, -(2 ** 52 + 1),
      Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER,
    ];
    for (const value of values) {
      it(`round-trips integer ${value}`, () => {
        const output = decode<{ n: number }>(encode({ n: value }));
        expect(output.n).toBe(value);
      });
    }
    it('round-trips bigints', () => {
      for (const value of [0n, 1n, -1n, 255n, -256n, 123456789012345678901234567890n, -(2n ** 200n)]) {
        expect(decode<{ n: bigint }>(encode({ n: value })).n).toBe(value);
      }
    });
    it('rejects oversized zigzag integers', () => {
      // Tag.Integer + varuint zigzag of 2^54 (decodes to 2^53, outside the safe range).
      const frame = new Uint8Array([0x42, 0x58, 1, 0, 1, 0, 0, 1, 1, 0x6e, 4, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x20]);
      expect(() => decode(frame)).toThrow(/safe integer/i);
    });
  });

  describe('strings', () => {
    it('round-trips unicode, empty, and long strings', () => {
      const input = {
        empty: '',
        ascii: 'hello world',
        unicode: 'héllo — 世界 🚀',
        emojiPair: '👩‍👩‍👧‍👦',
        long: 'x'.repeat(5000),
        longUnicode: 'ж'.repeat(3000),
        longMixed: `${'a'.repeat(4000)}—${'b'.repeat(4000)}`,
      };
      expect(decode(encode(input))).toEqual(input);
    });
  });

  describe('generated field access', () => {
    it('handles unusual field names', () => {
      const oddSchema = defineSchema<Record<string, unknown>>(['a"b', 'back\\slash', 'with space', 'ключ', 'line\nbreak', '__proto__']);
      const input: Record<string, unknown> = { 'a"b': 1, 'back\\slash': 'x', 'with space': true, 'ключ': [1, 2], 'line\nbreak': null };
      Object.defineProperty(input, '__proto__', { value: { nested: 1 }, enumerable: true, configurable: true, writable: true });
      const output = decode(encode(input, { schema: oddSchema }), { schema: oddSchema });
      expect(Object.keys(output)).toEqual(['a"b', 'back\\slash', 'with space', 'ключ', 'line\nbreak', '__proto__']);
      expect(output['a"b']).toBe(1);
      expect(output['__proto__']).toEqual({ nested: 1 });
      expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    });
    it('keeps decoded rows safe from prototype pollution', () => {
      // Hand-built tuples frame with schemaVersion 1 and a single "__proto__" field:
      // header, collection count 1, zigzag-integer tag (4) with value 3 (zigzag 6).
      const frame = new Uint8Array([
        0x42, 0x58, 1, 0, 1, 0, 1, 1, 9, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f,
        1, 4, 6,
      ]);
      const out = decodeMany<Record<string, unknown>>(frame, { schema: defineSchema<Record<string, unknown>>(['__proto__'], 1) });
      expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
      expect(Object.hasOwn(out[0]!, '__proto__')).toBe(true);
      expect(out[0]!['__proto__']).toBe(3);
    });
    it('round-trips collections with inferred fields when the first row is missing keys', () => {
      const input: Record<string, unknown>[] = [{ a: 1, b: 'x' }, { a: 2, b: undefined }];
      expect(decodeMany(encodeMany(input, { mode: 'columns' }))).toEqual(input);
    });
    it('rejects unknown header flags', () => {
      const bytes = new Uint8Array(encode({ x: 1 }));
      bytes[3] = 0x02;
      expect(() => decode(bytes)).toThrow(/header flags/);
    });
  });
});
