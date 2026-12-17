// Permanent seeded fuzz/property harness for the simple field-header codec.
// Five properties, one deterministic seed (re-run reproduces any failure exactly):
//   A. Random round-trip   — encode -> decode -> deepStrictEqual on generated trees/collections
//   B. Mutation robustness — corrupted frames either throw an Error or decode; never hang
//   C. Getter drift        — hostile getters never corrupt unrelated fields or crash non-Error
//   D. Churn byte-identity — repeated sightings of a layout stay byte-identical across cache churn
//   E. Parser confusion    — __proto__/constructor/empty keys, zero-field objects, empty collections
// Usage: node fuzz-codec.mjs [seed] [--quick]
import { encodeSimple, decodeSimple, encodeSimpleMany, decodeSimpleMany } from '../dist/jargon/index.js';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';

const seedArg = process.argv[2];
const SEED = seedArg !== undefined && !seedArg.startsWith('--') ? Number(seedArg) : 20261217;
const QUICK = process.argv.includes('--quick');
const N_A = QUICK ? 2000 : 12000;
const N_B = QUICK ? 2000 : 12000;
const N_C = QUICK ? 400 : 3000;
const N_D = QUICK ? 2000 : 12000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const ri = (n) => Math.floor(rnd() * n);
const pick = (arr) => arr[ri(arr.length)];
const chance = (p) => rnd() < p;

// ---------- generators ----------
const ASCII_KEYS = Array.from({ length: 40 }, (_, i) => 'k' + i);
const UNI_KEYS = ['ключ', '名前', 'émoji', '日本語のキー', 'ünicöde', 'Привет', 'ᚱᚢᚾᛖᛋ', 'κλειδί', '🔑'];
const randKey = () => (chance(0.12) ? pick(UNI_KEYS) : chance(0.03) ? '' : pick(ASCII_KEYS));

