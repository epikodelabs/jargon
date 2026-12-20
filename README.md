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

Jargon encodes JavaScript objects and collections into compact binary frames. Every frame carries its own field names and value types — no schema, registry, or shared configuration needed. It has no runtime dependencies and supports richer values than JSON, including `BigInt`, `Date`, `Map`, `Set`, symbols, `null`, `undefined`, and typed arrays.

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
const decoded = decode<User>(encode(user));   // Uint8Array in, object out

const frame = encodeMany([user, { id: 7, name: 'Bob', active: false }]); // ArrayBuffer
const rows = decodeMany<User>(frame);
```

Rich values require no extra setup:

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
| `decode<T>(input)` | `T` | Decode a single object |
| `encodeMany(values, options?)` | `ArrayBuffer` | Encode a collection |
| `decodeMany<T>(input)` | `T[]` | Decode a collection |
| `encodeTo(value, writer, options?)` | `Uint8Array` | Encode into a `Writer` view |
| `encodeManyTo(values, writer, options?)` | `Uint8Array` | Encode a collection into a `Writer` view |

`decode` / `decodeMany` accept `Uint8Array` or `ArrayBuffer`. `mode?: 'tuples' | 'columns'` is accepted for compatibility (frames are always row-oriented); `omitFieldNames` is rejected. `options.limits` enforces `EncodeLimits` during encoding.

## Supported values and round-trip guarantees

| Value kind | Guarantee |
| --- | --- |
| Booleans | Exact value preserved. |
| Numbers | Exact JS number; int32 range uses 4-byte i32, otherwise IEEE-754 f64. Preserves `-0`, `NaN`, `±Infinity` (NaN payload bits are not preserved). |
| Strings | UTF-8; embedded `\0` preserved; lone surrogates normalize to `U+FFFD`; max 65,535 bytes; malformed UTF-8 rejected. |
| `null` / `undefined` | Exact value and own-property presence preserved, distinct from absent keys, including in arrays and `Map`/`Set`. |
| `BigInt` | Exact signed arbitrary-precision value up to 65,535 magnitude bytes; zero and negative values are canonical. |
| Symbols | `Symbol.for` and standard well-known symbols preserve identity; local symbols preserve description (not identity); symbol-keyed properties are not serialized. |
| `Date` | Exact time value preserved, including invalid `Date` (`NaN`); decodes as `Date`. |
| `Map` / `Set` | Insertion order and all supported entries preserved; object/array keys decode as new equivalent objects. |
| Typed arrays | All 11 standard types preserve exact type, length, and bytes; offset views decode as dense zero-offset little-endian arrays; max 1,000,000 elements. |
| Objects | Own enumerable string keys/values in order; decoded as plain objects (prototype and non-enumerable properties are lost); own `__proto__` is safe; inherited properties ignored; getter reentrancy is isolated and type/prototype drift is rejected. |
| Arrays | Order and values preserved; sparse holes decode as `undefined`; nested, homogeneous, heterogeneous, and empty arrays supported; max 1,000,000 elements. |
| Cyclic / deep / limits | Cycles and nesting beyond 512 levels throw `RangeError`; max 4,096 fields per object; empty objects, arrays, `Map`s, `Set`s, strings, and typed arrays round-trip. |

Not supported or lossy:

- Functions throw `Unsupported value type`; passing a root `Date`, `Map`, `Set`, or typed array to `encode` / `encodeFast` throws `TypeError`.
- `ArrayBuffer`, `DataView`, and weak collections (`WeakMap`, `WeakSet`, `WeakRef`) encode as ordinary objects; cross-realm built-ins are treated as generic objects.
- Malformed frames (truncation, trailing bytes, duplicate/unknown fields, invalid UTF-8, non-canonical encodings, malformed collections) are rejected.

## Performance

### Cross-format comparison

Measured with [scripts/bench-formats.mjs](scripts/bench-formats.mjs) (`npm run bench:formats`): median of three independent runs (each median of 7 rounds after 40 ms warmup) on Node v22.22.3, win32 x64. Fixtures are flat objects with alternating boolean, integer, float, and string fields (6 and 30 fields). Values are local, hardware-dependent, and fluctuate between runs.

**Round trip** (`Jargon` = encode + decode, `JSON` = `JSON.stringify` + `JSON.parse`, `Structured Clone` = `structuredClone(value)`):

| Format | 6 fields round trips/s | 30 fields round trips/s |
| --- | ---: | ---: |
| Jargon | 2,059,591 | 298,312 |
| MessagePack | 199,277 | 49,031 |
| CBOR | 458,001 | 67,767 |
| BSON | 368,976 | 76,586 |
| FlexBuffers | 53,894 | 12,274 |
| Amazon Ion (binary) | 15,903 | 4,064 |
| JSON | 665,572 | 128,419 |
| Structured Clone | 323,081 | 102,260 |

**Codec comparison:**

| Codec | 6 fields encode ops/s | 6 fields decode ops/s | 6-field bytes | 30 fields encode ops/s | 30 fields decode ops/s | 30-field bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Jargon | 2,784,998 | 13,623,978 | 49 | 373,274 | 2,427,184 | 284 |
| MessagePack | 315,550 | 819,090 | 37 | 96,134 | 120,785 | 220 |
| CBOR | 1,292,546 | 949,728 | 39 | 129,514 | 143,000 | 226 |
| BSON | 722,369 | 1,006,914 | 56 | 143,156 | 169,687 | 309 |
| FlexBuffers | 78,690 | 171,766 | 63 | 20,199 | 37,116 | 315 |
| Amazon Ion (binary) | 16,797 | 155,010 | 58 | 4,556 | 46,567 | 270 |
| JSON | 1,767,409 | 1,275,510 | 63 | 227,645 | 360,933 | 346 |

Among the schema-less, non-native JavaScript codecs measured here, Jargon is fastest for encode, decode, and round trip at both 6 and 30 fields. For the full 40-workload Jargon-vs-JSON suite, run `npm run bench`. Jargon and JSON differ semantically for values such as `-0`, `NaN`, `Infinity`, typed arrays, or unsupported types; benchmark fixtures use compatible values.

## Encode limits and safety

Pass `limits` to `encode`, `encodeTo`, `encodeMany`, or `encodeManyTo` to enforce size, depth, field-count, and collection ceilings when producing frames:

```ts
encode(value, { limits: { maxBytes: 1024 * 1024, maxDepth: 32, maxCollectionLength: 10_000 } });
```

| Limit | Default |
| --- | --- |
| `maxBytes` | 64 MiB |
| `maxDepth` | 128 |
| `maxCollectionLength` | 1,000,000 |
| `maxStringBytes` | 65,535 bytes |
| `maxFields` | 4096 |

Invalid limits throw `BinaryCodecError` before encoding. When `limits` is supplied, the encoded frame is validated against those bounds before returning or writing to a `Writer`; when omitted, fixed format caps still apply. `decode` and `decodeMany` always enforce the fixed format caps and count/input-size checks.

## Advanced

- `encodeFast`, `encodeFastMany` — encode into reusable internal buffers and return views; copy (e.g. `.slice()`) before keeping results across later calls.
- `decodeFast`, `decodeFastMany` — low-level aliases for decoding frames.
- `Writer`, `Reader` — independent general-purpose binary primitives; they do not use the object-frame format.
- `BinaryCodecError`, `EncodeLimits`, `defaultEncodeLimits` — error and limit types.
