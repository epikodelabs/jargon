# Jargon Wire Format Specification (v1)

*@epikodelabs/jargon · package version 1.0.2 · derived from the reference implementation (`src/codec.ts`, `src/index.ts`) and the v1 compatibility fixtures (`tests/compatibility.spec.ts`)*

## 1. Overview

Jargon is a self-describing binary format for JavaScript objects, arrays, and collections of objects. Every frame carries its own field names and value types, so a decoder needs no schema, registry, or out-of-band configuration. The format has no version byte, no magic number, no length prefix, and no checksum. A frame is valid if and only if it parses completely under the grammar below and consumes every input byte.

This document specifies the **wire format** only.

### 1.1 Conventions

- The key words MUST, MUST NOT, SHOULD, and MAY are used as in RFC 2119.
- All multi-byte integers and floats are **little-endian**.
- `u8`, `u16`, `u32` are unsigned integers of 1, 2, and 4 bytes. `i32` is a signed two’s-complement 4-byte integer. `f64` is an IEEE-754 binary64 value.
- Byte sequences are written in hexadecimal, for example `02 69 64 00`.
- `str16` means a `u16` byte length followed by that many bytes of UTF-8 (section 4.4).
- `NUL` means the byte `00`.

## 2. Frame types

There are three top-level frame kinds. Object frames begin with an object header. Array frames and collection frames use the `00 FE` escape prefix described in section 6, followed by an array body (section 5); collection frames may instead use a flat row header. The `00 FE 01` form is not a separate grammar: it is the byte-level representation of array kind 1 and is decoded by the composite-row fast path.

| Frame | Produced by | Contents |
| --- | --- | --- |
| **Object frame** | `encode`, `encodeFast` | one root object: `header` then `payload` |
| **Array frame** | `encode`, `encodeFast` | a root array: `00 FE` then an array body (section 5) |
| **Collection frame** | `encodeFastMany` | an ordered list of root objects (section 6) |

A decoder MUST know which kind it is decoding; the API selects it. The single-value APIs (`decode`, `decodeFast`) accept object frames and array frames; the collection API (`decodeFastMany`) accepts only collection frames whose elements are non-null, non-array objects. The root of an object frame MUST be a non-null object record, not an array, `Date`, `Map`, `Set`, or typed array. Objects with custom prototypes are serialized by their own enumerable string-keyed properties; prototype identity is not preserved. A root `ArrayBuffer`, `DataView`, `WeakMap`, `WeakSet`, or `WeakRef` is not specially tagged and, like other ordinary objects, has no serialized data unless it exposes own enumerable string-keyed properties.

## 3. Object frame

```
object-frame = header payload
header       = *field-decl %x00
field-decl   = type-tag name %x00
payload      = *value            ; one value per field-decl, in header order
```

- `type-tag` is one byte in the range 1 to 14 (section 4.1). Tag `00` is the header terminator, so every field type tag is non-zero.
- `name` is the field name encoded as UTF-8 with no embedded `NUL`. The name ends at the first `00` byte. An empty name is representable (`type-tag 00`).
- Lone UTF-16 surrogates in field names are encoded as `U+FFFD`, matching UTF-8 encoding of string values. Valid surrogate pairs encode as their Unicode scalar value.
- Field names MUST be unique after UTF-8 encoding/decoding normalization. The encoder MUST reject two distinct JavaScript keys that would produce the same wire name (for example, a lone surrogate and an explicit `U+FFFD`). A decoder MUST reject a duplicate decoded name.
- A header MUST NOT declare more than **4,096** fields.
- Field order is the own enumerable string-key order of the source object at encode time. Symbol keys are not serialized. Prototype identity and non-enumerable properties are not preserved; objects decode as plain `Object`s.
- The payload holds each field’s value, encoded according to its declared type, with **no per-value tag** and no padding.
- The frame ends immediately after the last payload value. A decoder MUST reject trailing bytes.

The same `header payload` structure is used for **nested objects** (field type `05`). A nested object has no length prefix: its header and payload are written inline, so a decoder must parse the nested header to find where the nested payload ends.

### 3.1 Worked example

`{ id: 1, name: 'Ada', active: true }` encodes to 29 bytes:

