# Binary Object Codec

A schema-light binary encoding for JavaScript objects and collections, built on the simple schema-header wire format. TypeScript interfaces remain the source of truth; the optional `defineSchema()` validates field order and schema versions. No runtime serialization dependencies.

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

Without a schema, fields are written in `Object.keys()` order. Field names and value types are carried in every frame; the decoder does not need a separately installed schema.

## Collections

```ts
const bytes = encodeMany(users);
const usersAgain = decodeMany<User>(bytes);
```

Collections use the same schema-header format. Homogeneous flat rows share one header; heterogeneous or nested rows fall back to the recursive array encoding. The `mode` option is accepted for compatibility (`tuples`/`columns`) but the simple format always stores row-oriented frames.

## Wire format

Object frame:

```
[type][utf8 name]\0 [type][utf8 name]\0 ... [0] <payload values in header order>
```

- Each field starts with a 1-byte type tag: `1` bool, `2` int32, `3` float64, `4` UTF-8 string (uint16 byte length), `5` nested object, `6` array.
- The final `0` byte terminates the header.
- Strings and values are encoded little-endian.
- Homogeneous collections write the shared header, a little-endian `uint32` row count, then row payloads. Heterogeneous/composite collections use the `[0][0xfe]` prefix followed by a recursive array encoding.
- Shared headers and payload-only decoders are cached for repeated shapes.

## Supported values

- Booleans
- Numbers: int32 when exact and not negative zero, otherwise float64 (`NaN`, `±Infinity`, `-0` preserved)
- Strings (up to 65,535 UTF-8 bytes)
- Plain arrays (homogeneous primitive arrays use compact typed payloads; mixed/nested arrays are recursive)
- Plain objects, null-prototype objects, and class instances using their own enumerable keys
- Maximum 4096 fields per object and 1,000,000 items per collection

Unsupported: `null`, `undefined`, `BigInt`, `Date`, `ArrayBuffer`/typed arrays/`DataView`, functions, symbols, Maps, Sets, cyclic graphs. `schemaVersion` is validated on schema definition but is not stored in the simple frame; `omitFieldNames` is not supported because every frame carries field names.

## Decode limits

`decode(input, { limits })` and `decodeMany(input, { limits })` validate the simple frame against `DecodeLimits` (`maxBytes`, `maxDepth`, `maxCollectionLength`, `maxStringBytes`, `maxFields`) when provided. When omitted, the fast path skips the extra validation pass.

## Low-level I/O primitives

`Writer` and `Reader` remain public for protocol-specific encoders and benchmarks.

- `Writer` grows geometrically up to `maxBytes`; `writtenBytes()` is a zero-copy view valid until growth/reset; `finish()` returns an exact independent `ArrayBuffer`.
- `Reader` does not copy input; typed-array readers return aligned zero-copy views on little-endian hosts and owned copies otherwise.
- `varuint()` is canonical LEB128; `varuintBigInt()` is canonical unsigned uint64 LEB128.

## Benchmarks

```sh
npm run bench        # simple-format binary vs JSON
npm run bench:quick
npm run bench:io     # Writer / Reader microbenchmarks
npm run bench:simple # stress benchmark for simple.ts APIs
```

Benchmarks validate round-trip parity before timing and report median throughput. JSON and this codec are not semantically identical for values such as `-0`, `NaN`, `Infinity`, typed arrays, or unsupported advanced types; fixtures use compatible values. Run on an otherwise idle machine and compare on the same Node version and hardware.
