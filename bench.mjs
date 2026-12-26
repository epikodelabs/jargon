// Jargon benchmarks.
// Usage: npm run bench            (builds dist/jargon, then runs this script)
//        node bench.mjs --quick   (fewer timing rounds)
//        node bench.mjs --cold    (adversarial cold-layout/cache-churn probe)

import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFast, encodeFast } from './dist/jargon/index.js';
import { runCodecBenchmark } from './scripts/bench-codec.mjs';

export { runCodecBenchmark };

const COLD_N = 400;
const NAME_POOL = 3200;
const CHURN_COUNT = 2048;
const HOT_SHAPES = 12;
const SKEW_OPS = 6000;

// ---------------------------------------------------------------------------
// Adversarial cold-layout benchmark + zero-field amplification probe
// ---------------------------------------------------------------------------

function makeColdNames() {
  return Array.from({ length: NAME_POOL }, (_, i) => 'k' + i);
}

function makeChurnObjects(names) {
  const churnObjs = [];
  for (let i = 0; i < CHURN_COUNT; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[(i * 7 + j * 311) % NAME_POOL]] = j; // unique 6-key sets
    churnObjs.push(o);
  }
  return churnObjs;
}

function makeChurnFrames(churnObjs) {
  return churnObjs.map((o) => encodeFast(o).slice());
}

function measureColdWarmDecode(results) {
  // ---- warm baseline: fixed 6-field shape ----
  const warmRows = Array.from({ length: 1000 }, (_, i) => ({ a: i, b: 'u' + i, c: i % 2 === 0, d: i + 0.5, e: i * 3, f: 'v' + i }));
  const warmFrame = encodeFast(warmRows);
  const t0 = performance.now();
  for (let i = 0; i < COLD_N; i++) decodeFast(warmFrame);
  results.warm.decodeFastOpsPerSec = Math.round(COLD_N * 1000 / (performance.now() - t0));
}

function measureColdChurnEncode(results, churnObjs) {
  // ---- cold churn encode: unique shapes beyond cache caps ----
  const t0 = performance.now();
  for (let i = 0; i < COLD_N; i++) encodeFast(churnObjs[i % CHURN_COUNT]);
  results.churnEncode.opsPerSec = Math.round(COLD_N * 1000 / (performance.now() - t0));
}

function measureColdChurnDecodeFIFO(results, churnFrames) {
  // ---- cold churn decode: pure churn (working set >> cache, LRU == FIFO) ----
  const t0 = performance.now();
  for (let i = 0; i < COLD_N; i++) decodeFast(churnFrames[i % CHURN_COUNT]);
  results.churnDecodeFIFO.opsPerSec = Math.round(COLD_N * 1000 / (performance.now() - t0));
}

function makeReuseFrames(names) {
  const reuseObjs = [];
  for (let i = 0; i < 320; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[(i * 11 + j * 733) % NAME_POOL]] = j;
    reuseObjs.push(o);
  }
  return reuseObjs.map((o) => encodeFast(o).slice());
}

function measureColdReuseDecode(results, names) {
  // ---- reuse pattern: 320 shapes, 2 consecutive uses each (locality; LRU keeps hot 256) ----
  const reuseFrames = makeReuseFrames(names);
  const seq = [];
  for (let i = 0; i < 320; i++) { seq.push(i, i); } // each shape twice per pass
  const t0 = performance.now();
  for (let i = 0; i < COLD_N; i++) decodeFast(reuseFrames[seq[i % seq.length]]);
  results.churnDecodeReuse.opsPerSec = Math.round(COLD_N * 1000 / (performance.now() - t0));
}

function makeHotFrames(names) {
  const hotObjs = [];
  for (let i = 0; i < HOT_SHAPES; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[NAME_POOL - 1 - ((i * 17 + j * 41) % NAME_POOL)]] = j;
    hotObjs.push(o);
  }
  return hotObjs.map((o) => encodeFast(o).slice());
}

