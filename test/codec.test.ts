/// <reference types="jasmine" />

const testEncoder = new TextEncoder();

function toBytes(value: ArrayBuffer | Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function indexOfBytes(haystack: ArrayBuffer | Uint8Array, needle: string, from = 0): number {
  const bytes = toBytes(haystack);
  const pattern = testEncoder.encode(needle);
  outer: for (let i = from; i + pattern.length <= bytes.length; i++) {
    for (let j = 0; j < pattern.length; j++) {
      if (bytes[i + j] !== pattern[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function containsBytes(haystack: ArrayBuffer | Uint8Array, needle: string): boolean {
  return indexOfBytes(haystack, needle) !== -1;
}
import { decode, decodeMany, defineSchema, encode, encodeMany, type ObjectSchema } from '../src/index.js';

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
    expect(() => decode(bytes.subarray(0, bytes.length - 1))).toThrowError();
  });

  it('keeps field names in every frame and validates the schema on decode', () => {
    const bytes = encode<User>({ id: 7, name: 'Ada', active: true }, { schema });
    expect(containsBytes(bytes, 'name')).toBe(true);
    expect(decode<User>(bytes)).toEqual({ id: 7, name: 'Ada', active: true });

    const other = defineSchema<User>(['id', 'name'], 1);
    expect(() => decode(bytes, { schema: other })).toThrowError(/does not match/);
    const versioned = defineSchema<User>(['id', 'name', 'active'], 2);
    expect(() => decode(bytes, { schema: versioned })).toThrowError(/does not match/);
  });

  it('round-trips repeated encodes with different schemas, versions and modes (header cache)', () => {
    const other = defineSchema<{ x: number; y: string }>(['x', 'y'], 3);
    for (let i = 0; i < 3; i++) {
      const a = encode<User>({ id: i, name: `n${i}`, active: i % 2 === 0 }, { schema });
      expect(containsBytes(a, 'active')).toBe(true);
      expect(decode<User>(a, { schema })).toEqual({ id: i, name: `n${i}`, active: i % 2 === 0 });
      const b = encode({ x: i, y: 'why' }, { schema: other, schemaVersion: 3 });
      expect(containsBytes(b, 'y')).toBe(true);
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
      expect(() => decode(frame)).toThrowError(/safe integer/i);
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
      expect(() => decode(bytes)).toThrowError(/header flags/);
    });
  });

  describe('Phase 3 extensions', () => {
    it('supports omitFieldNames with a shared schema and rejects mismatches', () => {
      const input: User = { id: 42, name: 'Alice', active: true };
      const fullBytes = encode(input, { schema });
      const compactBytes = encode(input, { schema, omitFieldNames: true });
      expect(compactBytes.byteLength).toBeLessThan(fullBytes.byteLength);
      expect(containsBytes(compactBytes, 'active')).toBe(false);
      expect(decode<User>(compactBytes, { schema })).toEqual(input);

      expect(() => encode(input, { omitFieldNames: true })).toThrowError(/requires an explicit schema/);
      expect(() => decode(compactBytes)).toThrowError(/without a schema/);
      const wrongFields = defineSchema<{ id: number; title: string; active: boolean }>(['id', 'title', 'active']);
      expect(() => decode(compactBytes, { schema: wrongFields })).toThrowError(/does not match/);
      const wrongVersion = defineSchema<User>(['id', 'name', 'active'], 2);
      expect(() => decode(compactBytes, { schema: wrongVersion })).toThrowError(/does not match/);
    });

    it('round-trips homogeneous and mixed columns in TypedColumns mode', () => {
      const rows = Array.from({ length: 13 }, (_, i) => ({
        id: i - 5,
        flag: i % 2 === 0,
        score: i === 3 ? NaN : i === 4 ? Infinity : i * 1.25,
        label: i % 3 === 0 ? `item-${i}` : `café-${i}`,
        created: new Date(1_700_000_000_000 + i * 1000),
        mixed: i % 2 === 0 ? i : `s-${i}`,
      }));
      const colSchema = defineSchema(['id', 'flag', 'score', 'label', 'created', 'mixed']);
      const bytes = encodeMany(rows, { schema: colSchema, mode: 'columns', omitFieldNames: true });
      const out = decodeMany(bytes, { schema: colSchema });
      expect(out.length).toBe(rows.length);
      for (let i = 0; i < rows.length; i++) {
        expect(out[i]!.id).toBe(rows[i]!.id);
        expect(out[i]!.flag).toBe(rows[i]!.flag);
        if (Number.isNaN(rows[i]!.score)) expect(Number.isNaN(out[i]!.score as number)).toBe(true);
        else expect(out[i]!.score).toBe(rows[i]!.score);
        expect(out[i]!.label).toBe(rows[i]!.label);
        expect(out[i]!.created).toEqual(rows[i]!.created);
        expect(out[i]!.mixed).toBe(rows[i]!.mixed);
      }
    });

    it('round-trips large float64 numeric arrays via Tag.Float64Array', () => {
      const samples = Array.from({ length: 32 }, (_, i) => (i === 5 ? NaN : i === 6 ? -Infinity : Math.sin(i * 0.25)));
      const out = decode<{ samples: number[] }>(encode({ samples }));
      expect(Array.isArray(out.samples)).toBe(true);
      expect(out.samples.length).toBe(samples.length);
      for (let i = 0; i < samples.length; i++) {
        if (Number.isNaN(samples[i])) expect(Number.isNaN(out.samples[i])).toBe(true);
        else expect(out.samples[i]).toBe(samples[i]);
      }
    });

    it('supports zero-copy encodeTo and encodeManyTo with reusable Writer', async () => {
      const { encodeTo, encodeManyTo, Writer } = await import('../src/index.js');
      const writer = new Writer();
      const input: User = { id: 9, name: 'Grace', active: true };
      const view = encodeTo(input, writer, { schema });
      expect(decode<User>(view, { schema })).toEqual(input);

      writer.reset();
      const list: User[] = [
        { id: 1, name: 'A', active: true },
        { id: 2, name: 'B', active: false },
        { id: 3, name: 'C', active: true },
        { id: 4, name: 'D', active: false },
      ];
      const colView = encodeManyTo(list, writer, { schema, mode: 'columns' });
      expect(decodeMany<User>(colView, { schema })).toEqual(list);
    });

    it('encodes recursive [header][data] structs and homogeneous arrays by default with heterogeneous fallback', () => {
      const payload = {
        ints: [1, -2, 300, 4096],
        flags: [true, false, true, true, false, false, true, false, true],
        labels: ['alpha', 'beta', 'gamma'],
        routes: [
          { path: '/a', methods: ['GET'], auth: { required: true, roles: ['admin'] } },
          { path: '/b', methods: ['POST', 'PUT'], auth: { required: false, roles: ['user'] } },
          { path: '/c', methods: ['DELETE'], auth: { required: true, roles: ['admin', 'ops'] } },
        ],
        customMixed: [
          { type: 'stdout', color: false },
          { type: 'file', path: '/var/log/app.log', rotate: { keep: 7 } },
          'raw-entry',
          42,
        ],
      };

      const bytes = encode(payload);
      // "methods" appears only once in the payload for all 3 homogeneous route structs.
      const firstIdx = indexOfBytes(bytes, 'methods');
      expect(firstIdx).toBeGreaterThan(-1);
      expect(indexOfBytes(bytes, 'methods', firstIdx + 1)).toBe(-1);

      expect(decode(bytes)).toEqual(payload);
    });

    it('enforces maxDepth across recursive structs and struct arrays', () => {
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 140; i++) deep = { child: deep };
      expect(() => encode(deep)).toThrowError(/depth/i);
    });
  });

  describe('regressions', () => {
    it('preserves leading BOM characters in string values and field names', () => {
      const payload = {
        '\uFEFFkey': '\uFEFFvalue',
        nested: { '\uFEFFnested': '\uFEFFx' },
        rows: [{ '\uFEFFfield': '\uFEFFrow' }],
      };
      expect(decode(encode(payload))).toEqual(payload);
    });

    it('preserves negative zero in scalars, arrays, and typed columns', () => {
      const payload = { scalar: -0, list: [1, -0], mixed: [-0, 1.5] };
      const out = decode<{ scalar: number; list: number[]; mixed: number[] }>(encode(payload));
      expect(Object.is(out.scalar, -0)).toBe(true);
      expect(Object.is(out.list[1], -0)).toBe(true);
      expect(Object.is(out.mixed[0], -0)).toBe(true);

      const rows = Array.from({ length: 5 }, (_, i) => ({ id: i, score: i === 1 ? -0 : i }));
      const colSchema = defineSchema(['id', 'score']);
      const colOut = decodeMany<{ id: number; score: number }>(
        encodeMany(rows, { schema: colSchema, mode: 'columns' }),
        { schema: colSchema },
      );
      expect(Object.is(colOut[1]!.score, -0)).toBe(true);
    });

    it('enforces decode limits even when header caches were warmed', () => {
      const bytes = encode({ aa: 1, bb: 2, cc: 3 });
      decode(bytes);
      expect(() => decode(bytes, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => decode(bytes, { limits: { maxCollectionLength: 2 } })).toThrowError(/limit/i);
      expect(() => decode(bytes, { limits: { maxStringBytes: 1 } })).toThrowError(/too long/i);

      const nested = encode({ o: { aa: 1, bb: 2, cc: 3 } });
      decode(nested);
      expect(() => decode(nested, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => decode(nested, { limits: { maxCollectionLength: 2 } })).toThrowError(/limit/i);
      expect(() => decode(nested, { limits: { maxStringBytes: 1 } })).toThrowError(/maxStringBytes/);

      const structArray = encode({ r: [{ aa: 1, bb: 2, cc: 3 }, { aa: 4, bb: 5, cc: 6 }] });
      decode(structArray);
      expect(() => decode(structArray, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => decode(structArray, { limits: { maxStringBytes: 1 } })).toThrowError(/maxStringBytes/);
    });

    it('validates schemaVersion before using the header write cache', () => {
      expect(() => encode({ a: 1 }, { schemaVersion: 1.5 })).toThrowError(/uint16/);
      expect(() => encode({ a: 1 }, { schemaVersion: Number.NaN })).toThrowError(/uint16/);

      const mutableSchema = { fields: ['a'], version: 0 };
      encode({ a: 1 }, { schema: mutableSchema as unknown as ObjectSchema<{ a: number }>, omitFieldNames: true });
      mutableSchema.version = 0.5;
      expect(() => encode({ a: 2 }, { schema: mutableSchema as unknown as ObjectSchema<{ a: number }> })).toThrowError(/uint16/);
    });

    it('rejects bigints that exceed the decoder limit at encode time', () => {
      expect(() => encode({ n: 2n ** 8200n })).toThrowError(/BigInt is too large/);
      const largest = 1n << 8191n;
      expect(decode<{ n: bigint }>(encode({ n: largest })).n).toBe(largest);
    });
  });
});