```
02 69 64 00                 field id, type i32
04 6e 61 6d 65 00           field name, type string
01 61 63 74 69 76 65 00     field active, type bool
00                          end of header
01 00 00 00                 id = 1
03 00 41 64 61              name = "Ada" (u16 length 3)
01                          active = true
```

Hex: `02696400046e616d650001616374697665000001000000030041646101`

## 4. Value encodings

### 4.1 Type tags

| Tag | Name | Payload |
| --- | --- | --- |
| 1 | bool | 1 byte: `00` or `01` |
| 2 | i32 | 4 bytes, signed little-endian |
| 3 | f64 | 8 bytes, IEEE-754 little-endian |
| 4 | string | `str16` |
| 5 | object | nested `header payload` (section 3) |
| 6 | array | array body (section 5) |
| 7 | null | no payload |
| 8 | undefined | no payload |
| 9 | bigint | sign, length, magnitude (section 4.5) |
| 10 | symbol | kind, length, bytes (section 4.6) |
| 11 | date | 8 bytes, f64 milliseconds since the Unix epoch |
| 12 | map | count, then typed key/value pairs (section 4.8) |
| 13 | set | count, then typed elements (section 4.8) |
| 14 | typed array | subtype, byte length, bytes (section 4.9) |

Tags 0 and 15 to 255 are invalid in a field declaration or element tag. A decoder MUST reject them.

### 4.2 Booleans

A single byte. `00` is false and `01` is true. Any other value is invalid and MUST be rejected.

### 4.3 Numbers

An encoder chooses the tag per value:

- **i32 (tag 2)** if `(n | 0) === n` and the value is not negative zero.
- **f64 (tag 3)** otherwise. This includes `-0`, `NaN`, `Infinity`, `-Infinity`, fractions, and integers outside the int32 range.

`NaN` payload bits are not part of the contract. When a header is shared across several values (homogeneous arrays, shared-header object arrays, collection frames) and the values mix i32 and f64, the encoder promotes the whole column to f64. A decoder reads a field exactly as its declared tag says, so promotion is invisible to it.

### 4.4 Strings

`str16` is a `u16` byte length followed by that many UTF-8 bytes. The maximum length is **65,535 bytes**; an encoder MUST throw for longer string values. Strings may contain `U+0000`, because the length is explicit. Lone UTF-16 surrogates are replaced by `U+FFFD` at encode time. A decoder MUST reject malformed UTF-8 (fatal decoding, no replacement). Field names are the one place where a string is `NUL`-terminated instead of length-prefixed; field names do not have the `str16` 65,535-byte format limit, but are subject to caller-supplied `maxStringBytes` and overall `maxBytes` when encode limits are enabled.

### 4.5 BigInt

```
bigint = sign:u8  length:u16  magnitude:length bytes
```

- `sign` is `00` for non-negative and `01` for negative.
- `magnitude` is the absolute value as an unsigned **big-endian** integer with no leading `00` byte.
- Zero is canonically `00 00 00` (sign 0, length 0, no magnitude bytes).
- The maximum magnitude is 65,535 bytes. An encoder MUST throw for a larger value.
- A decoder MUST reject: `sign > 1`; length 0 with sign 1; non-zero length with a leading `00` magnitude byte.

Example: `12345678901234567890n` is `00 08 00 ab 54 a9 8c eb 1f 0a d2`.

### 4.6 Symbols

```
symbol = kind:u8  length:u16  bytes:length
```

| Kind | Meaning | Bytes | Decodes to |
| --- | --- | --- | --- |
| 0 | local symbol with description | UTF-8 description | new `Symbol(description)` |
| 1 | local symbol, no description | none (length MUST be 0) | new `Symbol()` |
| 2 | registered symbol | UTF-8 key | `Symbol.for(key)` |
| 3 | well-known symbol | exactly 1 byte: index | the standard symbol |

Well-known indices: 0 `asyncIterator`, 1 `hasInstance`, 2 `isConcatSpreadable`, 3 `iterator`, 4 `match`, 5 `matchAll`, 6 `replace`, 7 `search`, 8 `species`, 9 `split`, 10 `toPrimitive`, 11 `toStringTag`, 12 `unscopables`, 13 `dispose`, 14 `asyncDispose`. A decoder MUST reject kind greater than 3, kind 1 with non-zero length, kind 3 with length other than 1, and an index not supported by the runtime. Local symbol identity is not preserved across a round trip (only the description is).