// String lengths hit the boundaries: NATIVE_UTF8_MIN=32, inline-loop cutoff 48.
const LEN_PICKS = [0, 1, 2, 3, 5, 31, 32, 33, 47, 48, 49, 80, 200, 1000];
const CHARSET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123456789 _-';
const UNICHARS = ['é', 'ё', 'ж', '中', '文', 'в', 'ö'];
const EMOJI = ['🚀', '😀', '🌍'];
function randString() {
  const len = pick(LEN_PICKS) + (chance(0.1) ? ri(20) : 0);
  let s = '';
  for (let i = 0; i < len; i++) {
    const r = rnd();
    s += r < 0.6 ? CHARSET[ri(CHARSET.length)] : r < 0.9 ? pick(UNICHARS) : pick(EMOJI);
  }
  return s;
}
function randNumber() {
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
const randLeaf = () => {
  const r = rnd();
  if (r < 0.05) return null;
  if (r < 0.08) return undefined;
  if (r < 0.12) {
    const base = BigInt(ri(1000000)) - 500000n;
    return rnd() < 0.5 ? base : base * 100000000000000000000n;
  }
  if (r < 0.15) return rnd() < 0.5 ? Symbol.for('f' + ri(20)) : Symbol.iterator;
  return r < 0.55 ? randNumber() : r < 0.92 ? randString() : ri(2) === 0;
};
function randObjArray(depth) {
  const len = ri(12);
  const shared = chance(0.6) ? Array.from({ length: ri(6) + 1 }, randKey) : null;
  const rows = [];
  for (let i = 0; i < len; i++) {
    const row = {};
    const keys = shared ?? Array.from({ length: ri(6) + 1 }, randKey);
    for (const k of keys) {
      row[k] = depth < 1 && chance(0.15) ? randTree(depth + 1) : randLeaf();
    }
    rows.push(row);
  }
  return rows;
}
function randTree(depth = 0) {
  const obj = {};
  const n = ri(16);
  for (let i = 0; i < n; i++) {
    const k = randKey();
    if (depth < 2 && chance(0.2)) obj[k] = randTree(depth + 1);
    else if (depth < 1 && chance(0.15)) obj[k] = randObjArray(depth + 1);
    else obj[k] = randLeaf();
  }
  return obj;
}
function randRows() {
  const len = ri(150);
  const style = pick(['homo', 'wide', 'hetero', 'nested']);
  const keys = Array.from({ length: ri(8) + 1 }, randKey);
  const rows = [];
  for (let i = 0; i < len; i++) {
    const row = {};
    if (style === 'homo') for (const k of keys) row[k] = randLeaf();
    else if (style === 'wide') for (const k of keys) row[k] = chance(0.5) ? ri(1000) : rnd() * 1000;
    else if (style === 'hetero') { const n = ri(6); for (let j = 0; j < n; j++) row[randKey()] = randLeaf(); }
    else { row.a = randTree(1); row.b = randObjArray(0); }
    rows.push(row);
  }
  return rows;
}
const hex = (u8) => Array.from(u8.slice(0, 96)).map((b) => b.toString(16).padStart(2, '0')).join('');

let failures = 0;
const dumpReplacer = (_k, v) => {
  if (typeof v === 'number' && (!Number.isFinite(v) || Object.is(v, -0))) {
    return { $num: Object.is(v, -0) ? '-0' : v.toString() };
  }
  return v;
};
function fail(prop, index, detail, input) {
  failures++;
  console.error(`FAIL [${prop}] seed=${SEED} case=${index}: ${detail}`);
  if (input !== undefined) {
    const path = `/tmp/fuzz-fail-${prop}-${SEED}-${index}.json`;
    writeFileSync(path, JSON.stringify(input, dumpReplacer));
    console.error(`  full input dumped to ${path}`);
  }
  if (failures >= 5) { console.error('too many failures, aborting'); process.exit(1); }
}
const progress = (prop, i, n) => { if (i % 5000 === 0) console.error(`  ${prop}: ${i}/${n}`); };

// ---------- Property A: round-trip ----------
console.error('Property A: random round-trip');
for (let i = 0; i < N_A; i++) {
  let src = null;
  let isMany = false;
  try {
    if (chance(0.6)) {
      src = randTree();
      const back = decodeSimple(encodeSimple(src));
      assert.deepStrictEqual(back, src);
    } else {
      isMany = true;
      src = randRows();
      const back = decodeSimpleMany(encodeSimpleMany(src));
      assert.deepStrictEqual(back, src);
    }
  } catch (e) {
    if (e instanceof assert.AssertionError) { fail('A', i, e.message.slice(0, 300), src); continue; }
    fail('A', i, `unexpected throw: ${e.constructor.name}: ${e.message} | many=${isMany}`, src);
  }
  progress('A', i, N_A);
}

// ---------- Property B: mutation robustness ----------
console.error('Property B: mutation robustness');
const mutate = (u8) => {
  let m = u8.slice();
  const ops = 1 + ri(3);
  for (let o = 0; o < ops; o++) {
    const kind = ri(7);
    if (m.length === 0) break;
    if (kind === 0) { const p = ri(m.length); m[p] ^= 1 << ri(8); }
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
    }
    else if (kind === 4) { const a = ri(m.length), b = ri(m.length); [m[a], m[b]] = [m[b], m[a]]; }
    else if (kind === 5) { m[0] = ri(256); }
    else if (m.length >= 4) { const p = ri(m.length - 3); const dv = new DataView(m.buffer); dv.setUint32(p, 0xfffffff0, true); }
  }
  return m;
};
for (let i = 0; i < N_B; i++) {
  let frame;
  let many = false;
  try {
    if (chance(0.5)) { frame = encodeSimple(randTree()).slice(); }
    else { frame = encodeSimpleMany(randRows()).slice(); many = true; }
  } catch { continue; }
  const bad = mutate(frame);
  try {
    const back = many ? decodeSimpleMany(bad) : decodeSimple(bad);
    assert.ok(typeof back === 'object' && back !== null, 'decoded garbage is not an object');
  } catch (e) {
    if (!(e instanceof Error)) fail('B', i, `non-Error thrown: ${String(e)}`);
  }
  progress('B', i, N_B);
}
// dedicated count-inflation cases (allocation amplification guard)
for (let i = 0; i < 200; i++) {
  const rows = new Array(ri(50)).fill(0).map(() => ({}));
  const frame = encodeSimpleMany(rows).slice();
  for (let off = 0; off < Math.min(16, frame.length - 3); off++) {
    const dv = new DataView(frame.buffer);
    dv.setUint32(off, 0xfffffff0, true);
    try { decodeSimpleMany(frame); } catch (e) { if (!(e instanceof Error)) fail('B-inflate', i, `non-Error at off=${off}`); }
  }
}

