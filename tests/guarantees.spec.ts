/// <reference types="jasmine" />

import {
  BinaryCodecError,
  decode,
  decodeMany,
  decodeFast,
  decodeFastMany,
  encode,
  encodeMany,
  encodeManyTo,
  encodeFast,
  encodeFastMany,
  encodeTo,
  Writer,
} from '../src/index.js';

describe('supported value round-trip guarantees', () => {
  it('preserves number values, including int32/float64 boundaries and special values', () => {
    const numbers = [
      0, -0, 1, -1, 2147483647, -2147483648, 2147483648, -2147483649,
      2 ** 32, -(2 ** 32), 2 ** 52, 2 ** 52 + 1, Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER, 1.5, Number.MIN_VALUE, Number.MAX_VALUE,
      Number.EPSILON, Number.NaN, Infinity, -Infinity,
    ];
    for (const value of numbers) {
      for (const payload of [{ n: value, list: [value], mixed: [1, value] }]) {
        for (let pass = 0; pass < 3; pass++) {
          const out = decode<typeof payload>(encode(payload));
          expect(Object.is(out.n, value) || (Number.isNaN(value) && Number.isNaN(out.n))).toBe(true);
          expect(Object.is(out.list[0], value) || (Number.isNaN(value) && Number.isNaN(out.list[0]!))).toBe(true);
          expect(Object.is(out.mixed[1], value) || (Number.isNaN(value) && Number.isNaN(out.mixed[1]!))).toBe(true);
        }
      }
    }
    const rows = [{ v: 1 }, { v: 1.5 }, { v: -0 }, { v: Number.NaN }, { v: 2 ** 40 }];
    const outRows = decodeMany<{ v: number }>(encodeMany(rows));
    expect(Object.is(outRows[2]!.v, -0)).toBe(true);
    expect(Number.isNaN(outRows[3]!.v)).toBe(true);
    expect(outRows[4]!.v).toBe(2 ** 40);
  });

  it('preserves UTF-8 strings, embedded NUL, and normalizes lone surrogates', () => {
    const strings = ['', 'ascii', 'héllo — 世界 🚀', 'a\0b', '\0', 'привет', 'x'.repeat(32), 'x'.repeat(33), 'é'.repeat(100)];
    for (const value of strings) {
      expect(decode<{ s: string }>(encode({ s: value })).s).toBe(value);
      expect(decode<{ s: string[] }>(encode({ s: [value] })).s).toEqual([value]);
    }
    expect(decode<{ s: string }>(encode({ s: 'a\ud800b\udfffc' })).s).toBe('a�b�c');
    expect(() => encode({ s: 'a'.repeat(65536) })).toThrowError(/uint16/);
    expect(() => encode({ s: 'é'.repeat(32768) })).toThrowError(/uint16/);
    const max = 'a'.repeat(65535);
    expect(decode<{ s: string }>(encode({ s: max })).s).toBe(max);
  });

  it('rejects malformed UTF-8 in strings and field names', () => {
    const malformed = [
      [0xc0, 0xaf], [0xc1, 0xbf], [0xc2], [0x80], [0xbf], [0xe0, 0x80, 0xaf],
      [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf0, 0x80, 0x80, 0xaf],
      [0xf4, 0x90, 0x80, 0x80], [0xf5, 0x80, 0x80, 0x80], [0xff],
      [0xc2, 0x41], [0xe2, 0x28, 0xa1], [0xf0, 0x28, 0x8c, 0x28],
    ];
    for (const seq of malformed) {
      const frame = new Uint8Array([4, 115, 0, 0, seq.length & 0xff, seq.length >>> 8, ...seq]);
      expect(() => decodeFast(frame)).toThrow();
      const fieldName = new Uint8Array([2, ...seq, 0, 0]);
      expect(() => decodeFast(fieldName)).toThrow();
    }
    const longMalformed = new Uint8Array([4, 115, 0, 0, 35, 0, ...new Array<number>(32).fill(0x61), 0xc2, 0x41, 0x61]);
    expect(() => decodeFast(longMalformed)).toThrow();
    const longBadName = new Uint8Array([2, ...new Array<number>(32).fill(0x61), 0xc2, 0x41, 0, 0]);
    expect(() => decodeFast(longBadName)).toThrow();
  });

  it('preserves BigInt sign, magnitude, zero, and maximum size', () => {
    const values = [0n, 1n, -1n, 255n, -256n, 1n << 63n, -(1n << 63n), 1n << 512n, -(1n << 512n), 2n ** 8200n];
    for (const value of values) {
      const out = decode<{ b: bigint; list: bigint[]; map: Map<bigint, bigint>; set: Set<bigint> }>(
        encode({ b: value, list: [value], map: new Map([[value, value]]), set: new Set([value]) }),
      );
      expect(out.b).toBe(value);
      expect(out.list).toEqual([value]);
      expect(out.map.get(value)).toBe(value);
      expect(out.set.has(value)).toBe(true);
    }
    const max = (1n << (65535n * 8n)) - 1n;
    expect(decode<{ b: bigint }>(encode({ b: max })).b).toBe(max);
    expect(() => encode({ b: 1n << (65535n * 8n) })).toThrowError(/uint16/);
  });

  it('preserves global/well-known symbol identity and local descriptions', () => {
    const global = Symbol.for('jargon.global');
    const emptyGlobal = Symbol.for('');
    const local = Symbol('local');
    const localEmpty = Symbol('');
    const noDescription = Symbol();
    const out = decode<{ g: symbol; eg: symbol; l: symbol; le: symbol; nd: symbol; wk: symbol; list: symbol[] }>(
      encode({ g: global, eg: emptyGlobal, l: local, le: localEmpty, nd: noDescription, wk: Symbol.iterator, list: [global, Symbol.asyncIterator] }),
    );
    expect(out.g).toBe(global);
    expect(out.eg).toBe(emptyGlobal);
    expect(out.l.description).toBe('local');
    expect(out.le.description).toBe('');
    expect(out.nd.description).toBeUndefined();
    expect(out.wk).toBe(Symbol.iterator);
    expect(out.list[0]).toBe(global);
    expect(out.list[1]).toBe(Symbol.asyncIterator);
    for (const name of ['iterator', 'asyncIterator', 'hasInstance', 'toStringTag', 'species', 'match', 'replace', 'split', 'search', 'toPrimitive'] as const) {
      const sym = Symbol[name];
      expect(decode<{ s: symbol }>(encode({ s: sym })).s).toBe(sym);
    }
  });

  it('preserves Date timestamps, invalid dates, Map/Set order, and special keys', () => {
    const dates = [new Date(0), new Date(-1), new Date(8640000000000000), new Date(-8640000000000000), new Date('2026-12-18T12:00:00.000Z'), new Date(Number.NaN)];
    for (const date of dates) {
      const out = decode<{ d: Date }>(encode({ d: date })).d;
      expect(out).toBeInstanceOf(Date);
      expect(Object.is(out.getTime(), date.getTime()) || (Number.isNaN(date.getTime()) && Number.isNaN(out.getTime()))).toBe(true);
    }
    const map = new Map<unknown, unknown>([
      [1, 'one'], ['two', 2], [null, undefined], [undefined, null], [true, false], [3n, new Date(5)],
      [Symbol.for('mk'), ['a', { b: 'c' }]], [Number.NaN, 'nan'], [new Map([['inner', new Set([1, 2n])]]), 'objkey'],
    ]);
    const set = new Set<unknown>([1, 'x', null, undefined, true, 3n, Symbol.for('sk'), new Date(7), [1, 2], { a: 1 }, Number.NaN, -0, Infinity]);
    for (let pass = 0; pass < 3; pass++) {
      const out = decode<{ map: Map<unknown, unknown>; set: Set<unknown>; emptyMap: Map<unknown, unknown>; emptySet: Set<unknown> }>(
        encode({ map, set, emptyMap: new Map(), emptySet: new Set() }),
      );
      expect(out.map.size).toBe(map.size);
      expect([...out.map.keys()].slice(0, 5)).toEqual([1, 'two', null, undefined, true]);
      expect(out.map.get(1)).toBe('one');
      expect(out.map.get('two')).toBe(2);
      expect(out.map.has(null)).toBe(true);
      expect(out.map.get(null)).toBeUndefined();
      expect(out.map.has(undefined)).toBe(true);
      expect(out.map.get(undefined)).toBeNull();
      expect(out.map.get(true)).toBe(false);
      expect((out.map.get(3n) as Date).getTime()).toBe(5);
      expect(out.map.get(Symbol.for('mk'))).toEqual(['a', { b: 'c' }]);
      expect(out.map.get(Number.NaN)).toBe('nan');
      const nestedKey = [...out.map.keys()].find((key) => key instanceof Map) as Map<unknown, unknown> | undefined;
      expect(nestedKey).toBeInstanceOf(Map);
      expect(nestedKey!.get('inner')).toBeInstanceOf(Set);
      expect((nestedKey!.get('inner') as Set<unknown>).has(1)).toBe(true);
      expect((nestedKey!.get('inner') as Set<unknown>).has(2n)).toBe(true);
      expect(out.set.size).toBe(set.size);
      for (const item of [1, 'x', null, undefined, true, 3n, Symbol.for('sk'), Number.NaN, Infinity, 0]) {
        expect(out.set.has(item)).toBe(true);
      }
      expect([...out.set].some((item) => item instanceof Date && item.getTime() === 7)).toBe(true);
      expect(out.emptyMap.size).toBe(0);
      expect(out.emptySet.size).toBe(0);
    }
  });

  it('preserves every typed-array subtype, offsets, values, and alignment', () => {
    const cases: ArrayBufferView[] = [
      new Int8Array([-128, -1, 0, 127]),
      new Uint8Array([0, 1, 255]),
      new Uint8ClampedArray([0, 255, 1]),
      new Int16Array([-32768, 0, 32767]),
      new Uint16Array([0, 65535]),
      new Int32Array([-2147483648, 0, 2147483647]),
      new Uint32Array([0, 4294967295]),
      new Float32Array([-0, 0, 1.5, Number.NaN, Infinity, -Infinity, Math.PI]),
      new Float64Array([-0, 0, Math.PI, Number.MIN_VALUE, Number.MAX_VALUE, Number.NaN, Infinity, -Infinity]),
      new BigInt64Array([-(1n << 63n), -1n, 0n, (1n << 63n) - 1n]),
      new BigUint64Array([0n, 1n, (1n << 64n) - 1n]),
      new Uint16Array(0),
      new Uint32Array([1, 2, 3, 4, 5]).subarray(1, 4),
      new Float64Array(new ArrayBuffer(32), 8, 2),
    ];
    for (const source of cases) {
      for (let pass = 0; pass < 3; pass++) {
        const out = decode<{ t: ArrayBufferView }>(encode({ t: source })).t;
        expect(out.constructor.name).toBe(source.constructor.name);
        expect(out.byteOffset).toBe(0);
        expect(out.byteLength).toBe(source.byteLength);
        const srcBytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const outBytes = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        expect([...outBytes]).toEqual([...srcBytes]);
      }
    }
    expect(() => encode({ t: new Uint8Array(1_000_001) })).toThrowError(/limit/);
    expect(decode<{ t: Uint8Array }>(encode({ t: new Uint8Array(1_000_000) })).t).toHaveSize(1_000_000);
  });

  it('preserves object own keys, __proto__ safety, sparse arrays, and collection shapes', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.a = 1; bare.b = 'x';
    const bareOut = decode<Record<string, unknown>>(encode(bare));
    expect(bareOut).toEqual({ a: 1, b: 'x' });
    expect(Object.getPrototypeOf(bareOut)).toBe(Object.prototype);

    const protoObj: Record<string, unknown> = { id: 1 };
    Object.defineProperty(protoObj, '__proto__', { value: { nested: 1 }, enumerable: true, configurable: true, writable: true });
    for (let pass = 0; pass < 3; pass++) {
      const out = decode<Record<string, unknown>>(encode(protoObj));
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect(Object.hasOwn(out, '__proto__')).toBe(true);
      expect(out['__proto__']).toEqual({ nested: 1 });
    }

    const sparse = [ , 1, , 'x'];
    const sparseOut = decode<{ a: unknown[] }>(encode({ a: sparse })).a;
    expect(sparseOut).toEqual([undefined, 1, undefined, 'x']);
    expect(Object.keys(sparseOut)).toEqual(['0', '1', '2', '3']);

    const arrays = {
      empty: [], nested: [[], [[]]], homogeneous: [1, 2, 3], mixed: [1, 'x', null, 2n, Symbol.for('a')],
      objectsH: [{ a: 1, b: 'x' }, { a: 2, b: 'y' }],
      objectsHetero: [{ a: 1 }, { b: 'x' }],
      objectRows: [{ id: 1, m: new Map([[1, 2]]), s: new Set([1n]), t: new Uint16Array([1, 2]) }, { id: 2, m: new Map(), s: new Set([3]), t: new Uint16Array([3]) }],
    };
    const arraysOut = decode<typeof arrays>(encode(arrays));
    expect(arraysOut.empty).toEqual([]);
    expect(arraysOut.nested).toEqual([[], [[]]]);
    expect(arraysOut.homogeneous).toEqual([1, 2, 3]);
    expect(arraysOut.mixed[0]).toBe(1);
    expect(arraysOut.mixed[1]).toBe('x');
    expect(arraysOut.mixed[2]).toBeNull();
    expect(arraysOut.mixed[3]).toBe(2n);
    expect(arraysOut.mixed[4]).toBe(Symbol.for('a'));
    expect(arraysOut.objectsH).toEqual([{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
    expect(arraysOut.objectsHetero).toEqual([{ a: 1 }, { b: 'x' }]);
    expect(arraysOut.objectRows[0]!.m).toBeInstanceOf(Map);
    expect(arraysOut.objectRows[1]!.s).toBeInstanceOf(Set);
    expect(arraysOut.objectRows[0]!.t).toBeInstanceOf(Uint16Array);
  });

  it('rejects cycles and excessive nesting, and keeps encode/decode APIs symmetric', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encode({ c: cyclic })).toThrowError(/Maximum encode depth exceeded/);
    const cyclicMap = new Map<unknown, unknown>();
    cyclicMap.set('self', cyclicMap);
    expect(() => encode({ c: cyclicMap })).toThrowError(/Maximum encode depth exceeded/);

    const complete = {
      n: -0, s: 'héllo世界😀\0', b: 123n, sym: Symbol.for('api'), local: Symbol.for('local'),
      nil: null, undef: undefined, date: new Date(123456789), bad: new Date(0),
      map: new Map([['a', new Set([1n, null])]]), set: new Set([1, Symbol.iterator]),
      ta: new Uint32Array([1, 2, 3]), f: new Float64Array([-0, Number.NaN]),
    };
    expect([...encode(complete)]).toEqual([...encodeFast(complete)]);
    const encoded = encode(complete);
    expect(decode<typeof complete>(encode(complete, { limits: {} }))).toEqual(decode<typeof complete>(encoded));
    expect(decode<typeof complete>(encodeTo(complete, new Writer()))).toEqual(decode<typeof complete>(encoded));

    const rows = [complete, { a: 1 }, { a: null }, {}];
    const frame = encodeMany(rows);
    expect([...new Uint8Array(frame)]).toEqual([...encodeFastMany(rows)]);
    expect(decodeMany<typeof complete>(encodeMany(rows, { limits: {} }))).toEqual(decodeMany<typeof complete>(frame));
    expect(decodeMany<typeof complete>(encodeManyTo(rows, new Writer()))).toEqual(decodeMany<typeof complete>(frame));
    expect(decodeFastMany(encodeFastMany(rows))).toEqual(decodeMany(frame));

    for (const bad of [{ maxBytes: Number.NaN }, { maxDepth: -1 }, { maxCollectionLength: Infinity }, { maxStringBytes: 1.5 }, { maxFields: Number.NaN }]) {
      expect(() => encode(complete, { limits: bad })).toThrowError(BinaryCodecError);
    }
  });
});
