/// <reference types="jasmine" />

// Regression tests for the fixes applied on top of the reviewed revision:
//   1. compiled key checks are prototype-pollution safe (was: inherited keys could
//      fill a missing trailing own-key slot and embed inherited values)
//   2. getters that change value between the field scan and the write are rejected
//      instead of silently emitting a type/payload mismatch
//   3. encode/decode recursion is depth-capped (RangeError instead of stack overflow)
//   4. reentrant encoding from getters is isolated from the outer encode state

import { decodeFast, decodeFastMany, encodeFast, encodeFastMany } from '../src/codec.js';
import { decode, decodeMany, encode, encodeMany } from '../src/index.js';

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
    encodeFast({ a: 1, b: 2 });
    encodeFast({ a: 3, b: 4 }); // shape compiled at uses >= 2
    const decoded = withProtoPollution('b', 99, () => decodeFast(encodeFast({ a: 5 })));
    expect(Object.hasOwn(decoded, 'b')).toBe(false);
    expect(decoded.a).toBe(5);
    expect(Object.keys(decoded)).toEqual(['a']);
  });

  it('does not embed inherited values in nested objects on the compiled path', () => {
    const warm = { n: { a: 1, b: 2 } };
    encodeFast(warm);
    encodeFast(warm);
    const decoded = withProtoPollution('b', 99, () => decodeFast(encodeFast({ n: { a: 7 } })));
    expect(Object.hasOwn(decoded.n as Record<string, unknown>, 'b')).toBe(false);
    expect((decoded.n as Record<string, unknown>).a).toBe(7);
  });

  it('does not embed inherited values in collection rows on the compiled path', () => {
    const rows = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
    encodeFastMany(rows);
    encodeFastMany(rows);
    const decoded = withProtoPollution('b', 99, () => decodeFastMany(encodeFastMany([{ a: 5 }])));
    expect(decoded).toHaveSize(1);
    expect(Object.hasOwn(decoded[0]!, 'b')).toBe(false);
    expect(decoded[0]!.a).toBe(5);
  });

  it('does not embed inherited properties from custom prototypes on compiled encodeFast', () => {
    encodeFast({ a: 1, b: 2 });
    encodeFast({ a: 3, b: 4 });
    const custom = Object.create({ b: 99 }) as Record<string, unknown>;
    custom.a = 5;
    const decoded = decodeFast(encodeFast(custom));
    expect(Object.keys(decoded)).toEqual(['a']);
    expect(decoded.a).toBe(5);
  });

  it('does not embed inherited properties from custom prototypes in flat or composite collections', () => {
    encodeFastMany([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    encodeFastMany([{ a: 5, b: 6 }, { a: 7, b: 8 }]);
    const custom = Object.create({ b: 99 }) as Record<string, unknown>;
    custom.a = 5;
    const flatDecoded = decodeFastMany(encodeFastMany([custom]));
    expect(flatDecoded).toEqual([{ a: 5 }]);

    const compRows = [{ a: 1, tags: ['x'] }, { a: 2, tags: ['y'] }];
    encodeFastMany(compRows);
    encodeFastMany(compRows);
    const compCustom = Object.create({ tags: ['leaked'] }) as Record<string, unknown>;
    compCustom.a = 9;
    const compDecoded = decodeFastMany(encodeFastMany([compCustom]));
    expect(compDecoded).toEqual([{ a: 9 }]);
  });
});

describe('value stability between field scan and write', () => {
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
    expect(() => encodeFast(holder)).toThrowError(/changed between field scan and write/);
  });

  it('encodes getters whose value is stable across reads', () => {
    const obj: Record<string, unknown> = {};
    Object.defineProperty(obj, 'st', { get: () => 42, enumerable: true, configurable: true });
    const decoded = decodeFast(encodeFast(obj));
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
    expect(() => encodeFast({ a: buildDeep(600) })).toThrowError(/Maximum encode depth exceeded/);
  });

  it('still encodes and decodes payloads within the cap', () => {
    const decoded = decodeFast(encodeFast({ a: buildDeep(400) })) as { a: unknown[] };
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
    expect(() => decodeFast(frame)).toThrowError(/Maximum decode depth exceeded/);
  });

  it('decodes hand-built frames within the cap', () => {
    const header = [6, 97, 0, 0];
    const levels: number[] = [];
    for (let i = 0; i < 399; i++) levels.push(0, 1, 0, 0, 0, 6);
    const inner = [3, 2, 1, 0, 0, 0, 1, 0, 0, 0];
    const frame = new Uint8Array([...header, ...levels, ...inner]);
    const decoded = decodeFast(frame) as { a: unknown[] };
    let node: unknown = decoded.a;
    for (let i = 0; i < 400; i++) node = (node as unknown[])[0]!;
    expect(node).toBe(1);
  });
});

