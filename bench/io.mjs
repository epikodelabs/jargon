import { performance } from 'node:perf_hooks';
import { Writer, Reader } from '../dist/jargon/index.js';

const ITEMS = Number(process.env.IO_ITEMS ?? 256);
const TARGET_MS = Number(process.env.IO_BENCH_MS ?? 200);
const ROUNDS = Number(process.env.IO_BENCH_ROUNDS ?? 7);
const encoder = new TextEncoder();
const payload = encoder.encode('streamix-worker-binary-protocol/'.repeat(32));
const numbers = Uint32Array.from({ length: ITEMS }, (_, i) => (i * 2654435761) >>> 0);
const doubles = Float64Array.from({ length: ITEMS }, (_, i) => i * Math.PI - 0.25);

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}

function measure(name, fn, { bytesPerOp = 0, unitsPerOp = 1 } = {}) {
  for (let i = 0; i < 2_000; i++) fn();
  const samples = [];
  let totalOps = 0;
  for (let r = 0; r < ROUNDS; r++) {
    let ops = 0;
    const start = performance.now();
    let elapsed = 0;
    do {
      fn();
      ops++;
      elapsed = performance.now() - start;
    } while (elapsed < TARGET_MS);
    samples.push(ops / (elapsed / 1000));
    totalOps += ops;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const medianOpsPerSec = percentile(sorted, 0.5);
  return {
    benchmark: name,
    medianOpsPerSec,
    medianUnitsPerSec: medianOpsPerSec * unitsPerOp,
    p10OpsPerSec: percentile(sorted, 0.1),
    p90OpsPerSec: percentile(sorted, 0.9),
    bytesPerSec: bytesPerOp ? medianOpsPerSec * bytesPerOp : undefined,
    totalOps,
    samplesPerSec: samples,
  };
}

function makeWriter({ finish = false } = {}) {
  const writer = new Writer({ initialCapacity: ITEMS * 4 });
  return () => {
    writer.reset();
    for (let i = 0; i < ITEMS; i++) writer.u32(numbers[i]);
    return finish ? writer.finish() : writer.writtenBytes();
  };
}

const encoded = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 4 });
  for (const n of numbers) writer.u32(n);
  return new Uint8Array(writer.finish());
})();
const bulkEncoded = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 4 });
  writer.u32Array(numbers);
  return new Uint8Array(writer.finish());
})();
const doublesEncoded = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 8 });
  writer.f64Array(doubles);
  return new Uint8Array(writer.finish());
})();
const varints = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 2 });
  for (const n of numbers) writer.varuint(n);
  return new Uint8Array(writer.finish());
})();
const varintValues = Array.from(numbers, n => n % 16_384);
const smallVarints = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 2 });
  for (const n of varintValues) writer.varuint(n);
  return new Uint8Array(writer.finish());
})();
const bigintValues = Array.from({ length: ITEMS }, (_, i) => BigInt(i) * 0x123456789n);
const bigintBytes = (() => {
  const writer = new Writer({ initialCapacity: ITEMS * 10 });
  for (const n of bigintValues) writer.varuintBigInt(n);
  return new Uint8Array(writer.finish());
})();

function readU32() {
  const reader = new Reader(encoded);
  let sum = 0;
  for (let i = 0; i < ITEMS; i++) sum += reader.u32();
  reader.assertFinished();
  return sum;
}
function readBulkU32() {
  const reader = new Reader(bulkEncoded);
  const values = reader.u32Array(ITEMS);
  reader.assertFinished();
  return values[values.length - 1];
}
function readBulkF64() {
  const reader = new Reader(doublesEncoded);
  const values = reader.f64Array(ITEMS);
  reader.assertFinished();
  return values[values.length - 1];
}
function readVarints() {
  const reader = new Reader(varints);
  let sum = 0;
  for (let i = 0; i < ITEMS; i++) sum += reader.varuint();
  reader.assertFinished();
  return sum;
}
function readSmallVarints() {
  const reader = new Reader(smallVarints);
  let sum = 0;
  for (let i = 0; i < ITEMS; i++) sum += reader.varuint();
  reader.assertFinished();
  return sum;
}
function readBigints() {
  const reader = new Reader(bigintBytes);
  let sum = 0n;
  for (let i = 0; i < ITEMS; i++) sum ^= reader.varuintBigInt();
  reader.assertFinished();
  return sum;
}

