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
import { decode, decodeFast, encode, encodeFast } from '../src/index.js';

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
    const frame = encodeFast(rows);
    expect(decodeFast<Record<string, unknown>[]>(frame)).toEqual(rows);
    expect(decodeFast<Record<string, unknown>[]>(encodeFast(rows))).toEqual(rows);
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
  it('deep-clones supported values without sharing references', () => {
    const source = {
      nested: { list: [1, 2] },
      map: new Map([['k', { v: 1 }]]),
      set: new Set([1, 2]),
      date: new Date(123),
      bytes: new Uint8Array([1, 2, 3]),
      big: 123n,
    };
    const clone = decode<typeof source>(encode(source));
    expect(clone).toEqual(source);
    expect(clone).not.toBe(source);
    expect(clone.nested).not.toBe(source.nested);
    expect(clone.nested.list).not.toBe(source.nested.list);
    expect(clone.map).not.toBe(source.map);
    expect(clone.map.get('k')).not.toBe(source.map.get('k'));
    expect(clone.set).not.toBe(source.set);
    expect(clone.date).not.toBe(source.date);
    expect(clone.bytes).not.toBe(source.bytes);
    clone.nested.list.push(3);
    clone.map.get('k')!.v = 9;
    expect(source.nested.list).toEqual([1, 2]);
    expect(source.map.get('k')!.v).toBe(1);
  });
  it('round-trips root arrays', () => {
    const sparse = new Array(3);
    sparse[0] = 'a';
    sparse[2] = 'c';
    const samples: unknown[][] = [
      [],
      [1, 2, 3],
      ['a', 'b'],
      [true, false],
      [1, 2.5, -0, NaN, Infinity],
      [null, undefined, 2n, Symbol.for('s'), new Date(0), new Map([['k', 1]]), new Set([1n])],
      [1, 'x', false, null, undefined, { nested: [1, 2] }],
      [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      [{ id: 1 }, { name: 'B' }],
      [{}, {}],
      [[1, 2], [3]],
      sparse,
    ];
    for (const sample of samples) {
      expect(decode(encode(sample))).toEqual(sample);
      expect(decode<unknown[]>(encodeFast(sample))).toEqual(sample);
    }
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
      const row: Record<string, unknown> = {};
      Object.defineProperty(row, '__proto__', { value: 3, enumerable: true, configurable: true, writable: true });
      const out = decodeFast<Array<Record<string, unknown>>>(encodeFast([row]));
      expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
      expect(Object.hasOwn(out[0]!, '__proto__')).toBe(true);
      expect(out[0]!['__proto__']).toBe(3);
    });
    it('round-trips arrays with inferred fields when the first row is missing keys', () => {
      const input: Record<string, unknown>[] = [{ a: 1, b: 'x' }, { a: 2 }];
      expect(decodeFast<Record<string, unknown>[]>(encodeFast(input))).toEqual(input);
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

    it('round-trips homogeneous and mixed rows through root arrays', () => {
      const rows = Array.from({ length: 13 }, (_, i) => ({
        id: i - 5,
        flag: i % 2 === 0,
        score: i === 3 ? NaN : i === 4 ? Infinity : i * 1.25,
        label: i % 3 === 0 ? `item-${i}` : `café-${i}`,
        mixed: i % 2 === 0 ? i : `s-${i}`,
      }));
      const bytes = encodeFast(rows);
      const out = decodeFast<Array<Record<string, unknown>>>(bytes);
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

    it('preserves negative zero in scalars, arrays, and collection rows', () => {
      const payload = { scalar: -0, list: [1, -0], mixed: [-0, 1.5] };
      const out = decode<{ scalar: number; list: number[]; mixed: number[] }>(encode(payload));
      expect(Object.is(out.scalar, -0)).toBe(true);
      expect(Object.is(out.list[1], -0)).toBe(true);
      expect(Object.is(out.mixed[0], -0)).toBe(true);

      const rows = Array.from({ length: 5 }, (_, i) => ({ id: i, score: i === 1 ? -0 : i }));
      const colOut = decodeFast<Array<{ id: number; score: number }>>(encodeFast(rows));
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
    });

    it('rejects unsupported function values consistently', () => {
      expect(() => encode({ n: () => 1 })).toThrowError(/Unsupported value type/);
    });
  });
});
