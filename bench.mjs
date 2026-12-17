import { performance } from 'node:perf_hooks';
import { encode, decode, encodeMany, decodeMany } from './dist/index.js';

const encoder = new TextEncoder();

const small = {
  id: 123456,
  name: 'Ada Lovelace',
  active: true,
  score: 98.75,
  tags: ['typescript', 'worker', 'binary'],
  meta: { region: 'eu-west', retries: 3, verified: false },
};

const makeUsers = (count) => Array.from({ length: count }, (_, i) => ({
  id: i + 1,
  name: `User ${i + 1}`,
  active: i % 3 !== 0,
  score: (i * 17.25) % 100,
  tags: i % 2 ? ['typescript', 'worker'] : ['javascript', 'protocol'],
  meta: { region: i % 2 ? 'eu-west' : 'us-east', retries: i % 5, verified: i % 3 === 0 },
}));

const users = makeUsers(Number(process.env.BENCH_ROWS ?? 1000));
const jsonSmall = JSON.stringify(small);
const jsonUsers = JSON.stringify(users);
const jsonSmallBytes = encoder.encode(jsonSmall).byteLength;
const jsonUsersBytes = encoder.encode(jsonUsers).byteLength;
const binarySmall = encode(small);
const binaryTuples = encodeMany(users, { mode: 'tuples' });
const binaryColumns = encodeMany(users, { mode: 'columns' });

// Warm up the JIT and verify semantic round trips before timing.
for (let i = 0; i < 2_000; i++) {
  decode(encode(small));
}
if (JSON.stringify(decode(binarySmall)) !== jsonSmall) throw new Error('Single-object round trip mismatch');
for (const { label, bytes } of [{ label: 'tuples', bytes: binaryTuples }, { label: 'columns', bytes: binaryColumns }]) {
  if (JSON.stringify(decodeMany(bytes)) !== jsonUsers) throw new Error(`${label} round trip mismatch`);
}

const ITERATIONS = Math.max(1, Number(process.env.BENCH_ITERATIONS ?? 1000));
const ROUNDS = Math.max(1, Number(process.env.BENCH_ROUNDS ?? 5));
const ITERATIONS_PER_ROUND = Math.max(1, Math.floor(ITERATIONS / ROUNDS));

let benchmarkSink;
function measure(name, fn, unitsPerOp = 1) {
  // Time-based warmup so generated encoders/decoders reach optimized V8 tiers
  // before timing (a fixed 200 calls severely under-measures single-frame paths).
  const warmStart = performance.now();
  do {
    benchmarkSink = fn();
  } while (performance.now() - warmStart < 100);
  const samples = [];
  let operations = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now();
    let result;
    for (let i = 0; i < ITERATIONS_PER_ROUND; i++) result = fn();
    benchmarkSink = result;
    const elapsed = performance.now() - start;
    samples.push((ITERATIONS_PER_ROUND * unitsPerOp) / (elapsed / 1000));
    operations += ITERATIONS_PER_ROUND;
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  return { name, medianPerSec: median, samplesPerSec: samples, totalOps: operations };
}

const tests = [
  measure('single / JSON.stringify', () => JSON.stringify(small)),
  measure('single / JSON.parse', () => JSON.parse(jsonSmall)),
  measure('single / JSON stringify + parse', () => JSON.parse(JSON.stringify(small))), // NOSONAR benchmarked operation
  measure('single / binary encode', () => encode(small)),
  measure('single / binary decode', () => decode(binarySmall)),
  measure('single / binary encode + decode', () => decode(encode(small))),
  measure('collection / JSON.stringify', () => JSON.stringify(users), users.length),
  measure('collection / JSON.parse', () => JSON.parse(jsonUsers), users.length),
  measure('collection / JSON stringify + parse', () => JSON.parse(JSON.stringify(users)), users.length), // NOSONAR benchmarked operation
  measure('collection / binary tuples encode', () => encodeMany(users, { mode: 'tuples' }), users.length),
  measure('collection / binary tuples decode', () => decodeMany(binaryTuples), users.length),
  measure('collection / binary tuples round trip', () => decodeMany(encodeMany(users, { mode: 'tuples' })), users.length),
  measure('collection / binary columns encode', () => encodeMany(users, { mode: 'columns' }), users.length),
  measure('collection / binary columns decode', () => decodeMany(binaryColumns), users.length),
  measure('collection / binary columns round trip', () => decodeMany(encodeMany(users, { mode: 'columns' })), users.length),
];

const fmt = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const ratio = (a, b) => `${(a / b).toFixed(2)}x`;

console.log('\nBinary Object Codec vs JSON');
console.log(`Node ${process.version} | ${process.platform} ${process.arch}`);
console.log(`Rows: ${users.length} | ${ROUNDS} rounds | ${ITERATIONS_PER_ROUND * ROUNDS} measured iterations per benchmark (${ITERATIONS_PER_ROUND} per round)`);
console.log('\nEncoded size');
console.table([
  { workload: 'single object', JSON: jsonSmallBytes, 'binary object': binarySmall.byteLength, 'binary / JSON': `${(binarySmall.byteLength / jsonSmallBytes * 100).toFixed(1)}%` },
  { workload: `${users.length} objects`, JSON: jsonUsersBytes, 'binary tuples': binaryTuples.byteLength, 'tuples / JSON': `${(binaryTuples.byteLength / jsonUsersBytes * 100).toFixed(1)}%` },
  { workload: `${users.length} objects`, JSON: jsonUsersBytes, 'binary columns': binaryColumns.byteLength, 'columns / JSON': `${(binaryColumns.byteLength / jsonUsersBytes * 100).toFixed(1)}%` },
]);

console.log('\nThroughput (median across rounds)');
console.table(tests.map(({ name, medianPerSec }) => ({
  benchmark: name,
  'units/sec': fmt(medianPerSec),
  'ops/sec': fmt(medianPerSec / (name.startsWith('collection') ? users.length : 1)),
})));

const byName = Object.fromEntries(tests.map(x => [x.name, x.medianPerSec]));
console.log('\nRelative throughput (binary / corresponding JSON operation)');
console.log(`single encode vs stringify: ${ratio(byName['single / binary encode'], byName['single / JSON.stringify'])}`);
console.log(`single decode vs parse:     ${ratio(byName['single / binary decode'], byName['single / JSON.parse'])}`);
console.log(`single round trip vs JSON:  ${ratio(byName['single / binary encode + decode'], byName['single / JSON stringify + parse'])}`);
for (const mode of ['tuples', 'columns']) {
  const encodeOps = byName[`collection / binary ${mode} encode`];
  const decodeOps = byName[`collection / binary ${mode} decode`];
  const roundTripOps = byName[`collection / binary ${mode} round trip`];
  console.log(`${mode} encode vs stringify: ${ratio(encodeOps, byName['collection / JSON.stringify'])}`);
  console.log(`${mode} decode vs parse:       ${ratio(decodeOps, byName['collection / JSON.parse'])}`);
  console.log(`${mode} round trip vs JSON:    ${ratio(roundTripOps, byName['collection / JSON stringify + parse'])}`);
}
console.log('\nNotes:');
console.log('- Encode/decode timings are separate; round-trip timings include both operations.');
console.log('- Collection throughput is reported in objects/sec; each operation processes the full collection.');
console.log('- JSON byte sizes use UTF-8; binary sizes include this codec\'s complete frame header and field table.');
console.log('- This is a local microbenchmark, not a cross-machine performance claim. Run on an otherwise idle machine.');
