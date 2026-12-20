/// <reference types="jasmine" />

import { decodeFast, encodeFast } from '../src/codec.js';

const T_BOOL = 1;
const T_I32 = 2;
const T_F64 = 3;
const T_STR = 4;

const utf8Encoder = new TextEncoder();

describe('field-header encoder', () => {
  it('round-trips supported types and shapes', () => {
    const samples: Record<string, unknown>[] = [
      {},
      { active: true, count: -42, score: 98.75, name: 'Ada Lovelace' },
      { min: -0x80000000, max: 0x7fffffff, big: 2 ** 40, neg: -0, nan: Number.NaN, inf: Infinity },
      { empty: '', unicode: 'héllo — 世界 🚀', emoji: '👩‍👩‍👧‍👦' },
    ];
    for (const sample of samples) {
      const decoded = decodeFast(encodeFast(sample));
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
    const first = encodeFast({ a: 1, b: 'hello' });
    expect(first.constructor).toBe(Uint8Array);
    const copy = first.slice();
    encodeFast({ a: 2, b: 'world' });
    expect(decodeFast(copy)).toEqual({ a: 1, b: 'hello' });
    expect(decodeFast(copy.buffer)).toEqual({ a: 1, b: 'hello' });
  });

  it('reuses cached shapes and handles value-dependent type changes', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      id: i,
      name: `user-${i}`,
      active: i % 2 === 0,
      score: i === 4 ? 1.5 : i,
    }));
    for (const row of rows) {
      expect(decodeFast(encodeFast(row))).toEqual(row);
    }
    const alternating = [{ id: 1 }, { id: 1.5 }, { id: 2 }, { id: 2.25 }, { id: 1 }];
    for (const row of alternating) {
      expect(decodeFast(encodeFast(row))).toEqual(row);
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

    expect(decodeFast(encodeFast(payload))).toEqual(payload);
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

    expect(decodeFast(encodeFast(payload))).toEqual(payload);

    const heterogeneous = [
      { id: 1, name: 'Ada' },
      { name: 'Grace', active: true },
      { id: 3, name: 'Linus', score: 9.5 },
    ];
    expect(decodeFast(encodeFast({ heterogeneous }))).toEqual({ heterogeneous });
    expect(decodeFast(encodeFast({ mixed: [{ value: 1 }, { value: 'two' }] }))).toEqual({
      mixed: [{ value: 1 }, { value: 'two' }],
    });
  });

  it('keeps rejecting unsupported function values and NUL field names on encode', () => {
    // Prime cached encoder then pass a function on a cached shape.
    for (let i = 0; i < 3; i++) encodeFast({ missing: 1, other: 'ok' });
    expect(() => encodeFast({ missing: () => 1, other: 'ok' })).toThrowError(/Unsupported value type/);
    expect(() => encodeFast({ fn: () => 1 })).toThrowError(/Unsupported value type/);
    expect(() => encodeFast(new Date(0) as unknown as Record<string, unknown>)).toThrowError(/only supported as field\/element values/);
    expect(() => encodeFast(new Map() as unknown as Record<string, unknown>)).toThrowError(/only supported as field\/element values/);
    expect(() => encodeFast(new Set() as unknown as Record<string, unknown>)).toThrowError(/only supported as field\/element values/);
    expect(() => encodeFast(new Uint8Array([1]) as unknown as Record<string, unknown>)).toThrowError(/only supported as field\/element values/);
    expect(() => encodeFast({ 'bad\0name': 1 })).toThrowError(/NUL/);
    expect(() => encodeFast({ 'ключ\0x': 1 })).toThrowError(/NUL/);
    expect(() => encodeFast({ long: 'x'.repeat(65536) })).toThrowError(/uint16/);
    expect(() => encodeFast({ long: 'é'.repeat(40000) })).toThrowError(/uint16/);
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
      const out = decodeFast(encodeFast(payload)) as typeof payload;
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
    expect(() => encodeFast({ huge: 1n << (65535n * 8n) })).toThrowError(/uint16/);
  });

  it('round-trips arrays containing null, undefined, BigInt, and symbols', () => {
    const rows = [
      { a: null, b: undefined, c: 1n, d: Symbol.for('r') },
      { a: null, b: undefined, c: -2n, d: Symbol.iterator },
    ];
    for (let i = 0; i < 4; i++) {
      const out = decodeFast<typeof rows>(encodeFast(rows));
      expect(out[0]!.a).toBeNull();
      expect(Object.hasOwn(out[0]!, 'b')).toBe(true);
      expect(out[0]!.b).toBeUndefined();
      expect(out[0]!.c).toBe(1n);
      expect(out[0]!.d).toBe(Symbol.for('r'));
      expect(out[1]!.c).toBe(-2n);
      expect(out[1]!.d).toBe(Symbol.iterator);
    }
    const zeroPayloadRows = [{ a: null }, { a: null }];
    const frame = encodeFast(zeroPayloadRows);
    expect(frame[0]).toBe(0);
    expect(frame[1]).toBe(0xfe);
    expect(frame[2]).toBe(2); // heterogeneous/recursive fallback keeps >= 1 byte per row
    expect(decodeFast<typeof zeroPayloadRows>(frame)).toEqual(zeroPayloadRows);
    const local = Symbol('local-sym');
    const localOut = decodeFast<Array<{ s: symbol }>>(encodeFast([{ s: local }, { s: local }]));
    expect(localOut[0]!.s.description).toBe('local-sym');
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
      const out = decodeFast(encodeFast(payload)) as typeof payload;
      expect(out.date).toBeInstanceOf(Date);
      expect(out.date.getTime()).toBe(date.getTime());
      expect(out.invalidDate).toBeInstanceOf(Date);
      expect(Number.isNaN(out.invalidDate.getTime())).toBe(true);
      expect(out.map).toBeInstanceOf(Map);
      expect(out.map.size).toBe(4);
      expect(out.map.get(1)).toBe('one');
      expect((out.map.get('two') as Date).getTime()).toBe(date.getTime());
      expect(out.map.get(3n)).toEqual([1, 2]);
      expect(out.map.get(Symbol.for('k'))).toEqual({ a: null });
      expect(out.set).toBeInstanceOf(Set);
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
        expect(actual).toHaveSize((expected as unknown as { length: number }).length);
        expect(actual.byteLength).toBe(expected.byteLength);
        const expBytes = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
        const actBytes = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
        expect([...actBytes]).toEqual([...expBytes]);
      }
      expect(out.nested.date).toBeInstanceOf(Date);
      expect(out.nested.map).toBeInstanceOf(Map);
      expect([...(out.nested.map.get('nested') as Set<unknown>)][0]).toBeInstanceOf(Date);
      expect([...out.nested.bytes]).toEqual([4, 5]);
      expect(out.mixed[0]).toBeInstanceOf(Date);
      expect(out.mixed[1]).toBeInstanceOf(Map);
      expect(out.mixed[2]).toBeInstanceOf(Set);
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
      const flatOut = decodeFast<Array<{ d: Date; t: Int16Array | Float32Array }>>(encodeFast(flatRows));
      expect(flatOut[0]!.d).toBeInstanceOf(Date);
      expect(flatOut[0]!.d.getTime()).toBe(date.getTime());
      expect(flatOut[0]!.t).toBeInstanceOf(Int16Array);
      expect([...flatOut[0]!.t]).toEqual([-1, 2]);
      expect(Number.isNaN(flatOut[1]!.d.getTime())).toBe(true);
      expect(flatOut[1]!.t).toBeInstanceOf(Float32Array);
      expect([...flatOut[1]!.t]).toEqual([1.5]);
      const compOut = decodeFast<Array<{ m: Map<unknown, unknown>; s: Set<unknown> }>>(encodeFast(compositeRows));
      expect(compOut[0]!.m).toBeInstanceOf(Map);
      expect(compOut[0]!.m.get('a')).toBe(1);
      expect([...compOut[0]!.s]).toEqual([1, 2]);
      expect(compOut[1]!.m).toBeInstanceOf(Map);
      expect(compOut[1]!.m.size).toBe(0);
      expect([...compOut[1]!.s]).toEqual([3]);
    }
  });

  it('rejects malformed Date, Map, Set, and typed-array payloads', () => {
    // Typed array: invalid subtype, length not divisible by width, truncated bytes.
    expect(() => decodeFast(new Uint8Array([14, 116, 0, 0, 11, 0, 0, 0, 0]))).toThrowError(/typed array/i);
    expect(() => decodeFast(new Uint8Array([14, 116, 0, 0, 3, 1, 0, 0, 0, 1]))).toThrowError(/typed array/i);
    expect(() => decodeFast(new Uint8Array([14, 116, 0, 0, 1, 4, 0, 0, 0, 1]))).toThrowError();
    // Inflated Map/Set counts must not allocate without input bytes.
    expect(() => decodeFast(new Uint8Array([12, 109, 0, 0, 0x40, 0x42, 0x0f, 0x00]))).toThrowError(/remaining input/i);
    expect(() => decodeFast(new Uint8Array([13, 115, 0, 0, 0x40, 0x42, 0x0f, 0x00]))).toThrowError(/remaining input/i);
    // Map value type tag 0 is invalid.
    expect(() => decodeFast(new Uint8Array([12, 109, 0, 0, 1, 0, 0, 0, 0, 0]))).toThrowError();
  });

  it('rejects malformed BigInt and symbol payloads on cold and compiled decoders', () => {
    const validBig = new Uint8Array([9, 98, 0, 0, 0, 2, 0, 1, 0]); // b: 256n
    expect(decodeFast(validBig)).toEqual({ b: 256n });
    expect(decodeFast(validBig)).toEqual({ b: 256n });
    expect(() => decodeFast(new Uint8Array([9, 98, 0, 0, 2, 1, 0, 1]))).toThrowError(/BigInt/);
    expect(() => decodeFast(new Uint8Array([9, 98, 0, 0, 1, 0, 0]))).toThrowError(/BigInt/);
    expect(() => decodeFast(new Uint8Array([9, 98, 0, 0, 0, 1, 0, 0]))).toThrowError(/BigInt/);
    expect(() => decodeFast(new Uint8Array([9, 98, 0, 0, 0, 2, 0, 1]))).toThrowError();

    const validLocal = new Uint8Array([10, 115, 0, 0, 0, 1, 0, 120]); // Symbol('x')
    expect((decodeFast(validLocal) as { s: symbol }).s.description).toBe('x');
    expect((decodeFast(validLocal) as { s: symbol }).s.description).toBe('x');
    expect((decodeFast(new Uint8Array([10, 115, 0, 0, 1, 0, 0])) as { s: symbol }).s.description).toBeUndefined();
    expect((decodeFast(new Uint8Array([10, 115, 0, 0, 2, 1, 0, 103])) as { s: symbol }).s).toBe(Symbol.for('g'));
    expect((decodeFast(new Uint8Array([10, 115, 0, 0, 3, 1, 0, 3])) as { s: symbol }).s).toBe(Symbol.iterator);
    expect(() => decodeFast(new Uint8Array([10, 115, 0, 0, 4, 0, 0]))).toThrowError(/symbol/i);
    expect(() => decodeFast(new Uint8Array([10, 115, 0, 0, 1, 1, 0, 97]))).toThrowError(/symbol/i);
    expect(() => decodeFast(new Uint8Array([10, 115, 0, 0, 3, 0, 0]))).toThrowError(/symbol/i);
    expect(() => decodeFast(new Uint8Array([10, 115, 0, 0, 3, 1, 0, 255]))).toThrowError(/symbol/i);
    expect(() => decodeFast(new Uint8Array([10, 115, 0, 0, 0, 2, 0]))).toThrowError();
  });

  it('handles UTF-8 edge cases, BOM, surrogates, and long strings consistently with TextEncoder', () => {
    const samples: Record<string, unknown>[] = [
      { s: '\ufeffbom' },
      { s: 'a\u0080\u07ff\u0800\uffff😀' },
      { before: 'prefix', s: 'ABCDé', after: 'tail' }, // two-byte UTF-8 tail after a packed ASCII word
      { before: 'prefix', s: 'ABCDéA', after: 'tail' }, // three-byte UTF-8 tail
      { before: 'prefix', s: 'ABCDa😀', after: 'tail' }, // one-byte tail after a four-byte scalar
      { before: 'prefix', s: 'ABCDé😀', after: 'tail' }, // two-byte tail after a four-byte scalar
      { before: 'prefix', s: 'ABCD漢😀', after: 'tail' }, // three-byte tail after a four-byte scalar
      { s: 'привет мир '.repeat(6) }, // > 40 chars
      { s: '🚀'.repeat(20) }, // > 40 code units
      { s: 'x'.repeat(15) + 'é' + 'y'.repeat(15) },
      { s: 'x'.repeat(16) },
      { s: 'x'.repeat(17) },
      { s: 'x'.repeat(129) },
    ];
    for (const sample of samples) {
      for (let i = 0; i < 3; i++) {
        expect(decodeFast(encodeFast(sample))).toEqual(sample);
      }
    }
    // Lone surrogates are replaced with U+FFFD just like TextEncoder.
    const lone = { a: 'hi\ud800lo\udfff', b: 'x'.repeat(50) + '\ud800' };
    for (let i = 0; i < 3; i++) {
      expect(decodeFast(encodeFast(lone))).toEqual({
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
      const encoded = encodeFast(payload);
      const decoded = decodeFast(encoded);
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
    const result = decodeFast(frame);
    expect((globalThis as Record<string, unknown>).__simplePwned).toBeUndefined();
    expect(result[injection]).toBe(123);
  });

  it('rejects malformed headers, invalid UTF-8 strings, and truncated or trailing payloads', () => {
    // Prime cached empty decoder first.
    decodeFast(encodeFast({}));
    expect(() => decodeFast(new Uint8Array([]))).toThrowError(/Unterminated/);
    expect(() => decodeFast(new Uint8Array([T_I32, 0x61]))).toThrowError(/Unterminated/);
    expect(() => decodeFast(new Uint8Array([15, 0x61, 0, 0]))).toThrowError(/Unknown field type/);
    expect(() => decodeFast(new Uint8Array([T_BOOL, 0x61, 0, 0]))).toThrowError();
    expect(() => decodeFast(new Uint8Array([T_I32, 0x61, 0, 0]))).toThrowError();
    expect(() => decodeFast(new Uint8Array([T_I32, 0x61, 0, 0, 1, 2, 3]))).toThrowError();
    expect(() => decodeFast(new Uint8Array([T_F64, 0x61, 0, 0, 1, 2, 3, 4, 5, 6, 7]))).toThrowError();
    const valid = encodeFast({ a: 1, s: 'ok', f: 1.5 }).slice();
    expect(decodeFast(valid)).toEqual({ a: 1, s: 'ok', f: 1.5 });
    for (let cut = 0; cut < valid.byteLength; cut++) {
      expect(() => decodeFast(valid.subarray(0, cut))).toThrowError();
    }
    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid);
    expect(() => decodeFast(trailing)).toThrowError(/trailing/);
    const duplicate = new Uint8Array([T_I32, 0x61, 0, T_I32, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(() => decodeFast(duplicate)).toThrowError(/Duplicate/);
    // Invalid UTF-8 in a field name.
    expect(() => decodeFast(new Uint8Array([T_I32, 0xff, 0, 0]))).toThrowError();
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
      expect(() => decodeFast(frame)).toThrowError();
    }
    // String length larger than remaining bytes.
    const badString = new Uint8Array([T_STR, 0x73, 0, 0, 0xff, 0xff, 0x61]);
    expect(() => decodeFast(badString)).toThrowError();
  });

  it('grows buffers safely when a string is followed by fixed-size fields', () => {
    const big = (ch: string): string => ch.repeat(60_000);
    const payload = { a: big('a'), count: 7, b: big('b'), score: 2.5, c: big('c'), flag: true };
    expect(decodeFast(encodeFast(payload))).toEqual(payload);
    expect(decodeFast(encodeFast(payload))).toEqual(payload);
    expect(decodeFast(encodeFast(payload))).toEqual(payload);
    const unicodeBig = { a: 'ё'.repeat(30_000), n: 1, b: 'ж'.repeat(30_000), m: 2, c: 'ы'.repeat(30_000) };
    for (let i = 0; i < 3; i++) expect(decodeFast(encodeFast(unicodeBig))).toEqual(unicodeBig);

    const rows = Array.from({ length: 20 }, (_, i) => ({
      text: `${i}-${'x'.repeat(5000)}`,
      count: i,
      score: i + 0.5,
      flag: i % 2 === 0,
    }));
    expect(decodeFast<typeof rows>(encodeFast(rows))).toEqual(rows);

    const trailingStrRows = Array.from({ length: 20 }, (_, i) => ({
      count: i,
      text: `${i}-${'y'.repeat(5000)}`,
    }));
    expect(decodeFast<typeof trailingStrRows>(encodeFast(trailingStrRows))).toEqual(trailingStrRows);

    const manyNumeric = Array.from({ length: 10_000 }, (_, i) => ({ a: i, b: i * 0.5 }));
    expect(decodeFast<typeof manyNumeric>(encodeFast(manyNumeric))).toEqual(manyNumeric);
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
      for (let i = 0; i < 5; i++) frames.push(encodeFast(sample).slice());
      for (const frame of frames) {
        expect(Array.from(frame)).toEqual(Array.from(frames[0]!));
        expect(decodeFast(frame)).toEqual(sample);
      }
    }
    const a = { id: 1, name: 'a' };
    const b = { id: 2, label: 'b', ok: true };
    for (let i = 0; i < 6; i++) {
      expect(decodeFast(encodeFast(a))).toEqual(a);
      expect(decodeFast(encodeFast(b))).toEqual(b);
    }
  });

  it('rejects objects exceeding the documented field limit before emitting an invalid frame', () => {
    const tooWide: Record<string, unknown> = {};
    for (let i = 0; i < 4097; i++) tooWide[`f${i}`] = i;
    expect(() => encodeFast(tooWide)).toThrowError(/Too many fields/);
    expect(() => encodeFast([tooWide])).toThrowError(/Too many fields/);
  });

  it('ignores enumerable properties added to Object.prototype', () => {
    Object.defineProperty(Object.prototype, '__codecPollution', { value: 9, enumerable: true, configurable: true, writable: true });
    try {
      const input = { id: 1 };
      const decoded = decodeFast(encodeFast(input));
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
    for (let i = 0; i < 4; i++) expect(decodeFast(encodeFast(wide))).toEqual(wide);
  });

  it('encodes null-prototype and class-instance objects with own-property semantics', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.id = 1; bare.name = 'bare';
    expect(decodeFast(encodeFast(bare))).toEqual({ id: 1, name: 'bare' });

    class Point { x = 1; y = 2.5; }
    Object.defineProperty(Point.prototype, 'z', { value: 3, enumerable: true, configurable: true });
    for (let i = 0; i < 3; i++) {
      const decoded = decodeFast(encodeFast(new Point() as unknown as Record<string, unknown>));
      expect(decoded).toEqual({ x: 1, y: 2.5 });
    }
  });

  it('preserves own enumerable property semantics when checking cached shapes', () => {
    const inherited = Object.create({ inherited: true }) as Record<string, unknown>;
    inherited.id = 1;
    const encoded = encodeFast(inherited);
    const decoded = decodeFast(encoded);
    expect(Object.keys(decoded)).toEqual(['id']);
    expect(decoded.id).toBe(1);
    expect(Object.hasOwn(decoded, 'inherited')).toBe(false);

    const sameKeysDifferentOrder = { name: 'Ada', id: 1 };
    const first = { id: 1, name: 'Ada' };
    encodeFast(first);
    expect(decodeFast(encodeFast(sameKeysDifferentOrder))).toEqual(sameKeysDifferentOrder);
  });

  it('round-trips homogeneous and heterogeneous arrays in one frame', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      score: i % 5 === 0 ? i : i * 1.5,
      active: i % 2 === 0,
      label: i % 3 === 0 ? `значение-${i}` : `row-${i}`,
    }));
    const frame = encodeFast(rows).slice();
    expect(Array.from(encodeFast(rows))).toEqual(Array.from(frame));
    expect(decodeFast<typeof rows>(frame)).toEqual(rows);
    expect(Object.keys(decodeFast<typeof rows>(frame)[0]!)).toEqual(['id', 'score', 'active', 'label']);

    // Int-to-float promotion for numeric fields.
    expect(decodeFast<Array<{ v: number }>>(encodeFast([{ v: 1 }, { v: 2 }]))).toEqual([{ v: 1 }, { v: 2 }]);
    expect(decodeFast<Array<{ v: number }>>(encodeFast([{ v: 1 }, { v: 2.5 }]))).toEqual([{ v: 1 }, { v: 2.5 }]);

    expect(decodeFast<unknown[]>(encodeFast([]))).toEqual([]);
    expect(decodeFast<unknown[]>(encodeFast([{}, {}]))).toEqual([{}, {}]);
    expect(decodeFast<unknown[]>(encodeFast([{}, []]))).toEqual([{}, []]);

    expect(decodeFast<Array<Record<string, unknown>>>(encodeFast([{ a: 1 }, { a: 'x' }]))).toEqual([{ a: 1 }, { a: 'x' }]);
    expect(decodeFast<Array<Record<string, unknown>>>(encodeFast([{ a: 1 }, { b: 1 }]))).toEqual([{ a: 1 }, { b: 1 }]);
    expect(decodeFast<Array<Record<string, unknown>>>(encodeFast([{ a: 1 }, { a: 1, b: 2 }]))).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });

  it('rejects malformed homogeneous array frames', () => {
    const rows = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
    const frame = encodeFast(rows).slice();
    expect(frame[0]).toBe(0);
    expect(frame[1]).toBe(0xfe);
    expect(frame[2]).toBe(1); // kind 1 shared-header object array
    expect(() => decodeFast(frame.subarray(0, frame.byteLength - 1))).toThrowError();
    const trailing = new Uint8Array(frame.byteLength + 1);
    trailing.set(frame);
    expect(() => decodeFast(trailing)).toThrowError(/trailing/);
    const inflated = new Uint8Array(frame);
    // Prefix 00 FE kind=1 (3 bytes), header [I32,'id',0] + [STR,'name',0] + final 0 = 11 bytes.
    new DataView(inflated.buffer).setUint32(14, 1_000_000, true);
    expect(() => decodeFast(inflated)).toThrowError(/remaining input/);
  });

  it('round-trips root arrays through fast paths and rejects malformed array frames', () => {
    const samples: unknown[][] = [
      [],
      [1, 2, 3],
      ['a', 'b'],
      [true, false],
      [1, 'x', null, undefined],
      [{ a: 1 }, { a: 2 }],
      [{ a: 1 }, { b: 2 }],
      [[1, 2], [3]],
    ];
    for (const sample of samples) {
      for (let pass = 0; pass < 3; pass++) {
        const frame = encodeFast(sample).slice();
        expect(frame[0]).toBe(0);
        expect(frame[1]).toBe(0xfe);
        expect(decodeFast<unknown[]>(frame)).toEqual(sample);
        expect(decodeFast<unknown[]>(new Uint8Array(frame).buffer)).toEqual(sample);
      }
    }
    expect(() => decodeFast(new Uint8Array([0, 0xfe]))).toThrowError(/array kind/i);
    expect(() => decodeFast(new Uint8Array([0, 0xfe, 0, 0, 0, 0, 0, 1]))).toThrowError(/trailing/);
    expect(() => decodeFast(new Uint8Array([0, 0xfe, 3, 4, 0x40, 0x42, 0x0f, 0x00]))).toThrowError();
    expect(decodeFast<Array<Record<string, unknown>>>(encodeFast([{ a: 1 }, { a: 2 }]))).toEqual([{ a: 1 }, { a: 2 }]);
  });
});
