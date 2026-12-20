/// <reference types="jasmine" />

import {
  BinaryCodecError,
  decode,
  decodeMany,
  encode,
  encodeMany,
} from '../src/index.js';

describe('cross-runtime behavior', () => {
  it('provides Web-standard text and binary globals in this runtime', () => {
    expect(typeof TextEncoder).toBe('function');
    expect(typeof TextDecoder).toBe('function');
    expect(typeof Uint8Array).toBe('function');
    expect(typeof BigInt).toBe('function');
    expect(typeof Map).toBe('function');
    expect(typeof Set).toBe('function');
  });

  it('round-trips core object values without Node-only dependencies', () => {
    const value = {
      id: 42,
      name: 'Ada — 世界 🚀',
      active: true,
      score: -0,
      missing: undefined,
      nil: null,
      big: 12345678901234567890n,
      sym: Symbol.for('cross-runtime'),
      date: new Date('2026-12-18T12:00:00.000Z'),
      map: new Map<unknown, unknown>([['one', 1], [2n, new Set([1, 'x'])]]),
      set: new Set<unknown>([1, 2n, null]),
      ints: new Int16Array([-1, 0, 1]),
      floats: new Float64Array([Math.PI, Number.NaN, -0]),
      list: [true, false, 'x', null, undefined, 3n],
    };
    for (let pass = 0; pass < 3; pass++) {
      const out = decode<typeof value>(encode(value));
      expect(out.id).toBe(42);
      expect(out.name).toBe('Ada — 世界 🚀');
      expect(out.active).toBe(true);
      expect(Object.is(out.score, -0)).toBe(true);
      expect(Object.hasOwn(out, 'missing')).toBe(true);
      expect(out.missing).toBeUndefined();
      expect(out.nil).toBeNull();
      expect(out.big).toBe(12345678901234567890n);
      expect(out.sym).toBe(Symbol.for('cross-runtime'));
      expect(out.date).toBeInstanceOf(Date);
      expect(out.date.getTime()).toBe(value.date.getTime());
      expect(out.map).toBeInstanceOf(Map);
      expect(out.map.get('one')).toBe(1);
      expect(out.map.get(2n)).toBeInstanceOf(Set);
      expect([...(out.map.get(2n) as Set<unknown>)]).toEqual([1, 'x']);
      expect([...out.set]).toEqual([1, 2n, null]);
      expect(out.ints).toBeInstanceOf(Int16Array);
      expect([...out.ints]).toEqual([-1, 0, 1]);
      expect(out.floats).toBeInstanceOf(Float64Array);
      expect(out.floats[0]).toBe(Math.PI);
      expect(Number.isNaN(out.floats[1])).toBe(true);
      expect(Object.is(out.floats[2], -0)).toBe(true);
      expect(out.list[0]).toBe(true);
      expect(out.list[3]).toBeNull();
      expect(out.list[4]).toBeUndefined();
      expect(out.list[5]).toBe(3n);
    }
  });

  it('round-trips collections and is deterministic in this runtime', () => {
    const rows = [
      { id: 1, values: [1, 2, 3], meta: new Map([['a', 1n]]) },
      { id: 2, values: [4], meta: new Set([true, null]) },
      { id: 3, values: [], meta: { ok: false } },
    ];
    const first = encodeMany(rows);
    for (let pass = 0; pass < 3; pass++) {
      const out = decodeMany<{ id: number; values: number[]; meta: unknown }>(encodeMany(rows));
      expect(out).toHaveSize(3);
      expect(out[0]!.id).toBe(1);
      expect(out[0]!.values).toEqual([1, 2, 3]);
      expect(out[0]!.meta).toBeInstanceOf(Map);
      expect((out[0]!.meta as Map<string, bigint>).get('a')).toBe(1n);
      expect(out[1]!.meta).toBeInstanceOf(Set);
      expect(out[2]!.values).toEqual([]);
      expect([...new Uint8Array(encodeMany(rows))]).toEqual([...new Uint8Array(first)]);
    }
  });

  it('reports malformed input and limit violations consistently', () => {
    const sample = { a: [1, 2, 3], s: 'hello' };
    const bytes = encode(sample);
    expect(() => decode(bytes.subarray(0, bytes.byteLength - 1))).toThrow();
    expect(() => decode(new Uint8Array([...bytes, 0]))).toThrowError(/trailing/);
    expect(() => encode(sample, { limits: { maxBytes: 1 } })).toThrowError(BinaryCodecError);
    expect(() => encode(sample, { limits: { maxFields: 1 } })).toThrowError(BinaryCodecError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encode({ cyclic })).toThrowError(/Maximum encode depth exceeded/);
  });
});