// Correctness checks are outside the timed region.
if (readU32() !== numbers.reduce((a, b) => a + b, 0)) throw new Error('u32 reader check failed');
if (readBulkU32() !== numbers[numbers.length - 1]) throw new Error('bulk u32 reader check failed');
if (readBulkF64() !== doubles[doubles.length - 1]) throw new Error('bulk f64 reader check failed');
if (readVarints() !== numbers.reduce((a, b) => a + b, 0)) throw new Error('varuint reader check failed');
if (readSmallVarints() !== varintValues.reduce((a, b) => a + b, 0)) throw new Error('small varuint reader check failed');

const reusedWriter = makeWriter();
const bulkWriter = new Writer({ initialCapacity: ITEMS * 4 });
const freshWriter = () => {
  const writer = new Writer({ initialCapacity: ITEMS * 4 });
  for (let i = 0; i < ITEMS; i++) writer.u32(numbers[i]);
  return writer.writtenBytes();
};
const finishWriter = makeWriter({ finish: true });
const growingWriter = () => {
  const writer = new Writer({ initialCapacity: 8, maxBytes: ITEMS * 4 });
  for (let i = 0; i < ITEMS; i++) writer.u32(numbers[i]);
  return writer.writtenBytes();
};
const viewReader = () => {
  const reader = new Reader(encoded);
  const view = reader.bytes(encoded.byteLength);
  reader.assertFinished();
  return view[view.length - 1];
};
const copyReader = () => {
  const reader = new Reader(encoded);
  const copy = reader.copyBytes(encoded.byteLength);
  reader.assertFinished();
  return copy[copy.length - 1];
};
const textBytes = payload.byteLength;

const results = [
  measure('Writer: u32 batch, reused + reset + writtenBytes', reusedWriter, { unitsPerOp: ITEMS, bytesPerOp: ITEMS * 4 }),
  measure('Writer: u32 batch, fresh instance + writtenBytes', freshWriter, { unitsPerOp: ITEMS, bytesPerOp: ITEMS * 4 }),
  measure('Writer: u32 batch, reused + reset + finish(copy)', finishWriter, { unitsPerOp: ITEMS, bytesPerOp: ITEMS * 4 }),
  measure('Writer: u32 batch, repeated geometric growth', growingWriter, { unitsPerOp: ITEMS, bytesPerOp: ITEMS * 4 }),
  measure('Reader: u32 batch (scalar methods)', readU32, { unitsPerOp: ITEMS, bytesPerOp: encoded.byteLength }),
  measure('Writer: u32Array bulk copy', () => { const w = new Writer({ initialCapacity: ITEMS * 4 }); w.u32Array(numbers); return w.writtenBytes(); }, { unitsPerOp: ITEMS, bytesPerOp: bulkEncoded.byteLength }),
  measure('Writer: u32Array vs scalar loop (reused)', () => { const w = bulkWriter; w.reset(); w.u32Array(numbers); return w.writtenBytes(); }, { unitsPerOp: ITEMS, bytesPerOp: bulkEncoded.byteLength }),
  measure('Reader: u32Array bulk view', readBulkU32, { unitsPerOp: ITEMS, bytesPerOp: bulkEncoded.byteLength }),
  measure('Writer: f64Array bulk copy', () => { const w = new Writer({ initialCapacity: ITEMS * 8 }); w.f64Array(doubles); return w.writtenBytes(); }, { unitsPerOp: ITEMS, bytesPerOp: doublesEncoded.byteLength }),
  measure('Reader: f64Array bulk view', readBulkF64, { unitsPerOp: ITEMS, bytesPerOp: doublesEncoded.byteLength }),
  measure('Writer: varuint batch (mixed widths)', () => {
    const w = new Writer({ initialCapacity: ITEMS * 5 });
    for (const n of numbers) w.varuint(n);
    return w.writtenBytes();
  }, { unitsPerOp: ITEMS, bytesPerOp: varints.byteLength }),
  measure('Reader: varuint batch (mixed widths)', readVarints, { unitsPerOp: ITEMS, bytesPerOp: varints.byteLength }),
  measure('Writer: varuint batch (mostly 1-2 bytes)', () => {
    const w = new Writer({ initialCapacity: ITEMS * 2 });
    for (const n of varintValues) w.varuint(n);
    return w.writtenBytes();
  }, { unitsPerOp: ITEMS, bytesPerOp: smallVarints.byteLength }),
  measure('Reader: varuint batch (mostly 1-2 bytes)', readSmallVarints, { unitsPerOp: ITEMS, bytesPerOp: smallVarints.byteLength }),
  measure('Writer: uint64 BigInt varuint batch', () => {
    const w = new Writer({ initialCapacity: ITEMS * 10 });
    for (const n of bigintValues) w.varuintBigInt(n);
    return w.writtenBytes();
  }, { unitsPerOp: ITEMS, bytesPerOp: bigintBytes.byteLength }),
  measure('Reader: uint64 BigInt varuint batch', readBigints, { unitsPerOp: ITEMS, bytesPerOp: bigintBytes.byteLength }),
  measure('Reader: bytes() zero-copy view', viewReader, { bytesPerOp: encoded.byteLength }),
  measure('Reader: copyBytes() owned copy', copyReader, { bytesPerOp: encoded.byteLength }),
  measure('Writer: bytes() payload copy', () => {
    const w = new Writer({ initialCapacity: payload.byteLength });
    w.bytes(payload);
    return w.writtenBytes();
  }, { bytesPerOp: textBytes }),
  measure('Baseline: DataView u32 read loop', () => {
    const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
    let sum = 0;
    for (let i = 0, offset = 0; i < ITEMS; i++, offset += 4) sum += view.getUint32(offset, true);
    return sum;
  }, { unitsPerOp: ITEMS, bytesPerOp: encoded.byteLength }),
  measure('Baseline: Uint32Array read loop', () => {
    let sum = 0;
    for (let i = 0; i < ITEMS; i++) sum += numbers[i];
    return sum;
  }, { unitsPerOp: ITEMS, bytesPerOp: encoded.byteLength }),
];