### 4.7 Date

Eight bytes: the time value as an f64. An invalid date is encoded as `NaN`. Subclasses of `Date` decode as `Date`.

### 4.8 Map and Set

```
map = count:u32  *( key:typed-value  value:typed-value )
set = count:u32  *( element:typed-value )
typed-value = type-tag payload       ; tag per section 4.1
```

Entries appear in insertion order. Each key, value, and element carries its own type tag, so `null`, `undefined`, nested objects, and nested collections are all valid entries. `count` MUST NOT exceed 1,000,000. A decoder MUST reject a `count` that cannot fit in the remaining input (at least 2 bytes per map entry, 1 byte per set element). Object or array keys decode to new equivalent objects, not the original references.

### 4.9 Typed arrays

```
typed-array = subtype:u8  byteLength:u32  bytes:byteLength
```

| Subtype | Type | Element width |
| --- | --- | --- |
| 0 | `Int8Array` | 1 |
| 1 | `Uint8Array` | 1 |
| 2 | `Uint8ClampedArray` | 1 |
| 3 | `Int16Array` | 2 |
| 4 | `Uint16Array` | 2 |
| 5 | `Int32Array` | 4 |
| 6 | `Uint32Array` | 4 |
| 7 | `Float32Array` | 4 |
| 8 | `Float64Array` | 8 |
| 9 | `BigInt64Array` | 8 |
| 10 | `BigUint64Array` | 8 |

Element bytes are always **little-endian**, regardless of host byte order. `byteLength` MUST be a multiple of the element width, and `byteLength / width` MUST NOT exceed 1,000,000. Views with a non-zero offset or a shared buffer are encoded as just their own bytes and decode as dense, zero-offset arrays of the same type. A decoder MUST reject a subtype above 10.

`ArrayBuffer`, `DataView`, `WeakMap`, `WeakSet`, and `WeakRef` have no tag. They are treated as ordinary object records and serialize any own enumerable string-keyed properties (normally they have none). Functions are not encodable.

## 5. Arrays

An array value (tag 6) begins with a one-byte **kind** that selects one of four layouts. The reference encoder chooses the layout by the rules in section 5.5; a decoder MUST accept all four for any array.

| Kind | Layout | Used for |
| --- | --- | --- |
| 0 | `count:u32` then `count` tagged elements | mixed, empty, nested, or special values |
| 1 | `header` `count:u32` then `count` payload-only rows | arrays of objects that share one shape |
| 2 | `count:u32` then `count` complete objects (each with its own header) | arrays of objects with differing shapes |
| 3 | `elem-type:u8` `count:u32` then packed elements | homogeneous bool, number, or string arrays |

A decoder MUST reject any other kind byte. It MUST accept kinds 0–3 subject to the structural constraints in this section. For all kinds `count` MUST NOT exceed 1,000,000. The decoder MUST validate a conservative minimum encoded size for each element/row against the remaining input before allocating the result array. Kind 1 with a non-zero count MUST declare at least one payload-bearing field (a field other than `null` or `undefined`); zero-payload rows are not a valid kind-1 representation.

### 5.1 Kind 0: tagged elements

Each element is `type-tag payload`, exactly as a typed value in a map or set. The empty array is `00 00 00 00 00`.

### 5.2 Kind 1: shared-header objects

A single `header` (section 3 grammar, terminated by `00`) is followed by the row count and then each row’s payload with no header and no per-row tag. All rows share the field names and types. The reference encoder uses this layout only when the header has at least one field and at least one field carries payload bytes. A non-empty kind-1 array with a header containing only `null`/`undefined` fields is invalid; the decoder rejects it even if unrelated bytes follow the array in its containing object.

### 5.3 Kind 2: independent objects

Each element is a full nested object (`header payload`). There are no per-element type tags.

### 5.4 Kind 3: packed primitives

`elem-type` is one of 1 (bool), 2 (i32), 3 (f64), or 4 (string); any other value MUST be rejected. Elements follow back-to-back in the payload form of that type (1 byte, 4 bytes, 8 bytes, or `str16`). A numeric array that contains any non-int32 value is packed as f64.

