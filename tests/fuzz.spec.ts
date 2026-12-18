/// <reference types="jasmine" />

import { decodeFast, decodeFastMany, encodeFast, encodeFastMany } from '../src/index.js';

type Obj = Record<string, unknown>;

const SEED = 20261217;
const N_A = 500;
const N_B = 500;
const N_C = 100;
const N_D = 500;
const INFLATE_CASES = 50;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rnd = mulberry32(SEED);
const resetRng = (seed: number): void => { rnd = mulberry32(seed); };
const ri = (n: number): number => Math.floor(rnd() * n);
const pick = <T>(items: readonly T[]): T => items[ri(items.length)]!;
const chance = (p: number): boolean => rnd() < p;

function describeValue(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'number' && Object.is(value, -0)) return '-0';
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    return typeof value;
  }
}

function mismatch(actual: unknown, expected: unknown, path = '$'): string | null {
  if (Object.is(actual, expected)) return null;
  if (typeof actual === 'number' && typeof expected === 'number' && Number.isNaN(actual) && Number.isNaN(expected)) {
    return null;
  }
  if (actual instanceof Date && expected instanceof Date) {
    const same = Object.is(actual.getTime(), expected.getTime())
      || (Number.isNaN(actual.getTime()) && Number.isNaN(expected.getTime()));
    return same ? null : `${path}: Date ${describeValue(actual.getTime())} != ${describeValue(expected.getTime())}`;
  }
  if (typeof actual === 'symbol' || typeof expected === 'symbol') {
    return `${path}: symbol ${describeValue(actual)} != ${describeValue(expected)}`;
  }
  if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) {
    if (actual.constructor.name !== expected.constructor.name) {
      return `${path}: ${actual.constructor.name} != ${expected.constructor.name}`;
    }
    if (actual.byteLength !== expected.byteLength) {
      return `${path}: byteLength ${actual.byteLength} != ${expected.byteLength}`;
    }
    const a = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
    const e = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== e[i]) return `${path}[byte ${i}]: ${a[i]} != ${e[i]}`;
    }
    return null;
  }
  if (actual instanceof Map && expected instanceof Map) {
    if (actual.size !== expected.size) return `${path}: Map size ${actual.size} != ${expected.size}`;
    const aEntries = [...actual.entries()];
    const eEntries = [...expected.entries()];
    for (let i = 0; i < eEntries.length; i++) {
      const keyDiff = mismatch(aEntries[i]![0], eEntries[i]![0], `${path}.key[${i}]`);
      if (keyDiff !== null) return keyDiff;
      const valueDiff = mismatch(aEntries[i]![1], eEntries[i]![1], `${path}.value[${i}]`);
      if (valueDiff !== null) return valueDiff;
    }
    return null;
  }
  if (actual instanceof Set && expected instanceof Set) {
    if (actual.size !== expected.size) return `${path}: Set size ${actual.size} != ${expected.size}`;
    const aValues = [...actual];
    const eValues = [...expected];
    for (let i = 0; i < eValues.length; i++) {
      const diff = mismatch(aValues[i], eValues[i], `${path}.set[${i}]`);
      if (diff !== null) return diff;
    }
    return null;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return `${path}: length ${actual.length} != ${expected.length}`;
    for (let i = 0; i < expected.length; i++) {
      const diff = mismatch(actual[i], expected[i], `${path}[${i}]`);
      if (diff !== null) return diff;
    }
    return null;
  }
  if (actual !== null && expected !== null && typeof actual === 'object' && typeof expected === 'object') {
    const aKeys = Object.keys(actual as Obj);
    const eKeys = Object.keys(expected as Obj);
    if (aKeys.length !== eKeys.length) return `${path}: keys ${aKeys.length} != ${eKeys.length}`;
    for (let i = 0; i < eKeys.length; i++) {
      if (aKeys[i] !== eKeys[i]) return `${path}: key[${i}] ${String(aKeys[i])} != ${String(eKeys[i])}`;
      const diff = mismatch((actual as Obj)[eKeys[i]!], (expected as Obj)[eKeys[i]!], `${path}.${eKeys[i]}`);
      if (diff !== null) return diff;
    }
    return null;
  }
  return `${path}: ${describeValue(actual)} != ${describeValue(expected)}`;
}

const errorText = (error: unknown): string =>
  error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error);

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

// ---------- generators ----------