const output = {
  environment: { node: process.version, platform: process.platform, arch: process.arch },
  config: { items: ITEMS, rounds: ROUNDS, targetMsPerRound: TARGET_MS, payloadBytes: payload.byteLength },
  data: { u32Bytes: encoded.byteLength, bulkU32Bytes: bulkEncoded.byteLength, f64Bytes: doublesEncoded.byteLength, varuintBytes: varints.byteLength, smallVaruintBytes: smallVarints.byteLength, bigintVaruintBytes: bigintBytes.byteLength },
  results,
};

console.log(`\nWriter / Reader microbenchmarks — Node ${process.version} (${process.platform}/${process.arch})`);
console.log(`Items/op: ${ITEMS} | ${ROUNDS} rounds | ${TARGET_MS}ms target/round`);
console.log(`Encoded sizes: u32=${encoded.byteLength} B, varuint=${varints.byteLength} B, small-varuint=${smallVarints.byteLength} B, bigint=${bigintBytes.byteLength} B`);
console.table(results.map(({ benchmark, medianPerSec, bytesPerSec }) => ({
  benchmark,
  'ops/sec': Math.round(results.find(x => x.benchmark === benchmark).medianOpsPerSec).toLocaleString('en-US'),
  'units/sec': Math.round(results.find(x => x.benchmark === benchmark).medianUnitsPerSec).toLocaleString('en-US'),
  'MiB/sec': bytesPerSec ? (bytesPerSec / 1024 / 1024).toFixed(1) : '—',
  'p10 ops/sec': Math.round(results.find(x => x.benchmark === benchmark).p10OpsPerSec).toLocaleString('en-US'),
  'p90 ops/sec': Math.round(results.find(x => x.benchmark === benchmark).p90OpsPerSec).toLocaleString('en-US'),
})));

const outputPath = process.env.IO_BENCH_OUT;
if (outputPath) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(outputPath, JSON.stringify(output, null, 2));
  console.log(`\nSaved raw results to ${outputPath}`);
}
