<p align="center">
  <img src="https://raw.githubusercontent.com/epikodelabs/jargon/main/LOGO.png" alt="Jargon. Self-Describing Binary Format" width="380">
</p>

<p align="center">
  <strong>Dependency-free, self-describing binary format for JavaScript objects and collections.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@epikodelabs/jargon">
    <img src="https://img.shields.io/npm/v/@epikodelabs%2Fjargon.svg?style=flat-square&color=0ea5e9" alt="npm version">
  </a>
  <a href="https://www.npmjs.com/package/@epikodelabs/jargon">
    <img src="https://img.shields.io/npm/dt/@epikodelabs%2Fjargon.svg?style=flat-square&color=0ea5e9" alt="npm downloads">
  </a>
</p>

# Jargon

Jargon encodes JavaScript objects and collections into compact binary frames. Each frame carries its own field names and value types, so no schema, registry, or shared configuration is needed. It has no runtime dependencies and supports richer JavaScript values than JSON, including `BigInt`, `Date`, `Map`, `Set`, symbols, `null`, `undefined`, and typed arrays.

## Installation

```sh
npm install @epikodelabs/jargon
```

Requires a modern ESM runtime (Node.js 18+ or a current browser).

## Quick start

```ts
import { encode, decode, encodeMany, decodeMany } from '@epikodelabs/jargon';

type User = { id: number; name: string; active: boolean };

const user: User = { id: 42, name: 'Alice', active: true };

const bytes = encode<User>(user);
const decoded = decode<User>(bytes);
// decoded equals { id: 42, name: 'Alice', active: true }

const users: User[] = [
  user,
  { id: 7, name: 'Bob', active: false },
];

const frame = encodeMany(users);       // ArrayBuffer
const rows = decodeMany<User>(frame);  // User[]
```

`encode` returns a `Uint8Array`; `encodeMany` returns an exact-sized `ArrayBuffer`.

Rich values work without any extra setup:

```ts
const payload = {
  createdAt: new Date(),
  tags: new Set(['typescript', 'binary']),
  scores: new Map([['math', 98], ['science', 95]]),
  samples: new Uint16Array([1, 2, 3]),
  id: 12345678901234567890n,
  note: null,
  optional: undefined,
};

const restored = decode<typeof payload>(encode(payload));
```

## API

| Function | Returns | Description |
| --- | --- | --- |
| `encode(value, options?)` | `Uint8Array` | Encode a single object |
| `decode<T>(input, options?)` | `T` | Decode a single object |
| `encodeMany(values, options?)` | `ArrayBuffer` | Encode a collection |
| `decodeMany<T>(input, options?)` | `T[]` | Decode a collection |
| `encodeTo(value, writer, options?)` | `Uint8Array` | Encode into a `Writer` (zero-copy view) |
| `encodeManyTo(values, writer, options?)` | `Uint8Array` | Encode a collection into a `Writer` |

Options:

- `mode?: 'tuples' | 'columns'` — accepted on collections for compatibility; frames are always row-oriented.
- `omitFieldNames` — rejected because field names are part of every frame.

Inputs to `decode` / `decodeMany` can be `Uint8Array` or `ArrayBuffer`.

## Supported values

- Booleans, numbers (`NaN`, `±Infinity`, and `-0` preserved), and strings
- `null`, `undefined`, `BigInt`, and symbols
- Plain objects, null-prototype objects, and class instances (own enumerable string keys)
- Arrays, `Date`, `Map`, `Set`, and all standard typed arrays
- Typed arrays: `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`, `BigInt64Array`, `BigUint64Array`

Notes and limits:

- Maximum 4,096 fields per object and 1,000,000 items per collection, `Map`, `Set`, or typed array.
- Strings are limited to 65,535 UTF-8 bytes; `BigInt` magnitude is limited to 65,535 bytes.
- `Symbol.for(...)` and well-known symbols preserve exact identity; local `Symbol(description)` values preserve their description but decode as a new local symbol.
- `Map` / `Set` preserve insertion order. Object/array keys decode as new equivalent objects, not the same reference.
- Symbol-keyed properties are not serialized; only own enumerable string keys are.
- `Date`, `Map`, `Set`, and typed arrays must be field/element values; the root value passed to `encode` must be an object record.
- Functions throw `Unsupported value type`. Cyclic graphs are rejected by the depth cap.
- `ArrayBuffer`, `DataView`, and weakly held collections are not preserved as semantic types (they encode as plain own-property objects, usually `{}`).

## Performance

Jargon is designed to be substantially faster and smaller than JSON for typical object workloads.