function measureColdSkewDecode(results, names, churnFrames) {
  // ---- frequency-skew decode: 12 hot shapes re-accessed every ~200 ops amid a
  // 300-frame cold rotation (total distinct 312 > 256 cache capacity). LRU keeps the
  // hot shapes alive (touched on every hit) and keeps the last 244 cold ones cached;
  // FIFO evicts the hot shapes once 256 distinct cold frames have been inserted
  // since their single insertion, so nearly every decode recompiles (~100us each).
  const hotFrames = makeHotFrames(names);
  const coldRot = churnFrames.slice(0, 300);
  const t0 = performance.now();
  let hotAccesses = 0;
  for (let i = 0; i < SKEW_OPS; i++) {
    if (i % 200 === 0 && i > 0) {
      decodeFast(hotFrames[(i / 200) % HOT_SHAPES]);
      hotAccesses++;
    } else {
      decodeFast(coldRot[i % 300]);
    }
  }
  const skewMs = performance.now() - t0;
  results.skewDecode = {
    opsPerSec: Math.round(SKEW_OPS * 1000 / skewMs),
    hotAccesses,
    note: '12 hot shapes every ~200 ops + 300-frame cold rotation, 256-entry cache',
  };
}

function measureColdCompileCost(results, names) {
  // ---- single cold decode cost (compilation included) ----
  const single = [];
  for (let i = 0; i < 40; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[NAME_POOL - 1 - (i * 13 + j * 97) % NAME_POOL]] = j;
    single.push(encodeFast(o).slice());
  }
  // warm up JIT with one decode each first, then time fresh decodes of unseen frames
  for (const frame of single.slice(0, 20)) decodeFast(frame);
  const t0 = performance.now();
  for (let i = 20; i < 40; i++) decodeFast(single[i]);
  results.compileCost.usPerColdDecode = Math.round((performance.now() - t0) * 1000 / 20 * 1000) / 1000;
}

function measureZeroFieldAmplification(results) {
  // ---- zero-field array amplification ----
  const EMPTY = 1_000_000;
  const empties = new Array(EMPTY).fill(0).map(() => ({}));
  let t0 = performance.now();
  const ef = encodeFast(empties).slice();
  const encMs = performance.now() - t0;
  const heapBefore = process.memoryUsage().heapUsed;
  t0 = performance.now();
  const back = decodeFast(ef);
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
}

export function runColdBenchmark(label = 'build') {
  const suiteStart = performance.now();
  const results = { label, warm: {}, churnEncode: {}, churnDecodeFIFO: {}, churnDecodeReuse: {}, zeroField: {}, compileCost: {} };

  measureColdWarmDecode(results);
  const names = makeColdNames();
  const churnObjs = makeChurnObjects(names);
  measureColdChurnEncode(results, churnObjs);
  const churnFrames = makeChurnFrames(churnObjs);
  measureColdChurnDecodeFIFO(results, churnFrames);
  measureColdReuseDecode(results, names);
  measureColdSkewDecode(results, names, churnFrames);
  measureColdCompileCost(results, names);
  measureZeroFieldAmplification(results);

  results.nodeVersion = process.version;
  results.platform = process.platform;
  results.arch = process.arch;
  results.elapsedMs = Math.round(performance.now() - suiteStart);
  return results;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const args = process.argv.slice(2);
  const QUICK = args.includes('--quick');
  const MODE = args.includes('--cold') ? 'cold' : 'codec';

  if (MODE === 'cold') {
    const coldIndex = args.indexOf('--cold');
    const candidate = args[coldIndex + 1];
    const label = candidate && !candidate.startsWith('--') ? candidate : 'build';
    const results = runColdBenchmark(label);
    console.log(JSON.stringify(results, null, 1));
  } else {
    const data = runCodecBenchmark({ quick: QUICK });
    console.log('Jargon vs JSON benchmark (warmed up)');
    console.log(`Node ${data.nodeVersion} | ${data.platform} ${data.arch} | median of ${data.rounds} alternating rounds | ${data.warmupMs} ms warmup per pair`);
    console.log('Throughput is batches/sec and objects/sec; bytes are UTF-8 payload per object.');
    console.table(data.results);
  }
}
