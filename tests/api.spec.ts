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
import { decode, decodeMany, decodeFast, decodeFastMany, encode, encodeTo, encodeMany, encodeFast, encodeFastMany, Writer } from '../src/index.js';

type User = { id: number; name: string; active: boolean; extra?: unknown };

describe('binary object codec', () => {
  it('uses the field-header format and interoperates with fast APIs', () => {
    const value = { id: 7, name: 'Ada', active: true };
    const bytes = encode(value);
    expect(bytes[0]).toBe(2); // T_I32
    expect(containsBytes(bytes, 'name')).toBe(true);
    expect(decodeFast(bytes)).toEqual(value);
    expect(decode(encodeFast(value))).toEqual(value);

    const rows = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    const frame = encodeMany(rows);
    expect(decodeFastMany(new Uint8Array(frame))).toEqual(rows);
    expect(decodeMany(encodeFastMany(rows))).toEqual(rows);
  });
  it('round-trips nested values and arrays', () => {
    const input = { numbers: [NaN, Infinity, -Infinity, -0], list: [1, 'x', false], nested: { ok: true, text: 'héllo' } };
    const output = decode<typeof input>(encode(input));
    expect(output.list).toEqual(input.list);
    expect(output.nested).toEqual(input.nested);
    expect(Number.isNaN(output.numbers[0]!)).toBe(true);
    expect(output.numbers[1]).toBe(Infinity);
    expect(output.numbers[2]).toBe(-Infinity);
    expect(Object.is(output.numbers[3], -0)).toBe(true);
  });
  it('round-trips collections in tuple mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { mode: 'tuples' }))).toEqual(input);
  });
  it('round-trips collections in column mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { mode: 'columns' }))).toEqual(input);
  });
  it('supports empty collections in column mode', () => {
    expect(decodeMany<User>(encodeMany([], { mode: 'columns' }))).toEqual([]);
  });
  it('rejects truncated data', () => {
    const bytes = new Uint8Array(encode({ x: 1 }));
    expect(() => decode(bytes.subarray(0, bytes.length - 1))).toThrowError();
  });

  it('keeps field names in every frame', () => {
    const bytes = encode<User>({ id: 7, name: 'Ada', active: true });
    expect(containsBytes(bytes, 'name')).toBe(true);
    expect(decode<User>(bytes)).toEqual({ id: 7, name: 'Ada', active: true });
  });

  it('keeps encoded views stable after later encodes rotate the output slab', () => {
    const first = encode({ id: 1, name: 'first', active: true });
    const second = encode({ id: 2, name: 'second', active: false });
    for (let i = 0; i < 300; i++) encode({ id: i, name: `row-${i}`, active: i % 2 === 0 });
    expect(decode(first)).toEqual({ id: 1, name: 'first', active: true });
    expect(decode(second)).toEqual({ id: 2, name: 'second', active: false });
  });

  it('round-trips repeated encodes with different shapes and modes (header cache)', () => {
    for (let i = 0; i < 3; i++) {
      const a = encode<User>({ id: i, name: `n${i}`, active: i % 2 === 0 });
      expect(containsBytes(a, 'active')).toBe(true);
      expect(decode<User>(a)).toEqual({ id: i, name: `n${i}`, active: i % 2 === 0 });
      const b = encode({ x: i, y: 'why' });
      expect(containsBytes(b, 'y')).toBe(true);
      expect(decode(b)).toEqual({ x: i, y: 'why' });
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
    it('round-trips null, undefined, BigInt, and symbol values', () => {
      const local = Symbol('local');
      const input = {
        nil: null,
        missing: undefined,
        big: 2n ** 8200n,
        negative: -123456789012345678901234567890n,
        global: Symbol.for('global'),
        wellKnown: Symbol.iterator,
        local,
      };
      const output = decode<typeof input>(encode(input));
      expect(output.nil).toBeNull();
      expect(Object.hasOwn(output, 'missing')).toBe(true);
      expect(output.missing).toBeUndefined();
      expect(output.big).toBe(input.big);
      expect(output.negative).toBe(input.negative);
      expect(output.global).toBe(Symbol.for('global'));
      expect(output.wellKnown).toBe(Symbol.iterator);
      expect(output.local.description).toBe('local');
    });
    it('round-trips Date, Map, Set, and typed arrays', () => {
      const date = new Date('2026-12-17T12:34:56.789Z');
      const input = {
        date,
        map: new Map<unknown, unknown>([[1, 'one'], ['d', date], [2n, [1, 2]]]),
        set: new Set<unknown>([1, 'two', null, 3n]),
        bytes: new Uint16Array([1, 258, 65535]),
        float: new Float64Array([Math.PI, -0, 1e300]),
        big: new BigInt64Array([-9223372036854775808n, 9223372036854775807n]),
      };
      const output = decode<typeof input>(encode(input));
      expect(output.date).toBeInstanceOf(Date);
      expect(output.date.getTime()).toBe(date.getTime());
      expect(output.map).toBeInstanceOf(Map);
      expect(output.map.get(1)).toBe('one');
      expect((output.map.get('d') as Date).getTime()).toBe(date.getTime());
      expect(output.map.get(2n)).toEqual([1, 2]);
      expect(output.set).toBeInstanceOf(Set);
      expect([...output.set]).toEqual([1, 'two', null, 3n]);
      expect(output.bytes).toBeInstanceOf(Uint16Array);
      expect([...output.bytes]).toEqual([1, 258, 65535]);
      expect(output.float).toBeInstanceOf(Float64Array);
      expect(Object.is(output.float[1], -0)).toBe(true);
      expect(output.float[0]).toBe(Math.PI);
      expect(output.big).toBeInstanceOf(BigInt64Array);
      expect(output.big[0]).toBe(-9223372036854775808n);
      expect(output.big[1]).toBe(9223372036854775807n);
    });
    it('rejects unsupported function values', () => {
      expect(() => encode({ n: () => 1 })).toThrowError(/Unsupported value type/);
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
      const input: Record<string, unknown> = { 'a"b': 1, 'back\\slash': 'x', 'with space': true, 'ключ': [1, 2], 'line\nbreak': false };
      Object.defineProperty(input, '__proto__', { value: { nested: 1 }, enumerable: true, configurable: true, writable: true });
      const output = decode(encode(input));
      expect(Object.keys(output)).toEqual(['a"b', 'back\\slash', 'with space', 'ключ', 'line\nbreak', '__proto__']);
      expect(output['a"b']).toBe(1);
      expect(output['__proto__']).toEqual({ nested: 1 });
      expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    });
    it('keeps decoded rows safe from prototype pollution', () => {
      // Fast many frame: header [I32]["__proto__"][0][0], count 1, int32 value 3.
      const frame = new Uint8Array([
        2, 0x5f, 0x5f, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x5f, 0x5f, 0, 0,
        1, 0, 0, 0,
        3, 0, 0, 0,
      ]);
      const out = decodeMany<Record<string, unknown>>(frame);
      expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
      expect(Object.hasOwn(out[0]!, '__proto__')).toBe(true);
      expect(out[0]!['__proto__']).toBe(3);
    });
    it('round-trips collections with inferred fields when the first row is missing keys', () => {
      const input: Record<string, unknown>[] = [{ a: 1, b: 'x' }, { a: 2 }];
      expect(decodeMany(encodeMany(input, { mode: 'columns' }))).toEqual(input);
    });
    it('rejects unknown header field types', () => {
      expect(() => decode(new Uint8Array([15, 0x61, 0, 0]))).toThrowError(/Unknown field type/);
    });
  });

  describe('Phase 3 extensions', () => {
    it('rejects omitFieldNames because the field-header format always carries field names', () => {
      const input: User = { id: 42, name: 'Alice', active: true };
      expect(() => encode(input, { omitFieldNames: true })).toThrowError(/not supported/);
    });

    it('round-trips homogeneous and mixed columns in TypedColumns mode', () => {
      const rows = Array.from({ length: 13 }, (_, i) => ({
        id: i - 5,
        flag: i % 2 === 0,
        score: i === 3 ? NaN : i === 4 ? Infinity : i * 1.25,
        label: i % 3 === 0 ? `item-${i}` : `café-${i}`,
        mixed: i % 2 === 0 ? i : `s-${i}`,
      }));
      const bytes = encodeMany(rows, { mode: 'columns' });
      const out = decodeMany(bytes);
      expect(out).toHaveSize(rows.length);
      for (let i = 0; i < rows.length; i++) {
        expect(out[i]!.id).toBe(rows[i]!.id);
        expect(out[i]!.flag).toBe(rows[i]!.flag);
        if (Number.isNaN(rows[i]!.score)) expect(Number.isNaN(out[i]!.score as number)).toBe(true);
        else expect(out[i]!.score).toBe(rows[i]!.score);
        expect(out[i]!.label).toBe(rows[i]!.label);
        expect(out[i]!.mixed).toBe(rows[i]!.mixed);
      }
    });

    it('round-trips large float64 numeric arrays via Tag.Float64Array', () => {
      const samples = Array.from({ length: 32 }, (_, i) => (i === 5 ? NaN : i === 6 ? -Infinity : Math.sin(i * 0.25)));
      const out = decode<{ samples: number[] }>(encode({ samples }));
      expect(Array.isArray(out.samples)).toBe(true);
      expect(out.samples).toHaveSize(samples.length);
      for (let i = 0; i < samples.length; i++) {
        if (Number.isNaN(samples[i])) expect(Number.isNaN(out.samples[i])).toBe(true);
        else expect(out.samples[i]).toBe(samples[i]);
      }
    });

    it('supports zero-copy encodeTo and encodeManyTo with reusable Writer', async () => {
      const { encodeTo, encodeManyTo, Writer } = await import('../src/index.js');
      const writer = new Writer();
      const input: User = { id: 9, name: 'Grace', active: true };
      const view = encodeTo(input, writer);
      expect(decode<User>(view)).toEqual(input);

      writer.reset();
      const list: User[] = [
        { id: 1, name: 'A', active: true },
        { id: 2, name: 'B', active: false },
        { id: 3, name: 'C', active: true },
        { id: 4, name: 'D', active: false },
      ];
      const colView = encodeManyTo(list, writer, { mode: 'columns' });
      expect(decodeMany<User>(colView)).toEqual(list);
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
      const colOut = decodeMany<{ id: number; score: number }>(
        encodeMany(rows, { mode: 'columns' }),
      );
      expect(Object.is(colOut[1]!.score, -0)).toBe(true);
    });

    it('enforces encode limits even when shape caches were warmed', () => {
      const flat = { aa: 1, bb: 2, cc: 3 };
      encode(flat);
      expect(() => encode(flat, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => encode(flat, { limits: { maxCollectionLength: 2 } })).toThrowError(/limit/i);
      expect(() => encode(flat, { limits: { maxStringBytes: 1 } })).toThrowError(/too long/i);

      const nested = { o: { aa: 1, bb: 2, cc: 3 } };
      encode(nested);
      expect(() => encode(nested, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => encode(nested, { limits: { maxCollectionLength: 2 } })).toThrowError(/limit/i);
      expect(() => encode(nested, { limits: { maxStringBytes: 1 } })).toThrowError(/maxStringBytes/);

      const structArray = { r: [{ aa: 1, bb: 2, cc: 3 }, { aa: 4, bb: 5, cc: 6 }] };
      encode(structArray);
      expect(() => encode(structArray, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(() => encode(structArray, { limits: { maxStringBytes: 1 } })).toThrowError(/maxStringBytes/);

      const writer = new Writer();
      expect(() => encodeTo(flat, writer, { limits: { maxFields: 2 } })).toThrowError(/maxFields/);
      expect(writer.length).toBe(0);
    });

    it('rejects unsupported function values consistently', () => {
      expect(() => encode({ n: () => 1 })).toThrowError(/Unsupported value type/);
    });
  });
});