All results below were measured **after warming up** (30 ms time-based warmup per paired benchmark), using the benchmark in `test/codec.test.ts`: median of 5 alternating rounds on Node v22.22.3, win32 x64. See the [full results](#benchmark-results) below. Reproduce locally with `npm test`; values depend on hardware.

### Benchmark results

<details>
<summary>Full warmed-up comparison vs JSON (40 workloads)</summary>

Jargon outperforms JSON across **39 of 40** benchmarked workloads—up to **18.71× faster** single-object decoding and **50.5%–59.9% smaller** homogeneous 1,000-row collection frames—while JSON is **1.13× faster** on `cold encode` when a fresh object layout is encountered every time.

#### Single object (`items = 1`)

| # | Workload | Jargon obj/s | JSON obj/s | Speedup | Jargon B/obj | JSON B/obj |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | `3 mixed fields encode` | 3,490,401 | 1,783,008 | `1.96x faster` | 26 | 29 |
| 1 | `3 mixed fields decode` | 23,752,969 | 1,269,761 | `18.71x faster` | 26 | 29 |
| 2 | `3 mixed fields round trip` | 5,480,954 | 914,411 | `5.99x faster` | 26 | 29 |
| 3 | `6 mixed fields encode` | 7,002,801 | 1,415,528 | `4.95x faster` | 52 | 63 |
| 4 | `6 mixed fields decode` | 17,730,496 | 1,311,389 | `13.52x faster` | 52 | 63 |
| 5 | `6 mixed fields round trip` | 3,084,992 | 508,971 | `6.06x faster` | 52 | 63 |
| 6 | `12 mixed fields encode` | 4,956,629 | 896,459 | `5.53x faster` | 118 | 133 |
| 7 | `12 mixed fields decode` | 6,373,486 | 803,019 | `7.94x faster` | 118 | 133 |
| 8 | `12 mixed fields round trip` | 2,080,083 | 387,244 | `5.37x faster` | 118 | 133 |
| 9 | `30 mixed fields encode` | 527,287 | 198,444 | `2.66x faster` | 305 | 348 |
| 10 | `30 mixed fields decode` | 2,144,312 | 353,738 | `6.06x faster` | 305 | 348 |
| 11 | `30 mixed fields round trip` | 364,518 | 112,764 | `3.23x faster` | 305 | 348 |
| 12 | `6 ascii fields encode` | 3,994,408 | 2,088,337 | `1.91x faster` | 85 | 97 |
| 13 | `6 ascii fields decode` | 6,053,269 | 1,081,958 | `5.59x faster` | 85 | 97 |
| 14 | `6 ascii fields round trip` | 1,303,526 | 500,213 | `2.61x faster` | 85 | 97 |
| 15 | `6 unicode fields encode` | 1,412,629 | 1,244,400 | `1.14x faster` | 199 | 211 |
| 16 | `6 unicode fields decode` | 1,869,858 | 1,106,195 | `1.69x faster` | 199 | 211 |
| 17 | `6 unicode fields round trip` | 616,447 | 492,599 | `1.25x faster` | 199 | 211 |
| 18 | `6 numeric fields encode` | 9,119,927 | 1,269,197 | `7.19x faster` | 57 | 50 |
| 19 | `6 numeric fields decode` | 17,137,961 | 1,133,401 | `15.12x faster` | 57 | 50 |
| 20 | `6 numeric fields round trip` | 5,664,118 | 571,119 | `9.92x faster` | 57 | 50 |

#### Repeated objects & collection frames (`items = 1000`)

| # | Category | Workload | Jargon batch/s | JSON batch/s | Jargon obj/s | JSON obj/s | Speedup | Jargon B/obj | JSON B/obj |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 21 | `repeated objects` | `1000 rows encode (per-row frames)` | 5,946 | 1,863 | 5,946,010 | 1,862,544 | `3.19x faster` | 53.89 | 68.96 |
| 22 | `repeated objects` | `1000 rows decode (per-row frames)` | 13,631 | 1,066 | 13,631,407 | 1,065,678 | `12.79x faster` | 53.89 | 68.96 |
| 23 | `repeated objects` | `1000 rows round trip (per-row)` | 3,924 | 643 | 3,923,723 | 643,488 | `6.10x faster` | 53.89 | 68.96 |
| 24 | `collection frame` | `3 fields encode` | 50,050 | 5,493 | 50,050,050 | 5,493,298 | `9.11x faster` | 13.02 | 32.43 |
| 25 | `collection frame` | `3 fields decode` | 47,348 | 3,617 | 47,348,485 | 3,616,898 | `13.09x faster` | 13.02 | 32.43 |
| 26 | `collection frame` | `3 fields round trip` | 24,679 | 2,146 | 24,679,171 | 2,145,693 | `11.50x faster` | 13.02 | 32.43 |
| 27 | `collection frame` | `6 fields encode` | 21,022 | 2,794 | 21,021,652 | 2,793,998 | `7.52x faster` | 28.92 | 69.96 |
| 28 | `collection frame` | `6 fields decode` | 26,810 | 2,181 | 26,809,651 | 2,180,549 | `12.29x faster` | 28.92 | 69.96 |
| 29 | `collection frame` | `6 fields round trip` | 11,677 | 1,199 | 11,676,787 | 1,198,854 | `9.74x faster` | 28.92 | 69.96 |
| 30 | `collection frame` | `12 fields encode` | 5,505 | 1,136 | 5,505,092 | 1,136,493 | `4.84x faster` | 72.72 | 146.98 |
| 31 | `collection frame` | `12 fields decode` | 10,325 | 853 | 10,325,245 | 853,453 | `12.10x faster` | 72.72 | 146.98 |
| 32 | `collection frame` | `12 fields round trip` | 4,827 | 514 | 4,826,721 | 513,864 | `9.39x faster` | 72.72 | 146.98 |
| 33 | `collection frame` | `30 fields encode` | 512 | 242 | 512,169 | 242,274 | `2.11x faster` | 177.38 | 379.06 |
| 34 | `collection frame` | `30 fields decode` | 1,601 | 448 | 1,601,358 | 448,314 | `3.57x faster` | 177.38 | 379.06 |
| 35 | `collection frame` | `30 fields round trip` | 386 | 145 | 386,241 | 144,883 | `2.67x faster` | 177.38 | 379.06 |

#### Retained output & cold encode

| # | Category | Workload | Items | Jargon batch/s | JSON batch/s | Jargon obj/s | JSON obj/s | Speedup | Jargon B/obj | JSON B/obj |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 36 | `retained output` | `single object encode + copy` | 1 | 4,551,661 | 1,937,421 | 4,551,661 | 1,937,421 | `2.35x faster` | 52 | 63 |
| 37 | `retained output` | `single object retained round trip` | 1 | 3,226,847 | 705,567 | 3,226,847 | 705,567 | `4.57x faster` | 52 | 63 |
| 38 | `retained output` | `collection encode + copy` | 1,000 | 14,196 | 2,783 | 14,196,479 | 2,782,802 | `5.10x faster` | 28.92 | 69.96 |
| 39 | `cold encode` | `6 mixed fields, fresh layout each op` | 1 | 1,157,407 | 1,310,616 | 1,157,407 | 1,310,616 | `1.13x slower` | `-` | `-` |

JSON and Jargon are not semantically identical for values such as `-0`, `NaN`, `Infinity`, typed arrays, or unsupported types; benchmark fixtures use compatible values. Results are local and hardware-dependent.

</details>

## Decode limits and safety

Pass `limits` to `decode` / `decodeMany` when decoding untrusted input:

```ts
decode(bytes, {
  limits: { maxBytes: 1024 * 1024, maxDepth: 32, maxCollectionLength: 10_000 },
});
```

| Limit | Default |
| --- | --- |
| `maxBytes` | 64 MiB |
| `maxDepth` | 128 |
| `maxCollectionLength` | 1,000,000 |
| `maxStringBytes` | 16 MiB |
| `maxFields` | 4096 |

Invalid limit values throw `BinaryCodecError` before parsing. Decoding validates canonical values, truncation, trailing bytes, duplicate fields, and collection sizes before allocating results. When `limits` are omitted, the fast path skips the extra validation pass (fixed internal caps still apply).

Getters are evaluated in field order during encoding. Reentrant encoding from a getter is isolated safely; value/type drift and prototype mutation during encoding are rejected. Own `__proto__` fields are decoded safely, and inherited properties are ignored during encoding.

## Advanced

Lower-level codec functions are available for specialized use:

- `encodeSimple`, `decodeSimple`, `encodeSimpleMany`, `decodeSimpleMany` — return views backed by reusable internal buffers; copy them (for example with `.slice()`) before keeping results across later encode calls.
- `Writer` and `Reader` — independent general-purpose binary protocol primitives. They do not read or write the object-frame format used by `encode` / `decode`.
- `BinaryCodecError`, `DecodeLimits`, `defaultDecodeLimits` — error and limit types exported for callers.

## Development

```sh
npm run build          # build the publishable dist/jargon package (index.js + index.d.ts)
npm test               # correctness suites (API, I/O, codec, regression)
npm run test:stress    # informational stress benchmarks; not part of npm test
npm run pack:check     # preview the publishable dist/jargon package
```

```sh
npm run bench          # binary vs JSON throughput and size
npm run bench:quick    # shorter benchmark run
npm run bench:io       # Writer / Reader microbenchmarks
node tools/fuzz-codec.mjs --quick   # seeded fuzz/property harness (after build)
node tools/bench-cold-layout.mjs    # cold-layout/zero-field benchmark (after build)
```

Project layout:

```text
src/index.ts    public API and decode-limit scanner
src/codec.ts    field-header codec and generated encoders/decoders
src/reader.ts   Reader primitives and DecodeLimits
src/writer.ts   Writer primitives
src/errors.ts   BinaryCodecError
dist/jargon/    publishable package (index.js, index.d.ts, package.json, README.md, LICENSE)
scripts/        build and dist finalization scripts
test/           API, codec, I/O, regression, and stress suites
bench/          benchmark harnesses (benchmark.mjs, io.mjs, run.mjs)
bench.mjs       quick binary-vs-JSON benchmark
tools/          seeded fuzz/property harness and cold-layout benchmark
```
