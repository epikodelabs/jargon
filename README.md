# Binary Object Codec

A dependency-free field-header binary encoding for JavaScript objects and collections. Every frame carries its field names and value types, so no separate type definitions or registry are required.

## Quick start

```sh
npm install
npm run build
npm test
```

```ts
import { encode, decode, encodeMany, decodeMany } from '@epikodelabs/binary-object-codec';

type User = { id: number; name: string; active: boolean };

const bytes = encode<User>({ id: 42, name: 'Alice', active: true });
const user = decode<User>(bytes);
// user === { id: 42, name: 'Alice', active: true }

const frame = encodeMany(users);       // ArrayBuffer
const rows = decodeMany<User>(frame);  // User[]
```

`encode` returns a `Uint8Array`; `encodeMany` returns an exact-sized `ArrayBuffer`. `encodeTo` / `encodeManyTo` write into a caller-owned `Writer` and return a zero-copy view valid until that `Writer` grows or resets.

## Public API

- `encode(value, options?) -> Uint8Array`
- `decode<T>(input, options?) -> T`
- `encodeMany(values, options?) -> ArrayBuffer`
- `decodeMany<T>(input, options?) -> T[]`
- `encodeTo(value, writer, options?) -> Uint8Array`
- `encodeManyTo(values, writer, options?) -> Uint8Array`
- `encodeSimple`, `decodeSimple`, `encodeSimpleMany`, `decodeSimpleMany`
  - Lower-level codec API from `src/codec.ts`. These return views backed by reusable internal buffers; copy the result (for example with `.slice()`) before retaining it across later encode calls.
- `Writer`, `Reader`, `BinaryCodecError`, `DecodeLimits`, `defaultDecodeLimits`

`encode` / `encodeMany` options:

- `mode?: 'tuples' | 'columns'` — accepted on collections for compatibility; this format always stores row-oriented frames.
- `omitFieldNames` — rejected because every frame carries field names.

## Collections

Collections use the same field-header format. Homogeneous flat rows share one header; heterogeneous or nested rows use the recursive array encoding.

```ts
const bytes = encodeMany(users, { mode: 'tuples' });
const usersAgain = decodeMany<User>(bytes);
```

## Wire format

Object frame:

```
[type][utf8 name]\0 [type][utf8 name]\0 ... [0] <payload values in header order>
```

- Field type tags: `1` bool (one byte, `0`/`1`), `2` int32 (4 bytes LE), `3` float64 (8 bytes LE), `4` UTF-8 string (`uint16` byte length then bytes), `5` nested object, `6` array.
- The final `0` byte terminates the header.
- Strings and numeric values are little-endian. Field names cannot contain NUL bytes; duplicate names and unknown type tags are rejected by the decoder.
- Homogeneous collections write the shared header, a little-endian `uint32` row count, then row payloads.
- Heterogeneous/composite collections use the `[0][0xfe]` prefix followed by a recursive array encoding. Array kinds are `0` generic (type tag per element), `1` homogeneous objects (shared header), `2` heterogeneous objects (header per object), and `3` primitive typed arrays (`[3][type][uint32 count][payloads]`).
- Zero-field collections encode each row with at least one on-wire header byte, so collection counts cannot claim objects without input bytes.
- Shared headers and generated encoders/decoders are cached for repeated shapes.

## Supported values

- Booleans
- Numbers: int32 when exact and not negative zero, otherwise float64 (`NaN`, `±Infinity`, `-0` preserved)
- Strings (up to 65,535 UTF-8 bytes)
- Plain arrays (homogeneous primitive arrays use compact typed payloads; mixed/nested arrays are recursive)
- Plain objects, null-prototype objects, and class instances using their own enumerable keys
- Maximum 4096 fields per object and 1,000,000 items per collection

Unsupported: `null`, `undefined`, `BigInt`, `Date`, `ArrayBuffer`/typed arrays/`DataView`, functions, symbols, Maps, Sets, cyclic graphs, and detached buffers. Decoding rejects non-canonical boolean bytes (`> 1`), truncated frames, unexpected trailing bytes, and oversized/deep frames.

## Getters and mutation

Enumerable getters are evaluated during encoding in field order. Reentrant encoding from a getter (for example, calling `encode` or `encodeSimple` inside a getter) runs with isolated encoder state and cannot corrupt the outer frame. Value/type drift between the field scan and payload write is rejected, and prototype mutation during encoding is rejected. Treat getters as synchronous, side-effect-free reads for predictable snapshots.

Decoded objects are created with normal prototypes while own `__proto__` fields are defined safely; inherited prototype properties are ignored during encoding.

## Decode limits

`decode(input, { limits })` and `decodeMany(input, { limits })` run a validation pass before decoding when `limits` is provided. `DecodeLimits` defaults are:

| Limit | Default |
|---|---|
| `maxBytes` | 64 MiB |
| `maxDepth` | 128 |
| `maxCollectionLength` | 1,000,000 |
| `maxStringBytes` | 16 MiB |
| `maxFields` | 4096 |

Every supplied limit must be a non-negative safe integer; invalid values throw `BinaryCodecError` before parsing. The scanner enforces the supplied limits and the decoder also checks minimum wire sizes before allocating collection results, including zero-field collections and primitive arrays. When limits are omitted, the fast path skips the extra scanner pass (the codec's fixed internal caps still apply). The lower-level `encodeSimple`/`decodeSimple` APIs use those fixed internal caps and do not take `DecodeLimits`.

## Low-level I/O primitives

`Writer` and `Reader` are separate general-purpose binary protocol primitives; they do not produce or consume the object-frame format used by `encode`/`decode`.

- `Writer` grows geometrically up to `maxBytes`; `writtenBytes()` is a zero-copy view valid until growth/reset; `finish()` returns an exact independent `ArrayBuffer`.
- `Reader` does not copy input; typed-array readers return aligned zero-copy views on little-endian hosts and owned copies otherwise.
- `varuint()` is canonical LEB128; `varuintBigInt()` is canonical unsigned uint64 LEB128.

## Project layout

```
src/index.ts    public API and decode-limit scanner
src/codec.ts    field-header codec, generated encoders/decoders, caches
src/reader.ts   general-purpose Reader primitives and DecodeLimits
src/writer.ts   general-purpose Writer primitives
src/errors.ts   BinaryCodecError
test/           API, codec, I/O, regression, and stress suites
bench/          benchmark harnesses; bench.mjs is the quick binary-vs-JSON run
tools/          seeded fuzz/property harness and cold-layout benchmark
server.mjs      local demo server and browser UI
```

## Development, tests, and benchmarks

```sh
npm run dev            # build and start the demo server (http://0.0.0.0:3000)
npm run build          # compile TypeScript to dist/
npm test               # correctness suites (API, I/O, codec, regression)
npm run test:stress    # informational stress benchmarks; not part of npm test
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
