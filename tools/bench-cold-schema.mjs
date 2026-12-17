// Adversarial cold-schema benchmark + zero-field amplification probe
// Usage: node bench-cold-schema.mjs <label>
import { encodeSimple, decodeSimple, encodeSimpleMany, decodeSimpleMany } from '../dist/index.js';

const label = process.argv[2] ?? 'build';
const results = { label, warm: {}, churnEncode: {}, churnDecodeFIFO: {}, churnDecodeReuse: {}, zeroField: {}, compileCost: {} };

// ---- warm baseline: fixed 6-field shape ----
const warmRows = Array.from({ length: 1000 }, (_, i) => ({ a: i, b: 'u' + i, c: i % 2 === 0, d: i + 0.5, e: i * 3, f: 'v' + i }));
const warmFrame = encodeSimpleMany(warmRows);
const N = 400;
let t0 = performance.now();
for (let i = 0; i < N; i++) decodeSimpleMany(warmFrame);
results.warm.decodeManyOpsPerSec = Math.round(N * 1000 / (performance.now() - t0) * 1000);

// ---- cold churn encode: unique shapes beyond cache caps ----
const NAME_POOL = 3200;
const names = Array.from({ length: NAME_POOL }, (_, i) => 'k' + i);
const churnObjs = [];
for (let i = 0; i < 2048; i++) {
  const o = {};
  for (let j = 0; j < 6; j++) o[names[(i * 7 + j * 311) % NAME_POOL]] = j; // unique 6-key sets
  churnObjs.push(o);
}
t0 = performance.now();
for (let i = 0; i < N; i++) encodeSimple(churnObjs[i % 2048]);
results.churnEncode.opsPerSec = Math.round(N * 1000 / (performance.now() - t0) * 1000);

// ---- cold churn decode: pure churn (working set >> cache, LRU == FIFO) ----
const churnFrames = churnObjs.map((o) => encodeSimple(o).slice());
t0 = performance.now();
for (let i = 0; i < N; i++) decodeSimple(churnFrames[i % 2048]);
results.churnDecodeFIFO.opsPerSec = Math.round(N * 1000 / (performance.now() - t0) * 1000);

// ---- reuse pattern: 320 shapes, 2 consecutive uses each (locality; LRU keeps hot 256) ----
const reuseObjs = [];
for (let i = 0; i < 320; i++) {
  const o = {};
  for (let j = 0; j < 6; j++) o[names[(i * 11 + j * 733) % NAME_POOL]] = j;
  reuseObjs.push(o);
}
const reuseFrames = reuseObjs.map((o) => encodeSimple(o).slice());
const seq = [];
for (let i = 0; i < 320; i++) { seq.push(i, i); } // each shape twice per pass
t0 = performance.now();
for (let i = 0; i < N; i++) decodeSimple(reuseFrames[seq[i % seq.length]]);
results.churnDecodeReuse.opsPerSec = Math.round(N * 1000 / (performance.now() - t0) * 1000);

// ---- frequency-skew decode: 12 hot shapes re-accessed every ~200 ops amid a
// 300-frame cold rotation (total distinct 312 > 256 cache capacity). LRU keeps the
// hot shapes alive (touched on every hit) and keeps the last 244 cold ones cached;
// FIFO evicts the hot shapes once 256 distinct cold frames have been inserted
// since their single insertion, so nearly every decode recompiles (~100us each).
const HOT = 12;
const hotObjs = [];
for (let i = 0; i < HOT; i++) {
  const o = {};
  for (let j = 0; j < 6; j++) o[names[NAME_POOL - 1 - ((i * 17 + j * 41) % NAME_POOL)]] = j;
  hotObjs.push(o);
}
const hotFrames = hotObjs.map((o) => encodeSimple(o).slice());
const coldRot = churnFrames.slice(0, 300);
const SKEW_OPS = 6000;
t0 = performance.now();
let hotAccesses = 0;
for (let i = 0; i < SKEW_OPS; i++) {
  if (i % 200 === 0 && i > 0) {
    decodeSimple(hotFrames[(i / 200) % HOT]);
    hotAccesses++;
  } else {
    decodeSimple(coldRot[i % 300]);
  }
}
const skewMs = performance.now() - t0;
results.skewDecode = {
  opsPerSec: Math.round(SKEW_OPS * 1000 / skewMs),
  hotAccesses,
  note: '12 hot shapes every ~200 ops + 300-frame cold rotation, 256-entry cache',
};

// ---- single cold decode cost (compilation included) ----
const single = [];
for (let i = 0; i < 40; i++) {
  const o = {};
  for (let j = 0; j < 6; j++) o[names[NAME_POOL - 1 - (i * 13 + j * 97) % NAME_POOL]] = j;
  single.push(encodeSimple(o).slice());
}
// warm up JIT with one decode each first, then time fresh decodes of unseen frames
const pre = single.slice(0, 20).map(decodeSimple);
t0 = performance.now();
for (let i = 20; i < 40; i++) decodeSimple(single[i]);
results.compileCost.usPerColdDecode = Math.round((performance.now() - t0) * 1000 / 20 * 1000) / 1000;

// ---- zero-field collection amplification (item 6) ----
const EMPTY = 1_000_000;
const empties = new Array(EMPTY).fill(0).map(() => ({}));
t0 = performance.now();
const ef = encodeSimpleMany(empties).slice();
const encMs = performance.now() - t0;
const heapBefore = process.memoryUsage().heapUsed;
t0 = performance.now();
const back = decodeSimpleMany(ef);
const decMs = performance.now() - t0;
const heapAfter = process.memoryUsage().heapUsed;
results.zeroField = {
  rows: EMPTY,
  frameBytes: ef.length,
  encodeMs: Math.round(encMs * 10) / 10,
  decodeMs: Math.round(decMs * 10) / 10,
  heapGrowthMB: Math.round((heapAfter - heapBefore) / 1048576 * 10) / 10,
  bytesPerRowOnWire: ef.length / EMPTY,
  rowsDecodedPerMs: Math.round(EMPTY / decMs),
  amplification: Math.round((heapAfter - heapBefore) / ef.length),
  maxCollectionLengthGuard: 1_000_000,
  allEmpty: back.length === EMPTY && Object.keys(back[0]).length === 0,
};

console.log(JSON.stringify(results, null, 1));
