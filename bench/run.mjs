import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { encode, decode, encodeMany, decodeMany, defineSchema } from '../dist/index.js';

const QUICK = process.argv.includes('--quick');
const SAMPLE_MS = Number(process.env.BENCH_SAMPLE_MS ?? (QUICK ? 40 : 100));
const SAMPLES = Number(process.env.BENCH_SAMPLES ?? (QUICK ? 3 : 7));
const WARMUPS = Number(process.env.BENCH_WARMUPS ?? (QUICK ? 1 : 2));
const SIZES = (process.env.BENCH_SIZES ?? (QUICK ? '1,100' : '1,100,1000,10000')).split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);

const schema = defineSchema([
  'id', 'name', 'email', 'active', 'score', 'createdAt', 'tags', 'profile',
], 1);

function makeUsers(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    name: `User ${i + 1}`,
    email: `user${i + 1}@example.test`,
    active: i % 3 !== 0,
    score: (i * 17.25) % 1000,
    createdAt: '2026-01-15T12:30:00.000Z',
    tags: ['typescript', 'worker', `group-${i % 8}`],
    profile: { country: 'UA', level: i % 10, verified: i % 2 === 0 },
  }));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(name, fn, operationsPerCall, bytesPerCall) {
  // Warm up JIT and caches.
  for (let i = 0; i < WARMUPS; i++) fn();

  const rates = [];
  const times = [];
  for (let sample = 0; sample < SAMPLES; sample++) {
    let calls = 0;
    const start = performance.now();
    let elapsed = 0;
    do {
      fn();
      calls++;
      elapsed = performance.now() - start;
    } while (elapsed < SAMPLE_MS && calls < 1000);
    const seconds = elapsed / 1000;
    times.push(elapsed / calls);
    rates.push((calls * operationsPerCall) / seconds);
  }
  const opsPerSecond = median(rates);
  return {
    name,
    msPerCall: median(times),
    opsPerSecond,
    mibPerSecond: (opsPerSecond * bytesPerCall) / (1024 * 1024),
  };
}

function format(value) {
  if (value >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

const results = [];
console.log(`Binary Object Codec vs JSON.stringify/JSON.parse`);
console.log(`Node ${process.version}; samples=${SAMPLES}; sample=${SAMPLE_MS}ms; warmups=${WARMUPS}`);
console.log('Throughput is measured in objects/second. Size is encoded bytes for the complete payload.');

for (const count of SIZES) {
  const users = makeUsers(count);
  const jsonText = JSON.stringify(users);
  const jsonBytes = Buffer.byteLength(jsonText);
  const tupleBytes = encodeMany(users, { schema, mode: 'tuples' });
  const columnBytes = encodeMany(users, { schema, mode: 'columns' });

  // Verify semantic parity before timing. JSON drops no values in this fixture.
  const jsonRoundTrip = JSON.parse(jsonText);
  const tupleRoundTrip = decodeMany(tupleBytes);
  const columnRoundTrip = decodeMany(columnBytes);
  if (JSON.stringify(tupleRoundTrip) !== JSON.stringify(jsonRoundTrip)) throw new Error(`Tuple mismatch at count=${count}`);
  if (JSON.stringify(columnRoundTrip) !== JSON.stringify(jsonRoundTrip)) throw new Error(`Column mismatch at count=${count}`);

  const cases = [
    measure('JSON stringify', () => JSON.stringify(users), count, jsonBytes),
    measure('JSON parse', () => JSON.parse(jsonText), count, jsonBytes),
    measure('Binary tuples encode', () => encodeMany(users, { schema, mode: 'tuples' }), count, tupleBytes.byteLength),
    measure('Binary tuples decode', () => decodeMany(tupleBytes), count, tupleBytes.byteLength),
    measure('Binary columns encode', () => encodeMany(users, { schema, mode: 'columns' }), count, columnBytes.byteLength),
    measure('Binary columns decode', () => decodeMany(columnBytes), count, columnBytes.byteLength),
  ];

  const row = {
    objects: count,
    sizes: { json: jsonBytes, tuples: tupleBytes.byteLength, columns: columnBytes.byteLength },
    results: cases,
  };
  results.push(row);

  console.log(`\n${count.toLocaleString('en-US')} object${count === 1 ? '' : 's'} | bytes: JSON ${jsonBytes.toLocaleString()}, tuples ${tupleBytes.byteLength.toLocaleString()}, columns ${columnBytes.byteLength.toLocaleString()}`);
  console.log('Benchmark'.padEnd(24), 'ms/call'.padStart(12), 'objects/s'.padStart(16), 'MiB/s'.padStart(12));
  for (const result of cases) {
    console.log(result.name.padEnd(24), format(result.msPerCall).padStart(12), format(result.opsPerSecond).padStart(16), format(result.mibPerSecond).padStart(12));
  }
  console.log(`Size vs JSON: tuples ${((tupleBytes.byteLength / jsonBytes - 1) * 100).toFixed(1)}%, columns ${((columnBytes.byteLength / jsonBytes - 1) * 100).toFixed(1)}%`);
}

const report = {
  generatedAt: new Date().toISOString(),
  runtime: { node: process.version, platform: process.platform, arch: process.arch },
  config: { sampleMs: SAMPLE_MS, samples: SAMPLES, warmups: WARMUPS, sizes: SIZES },
  note: 'Microbenchmark; run on an otherwise idle machine. Compare encode with stringify and decode with parse. JSON and binary formats have different semantic coverage.',
  results,
};
writeFileSync('bench/results.json', JSON.stringify(report, null, 2));
console.log('\nWrote bench/results.json');