const ASCII_KEYS = Array.from({ length: 40 }, (_, i) => `k${i}`);
const UNI_KEYS = ['ключ', '名前', 'émoji', '日本語のキー', 'ünicöde', 'Привет', 'ᚱᚢᚾᛖᛋ', 'κλειδί', '🔑'];
const randKey = (): string => (chance(0.12) ? pick(UNI_KEYS) : chance(0.03) ? '' : pick(ASCII_KEYS));

// String lengths hit the boundaries: NATIVE_UTF8_MIN=32, inline-loop cutoff 48.
const LEN_PICKS = [0, 1, 2, 3, 5, 31, 32, 33, 47, 48, 49, 80, 200, 1000];
const CHARSET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789 _-';
const UNICHARS = ['é', 'ё', 'ж', '中', '文', 'в', 'ö'];
const EMOJI = ['🚀', '😀', '🌍'];
function randString(): string {
  const len = pick(LEN_PICKS) + (chance(0.1) ? ri(20) : 0);
  let s = '';
  for (let i = 0; i < len; i++) {
    const r = rnd();
    s += r < 0.6 ? CHARSET[ri(CHARSET.length)]! : r < 0.9 ? pick(UNICHARS) : pick(EMOJI);
  }
  return s;
}
function randNumber(): number {
  const r = rnd();
  if (r < 0.3) return ri(2000) - 1000;
  if (r < 0.4) return 0;
  if (r < 0.45) return -0; // preserved via the f64 path
  if (r < 0.55) return rnd() * 1e12 - 5e11;
  if (r < 0.62) return ri(2) === 0 ? 2147483647 : 2147483648; // i32 boundary
  if (r < 0.68) return NaN;
  if (r < 0.72) return rnd() < 0.5 ? Infinity : -Infinity;
  if (r < 0.78) return 2 ** 53 - ri(1000);
  return rnd() * 100;
}
const randLeaf = (): unknown => {
  const r = rnd();
  if (r < 0.05) return null;
  if (r < 0.08) return undefined;
  if (r < 0.12) {
    const base = BigInt(ri(1_000_000)) - 500_000n;
    return rnd() < 0.5 ? base : base * 100_000_000_000_000_000_000n;
  }
  if (r < 0.15) return rnd() < 0.5 ? Symbol.for(`f${ri(20)}`) : Symbol.iterator;
  return r < 0.55 ? randNumber() : r < 0.92 ? randString() : ri(2) === 0;
};
function randObjArray(depth: number): Obj[] {
  const len = ri(12);
  const shared = chance(0.6) ? Array.from({ length: ri(6) + 1 }, randKey) : null;
  const rows: Obj[] = [];
  for (let i = 0; i < len; i++) {
    const row: Obj = {};
    const keys = shared ?? Array.from({ length: ri(6) + 1 }, randKey);
    for (const key of keys) {
      row[key] = depth < 1 && chance(0.15) ? randTree(depth + 1) : randLeaf();
    }
    rows.push(row);
  }
  return rows;
}
function randTree(depth = 0): Obj {
  const obj: Obj = {};
  const n = ri(16);
  for (let i = 0; i < n; i++) {
    const k = randKey();
    if (depth < 2 && chance(0.2)) obj[k] = randTree(depth + 1);
    else if (depth < 1 && chance(0.15)) obj[k] = randObjArray(depth + 1);
    else obj[k] = randLeaf();
  }
  return obj;
}
function randRows(): Obj[] {
  const len = ri(150);
  const style = pick(['homo', 'wide', 'hetero', 'nested'] as const);
  const keys = Array.from({ length: ri(8) + 1 }, randKey);
  const rows: Obj[] = [];
  for (let i = 0; i < len; i++) {
    const row: Obj = {};
    if (style === 'homo') {
      for (const key of keys) row[key] = randLeaf();
    } else if (style === 'wide') {
      for (const key of keys) row[key] = chance(0.5) ? ri(1000) : rnd() * 1000;
    } else if (style === 'hetero') {
      const n = ri(6);
      for (let j = 0; j < n; j++) row[randKey()] = randLeaf();
    } else {
      row.a = randTree(1);
      row.b = randObjArray(0);
    }
    rows.push(row);
  }
  return rows;
}