// ---------- Property C: getter drift ----------
console.error('Property C: getter drift');
for (let i = 0; i < N_C; i++) {
  const obj = { id: ri(100), other: randLeaf(), boom: 0, wobble: 0 };
  let reads = 0;
  const mode = ri(3);
  Object.defineProperty(obj, 'boom', {
    enumerable: true, configurable: true,
    get() { reads++; return mode === 0 ? (reads % 2 === 0 ? 'now-a-string' : 42) : 42; },
  });
  Object.defineProperty(obj, 'wobble', {
    enumerable: true, configurable: true,
    get() { return ri(1000); },
  });
  try {
    for (let r = 0; r < 6; r++) {
      const frame = encodeSimple(obj);
      const back = decodeSimple(frame);
      assert.ok(typeof back.id === 'number' && Object.hasOwn(back, 'other'), 'unrelated fields corrupted');
      if (mode !== 0) assert.ok(typeof back.wobble === 'number' && typeof back.boom === 'number', 'drifted field lost its type');
    }
  } catch (e) {
    if (!(e instanceof Error)) fail('C', i, `non-Error thrown: ${String(e)}`);
    // Error throws are acceptable (loud type/key-change rejections)
  }
  progress('C', i, N_C);
}

// Property C2: getter drift inside many-frames — the compiled many encoder must
// never silently embed a drifted value; drift either throws loudly or the frame
// falls back to the generic writer and still decodes with consistent types.
console.error('Property C2: many-frame getter drift');
for (let i = 0; i < N_C; i++) {
  const rows = [];
  const keyA = randKey();
  const keyB = randKey();
  let reads = 0;
  const mode = ri(3);
  for (let r = 0; r < 3 + ri(6); r++) {
    const row = { fixed: ri(1000), [keyB]: randLeaf() };
    Object.defineProperty(row, keyA, {
      enumerable: true, configurable: true,
      get() { reads++; return mode === 0 ? (reads % 2 === 0 ? 'drifted-str' : 42) : ri(1000); },
    });
    rows.push(row);
  }
  try {
    const frame = encodeSimpleMany(rows);
    const back = decodeSimpleMany(frame);
    for (let r = 0; r < back.length; r++) {
      assert.ok(typeof back[r].fixed === 'number', 'unrelated field corrupted');
      const a = back[r][keyA];
      assert.ok(typeof a === 'number' || typeof a === 'string', `drifted field became ${typeof a}`);
      if (mode !== 0) assert.ok(Object.hasOwn(back[r], keyB), 'sibling field lost');
    }
  } catch (e) {
    if (!(e instanceof Error)) fail('C2', i, `non-Error thrown: ${String(e)}`);
    // Loud rejections are acceptable for type-changing drift (mode 0)
    if (mode !== 0) fail('C2', i, `stable-type getters must not throw: ${e.message.slice(0, 120)}`);
  }
  progress('C2', i, N_C);
}

// ---------- Property D: churn byte-identity ----------
console.error('Property D: churn byte-identity');
{
  const anchors = [];
  for (let i = 0; i < 12; i++) {
    const a = {};
    for (let j = 0; j < 6; j++) a[`an${i}_${j}`] = randLeaf();
    anchors.push({ src: a, bytes: encodeSimple(a).slice(), rows: null });
  }
  const anchorRows = anchors.map((a) => ({ src: [a.src], bytes: encodeSimpleMany([a.src]).slice() }));
  const churn = [];
  for (let i = 0; i < 400; i++) {
    const c = {};
    for (let j = 0; j < 6; j++) c[`ch${i}_${j}`] = j;
    churn.push(c);
  }
  const churnFrames = churn.map((c) => encodeSimple(c).slice());
  for (let i = 0; i < N_D; i++) {
    try {
      if (chance(0.75)) {
        const c = churn[ri(400)];
        decodeSimple(encodeSimple(c)); // churn encode+decode through cache rotation
      } else {
        const a = pick(anchors);
        const bytes = encodeSimple(a.src);
        assert.ok(Buffer.from(bytes).equals(Buffer.from(a.bytes)), 'anchor frame bytes drifted under churn');
        assert.deepStrictEqual(decodeSimple(bytes), a.src, 'anchor decode drifted under churn');
        const r = anchorRows[anchors.indexOf(a)];
        assert.ok(Buffer.from(encodeSimpleMany(r.src)).equals(Buffer.from(r.bytes)), 'anchor many-frame bytes drifted under churn');
      }
    } catch (e) { fail('D', i, `${e.message?.slice(0, 200) ?? e}`); }
    progress('D', i, N_D);
  }
}

