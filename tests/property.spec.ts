/// <reference types="jasmine" />

import { decode, decodeMany, encode, encodeMany } from '../src/index.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function expectEquivalent(actual: unknown, expected: unknown, path = '$'): void {
  if (Object.is(actual, expected)) return;
  if (typeof actual === 'number' && typeof expected === 'number' && Number.isNaN(actual) && Number.isNaN(expected)) return;
  if (actual instanceof Date && expected instanceof Date) {
    expect(Object.is(actual.getTime(), expected.getTime()) || (Number.isNaN(actual.getTime()) && Number.isNaN(expected.getTime())))
      .withContext(`${path}: Date`).toBe(true);
    return;
  }
  if (typeof actual === 'symbol' && typeof expected === 'symbol') {
    expect(actual).toBe(expected);
    return;
  }
  if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) {
    expect(actual.constructor.name).withContext(`${path}: typed array type`).toBe(expected.constructor.name);
    expect(actual.byteLength).withContext(`${path}: typed array length`).toBe(expected.byteLength);
    const a = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
    const e = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
    expect([...a]).withContext(`${path}: typed array bytes`).toEqual([...e]);
    return;
  }
  if (actual instanceof Map && expected instanceof Map) {
    expect(actual.size).withContext(`${path}: Map size`).toBe(expected.size);
    const aEntries = [...actual.entries()];
    const eEntries = [...expected.entries()];
    for (let i = 0; i < eEntries.length; i++) {
      expectEquivalent(aEntries[i]![0], eEntries[i]![0], `${path}.key${i}`);
      expectEquivalent(aEntries[i]![1], eEntries[i]![1], `${path}.value${i}`);
    }
    return;
  }
  if (actual instanceof Set && expected instanceof Set) {
    expect(actual.size).withContext(`${path}: Set size`).toBe(expected.size);
    const aValues = [...actual];
    const eValues = [...expected];
    for (let i = 0; i < eValues.length; i++) expectEquivalent(aValues[i], eValues[i], `${path}.set${i}`);
    return;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    expect(actual).withContext(`${path}: array length`).toHaveSize(expected.length);
    for (let i = 0; i < expected.length; i++) expectEquivalent(actual[i], expected[i], `${path}[${i}]`);
    return;
  }
  if (actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object') {
    const aKeys = Object.keys(actual);
    const eKeys = Object.keys(expected);
    expect(aKeys).withContext(`${path}: keys`).toEqual(eKeys);
    for (const key of eKeys) {
      expectEquivalent((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${path}.${key}`);
    }
    return;
  }
  expect(actual).withContext(path).toBe(expected);
}

function createGenerator(seed: number) {
  const rand = mulberry32(seed);
  const ri = (max: number): number => Math.floor(rand() * max);
  const pick = <T>(items: readonly T[]): T => items[ri(items.length)]!;
  const genString = (): string => {
    const chars = ['a', 'b', 'Z', '0', 'é', '世', '😀', '﻿', '\0', ' '];
    const len = ri(8);
    let out = '';
    for (let i = 0; i < len; i++) out += pick(chars);
    return out;
  };
  const genNumber = (): number => pick([
    0, -0, 1, -1, 127, -128, 2147483647, -2147483648, 2147483648, 1.25, -0.5,
    Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, 1e100, Infinity, -Infinity,
  ]);
  const genBigInt = (): bigint => {
    const base = BigInt(ri(1_000_000) - 500_000);
    return rand() < 0.5 ? base : base * 100000000000000000000n;
  };
  const genLeaf = (): unknown => {
    switch (ri(10)) {
      case 0: return null;
      case 1: return undefined;
      case 2: return ri(2) === 0;
      case 3: return genNumber();
      case 4: return genString();
      case 5: return genBigInt();
      case 6: return Symbol.for(`sym-${ri(8)}`);
      case 7: return new Date(ri(2_000_000) - 1_000_000);
      case 8: return new Uint8Array(Array.from({ length: ri(5) }, () => ri(256)));
      default: return new Int16Array(Array.from({ length: ri(5) }, () => ri(65536) - 32768));
    }
  };
  const genValue = (depth: number): unknown => {
    const r = ri(10);
    if (depth <= 0 || r < 6) return genLeaf();
    if (r < 8) {
      const out: Record<string, unknown> = {};
      const count = ri(5);
      for (let i = 0; i < count; i++) out[`k${i}`] = genValue(depth - 1);
      return out;
    }
    if (r === 8) {
      return Array.from({ length: ri(5) }, () => genValue(depth - 1));
    }
    if (r === 9 && rand() < 0.5) {
      return new Map(Array.from({ length: ri(4) }, (_, i) => [`k${i}`, genValue(depth - 1)] as const));
    }
    return new Set(Array.from({ length: ri(4) }, () => genValue(depth - 1)));
  };
  return { rand, ri, genValue };
}

describe('structural properties', () => {
  it('round-trips generated values and preserves canonical encoding on re-encode', () => {
    const { genValue } = createGenerator(0x5eed1234);
    const values = Array.from({ length: 80 }, (_, i) => ({ id: i, value: genValue(2) }));

    for (const value of values) {
      const frame = encode(value);
      const decoded = decode<typeof value>(frame);
      expectEquivalent(decoded, value);

      const reencoded = encode(decoded);
      expect([...reencoded]).withContext('canonical re-encode').toEqual([...new Uint8Array(frame)]);
    }

    const rows = values.slice(0, 20);
    const manyFrame = encodeMany(rows);
    const decodedRows = decodeMany<typeof rows[number]>(manyFrame);
    expectEquivalent(decodedRows, rows);
    expect([...new Uint8Array(encodeMany(decodedRows))]).toEqual([...new Uint8Array(manyFrame)]);
  });

  it('keeps encoding deterministic across shape-cache churn and alternating layouts', () => {
    const left = { id: 1, name: 'left', nested: { ok: true }, list: [1, 2, 3] };
    const right = { id: 2, name: 'right', nested: { ok: false }, list: ['a', 'b'] };
    const leftBytes = [...encode(left)];
    const rightBytes = [...encode(right)];

    for (let i = 0; i < 300; i++) {
      const churn: Record<string, unknown> = {};
      for (let j = 0; j < 4; j++) churn[`churn_${i}_${j}`] = i + j;
      encode(churn);
    }
    expect([...encode(left)]).toEqual(leftBytes);
    expect([...encode(right)]).toEqual(rightBytes);

    for (let i = 0; i < 20; i++) {
      const first = decode<typeof left>(encode(left));
      const second = decode<typeof right>(encode(right));
      expectEquivalent(first, left);
      expectEquivalent(second, right);
      expect([...encode(left)]).toEqual(leftBytes);
      expect([...encode(right)]).toEqual(rightBytes);
    }
  });

  it('preserves key order and distinguishes different key layouts', () => {
    const ab = { a: 1, b: 2 };
    const ba = { b: 2, a: 1 };
    const abBytes = new Uint8Array(encode(ab));
    const baBytes = new Uint8Array(encode(ba));
    expect([...abBytes]).not.toEqual([...baBytes]);
    expect(Object.keys(decode<{ a: number; b: number }>(abBytes))).toEqual(['a', 'b']);
    expect(Object.keys(decode<{ a: number; b: number }>(baBytes))).toEqual(['b', 'a']);
    expect(decode<{ a: number; b: number }>(abBytes)).toEqual(ab);
    expect(decode<{ a: number; b: number }>(baBytes)).toEqual(ba);
  });
});