describe('truncated array count bounds guards', () => {
  it('rejects inflated counts in kind 0, kind 1, and kind 2 frames before allocating', () => {
    // [0, 0xfe, kind, ... , count=1_000_000]
    const kind0 = new Uint8Array([0, 0xfe, 0, 0x40, 0x42, 0x0f, 0x00]);
    const kind1 = new Uint8Array([0, 0xfe, 1, 2, 97, 0, 0, 0x40, 0x42, 0x0f, 0x00]);
    const kind2 = new Uint8Array([0, 0xfe, 2, 0x40, 0x42, 0x0f, 0x00]);
    expect(() => decodeFastMany(kind0)).toThrowError(/exceeds remaining input/i);
    expect(() => decodeFastMany(kind1)).toThrowError(/exceeds remaining input/i);
    expect(() => decodeFastMany(kind2)).toThrowError(/exceeds remaining input/i);
  });

  it('rejects zero-field and primitive-string zero-byte amplification frames', () => {
    // Flat homogeneous zero-field frame: empty header + count=1_000_000, no row bytes.
    expect(() => decodeFastMany(new Uint8Array([0, 0x40, 0x42, 0x0f, 0x00])))
      .toThrowError(/exceeds remaining input/i);
    // Kind 1 homogeneous zero-field array: empty header + count=1_000_000, no row bytes.
    expect(() => decodeFastMany(new Uint8Array([0, 0xfe, 1, 0, 0x40, 0x42, 0x0f, 0x00])))
      .toThrowError(/exceeds remaining input/i);
    // Kind 3 primitive string array claiming 1_000_000 strings with no string bytes.
    expect(() => decodeFastMany(new Uint8Array([0, 0xfe, 3, 4, 0x40, 0x42, 0x0f, 0x00])))
      .toThrowError(/Truncated|remaining input/i);
  });

  it('round-trips zero-field collections using one wire byte per row', () => {
    const rows = [{}, {}, {}];
    const frame = encodeFastMany(rows);
    expect(frame.byteLength).toBe(10); // prefix 2 + kind 1 + count 4 + 3 headers
    expect(decodeFastMany(frame)).toEqual(rows);
    expect(decodeFast(encodeFast({ rows: [{}, {}] }))).toEqual({ rows: [{}, {}] });
  });

  it('rejects truncated trailing composite collection row cleanly', () => {
    const rows = [{ a: 1, tags: ['x', 'y'] }, { a: 2, tags: ['z'] }];
    const full = encodeFastMany(rows).slice();
    // Warm up compiled composite decoder (uses >= 2)
    decodeFastMany(full);
    decodeFastMany(full);
    const truncated = full.subarray(0, full.byteLength - 2);
    expect(() => decodeFastMany(truncated)).toThrow();
  });
});

describe('reentrant encoding from getters', () => {
  it('isolates reentrant encodeFast calls from the outer encode state', () => {
    const inner = { name: 'inner', values: [1, 2, 3] };
    let innerBytes = new Uint8Array(0);
    const outer: Record<string, unknown> = {};
    Object.defineProperty(outer, 'first', {
      enumerable: true, configurable: true,
      get() { innerBytes = encodeFast(inner).slice(); return 'outer'; },
    });
    outer.second = 42;
    expect(decodeFast(encodeFast(outer))).toEqual({ first: 'outer', second: 42 });
    expect(decodeFast(innerBytes)).toEqual(inner);
    // Second call exercises the cached/compiled path for the same shape.
    expect(decodeFast(encodeFast(outer))).toEqual({ first: 'outer', second: 42 });
  });

  it('isolates reentrant encodeFastMany calls from nested getters', () => {
    const inner = { nested: 'ok' };
    let innerBytes = new Uint8Array(0);
    const row: Record<string, unknown> = {};
    Object.defineProperty(row, 'id', {
      enumerable: true, configurable: true,
      get() { innerBytes = encodeFast(inner).slice(); return 7; },
    });
    row.name = 'x';
    expect(decodeFastMany(encodeFastMany([row]))).toEqual([{ id: 7, name: 'x' }]);
    expect(decodeFast(innerBytes)).toEqual(inner);

    let nestedMany = new Uint8Array(0);
    const holder: Record<string, unknown> = {};
    Object.defineProperty(holder, 'tick', {
      enumerable: true, configurable: true,
      get() { nestedMany = encodeFastMany([{ z: 1 }, { z: 2 }]).slice(); return true; },
    });
    holder.after = 'done';
    expect(decodeFast(encodeFast(holder))).toEqual({ tick: true, after: 'done' });
    expect(decodeFastMany(nestedMany)).toEqual([{ z: 1 }, { z: 2 }]);
  });
});

