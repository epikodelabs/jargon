# Binary Object Codec

A schema-light binary encoding for JavaScript objects. TypeScript interfaces remain the source of truth; the optional `defineSchema()` only fixes field order and a schema version. No runtime serialization dependencies.

## Install / build / test

```sh
npm install
npm run build
npm test
```

Tests are Jasmine specs run through [Testify](https://github.com/epikodelabs/testify) in Node (`testify --browser node`, configured in `testify.json`). Specs live in `test/` and use the `*.spec.ts` naming convention.

## Single object

```ts
import { encode, decode, defineSchema } from '@epikodelabs/binary-object-codec';

type User = { id: number; name: string; active: boolean };
const userSchema = defineSchema<User>(['id', 'name', 'active'], 1);
const bytes = encode<User>({ id: 42, name: 'Alice', active: true }, { schema: userSchema });
const user = decode<User>(bytes, { schema: userSchema });
```

Without an explicit schema, the encoder uses `Object.keys()` order from the object. By default the field names are included in every frame, so the decoder does not need a separately installed schema.

To shave header bytes off repeated messages, `omitFieldNames: true` leaves the field table out of the frame; the decoder must then be given the same schema:

```ts
const bytes = encode<User>({ id: 42, name: 'Alice', active: true }, { schema: userSchema, omitFieldNames: true });
const user = decode<User>(bytes, { schema: userSchema });
```

This is supported for single objects and for both collection modes. Decoding such a frame without a matching schema throws.

## Collections

```ts
const bytes = encodeMany(users, { schema: userSchema, mode: 'tuples' });
const usersAgain = decodeMany<User>(bytes);

const columnBytes = encodeMany(users, { schema: userSchema, mode: 'columns' });
```

`tuples` writes row by row. `columns` writes all values for one field before moving to the next field. Both preserve the same object-level API.

## Wire format (v1)

- `magic`: uint16 little-endian (`BX`)
- `formatVersion`: uint8
- `flags`: uint8 (bit 0 = field names omitted, taken from the decoder's schema; other bits must be zero)
- `schemaVersion`: uint16 little-endian
- `bodyMode`: uint8 (`0` object, `1` tuples, `2` columns)
- `fieldCount`: unsigned varint
- `fieldNames`: repeated UTF-8 byte length + bytes (absent when the flag bit 0 is set; `fieldCount` is still written and must match the schema)
- body: object values, or collection count followed by tuple/column values

Values use one-byte tags followed by type-specific data. Integers use zig-zag varints; non-integer numbers use float64. Strings and nested object keys are UTF-8 length-prefixed. `ArrayBuffer` and views are encoded as bytes (the decoder returns an `ArrayBuffer`).

## Supported values

`undefined`, `null`, booleans, safe integers, other numbers (including infinities/NaN), strings, bigints, arrays, plain objects, `Date`, `ArrayBuffer`, and typed-array/DataView byte contents.

Typed-array constructors are not retained in v1: a decoded typed-array value is an `ArrayBuffer`. Maps, Sets, cyclic graphs, class instances, functions, symbols, and object identity/reference sharing are not supported.

## Important limitations

- This is a custom format, not CBOR or a standardized interchange format. Freeze the wire specification and add cross-version fixtures before using it as a long-lived public protocol.
- `schemaVersion` is carried as metadata; this initial implementation does not automatically migrate old versions. The field table is authoritative for actual field order.
- Unknown fields are decoded and retained. When a schema is supplied to `encode`, extra object properties are rejected. Missing schema fields encode as `undefined`.
- `columns` is a layout choice, not automatic compression. Benchmark it against tuples for real workloads.
- The encoder reuses pooled internal scratch buffers, but still copies the final output into an exact-sized `ArrayBuffer`; transferable-buffer ownership is intentionally separate future work.

## Benchmarks

```sh
npm run bench         # 1, 100, 1,000 and 10,000 records; writes bench/results.json
npm run bench:quick   # smoke run: 1 and 100 records
npm run bench:compare # six-workload comparison incl. single objects and omitFieldNames
```

`npm run bench` (`bench/run.mjs`) compares `JSON.stringify` with tuple/column encoding and `JSON.parse` with tuple/column decoding on a nested user-record fixture at 1, 100, 1,000 and 10,000 records. It verifies round-trip parity before timing, reports median throughput in objects/s and MiB/s, and saves machine-readable results to `bench/results.json`. Configure it with environment variables:

```sh
BENCH_SIZES=100,10000 BENCH_SAMPLE_MS=200 BENCH_SAMPLES=7 BENCH_WARMUPS=2 npm run bench
```

`npm run bench:compare` (`bench/benchmark.mjs`) covers single objects, flat collections, numeric rows, text-heavy rows, a nested config object and a float64 waveform, with inferred fields, schemas, `omitFieldNames`, tuples and columns. It reports encode/decode ops/s relative to JSON and UTF-8 payload size relative to JSON.

Both are microbenchmarks: run them on an otherwise idle machine and compare on the same Node version and hardware. They exclude `postMessage`, structured cloning, transfer-list costs, GC under sustained load and end-to-end latency. JSON and this codec do not have identical semantics for `undefined`, `BigInt`, `Date`, typed arrays, `NaN`, and infinities, so workloads use JSON-compatible values only.

Representative `bench:compare` results on Node 22 (Windows x64) after generated field accessors, number-based varint/zigzag paths, pooled writers, and `omitFieldNames`:

- **Size:** payloads are 9–62% smaller than JSON (`0.48x` for flat user records, `0.38x` for numeric rows, `0.46x` for the float64 waveform). With `omitFieldNames`, a small single object drops to `0.63x` of JSON. `tuples` and `columns` produce identical sizes.
- **Speed:** encoding and decoding are faster than JSON on numeric/float-heavy data (`~2x` on numeric rows, `~10x` encode / `~6x` decode on the float64 waveform) and roughly `0.8–0.9x` of JSON encode on 1,000 flat records and text-heavy catalog rows. Decoding strings and nested objects is still slower than `JSON.parse` (`~0.5x` on text-heavy rows, `~0.25x` on a deeply nested object), and tiny single objects lag `JSON.stringify` unless field names are omitted (`0.62x` with `omitFieldNames`).
- Schema caching in the header is the largest single-object win; `columns` mode still shows no consistent speed advantage over `tuples`.