### 5.5 Encoder selection rules (reference implementation)

1. Empty array: kind 0.
2. All strings, all booleans, or all numbers: kind 3.
3. First element is a primitive or `null`, and every element is a primitive (not an object) of one compatible type no greater than string: kind 3. Mixed `null`, `undefined`, bigint, symbol, or any object value forces kind 0.
4. First element is an object record, not an array, `Date`, `Map`, `Set`, or typed array, and every element is such an object: kind 1 if all rows have identical key sequences and compatible types, otherwise kind 2.
5. Everything else: kind 0.

Sparse array holes are encoded as explicit `undefined` elements (tag 8). Nesting depth is bounded (section 8).

### 5.6 Worked example

`{ vals: [null, true, -2, 1.5, 'x', 2n] }`:

```
06 76 61 6c 73 00     field vals, type array
00                    end of header
00                    array kind 0
06 00 00 00           count = 6
07                    null
01 01                 bool true
02 fe ff ff ff        i32 -2
03 00 00 00 00 00 00 f8 3f   f64 1.5
04 01 00 78           string "x"
09 00 01 00 02        bigint 2n
```

## 6. Collection and array frames

A collection frame encodes a list of root objects for `encodeFastMany`. An array frame encodes a root array for `encode` / `encodeFast` (section 6.4) and shares the `00 FE` prefix and generic form with collection frames. The reference encoder emits three collection layouts. A decoder selects them by the first bytes of the input:

1. If the input starts with `00 fe 01`, it is the **shared-header/composite form** (6.2). The third byte is array kind `1`; this is byte-for-byte the same structure as a generic array body of kind 1, not a distinct frame prefix.
2. Otherwise, if it starts with `00 fe`, it is the **generic form** (6.3), whose array kind is `0` or `2`.
3. Otherwise it is the **flat form** (6.1).

The `00 fe` escape is unambiguous for frames emitted by the reference encoder: flat frames have a non-empty header, and the only empty-header collection emitted is the canonical empty collection `00 00 00 00 00`. A hypothetical flat frame with an empty header and a non-zero count is not a valid v1 frame.

### 6.1 Flat frame

```
flat-frame = header count:u32 *row-payload
```

One header, then the row count, then each row’s payload only. Used when rows share an identical key sequence and compatible types and no field is a composite type (object, array, map, or set). Example, `[{id:1,name:'A'},{id:2,name:'B'}]`:

```
02 69 64 00 04 6e 61 6d 65 00 00    header (id:i32, name:string)
02 00 00 00                          count = 2
01 00 00 00  01 00 41                row 1
02 00 00 00  01 00 42                row 2
```

The **empty collection** is the five bytes `00 00 00 00 00`: an empty header (`00`) and a zero count.

### 6.2 Composite frame

```
composite-frame = %x00 %xfe %x01 header count:u32 *row-payload
```

This is the kind-1 shared-header array layout with the leading `00 FE` collection escape. It is used when rows share a shape that includes composite fields. Row payloads decode with the same rules as nested objects (a composite field inside a row is parsed inline). The decoder's specialized composite-row path is an optimization only; the wire semantics are exactly those of a kind-1 array of object rows.

### 6.3 Generic frame

```
generic-frame = %x00 %xfe array
```

The two-byte prefix is followed by an array body (section 5). Kind 0 and kind 2 use this generic path. Kind 1 has the same bytes and semantics as the shared-header/composite form in 6.2, so it is dispatched through that specialized path. This form is used for rows that do not share one layout, rows with zero fields, or rows whose fields carry no payload (all `null` or `undefined`). A collection decoder (`decodeFastMany`) MUST verify that the result contains only non-null, non-array objects; kind 2 elements are parsed as object records directly, while kind 0 elements are checked after decoding.

The reference encoder never emits an empty-header flat frame with a non-zero count. The canonical empty collection is exactly `00 00 00 00 00`; therefore `00 FE` is reserved as the generic collection escape in valid v1 output.

### 6.4 Array frames

```
array-frame = %x00 %xfe array
```

An array frame encodes a root array produced by `encode` / `encodeFast`. Its bytes are identical to the generic collection frame form: the `00 FE` prefix followed by an array body using the selection rules in section 5.5 (kinds 0 to 3). The single-value decoders (`decode`, `decodeFast`) return any array body without the object-only restriction of collection decoders. A root array of objects is also a valid generic collection frame because its elements are objects; root arrays containing primitives are not valid `decodeFastMany` inputs.

