// Jargon benchmarks.
// Usage: npm run bench            (builds dist/jargon, then runs this script)
//        node bench.mjs --quick   (fewer timing rounds)
//        node bench.mjs --cold    (adversarial cold-layout/cache-churn probe)

import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeFast,
  encodeFast,
} from './dist/jargon/index.js';

// ---------------------------------------------------------------------------
// Codec vs JSON (40 warmed-up workloads)
// ---------------------------------------------------------------------------

const utf8Encoder = new TextEncoder();
const FIELD_COUNTS = [3, 6, 12, 30];
const COLD_LAYOUTS = 100;
const COLD_WARMUP_ROUNDS = 5;

const COLD_N = 400;
const NAME_POOL = 3200;
const CHURN_COUNT = 2048;
const HOT_SHAPES = 12;
const SKEW_OPS = 6000;

function makeObject(kind, fieldCount, index) {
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
}

function makeRows(kind, fieldCount, rowCount) {
  return Array.from({ length: rowCount }, (_, i) => makeObject(kind, fieldCount, i));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

function utf8Bytes(text) {
  return utf8Encoder.encode(text).byteLength;
}

function speedupText(binaryOps, jsonOps) {
  const ratio = binaryOps / jsonOps;
  return ratio >= 1 ? `${ratio.toFixed(2)}x faster` : `${(1 / ratio).toFixed(2)}x slower`;
}

function jsonRoundTrip(value) {
  // The benchmark compares Jargon against JSON.parse(JSON.stringify(...)) as the baseline.
  return JSON.parse(JSON.stringify(value)); // NOSONAR: intentional JSON round-trip baseline
}

function createCodecBench(rounds, warmupMs) {
  const results = [];
  let sink;

  const time = (fn, iterations) => {
    const start = performance.now();
    let result;
    for (let i = 0; i < iterations; i++) result = fn();
    sink = result;
    return performance.now() - start;
  };

  const measurePair = (binary, json, iterations) => {
    // Time-based warmup gives generated encoders/decoders enough calls to tier up
    // on fast and slow machines alike (a fixed small call count skews single-object rows).
    const warmStart = performance.now();
    do {
      sink = binary();
      sink = json();
    } while (performance.now() - warmStart < warmupMs);
    const binaryTimes = [];
    const jsonTimes = [];
    for (let round = 0; round < rounds; round++) {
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

  const report = ({
    category, workload, items, iterations,
    binary, json, binaryBytes, jsonBytes,
  }) => {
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

  return { results, report, getSink: () => sink };
}

function runSingleObjectCases(bench) {
  const singleCases = [
    ...FIELD_COUNTS.map((fields) => ({ label: `${fields} mixed fields`, kind: 'mixed', fields })),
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
    bench.report({
      category: 'single object',
      workload: `${label} encode`,
      items: 1,
      iterations: 2000,
      binary: () => encodeFast(sample),
      json: () => JSON.stringify(sample),
      binaryBytes,
      jsonBytes,
    });
    bench.report({
      category: 'single object',
      workload: `${label} decode`,
      items: 1,
      iterations: 2000,
      binary: () => decodeFast(encoded),
      json: () => JSON.parse(json),
      binaryBytes,
      jsonBytes,
    });
    bench.report({
      category: 'single object',
      workload: `${label} round trip`,
      items: 1,
      iterations: 2000,
      binary: () => decodeFast(encodeFast(sample)),
      json: () => jsonRoundTrip(sample),
      binaryBytes,
      jsonBytes,
    });
  }
}

function runRepeatedRowCases(bench) {
  const repeatedRows = makeRows('mixed', 6, 1000);
  const repeatedEncoded = repeatedRows.map((row) => encodeFast(row).slice());
  const repeatedJsonStrings = repeatedRows.map((row) => JSON.stringify(row));
  const repeatedBinaryBytes = repeatedEncoded.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const repeatedJsonBytes = repeatedJsonStrings.reduce((sum, text) => sum + utf8Bytes(text), 0);
  bench.report({
    category: 'repeated objects',
    workload: '1000 rows encode (per-row frames)',
    items: 1000,
    iterations: 10,
    binary: () => { for (const row of repeatedRows) encodeFast(row); },
    json: () => { for (const row of repeatedRows) JSON.stringify(row); },
    binaryBytes: repeatedBinaryBytes,
    jsonBytes: repeatedJsonBytes,
  });
  bench.report({
    category: 'repeated objects',
    workload: '1000 rows decode (per-row frames)',
    items: 1000,
    iterations: 10,
    binary: () => repeatedEncoded.map((bytes) => decodeFast(bytes)),
    json: () => repeatedJsonStrings.map((text) => JSON.parse(text)),
    binaryBytes: repeatedBinaryBytes,
    jsonBytes: repeatedJsonBytes,
  });
  bench.report({
    category: 'repeated objects',
    workload: '1000 rows round trip (per-row)',
    items: 1000,
    iterations: 10,
    binary: () => { for (const row of repeatedRows) decodeFast(encodeFast(row)); },
    json: () => { for (const row of repeatedRows) jsonRoundTrip(row); },
    binaryBytes: repeatedBinaryBytes,
    jsonBytes: repeatedJsonBytes,
  });
}

function runArrayFrameCases(bench) {
  for (const fields of FIELD_COUNTS) {
    const rows = makeRows('mixed', fields, 1000);
    const frame = encodeFast(rows).slice();
    const json = JSON.stringify(rows);
    const binaryBytes = frame.byteLength;
    const jsonBytes = utf8Bytes(json);
    assert.deepStrictEqual(decodeFast(frame), rows);
    bench.report({
      category: 'array frame',
      workload: `${fields} fields encode`,
      items: 1000,
      iterations: 10,
      binary: () => encodeFast(rows),
      json: () => JSON.stringify(rows),
      binaryBytes,
      jsonBytes,
    });
    bench.report({
      category: 'array frame',
      workload: `${fields} fields decode`,
      items: 1000,
      iterations: 10,
      binary: () => decodeFast(frame),
      json: () => JSON.parse(json),
      binaryBytes,
      jsonBytes,
    });
    bench.report({
      category: 'array frame',
      workload: `${fields} fields round trip`,
      items: 1000,
      iterations: 10,
      binary: () => decodeFast(encodeFast(rows)),
      json: () => jsonRoundTrip(rows),
      binaryBytes,
      jsonBytes,
    });
  }
}

function runRetainedOutputCases(bench) {
  const sample = makeObject('mixed', 6, 1);
  const retained = encodeFast(sample).slice();
  const json = JSON.stringify(sample);
  bench.report({
    category: 'retained output',
    workload: 'single object encode + copy',
    items: 1,
    iterations: 2000,
    binary: () => encodeFast(sample).slice(),
    json: () => JSON.stringify(sample),
    binaryBytes: retained.byteLength,
    jsonBytes: utf8Bytes(json),
  });
  bench.report({
    category: 'retained output',
    workload: 'single object retained round trip',
    items: 1,
    iterations: 2000,
    binary: () => decodeFast(encodeFast(sample).slice()),
    json: () => jsonRoundTrip(sample),
    binaryBytes: retained.byteLength,
    jsonBytes: utf8Bytes(json),
  });

  const rows = makeRows('mixed', 6, 1000);
  const frame = encodeFast(rows).slice();
  const jsonRows = JSON.stringify(rows);
  bench.report({
    category: 'retained output',
    workload: 'array encode + copy',
    items: 1000,
    iterations: 10,
    binary: () => encodeFast(rows).slice(),
    json: () => JSON.stringify(rows),
    binaryBytes: frame.byteLength,
    jsonBytes: utf8Bytes(jsonRows),
  });
}

function makeColdLayout(round, index) {
  const value = {};
  const seed = round * COLD_LAYOUTS + index;
  for (let f = 0; f < 6; f++) {
    const key = `c${seed}_f${f}`;
    if (f % 4 === 0) value[key] = seed % 2 === 0;
    else if (f % 4 === 1) value[key] = seed * 13 + f;
    else if (f % 4 === 2) value[key] = (seed + f) * 0.5;
    else value[key] = `row-${seed}-${f}`;
  }
  return value;
}

function makeColdSets(rounds) {
  return Array.from({ length: COLD_WARMUP_ROUNDS + rounds }, (_, round) =>
    Array.from({ length: COLD_LAYOUTS }, (_, i) => makeColdLayout(round, i)));
}

function timeColdLayoutSet(set, order) {
  const start = performance.now();
  if (order === 'binary') {
    for (const value of set) encodeFast(value);
  } else {
    for (const value of set) JSON.stringify(value);
  }
  return performance.now() - start;
}

function timeColdRound(set, round, records) {
  const orders = round % 2 === 0 ? ['binary', 'json'] : ['json', 'binary'];
  for (const order of orders) {
    const elapsed = timeColdLayoutSet(set, order);
    if (round >= COLD_WARMUP_ROUNDS) records[order].push(elapsed);
  }
}

function measureColdRounds(coldSets, rounds) {
  const records = { binary: [], json: [] };
  for (let round = 0; round < COLD_WARMUP_ROUNDS + rounds; round++) {
    timeColdRound(coldSets[round], round, records);
  }
  return records;
}

function runColdEncodeCase(bench, rounds) {
  const coldSets = makeColdSets(rounds);
  const { binary: binaryTimes, json: jsonTimes } = measureColdRounds(coldSets, rounds);
  const binaryOps = COLD_LAYOUTS * 1000 / median(binaryTimes);
  const jsonOps = COLD_LAYOUTS * 1000 / median(jsonTimes);
  bench.results.push({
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

export function runCodecBenchmark(options = {}) {
  const quick = Boolean(options.quick);
  const rounds = Number(options.rounds ?? process.env.BENCH_ROUNDS ?? (quick ? 3 : 5));
  const warmupMs = Number(options.warmupMs ?? process.env.BENCH_WARMUP_MS ?? 30);
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    throw new Error('BENCH_ROUNDS must be a positive integer');
  }
  if (!Number.isFinite(warmupMs) || warmupMs < 0) {
    throw new Error('BENCH_WARMUP_MS must be a non-negative number');
  }
  const suiteStart = performance.now();
  const bench = createCodecBench(rounds, warmupMs);
  runSingleObjectCases(bench);
  runRepeatedRowCases(bench);
  runArrayFrameCases(bench);
  runRetainedOutputCases(bench);
  runColdEncodeCase(bench, rounds);
  assert.notStrictEqual(bench.getSink(), undefined);
  const elapsedMs = Math.round(performance.now() - suiteStart);
  return {
    mode: 'codec',
    quick,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    rounds,
    warmupMs,
    elapsedMs,
    results: bench.results,
  };
}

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
