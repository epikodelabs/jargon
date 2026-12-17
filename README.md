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

Every frame carries its field names and value types, so no separate type definitions or registry are required.

## Quick start

```sh
npm install
npm run build
npm test

```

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

`encode` returns a `Uint8Array`; `encodeMany` returns an exact-sized `ArrayBuffer`. `encodeTo` / `encodeManyTo` write into a caller-owned `Writer` and return a zero-copy view valid until that `Writer` grows or resets.

## Public API

* `encode(value, options?) -> Uint8Array`
* `decode<T>(input, options?) -> T`
* `encodeMany(values, options?) -> ArrayBuffer`
* `decodeMany<T>(input, options?) -> T[]`
* `encodeTo(value, writer, options?) -> Uint8Array`
* `encodeManyTo(values, writer, options?) -> Uint8Array`
* `encodeSimple`, `decodeSimple`, `encodeSimpleMany`, `decodeSimpleMany`
* Lower-level codec API from `src/codec.ts`. These return views backed by reusable internal buffers; copy the result (for example with `.slice()`) before retaining it across later encode calls.


* `Writer`, `Reader`, `BinaryCodecError`, `DecodeLimits`, `defaultDecodeLimits`

`encode` / `encodeMany` options:

* `mode?: 'tuples' | 'columns'` — accepted on collections for compatibility; this format always stores row-oriented frames.
* `omitFieldNames` — rejected because every frame carries field names.

## Collections

Collections use the same field-header format. Homogeneous flat rows share one header; heterogeneous or nested rows use the recursive array encoding.

```ts
import { encodeMany, decodeMany } from '@epikodelabs/jargon';

type User = { id: number; name: string; active: boolean };
const users: User[] = [
  { id: 42, name: 'Alice', active: true },
  { id: 7, name: 'Bob', active: false },
];

const bytes = encodeMany(users, { mode: 'tuples' });
const usersAgain = decodeMany<User>(bytes);

```

## Wire format

Object frame:

```
[type][utf8 name]\0 [type][utf8 name]\0 ... [0] <payload values in header order>

```

* Field type tags: `1` bool (one byte, `0`/`1`), `2` int32 (4 bytes LE), `3` float64 (8 bytes LE), `4` UTF-8 string (`uint16` byte length then bytes), `5` nested object, `6` array, `7` null (0 payload bytes), `8` undefined (0 payload bytes), `9` BigInt (`[sign: 0 positive / 1 negative][uint16 magnitude byte length][big-endian magnitude bytes]`), `10` symbol (`[kind: 0 local with description, 1 local without description, 2 global registered key, 3 well-known symbol id][uint16 payload byte length][payload bytes]`), `11` Date (8-byte float64 LE time value; `NaN` represents an invalid Date), `12` Map (little-endian `uint32` entry count, then key/value pairs each encoded as a 1-byte type tag followed by that value's payload), `13` Set (little-endian `uint32` entry count, then elements each encoded as a 1-byte type tag followed by that value's payload), `14` typed array (`[subtype: 0 Int8Array, 1 Uint8Array, 2 Uint8ClampedArray, 3 Int16Array, 4 Uint16Array, 5 Int32Array, 6 Uint32Array, 7 Float32Array, 8 Float64Array, 9 BigInt64Array, 10 BigUint64Array][uint32 byte length][bytes]`).
* The final `0` byte terminates the header.
* Multi-byte lengths and numeric values are little-endian. Field names cannot contain NUL bytes; duplicate names and unknown type tags are rejected by the decoder. BigInt magnitude bytes are canonical (no leading zero; zero has length 0; negative zero is rejected). Symbol payloads are canonical (local-with-description and global kinds carry UTF-8 text; local-without-description has length 0; well-known has one id byte). Typed arrays are encoded in little-endian byte order; their byte length must be divisible by the element width and element count is bounded by `maxCollectionLength`.
* A flat homogeneous collection frame is `[shared header][uint32 row count][row payloads...]`.
* Top-level heterogeneous/composite collection frames use the `[0][0xfe]` prefix followed by a recursive array encoding; an array field inside an object starts directly with the array kind byte. Array kinds are `0` generic (type tag per element), `1` homogeneous objects (shared header + count + row payloads), `2` heterogeneous objects (uint32 count + full object frame per element), and `3` primitive arrays of bool/int32/float64/string (`[type][uint32 count][payloads]` after the kind byte).
* Collections whose rows have no payload bytes (zero fields or only null/undefined fields) are encoded in the recursive format so every row still carries at least one on-wire header byte; collection counts cannot claim objects without input bytes.
* Shared headers and generated encoders/decoders are cached for repeated shapes.