Example: `[1, 2, 3]` encodes as `00 fe 03 02 03000000 01000000 02000000 03000000` (array frame prefix, kind 3 packed i32, element type i32, count 3, then the three i32 values).

## 7. Decoding and validation requirements

A conforming decoder MUST reject, with an error and without returning partial output, any frame that exhibits one of the following:

- Truncated input at any point (unterminated header or field name, missing length, short payload).
- Trailing bytes after the root value or after the last collection row.
- An unknown field type tag or element type tag, array kind, array element type, symbol kind, or typed-array subtype.
- A duplicate field name within one header, or more than 4,096 fields.
- Invalid UTF-8 in a field name or string value.
- A non-canonical boolean, bigint (bad sign, leading zero magnitude, sign without magnitude), or symbol.
- A typed-array byte length that is not a multiple of its element width, or an element count above 1,000,000.
- A collection count above 1,000,000, or one that cannot fit the conservative minimum encoded size check for its elements/rows.
- A non-empty kind-1 array whose shared header contains no payload-bearing field.
- Nesting deeper than the active depth limit.

A field named `__proto__` MUST be defined as an own data property on the decoded object, not assigned through the prototype setter. Inherited properties are never serialized.

## 8. Limits

### 8.1 Format limits (fixed)

| Quantity | Limit |
| --- | --- |
| Fields per object | 4,096 |
| Length-prefixed string value | 65,535 bytes (UTF-8) |
| BigInt magnitude | 65,535 bytes |
| Symbol description/key | 65,535 bytes (UTF-8) |
| Field name | NUL-terminated; no separate fixed byte-length field |
| Array / Map / Set / typed-array element count | 1,000,000 |
| Encode nesting depth | 512 |
| Decode nesting depth (hard cap) | 512 |

Exceeding an encode limit throws `RangeError` (depth, count, BigInt) or an error for strings. Cyclic structures exceed the depth cap and throw `RangeError`.

### 8.2 Caller-supplied encode limits

The public `encode` API accepts optional `options.limits` (`EncodeLimits`). When supplied, the reference API merges it with `defaultEncodeLimits`, validates the resulting values before encoding, and validates the produced frame against those bounds before returning. `encodeFast`, `encodeFastMany`, `decode`, `decodeFast`, and `decodeFastMany` do not accept caller limits.

| Limit | Default |
| --- | --- |
| `maxBytes` | 67,108,864 (64 MiB) |
| `maxDepth` | 128 |
| `maxCollectionLength` | 1,000,000 |
| `maxStringBytes` | 65,535 (max `str16` encoded byte length), per individual field name, string value, or symbol byte sequence |
| `maxFields` | 4,096 |

`maxStringBytes` is a per-item ceiling (up to 65,535 bytes), not a cumulative string budget. `maxBytes` is the total encoded-frame ceiling. Invalid limit values (including `maxStringBytes > 65,535`) throw `BinaryCodecError` before encoding. When no limits are supplied, the public API skips the limit check and applies the implementation's fixed format caps; it does not implicitly enforce the caller-limit defaults (including the 64 MiB `maxBytes` ceiling). `encode` rejects `omitFieldNames`.

## 9. Extensibility and versioning

The format has no in-band version. The v1 fixtures in section 10 are frozen: all future decoders MUST continue to decode them, and the reference encoder MUST continue to produce them byte-for-byte. V1 cannot be safely extended by changing the meaning of existing tags or frame prefixes. Any incompatible successor MUST use a distinct outer framing discriminator that cannot be mistaken for a valid v1 object or collection frame; the exact v2 envelope is intentionally outside this v1 specification. Reserved code points that a future revision MAY assign only under a new, explicitly versioned framing scheme:

- value type tags 15 to 255
- array kinds 4 to 255 and array element types other than 1 to 4
- symbol kinds 4 to 255 and typed-array subtypes 11 to 255
- collection-frame prefixes `00 fe xx` for `xx` other than the array kinds and `01` (array frames may use any array kind; collection frames are restricted to the object array layouts in section 6)

