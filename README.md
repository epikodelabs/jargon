# Binary Object Codec

A schema-light binary encoding for JavaScript objects. TypeScript interfaces remain the source of truth; the optional `defineSchema()` only fixes field order and a schema version. No runtime serialization dependencies.

## Install / build

```sh
npm install
npm run build
npm test
```

## Single object

```ts
import { encode, decode, defineSchema } from '@epikodelabs/binary-object-codec';

type User = { id: number; name: string; active: boolean };
const userSchema = defineSchema<User>(['id', 'name', 'active'], 1);
const bytes = encode<User>({ id: 42, name: 'Alice', active: true }, { schema: userSchema });
const user = decode<User>(bytes, { schema: userSchema });
```

Without an explicit schema, the encoder uses `Object.keys()` order from the object. The field names are included in every frame, so the decoder does not need a separately installed schema.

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
- `flags`: uint8 (must be zero)
- `schemaVersion`: uint16 little-endian
- `bodyMode`: uint8 (`0` object, `1` tuples, `2` columns)
- `fieldCount`: unsigned varint
- `fieldNames`: repeated UTF-8 byte length + bytes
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
- The current encoder copies the final output into an exact-sized `ArrayBuffer`; pooling and transferable-buffer ownership are intentionally separate future work.

## Benchmark against JSON

The benchmark compares equivalent collection workloads:

- `JSON.stringify(users)` vs binary tuple/column encoding
- `JSON.parse(json)` vs binary tuple/column decoding
- Encoded payload size for JSON UTF-8, tuples, and columns

It validates round-trip parity before measuring. Fixtures contain numbers, strings, booleans, arrays, and nested plain objects. JSON and this codec do not have identical semantics for values such as `undefined`, `BigInt`, typed arrays, and dates, so those are deliberately excluded from this comparison.

```sh
npm run bench
# Faster smoke benchmark:
npm run bench:quick
```

The benchmark writes machine-readable results to `bench/results.json`. It reports median throughput across samples; run it on an otherwise idle machine and compare results on the same Node version and hardware. Encoding is compared with `JSON.stringify`; decoding is compared with `JSON.parse`—do not combine the two into a single number because encode/decode costs can differ substantially.

The benchmark is a microbenchmark, not a worker round-trip benchmark. It excludes `postMessage`, structured cloning, transfer-list costs, GC behavior under sustained load, and application-specific message distributions. Those should be measured separately before drawing production conclusions.


## Benchmark against JSON

Run the built-in Node.js microbenchmark:

```sh
npm run bench
```

For a quicker smoke run:

```sh
npm run bench:quick
```

The benchmark compares `JSON.stringify`, `JSON.parse`, and their combined round trip against binary encode, decode, and round trip. It tests a single representative object and a collection (1,000 objects by default), with both tuple and column layouts. It reports UTF-8/ArrayBuffer encoded sizes and median throughput across multiple rounds.

Configure the run with environment variables:

```sh
BENCH_ROWS=10000 BENCH_ITERATIONS=1000 BENCH_ROUNDS=7 npm run bench
```

Run on an otherwise idle machine and compare results on the same Node.js version and hardware. This is a microbenchmark: browser worker transport, transferable-buffer costs, garbage collection under application load, and end-to-end latency are not measured. JSON is also not semantically equivalent for values such as `undefined`, `BigInt`, `Date`, typed arrays, `NaN`, and infinities; the benchmark workload intentionally uses JSON-compatible values so the performance comparison is fair.

## Binary I/O primitives

`Writer` and `Reader` are bounded, reusable primitives. Their contract deliberately separates byte ownership from cursor movement.

### Writer ownership

- A `Writer` owns its backing allocation and grows geometrically up to `maxBytes`.
- `writtenBytes()` returns a zero-copy view into that allocation. It is valid only until the next operation that can grow the buffer or until `reset()`. Do not transfer this view: its backing allocation is still owned by the Writer and may have spare capacity.
- `finish()` returns an exact-sized independent `ArrayBuffer`. It copies the written range, does not seal the Writer, and is safe to transfer or retain independently.
- `reset()` resets the logical length but retains capacity. It does not clear old bytes. All previously returned `writtenBytes()` views must be treated as invalid after reset, even if the allocation did not change.
- `bytes()`, `bytesFrom()`, and the typed-array bulk methods copy source data into the Writer. Later source mutations do not change encoded bytes.
- Reuse one Writer only after consumers have finished using any `writtenBytes()` view. For asynchronous handoff, use `finish()` or an explicit application-owned buffer pool with a release/acknowledgement protocol. This package does not pool or recycle transferred buffers automatically.

### Reader ownership

- A `Reader` does not copy its input. The caller must keep the backing bytes attached and stable for the duration of decoding. Do not transfer/detach or mutate the input while a Reader or a returned view is in use.
- `bytes()` returns a zero-copy `Uint8Array` view; `copyBytes()` returns an independent copy.
- `u32Array()`, `i32Array()`, `f32Array()`, and `f64Array()` return zero-copy typed-array views when the byte offset is aligned and the host is little-endian. Otherwise they return decoded owned copies. In either case the Reader advances by the encoded byte length.
- Zero-copy typed-array results share the input's lifetime and mutations. Copy results do not. Code that requires ownership independent of the input should explicitly copy the returned typed array.
- `subReader()` creates a bounded reader over the same input and advances the parent over the complete child range.

### Numeric and varint format

- Fixed-width integers and floats are little-endian.
- Bulk typed-array methods encode/decode contiguous little-endian values without one public method call per element. The Writer copies source bytes; the Reader may expose a view as described above.
- `varuint()` is canonical unsigned LEB128 for non-negative JavaScript safe integers. `varuintBigInt()` is canonical unsigned LEB128 limited to uint64. Overlong, truncated, and out-of-range encodings are rejected.
- Prefer fixed-width values for dense numeric data and frequently accessed protocol fields. Use varints for small lengths/counts and compact metadata where the size saving is useful.
- Collection counts can be checked against configured limits and minimum remaining bytes per item before allocating (`collectionLength()`).

Both classes accept options/limits so callers can set stricter frame budgets. No implicit buffer pool or automatic lifetime management is provided.

## Low-level Writer / Reader benchmarks

Run the isolated I/O microbenchmarks with:

```sh
npm run bench:io
```

For a shorter smoke run:

```sh
npm run bench:io:quick
```

The suite measures fixed-size primitive batches, bulk `u32Array`/`f64Array`
operations, varints of different widths, uint64 BigInt varints, byte views versus
owned copies, writer reuse versus fresh allocation, and `finish()` copying. It also includes direct `DataView` and
`Uint32Array` read baselines. It reports operation throughput, logical
item throughput, and encoded-byte throughput separately.

Tune the run with `IO_ITEMS`, `IO_BENCH_MS`, and `IO_BENCH_ROUNDS`. To save raw
results as JSON, set `IO_BENCH_OUT=bench/results-io.json`.

These are Node/V8 microbenchmarks. They are useful for locating hot paths, not
for making browser or end-to-end worker performance claims. Compare results on
the same machine and Node version, with the machine otherwise idle.
