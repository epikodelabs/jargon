// Jargon benchmarks.
// Usage: npm run bench            (builds dist/jargon, then runs this script)
//        node bench.mjs --quick   (fewer timing rounds)
//        node bench.mjs --cold    (adversarial cold-layout/cache-churn probe)

import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {
  decodeFast,
  decodeFastMany,
  encodeFast,
  encodeFastMany,
} from './dist/jargon/index.js';

const args = process.argv.slice(2);
const QUICK = args.includes('--quick');
const MODE = args.includes('--cold') ? 'cold' : 'codec';

// ---------------------------------------------------------------------------
// Codec vs JSON (40 warmed-up workloads)
// ---------------------------------------------------------------------------

function runCodecBenchmark() {
  const ROUNDS = Number(process.env.BENCH_ROUNDS ?? (QUICK ? 3 : 5));
  const WARMUP_MS = Number(process.env.BENCH_WARMUP_MS ?? 30);
  if (!Number.isSafeInteger(ROUNDS) || ROUNDS < 1) {
    throw new Error('BENCH_ROUNDS must be a positive integer');
  }
  if (!Number.isFinite(WARMUP_MS) || WARMUP_MS < 0) {
    throw new Error('BENCH_WARMUP_MS must be a non-negative number');
  }

  const utf8Encoder = new TextEncoder();
  const results = [];

  const makeObject = (kind, fieldCount, index) => {
    const value = {};
    for (let i = 0; i < fieldCount; i++) {
      const key = `f${i}`;
      if (kind === 'ascii') value[key] = `text-${index}-${i}`;
      else if (kind === 'unicode') value[key] = `значение-${index}-${i}-世界`;
      else if (kind === 'numeric') value[key] = i % 2 === 0 ? index * 31 + i : (index + i) * 1.25;
      else if (i % 4 === 0) value[key] = index % 2 === 0;
      else if (i % 4 === 1) value[key] = index * 13 + i;
      else if (i % 4 === 2) value[key] = (index + i) * 0.5;
      else value[key] = `row-${index}-${i}`;
    }
    return value;
  };

  const makeRows = (kind, fieldCount, rowCount) =>
    Array.from({ length: rowCount }, (_, i) => makeObject(kind, fieldCount, i));

  let sink;
  const time = (fn, iterations) => {
    const start = performance.now();
    let result;
    for (let i = 0; i < iterations; i++) result = fn();
    sink = result;
    return performance.now() - start;
  };

  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
  };

  const measurePair = (binary, json, iterations) => {
    // Time-based warmup gives generated encoders/decoders enough calls to tier up
    // on fast and slow machines alike (a fixed small call count skews single-object rows).
    const warmStart = performance.now();
    do {
      sink = binary();
      sink = json();
    } while (performance.now() - warmStart < WARMUP_MS);
    const binaryTimes = [];
    const jsonTimes = [];
    for (let round = 0; round < ROUNDS; round++) {
      if (round % 2 === 0) {
        binaryTimes.push(time(binary, iterations));
        jsonTimes.push(time(json, iterations));
      } else {
        jsonTimes.push(time(json, iterations));
        binaryTimes.push(time(binary, iterations));
      }
    }
    return [median(binaryTimes), median(jsonTimes)];
  };

  const utf8Bytes = (text) => utf8Encoder.encode(text).byteLength;

  const speedupText = (binaryOps, jsonOps) => {
    const ratio = binaryOps / jsonOps;
    return ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
  };

  const report = (
    category, workload, items, iterations,
    binary, json, binaryBytes, jsonBytes,
  ) => {
    const [binaryMs, jsonMs] = measurePair(binary, json, iterations);
    const binaryBatches = iterations * 1000 / binaryMs;
    const jsonBatches = iterations * 1000 / jsonMs;
    results.push({
      category,
      workload,
      items,
      'bin batch/s': Math.round(binaryBatches),
      'JSON batch/s': Math.round(jsonBatches),
      'bin obj/s': Math.round(binaryBatches * items),
      'JSON obj/s': Math.round(jsonBatches * items),
      speedup: speedupText(binaryBatches, jsonBatches),
      'bin B/obj': binaryBytes === null ? '-' : Number((binaryBytes / items).toFixed(2)),
      'JSON B/obj': jsonBytes === null ? '-' : Number((jsonBytes / items).toFixed(2)),
    });
  };

  const sizes = [3, 6, 12, 30];
  const singleCases = [
    ...sizes.map((fields) => ({ label: `${fields} mixed fields`, kind: 'mixed', fields })),
    { label: '6 ascii fields', kind: 'ascii', fields: 6 },
    { label: '6 unicode fields', kind: 'unicode', fields: 6 },
    { label: '6 numeric fields', kind: 'numeric', fields: 6 },
  ];

  for (const { label, kind, fields } of singleCases) {
    const sample = makeObject(kind, fields, 1);
    const encoded = encodeFast(sample).slice();
    const json = JSON.stringify(sample);
    const binaryBytes = encoded.byteLength;
    const jsonBytes = utf8Bytes(json);
    assert.deepStrictEqual(decodeFast(encoded), sample);
    report('single object', `${label} encode`, 1, 2000,
      () => encodeFast(sample), () => JSON.stringify(sample), binaryBytes, jsonBytes);
    report('single object', `${label} decode`, 1, 2000,
      () => decodeFast(encoded), () => JSON.parse(json), binaryBytes, jsonBytes);
    report('single object', `${label} round trip`, 1, 2000,
      () => decodeFast(encodeFast(sample)), () => JSON.parse(JSON.stringify(sample)), binaryBytes, jsonBytes);
  }

  const repeatedRows = makeRows('mixed', 6, 1000);
  const repeatedEncoded = repeatedRows.map((row) => encodeFast(row).slice());
  const repeatedJsonStrings = repeatedRows.map((row) => JSON.stringify(row));
  const repeatedBinaryBytes = repeatedEncoded.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const repeatedJsonBytes = repeatedJsonStrings.reduce((sum, text) => sum + utf8Bytes(text), 0);
  report('repeated objects', '1000 rows encode (per-row frames)', 1000, 10,
    () => { for (const row of repeatedRows) encodeFast(row); },
    () => { for (const row of repeatedRows) JSON.stringify(row); },
    repeatedBinaryBytes, repeatedJsonBytes);
  report('repeated objects', '1000 rows decode (per-row frames)', 1000, 10,
    () => repeatedEncoded.map((bytes) => decodeFast(bytes)),
    () => repeatedJsonStrings.map((text) => JSON.parse(text)),
    repeatedBinaryBytes, repeatedJsonBytes);
  report('repeated objects', '1000 rows round trip (per-row)', 1000, 10,
    () => { for (const row of repeatedRows) decodeFast(encodeFast(row)); },
    () => { for (const row of repeatedRows) JSON.parse(JSON.stringify(row)); },
    repeatedBinaryBytes, repeatedJsonBytes);

  for (const fields of sizes) {
    const rows = makeRows('mixed', fields, 1000);
    const frame = encodeFastMany(rows).slice();
    const json = JSON.stringify(rows);
    const binaryBytes = frame.byteLength;
    const jsonBytes = utf8Bytes(json);
    assert.deepStrictEqual(decodeFastMany(frame), rows);
    report('collection frame', `${fields} fields encode`, 1000, 10,
      () => encodeFastMany(rows), () => JSON.stringify(rows), binaryBytes, jsonBytes);
    report('collection frame', `${fields} fields decode`, 1000, 10,
      () => decodeFastMany(frame), () => JSON.parse(json), binaryBytes, jsonBytes);
    report('collection frame', `${fields} fields round trip`, 1000, 10,
      () => decodeFastMany(encodeFastMany(rows)), () => JSON.parse(JSON.stringify(rows)), binaryBytes, jsonBytes);
  }

  {
    const sample = makeObject('mixed', 6, 1);
    const retained = encodeFast(sample).slice();
    const json = JSON.stringify(sample);
    report('retained output', 'single object encode + copy', 1, 2000,
      () => encodeFast(sample).slice(), () => JSON.stringify(sample), retained.byteLength, utf8Bytes(json));
    report('retained output', 'single object retained round trip', 1, 2000,
      () => decodeFast(encodeFast(sample).slice()), () => JSON.parse(JSON.stringify(sample)), retained.byteLength, utf8Bytes(json));

    const rows = makeRows('mixed', 6, 1000);
    const frame = encodeFastMany(rows).slice();
    const jsonRows = JSON.stringify(rows);
    report('retained output', 'collection encode + copy', 1000, 10,
      () => encodeFastMany(rows).slice(), () => JSON.stringify(rows), frame.byteLength, utf8Bytes(jsonRows));
  }

  {
    const COLD_LAYOUTS = 100;
    const COLD_WARMUP_ROUNDS = 5;
    const coldSets = Array.from({ length: COLD_WARMUP_ROUNDS + ROUNDS }, (_, round) =>
      Array.from({ length: COLD_LAYOUTS }, (_, i) => {
        const value = {};
        const seed = round * COLD_LAYOUTS + i;
        for (let f = 0; f < 6; f++) {
          const key = `c${seed}_f${f}`;
          if (f % 4 === 0) value[key] = seed % 2 === 0;
          else if (f % 4 === 1) value[key] = seed * 13 + f;
          else if (f % 4 === 2) value[key] = (seed + f) * 0.5;
          else value[key] = `row-${seed}-${f}`;
        }
        return value;
      }));
    const binaryTimes = [];
    const jsonTimes = [];
    for (let round = 0; round < COLD_WARMUP_ROUNDS + ROUNDS; round++) {
      const set = coldSets[round];
      const orders = round % 2 === 0 ? ['binary', 'json'] : ['json', 'binary'];
      for (const order of orders) {
        const start = performance.now();
        if (order === 'binary') {
          for (let i = 0; i < set.length; i++) encodeFast(set[i]);
        } else {
          for (let i = 0; i < set.length; i++) JSON.stringify(set[i]);
        }
        const elapsed = performance.now() - start;
        if (round >= COLD_WARMUP_ROUNDS) (order === 'binary' ? binaryTimes : jsonTimes).push(elapsed);
      }
    }
    const binaryOps = COLD_LAYOUTS * 1000 / median(binaryTimes);
    const jsonOps = COLD_LAYOUTS * 1000 / median(jsonTimes);
    results.push({
      category: 'cold encode',
      workload: '6 mixed fields, fresh layout each op',
      items: 1,
      'bin batch/s': Math.round(binaryOps),
      'JSON batch/s': Math.round(jsonOps),
      'bin obj/s': Math.round(binaryOps),
      'JSON obj/s': Math.round(jsonOps),
      speedup: speedupText(binaryOps, jsonOps),
      'bin B/obj': '-',
      'JSON B/obj': '-',
    });
  }

  assert.notStrictEqual(sink, undefined);
  console.log('Jargon vs JSON benchmark (warmed up)');
  console.log(`Node ${process.version} | ${process.platform} ${process.arch} | median of ${ROUNDS} alternating rounds | ${WARMUP_MS} ms warmup per pair`);
  console.log('Throughput is batches/sec and objects/sec; bytes are UTF-8 payload per object.');
  console.table(results);
}

