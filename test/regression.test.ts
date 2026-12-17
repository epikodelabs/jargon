/// <reference types="jasmine" />

// Regression tests for the fixes applied on top of the reviewed revision:
//   1. compiled key checks are prototype-pollution safe (was: inherited keys could
//      fill a missing trailing own-key slot and embed inherited values)
//   2. getters that change value between the schema scan and the write are rejected
//      instead of silently emitting a type/payload mismatch
//   3. encode/decode recursion is depth-capped (RangeError instead of stack overflow)
//   4. decodeMany validates every row against a supplied schema, not just rows[0]

import { decodeSimple, decodeSimpleMany, encodeSimple, encodeSimpleMany } from '../src/simple.js';
import { decode, decodeMany, defineSchema, encode, encodeMany, encodeManyTo, encodeTo, Writer } from '../src/index.js';

function withProtoPollution<T>(key: string, value: unknown, fn: () => T): T {
  Object.defineProperty(Object.prototype, key, {
    value, enumerable: true, configurable: true, writable: true,
  });
  try {
    return fn();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}

describe('compiled encoder pollution safety', () => {
  it('does not embed inherited values when pollution fills a missing trailing field', () => {
    encodeSimple({ a: 1, b: 2 });
    encodeSimple({ a: 3, b: 4 }); // shape compiled at uses >= 2
    const decoded = withProtoPollution('b', 99, () => decodeSimple(encodeSimple({ a: 5 })));
    expect(Object.hasOwn(decoded, 'b')).toBe(false);
    expect(decoded.a).toBe(5);
    expect(Object.keys(decoded)).toEqual(['a']);
  });

  it('does not embed inherited values in nested objects on the compiled path', () => {
    const warm = { n: { a: 1, b: 2 } };
    encodeSimple(warm);
    encodeSimple(warm);
    const decoded = withProtoPollution('b', 99, () => decodeSimple(encodeSimple({ n: { a: 7 } })));
    expect(Object.hasOwn(decoded.n as Record<string, unknown>, 'b')).toBe(false);
    expect((decoded.n as Record<string, unknown>).a).toBe(7);
  });

  it('does not embed inherited values in collection rows on the compiled path', () => {
    const rows = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
    encodeSimpleMany(rows);
    encodeSimpleMany(rows);
    const decoded = withProtoPollution('b', 99, () => decodeSimpleMany(encodeSimpleMany([{ a: 5 }])));
    expect(decoded.length).toBe(1);
    expect(Object.hasOwn(decoded[0]!, 'b')).toBe(false);
    expect(decoded[0]!.a).toBe(5);
  });

  it('does not embed inherited properties from custom prototypes on compiled encodeSimple', () => {
    encodeSimple({ a: 1, b: 2 });
    encodeSimple({ a: 3, b: 4 });
    const custom = Object.create({ b: 99 }) as Record<string, unknown>;
    custom.a = 5;
    const decoded = decodeSimple(encodeSimple(custom));
    expect(Object.keys(decoded)).toEqual(['a']);
    expect(decoded.a).toBe(5);
  });

  it('does not embed inherited properties from custom prototypes in flat or composite collections', () => {
    encodeSimpleMany([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    encodeSimpleMany([{ a: 5, b: 6 }, { a: 7, b: 8 }]);
    const custom = Object.create({ b: 99 }) as Record<string, unknown>;
    custom.a = 5;
    const flatDecoded = decodeSimpleMany(encodeSimpleMany([custom]));
    expect(flatDecoded).toEqual([{ a: 5 }]);

    const compRows = [{ a: 1, tags: ['x'] }, { a: 2, tags: ['y'] }];
    encodeSimpleMany(compRows);
    encodeSimpleMany(compRows);
    const compCustom = Object.create({ tags: ['leaked'] }) as Record<string, unknown>;
    compCustom.a = 9;
    const compDecoded = decodeSimpleMany(encodeSimpleMany([compCustom]));
    expect(compDecoded).toEqual([{ a: 9 }]);
  });
});

describe('value stability between schema scan and write', () => {
  it('throws when a getter returns a different value on the write pass', () => {
    let flip = false;
    const obj: Record<string, unknown> = {};
    Object.defineProperty(obj, 'gg', {
      get: () => { flip = !flip; return flip ? 1 : 'zz'; },
      enumerable: true, configurable: true,
    });
    // Non-plain prototype forces the generic single-pass path, which reads each
    // property twice; the write must refuse to emit a mismatched frame.
    const holder = Object.create({ marker: true }) as Record<string, unknown>;
    holder.gg = obj;
    expect(() => encodeSimple(holder)).toThrowError(/changed between schema scan and write/);
  });

  it('encodes getters whose value is stable across reads', () => {
    const obj: Record<string, unknown> = {};
    Object.defineProperty(obj, 'st', { get: () => 42, enumerable: true, configurable: true });
    const decoded = decodeSimple(encodeSimple(obj));
    expect(decoded.st).toBe(42);
  });
});

describe('encode/decode depth caps', () => {
  const buildDeep = (depth: number): unknown[] => {
    let v: unknown[] = [1];
    for (let i = 0; i < depth; i++) v = [v];
    return v;
  };

  it('rejects encoding beyond the depth cap with a clean RangeError', () => {
    expect(() => encodeSimple({ a: buildDeep(600) })).toThrowError(/Maximum encode depth exceeded/);
  });

  it('still encodes and decodes payloads within the cap', () => {
    const decoded = decodeSimple(encodeSimple({ a: buildDeep(400) })) as { a: unknown[] };
    let node: unknown = decoded.a;
    for (let i = 0; i <= 400; i++) node = (node as unknown[])[0]!;
    expect(node).toBe(1);
  });

  it('rejects decoding frames deeper than the cap with a clean RangeError', () => {
    // Hand-build a frame for {a: [[[[...]]]]} with 600 nested arrays:
    // per level: kind 0, uint32 count=1, element type 6 (T_ARRAY); innermost is a
    // one-element int32 primitive array.
    const header = [6, 97, 0, 0];
    const levels: number[] = [];
    for (let i = 0; i < 599; i++) levels.push(0, 1, 0, 0, 0, 6);
    const inner = [3, 2, 1, 0, 0, 0, 1, 0, 0, 0];
    const frame = new Uint8Array([...header, ...levels, ...inner]);
    expect(() => decodeSimple(frame)).toThrowError(/Maximum decode depth exceeded/);
  });

  it('decodes hand-built frames within the cap', () => {
    const header = [6, 97, 0, 0];
    const levels: number[] = [];
    for (let i = 0; i < 399; i++) levels.push(0, 1, 0, 0, 0, 6);
    const inner = [3, 2, 1, 0, 0, 0, 1, 0, 0, 0];
    const frame = new Uint8Array([...header, ...levels, ...inner]);
    const decoded = decodeSimple(frame) as { a: unknown[] };
    let node: unknown = decoded.a;
    for (let i = 0; i < 400; i++) node = (node as unknown[])[0]!;
    expect(node).toBe(1);
  });
});

describe('encode and decode schema validation scope', () => {
  it('rejects decodeMany recursive frames whose later rows violate the supplied schema', () => {
    const bytes = encodeSimpleMany([{ a: 1 }, { b: 'x' }]);
    expect(() => decodeMany(bytes, { schema: { fields: ['a'], version: 1 } }))
      .toThrowError(/schema does not match/i);
  });

  it('accepts homogeneous frames whose rows all match the supplied schema', () => {
    const bytes = encodeSimpleMany([{ a: 1 }, { a: 2 }]);
    const rows = decodeMany(bytes, { schema: { fields: ['a'], version: 1 } });
    expect(rows.length).toBe(2);
    expect(rows[1]!.a).toBe(2);
  });

  it('validates schema fields on encode, encodeTo, encodeMany, and encodeManyTo', () => {
    const expected = defineSchema<{ a: number; b: string }>(['a', 'b'], 1);
    expect(() => encode({ b: 'x', a: 1 } as never, { schema: expected })).toThrowError(/schema does not match/i);
    expect(() => encodeTo({ b: 'x', a: 1 } as never, new Writer(), { schema: expected })).toThrowError(/schema does not match/i);
    expect(() => encodeMany([{ a: 1, b: 'x' }, { a: 2 }] as never, { schema: expected })).toThrowError(/schema does not match/i);
    expect(() => encodeManyTo([{ a: 1, b: 'x' }, { a: 2 }] as never, new Writer(), { schema: expected })).toThrowError(/schema does not match/i);
    expect(decode(encode({ a: 1, b: 'x' }, { schema: expected }), { schema: expected })).toEqual({ a: 1, b: 'x' });
    expect(decodeMany(encodeMany([{ a: 1, b: 'x' }], { schema: expected }), { schema: expected })).toEqual([{ a: 1, b: 'x' }]);
    expect(decodeMany(encodeMany([], { schema: expected }), { schema: expected })).toEqual([]);
  });
});

describe('truncated array count bounds guards', () => {
  it('rejects inflated counts in kind 0, kind 1, and kind 2 frames before allocating', () => {
    // [0, 0xfe, kind, ... , count=1_000_000]
    const kind0 = new Uint8Array([0, 0xfe, 0, 0x40, 0x42, 0x0f, 0x00]);
    const kind1 = new Uint8Array([0, 0xfe, 1, 2, 97, 0, 0, 0x40, 0x42, 0x0f, 0x00]);
    const kind2 = new Uint8Array([0, 0xfe, 2, 0x40, 0x42, 0x0f, 0x00]);
    expect(() => decodeSimpleMany(kind0)).toThrowError(/exceeds remaining input/i);
    expect(() => decodeSimpleMany(kind1)).toThrowError(/exceeds remaining input/i);
    expect(() => decodeSimpleMany(kind2)).toThrowError(/exceeds remaining input/i);
  });

  it('rejects truncated trailing composite collection row cleanly', () => {
    const rows = [{ a: 1, tags: ['x', 'y'] }, { a: 2, tags: ['z'] }];
    const full = encodeSimpleMany(rows).slice();
    // Warm up compiled composite decoder (uses >= 2)
    decodeSimpleMany(full);
    decodeSimpleMany(full);
    const truncated = full.subarray(0, full.byteLength - 2);
    expect(() => decodeSimpleMany(truncated)).toThrow();
  });
});