## Supported values

* Booleans
* Numbers: int32 when exact and not negative zero, otherwise float64 (`NaN`, `±Infinity`, `-0` preserved)
* Strings (up to 65,535 UTF-8 bytes)
* `null` and `undefined` as field/element/Map/Set values (the root value passed to `encode`/`encodeSimple` must be an object record)
* `BigInt` with arbitrary signed precision up to 65,535 magnitude bytes (sign and magnitude are encoded canonically)
* Symbols: `Symbol.for(...)` (global registry) and well-known symbols (`Symbol.iterator`, `Symbol.asyncIterator`, etc.) round-trip with identical symbol identity; local `Symbol(description)` / `Symbol()` values round-trip with their description but decode as a new local symbol (local symbol identity cannot be preserved across a byte stream). Symbol-keyed properties are not serialized; only own enumerable string keys are.
* `Date`: time value including invalid `Date` (`NaN`) is preserved and decodes to a `Date` instance.
* `Map` and `Set`: insertion order is preserved; primitive, BigInt, symbol, and nested supported values round-trip. Object/array keys or elements decode as new equivalent objects/arrays (object identity is not shared across decode).
* Typed arrays: `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array`, `BigInt64Array`, and `BigUint64Array` round-trip with their type, length, and element values; subarray views decode as dense arrays with the same elements. Element count is limited to 1,000,000. `Date`, `Map`, `Set`, and typed arrays are supported as field, array, and Map/Set values; passing one directly as the root object to `encode`/`encodeSimple` throws a `TypeError` instead of degrading to `{}`.
* Plain arrays (homogeneous primitive arrays of bool/int32/float64/string use compact typed payloads; other/mixed/nested arrays are recursive)
* Plain objects, null-prototype objects, and class instances using their own enumerable string keys
* Maximum 4096 fields per object and 1,000,000 items per collection

Values that throw `Unsupported value type`: functions. Passing a non-object root to `encode`/`encodeSimple` throws `Expected a plain object`; passing a root `Date`/`Map`/`Set`/typed array throws `TypeError` (use them as field/element values). `ArrayBuffer`, `DataView`, and weakly held collections are not supported as semantic types: they are encoded as objects using only their own enumerable properties, so they round-trip as plain objects (usually `{}`) and lose their original behavior. Cyclic graphs are rejected by the encode depth cap (`Maximum encode depth exceeded`). Decoding rejects non-canonical boolean bytes (`> 1`), malformed/non-canonical BigInt and symbol payloads, malformed Date/Map/Set/typed-array payloads, truncated frames, unexpected trailing bytes, duplicate/unknown fields, and oversized/deep frames.

## Getters and mutation

Enumerable getters are evaluated during encoding in field order. Reentrant encoding from a getter (for example, calling `encode` or `encodeSimple` inside a getter) runs with isolated encoder state and cannot corrupt the outer frame. Value/type drift between the field scan and payload write is rejected, and prototype mutation during encoding is rejected. Treat getters as synchronous, side-effect-free reads for predictable snapshots.

Decoded objects are created with normal prototypes while own `__proto__` fields are defined safely; inherited prototype properties are ignored during encoding.

## Decode limits

`decode(input, { limits })` and `decodeMany(input, { limits })` run a validation pass before decoding when `limits` is provided. `DecodeLimits` defaults are:

| Limit | Default |
| --- | --- |
| `maxBytes` | 64 MiB |
| `maxDepth` | 128 |
| `maxCollectionLength` | 1,000,000 |
| `maxStringBytes` | 16 MiB |
| `maxFields` | 4096 |