describe('getter mutation behavior', () => {
  it('observes sibling changes made by an earlier getter', () => {
    const make = (): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      Object.defineProperty(value, 'first', {
        enumerable: true, configurable: true,
        get() { value.second = 'changed'; return 1; },
      });
      value.second = 'initial';
      return value;
    };
    expect(decodeFast(encodeFast(make()))).toEqual({ first: 1, second: 'changed' });
    expect(decodeFast(encodeFast(make()))).toEqual({ first: 1, second: 'changed' });
  });

  it('rejects prototype mutation driven by a getter', () => {
    const value: Record<string, unknown> = {};
    Object.defineProperty(value, 'a', {
      enumerable: true, configurable: true,
      get() { Object.setPrototypeOf(value, { leaked: 'no' }); return 1; },
    });
    value.b = 2;
    expect(() => encodeFast(value)).toThrowError(/prototype changed/i);
  });
});

describe('canonical boolean decoding', () => {
  it('rejects non-canonical scalar booleans on the cold and compiled paths', () => {
    const valid = new Uint8Array([1, 98, 0, 0, 1]); // header: bool b, payload true
    decodeFast(valid);
    decodeFast(valid);
    expect(() => decodeFast(new Uint8Array([1, 98, 0, 0, 2]))).toThrowError(/boolean/i);
  });

  it('rejects non-canonical booleans in homogeneous rows and primitive arrays', () => {
    const many = Uint8Array.from(encodeFastMany([{ b: true }, { b: false }]));
    decodeFastMany(many);
    decodeFastMany(many);
    const badMany = many.slice();
    badMany[badMany.byteLength - 1] = 2;
    expect(() => decodeFastMany(badMany)).toThrowError(/boolean/i);

    const obj = Uint8Array.from(encodeFast({ flags: [true, false] }));
    decodeFast(obj);
    decodeFast(obj);
    const badObj = obj.slice();
    badObj[badObj.byteLength - 1] = 2;
    expect(() => decodeFast(badObj)).toThrowError(/boolean/i);
  });
});

describe('decoder support for extended values with limits', () => {
  it('scans and decodes null, undefined, BigInt, and symbols under limits', () => {
    const local = Symbol('limited-local');
    const value = {
      nil: null,
      missing: undefined,
      big: -123456789012345678901234567890n,
      zero: 0n,
      global: Symbol.for('limited-global'),
      wellKnown: Symbol.iterator,
      local,
      nested: [null, undefined, 2n ** 200n, Symbol.for('nested'), local],
      date: new Date('2026-12-17T12:00:00Z'),
      map: new Map<unknown, unknown>([['a', 1n], [2, new Date(0)]]),
      set: new Set<unknown>([1, 'x', null]),
      typed: new Uint16Array([1, 65535]),
    };
    const bytes = encode(value);
    const out = decode<typeof value>(bytes, { limits: {} });
    expect(out.nil).toBeNull();
    expect(Object.hasOwn(out, 'missing')).toBe(true);
    expect(out.missing).toBeUndefined();
    expect(out.big).toBe(value.big);
    expect(out.zero).toBe(0n);
    expect(out.global).toBe(value.global);
    expect(out.wellKnown).toBe(Symbol.iterator);
    expect(out.local.description).toBe('limited-local');
    expect(out.nested[0]).toBeNull();
    expect(out.nested[1]).toBeUndefined();
    expect(out.nested[2]).toBe(2n ** 200n);
    expect(out.nested[3]).toBe(Symbol.for('nested'));
    expect((out.nested[4] as symbol).description).toBe('limited-local');
    expect(out.date).toBeInstanceOf(Date);
    expect(out.date.getTime()).toBe(value.date.getTime());
    expect(out.map).toBeInstanceOf(Map);
    expect(out.map.get('a')).toBe(1n);
    expect((out.map.get(2) as Date).getTime()).toBe(0);
    expect(out.set).toBeInstanceOf(Set);
    expect(out.set.size).toBe(3);
    expect(out.typed).toBeInstanceOf(Uint16Array);
    expect([...out.typed]).toEqual([1, 65535]);

    expect(() => decode(new Uint8Array([9, 98, 0, 0, 2, 1, 0, 1]), { limits: {} }))
      .toThrowError(/BigInt/);
    expect(() => decode(new Uint8Array([9, 98, 0, 0, 0, 1, 0, 0]), { limits: {} }))
      .toThrowError(/BigInt/);
    expect(() => decode(new Uint8Array([10, 115, 0, 0, 4, 0, 0]), { limits: {} }))
      .toThrowError(/symbol/i);
    expect(() => decode(new Uint8Array([14, 116, 0, 0, 11, 0, 0, 0, 0]), { limits: {} }))
      .toThrowError(/typed array/i);
    expect(() => decode(new Uint8Array([12, 109, 0, 0, 0x40, 0x42, 0x0f, 0x00]), { limits: {} }))
      .toThrowError(/remaining input/i);
    expect(() => decode(new Uint8Array([13, 115, 0, 0, 0x40, 0x42, 0x0f, 0x00]), { limits: {} }))
      .toThrowError(/remaining input/i);
  });
});

