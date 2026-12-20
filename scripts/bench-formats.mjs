import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { encode as jargonEncode, decode as jargonDecode } from '../dist/jargon/index.js';
import { encode as msgpackEncode, decode as msgpackDecode } from '@msgpack/msgpack';
import { encode as cborEncode, decode as cborDecode } from 'cbor-x';
import { serialize as bsonEncode, deserialize as bsonDecode } from 'bson';
import { encode as flexEncode, toObject as flexDecode } from 'flatbuffers/js/flexbuffers.js';
import * as ion from 'ion-js';

const quick = process.argv.includes('--quick');
const rounds = Number(process.env.BENCH_ROUNDS ?? (quick ? 3 : 7));
const warmupMs = Number(process.env.BENCH_WARMUP_MS ?? 40);
const encoder = new TextEncoder();
let sink;

function makeFixture(fields, index = 42) {
  const value = {};
  for (let i = 0; i < fields; i++) {
    if (i % 4 === 0) value[`f${i}`] = i % 2 === 0;
    else if (i % 4 === 1) value[`f${i}`] = index * 13 + i;
    else if (i % 4 === 2) value[`f${i}`] = (index + i) * 0.5;
    else value[`f${i}`] = `row-${index}-${i}`;
  }
  return value;
}

function ionWriteValue(writer, value, fieldName) {
  if (fieldName !== undefined) writer.writeFieldName(fieldName);
  if (value === null) return writer.writeNull(ion.IonTypes.NULL);
  if (typeof value === 'boolean') return writer.writeBoolean(value);
  if (typeof value === 'number') return Number.isInteger(value) ? writer.writeInt(value) : writer.writeFloat64(value);
  if (typeof value === 'string') return writer.writeString(value);
  if (Array.isArray(value)) {
    writer.stepIn(ion.IonTypes.LIST);
    for (const entry of value) ionWriteValue(writer, entry);
    return writer.stepOut();
  }
  writer.stepIn(ion.IonTypes.STRUCT);
  for (const [key, entry] of Object.entries(value)) ionWriteValue(writer, entry, key);
  writer.stepOut();
}
function ionEncode(value) {
  const writer = ion.makeBinaryWriter();
  ionWriteValue(writer, value);
  writer.close();
  return writer.getBytes();
}
function ionReadValue(reader, top = false) {
  if (!top && !reader.next()) return undefined;
  if (reader.isNull()) return null;
  const type = reader.type();
  if (type === ion.IonTypes.STRUCT) {
    const result = {};
    reader.stepIn();
    while (reader.next()) result[reader.fieldName()] = ionReadValue(reader, true);
    reader.stepOut();
    return result;
  }
  if (type === ion.IonTypes.LIST || type === ion.IonTypes.SEXP) {
    const result = [];
    reader.stepIn();
    while (reader.next()) result.push(ionReadValue(reader, true));
    reader.stepOut();
    return result;
  }
  if (type === ion.IonTypes.BOOL) return reader.booleanValue();
  if (type === ion.IonTypes.INT) return Number(reader.bigIntValue());
  if (type === ion.IonTypes.FLOAT) return reader.numberValue();
  if (type === ion.IonTypes.SYMBOL || type === ion.IonTypes.STRING) return reader.stringValue();
  return reader.value();
}
function ionDecode(bytes) {
  return ionReadValue(ion.makeReader(bytes));
}

const formats = [
  { name: 'Jargon', encode: jargonEncode, decode: jargonDecode },
  { name: 'MessagePack', encode: msgpackEncode, decode: msgpackDecode },
  { name: 'CBOR', encode: cborEncode, decode: cborDecode },
  { name: 'BSON', encode: bsonEncode, decode: bsonDecode },
  { name: 'FlexBuffers', encode: flexEncode, decode: (bytes) => flexDecode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) },
  { name: 'Amazon Ion (binary)', encode: ionEncode, decode: ionDecode },
  { name: 'JSON', encode: (value) => JSON.stringify(value), decode: (text) => JSON.parse(text) },
  { name: 'Structured Clone', roundTrip: (value) => structuredClone(value) },
];

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}
function measure(fn, iterations) {
  const start = performance.now();
  for (let i = 0; i < iterations; i++) sink = fn();
  return performance.now() - start;
}
function warmUp(fn) {
  const start = performance.now();
  do { sink = fn(); } while (performance.now() - start < warmupMs);
}
function measureFn(fn, iterations) {
  warmUp(fn);
  const times = [];
  for (let round = 0; round < rounds; round++) times.push(measure(fn, iterations));
  return median(times);
}

const results = [];
for (const fields of [6, 30]) {
  const sample = makeFixture(fields);
  const iterations = fields === 6 ? (quick ? 300 : 1500) : (quick ? 100 : 500);
  const prepared = formats.map((format) => {
    if (format.roundTrip !== undefined) {
      const cloned = format.roundTrip(sample);
      assert.deepStrictEqual(cloned, sample, `${format.name} round trip mismatch`);
      return { ...format, byteLength: null };
    }
    const bytes = format.encode(sample);
    const decoded = format.decode(bytes);
    assert.deepStrictEqual(decoded, sample, `${format.name} round trip mismatch`);
    const byteLength = typeof bytes === 'string' ? encoder.encode(bytes).byteLength : bytes.byteLength;
    return { ...format, bytes, byteLength };
  });

  for (const format of prepared) {
    const cases = format.roundTrip !== undefined
      ? [['round trip', () => format.roundTrip(sample)]]
      : [
          ['encode', () => format.encode(sample)],
          ['decode', () => format.decode(format.bytes)],
          ['round trip', () => format.decode(format.encode(sample))],
        ];
    for (const [operation, fn] of cases) {
      const ms = measureFn(fn, iterations);
      results.push({
        fields,
        format: format.name,
        operation,
        opsPerSec: Math.round(iterations * 1000 / ms),
        encodedBytes: format.byteLength,
      });
    }
  }
}
console.log(JSON.stringify({ node: process.version, rounds, warmupMs, results }, null, 2));