Any change that alters the bytes of an existing fixture is a breaking change and requires a new framing discriminator. A decoder MUST NOT guess a format version from payload contents or silently reinterpret a v1 tag.

## 10. Test vectors (v1)

These are the frozen fixtures from `tests/compatibility.spec.ts`.

**Object:** `{ id: 1, name: 'Ada', active: true }`

`02696400046e616d650001616374697665000001000000030041646101`

**Array:** `{ vals: [null, true, -2, 1.5, 'x', 2n] }`

`0676616c730000000600000007010102feffffff03000000000000f83f040100780900010002`

The collection vectors below are collection frames emitted by `encodeFastMany`:

**Collection:** `[{ id: 1, name: 'A' }, { id: 2, name: 'B' }]`

`02696400046e616d650000020000000100000001004102000000010042`

**Empty collection:** `[]`

`0000000000`

**Extended values:** `{ nil: null, undef: undefined, big: 12345678901234567890n, sym: Symbol.for('s'), date: new Date(0), map: new Map([['a', 1]]), set: new Set([2n]), typed: new Uint16Array([3, 4]) }`

`076e696c0008756e6465660009626967000a73796d000b64617465000c6d6170000d736574000e74797065640000000800ab54a98ceb1f0ad202010073000000000000000001000000040100610201000000010000000900010002040400000003000400`

Breakdown of the payload after the header:

| Field | Bytes |
| --- | --- |
| nil, undef | none |
| big | `00 0800 ab54a98ceb1f0ad2` |
| sym | `02 0100 73` |
| date | `00 00 00 00 00 00 00 00` |
| map | `01000000` then `04 0100 61` and `02 01000000` |
| set | `01000000` then `09 00 0100 02` |
| typed | `04` `04000000` `0300 0400` |

## 11. Security considerations

The decoder checks counts against fixed caps and conservative minimum encoded sizes before allocating collection results. In particular, a non-empty kind-1 array cannot use a zero-payload shared header to allocate rows. Producers can supply `maxBytes`, `maxDepth`, `maxCollectionLength`, `maxStringBytes`, and `maxFields` via `encode`'s `options.limits` (section 8.2). The `maxStringBytes` budget is per item, not cumulative. Cached header and decoder state in the reference implementation is bounded (256 entries each). Getters on source objects run during encoding in field order; the reference encoder isolates reentrant encoding and rejects type or prototype drift between its scan and write passes. It also rejects field-name collisions caused by UTF-8 replacement of lone surrogates, so it does not emit duplicate normalized header names.

## 12. Conformance clarifications

The following implementation details are normative for this v1 reference implementation:

1. **NUL and surrogate field names.** The encoder rejects `U+0000` in a field name. Lone UTF-16 surrogates are encoded as `U+FFFD`; if that normalization makes two distinct keys identical on the wire, encoding MUST fail. The decoder rejects duplicate decoded names.
2. **Non-canonical array layouts.** Decoders accept the defined array kinds subject to their structural constraints; they do not require an incoming array to use the exact layout the reference encoder would have selected. Kind 1 with a non-zero count MUST have at least one payload-bearing field. Kind 3 is limited to bool, i32, f64, and string elements.
3. **Depth accounting.** In the caller-limit frame check, an object-frame root or array-frame root starts at depth 0; each nested object, array, map, or set increments depth by one. A root array's elements are at depth 1; for a kind-1 object array the shared header is decoded as part of the array root and row field values are at depth 1. The unguarded decoder's hard cap counts decoded composite containers starting at 1, including the top-level object or array. Thus the caller-supplied `maxDepth` and the implementation hard cap use different origins; they are not numerically interchangeable.
4. **Empty nested arrays.** An empty array is kind 0. Kind-1 arrays with zero rows may be decoded, but the reference encoder does not select kind 1 for an empty array. Kind-1 arrays with one or more rows require at least one payload-bearing header field.
5. **Field-name and string budgets.** `maxStringBytes` is checked per field name, string value, or symbol description/key during the encode limits check. It is not a cumulative budget. The `str16` value and symbol encodings independently impose their 65,535-byte wire limits; NUL-terminated field names do not have a 16-bit length field.

These clarifications replace the earlier open questions; the v1 fixture bytes in section 10 remain unchanged.