describe('DecodeLimits validation', () => {
  it('rejects invalid values for every limit field before parsing', () => {
    const single = encode({ a: 1 });
    const many = encodeMany([{ a: 1 }]);
    const badLimits: Array<Partial<import('../src/reader.js').DecodeLimits>> = [
      { maxBytes: Number.NaN },
      { maxDepth: -1 },
      { maxCollectionLength: Number.POSITIVE_INFINITY },
      { maxStringBytes: 1.5 },
      { maxFields: Number.NaN },
    ];
    for (const limits of badLimits) {
      expect(() => decode(single, { limits })).toThrowError(/Invalid .* limit/);
      expect(() => decodeMany(many, { limits })).toThrowError(/Invalid .* limit/);
    }
  });
});

describe('wide and deep nesting', () => {
  it('accepts 4096 fields including nested objects and rejects wider objects', () => {
    const wide: Record<string, number> = {};
    for (let i = 0; i < 4096; i++) wide[`k${i}`] = i;
    const decoded = decodeFast(encodeFast(wide));
    expect(Object.keys(decoded)).toHaveSize(4096);
    const nested = decodeFast(encodeFast({ inner: wide })) as { inner: Record<string, number> };
    expect(Object.keys(nested.inner)).toHaveSize(4096);
    const tooWide = { ...wide, extra: 1 };
    expect(() => encodeFast(tooWide)).toThrowError(/maxFields/);
  });

  it('round-trips alternating object/array nesting within the cap and rejects beyond it', () => {
    const buildAlternating = (levels: number): unknown => {
      let value: unknown = 1;
      for (let i = levels - 1; i >= 0; i--) value = i % 2 === 0 ? { v: value } : [value];
      return value;
    };
    const decoded = decodeFast(encodeFast({ root: buildAlternating(300) })) as { root: unknown };
    let node: unknown = decoded.root;
    for (let i = 0; i < 300; i++) node = Array.isArray(node) ? node[0] : (node as { v: unknown }).v;
    expect(node).toBe(1);
    expect(() => encodeFast({ root: buildAlternating(600) })).toThrowError(/Maximum encode depth exceeded/);
  });

  it('round-trips nested object chains up to the depth cap and rejects beyond it', () => {
    const buildChain = (levels: number): { root: unknown } => {
      let value: unknown = 1;
      for (let i = 0; i < levels; i++) value = { a: value };
      return { root: value };
    };
    const decoded = decodeFast(encodeFast(buildChain(512))) as { root: unknown };
    let node: unknown = decoded.root;
    for (let i = 0; i < 512; i++) node = (node as { a: unknown }).a;
    expect(node).toBe(1);
    expect(() => encodeFast(buildChain(513))).toThrowError(/Maximum encode depth exceeded/);
  });
});

describe('field-name UTF-8 normalization collisions', () => {
  it('rejects distinct keys that normalize to the same wire name', () => {
    expect(() => encodeFast({ ['\ud800']: 1, '�': 2 })).toThrowError(/Duplicate field name/);
    expect(() => encode({ ['\udc00']: 1, '�': 2 })).toThrowError(/Duplicate field name/);
    expect(() => encodeFast({ ['\ud800']: 1, ['\ud801']: 2 })).toThrowError(/Duplicate field name/);
    expect(() => encodeFast({ nested: { ['\ud800']: 1, '�': 2 } })).toThrowError(/Duplicate field name/);
    expect(() => encodeFastMany([{ ['\ud800']: 1, '�': 2 }])).toThrowError(/Duplicate field name/);
  });

  it('preserves a single normalized lone-surrogate field name and valid surrogate pairs', () => {
    const value: Record<string, number> = { ['a\ud800']: 1, ['😀']: 2, plain: 3 };
    for (let pass = 0; pass < 3; pass++) {
      const out = decodeFast(encodeFast(value));
      expect(Object.keys(out)).toEqual(['a�', '😀', 'plain']);
      expect(out['a�']).toBe(1);
      expect(out['😀']).toBe(2);
    }
    const rows = decodeFastMany(encodeFastMany([value, value]));
    expect(Object.keys(rows[0]!)).toEqual(['a�', '😀', 'plain']);
    expect(Object.keys(rows[1]!)).toEqual(['a�', '😀', 'plain']);
  });

  it('rejects duplicate decoded field names in incoming headers', () => {
    const duplicate = new Uint8Array([
      2, 0xef, 0xbf, 0xbd, 0,
      2, 0xef, 0xbf, 0xbd, 0,
      0, 1, 0, 0, 0, 2, 0, 0, 0,
    ]);
    expect(() => decodeFast(duplicate)).toThrowError(/Duplicate field name/);
    expect(() => decode(duplicate)).toThrowError(/Duplicate field name/);
  });
});

