/// <reference types="jasmine" />

import { decodeSimple, decodeSimpleMany, encodeSimple, encodeSimpleMany } from '../src/codec.js';

const T_BOOL = 1;
const T_I32 = 2;
const T_F64 = 3;
const T_STR = 4;

const utf8Encoder = new TextEncoder();

describe('simple field-header encoder', () => {
  it('round-trips supported types and shapes', () => {
    const samples: Record<string, unknown>[] = [
      {},
      { active: true, count: -42, score: 98.75, name: 'Ada Lovelace' },
      { min: -0x80000000, max: 0x7fffffff, big: 2 ** 40, neg: -0, nan: Number.NaN, inf: Infinity },
      { empty: '', unicode: 'héllo — 世界 🚀', emoji: '👩‍👩‍👧‍👦' },
    ];
    for (const sample of samples) {
      const decoded = decodeSimple(encodeSimple(sample));
      expect(Object.keys(decoded)).toEqual(Object.keys(sample));
      for (const key of Object.keys(sample)) {
        const expected = sample[key];
        if (typeof expected === 'number' && Number.isNaN(expected)) {
          expect(Number.isNaN(decoded[key])).toBe(true);
        } else {
          expect(Object.is(decoded[key], expected)).toBe(true);
        }
      }
    }
  });

  it('returns plain Uint8Array views whose slice() copies and matches ArrayBuffer decode', () => {
    const first = encodeSimple({ a: 1, b: 'hello' });
    expect(first.constructor).toBe(Uint8Array);
    const copy = first.slice();
    encodeSimple({ a: 2, b: 'world' });
    expect(decodeSimple(copy)).toEqual({ a: 1, b: 'hello' });
    expect(decodeSimple(copy.buffer)).toEqual({ a: 1, b: 'hello' });
  });

  it('reuses cached shapes and handles value-dependent type changes', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: i,
      name: `user-${i}`,
      active: i % 2 === 0,
      score: i === 4 ? 1.5 : i,
    }));
    for (const row of rows) {
      expect(decodeSimple(encodeSimple(row))).toEqual(row);
    }
    const alternating = [{ id: 1 }, { id: 1.5 }, { id: 2 }, { id: 2.25 }, { id: 1 }];
    for (const row of alternating) {
      expect(decodeSimple(encodeSimple(row))).toEqual(row);
    }
  });

  it('round-trips nested objects with an independent header per object', () => {
    const payload = {
      id: 7,
      profile: {
        name: 'Ada',
        active: true,
        address: {
          city: 'London',
          coordinates: { latitude: 51.5072, longitude: -0.1276 },
        },
      },
      metadata: { created: '2026-12-15', revision: 3 },
    };

    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);
  });

  it('encodes arrays sequentially and gives objects inside arrays their own headers', () => {
    const payload = {
      tags: ['typescript', 'binary', 'codec'],
      scores: [1, 2.5, -3],
      users: [
        { id: 1, name: 'Ada', preferences: { theme: 'dark' } },
        { id: 2, name: 'Grace', preferences: { theme: 'light' } },
      ],
      groups: [
        [{ value: 1 }, { value: 2 }],
        [{ value: 3 }],
      ],
    };

    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);

    const heterogeneous = [
      { id: 1, name: 'Ada' },
      { name: 'Grace', active: true },
      { id: 3, name: 'Linus', score: 9.5 },
    ];
    expect(decodeSimple(encodeSimple({ heterogeneous }))).toEqual({ heterogeneous });
    expect(decodeSimple(encodeSimple({ mixed: [{ value: 1 }, { value: 'two' }] }))).toEqual({
      mixed: [{ value: 1 }, { value: 'two' }],
    });
  });

  it('keeps rejecting unsupported function values and NUL field names on encode', () => {
    // Prime cached encoder then pass a function on a cached shape.
    for (let i = 0; i < 3; i++) encodeSimple({ missing: 1, other: 'ok' });
    expect(() => encodeSimple({ missing: () => 1, other: 'ok' })).toThrowError(/Unsupported value type/);
    expect(() => encodeSimple({ fn: () => 1 })).toThrowError(/Unsupported value type/);
    expect(() => encodeSimple(new Date(0))).toThrowError(/only supported as field\/element values/);
    expect(() => encodeSimple(new Map())).toThrowError(/only supported as field\/element values/);
    expect(() => encodeSimple(new Set())).toThrowError(/only supported as field\/element values/);
    expect(() => encodeSimple(new Uint8Array([1]))).toThrowError(/only supported as field\/element values/);
    expect(() => encodeSimple({ 'bad\0name': 1 })).toThrowError(/NUL/);
    expect(() => encodeSimple({ 'ключ\0x': 1 })).toThrowError(/NUL/);
    expect(() => encodeSimple({ long: 'x'.repeat(65536) })).toThrowError(/uint16/);
    expect(() => encodeSimple({ long: 'é'.repeat(40000) })).toThrowError(/uint16/);
  });

  it('round-trips null, undefined, BigInt, and symbol values on warm paths', () => {
    const local = Symbol('local');
    const noDescription = Symbol();
    const globalSym = Symbol.for('jargon.global');
    const wellKnown = Symbol.iterator;
    const payload = {
      nil: null,
      missing: undefined,
      zero: 0n,
      positive: 123456789012345678901234567890n,
      negative: -98765432109876543210987654321n,
      huge: 2n ** 8200n,
      local,
      noDescription,
      global: globalSym,
      wellKnown,
      nested: { nil: null, missing: undefined, big: 1n << 1000n, sym: Symbol.for('nested') },
      arrays: {
        nulls: [null, null],
        undefs: [undefined, undefined],
        bigs: [0n, -1n, 1n << 200n],
        symbols: [Symbol.for('x'), Symbol.asyncIterator],
        mixed: [null, undefined, 2n, Symbol.for('m'), 's', true, 1.5],
        zeroRows: [{ a: null }, { a: null }],
      },
    };
    for (let i = 0; i < 4; i++) {
      const out = decodeSimple(encodeSimple(payload)) as typeof payload;
      expect(out.nil).toBeNull();
      expect(Object.hasOwn(out, 'missing')).toBe(true);
      expect(out.missing).toBeUndefined();
      expect(out.zero).toBe(0n);
      expect(out.positive).toBe(payload.positive);
      expect(out.negative).toBe(payload.negative);
      expect(out.huge).toBe(payload.huge);
      expect(typeof out.local).toBe('symbol');
      expect(out.local.description).toBe('local');
      expect(out.noDescription.description).toBeUndefined();
      expect(out.global).toBe(globalSym);
      expect(out.wellKnown).toBe(wellKnown);
      expect(out.nested.nil).toBeNull();
      expect(Object.hasOwn(out.nested, 'missing')).toBe(true);
      expect(out.nested.missing).toBeUndefined();
      expect(out.nested.big).toBe(1n << 1000n);
      expect(out.nested.sym).toBe(Symbol.for('nested'));
      expect(out.arrays.nulls).toEqual([null, null]);
      expect(out.arrays.undefs).toEqual([undefined, undefined]);
      expect(out.arrays.bigs).toEqual([0n, -1n, 1n << 200n]);
      expect(out.arrays.symbols[0]).toBe(Symbol.for('x'));
      expect(out.arrays.symbols[1]).toBe(Symbol.asyncIterator);
      expect(out.arrays.mixed[0]).toBeNull();
      expect(out.arrays.mixed[1]).toBeUndefined();
      expect(out.arrays.mixed[2]).toBe(2n);
      expect(out.arrays.mixed[3]).toBe(Symbol.for('m'));
      expect(out.arrays.mixed.slice(4)).toEqual(['s', true, 1.5]);
      expect(out.arrays.zeroRows).toEqual([{ a: null }, { a: null }]);
    }
    expect(() => encodeSimple({ huge: 1n << (65535n * 8n) })).toThrowError(/uint16/);
  });

  it('round-trips collections containing null, undefined, BigInt, and symbols', () => {
    const rows = [
      { a: null, b: undefined, c: 1n, d: Symbol.for('r') },
      { a: null, b: undefined, c: -2n, d: Symbol.iterator },
    ];
    for (let i = 0; i < 4; i++) {
      const out = decodeSimpleMany(encodeSimpleMany(rows));
      expect(out[0]!.a).toBeNull();
      expect(Object.hasOwn(out[0]!, 'b')).toBe(true);
      expect(out[0]!.b).toBeUndefined();
      expect(out[0]!.c).toBe(1n);
      expect(out[0]!.d).toBe(Symbol.for('r'));
      expect(out[1]!.c).toBe(-2n);
      expect(out[1]!.d).toBe(Symbol.iterator);
    }
    const zeroPayloadRows = [{ a: null }, { a: null }];
    const frame = encodeSimpleMany(zeroPayloadRows);
    expect(frame[0]).toBe(0);
    expect(frame[1]).toBe(0xfe);
    expect(frame[2]).toBe(2); // heterogeneous/recursive fallback keeps >= 1 byte per row
    expect(decodeSimpleMany(frame)).toEqual(zeroPayloadRows);
    const local = Symbol('many-local');
    const localOut = decodeSimpleMany(encodeSimpleMany([{ s: local }, { s: local }]));
    expect(localOut[0]!.s.description).toBe('many-local');
  });

  it('round-trips Date, Map, Set, and typed arrays on warm paths', () => {
    const date = new Date('2026-12-17T12:34:56.789Z');
    const invalidDate = new Date(Number.NaN);
    const map = new Map<unknown, unknown>([
      [1, 'one'],
      ['two', date],
      [3n, [1, 2]],
      [Symbol.for('k'), { a: null }],
    ]);
    const set = new Set<unknown>([1, 'x', 2n, null, undefined, date, Symbol.iterator]);
    const typedArrays = {
      i8: new Int8Array([-128, 0, 127]),
      u8: new Uint8Array([0, 255]),
      u8c: new Uint8ClampedArray([1, 2, 255]),
      i16: new Int16Array([-32768, 32767]),
      u16: new Uint16Array([0, 65535]),
      i32: new Int32Array([-2147483648, 2147483647]),
      u32: new Uint32Array([0, 4294967295]),
      f32: new Float32Array([1.5, Number.NaN, -Infinity]),
      f64: new Float64Array([Math.PI, -0, 1e300]),
      bi64: new BigInt64Array([-9223372036854775808n, 9223372036854775807n]),
      bu64: new BigUint64Array([0n, 18446744073709551615n]),
      sliced: new Uint16Array([9, 8, 7, 6]).subarray(1, 3),
      empty: new Float32Array(0),
    };
    const payload = {
      date,
      invalidDate,
      map,
      set,
      typedArrays,
      nested: { date, map: new Map([['nested', new Set([date])]]), bytes: new Uint8Array([4, 5]) },
      mixed: [date, map, set, typedArrays.u16, null, 1n],
    };
    for (let i = 0; i < 4; i++) {
      const out = decodeSimple(encodeSimple(payload)) as typeof payload;
      expect(out.date instanceof Date).toBe(true);
      expect(out.date.getTime()).toBe(date.getTime());
      expect(out.invalidDate instanceof Date).toBe(true);
      expect(Number.isNaN(out.invalidDate.getTime())).toBe(true);
      expect(out.map instanceof Map).toBe(true);
      expect(out.map.size).toBe(4);
      expect(out.map.get(1)).toBe('one');
      expect((out.map.get('two') as Date).getTime()).toBe(date.getTime());
      expect(out.map.get(3n)).toEqual([1, 2]);
      expect(out.map.get(Symbol.for('k'))).toEqual({ a: null });
      expect(out.set instanceof Set).toBe(true);
      expect(out.set.size).toBe(7);
      expect(out.set.has(1)).toBe(true);
      expect(out.set.has('x')).toBe(true);
      expect(out.set.has(2n)).toBe(true);
      expect(out.set.has(null)).toBe(true);
      expect(out.set.has(undefined)).toBe(true);
      expect(out.set.has(Symbol.iterator)).toBe(true);
      expect([...out.set].some((v) => v instanceof Date && v.getTime() === date.getTime())).toBe(true);
      for (const key of Object.keys(typedArrays) as (keyof typeof typedArrays)[]) {
        const expected = typedArrays[key];
        const actual = out.typedArrays[key] as unknown as ArrayBufferView & { length: number };
        expect(Object.prototype.toString.call(actual)).toBe(Object.prototype.toString.call(expected));
        expect(actual.length).toBe((expected as unknown as { length: number }).length);
        expect(actual.byteLength).toBe(expected.byteLength);
        const expBytes = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
        const actBytes = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
        expect([...actBytes]).toEqual([...expBytes]);
      }
      expect(out.nested.date instanceof Date).toBe(true);
      expect(out.nested.map instanceof Map).toBe(true);
      expect([...(out.nested.map.get('nested') as Set<unknown>)][0] instanceof Date).toBe(true);
      expect([...out.nested.bytes]).toEqual([4, 5]);
      expect(out.mixed[0] instanceof Date).toBe(true);
      expect(out.mixed[1] instanceof Map).toBe(true);
      expect(out.mixed[2] instanceof Set).toBe(true);
      expect([...out.mixed[3] as Uint16Array]).toEqual([0, 65535]);
      expect(out.mixed[4]).toBeNull();
      expect(out.mixed[5]).toBe(1n);
    }
    const flatRows = [
      { d: date, t: new Int16Array([-1, 2]) },
      { d: invalidDate, t: new Float32Array([1.5]) },
    ];
    const compositeRows = [
      { id: 1, m: new Map([['a', 1]]), s: new Set([1, 2]) },
      { id: 2, m: new Map(), s: new Set([3]) },
    ];
    for (let i = 0; i < 4; i++) {
      const flatOut = decodeSimpleMany(encodeSimpleMany(flatRows));
      expect(flatOut[0]!.d instanceof Date).toBe(true);
      expect(flatOut[0]!.d.getTime()).toBe(date.getTime());
      expect(flatOut[0]!.t instanceof Int16Array).toBe(true);
      expect([...flatOut[0]!.t]).toEqual([-1, 2]);
      expect(Number.isNaN(flatOut[1]!.d.getTime())).toBe(true);
      expect(flatOut[1]!.t instanceof Float32Array).toBe(true);
      expect([...flatOut[1]!.t]).toEqual([1.5]);
      const compOut = decodeSimpleMany(encodeSimpleMany(compositeRows));
      expect(compOut[0]!.m instanceof Map).toBe(true);
      expect(compOut[0]!.m.get('a')).toBe(1);
      expect([...compOut[0]!.s]).toEqual([1, 2]);
      expect(compOut[1]!.m instanceof Map).toBe(true);
      expect(compOut[1]!.m.size).toBe(0);
      expect([...compOut[1]!.s]).toEqual([3]);
    }
  });

  it('rejects malformed Date, Map, Set, and typed-array payloads', () => {
    // Typed array: invalid subtype, length not divisible by width, truncated bytes.
    expect(() => decodeSimple(new Uint8Array([14, 116, 0, 0, 11, 0, 0, 0, 0]))).toThrowError(/typed array/i);
    expect(() => decodeSimple(new Uint8Array([14, 116, 0, 0, 3, 1, 0, 0, 0, 1]))).toThrowError(/typed array/i);
    expect(() => decodeSimple(new Uint8Array([14, 116, 0, 0, 1, 4, 0, 0, 0, 1]))).toThrowError();
    // Inflated Map/Set counts must not allocate without input bytes.
    expect(() => decodeSimple(new Uint8Array([12, 109, 0, 0, 0x40, 0x42, 0x0f, 0x00]))).toThrowError(/remaining input/i);
    expect(() => decodeSimple(new Uint8Array([13, 115, 0, 0, 0x40, 0x42, 0x0f, 0x00]))).toThrowError(/remaining input/i);
    // Map value type tag 0 is invalid.
    expect(() => decodeSimple(new Uint8Array([12, 109, 0, 0, 1, 0, 0, 0, 0, 0]))).toThrowError();
  });

  it('rejects malformed BigInt and symbol payloads on cold and compiled decoders', () => {
    const validBig = new Uint8Array([9, 98, 0, 0, 0, 2, 0, 1, 0]); // b: 256n
    expect(decodeSimple(validBig)).toEqual({ b: 256n });
    expect(decodeSimple(validBig)).toEqual({ b: 256n });
    expect(() => decodeSimple(new Uint8Array([9, 98, 0, 0, 2, 1, 0, 1]))).toThrowError(/BigInt/);
    expect(() => decodeSimple(new Uint8Array([9, 98, 0, 0, 1, 0, 0]))).toThrowError(/BigInt/);
    expect(() => decodeSimple(new Uint8Array([9, 98, 0, 0, 0, 1, 0, 0]))).toThrowError(/BigInt/);
    expect(() => decodeSimple(new Uint8Array([9, 98, 0, 0, 0, 2, 0, 1]))).toThrowError();

    const validLocal = new Uint8Array([10, 115, 0, 0, 0, 1, 0, 120]); // Symbol('x')
    expect(decodeSimple(validLocal).s.description).toBe('x');
    expect(decodeSimple(validLocal).s.description).toBe('x');
    expect(decodeSimple(new Uint8Array([10, 115, 0, 0, 1, 0, 0])).s.description).toBeUndefined();
    expect(decodeSimple(new Uint8Array([10, 115, 0, 0, 2, 1, 0, 103])).s).toBe(Symbol.for('g'));
    expect(decodeSimple(new Uint8Array([10, 115, 0, 0, 3, 1, 0, 3])).s).toBe(Symbol.iterator);
    expect(() => decodeSimple(new Uint8Array([10, 115, 0, 0, 4, 0, 0]))).toThrowError(/symbol/i);
    expect(() => decodeSimple(new Uint8Array([10, 115, 0, 0, 1, 1, 0, 97]))).toThrowError(/symbol/i);
    expect(() => decodeSimple(new Uint8Array([10, 115, 0, 0, 3, 0, 0]))).toThrowError(/symbol/i);
    expect(() => decodeSimple(new Uint8Array([10, 115, 0, 0, 3, 1, 0, 255]))).toThrowError(/symbol/i);
    expect(() => decodeSimple(new Uint8Array([10, 115, 0, 0, 0, 2, 0]))).toThrowError();
  });

  it('handles UTF-8 edge cases, BOM, surrogates, and long strings consistently with TextEncoder', () => {
    const samples: Record<string, unknown>[] = [
      { s: '\ufeffbom' },
      { s: 'a\u0080\u07ff\u0800\uffff😀' },
      { s: 'привет мир '.repeat(6) }, // > 40 chars
      { s: '🚀'.repeat(20) }, // > 40 code units
      { s: 'x'.repeat(15) + 'é' + 'y'.repeat(15) },
      { s: 'x'.repeat(16) },
      { s: 'x'.repeat(17) },
      { s: 'x'.repeat(129) },
    ];
    for (const sample of samples) {
      for (let i = 0; i < 3; i++) {
        expect(decodeSimple(encodeSimple(sample))).toEqual(sample);
      }
    }
    // Lone surrogates are replaced with U+FFFD just like TextEncoder.
    const lone = { a: 'hi\ud800lo\udfff', b: 'x'.repeat(50) + '\ud800' };
    for (let i = 0; i < 3; i++) {
      expect(decodeSimple(encodeSimple(lone))).toEqual({
        a: 'hi\ufffdlo\ufffd',
        b: 'x'.repeat(50) + '\ufffd',
      });
    }
  });

  it('handles awkward and dangerous field names safely', () => {
    const payload: Record<string, unknown> = {
      'a"b': 1,
      'back\\slash': 'x',
      'line\nbreak': true,
      'sep\u2028\u2029': 'ok',
      'ключ': 2.5,
      'constructor': 'ok',
    };
    Object.defineProperty(payload, '__proto__', {
      value: 'proto-data', enumerable: true, configurable: true, writable: true,
    });
    for (let i = 0; i < 3; i++) {
      const encoded = encodeSimple(payload);
      const decoded = decodeSimple(encoded);
      expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
      expect(Object.hasOwn(decoded, '__proto__')).toBe(true);
      expect(decoded['__proto__']).toBe('proto-data');
      expect(decoded['a"b']).toBe(1);
      expect(decoded['line\nbreak']).toBe(true);
      expect(decoded['sep\u2028\u2029']).toBe('ok');
    }

    // Hand-crafted header with code-injection-looking field name must stay data.
    const injection = 'x"] = (globalThis.__simplePwned = true); //';
    const header = new Uint8Array([T_I32, ...utf8Encoder.encode(injection), 0, 0]);
    const frame = new Uint8Array(header.byteLength + 4);
    frame.set(header);
    new DataView(frame.buffer).setInt32(header.byteLength, 123, true);
    const result = decodeSimple(frame);
    expect((globalThis as Record<string, unknown>).__simplePwned).toBeUndefined();
    expect(result[injection]).toBe(123);
  });

  it('rejects malformed headers, invalid UTF-8 strings, and truncated or trailing payloads', () => {
    // Prime cached empty decoder first.
    decodeSimple(encodeSimple({}));
    expect(() => decodeSimple(new Uint8Array([]))).toThrowError(/Unterminated/);
    expect(() => decodeSimple(new Uint8Array([T_I32, 0x61]))).toThrowError(/Unterminated/);
    expect(() => decodeSimple(new Uint8Array([15, 0x61, 0, 0]))).toThrowError(/Unknown field type/);
    expect(() => decodeSimple(new Uint8Array([T_BOOL, 0x61, 0, 0]))).toThrowError();
    expect(() => decodeSimple(new Uint8Array([T_I32, 0x61, 0, 0]))).toThrowError();
    expect(() => decodeSimple(new Uint8Array([T_I32, 0x61, 0, 0, 1, 2, 3]))).toThrowError();
    expect(() => decodeSimple(new Uint8Array([T_F64, 0x61, 0, 0, 1, 2, 3, 4, 5, 6, 7]))).toThrowError();
    const valid = encodeSimple({ a: 1, s: 'ok', f: 1.5 }).slice();
    expect(decodeSimple(valid)).toEqual({ a: 1, s: 'ok', f: 1.5 });
    for (let cut = 0; cut < valid.byteLength; cut++) {
      expect(() => decodeSimple(valid.subarray(0, cut))).toThrowError();
    }
    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid);
    expect(() => decodeSimple(trailing)).toThrowError(/trailing/);
    const duplicate = new Uint8Array([T_I32, 0x61, 0, T_I32, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(() => decodeSimple(duplicate)).toThrowError(/Duplicate/);
    // Invalid UTF-8 in a field name.
    expect(() => decodeSimple(new Uint8Array([T_I32, 0xff, 0, 0]))).toThrowError();
    // Invalid UTF-8 in a payload string (overlong, surrogate, lone continuation, truncated 3-byte).
    for (const bad of [
      [0xc0, 0xaf],
      [0xc2],
      [0xe0, 0x80, 0xaf],
      [0xe2],
      [0xe2, 0x82],
      [0xed, 0xa0, 0x80],
      [0x80],
      [0xf0],
      [0xf4, 0x90, 0x80, 0x80],
      [0x61, 0x62, 0x63, 0xe2],
    ]) {
      const frame = new Uint8Array([T_STR, 0x73, 0, 0, bad.length, 0, ...bad]);
      expect(() => decodeSimple(frame)).toThrowError();
    }
    // String length larger than remaining bytes.
    const badString = new Uint8Array([T_STR, 0x73, 0, 0, 0xff, 0xff, 0x61]);
    expect(() => decodeSimple(badString)).toThrowError();
  });

  it('grows buffers safely when a string is followed by fixed-size fields', () => {
    const big = (ch: string): string => ch.repeat(60_000);
    const payload = { a: big('a'), count: 7, b: big('b'), score: 2.5, c: big('c'), flag: true };
    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);
    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);
    expect(decodeSimple(encodeSimple(payload))).toEqual(payload);
    const unicodeBig = { a: 'ё'.repeat(30_000), n: 1, b: 'ж'.repeat(30_000), m: 2, c: 'ы'.repeat(30_000) };
    for (let i = 0; i < 3; i++) expect(decodeSimple(encodeSimple(unicodeBig))).toEqual(unicodeBig);

    const rows = Array.from({ length: 20 }, (_, i) => ({
      text: `${i}-${'x'.repeat(5000)}`,
      count: i,
      score: i + 0.5,
      flag: i % 2 === 0,
    }));
    expect(decodeSimpleMany(encodeSimpleMany(rows))).toEqual(rows);

    const trailingStrRows = Array.from({ length: 20 }, (_, i) => ({
      count: i,
      text: `${i}-${'y'.repeat(5000)}`,
    }));
    expect(decodeSimpleMany(encodeSimpleMany(trailingStrRows))).toEqual(trailingStrRows);

    const manyNumeric = Array.from({ length: 10_000 }, (_, i) => ({ a: i, b: i * 0.5 }));
    expect(decodeSimpleMany(encodeSimpleMany(manyNumeric))).toEqual(manyNumeric);
  });

  it('produces identical bytes on every sighting of a layout', () => {
    const samples: Record<string, unknown>[] = [
      { id: 1, name: 'Ada', active: true, score: 98.75 },
      { text: 'héllo 世界', n: -5, f: 0.1 },
      { user: { id: 1, tags: ['a', 'b'] }, n: 2 },
      { rows: [{ a: 1 }, { a: 2 }], label: 'x' },
    ];
    for (const sample of samples) {
      const frames: Uint8Array[] = [];
      for (let i = 0; i < 5; i++) frames.push(encodeSimple(sample).slice());
      for (const frame of frames) {
        expect(Array.from(frame)).toEqual(Array.from(frames[0]!));
        expect(decodeSimple(frame)).toEqual(sample);
      }
    }
    const a = { id: 1, name: 'a' };
    const b = { id: 2, label: 'b', ok: true };
    for (let i = 0; i < 6; i++) {
      expect(decodeSimple(encodeSimple(a))).toEqual(a);
      expect(decodeSimple(encodeSimple(b))).toEqual(b);
    }
  });

  it('rejects objects exceeding the documented field limit before emitting an invalid frame', () => {
    const tooWide: Record<string, unknown> = {};
    for (let i = 0; i < 4097; i++) tooWide[`f${i}`] = i;
    expect(() => encodeSimple(tooWide)).toThrowError(/Too many fields/);
    expect(() => encodeSimpleMany([tooWide])).toThrowError(/Too many fields/);
  });

  it('ignores enumerable properties added to Object.prototype', () => {
    Object.defineProperty(Object.prototype, '__codecPollution', { value: 9, enumerable: true, configurable: true, writable: true });
    try {
      const input = { id: 1 };
      const decoded = decodeSimple(encodeSimple(input));
      expect(Object.keys(decoded)).toEqual(['id']);
      expect(decoded.id).toBe(1);
      expect(Object.hasOwn(decoded, '__codecPollution')).toBe(false);
    } finally {
      delete (Object.prototype as Record<string, unknown>).__codecPollution;
    }
  });

  it('handles objects wider than the initial scratch capacity', () => {
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 700; i++) {
      wide[`f${i}`] = i % 3 === 0 ? i : i % 3 === 1 ? `s${i}` : i + 0.5;
    }
    for (let i = 0; i < 4; i++) expect(decodeSimple(encodeSimple(wide))).toEqual(wide);
  });

  it('encodes null-prototype and class-instance objects with own-property semantics', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.id = 1; bare.name = 'bare';
    expect(decodeSimple(encodeSimple(bare))).toEqual({ id: 1, name: 'bare' });

    class Point { x = 1; y = 2.5; }
    Object.defineProperty(Point.prototype, 'z', { value: 3, enumerable: true, configurable: true });
    for (let i = 0; i < 3; i++) {
      const decoded = decodeSimple(encodeSimple(new Point() as unknown as Record<string, unknown>));
      expect(decoded).toEqual({ x: 1, y: 2.5 });
    }
  });

  it('preserves own enumerable property semantics when checking cached shapes', () => {
    const inherited = Object.create({ inherited: true }) as Record<string, unknown>;
    inherited.id = 1;
    const encoded = encodeSimple(inherited);
    const decoded = decodeSimple(encoded);
    expect(Object.keys(decoded)).toEqual(['id']);
    expect(decoded.id).toBe(1);
    expect(Object.hasOwn(decoded, 'inherited')).toBe(false);

    const sameKeysDifferentOrder = { name: 'Ada', id: 1 };
    const first = { id: 1, name: 'Ada' };
    encodeSimple(first);
    expect(decodeSimple(encodeSimple(sameKeysDifferentOrder))).toEqual(sameKeysDifferentOrder);
  });

  it('round-trips homogeneous and heterogeneous collections in one frame', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      score: i % 5 === 0 ? i : i * 1.5,
      active: i % 2 === 0,
      label: i % 3 === 0 ? `значение-${i}` : `row-${i}`,
    }));
    const frame = encodeSimpleMany(rows).slice();
    // Second call exercises validated single-pass fast path.
    expect(Array.from(encodeSimpleMany(rows))).toEqual(Array.from(frame));
    expect(decodeSimpleMany(frame)).toEqual(rows);
    expect(Object.keys(decodeSimpleMany(frame)[0]!)).toEqual(['id', 'score', 'active', 'label']);

    // Int-to-float promotion when lastManyShape was previously I32.
    expect(decodeSimpleMany(encodeSimpleMany([{ v: 1 }, { v: 2 }]))).toEqual([{ v: 1 }, { v: 2 }]);
    expect(decodeSimpleMany(encodeSimpleMany([{ v: 1 }, { v: 2.5 }]))).toEqual([{ v: 1 }, { v: 2.5 }]);

    expect(decodeSimpleMany(encodeSimpleMany([]))).toEqual([]);
    expect(decodeSimpleMany(encodeSimpleMany([{}, {}]))).toEqual([{}, {}]);
    expect(() => encodeSimpleMany([{} as Record<string, unknown>, [] as unknown as Record<string, unknown>])).toThrowError(/plain objects/);

    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { a: 'x' }]))).toEqual([{ a: 1 }, { a: 'x' }]);
    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { b: 1 }]))).toEqual([{ a: 1 }, { b: 1 }]);
    expect(decodeSimpleMany(encodeSimpleMany([{ a: 1 }, { a: 1, b: 2 }]))).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });

  it('rejects malformed collection frames', () => {
    const rows = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
    const frame = encodeSimpleMany(rows).slice();
    expect(() => decodeSimpleMany(frame.subarray(0, frame.byteLength - 1))).toThrowError();
    const trailing = new Uint8Array(frame.byteLength + 1);
    trailing.set(frame);
    expect(() => decodeSimpleMany(trailing)).toThrowError(/trailing/);
    const inflated = new Uint8Array(frame);
    // Header: [I32,'id',0] + [STR,'name',0] + final 0 = 11 bytes, then uint32 count.
    new DataView(inflated.buffer).setUint32(11, 1_000_000, true);
    expect(() => decodeSimpleMany(inflated)).toThrowError(/remaining input/);
  });

  it('benchmarks binary codec against JSON by workload category (informational)', () => {
    type FieldKind = 'ascii' | 'unicode' | 'numeric' | 'mixed';
    interface BenchRow {
      category: string;
      workload: string;
      items: number;
      'bin batch/s': number;
      'JSON batch/s': number;
      'bin obj/s': number;
      'JSON obj/s': number;
      speedup: string;
      'bin B/obj': number | string;
      'JSON B/obj': number | string;
    }
    const results: BenchRow[] = [];
    const ROUNDS = 5;

    const makeObject = (kind: FieldKind, fieldCount: number, index: number): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      for (let i = 0; i < fieldCount; i++) {
        const key = `f${i}`;
        if (kind === 'ascii') value[key] = `text-${index}-${i}`;
        else if (kind === 'unicode') value[key] = `значение-${index}-${i}-世界`;
        else if (kind === 'numeric') value[key] = i % 2 === 0 ? index * 31 + i : (index + i) * 1.25;
        else if (i % 4 === 0) value[key] = index % 2 === 0;
        else if (i % 4 === 1) value[key] = index * 13 + i;
        else if (i % 4 === 2) value[key] = (index + i) * 0.5;
        else value[key] = `row-${index}-${i}`;
      }
      return value;
    };

    const makeRows = (kind: FieldKind, fieldCount: number, rowCount: number): Record<string, unknown>[] =>
      Array.from({ length: rowCount }, (_, i) => makeObject(kind, fieldCount, i));

    let sink: unknown;
    const time = (fn: () => unknown, iterations: number): number => {
      const start = performance.now();
      let result: unknown;
      for (let i = 0; i < iterations; i++) result = fn();
      sink = result;
      return performance.now() - start;
    };

    const median = (values: number[]): number => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[sorted.length >> 1]!;
    };

    const measurePair = (binary: () => unknown, json: () => unknown, iterations: number): [number, number] => {
      // Time-based warmup gives generated encoders/decoders enough calls to tier up
      // on fast and slow machines alike (a fixed small call count skews single-object rows).
      const warmStart = performance.now();
      do {
        sink = binary();
        sink = json();
      } while (performance.now() - warmStart < 30);
      const binaryTimes: number[] = [];
      const jsonTimes: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        if (round % 2 === 0) {
          binaryTimes.push(time(binary, iterations));
          jsonTimes.push(time(json, iterations));
        } else {
          jsonTimes.push(time(json, iterations));
          binaryTimes.push(time(binary, iterations));
        }
      }
      return [median(binaryTimes), median(jsonTimes)];
    };

    const utf8Bytes = (text: string): number => utf8Encoder.encode(text).byteLength;

    const speedupText = (binaryOps: number, jsonOps: number): string => {
      const ratio = binaryOps / jsonOps;
      return ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
    };

    const report = (
      category: string, workload: string, items: number, iterations: number,
      binary: () => unknown, json: () => unknown, binaryBytes: number | null, jsonBytes: number | null,
    ): void => {
      const [binaryMs, jsonMs] = measurePair(binary, json, iterations);
      const binaryBatches = iterations * 1000 / binaryMs;
      const jsonBatches = iterations * 1000 / jsonMs;
      results.push({
        category,
        workload,
        items,
        'bin batch/s': Math.round(binaryBatches),
        'JSON batch/s': Math.round(jsonBatches),
        'bin obj/s': Math.round(binaryBatches * items),
        'JSON obj/s': Math.round(jsonBatches * items),
        speedup: speedupText(binaryBatches, jsonBatches),
        'bin B/obj': binaryBytes === null ? '-' : Number((binaryBytes / items).toFixed(2)),
        'JSON B/obj': jsonBytes === null ? '-' : Number((jsonBytes / items).toFixed(2)),
      });
    };

    const sizes = [3, 6, 12, 30];
    const singleCases: { label: string; kind: FieldKind; fields: number }[] = [
      ...sizes.map((fields) => ({ label: `${fields} mixed fields`, kind: 'mixed' as const, fields })),
      { label: '6 ascii fields', kind: 'ascii', fields: 6 },
      { label: '6 unicode fields', kind: 'unicode', fields: 6 },
      { label: '6 numeric fields', kind: 'numeric', fields: 6 },
    ];

    for (const { label, kind, fields } of singleCases) {
      const sample = makeObject(kind, fields, 1);
      const encoded = encodeSimple(sample).slice();
      const json = JSON.stringify(sample);
      const binaryBytes = encoded.byteLength;
      const jsonBytes = utf8Bytes(json);
      expect(decodeSimple(encoded)).toEqual(sample);
      report('single object', `${label} encode`, 1, 2000,
        () => encodeSimple(sample), () => JSON.stringify(sample), binaryBytes, jsonBytes);
      report('single object', `${label} decode`, 1, 2000,
        () => decodeSimple(encoded), () => JSON.parse(json), binaryBytes, jsonBytes);
      report('single object', `${label} round trip`, 1, 2000,
        () => decodeSimple(encodeSimple(sample)), () => JSON.parse(JSON.stringify(sample)), binaryBytes, jsonBytes);
    }

    const repeatedRows = makeRows('mixed', 6, 1000);
    const repeatedEncoded = repeatedRows.map((row) => encodeSimple(row).slice());
    const repeatedJsonStrings = repeatedRows.map((row) => JSON.stringify(row));
    const repeatedBinaryBytes = repeatedEncoded.reduce((sum, bytes) => sum + bytes.byteLength, 0);
    const repeatedJsonBytes = repeatedJsonStrings.reduce((sum, text) => sum + utf8Bytes(text), 0);
    report('repeated objects', '1000 rows encode (per-row frames)', 1000, 10,
      () => { for (const row of repeatedRows) encodeSimple(row); },
      () => { for (const row of repeatedRows) JSON.stringify(row); },
      repeatedBinaryBytes, repeatedJsonBytes);
    report('repeated objects', '1000 rows decode (per-row frames)', 1000, 10,
      () => repeatedEncoded.map((bytes) => decodeSimple(bytes)),
      () => repeatedJsonStrings.map((text) => JSON.parse(text)),
      repeatedBinaryBytes, repeatedJsonBytes);
    report('repeated objects', '1000 rows round trip (per-row)', 1000, 10,
      () => { for (const row of repeatedRows) decodeSimple(encodeSimple(row)); },
      () => { for (const row of repeatedRows) JSON.parse(JSON.stringify(row)); },
      repeatedBinaryBytes, repeatedJsonBytes);

    for (const fields of sizes) {
      const rows = makeRows('mixed', fields, 1000);
      const frame = encodeSimpleMany(rows).slice();
      const json = JSON.stringify(rows);
      const binaryBytes = frame.byteLength;
      const jsonBytes = utf8Bytes(json);
      expect(decodeSimpleMany(frame)).toEqual(rows);
      report('collection frame', `${fields} fields encode`, 1000, 10,
        () => encodeSimpleMany(rows), () => JSON.stringify(rows), binaryBytes, jsonBytes);
      report('collection frame', `${fields} fields decode`, 1000, 10,
        () => decodeSimpleMany(frame), () => JSON.parse(json), binaryBytes, jsonBytes);
      report('collection frame', `${fields} fields round trip`, 1000, 10,
        () => decodeSimpleMany(encodeSimpleMany(rows)), () => JSON.parse(JSON.stringify(rows)), binaryBytes, jsonBytes);
    }

    {
      const sample = makeObject('mixed', 6, 1);
      const retained = encodeSimple(sample).slice();
      const json = JSON.stringify(sample);
      report('retained output', 'single object encode + copy', 1, 2000,
        () => encodeSimple(sample).slice(), () => JSON.stringify(sample), retained.byteLength, utf8Bytes(json));
      report('retained output', 'single object retained round trip', 1, 2000,
        () => decodeSimple(encodeSimple(sample).slice()), () => JSON.parse(JSON.stringify(sample)), retained.byteLength, utf8Bytes(json));

      const rows = makeRows('mixed', 6, 1000);
      const frame = encodeSimpleMany(rows).slice();
      const jsonRows = JSON.stringify(rows);
      report('retained output', 'collection encode + copy', 1000, 10,
        () => encodeSimpleMany(rows).slice(), () => JSON.stringify(rows), frame.byteLength, utf8Bytes(jsonRows));
    }

    {
      const COLD_LAYOUTS = 100;
      const COLD_WARMUP_ROUNDS = 5;
      const coldSets = Array.from({ length: COLD_WARMUP_ROUNDS + ROUNDS }, (_, round) =>
        Array.from({ length: COLD_LAYOUTS }, (_, i) => {
          const value: Record<string, unknown> = {};
          const seed = round * COLD_LAYOUTS + i;
          for (let f = 0; f < 6; f++) {
            const key = `c${seed}_f${f}`;
            if (f % 4 === 0) value[key] = seed % 2 === 0;
            else if (f % 4 === 1) value[key] = seed * 13 + f;
            else if (f % 4 === 2) value[key] = (seed + f) * 0.5;
            else value[key] = `row-${seed}-${f}`;
          }
          return value;
        }));
      const binaryTimes: number[] = [];
      const jsonTimes: number[] = [];
      for (let round = 0; round < COLD_WARMUP_ROUNDS + ROUNDS; round++) {
        const set = coldSets[round]!;
        const orders = round % 2 === 0 ? ['binary', 'json'] : ['json', 'binary'];
        for (const order of orders) {
          const start = performance.now();
          if (order === 'binary') {
            for (let i = 0; i < set.length; i++) encodeSimple(set[i]!);
          } else {
            for (let i = 0; i < set.length; i++) JSON.stringify(set[i]);
          }
          const elapsed = performance.now() - start;
          if (round >= COLD_WARMUP_ROUNDS) (order === 'binary' ? binaryTimes : jsonTimes).push(elapsed);
        }
      }
      const binaryOps = COLD_LAYOUTS * 1000 / median(binaryTimes);
      const jsonOps = COLD_LAYOUTS * 1000 / median(jsonTimes);
      results.push({
        category: 'cold encode',
        workload: '6 mixed fields, fresh layout each op',
        items: 1,
        'bin batch/s': Math.round(binaryOps),
        'JSON batch/s': Math.round(jsonOps),
        'bin obj/s': Math.round(binaryOps),
        'JSON obj/s': Math.round(jsonOps),
        speedup: speedupText(binaryOps, jsonOps),
        'bin B/obj': '-',
        'JSON B/obj': '-',
      });
    }

    expect(sink).toBeDefined();
    console.table(results);
  }, 60_000);
});