Every supplied limit must be a non-negative safe integer; invalid values throw `BinaryCodecError` before parsing. The scanner enforces the supplied limits and the decoder also checks minimum wire sizes before allocating collection results, including zero-field collections and primitive arrays. When limits are omitted, the fast path skips the extra scanner pass (the codec's fixed internal caps still apply). The lower-level `encodeSimple`/`decodeSimple` APIs use those fixed internal caps and do not take `DecodeLimits`.

## Low-level I/O primitives

`Writer` and `Reader` are separate general-purpose binary protocol primitives; they do not produce or consume the object-frame format used by `encode`/`decode`.

* `Writer` grows geometrically up to `maxBytes`; `writtenBytes()` is a zero-copy view valid until growth/reset; `finish()` returns an exact independent `ArrayBuffer`.
* `Reader` does not copy input; typed-array readers return aligned zero-copy views on little-endian hosts and owned copies otherwise.
* `varuint()` is canonical LEB128; `varuintBigInt()` is canonical unsigned uint64 LEB128.

## Performance vs JSON

Jargon outperforms JSON across **39 of 40** benchmarked workloads—delivering up to **18.71× faster** single-object decoding and cutting payload sizes by **50.5% to 59.9%** on homogeneous 1,000-row collection frames (and **21.9%** on per-row 1,000-row frames)—while JSON is **1.13× faster** on `cold encode` when a fresh object layout is encountered on every operation.

All comparison results below are measured **after warming up** (30 ms time-based warmup per paired benchmark before timing), using the informational benchmark in `test/codec.test.ts`: median of 5 alternating rounds, on **Node v22.22.3, win32 x64, 2026-12-17**. Reproduce with `npm test`; values are local and hardware-dependent.

### Single object (`items = 1`)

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

### Repeated objects & collection frames (`items = 1000`)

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

### Retained output & cold encode

| # | Category | Workload | Items | Jargon batch/s | JSON batch/s | Jargon obj/s | JSON obj/s | Speedup | Jargon B/obj | JSON B/obj |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 36 | `retained output` | `single object encode + copy` | 1 | 4,551,661 | 1,937,421 | 4,551,661 | 1,937,421 | `2.35x faster` | 52 | 63 |
| 37 | `retained output` | `single object retained round trip` | 1 | 3,226,847 | 705,567 | 3,226,847 | 705,567 | `4.57x faster` | 52 | 63 |
| 38 | `retained output` | `collection encode + copy` | 1,000 | 14,196 | 2,783 | 14,196,479 | 2,782,802 | `5.10x faster` | 28.92 | 69.96 |
| 39 | `cold encode` | `6 mixed fields, fresh layout each op` | 1 | 1,157,407 | 1,310,616 | 1,157,407 | 1,310,616 | `1.13x slower` | `-` | `-` |

JSON and Jargon are not semantically identical for values such as `-0`, `NaN`, `Infinity`, typed arrays, or unsupported advanced types; benchmark fixtures use compatible values. Run benchmarks on an otherwise idle machine and compare on the same Node version and hardware.

## Project layout

```
src/index.ts    public API and decode-limit scanner
src/codec.ts    field-header codec, generated encoders/decoders, caches
src/reader.ts   general-purpose Reader primitives and DecodeLimits
src/writer.ts   general-purpose Writer primitives
src/errors.ts   BinaryCodecError
dist/jargon/    self-contained publishable package (single index.js + index.d.ts, package.json, README, LICENSE)
scripts/        build and dist finalization scripts
test/           API, codec, I/O, regression, and stress suites
bench.mjs       quick binary-vs-JSON benchmark (`npm run bench`)
bench/          additional benchmark harnesses (benchmark.mjs, io.mjs, run.mjs)
tools/          seeded fuzz/property harness and cold-layout benchmark
```

## Development, tests, and benchmarks

```sh
npm run build          # compile TypeScript and finalize dist/jargon/
npm test               # correctness suites (API, I/O, codec, regression)
npm run test:stress    # informational stress benchmarks; not part of npm test
npm run pack:check     # preview the publishable dist/jargon package
```

```sh
npm run bench          # binary vs JSON throughput and size
npm run bench:quick    # shorter benchmark run
npm run bench:io       # Writer / Reader microbenchmarks
npm run bench:simple   # same stress benchmark as test:stress
node tools/fuzz-codec.mjs --quick   # seeded fuzz/property harness (after build)
node tools/bench-cold-layout.mjs    # cold-layout/zero-field benchmark (after build)
```

```sh
npm run bench          # binary vs JSON throughput and size
npm run bench:quick    # shorter benchmark run
npm run bench:io       # Writer / Reader microbenchmarks
npm run bench:simple   # same stress benchmark as test:stress
node tools/fuzz-codec.mjs --quick   # seeded fuzz/property harness (after build)
node tools/bench-cold-layout.mjs    # cold-layout/zero-field benchmark (after build)

```

Benchmarks validate round-trip parity before timing and report median throughput. JSON and this codec are not semantically identical for values such as `-0`, `NaN`, `Infinity`, typed arrays, or unsupported advanced types; fixtures use compatible values. Run on an otherwise idle machine and compare on the same Node version and hardware.