describe('kind-1 array payload validation', () => {
  it('rejects non-empty kind-1 arrays whose shared header has no payload-bearing field', () => {
    // Nested array followed by sibling field bytes: the sibling payload must not
    // make a zero-byte kind-1 row count appear to fit.
    const nested = new Uint8Array([
      6, 97, 0, 4, 98, 0, 0,
      1, 7, 120, 0, 0, 1, 0, 0, 0,
      2, 0, 65, 66,
    ]);
    expect(() => decodeFast(nested)).toThrowError(/payload-bearing/);
    expect(() => decodeFast(nested)).toThrowError(/payload-bearing/);
    expect(() => decode(nested, { limits: {} })).toThrowError(/payload-bearing/);

    const composite = new Uint8Array([0, 0xfe, 1, 7, 120, 0, 0, 1, 0, 0, 0]);
    expect(() => decodeFastMany(composite)).toThrowError(/payload-bearing/);
    expect(() => decodeFastMany(composite)).toThrowError(/payload-bearing/);
    expect(() => decodeMany(composite)).toThrowError(/payload-bearing/);
    expect(() => decodeMany(composite, { limits: {} })).toThrowError(/payload-bearing/);
  });

  it('accepts zero-row kind-1 arrays and payload-bearing non-empty kind-1 arrays', () => {
    const zeroRows = new Uint8Array([6, 97, 0, 0, 1, 7, 120, 0, 0, 0, 0, 0, 0]);
    expect(decodeFast(zeroRows)).toEqual({ a: [] });
    const compositeZero = new Uint8Array([0, 0xfe, 1, 7, 120, 0, 0, 0, 0, 0, 0]);
    expect(decodeFastMany(compositeZero)).toEqual([]);
    const valid = new Uint8Array([
      6, 97, 0, 0,
      1, 2, 120, 0, 0, 2, 0, 0, 0,
      1, 0, 0, 0, 2, 0, 0, 0,
    ]);
    expect(decodeFast(valid)).toEqual({ a: [{ x: 1 }, { x: 2 }] });
  });
});

describe('well-known symbol wire indices', () => {
  it('uses fixed indices for well-known symbols and rejects invalid indices', () => {
    const names = [
      'asyncIterator', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll',
      'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables',
      'dispose', 'asyncDispose',
    ] as const;
    const symCtor = Symbol as unknown as Record<string, unknown>;
    for (let i = 0; i < names.length; i++) {
      const sym = symCtor[names[i]!];
      if (typeof sym !== 'symbol') continue;
      const frame = encodeFast({ s: sym as symbol });
      expect([...frame]).toEqual([10, 115, 0, 0, 3, 1, 0, i]);
      expect((decodeFast(frame) as { s: symbol }).s).toBe(sym);
    }
    const invalid = new Uint8Array([10, 115, 0, 0, 3, 1, 0, 15]);
    expect(() => decodeFast(invalid)).toThrowError(/symbol/i);
    expect(() => decode(invalid, { limits: {} })).toThrowError(/symbol/i);
  });
});

describe('nested prototype mutation rejection', () => {
  it('rejects prototype mutation in nested objects on compiled paths', () => {
    const makeInner = (): Record<string, unknown> => {
      const inner: Record<string, unknown> = {};
      let reads = 0;
      Object.defineProperty(inner, 'a', {
        enumerable: true,
        configurable: true,
        get() {
          if (reads++ === 0) Object.setPrototypeOf(inner, { leaked: 'no' });
          return 1;
        },
      });
      return inner;
    };
    for (let i = 0; i < 4; i++) encodeFast({ n: { a: 1 } });
    expect(() => encodeFast({ n: makeInner() })).toThrowError(/prototype changed/i);
  });
});