describe('seeded fuzz properties', () => {
  it('round-trips randomly generated trees and collections', () => {
    const seed = SEED;
    resetRng(seed);
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    for (let i = 0; i < N_A && failures.length < 5; i++) {
      if (chance(0.6)) {
        let tree: Obj;
        let back: Obj;
        try {
          tree = randTree();
          back = decodeFast(encodeFast(tree));
        } catch (e) {
          note(`[A] seed=${seed} case=${i}: unexpected throw: ${errorText(e)}`);
          continue;
        }
        const diff = mismatch(back, tree, `[A] seed=${seed} case=${i}`);
        if (diff !== null) note(diff);
      } else {
        let rows: Obj[];
        let back: Obj[];
        try {
          rows = randRows();
          back = decodeFastMany(encodeFastMany(rows));
        } catch (e) {
          note(`[A] seed=${seed} case=${i} many: unexpected throw: ${errorText(e)}`);
          continue;
        }
        const diff = mismatch(back, rows, `[A] seed=${seed} case=${i} many`);
        if (diff !== null) note(diff);
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it('handles mutated and truncated frames without hanging or throwing non-Errors', () => {
    const seed = SEED + 1;
    resetRng(seed);
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    const mutate = (input: Uint8Array): Uint8Array => {
      let m = input.slice();
      const ops = 1 + ri(3);
      for (let o = 0; o < ops; o++) {
        const kind = ri(7);
        if (m.length === 0) break;
        if (kind === 0) { const p = ri(m.length); m[p] = m[p]! ^ (1 << ri(8)); }
        else if (kind === 1) { const p = ri(m.length); m[p] = ri(256); }
        else if (kind === 2) { return m.slice(0, ri(m.length)); }
        else if (kind === 3) {
          const p = ri(m.length);
          const gap = 1 + ri(8);
          const ins = new Uint8Array(m.length + gap);
          ins.set(m.subarray(0, p));
          for (let j = 0; j < gap; j++) ins[p + j] = ri(256);
          ins.set(m.subarray(p), p + gap);
          m = ins;
        } else if (kind === 4) {
          const a = ri(m.length);
          const b = ri(m.length);
          const tmp = m[a]!;
          m[a] = m[b]!;
          m[b] = tmp;
        } else if (kind === 5) {
          m[0] = ri(256);
        } else if (m.length >= 4) {
          const p = ri(m.length - 3);
          const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
          dv.setUint32(p, 0xfffffff0, true);
        }
      }
      return m;
    };

    for (let i = 0; i < N_B && failures.length < 5; i++) {
      let frame: Uint8Array;
      let many = false;
      try {
        if (chance(0.5)) {
          frame = encodeFast(randTree()).slice();
        } else {
          frame = encodeFastMany(randRows()).slice();
          many = true;
        }
      } catch {
        continue;
      }
      const bad = mutate(frame);
      let didThrow = false;
      let thrown: unknown;
      let back: unknown;
      try {
        back = many ? decodeFastMany(bad) : decodeFast(bad);
      } catch (e) {
        didThrow = true;
        thrown = e;
      }
      if (didThrow) {
        if (!(thrown instanceof Error)) note(`[B] seed=${seed} case=${i}: non-Error thrown: ${String(thrown)}`);
      } else if (typeof back !== 'object' || back === null) {
        note(`[B] seed=${seed} case=${i}: decoded garbage is not an object`);
      }
    }

    for (let i = 0; i < INFLATE_CASES && failures.length < 5; i++) {
      const rows = new Array<Obj>(ri(50)).fill({});
      const frame = encodeFastMany(rows).slice();
      for (let off = 0; off < Math.min(16, frame.length - 3); off++) {
        const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        dv.setUint32(off, 0xfffffff0, true);
        let didThrow = false;
        let thrown: unknown;
        try {
          decodeFastMany(frame);
        } catch (e) {
          didThrow = true;
          thrown = e;
        }
        if (didThrow && !(thrown instanceof Error)) {
          note(`[B-inflate] seed=${seed} case=${i}: non-Error at off=${off}: ${String(thrown)}`);
        }
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it('isolates single-object getter drift or rejects it with an Error', () => {
    const seed = SEED + 2;
    resetRng(seed);
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    for (let i = 0; i < N_C && failures.length < 5; i++) {
      const obj: Obj = { id: ri(100), other: randLeaf(), boom: 0, wobble: 0 };
      let reads = 0;
      const mode = ri(3);
      Object.defineProperty(obj, 'boom', {
        enumerable: true,
        configurable: true,
        get() {
          reads++;
          return mode === 0 ? (reads % 2 === 0 ? 'now-a-string' : 42) : 42;
        },
      });
      Object.defineProperty(obj, 'wobble', {
        enumerable: true,
        configurable: true,
        get() {
          return ri(1000);
        },
      });
      for (let r = 0; r < 6; r++) {
        let back: Obj | null = null;
        let didThrow = false;
        let thrown: unknown;
        try {
          back = decodeFast(encodeFast(obj));
        } catch (e) {
          didThrow = true;
          thrown = e;
        }
        if (didThrow) {
          if (!(thrown instanceof Error)) note(`[C] seed=${seed} case=${i}: non-Error thrown: ${String(thrown)}`);
          continue;
        }
        if (back === null || typeof back.id !== 'number' || !Object.hasOwn(back, 'other')) {
          note(`[C] seed=${seed} case=${i}: unrelated fields corrupted`);
        } else if (mode !== 0 && (typeof back.wobble !== 'number' || typeof back.boom !== 'number')) {
          note(`[C] seed=${seed} case=${i}: drifted field lost its type`);
        }
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it('isolates many-frame getter drift or rejects it with an Error', () => {
    const seed = SEED + 3;
    resetRng(seed);
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    for (let i = 0; i < N_C && failures.length < 5; i++) {
      const rows: Obj[] = [];
      const keyA = randKey();
      const keyB = randKey();
      let reads = 0;
      const mode = ri(3);
      for (let r = 0; r < 3 + ri(6); r++) {
        const row: Obj = { fixed: ri(1000), [keyB]: randLeaf() };
        Object.defineProperty(row, keyA, {
          enumerable: true,
          configurable: true,
          get() {
            reads++;
            return mode === 0 ? (reads % 2 === 0 ? 'drifted-str' : 42) : ri(1000);
          },
        });
        rows.push(row);
      }
      let back: Obj[] | null = null;
      let didThrow = false;
      let thrown: unknown;
      try {
        back = decodeFastMany(encodeFastMany(rows));
      } catch (e) {
        didThrow = true;
        thrown = e;
      }
      if (didThrow) {
        if (!(thrown instanceof Error)) {
          note(`[C2] seed=${seed} case=${i}: non-Error thrown: ${String(thrown)}`);
        } else if (mode !== 0) {
          note(`[C2] seed=${seed} case=${i}: stable-type getters must not throw: ${thrown.message.slice(0, 120)}`);
        }
        continue;
      }
      if (back === null) {
        note(`[C2] seed=${seed} case=${i}: decode returned null`);
        continue;
      }
      for (let r = 0; r < back.length; r++) {
        const row = back[r]!;
        if (typeof row.fixed !== 'number') {
          note(`[C2] seed=${seed} case=${i}: unrelated field corrupted`);
          break;
        }
        const a = row[keyA];
        if (typeof a !== 'number' && typeof a !== 'string') {
          note(`[C2] seed=${seed} case=${i}: drifted field became ${typeof a}`);
          break;
        }
        if (mode !== 0 && !Object.hasOwn(row, keyB)) {
          note(`[C2] seed=${seed} case=${i}: sibling field lost`);
          break;
        }
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it('keeps encoding byte-identical across shape-cache churn', () => {
    const seed = SEED + 4;
    resetRng(seed);
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    const anchors: Array<{ src: Obj; bytes: Uint8Array; rowsSrc: [Obj]; rowsBytes: Uint8Array }> = [];
    for (let i = 0; i < 12; i++) {
      const a: Obj = {};
      for (let j = 0; j < 6; j++) a[`an${i}_${j}`] = randLeaf();
      anchors.push({
        src: a,
        bytes: encodeFast(a).slice(),
        rowsSrc: [a],
        rowsBytes: encodeFastMany([a]).slice(),
      });
    }
    const churn: Obj[] = [];
    for (let i = 0; i < 400; i++) {
      const c: Obj = {};
      for (let j = 0; j < 6; j++) c[`ch${i}_${j}`] = j;
      churn.push(c);
    }

    for (let i = 0; i < N_D && failures.length < 5; i++) {
      try {
        if (chance(0.75)) {
          const c = churn[ri(400)]!;
          decodeFast(encodeFast(c)); // churn encode+decode through cache rotation
        } else {
          const anchor = pick(anchors);
          const bytes = encodeFast(anchor.src);
          if (!bytesEqual(bytes, anchor.bytes)) {
            note(`[D] seed=${seed} case=${i}: anchor frame bytes drifted under churn`);
            continue;
          }
          const diff = mismatch(decodeFast(bytes), anchor.src, `[D] seed=${seed} case=${i} anchor decode`);
          if (diff !== null) {
            note(diff);
            continue;
          }
          if (!bytesEqual(encodeFastMany(anchor.rowsSrc), anchor.rowsBytes)) {
            note(`[D] seed=${seed} case=${i}: anchor many-frame bytes drifted under churn`);
          }
        }
      } catch (e) {
        note(`[D] seed=${seed} case=${i}: ${errorText(e).slice(0, 200)}`);
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  it('handles parser-confusion inputs and lone surrogates safely', () => {
    const seed = SEED + 5;
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };

    const mkOwnProto = (value: unknown): Obj => {
      const o: Obj = {};
      Object.defineProperty(o, '__proto__', { value, enumerable: true, configurable: true, writable: true });
      o.id = 1;
      return o;
    };
    const cases: Array<[string, Obj]> = [
      ['own __proto__ number', mkOwnProto(5)],
      ['own __proto__ object', mkOwnProto({ inner: 2 })],
      ['constructor key', { constructor: 1, id: 2 }],
      ['hasOwnProperty key', { hasOwnProperty: 'x' }],
      ['length key', { length: 3, nested: { length: 4 } }],
      ['empty key', { '': 1, a: 2 }],
      ['numeric-ish keys', { 0: 'zero', 10: 'ten', 2: 'two' }],
      ['zero fields', {}],
      ['null/undefined fields', { a: null, b: undefined }],
      ['bigint fields', { a: 0n, b: -123456789012345678901234567890n }],
      ['symbol fields', { a: Symbol.for('x'), b: Symbol.iterator }],
      ['date/map/set/typed array', {
        d: new Date(123456789),
        m: new Map<unknown, unknown>([['a', 1n], [2, 'b']]),
        s: new Set<unknown>([1, 'x', null]),
        t: new Uint16Array([1, 2, 3]),
        f: new Float64Array([1.5, -0]),
      }],
      ['deep nesting', (() => {
        let o: Obj = { leaf: 1 };
        for (let i = 0; i < 40; i++) o = { n: o };
        return o;
      })()],
    ];

    for (const [name, src] of cases) {
      let back: unknown;
      let didThrow = false;
      let thrown: unknown;
      try {
        back = decodeFast(encodeFast(src));
      } catch (e) {
        didThrow = true;
        thrown = e;
      }
      if (didThrow) {
        if (!(thrown instanceof Error)) {
          note(`[E] seed=${seed} ${name}: non-Error ${String(thrown)}`);
        } else if (name !== 'deep nesting') {
          note(`[E] seed=${seed} ${name}: unexpected ${thrown.message.slice(0, 120)}`);
        }
        continue;
      }
      const diff = mismatch(back, src, `[E] seed=${seed} ${name}`);
      if (diff !== null) {
        note(diff);
      } else if (back === null || typeof back !== 'object' || Object.getPrototypeOf(back) !== Object.prototype) {
        note(`[E] seed=${seed} ${name}: prototype hijacked`);
      }
    }

    const lone: Obj = { a: 'hi\ud800lo\udfff' };
    const diff = mismatch(decodeFast(encodeFast(lone)), { a: 'hi\uFFFDlo\uFFFD' }, `[E] seed=${seed} lone surrogate`);
    if (diff !== null) note(diff);

    expect(failures).toEqual([]);
  });

  it('rejects fixed invalid inputs with Error', () => {
    const seed = SEED + 6;
    const failures: string[] = [];
    const note = (detail: string): void => { if (failures.length < 5) failures.push(detail); };
    const negatives: Array<[string, () => unknown]> = [
      ['function value', () => encodeFast({ a: () => 1 })],
      ['NUL key', () => encodeFast({ 'bad\0name': 1 })],
      ['oversized string', () => encodeFast({ a: 'x'.repeat(65536) })],
      ['too many fields', () => {
        const o: Obj = {};
        for (let i = 0; i < 4097; i++) o[`f${i}`] = i;
        encodeFast(o);
      }],
      ['array as root', () => encodeFast([1, 2] as unknown as Obj)],
      ['null root', () => encodeFast(null as unknown as Obj)],
    ];

    for (const [name, fn] of negatives) {
      let threw = false;
      let thrown: unknown;
      try {
        fn();
      } catch (e) {
        threw = true;
        thrown = e;
      }
      if (!threw) {
        note(`[neg] seed=${seed} ${name}: accepted, expected throw`);
      } else if (!(thrown instanceof Error)) {
        note(`[neg] seed=${seed} ${name}: non-Error ${String(thrown)}`);
      }
    }

    expect(failures).toEqual([]);
  });
});