// ---------------------------------------------------------------------------
// Adversarial cold-layout benchmark + zero-field amplification probe
// ---------------------------------------------------------------------------

function runColdBenchmark(label) {
  const results = { label, warm: {}, churnEncode: {}, churnDecodeFIFO: {}, churnDecodeReuse: {}, zeroField: {}, compileCost: {} };

  // ---- warm baseline: fixed 6-field shape ----
  const warmRows = Array.from({ length: 1000 }, (_, i) => ({ a: i, b: 'u' + i, c: i % 2 === 0, d: i + 0.5, e: i * 3, f: 'v' + i }));
  const warmFrame = encodeFastMany(warmRows);
  const N = 400;
  let t0 = performance.now();
  for (let i = 0; i < N; i++) decodeFastMany(warmFrame);
  results.warm.decodeManyOpsPerSec = Math.round(N * 1000 / (performance.now() - t0));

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
  for (let i = 0; i < N; i++) encodeFast(churnObjs[i % 2048]);
  results.churnEncode.opsPerSec = Math.round(N * 1000 / (performance.now() - t0));

  // ---- cold churn decode: pure churn (working set >> cache, LRU == FIFO) ----
  const churnFrames = churnObjs.map((o) => encodeFast(o).slice());
  t0 = performance.now();
  for (let i = 0; i < N; i++) decodeFast(churnFrames[i % 2048]);
  results.churnDecodeFIFO.opsPerSec = Math.round(N * 1000 / (performance.now() - t0));

  // ---- reuse pattern: 320 shapes, 2 consecutive uses each (locality; LRU keeps hot 256) ----
  const reuseObjs = [];
  for (let i = 0; i < 320; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[(i * 11 + j * 733) % NAME_POOL]] = j;
    reuseObjs.push(o);
  }
  const reuseFrames = reuseObjs.map((o) => encodeFast(o).slice());
  const seq = [];
  for (let i = 0; i < 320; i++) { seq.push(i, i); } // each shape twice per pass
  t0 = performance.now();
  for (let i = 0; i < N; i++) decodeFast(reuseFrames[seq[i % seq.length]]);
  results.churnDecodeReuse.opsPerSec = Math.round(N * 1000 / (performance.now() - t0));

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
  const hotFrames = hotObjs.map((o) => encodeFast(o).slice());
  const coldRot = churnFrames.slice(0, 300);
  const SKEW_OPS = 6000;
  t0 = performance.now();
  let hotAccesses = 0;
  for (let i = 0; i < SKEW_OPS; i++) {
    if (i % 200 === 0 && i > 0) {
      decodeFast(hotFrames[(i / 200) % HOT]);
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

  // ---- single cold decode cost (compilation included) ----
  const single = [];
  for (let i = 0; i < 40; i++) {
    const o = {};
    for (let j = 0; j < 6; j++) o[names[NAME_POOL - 1 - (i * 13 + j * 97) % NAME_POOL]] = j;
    single.push(encodeFast(o).slice());
  }
  // warm up JIT with one decode each first, then time fresh decodes of unseen frames
  for (const frame of single.slice(0, 20)) decodeFast(frame);
  t0 = performance.now();
  for (let i = 20; i < 40; i++) decodeFast(single[i]);
  results.compileCost.usPerColdDecode = Math.round((performance.now() - t0) * 1000 / 20 * 1000) / 1000;

  // ---- zero-field collection amplification ----
  const EMPTY = 1_000_000;
  const empties = new Array(EMPTY).fill(0).map(() => ({}));
  t0 = performance.now();
  const ef = encodeFastMany(empties).slice();
  const encMs = performance.now() - t0;
  const heapBefore = process.memoryUsage().heapUsed;
  t0 = performance.now();
  const back = decodeFastMany(ef);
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
}

if (MODE === 'cold') {
  const coldIndex = args.indexOf('--cold');
  const candidate = args[coldIndex + 1];
  const label = candidate && !candidate.startsWith('--') ? candidate : 'build';
  runColdBenchmark(label);
} else {
  runCodecBenchmark();
}
