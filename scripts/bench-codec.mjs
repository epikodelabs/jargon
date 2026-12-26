import { decodeFast, encodeFast } from '../dist/jargon/index.js';

const utf8Encoder = new TextEncoder();
const FIELD_COUNTS = [3, 6, 12, 30];
const COLD_LAYOUTS = 100;
const COLD_WARMUP_ROUNDS = 5;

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

function assertRoundTrip(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('Benchmark sample failed round-trip verification');
  }
}

function getRuntimeInfo() {
  if (typeof process !== 'undefined') {
    return {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      environment: `Node ${process.version} | ${process.platform} ${process.arch}`,
    };
  }
  const userAgent = globalThis.navigator?.userAgent ?? 'unknown';
  return {
    nodeVersion: 'browser',
    platform: 'browser',
    arch: 'js',
    environment: `Browser | ${userAgent}`,
  };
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
    assertRoundTrip(decodeFast(encoded), sample);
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
    assertRoundTrip(decodeFast(frame), rows);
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
  const env = options.env ?? (typeof process !== 'undefined' ? process.env : {});
  const rounds = Number(options.rounds ?? env.BENCH_ROUNDS ?? (quick ? 3 : 5));
  const warmupMs = Number(options.warmupMs ?? env.BENCH_WARMUP_MS ?? 30);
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
  if (bench.getSink() === undefined) {
    throw new Error('Benchmark produced no result');
  }
  const elapsedMs = Math.round(performance.now() - suiteStart);
  return {
    mode: 'codec',
    quick,
    ...getRuntimeInfo(),
    rounds,
    warmupMs,
    elapsedMs,
    results: bench.results,
  };
}