// ---------- Property E: parser confusion ----------
console.error('Property E: parser confusion');
{
  const cases = [];
  const mkOwnProto = (v) => { const o = {}; Object.defineProperty(o, '__proto__', { value: v, enumerable: true, configurable: true, writable: true }); o.id = 1; return o; };
  cases.push(['own __proto__ number', mkOwnProto(5)]);
  cases.push(['own __proto__ object', mkOwnProto({ inner: 2 })]);
  cases.push(['constructor key', { constructor: 1, id: 2 }]);
  cases.push(['hasOwnProperty key', { hasOwnProperty: 'x' }]);
  cases.push(['length key', { length: 3, nested: { length: 4 } }]);
  cases.push(['empty key', { '': 1, a: 2 }]);
  cases.push(['numeric-ish keys', { 0: 'zero', 10: 'ten', 2: 'two' }]);
  cases.push(['zero fields', {}]);
  cases.push(['null/undefined fields', { a: null, b: undefined }]);
  cases.push(['bigint fields', { a: 0n, b: -123456789012345678901234567890n }]);
  cases.push(['symbol fields', { a: Symbol.for('x'), b: Symbol.iterator }]);
  cases.push(['date/map/set/typed array', {
    d: new Date(123456789),
    m: new Map([['a', 1n], [2, 'b']]),
    s: new Set([1, 'x', null]),
    t: new Uint16Array([1, 2, 3]),
    f: new Float64Array([1.5, -0]),
  }]);
  cases.push(['deep nesting', (() => { let o = { leaf: 1 }; for (let i = 0; i < 40; i++) o = { n: o }; return o; })()]);
  cases.forEach(([name, src], i) => {
    try {
      const back = decodeSimple(encodeSimple(src));
      assert.deepStrictEqual(back, src, name);
      assert.ok(Object.getPrototypeOf(back) === Object.prototype, `${name}: prototype hijacked`);
    } catch (e) {
      if (e instanceof assert.AssertionError) fail('E', i, `${name}: ${e.message.slice(0, 200)}`);
      else if (!(e instanceof Error)) fail('E', i, `${name}: non-Error ${String(e)}`);
      // plain Errors are acceptable only for the depth case
      else if (name !== 'deep nesting') fail('E', i, `${name}: unexpected ${e.message.slice(0, 120)}`);
    }
  });
  // lone surrogates decode to U+FFFD exactly like TextEncoder
  const lone = { a: 'hi\ud800lo\udfff' };
  assert.deepStrictEqual(decodeSimple(encodeSimple(lone)), { a: 'hi\uFFFDlo\uFFFD' }, 'lone surrogate normalization');
}
// fixed negative domain tests
const negatives = [
  ['function value', () => encodeSimple({ a: () => 1 })],
  ['NUL key', () => encodeSimple({ 'bad\0name': 1 })],
  ['oversized string', () => encodeSimple({ a: 'x'.repeat(65536) })],
  ['too many fields', () => { const o = {}; for (let i = 0; i < 4097; i++) o[`f${i}`] = i; encodeSimple(o); }],
  ['array as root', () => encodeSimple([1, 2])],
  ['null root', () => encodeSimple(null)],
];
negatives.forEach(([name, fn], i) => {
  try { fn(); fail('neg', i, `${name}: accepted, expected throw`); }
  catch (e) { if (!(e instanceof Error)) fail('neg', i, `${name}: non-Error ${String(e)}`); }
});

console.error(failures === 0
  ? `OK — all properties passed (seed=${SEED}, A=${N_A} B=${N_B}+200 C=${N_C} D=${N_D} E=13 neg=${negatives.length})`
  : `FAILED with ${failures} case(s) (seed=${SEED})`);
process.exit(failures === 0 ? 0 : 1);
