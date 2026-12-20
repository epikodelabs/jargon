export class BinaryCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinaryCodecError';
  }
}

// Field-header-per-message format:
//   header:  [type][utf8 name][0] ... [0]
//   payload: values in header order
// Type 0 terminates the field list, so every field type is non-zero.
const T_BOOL = 1;
const T_I32 = 2;
const T_F64 = 3;
const T_STR = 4;
const T_OBJECT = 5;
const T_ARRAY = 6;
const T_NULL = 7;
const T_UNDEFINED = 8;
const T_BIGINT = 9;
const T_SYMBOL = 10;
const T_DATE = 11;
const T_MAP = 12;
const T_SET = 13;
const T_TYPED_ARRAY = 14;
const MAX_TYPE_TAG = T_TYPED_ARRAY;
const MAX_BIGINT_BYTES = 0xffff;

const TYPED_ARRAY_WIDTHS = [1, 1, 1, 2, 2, 4, 4, 4, 8, 8, 8] as const;

function typedArraySubtype(value: unknown): number {
  if (value instanceof Int8Array) return 0;
  if (value instanceof Uint8Array) return 1;
  if (value instanceof Uint8ClampedArray) return 2;
  if (value instanceof Int16Array) return 3;
  if (value instanceof Uint16Array) return 4;
  if (value instanceof Int32Array) return 5;
  if (value instanceof Uint32Array) return 6;
  if (value instanceof Float32Array) return 7;
  if (value instanceof Float64Array) return 8;
  if (value instanceof BigInt64Array) return 9;
  if (value instanceof BigUint64Array) return 10;
  return -1;
}

function isTypedArrayValue(value: unknown): value is ArrayBufferView {
  return typedArraySubtype(value) >= 0;
}

function isCompositeType(type: number): boolean {
  return type === T_OBJECT || type === T_ARRAY || type === T_MAP || type === T_SET;
}

function isSpecialObject(value: unknown): boolean {
  return value instanceof Date || value instanceof Map || value instanceof Set || isTypedArrayValue(value);
}

const TYPED_ARRAY_CTORS: readonly (new (buffer: ArrayBuffer) => ArrayBufferView)[] = [
  Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
  Float32Array, Float64Array, BigInt64Array, BigUint64Array,
];

const WELL_KNOWN_SYMBOL_NAMES = [
  'asyncIterator', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll',
  'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables',
  'dispose', 'asyncDispose',
] as const;
const WELL_KNOWN_SYMBOLS: (symbol | undefined)[] = new Array<symbol | undefined>(WELL_KNOWN_SYMBOL_NAMES.length);
const WELL_KNOWN_SYMBOL_IDS = new Map<symbol, number>();
{
  const symCtor = Symbol as unknown as Record<string, unknown>;
  for (let i = 0; i < WELL_KNOWN_SYMBOL_NAMES.length; i++) {
    const sym = symCtor[WELL_KNOWN_SYMBOL_NAMES[i]!];
    if (typeof sym === 'symbol') {
      WELL_KNOWN_SYMBOL_IDS.set(sym, i);
      WELL_KNOWN_SYMBOLS[i] = sym;
    }
  }
}

const MAX_STRING_BYTES = 0xffff;
const MAX_CACHED_SHAPES = 256;
const MAX_CACHED_DECODERS = 256;
const MAX_CACHED_HEADERS = 256;
const MAX_FIELDS = 4096;
const MAX_COLLECTION_LENGTH = 1_000_000;
// Recursion guard for the unguarded fast paths: well below the JS stack limit
// (~4-6 interpreter frames per level, so 512 levels stays far from overflow)
// while leaving practical payload depths untouched.
const MAX_ENCODE_DEPTH = 512;
const MAX_DECODE_DEPTH = 512;
// Strings at or above this length are encoded via the native UTF-8 writer
// (Buffer.utf8Write / TextEncoder.encodeInto), which beats the per-char JS loop
// from roughly 20 UTF-16 code units upward (measured crossover: 16-32 chars).
const NATIVE_UTF8_MIN = 32;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Reusable 8-byte scratch for unaligned float64 decode without allocating a DataView per frame.
const f64Buf = new ArrayBuffer(8);
const f64Arr = new Float64Array(f64Buf);
const f64U8 = new Uint8Array(f64Buf);
const f64Dv = new DataView(f64Buf);
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// Optional Node Buffer view sharing state.buf's ArrayBuffer for fast long UTF-8 writes.
// state.buf itself always stays a plain Uint8Array so caller .slice() always copies.
interface NodeBufferView extends Uint8Array {
  utf8Write(str: string, offset?: number, length?: number): number;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
}
interface NodeBufferCtor {
  from(buffer: ArrayBufferLike, byteOffset?: number, byteLength?: number): NodeBufferView;
}
const nodeBufferCtor: NodeBufferCtor | null = (() => {
  const raw = (globalThis as { Buffer?: unknown }).Buffer;
  if (typeof raw !== 'function') return null;
  const ctor = raw as Partial<NodeBufferCtor>;
  if (typeof ctor.from !== 'function') return null;
  try {
    const probe = ctor.from(new ArrayBuffer(4));
    return typeof probe.utf8Write === 'function' ? (ctor as NodeBufferCtor) : null;
  } catch {
    return null;
  }
})();

// Scratch UTF-16 buffer for strict pure-JS short UTF-8 decoding (no TextDecoder/subarray overhead).
// Used for <= 32-byte strings, so at most 32 UTF-16 code units are produced.
const strU16 = new Uint16Array(32);
const fromCharCode = String.fromCharCode; // NOSONAR: validated ASCII/BMP code units; fromCodePoint is much slower here

function fromU16(buf: Uint16Array, n: number): string { // NOSONAR: unrolled hot path
  switch (n) { // NOSONAR: unrolled dispatch is faster than table/loop here
    case 0: return '';
    case 1: return fromCharCode(buf[0]!);
    case 2: return fromCharCode(buf[0]!, buf[1]!);
    case 3: return fromCharCode(buf[0]!, buf[1]!, buf[2]!);
    case 4: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!);
    case 5: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!);
    case 6: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!);
    case 7: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!);
    case 8: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!);
    case 9: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!);
    case 10: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!);
    case 11: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!);
    case 12: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!);
    case 13: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!);
    case 14: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!);
    case 15: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!);
    case 16: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!);
    case 17: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!);
    case 18: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!);
    case 19: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!);
    case 20: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!);
    case 21: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!);
    case 22: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!);
    case 23: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!);
    case 24: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!);
    case 25: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!);
    case 26: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!);
    case 27: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!);
    case 28: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!, buf[27]!);
    case 29: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!, buf[27]!, buf[28]!);
    case 30: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!, buf[27]!, buf[28]!, buf[29]!);
    case 31: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!, buf[27]!, buf[28]!, buf[29]!, buf[30]!);
    case 32: return fromCharCode(buf[0]!, buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!, buf[6]!, buf[7]!, buf[8]!, buf[9]!, buf[10]!, buf[11]!, buf[12]!, buf[13]!, buf[14]!, buf[15]!, buf[16]!, buf[17]!, buf[18]!, buf[19]!, buf[20]!, buf[21]!, buf[22]!, buf[23]!, buf[24]!, buf[25]!, buf[26]!, buf[27]!, buf[28]!, buf[29]!, buf[30]!, buf[31]!);
    default: {
      let out = '';
      for (let i = 0; i < n; i++) out += fromCharCode(buf[i]!);
      return out;
    }
  }
}

function readUtf8Slow(u8: Uint8Array, start: number, length: number): string { // NOSONAR: hot-path state machine
  const end = start + length;
  let p = start;
  let out = 0;
  while (p < end) {
    const b0 = u8[p++]!;
    if (b0 < 0x80) {
      strU16[out++] = b0;
    } else if (b0 < 0xe0) {
      if (b0 < 0xc2 || p >= end) { p = -1; break; }
      const b1 = u8[p++]!;
      if ((b1 & 0xc0) !== 0x80) { p = -1; break; }
      strU16[out++] = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    } else if (b0 < 0xf0) {
      if (p + 1 >= end) { p = -1; break; }
      const b1 = u8[p++]!;
      const b2 = u8[p++]!;
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b0 === 0xe0 && b1 < 0xa0) ||
        (b0 === 0xed && b1 >= 0xa0)
      ) {
        p = -1;
        break;
      }
      strU16[out++] = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    } else if (b0 <= 0xf4 && p + 2 < end) {
      const b1 = u8[p++]!;
      const b2 = u8[p++]!;
      const b3 = u8[p++]!;
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80 ||
        (b0 === 0xf0 && b1 < 0x90) ||
        (b0 === 0xf4 && b1 >= 0x90)
      ) {
        p = -1;
        break;
      }
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      strU16[out++] = 0xd800 | (cp >> 10);
      strU16[out++] = 0xdc00 | (cp & 0x3ff);
    } else {
      p = -1;
      break;
    }
  }
  if (p === end) return fromU16(strU16, out);
  return utf8Decoder.decode(u8.subarray(start, start + length));
}

function readStr(u8: Uint8Array, s: number, length: number): string { // NOSONAR: hot-path state machine
  if (length === 0) return '';
  if (length > 32) return utf8Decoder.decode(u8.subarray(s, s + length));
  switch (length) {
    case 1: {
      const c0 = u8[s]!;
      if (c0 < 0x80) return fromCharCode(c0);
      break;
    }
    case 2: {
      const c0 = u8[s]!, c1 = u8[s + 1]!;
      if (((c0 | c1) & 0x80) === 0) return fromCharCode(c0, c1);
      break;
    }
    case 3: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!;
      if (((c0 | c1 | c2) & 0x80) === 0) return fromCharCode(c0, c1, c2);
      break;
    }
    case 4: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!;
      if (((c0 | c1 | c2 | c3) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3);
      break;
    }
    case 5: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!;
      if (((c0 | c1 | c2 | c3 | c4) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4);
      break;
    }
    case 6: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!, c5 = u8[s + 5]!;
      if (((c0 | c1 | c2 | c3 | c4 | c5) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4, c5);
      break;
    }
    case 7: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!, c5 = u8[s + 5]!, c6 = u8[s + 6]!;
      if (((c0 | c1 | c2 | c3 | c4 | c5 | c6) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4, c5, c6);
      break;
    }
    case 8: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!, c5 = u8[s + 5]!, c6 = u8[s + 6]!, c7 = u8[s + 7]!;
      if (((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7);
      break;
    }
    case 9: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!, c5 = u8[s + 5]!, c6 = u8[s + 6]!, c7 = u8[s + 7]!, c8 = u8[s + 8]!;
      if (((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7 | c8) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8);
      break;
    }
    case 10: {
      const c0 = u8[s]!, c1 = u8[s + 1]!, c2 = u8[s + 2]!, c3 = u8[s + 3]!, c4 = u8[s + 4]!, c5 = u8[s + 5]!, c6 = u8[s + 6]!, c7 = u8[s + 7]!, c8 = u8[s + 8]!, c9 = u8[s + 9]!;
      if (((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7 | c8 | c9) & 0x80) === 0) return fromCharCode(c0, c1, c2, c3, c4, c5, c6, c7, c8, c9);
      break;
    }
    default:
      break;
  }
  return readUtf8Slow(u8, s, length);
}

interface EncodeState {
  buf: Uint8Array;
  ab: ArrayBuffer;
  dv: DataView;
  nbuf: NodeBufferView | null;
  pos: number;
  depth: number;
}

// Sized for typical payloads so steady-state encoding never reallocates (grow() still handles larger ones).
const initialBuffer = new Uint8Array(64 * 1024);
const state: EncodeState = {
  buf: initialBuffer,
  ab: initialBuffer.buffer,
  dv: new DataView(initialBuffer.buffer),
  nbuf: nodeBufferCtor !== null ? nodeBufferCtor.from(initialBuffer.buffer) : null,
  pos: 0,
  depth: 0,
};

// Prototype-pollution guard for the compiled encoders. The generated key checks
// compare for-in output against the expected own-key sequence, but for-in also
// walks enumerable prototype keys: one whose name matches a later expected key
// can silently FILL a missing own-key slot and pass the check, embedding an
// inherited value into the frame. An empty probe object costs one for-in walk
// per public encode call (zero iterations on a clean Object.prototype) and
// switches every compiled key check off while pollution is present; the cold
// paths stay correct because they filter with Object.hasOwn.
const pollutionProbe: Record<string, unknown> = {};
let protoDirty = true; // assume dirty until the first refresh (safe default)

const OBJ_PROTO = Object.prototype;

function refreshProtoDirty(): void {
  protoDirty = false;
  for (const _key in pollutionProbe) { // NOSONAR: allocation-free inherited-key presence probe
    protoDirty = true;
    break;
  }
}

type GeneratedEncoder = (value: Record<string, unknown>) => boolean;
type GeneratedManyEncoder = (rows: readonly Record<string, unknown>[]) => boolean;

interface Shape {
  readonly keys: readonly string[];
  readonly types: readonly number[];
  readonly header: Uint8Array;
  readonly composite: boolean;
  encode: GeneratedEncoder | null;
  encodeNested: GeneratedEncoder | null;
  encodeRow: GeneratedEncoder | null;
  /** Row encoder without the per-row key check; only for callers that just
   * validated every row's own-key sequence (writeArray homogeneous path). */
  encodeRowTrusted: GeneratedEncoder | null;
  encodeMany: GeneratedManyEncoder | null;
  encodeManyValidated: GeneratedManyEncoder | null;
  uses: number;
}

const shapeCache = new Map<string, Shape>();
// Two LRU slots let alternating frame shapes stay on compiled fast paths
// (a single slot thrashes back to the inline cold path every other frame).
let encSlotA: GeneratedEncoder | null = null;
let encSlotB: GeneratedEncoder | null = null;
let coldMissStreak = 0;
let lastNestedEncoder: GeneratedEncoder | null = null;

function setLastEncode(fn: GeneratedEncoder): void {
  if (encSlotA !== fn) {
    encSlotB = encSlotA;
    encSlotA = fn;
  }
}

function throwStrLen(): never {
  throw new RangeError('String exceeds uint16 byte length');
}

function throwTruncated(): never {
  throw new Error('Truncated payload');
}

function throwTrailing(): never {
  throw new Error('Unexpected trailing bytes');
}

function throwInvalidBool(): never {
  throw new Error('Invalid boolean value');
}

function throwInvalidBigInt(): never {
  throw new Error('Invalid BigInt value');
}

function throwInvalidSymbol(): never {
  throw new Error('Invalid symbol value');
}

function valueType(value: unknown): number { // NOSONAR: type dispatch hot path
  if (value === null) return T_NULL;
  const type = typeof value;
  if (type === 'number') {
    const n = value as number;
    return (n | 0) === n && (n !== 0 || 1 / n > 0) ? T_I32 : T_F64; // NOSONAR: int32 range test fast path
  }
  if (type === 'string') return T_STR;
  if (type === 'boolean') return T_BOOL;
  if (type === 'undefined') return T_UNDEFINED;
  if (type === 'bigint') return T_BIGINT;
  if (type === 'symbol') return T_SYMBOL;
  if (type === 'object') {
    if (Array.isArray(value)) return T_ARRAY;
    if (value instanceof Date) return T_DATE;
    if (value instanceof Map) return T_MAP;
    if (value instanceof Set) return T_SET;
    if (isTypedArrayValue(value)) return T_TYPED_ARRAY;
    return T_OBJECT;
  }
  throw new TypeError(`Unsupported value type: ${type}`);
}

function grow(written: number, required: number): void {
  let capacity = state.buf.byteLength * 2;
  while (capacity < required) capacity *= 2;
  const next = new Uint8Array(capacity);
  next.set(state.buf.subarray(0, written));
  state.buf = next;
  state.ab = next.buffer;
  state.dv = new DataView(next.buffer);
  state.nbuf = nodeBufferCtor !== null ? nodeBufferCtor.from(next.buffer) : null;
}

/** Encodes a string slice via Node Buffer.utf8Write (when available) or TextEncoder.encodeInto. */
function writeUtf8External(
  s: string, startChar: number, dst: Uint8Array, nbuf: NodeBufferView | null, q: number,
): number {
  const slice = startChar === 0 ? s : s.slice(startChar);
  if (nbuf !== null) return q + nbuf.utf8Write(slice, q);
  return q + utf8Encoder.encodeInto(slice, dst.subarray(q)).written;
}

/** Encodes the whole string natively; returns the UTF-8 byte length. Caller guarantees 3 * s.length of space. */
function writeUtf8All(s: string, dst: Uint8Array, nbuf: NodeBufferView | null, q: number): number {
  if (nbuf !== null) return nbuf.utf8Write(s, q);
  return utf8Encoder.encodeInto(s, dst.subarray(q)).written;
}

/** Length-prefixed string writer for long strings: native UTF-8 pass, no per-char JS loop.
 * Byte output is identical to the inline loop: valid scalars encode identically and lone
 * surrogates become U+FFFD on both paths (the old path delegated them to the same writer). */
function writeStrNative(s: string, p: number, tail: number): number {
  const len = s.length;
  let buf = state.buf;
  if (p + 2 + len * 3 + tail > buf.byteLength) {
    grow(p, p + 2 + len * 3 + tail);
    buf = state.buf;
  }
  const q = p + 2;
  const w = writeUtf8All(s, buf, state.nbuf, q);
  if (w > MAX_STRING_BYTES) throwStrLen();
  buf[p] = w & 0xff;
  buf[p + 1] = w >>> 8;
  return q + w;
}

/** Encodes s[i..] into dst starting at q (caller guarantees q + (s.length - i) * 3 <= dst.byteLength). */
function writeUtf8Inline(
  s: string, i: number, dst: Uint8Array, nbuf: NodeBufferView | null, q: number,
): number {
  const len = s.length;
  if (len - i < 48) {
    for (; i < len; i++) {
      const c = s.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
      if (c < 0x80) {
        dst[q++] = c;
      } else if (c < 0x800) {
        dst[q++] = 0xc0 | (c >> 6);
        dst[q++] = 0x80 | (c & 0x3f);
      } else if (c < 0xd800 || c > 0xdfff) {
        dst[q++] = 0xe0 | (c >> 12);
        dst[q++] = 0x80 | ((c >> 6) & 0x3f);
        dst[q++] = 0x80 | (c & 0x3f);
      } else {
        return writeUtf8External(s, i, dst, nbuf, q);
      }
    }
    return q;
  }
  return writeUtf8External(s, i, dst, nbuf, q);
}

const NATIVE_UTF8_NON_ASCII_MIN = 20;

/** Direct UTF-8 writer for short non-ASCII tails (< 20 chars). Matches TextEncoder output
 * exactly (valid BMP + surrogate pairs; lone surrogates become U+FFFD). */
function writeUtf8Direct(s: string, startChar: number, dst: Uint8Array, q: number): number { // NOSONAR: hot-path UTF-8 loop
  const len = s.length;
  for (let i = startChar; i < len; i++) {
    const c = s.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
    if (c < 0x80) {
      dst[q++] = c;
    } else if (c < 0x800) {
      dst[q++] = 0xc0 | (c >> 6);
      dst[q++] = 0x80 | (c & 0x3f);
    } else if (c < 0xd800 || c > 0xdfff) {
      dst[q++] = 0xe0 | (c >> 12);
      dst[q++] = 0x80 | ((c >> 6) & 0x3f);
      dst[q++] = 0x80 | (c & 0x3f);
    } else if (c <= 0xdbff && i + 1 < len) {
      const c2 = s.charCodeAt(i + 1); // NOSONAR: UTF-16 code-unit loop
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        i++;
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        dst[q++] = 0xf0 | (cp >> 18);
        dst[q++] = 0x80 | ((cp >> 12) & 0x3f);
        dst[q++] = 0x80 | ((cp >> 6) & 0x3f);
        dst[q++] = 0x80 | (cp & 0x3f);
      } else {
        dst[q++] = 0xef;
        dst[q++] = 0xbf;
        dst[q++] = 0xbd;
      }
    } else {
      dst[q++] = 0xef;
      dst[q++] = 0xbf;
      dst[q++] = 0xbd;
    }
  }
  return q;
}

/** Writes UTF-8 bytes after a non-ASCII code unit was seen at i into state.buf starting at q. */
function writeStrUtf8(s: string, i: number, p: number, q: number, tail: number): number {
  const len = s.length;
  const rem = len - i;
  if (rem >= NATIVE_UTF8_NON_ASCII_MIN && state.nbuf !== null) {
    let buf = state.buf;
    if (q + rem * 3 + tail > buf.byteLength) {
      grow(q, q + rem * 3 + tail);
      buf = state.buf;
    }
    const w = state.nbuf!.utf8Write(i === 0 ? s : s.slice(i), q);
    const written = (q - p - 2) + w;
    if (written > MAX_STRING_BYTES) throwStrLen();
    buf[p] = written & 0xff;
    buf[p + 1] = written >>> 8;
    return q + w;
  }
  let buf = state.buf;
  if (q + rem * 3 + tail > buf.byteLength) {
    grow(q, q + rem * 3 + tail);
    buf = state.buf;
  }
  q = writeUtf8Direct(s, i, buf, q);
  const written = q - p - 2;
  if (written > MAX_STRING_BYTES) throwStrLen();
  buf[p] = written & 0xff;
  buf[p + 1] = written >>> 8;
  return q;
}

/** Shared length-prefixed string writer used by compiled encoders (keeps bytecode compact for fast JIT tier-up). */
function writeStr(s: string, p: number, tail: number): number { // NOSONAR: hot-path UTF-8 writer
  const len = s.length;
  if (len >= NATIVE_UTF8_MIN) {
    if (len > MAX_STRING_BYTES) throwStrLen();
    return writeStrNative(s, p, tail);
  }
  let buf = state.buf;
  if (p + 2 + len + tail > buf.byteLength) {
    grow(p, p + 2 + len + tail);
    buf = state.buf;
  }
  let q = p + 2;
  let i = 0;
  for (; i < len; i++) {
    const c = s.charCodeAt(i); // NOSONAR: UTF-16 code-unit loop
    if (c >= 0x80) {
      return writeStrUtf8(s, i, p, q, tail);
    }
    buf[q++] = c;
  }
  buf[p] = len & 0xff;
  buf[p + 1] = len >>> 8;
  return q;
}

let headerScratch = new Uint8Array(256);

function writeHeaderBytes(dst: Uint8Array, keys: readonly string[], types: ArrayLike<number>, count: number): number {
  let p = 0;
  for (let i = 0; i < count; i++) {
    const key = keys[i]!;
    const len = key.length;
    dst[p++] = types[i]!;
    let j = 0;
    for (; j < len; j++) {
      const c = key.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
      if (c > 0x7f) break;
      dst[p++] = c;
    }
    if (j < len) p = writeUtf8Inline(key, j, dst, null, p);
    dst[p++] = 0;
  }
  dst[p++] = 0;
  return p;
}

function hasLoneSurrogateKey(key: string): boolean {
  for (let i = 0; i < key.length; i++) {
    const cp = key.codePointAt(i)!;
    if (cp > 0xffff) {
      i++;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) return true;
  }
  return false;
}

/** Mirrors UTF-8 encoding's lone-surrogate replacement with U+FFFD. */
function normalizeFieldName(key: string): string {
  let out: string | null = null;
  let last = 0;
  for (let i = 0; i < key.length; i++) {
    const cp = key.codePointAt(i)!;
    if (cp > 0xffff) {
      i++;
      continue;
    }
    if (cp < 0xd800 || cp > 0xdfff) continue;
    out = (out ?? '') + key.slice(last, i) + '\uFFFD';
    last = i + 1;
  }
  return out === null ? key : out + key.slice(last);
}

function assertUniqueNormalizedFieldNames(keys: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of keys) {
    const normalized = normalizeFieldName(key);
    if (seen.has(normalized)) {
      throw new TypeError('Duplicate field name after UTF-8 normalization');
    }
    seen.add(normalized);
  }
}

function validateFieldKeys(keys: readonly string[]): void {
  let hasSurrogateKey = false;
  for (const key of keys) {
    if (key.includes('\0')) throw new TypeError('Field names must not contain NUL');
    if (!hasSurrogateKey && hasLoneSurrogateKey(key)) hasSurrogateKey = true;
  }
  if (hasSurrogateKey) assertUniqueNormalizedFieldNames(keys);
}

function typesHaveComposite(types: readonly number[]): boolean {
  for (const type of types) {
    if (isCompositeType(type)) return true;
  }
  return false;
}

function shapeScratchSize(keys: readonly string[]): number {
  let worst = 1;
  for (const key of keys) worst += 2 + key.length * 3;
  return worst;
}

function buildShape(keys: readonly string[], types: readonly number[], prebuiltHeader?: Uint8Array): Shape {
  if (keys.length > MAX_FIELDS) throw new RangeError('Too many fields (maxFields)');
  validateFieldKeys(keys);
  const composite = typesHaveComposite(types);
  if (prebuiltHeader !== undefined) {
    return {
      keys: [...keys],
      types: [...types],
      header: prebuiltHeader,
      composite,
      encode: null,
      encodeNested: null,
      encodeRow: null,
      encodeRowTrusted: null,
      encodeMany: null,
      encodeManyValidated: null,
      uses: 0,
    };
  }
  const worst = shapeScratchSize(keys);
  if (worst > headerScratch.byteLength) {
    headerScratch = new Uint8Array(Math.max(worst, headerScratch.byteLength * 2));
  }
  const length = writeHeaderBytes(headerScratch, keys, types, keys.length);
  return {
    keys: [...keys],
    types: [...types],
    header: headerScratch.slice(0, length),
    composite,
    encode: null,
    encodeNested: null,
    encodeRow: null,
    encodeRowTrusted: null,
    encodeMany: null,
    encodeManyValidated: null,
    uses: 0,
  };
}

function shapeSignature(keys: readonly string[], types: readonly number[]): string {
  let signature = '';
  for (let i = 0; i < keys.length; i++) {
    signature += String.fromCodePoint(types[i]!) + keys[i]! + '\0';
  }
  return signature;
}

/** Promotes a just-used cache entry to most-recent position once the cache is at
 * capacity, turning the FIFO eviction order into true LRU (O(1) on Map). */
function touchCache<V>(cache: Map<string, V>, key: string, cap: number): void {
  if (cache.size >= cap && cache.has(key)) {
    const value = cache.get(key)!;
    cache.delete(key);
    cache.set(key, value);
  }
}

function getCachedShape(keys: readonly string[], types: readonly number[], prebuiltHeader?: Uint8Array): Shape {
  const sig = shapeSignature(keys, types);
  let shape = shapeCache.get(sig);
  if (shape === undefined) {
    shape = buildShape(keys, types, prebuiltHeader);
    if (shapeCache.size >= MAX_CACHED_SHAPES) {
      const oldest = shapeCache.keys().next().value;
      if (oldest !== undefined) shapeCache.delete(oldest);
    }
    shapeCache.set(sig, shape);
  } else {
    touchCache(shapeCache, sig, MAX_CACHED_SHAPES);
  }
  return shape;
}

function touchShape(shape: Shape): void {
  shape.uses++;
  if (shape.uses >= 2 && shape.encode === null) {
    shape.encode = compileEncoder(shape, false);
  }
  if (shape.encode !== null) {
    setLastEncode(shape.encode);
    coldMissStreak = 0;
  }
}

// Fixed-size direct-mapped hash tables keep the cold path allocation-free.
// Stored hashes always have bit 0 set so 0 unambiguously marks an empty slot.
const COLD_MASK = 2047;
const WARM_MASK = 511;
const coldHashes = new Int32Array(COLD_MASK + 1);
const warmHashes = new Int32Array(WARM_MASK + 1);
const warmShapes: (Shape | null)[] = new Array<Shape | null>(WARM_MASK + 1).fill(null);

function matchesHeaderBytes(u8: Uint8Array, length: number, header: Uint8Array): boolean {
  if (header.byteLength !== length) return false;
  for (let i = 0; i < length; i++) {
    if (u8[i] !== header[i]) return false;
  }
  return true;
}

function fieldKey(name: string): string {
  const backslash = String.fromCodePoint(92);
  return JSON.stringify(name)
    .split(String.fromCodePoint(0x2028)).join(backslash + 'u2028')
    .split(String.fromCodePoint(0x2029)).join(backslash + 'u2029');
}

function buildHeaderWriteCode(header: Uint8Array, relative = false): string {
  const len = header.byteLength;
  const off = relative ? 'p + ' : '';
  if (len > 128) return relative ? '  buf.set(header, p);' : '  buf.set(header, 0);';
  const lines: string[] = [];
  let i = 0;
  while (i + 4 <= len) {
    const word = (header[i]! | (header[i + 1]! << 8) | (header[i + 2]! << 16) | (header[i + 3]! << 24)) >>> 0;
    lines.push(`  dv.setUint32(${off}${i}, ${word}, true);`);
    i += 4;
  }
  if (i + 2 <= len) {
    const half = header[i]! | (header[i + 1]! << 8);
    lines.push(`  dv.setUint16(${off}${i}, ${half}, true);`);
    i += 2;
  }
  if (i < len) {
    lines.push(`  buf[${off}${i}] = ${header[i]!};`);
  }
  return lines.join('\n');
}

function buildKeyCheckCode(keys: readonly string[], indent: string): string {
  // Object.keys returns only own enumerable string keys in ES2015+ order, so it is
  // immune to prototype pollution and custom prototypes without extra proto checks.
  // In V8, unrolled string-literal comparisons avoid for-in dictionary-mode slow paths
  // and repeated property reads (so getters run only once during payload encoding).
  const n = keys.length;
  if (n === 0) {
    return `${indent}if (Object.keys(o).length !== 0) return false;`;
  }
  if (n <= 64) {
    const checks = keys.map((k, i) => `okys[${i}] !== ${fieldKey(k)}`).join(' || ');
    return `${indent}const okys = Object.keys(o);\n${indent}if (okys.length !== ${n} || ${checks}) return false;`;
  }
  return (
    `${indent}const okys = Object.keys(o);\n` +
    `${indent}if (okys.length !== ${n}) return false;\n` +
    `${indent}for (let ki = 0; ki < ${n}; ki++) if (okys[ki] !== keys[ki]) return false;`
  );
}

interface FieldCode {
  readonly code: string;
  readonly fixedBytes: number;
  readonly stringCount: number;
  readonly nestedSlots: number;
}

function minSizeForType(type: number): number {
  if (type === T_BOOL || type === T_OBJECT) return 1;
  if (type === T_I32) return 4;
  if (type === T_F64) return 8;
  if (type === T_ARRAY) return 5;
  if (type === T_BIGINT || type === T_SYMBOL) return 3;
  if (type === T_DATE) return 8;
  if (type === T_MAP || type === T_SET) return 4;
  if (type === T_TYPED_ARRAY) return 5;
  if (type === T_NULL || type === T_UNDEFINED) return 0;
  return 2;
}

function rowHasPayload(types: readonly number[]): boolean {
  for (const type of types) {
    if (type !== T_NULL && type !== T_UNDEFINED) return true;
  }
  return false;
}

function buildFieldCode(keys: readonly string[], types: readonly number[], validate: boolean): FieldCode { // NOSONAR: code generator inherently branches per type
  let fixedBytes = 0;
  let totalStrings = 0;
  let nestedSlots = 0;
  const n = types.length;
  const minBytes = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const t = types[i]!;
    if (t === T_STR) totalStrings++;
    minBytes[i] = minSizeForType(t);
  }
  const inlineAsciiStr = totalStrings <= 6;
  const tailMinBytes = new Array<number>(n);
  let runningMin = 0;
  for (let i = n - 1; i >= 0; i--) {
    tailMinBytes[i] = runningMin;
    runningMin += minBytes[i]!;
  }
  let seenComposite = false;
  const fields: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const type = types[i]!;
    const prop = `o[${fieldKey(keys[i]!)}]`;
    const ensureAfter = (need: number): string => seenComposite
      ? `  if (p + ${need} > buf.byteLength) { grow(p, p + ${need}); buf = state.buf; dv = state.dv; }\n`
      : '';
    if (type === T_BOOL) {
      fixedBytes += 1;
      fields[i] = validate
        ? `  v = ${prop};\n  if (typeof v !== "boolean") return false;\n${ensureAfter(1)}  buf[p++] = v ? 1 : 0;`
        : `${ensureAfter(1)}  buf[p++] = ${prop} ? 1 : 0;`;
    } else if (type === T_I32) {
      fixedBytes += 4;
      fields[i] = validate
        ? `  v = ${prop};\n  if (typeof v !== "number" || (v | 0) !== v || (v === 0 && 1 / v < 0)) return false;\n${ensureAfter(4)}  dv.setInt32(p, v, true); p += 4;`
        : `${ensureAfter(4)}  dv.setInt32(p, ${prop}, true); p += 4;`;
    } else if (type === T_F64) {
      fixedBytes += 8;
      fields[i] = validate
        ? `  v = ${prop};\n  if (typeof v !== "number") return false;\n${ensureAfter(8)}  dv.setFloat64(p, v, true); p += 8;`
        : `${ensureAfter(8)}  dv.setFloat64(p, ${prop}, true); p += 8;`;
    } else if (type === T_NULL) {
      fields[i] = validate ? `  v = ${prop};\n  if (v !== null) return false;` : '';
    } else if (type === T_UNDEFINED) {
      fields[i] = validate ? `  v = ${prop};\n  if (v !== undefined) return false;` : '';
    } else if (type === T_BIGINT) {
      fixedBytes += 3;
      const tail = seenComposite ? 0 : tailMinBytes[i]!;
      fields[i] = validate
        ? `  v = ${prop};\n  if (typeof v !== "bigint") return false;\n  state.pos = p;\n  writeBigInt(v, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`
        : `  state.pos = p;\n  writeBigInt(${prop}, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else if (type === T_SYMBOL) {
      fixedBytes += 3;
      const tail = seenComposite ? 0 : tailMinBytes[i]!;
      fields[i] = validate
        ? `  v = ${prop};\n  if (typeof v !== "symbol") return false;\n  state.pos = p;\n  writeSymbol(v, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`
        : `  state.pos = p;\n  writeSymbol(${prop}, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else if (type === T_DATE) {
      fixedBytes += 8;
      fields[i] = validate
        ? `  v = ${prop};\n  if (!(v instanceof Date)) return false;\n${ensureAfter(8)}  dv.setFloat64(p, Date.prototype.getTime.call(v), true); p += 8;`
        : `${ensureAfter(8)}  dv.setFloat64(p, Date.prototype.getTime.call(${prop}), true); p += 8;`;
    } else if (type === T_MAP) {
      fixedBytes += 4;
      seenComposite = true;
      fields[i] = validate
        ? `  v = ${prop};\n  if (!(v instanceof Map)) return false;\n  state.pos = p;\n  writeMap(v);\n  buf = state.buf; dv = state.dv; p = state.pos;`
        : `  state.pos = p;\n  writeMap(${prop});\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else if (type === T_SET) {
      fixedBytes += 4;
      seenComposite = true;
      fields[i] = validate
        ? `  v = ${prop};\n  if (!(v instanceof Set)) return false;\n  state.pos = p;\n  writeSet(v);\n  buf = state.buf; dv = state.dv; p = state.pos;`
        : `  state.pos = p;\n  writeSet(${prop});\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else if (type === T_TYPED_ARRAY) {
      fixedBytes += 5;
      const tail = seenComposite ? 0 : tailMinBytes[i]!;
      fields[i] = validate
        ? `  v = ${prop};\n  if (!isTypedArray(v)) return false;\n  state.pos = p;\n  writeTypedArray(v, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`
        : `  state.pos = p;\n  writeTypedArray(${prop}, ${tail});\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else if (type === T_OBJECT) {
      fixedBytes += 1;
      seenComposite = true;
      const slot = nestedSlots++;
      fields[i] = `  v = ${prop};
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  state.pos = p;
  if (ne${slot} !== null) {
    const np = getProto(v);
    if (np === objProto || np === null) {
      if (ne${slot}(v)) {
        if (getProto(v) !== np) throw new TypeError('Object prototype changed during encoding');
        buf = state.buf; dv = state.dv; p = state.pos;
      } else {
        if (getProto(v) !== np) throw new TypeError('Object prototype changed during encoding');
        state.pos = p;
        writeObjectFast(v);
        ne${slot} = getLastNestedEnc();
        buf = state.buf; dv = state.dv; p = state.pos;
      }
    } else {
      state.pos = p;
      writeObjectFast(v);
      ne${slot} = getLastNestedEnc();
      buf = state.buf; dv = state.dv; p = state.pos;
    }
  } else {
    writeObjectFast(v);
    ne${slot} = getLastNestedEnc();
    buf = state.buf; dv = state.dv; p = state.pos;
  }`;
    } else if (type === T_ARRAY) {
      fixedBytes += 5;
      seenComposite = true;
      fields[i] = `  v = ${prop};\n  if (!Array.isArray(v)) return false;\n  state.pos = p;\n  writeArray(v);\n  buf = state.buf; dv = state.dv; p = state.pos;`;
    } else {
      const tail = seenComposite ? 0 : tailMinBytes[i]!;
      const guard = validate ? `  if (typeof v !== "string") return false;\n` : '';
      if (inlineAsciiStr) {
        fields[i] = `  v = ${prop};\n${guard}` +
          `  { const sl = v.length; if (sl >= ${NATIVE_UTF8_MIN}) { p = writeStrNative(v, p, ${tail}); buf = state.buf; dv = state.dv; }` +
          ` else { if (p + 2 + sl + ${tail} > buf.byteLength) { grow(p, p + 2 + sl + ${tail}); buf = state.buf; dv = state.dv; }` +
          ` let q = p + 2, j = 0; for (; j < sl; j++) { const c = v.charCodeAt(j); if (c >= 0x80) break; buf[q++] = c; }` +
          ` if (j === sl) { buf[p] = sl; buf[p + 1] = 0; p = q; } else { p = writeStrUtf8(v, j, p, q, ${tail}); buf = state.buf; dv = state.dv; } } }`;
      } else {
        fields[i] = `  v = ${prop};\n${guard}  p = writeStr(v, p, ${tail});\n  buf = state.buf; dv = state.dv;`;
      }
    }
  }
  return { code: fields.join('\n'), fixedBytes, stringCount: totalStrings, nestedSlots };
}

function nestedSlotDecls(count: number): string {
  if (count === 0) return '';
  const lines: string[] = [];
  for (let i = 0; i < count; i++) lines.push(`let ne${i} = null;`);
  return lines.join('\n') + '\n';
}

function throwMaxEncodeDepth(): never {
  throw new RangeError('Maximum encode depth exceeded');
}

function compileEncoder(shape: Shape, nested = false): GeneratedEncoder | null {
  const { keys, types, header } = shape;
  const { code: rawFields, fixedBytes, stringCount, nestedSlots } = buildFieldCode(keys, types, true);
  const trackDepth = nested;
  const fields = trackDepth ? rawFields.replaceAll('return false;', 'return (state.depth--, false);') : rawFields;
  const minTotal = header.byteLength + fixedBytes + stringCount * 2;
  const keyCheck = buildKeyCheckCode(keys, '  ');
  const depthGuard = trackDepth ? `  if (state.depth >= ${MAX_ENCODE_DEPTH}) throwMaxEncodeDepth();\n  state.depth++;\n` : '';
  const depthExit = trackDepth ? '  state.depth--;\n' : '';
  const headerWrite = buildHeaderWriteCode(header, nested);
  const startInit = nested
    ? `  let p = state.pos;\n  if (p + ${minTotal} > buf.byteLength) { grow(p, p + ${minTotal}); buf = state.buf; dv = state.dv; }\n${headerWrite}\n  p += ${header.byteLength};`
    : `  if (${minTotal} > buf.byteLength) { grow(0, ${minTotal}); buf = state.buf; dv = state.dv; }\n${headerWrite}\n  let p = ${header.byteLength};`;
  const source = `"use strict";
${nestedSlotDecls(nestedSlots)}return function encode(o) {
${keyCheck}
${depthGuard}  let buf = state.buf;
  let dv = state.dv;
${startInit}
  let v;
${fields}
  state.pos = p;
${depthExit}  return true;
};`;
  try {
    return new Function( // NOSONAR: field names are escaped
      'state', 'grow', 'writeStr', 'writeStrNative', 'writeStrUtf8', 'writeBigInt', 'writeSymbol',
      'writeMap', 'writeSet', 'writeTypedArray', 'isTypedArray', 'header', 'keys',
      'writeObjectFast', 'writeArray', 'getProto', 'objProto', 'getLastNestedEnc', 'throwMaxEncodeDepth', source,
    )( // NOSONAR: field names are escaped
      state, grow, writeStr, writeStrNative, writeStrUtf8, writeBigInt, writeSymbol,
      writeMap, writeSet, writeTypedArray, isTypedArrayValue, header, keys,
      writeObjectFast, writeArray, Object.getPrototypeOf, OBJ_PROTO, getLastNestedEnc, throwMaxEncodeDepth,
    ) as GeneratedEncoder;
  } catch {
    return null;
  }
}

/** Payload-only encoder for rows of a homogeneous object array (header written once per array). */
function compileRowEncoder(shape: Shape, skipKeyCheck = false): GeneratedEncoder | null {
  const { keys, types } = shape;
  const { code: fields, fixedBytes, stringCount, nestedSlots } = buildFieldCode(keys, types, true);
  const minRow = fixedBytes + stringCount * 2;
  const keyCheck = skipKeyCheck ? '' : buildKeyCheckCode(keys, '  ');
  const source = `"use strict";
${nestedSlotDecls(nestedSlots)}return function encodeRow(o) {
${keyCheck}
  let buf = state.buf;
  let dv = state.dv;
  let p = state.pos;
  if (${minRow} > 0 && p + ${minRow} > buf.byteLength) { grow(p, p + ${minRow}); buf = state.buf; dv = state.dv; }
  let v;
${fields}
  state.pos = p;
  return true;
};`;
  try {
    return new Function( // NOSONAR: field names are escaped
      'state', 'grow', 'writeStr', 'writeStrNative', 'writeStrUtf8', 'writeBigInt', 'writeSymbol',
      'writeMap', 'writeSet', 'writeTypedArray', 'isTypedArray', 'header', 'keys',
      'writeObjectFast', 'writeArray', 'getProto', 'objProto', 'getLastNestedEnc', source,
    )( // NOSONAR: field names are escaped
      state, grow, writeStr, writeStrNative, writeStrUtf8, writeBigInt, writeSymbol,
      writeMap, writeSet, writeTypedArray, isTypedArrayValue, shape.header, keys,
      writeObjectFast, writeArray, Object.getPrototypeOf, OBJ_PROTO, getLastNestedEnc,
    ) as GeneratedEncoder;
  } catch {
    return null;
  }
}

function compileManyEncoder(shape: Shape, validate: boolean): GeneratedManyEncoder | null {
  const { keys, types, header, composite } = shape;
  // Field-level validation is always emitted: a row getter can drift between
  // inferManyShape()'s scan and this write, and unvalidated fixed-size writes
  // would silently embed wrong bytes. The validate=false variant only skips the
  // per-row key/proto walk and the pollution probe, which inferManyShape() already
  // covered; its caller still has to reset state.pos when it returns false.
  const { code: fields, fixedBytes, stringCount, nestedSlots } = buildFieldCode(keys, types, true);
  const prefixOffset = composite ? 3 : 0;
  const base = prefixOffset + header.byteLength + 4;
  const minRow = fixedBytes + stringCount * 2;
  const headerWrite = buildHeaderWriteCode(header, composite);
  const compositePrefix = composite
    ? `  buf[0] = 0; buf[1] = 0xfe; buf[2] = 1;\n  let p = 3;\n${headerWrite}\n  dv.setUint32(${3 + header.byteLength}, count, true);\n  p = ${base};`
    : `${headerWrite}\n  dv.setUint32(${header.byteLength}, count, true);\n  let p = ${base};`;
  const rowGuard = validate
    ? `    if (o === null || typeof o !== "object" || Array.isArray(o)) return false;\n${buildKeyCheckCode(keys, '    ')}`
    : '';
  const source = `"use strict";
${nestedSlotDecls(nestedSlots)}return function encodeMany(rows) {
  const count = rows.length;
  let buf = state.buf;
  let dv = state.dv;
  if (${base} > buf.byteLength) { grow(0, ${base}); buf = state.buf; dv = state.dv; }
${compositePrefix}
  let v;
  for (let r = 0; r < count; r++) {
    const o = rows[r];
${rowGuard}
    if (${minRow} > 0 && p + ${minRow} > buf.byteLength) { grow(p, p + ${minRow}); buf = state.buf; dv = state.dv; }
${fields}
  }
  state.pos = p;
  return true;
};`;
  try {
    return new Function( // NOSONAR: field names are escaped
      'state', 'grow', 'writeStr', 'writeStrNative', 'writeStrUtf8', 'writeBigInt', 'writeSymbol',
      'writeMap', 'writeSet', 'writeTypedArray', 'isTypedArray', 'header', 'keys',
      'writeObjectFast', 'writeArray', 'getProto', 'objProto', 'getLastNestedEnc', source,
    )( // NOSONAR: field names are escaped
      state, grow, writeStr, writeStrNative, writeStrUtf8, writeBigInt, writeSymbol,
      writeMap, writeSet, writeTypedArray, isTypedArrayValue, header, keys,
      writeObjectFast, writeArray, Object.getPrototypeOf, OBJ_PROTO, getLastNestedEnc,
    ) as GeneratedManyEncoder;
  } catch {
    return null;
  }
}

function ensure(extra: number): void {
  const needed = state.pos + extra;
  if (needed <= state.buf.byteLength) return;
  grow(state.pos, needed);
}

function writeRaw(bytes: Uint8Array): void {
  ensure(bytes.byteLength);
  state.buf.set(bytes, state.pos);
  state.pos += bytes.byteLength;
}

function writeStringValue(s: string): void {
  state.pos = writeStr(s, state.pos, 0);
}

function hexNibble(code: number): number {
  return code <= 57 ? code - 48 : code - 87;
}

function writeBigInt(value: bigint, tail = 0): void {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  if (magnitude === 0n) {
    ensure(3 + tail);
    const p = state.pos;
    const buf = state.buf;
    buf[p] = 0;
    buf[p + 1] = 0;
    buf[p + 2] = 0;
    state.pos = p + 3;
    return;
  }
  const hex = magnitude.toString(16);
  const hexLen = hex.length;
  const byteLength = (hexLen + 1) >> 1;
  if (byteLength > MAX_BIGINT_BYTES) throw new RangeError('BigInt exceeds uint16 byte length');
  ensure(3 + byteLength + tail);
  const buf = state.buf;
  let p = state.pos;
  buf[p++] = negative ? 1 : 0;
  buf[p++] = byteLength & 0xff;
  buf[p++] = byteLength >>> 8;
  let i = 0;
  if ((hexLen & 1) !== 0) {
    buf[p++] = hexNibble(hex.charCodeAt(0)); // NOSONAR: hex digits are ASCII
    i = 1;
  }
  for (; i < hexLen; i += 2) {
    buf[p++] = (hexNibble(hex.charCodeAt(i)) << 4) | hexNibble(hex.charCodeAt(i + 1)); // NOSONAR: hex digits are ASCII
  }
  state.pos = p;
}

function writeSymbol(value: symbol, tail = 0): void {
  const p = state.pos;
  const wellKnown = WELL_KNOWN_SYMBOL_IDS.get(value);
  if (wellKnown !== undefined) {
    ensure(4 + tail);
    const buf = state.buf;
    buf[p] = 3;
    buf[p + 1] = 1;
    buf[p + 2] = 0;
    buf[p + 3] = wellKnown;
    state.pos = p + 4;
    return;
  }
  const key = Symbol.keyFor(value);
  if (key !== undefined) {
    const end = writeStr(key, p + 1, tail);
    state.buf[p] = 2;
    state.pos = end;
    return;
  }
  const description = value.description;
  if (description === undefined) {
    ensure(3 + tail);
    const buf = state.buf;
    buf[p] = 1;
    buf[p + 1] = 0;
    buf[p + 2] = 0;
    state.pos = p + 3;
    return;
  }
  const end = writeStr(description, p + 1, tail);
  state.buf[p] = 0;
  state.pos = end;
}

function writeDate(value: Date): void {
  ensure(8);
  state.dv.setFloat64(state.pos, Date.prototype.getTime.call(value), true);
  state.pos += 8;
}

function writeTypedValue(value: unknown): void {
  const type = valueType(value);
  ensure(1);
  state.buf[state.pos++] = type;
  writeValueRaw(value, type);
}

function writeMap(value: Map<unknown, unknown>): void {
  const count = value.size;
  if (count > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  const parentDepth = state.depth;
  if (parentDepth >= MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
  state.depth = parentDepth + 1;
  ensure(4);
  state.dv.setUint32(state.pos, count, true);
  state.pos += 4;
  for (const [key, item] of value) {
    writeTypedValue(key);
    writeTypedValue(item);
  }
  state.depth = parentDepth;
}

function writeSet(value: Set<unknown>): void {
  const count = value.size;
  if (count > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  const parentDepth = state.depth;
  if (parentDepth >= MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
  state.depth = parentDepth + 1;
  ensure(4);
  state.dv.setUint32(state.pos, count, true);
  state.pos += 4;
  for (const item of value) writeTypedValue(item);
  state.depth = parentDepth;
}

function writeTypedArray(value: ArrayBufferView, tail = 0): void {
  const subtype = typedArraySubtype(value);
  if (subtype < 0) throw new TypeError('Expected a typed array');
  const width = TYPED_ARRAY_WIDTHS[subtype]!;
  const byteLength = value.byteLength;
  if (byteLength % width !== 0) throw new TypeError('Invalid typed array byte length');
  if (byteLength / width > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  if (byteLength > 0xffffffff) throw new RangeError('Typed array exceeds uint32 byte length');
  ensure(5 + byteLength + tail);
  let p = state.pos;
  const buf = state.buf;
  buf[p++] = subtype;
  buf[p++] = byteLength & 0xff;
  buf[p++] = (byteLength >>> 8) & 0xff;
  buf[p++] = (byteLength >>> 16) & 0xff;
  buf[p++] = (byteLength >>> 24) & 0xff;
  const src = new Uint8Array(value.buffer, value.byteOffset, byteLength);
  if (IS_LITTLE_ENDIAN || width === 1) {
    buf.set(src, p);
  } else {
    for (let i = 0; i < byteLength; i += width) {
      for (let j = 0; j < width; j++) buf[p + i + j] = src[i + width - 1 - j]!;
    }
  }
  state.pos = p + byteLength;
}

function inferObjectFields(value: Record<string, unknown>): { keys: string[]; types: number[] } {
  const keys: string[] = [];
  const types: number[] = [];
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    keys.push(key);
    types.push(valueType(value[key]));
  }
  return { keys, types };
}

function writeObjectPayload(value: Record<string, unknown>, keys: readonly string[], types: readonly number[]): void {
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (!Object.hasOwn(value, key)) throw new TypeError('Value changed between field scan and write');
    const v = value[key];
    const expected = types[i]!;
    // The generic paths read each property twice (field scan, then write). If a
    // getter returns a different value on the second read, refuse to emit a frame
    // whose type tag and payload disagree instead of writing silently wrong data.
    const actual = valueType(v);
    if (actual !== expected && !(expected === T_F64 && actual === T_I32)) {
      throw new TypeError('Value changed between field scan and write');
    }
    writeValueRaw(v, expected);
  }
}

// Compiled nested-object encoders validate their input, so any number of them can be
// tried safely; a small round-robin set keeps alternating nested shapes off the slow path.
const NESTED_ENC_SLOTS = 12;
const nestedEncSlots: (GeneratedEncoder | null)[] = new Array<GeneratedEncoder | null>(NESTED_ENC_SLOTS).fill(null);
let nestedEncCursor = 0;

function getLastNestedEnc(): GeneratedEncoder | null {
  return lastNestedEncoder;
}

function writeObjectFastInner(value: Record<string, unknown>): void { // NOSONAR: hot-path nested cache
  const proto = Object.getPrototypeOf(value);
  if (proto === OBJ_PROTO || proto === null) {
    for (let i = 0; i < NESTED_ENC_SLOTS; i++) {
      const fn = nestedEncSlots[i]!;
      const start = state.pos;
      const savedDepth = state.depth;
      let matched = false;
      state.depth = savedDepth - 1;
      try {
        matched = fn?.(value) === true;
      } finally {
        state.depth = savedDepth;
      }
      if (matched) {
        if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
        lastNestedEncoder = fn;
        return;
      }
      // A failed slot attempt may have written a partial header/values prefix;
      // rewind so the next attempt or the generic fallback rewrites this range.
      state.pos = start;
    }
  }
  const fields = inferObjectFields(value);
  const shape = getCachedShape(fields.keys, fields.types);
  shape.uses++;
  if (shape.uses >= 2 && shape.encodeNested === null) {
    shape.encodeNested = compileEncoder(shape, true);
  }
  if (shape.encodeNested !== null && !nestedEncSlots.includes(shape.encodeNested)) {
    nestedEncSlots[nestedEncCursor] = shape.encodeNested;
    nestedEncCursor = (nestedEncCursor + 1) % NESTED_ENC_SLOTS;
  }
  lastNestedEncoder = shape.encodeNested;
  writeRaw(shape.header);
  writeObjectPayload(value, fields.keys, fields.types);
  if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
}

function writeObjectFast(value: Record<string, unknown>): void {
  const parentDepth = state.depth;
  if (parentDepth >= MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
  state.depth = parentDepth + 1;
  writeObjectFastInner(value);
  state.depth = parentDepth;
}

function writeObject(value: Record<string, unknown>): void {
  writeObjectFast(value);
}

let arrShapeA: Shape | null = null;
let arrShapeB: Shape | null = null;

function tryNestedManyShape(shape: Shape | null, rows: readonly unknown[]): boolean {
  if (shape === null || !rowHasPayload(shape.types)) return false;
  const rowFn = shape.encodeRow ??= compileRowEncoder(shape, false);
  if (rowFn === null) return false;
  const len = rows.length;
  const first = rows[0];
  if (first === null || typeof first !== 'object' || Array.isArray(first) || isSpecialObject(first)) return false;
  const startPos = state.pos;
  const hdr = shape.header;
  const hdrLen = hdr.byteLength;
  ensure(1 + hdrLen + 4);
  const buf = state.buf;
  buf[startPos] = 1;
  if (hdrLen <= 64) {
    for (let i = 0; i < hdrLen; i++) buf[startPos + 1 + i] = hdr[i]!;
  } else {
    buf.set(hdr, startPos + 1);
  }
  state.dv.setUint32(startPos + 1 + hdrLen, len, true);
  state.pos = startPos + 1 + hdrLen + 4;
  const rowDepth = state.depth + 1;
  if (rowDepth > MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
  state.depth = rowDepth;
  for (let i = 0; i < len; i++) {
    const row = rows[i];
    if (row === null || typeof row !== 'object' || Array.isArray(row) || isSpecialObject(row) || !rowFn(row as Record<string, unknown>)) {
      state.depth = rowDepth - 1;
      state.pos = startPos;
      return false;
    }
  }
  state.depth = rowDepth - 1;
  return true;
}

function writeArrayInner(value: readonly unknown[]): void { // NOSONAR: hot-path state machine
  const len = value.length;
  if (len > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  if (len > 0) {
    const first = value[0];
    if (typeof first === 'string') {
      let allStr = true;
      for (let i = 1; i < len; i++) {
        if (typeof value[i] !== 'string') { allStr = false; break; }
      }
      if (allStr) {
        ensure(6);
        let pos = state.pos;
        state.buf[pos] = 3;
        state.buf[pos + 1] = T_STR;
        state.dv.setUint32(pos + 2, len, true);
        pos += 6;
        for (let i = 0; i < len; i++) pos = writeStr(value[i] as string, pos, 0);
        state.pos = pos;
        return;
      }
    } else if (typeof first === 'number') {
      let commonType = (first | 0) === first && (first !== 0 || 1 / first > 0) ? T_I32 : T_F64; // NOSONAR: int32 fast path
      let allNum = true;
      for (let i = 1; i < len; i++) {
        const item = value[i];
        if (typeof item !== 'number') { allNum = false; break; }
        if (commonType === T_I32 && !((item | 0) === item && (item !== 0 || 1 / item > 0))) { // NOSONAR: int32 fast path
          commonType = T_F64;
        }
      }
      if (allNum) {
        const payloadBytes = commonType === T_I32 ? len * 4 : len * 8;
        ensure(6 + payloadBytes);
        let pos = state.pos;
        const buf = state.buf;
        const dv = state.dv;
        buf[pos] = 3;
        buf[pos + 1] = commonType;
        dv.setUint32(pos + 2, len, true);
        pos += 6;
        if (commonType === T_I32) {
          for (let i = 0; i < len; i++, pos += 4) dv.setInt32(pos, value[i] as number, true);
        } else {
          for (let i = 0; i < len; i++, pos += 8) dv.setFloat64(pos, value[i] as number, true);
        }
        state.pos = pos;
        return;
      }
    } else if (typeof first === 'boolean') {
      let allBool = true;
      for (let i = 1; i < len; i++) {
        if (typeof value[i] !== 'boolean') { allBool = false; break; }
      }
      if (allBool) {
        ensure(6 + len);
        let pos = state.pos;
        const buf = state.buf;
        buf[pos] = 3;
        buf[pos + 1] = T_BOOL;
        state.dv.setUint32(pos + 2, len, true);
        pos += 6;
        for (let i = 0; i < len; i++) buf[pos++] = (value[i] as boolean) ? 1 : 0;
        state.pos = pos;
        return;
      }
    }
    if (first === null || typeof first !== 'object') {
      let commonType = valueType(first);
      let allPrimitives = true;
      let compatible = true;
      for (let i = 1; i < len; i++) {
        const item = value[i];
        if (item !== null && typeof item === 'object') {
          allPrimitives = false;
          break;
        }
        const itemType = valueType(item);
        if (compatible && itemType !== commonType) {
          if ((itemType === T_I32 || itemType === T_F64) && (commonType === T_I32 || commonType === T_F64)) {
            commonType = T_F64;
          } else {
            compatible = false;
          }
        }
      }
      if (allPrimitives && compatible && commonType <= T_STR) {
        ensure(6);
        state.buf[state.pos++] = 3;
        state.buf[state.pos++] = commonType;
        state.dv.setUint32(state.pos, len, true);
        state.pos += 4;
        if (commonType === T_STR) {
          let p = state.pos;
          for (let i = 0; i < len; i++) p = writeStr(value[i] as string, p, 0);
          state.pos = p;
          return;
        }
        for (let i = 0; i < len; i++) writeValueRaw(value[i], commonType);
        return;
      }
    } else if (!Array.isArray(first) && !isSpecialObject(first)) {
      if (tryNestedManyShape(arrShapeA, value)) return;
      if (arrShapeB !== arrShapeA && tryNestedManyShape(arrShapeB, value)) {
        const tmp = arrShapeA;
        arrShapeA = arrShapeB;
        arrShapeB = tmp;
        return;
      }
      let allObjects = true;
      for (let i = 1; i < len; i++) {
        const item = value[i];
        if (item === null || typeof item !== 'object' || Array.isArray(item) || isSpecialObject(item)) {
          allObjects = false;
          break;
        }
      }
      if (allObjects) {
        const firstFields = inferObjectFields(first as Record<string, unknown>);
        const keys = firstFields.keys;
        const kLen = keys.length;
        const types = firstFields.types;
        let homogeneous = true;
        for (let i = 1; i < len; i++) {
          const row = value[i] as Record<string, unknown>;
          let j = 0;
          for (const key in row) {
            if (!Object.hasOwn(row, key)) continue;
            if (j >= kLen || key !== keys[j]) { homogeneous = false; break; }
            const rt = valueType(row[key]);
            const ct = types[j]!;
            if (rt !== ct) {
              if ((ct === T_I32 || ct === T_F64) && (rt === T_I32 || rt === T_F64)) {
                types[j] = T_F64;
              } else {
                homogeneous = false;
                break;
              }
            }
            j++;
          }
          if (!homogeneous || j !== kLen) { homogeneous = false; break; }
        }
      if (homogeneous && kLen > 0 && rowHasPayload(types)) {
        ensure(1);
        state.buf[state.pos++] = 1;
        const shape = getCachedShape(keys, types);
        if (arrShapeA !== shape) {
          arrShapeB = arrShapeA;
          arrShapeA = shape;
        }
        writeRaw(shape.header);
        ensure(4);
        state.dv.setUint32(state.pos, len, true);
        state.pos += 4;
        shape.uses++;
        const rowDepth = state.depth + 1;
        if (rowDepth > MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
        state.depth = rowDepth;
        // Classification above already own-key-validated every row, so this call
        // site uses the trusted row encoder without the redundant key check.
        if (shape.uses >= 2 && shape.encodeRowTrusted === null) shape.encodeRowTrusted = compileRowEncoder(shape, true);
        const rowFn = shape.encodeRowTrusted;
        if (rowFn !== null) {
          for (let i = 0; i < len; i++) {
            const row = value[i] as Record<string, unknown>;
            const rowStart = state.pos;
            if (!rowFn(row)) {
              // A failed row encoder may have written a partial field prefix;
              // rewind so the generic re-write starts at the row's true offset.
              state.pos = rowStart;
              writeObjectPayload(row, keys, types); // shape drift: generic re-write from the row's start
            }
          }
        } else {
          for (let i = 0; i < len; i++) writeObjectPayload(value[i] as Record<string, unknown>, keys, types);
        }
        state.depth = rowDepth - 1;
        return;
      }
        ensure(5);
        state.buf[state.pos++] = 2;
        state.dv.setUint32(state.pos, len, true);
        state.pos += 4;
        for (let i = 0; i < len; i++) writeObject(value[i] as Record<string, unknown>);
        return;
      }
    }
  }
  ensure(5);
  state.buf[state.pos++] = 0;
  state.dv.setUint32(state.pos, len, true);
  state.pos += 4;
  for (let i = 0; i < len; i++) {
    const item = value[i];
    const type = valueType(item);
    ensure(1);
    state.buf[state.pos++] = type;
    writeValueRaw(item, type);
  }
}

function writeArray(value: readonly unknown[]): void {
  const parentDepth = state.depth;
  if (parentDepth >= MAX_ENCODE_DEPTH) throw new RangeError('Maximum encode depth exceeded');
  state.depth = parentDepth + 1;
  writeArrayInner(value);
  state.depth = parentDepth;
}

function writeValueRaw(value: unknown, type: number): void {
  if (type === T_NULL || type === T_UNDEFINED) return;
  if (type === T_BIGINT) { writeBigInt(value as bigint); return; }
  if (type === T_SYMBOL) { writeSymbol(value as symbol); return; }
  if (type === T_DATE) { writeDate(value as Date); return; }
  if (type === T_MAP) { writeMap(value as Map<unknown, unknown>); return; }
  if (type === T_SET) { writeSet(value as Set<unknown>); return; }
  if (type === T_TYPED_ARRAY) { writeTypedArray(value as ArrayBufferView); return; }
  if (type === T_STR) { writeStringValue(value as string); return; }
  if (type === T_I32) { ensure(4); state.dv.setInt32(state.pos, value as number, true); state.pos += 4; return; }
  if (type === T_F64) { ensure(8); state.dv.setFloat64(state.pos, value as number, true); state.pos += 8; return; }
  if (type === T_BOOL) { ensure(1); state.buf[state.pos++] = (value as boolean) ? 1 : 0; return; }
  if (type === T_OBJECT) { writeObject(value as Record<string, unknown>); return; }
  if (type === T_ARRAY) { writeArray(value as unknown[]); return; }
  throw new TypeError(`Unsupported value type tag: ${type}`);
}

function encodeFastGeneric(value: Record<string, unknown>): Uint8Array {
  const proto = Object.getPrototypeOf(value);
  state.pos = 0;
  const fields = inferObjectFields(value);
  const shape = getCachedShape(fields.keys, fields.types);
  touchShape(shape);
  writeRaw(shape.header);
  writeObjectPayload(value, fields.keys, fields.types);
  if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
  return state.buf.subarray(0, state.pos);
}

function promoteOrHitLayout(
  h: number, hp: number, value: Record<string, unknown>, isSecondSighting: boolean,
): void {
  const wSlot = h & WARM_MASK;
  let shape = warmHashes[wSlot] === h ? warmShapes[wSlot]! : null;
  const buf = state.buf;
  if (shape !== null && matchesHeaderBytes(buf, hp, shape.header)) {
    touchShape(shape);
    return;
  }
  const keys: string[] = [];
  for (const key in value) {
    if (Object.hasOwn(value, key)) keys.push(key);
  }
  const types: number[] = [];
  let p = 0;
  while (p < hp - 1) {
    types.push(buf[p++]!);
    while (buf[p] !== 0) p++;
    p++;
  }
  shape = getCachedShape(keys, types, buf.slice(0, hp));
  if (isSecondSighting && shape.uses === 0) {
    shape.uses = 1; // count the earlier cold sighting so the layout specializes now
  }
  touchShape(shape);
  warmHashes[wSlot] = h;
  warmShapes[wSlot] = shape;
}

/**
 * Encodes an object, recursively supporting nested objects and arrays. The returned view aliases
 * an internal reusable buffer and is valid until the next encode call; copy it to retain it.
 */
// Separate scratch buffer for single-pass cold payload assembly (avoids valueScratch boxing/second pass).
let payloadBuf = new Uint8Array(64 * 1024);
let payloadDv = new DataView(payloadBuf.buffer);
let payloadNbuf: NodeBufferView | null = nodeBufferCtor !== null ? nodeBufferCtor.from(payloadBuf.buffer) : null;

function growPayload(written: number, required: number): void {
  let capacity = payloadBuf.byteLength * 2;
  while (capacity < required) capacity *= 2;
  const next = new Uint8Array(capacity);
  next.set(payloadBuf.subarray(0, written));
  payloadBuf = next;
  payloadDv = new DataView(next.buffer);
  payloadNbuf = nodeBufferCtor !== null ? nodeBufferCtor.from(next.buffer) : null;
}

function writePayloadStrUtf8(s: string, i: number, pp: number, q: number): number {
  const rem = s.length - i;
  if (q + rem * 3 > payloadBuf.byteLength) growPayload(q, q + rem * 3);
  const end = writeUtf8Inline(s, i, payloadBuf, payloadNbuf, q);
  const written = end - pp - 2;
  if (written > MAX_STRING_BYTES) throwStrLen();
  payloadBuf[pp] = written & 0xff;
  payloadBuf[pp + 1] = written >>> 8;
  return end;
}

function writePayloadStrNative(s: string, pp: number): number {
  const sl = s.length;
  if (pp + 2 + sl * 3 > payloadBuf.byteLength) growPayload(pp, pp + 2 + sl * 3);
  const q = pp + 2;
  const w = writeUtf8All(s, payloadBuf, payloadNbuf, q);
  if (w > MAX_STRING_BYTES) throwStrLen();
  payloadBuf[pp] = w & 0xff;
  payloadBuf[pp + 1] = w >>> 8;
  return q + w;
}

function writeNonAsciiKey(key: string, startChar: number, buf: Uint8Array, hp: number): number {
  const len = key.length;
  for (let j = startChar; j < len; j++) {
    if (key.charCodeAt(j) === 0) throw new TypeError('Field names must not contain NUL'); // NOSONAR: UTF-16 code-unit loop
  }
  return writeUtf8Inline(key, startChar, buf, buf === state.buf ? state.nbuf : null, hp);
}


// Reentrant calls (e.g. a getter invoking encodeFast) must not overwrite the
// outer call's shared scratch buffer or state cursor. The top-level call uses the
// normal path; a nested call temporarily swaps in an isolated buffer/state and
// restores the outer call's state fields on exit (generated encoders hold this
// same `state` object, so swapping its fields redirects them safely).
let encodeActive = false;

function withIsolatedEncodeState<T>(run: () => T): T {
  const savedBuf = state.buf;
  const savedAb = state.ab;
  const savedDv = state.dv;
  const savedNbuf = state.nbuf;
  const savedPos = state.pos;
  const savedDepth = state.depth;
  const savedPayloadBuf = payloadBuf;
  const savedPayloadDv = payloadDv;
  const savedPayloadNbuf = payloadNbuf;
  const buf = new Uint8Array(16 * 1024);
  state.buf = buf;
  state.ab = buf.buffer;
  state.dv = new DataView(buf.buffer);
  state.nbuf = nodeBufferCtor !== null ? nodeBufferCtor.from(buf.buffer) : null;
  state.pos = 0;
  state.depth = 0;
  const pbuf = new Uint8Array(16 * 1024);
  payloadBuf = pbuf;
  payloadDv = new DataView(pbuf.buffer);
  payloadNbuf = nodeBufferCtor !== null ? nodeBufferCtor.from(pbuf.buffer) : null;
  try {
    return run();
  } finally {
    state.buf = savedBuf;
    state.ab = savedAb;
    state.dv = savedDv;
    state.nbuf = savedNbuf;
    state.pos = savedPos;
    state.depth = savedDepth;
    payloadBuf = savedPayloadBuf;
    payloadDv = savedPayloadDv;
    payloadNbuf = savedPayloadNbuf;
  }
}

function encodeFastCore(value: Record<string, unknown>): Uint8Array { // NOSONAR: hot-path state machine
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a plain object');
  }
  state.depth = 0;
  const proto = Object.getPrototypeOf(value);
  if (proto !== OBJ_PROTO && proto !== null) {
    if (isSpecialObject(value)) {
      throw new TypeError('Date, Map, Set, and typed arrays are only supported as field/element values');
    }
    return encodeFastGeneric(value);
  }
  {
    const fnA = encSlotA;
    if (fnA !== null && fnA(value)) {
      if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
      return new Uint8Array(state.ab, 0, state.pos);
    }
    const fnB = encSlotB;
    if (fnB !== null && fnB !== fnA && fnB(value)) {
      if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
      encSlotA = fnB;
      encSlotB = fnA;
      return new Uint8Array(state.ab, 0, state.pos);
    }
  }
  refreshProtoDirty();
  // Keep the single-pass cold path inline in encodeFast so it tiers up alongside warm calls
  // rather than remaining in the interpreter during short bursts of unseen layouts.
  let buf = state.buf;
  let dv = state.dv;
  let nbuf = state.nbuf;
  let cap = buf.byteLength;
  let pbuf = payloadBuf;
  let pdv = payloadDv;
  let pnbuf = payloadNbuf;
  let pcap = pbuf.byteLength;
  let hp = 0;
  let pp = 0;
  let fieldCount = 0;
  let hasSurrogateKey = false;
  let hash = 0x811c9dc5;

  for (const key in value) {
    if (protoDirty && !Object.hasOwn(value, key)) continue;
    if (++fieldCount > MAX_FIELDS) throw new RangeError('Too many fields (maxFields)');
    const v = value[key];
    const tv = typeof v;
    let type: number;
    if (tv === 'number') {
      const num = v as number;
      if ((num | 0) === num && (num !== 0 || 1 / num > 0)) { // NOSONAR: int32 range test fast path
        type = T_I32;
        if (pp + 4 > pcap) { growPayload(pp, pp + 4); pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength; }
        pdv.setInt32(pp, num, true);
        pp += 4;
      } else {
        type = T_F64;
        if (pp + 8 > pcap) { growPayload(pp, pp + 8); pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength; }
        pdv.setFloat64(pp, num, true);
        pp += 8;
      }
    } else if (tv === 'string') {
      type = T_STR;
      const s = v as string;
      const sl = s.length;
      if (sl > MAX_STRING_BYTES) throwStrLen();
      if (sl >= NATIVE_UTF8_MIN) {
        pp = writePayloadStrNative(s, pp);
        pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength;
      } else {
        if (pp + 2 + sl > pcap) { growPayload(pp, pp + 2 + sl); pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength; }
        let q = pp + 2;
        let j = 0;
        for (; j < sl; j++) {
          const c = s.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
          if (c >= 0x80) break;
          pbuf[q++] = c;
        }
        if (j === sl) {
          pbuf[pp] = sl & 0xff;
          pbuf[pp + 1] = sl >>> 8;
          pp = q;
        } else {
          pp = writePayloadStrUtf8(s, j, pp, q);
          pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength;
        }
      }
    } else if (tv === 'boolean') {
      type = T_BOOL;
      if (pp >= pcap) { growPayload(pp, pp + 1); pbuf = payloadBuf; pdv = payloadDv; pnbuf = payloadNbuf; pcap = pbuf.byteLength; }
      pbuf[pp++] = (v as boolean) ? 1 : 0;
    } else if (v === null) {
      type = T_NULL;
    } else if (tv === 'undefined') {
      type = T_UNDEFINED;
    } else if (tv === 'bigint' || tv === 'symbol' || tv === 'object') {
      return encodeFastGeneric(value);
    } else {
      throw new TypeError(`Unsupported value type: ${tv}`);
    }

    const kl = key.length;
    if (hp + 2 + kl > cap) { grow(hp, hp + 2 + kl); buf = state.buf; dv = state.dv; nbuf = state.nbuf; cap = buf.byteLength; }
    buf[hp++] = type;
    hash = Math.imul(hash ^ type, 0x85ebca6b);
    let j = 0;
    for (; j + 1 < kl; j += 2) {
      const c0 = key.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
      const c1 = key.charCodeAt(j + 1); // NOSONAR: UTF-16 code-unit loop
      if (((c0 - 1) | (c1 - 1) | (0x7f - (c0 | c1))) < 0) break;
      const pair = c0 | (c1 << 8);
      dv.setUint16(hp, pair, true);
      hp += 2;
      hash = Math.imul(hash ^ pair, 0x85ebca6b);
      hash = (hash << 13) | (hash >>> 19);
    }
    for (; j < kl; j++) {
      const c = key.charCodeAt(j); // NOSONAR: UTF-16 code-unit loop
      if (((c - 1) >>> 0) >= 0x7f) {
        if (!hasSurrogateKey && hasLoneSurrogateKey(key)) hasSurrogateKey = true;
        if (hp + 2 + (kl - j) * 3 > cap) { grow(hp, hp + 2 + (kl - j) * 3); buf = state.buf; dv = state.dv; nbuf = state.nbuf; cap = buf.byteLength; }
        hp = writeNonAsciiKey(key, j, buf, hp);
        for (let k = j; k < kl; k++) {
          hash = Math.imul(hash ^ key.charCodeAt(k), 0x85ebca6b);
        }
        break;
      }
      buf[hp++] = c;
      hash = Math.imul(hash ^ c, 0x85ebca6b);
    }
    buf[hp++] = 0;
    hash = Math.imul(hash ^ 0xff, 0x85ebca6b);
  }

  if (hasSurrogateKey) {
    const keys: string[] = [];
    for (const key in value) {
      if (Object.hasOwn(value, key)) keys.push(key);
    }
    assertUniqueNormalizedFieldNames(keys);
  }
  if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
  if (hp + 1 + pp > cap) { grow(hp, hp + 1 + pp); buf = state.buf; dv = state.dv; nbuf = state.nbuf; }
  buf[hp++] = 0;

  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x45d9f3b);
  hash ^= hash >>> 16;
  const h = hash | 1;
  const cSlot = h & COLD_MASK;
  const prevCold = coldHashes[cSlot]!;
  if (prevCold === h) {
    promoteOrHitLayout(h, hp, value, true);
  } else if (warmHashes[h & WARM_MASK] === h) {
    coldHashes[cSlot] = h;
    promoteOrHitLayout(h, hp, value, false);
  } else {
    coldHashes[cSlot] = h;
    if (++coldMissStreak >= 2) { encSlotA = null; encSlotB = null; }
  }

  if (pp <= 48) {
    if (pp >= 8) {
      let i = 0;
      for (; i + 8 <= pp; i += 8) dv.setFloat64(hp + i, pdv.getFloat64(i, true), true);
      if (i < pp) dv.setFloat64(hp + pp - 8, pdv.getFloat64(pp - 8, true), true);
    } else {
      for (let i = 0; i < pp; i++) buf[hp + i] = pbuf[i]!;
    }
  } else if (pnbuf !== null && nbuf !== null) {
    pnbuf.copy(nbuf, hp, 0, pp);
  } else {
    buf.set(pbuf.subarray(0, pp), hp);
  }
  return new Uint8Array(state.ab, 0, hp + pp);
}

function encodeArrayRoot(value: readonly unknown[]): Uint8Array {
  state.depth = 0;
  state.pos = 0;
  ensure(2);
  state.buf[0] = 0;
  state.buf[1] = 0xfe;
  state.pos = 2;
  writeArray(value);
  return new Uint8Array(state.ab, 0, state.pos);
}

function encodeArrayRootLen(value: readonly unknown[]): number {
  state.depth = 0;
  state.pos = 0;
  ensure(2);
  state.buf[0] = 0;
  state.buf[1] = 0xfe;
  state.pos = 2;
  writeArray(value);
  return state.pos;
}

export function encodeFast(value: Record<string, unknown> | readonly unknown[]): Uint8Array {
  if (encodeActive) {
    return withIsolatedEncodeState(() =>
      Array.isArray(value) ? encodeArrayRoot(value) : encodeFastCore(value as Record<string, unknown>));
  }
  encodeActive = true;
  try {
    return Array.isArray(value) ? encodeArrayRoot(value) : encodeFastCore(value as Record<string, unknown>);
  } finally {
    encodeActive = false;
  }
}

function encodeFastCoreLen(value: Record<string, unknown>): number {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Expected a plain object');
  }
  state.depth = 0;
  const proto = Object.getPrototypeOf(value);
  if (proto !== OBJ_PROTO && proto !== null) {
    if (isSpecialObject(value)) {
      throw new TypeError('Date, Map, Set, and typed arrays are only supported as field/element values');
    }
    encodeFastGeneric(value);
    return state.pos;
  }
  {
    const fnA = encSlotA;
    if (fnA?.(value)) {
      if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
      return state.pos;
    }
    const fnB = encSlotB;
    if (fnB !== fnA && fnB?.(value)) {
      if (Object.getPrototypeOf(value) !== proto) throw new TypeError('Object prototype changed during encoding');
      encSlotA = fnB;
      encSlotB = fnA;
      return state.pos;
    }
  }
  return encodeFastCore(value).byteLength;
}

const SLAB_SIZE = 8192;
let slab = new Uint8Array(SLAB_SIZE);
let slabPos = 0;

function copyStateBufToOwned(len: number): Uint8Array {
  if (len === 0) return new Uint8Array(0);
  const src = state.buf;
  // V8 keeps <= 64-byte Uint8Array.slice() on-heap (~75 ns); above 64 bytes slice()
  // jumps ~12x to a malloc-backed ArrayBuffer (~950-1580 ns), where the slab stays ~125 ns.
  if (len <= 64 || len > SLAB_SIZE) return src.slice(0, len);
  if (slabPos + len > SLAB_SIZE) {
    slab = new Uint8Array(SLAB_SIZE);
    slabPos = 0;
  }
  const start = slabPos;
  slab.set(src.subarray(0, len), start);
  slabPos = (start + len + 7) & ~7;
  return slab.subarray(start, start + len);
}

/** Encodes a single object directly into an independent Uint8Array without an intermediate subarray view. */
export function encodeFastCopy(value: Record<string, unknown> | readonly unknown[]): Uint8Array {
  const encodeLen = (): number =>
    Array.isArray(value) ? encodeArrayRootLen(value) : encodeFastCoreLen(value as Record<string, unknown>);
  if (encodeActive) return withIsolatedEncodeState(() => copyStateBufToOwned(encodeLen()));
  encodeActive = true;
  try {
    return copyStateBufToOwned(encodeLen());
  } finally {
    encodeActive = false;
  }
}

function inferManyShape(rows: readonly Record<string, unknown>[]): { keys: string[]; types: number[] } | null { // NOSONAR: hot-path state machine
  const first = rows[0];
  if (first === null || first === undefined || typeof first !== 'object' || Array.isArray(first)) {
    throw new TypeError('encodeFastMany() expects plain objects');
  }
  const keys: string[] = [];
  const types: number[] = [];
  for (const key in first) {
    if (!Object.hasOwn(first, key)) continue;
    keys.push(key);
    types.push(valueType(first[key]));
  }
  const kLen = keys.length;
  const rLen = rows.length;
  for (let r = 1; r < rLen; r++) {
    const row = rows[r];
    if (row === null || row === undefined || typeof row !== 'object' || Array.isArray(row)) {
      throw new TypeError('encodeFastMany() expects plain objects');
    }
    let i = 0;
    for (const key in row) {
      if (!Object.hasOwn(row, key)) continue;
      if (i >= kLen || key !== keys[i]) return null;
      const type = valueType(row[key]);
      const current = types[i]!;
      if (current !== type) {
        if ((current === T_I32 || current === T_F64) && (type === T_I32 || type === T_F64)) {
          types[i] = T_F64;
        } else {
          return null;
        }
      }
      i++;
    }
    if (i !== kLen) return null;
  }
  return { keys, types };
}

let manyShapeA: Shape | null = null;
let manyShapeB: Shape | null = null;
let compositeShapeA: Shape | null = null;
let compositeShapeB: Shape | null = null;

/** Tries the cached homogeneous-object-array frame with composite fields in one validated pass. */
function tryCompositeManyFrame(shape: Shape, values: readonly Record<string, unknown>[]): boolean {
  const fn = shape.encodeRow ??= compileRowEncoder(shape);
  if (fn === null) return false;
  const header = shape.header;
  const base = 3 + header.byteLength + 4;
  state.pos = 0;
  if (base > state.buf.byteLength) grow(0, base);
  const buf = state.buf;
  buf[0] = 0;
  buf[1] = 0xfe;
  buf[2] = 1;
  buf.set(header, 3);
  state.dv.setUint32(3 + header.byteLength, values.length, true);
  state.pos = base;
  for (let i = 0; i < values.length; i++) { // NOSONAR: hot-path indexed loop
    const row = values[i];
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return false;
    if (!fn(row as Record<string, unknown>)) return false;
  }
  return true;
}

function encodeFastManyCore(values: readonly Record<string, unknown>[]): Uint8Array { // NOSONAR: hot-path state machine
  if (!Array.isArray(values)) throw new TypeError('encodeFastMany() expects an array');
  if (values.length > MAX_COLLECTION_LENGTH) throw new RangeError('Collection length exceeds limit');
  state.depth = 0;
  state.pos = 0;
  if (values.length === 0) {
    ensure(5);
    state.buf[0] = 0;
    state.dv.setUint32(1, 0, true);
    state.pos = 5;
    return state.buf.subarray(0, 5);
  }
  {
    const cachedA = manyShapeA;
    if (cachedA !== null) {
      cachedA.encodeManyValidated ??= compileManyEncoder(cachedA, true);
      const fnA = cachedA.encodeManyValidated;
      if (fnA?.(values)) {
        return state.buf.subarray(0, state.pos);
      }
      state.pos = 0;
      const cachedB = manyShapeB;
      if (cachedB !== null && cachedB !== cachedA) {
        cachedB.encodeManyValidated ??= compileManyEncoder(cachedB, true);
        const fnB = cachedB.encodeManyValidated;
        if (fnB?.(values)) {
          manyShapeA = cachedB;
          manyShapeB = cachedA;
          return state.buf.subarray(0, state.pos);
        }
        state.pos = 0;
      }
    }
    const cachedCompositeA = compositeShapeA;
    if (cachedCompositeA !== null) {
      cachedCompositeA.encodeManyValidated ??= compileManyEncoder(cachedCompositeA, true);
      const fnCA = cachedCompositeA.encodeManyValidated;
      if (fnCA !== null ? fnCA(values) : tryCompositeManyFrame(cachedCompositeA, values)) {
        return state.buf.subarray(0, state.pos);
      }
      state.pos = 0;
      const cachedCompositeB = compositeShapeB;
      if (cachedCompositeB !== null && cachedCompositeB !== cachedCompositeA) {
        cachedCompositeB.encodeManyValidated ??= compileManyEncoder(cachedCompositeB, true);
        const fnCB = cachedCompositeB.encodeManyValidated;
        if (fnCB !== null ? fnCB(values) : tryCompositeManyFrame(cachedCompositeB, values)) {
          compositeShapeB = compositeShapeA;
          compositeShapeA = cachedCompositeB;
          return state.buf.subarray(0, state.pos);
        }
        state.pos = 0;
      }
    }
  }
  const layout = inferManyShape(values);
  let hasComposite = false;
  if (layout !== null) {
    for (const t of layout.types) {
      if (isCompositeType(t)) { hasComposite = true; break; }
    }
  }
  const hasPayload = layout !== null && rowHasPayload(layout.types);
  if (layout !== null && layout.keys.length > 0 && hasPayload && !hasComposite) {
    const shape = getCachedShape(layout.keys, layout.types);
    manyShapeB = manyShapeA;
    manyShapeA = shape;
    shape.encodeMany ??= compileManyEncoder(shape, false);
    if (shape.encodeMany?.(values)) {
      // fast path
    } else {
      // A drifted row made the compiled encoder bail (possibly mid-write);
      // rebuild the whole frame from a clean position.
      state.pos = 0;
      writeRaw(shape.header);
      ensure(4);
      state.dv.setUint32(state.pos, values.length, true);
      state.pos += 4;
      for (const value of values) writeObjectPayload(value!, layout.keys, layout.types);
    }
  } else if (layout !== null && layout.keys.length > 0 && hasPayload) {
    const shape = getCachedShape(layout.keys, layout.types);
    compositeShapeB = compositeShapeA;
    compositeShapeA = shape;
    shape.encodeMany ??= compileManyEncoder(shape, false);
    if (shape.encodeMany?.(values)) {
      // fast composite path
    } else if (!tryCompositeManyFrame(shape, values)) {
      state.pos = 0;
      ensure(2);
      state.buf[state.pos++] = 0;
      state.buf[state.pos++] = 0xfe;
      writeArray(values);
    }
  } else {
    // Keep the many-frame API distinct from a zero-field primitive frame,
    // then reuse the recursive object-array format (shared or per-row header).
    ensure(2);
    state.buf[state.pos++] = 0;
    state.buf[state.pos++] = 0xfe;
    writeArray(values);
  }
  return state.buf.subarray(0, state.pos);
}

export function encodeFastMany(values: readonly Record<string, unknown>[]): Uint8Array {
  if (encodeActive) return withIsolatedEncodeState(() => encodeFastManyCore(values));
  encodeActive = true;
  try {
    return encodeFastManyCore(values);
  } finally {
    encodeActive = false;
  }
}

interface HeaderField {
  readonly type: number;
  readonly name: string;
}

interface ParsedHeader {
  readonly headerBytes: Uint8Array;
  readonly fields: readonly HeaderField[];
  readonly minRow: number;
  readonly stringCount: number;
  readonly hasComposite: boolean;
  readonly tailMin: readonly number[];
  nestedDecoder: HeaderBearingDecoder | null;
  nestedUses: number;
  rowDecoder: CheckedDecoder | null;
  rowUses: number;
}

/**
 * Scans a header starting at `offset` and returns `end` if flat, or `-end` if any field is composite.
 */
function scanHeader(u8: Uint8Array, offset: number): number { // NOSONAR: hot-path state machine
  let p = offset;
  const length = u8.byteLength;
  let composite = false;
  for (;;) {
    if (p >= length) throw new Error('Unterminated header');
    const type = u8[p]!;
    if (type === 0) return composite ? -(p + 1) : p + 1;
    if (type > MAX_TYPE_TAG) throw new Error(`Unknown field type: ${type}`);
    if (type === T_OBJECT || type === T_ARRAY || type === T_MAP || type === T_SET) composite = true;
    p++;
    while (p < length && u8[p] !== 0) p++;
    if (p >= length) throw new Error('Unterminated field name');
    p++;
  }
}

function headerKey(u8: Uint8Array, start: number, end: number): string {
  const len = end - start;
  if (len <= 32) {
    for (let i = 0; i < len; i++) strU16[i] = u8[start + i]!;
    return fromU16(strU16, len);
  }
  let key = '';
  for (let offset = start; offset < end;) {
    const chunk = Math.min(32, end - offset);
    for (let i = 0; i < chunk; i++) strU16[i] = u8[offset + i]!;
    key += fromU16(strU16, chunk);
    offset += chunk;
  }
  return key;
}

function parseHeader(u8: Uint8Array, offset: number, end: number): HeaderField[] {
  const fields: HeaderField[] = [];
  const seen = new Set<string>();
  let p = offset;
  while (p < end - 1) {
    const type = u8[p++]!;
    const start = p;
    while (u8[p] !== 0) p++;
    let name: string;
    try {
      name = readStr(u8, start, p - start);
    } catch {
      throw new Error('Invalid UTF-8 field name');
    }
    p++;
    if (seen.has(name)) throw new Error(`Duplicate field name: ${name}`);
    seen.add(name);
    if (fields.length >= MAX_FIELDS) throw new Error('Too many fields');
    fields.push({ type, name });
  }
  return fields;
}

function buildParsedHeader(u8: Uint8Array, offset: number, end: number): ParsedHeader {
  const fields = parseHeader(u8, offset, end);
  const { minRow, stringCount, hasComposite, tailMin } = minRowInfo(fields, true);
  return {
    headerBytes: u8.slice(offset, end),
    fields,
    minRow,
    stringCount,
    hasComposite,
    tailMin,
    nestedDecoder: null,
    nestedUses: 0,
    rowDecoder: null,
    rowUses: 0,
  };
}

const recursiveHeaderCache = new Map<string, ParsedHeader>();

function parseHeaderCached(u8: Uint8Array, offset: number, end: number): ParsedHeader {
  const key = headerKey(u8, offset, end);
  let entry = recursiveHeaderCache.get(key);
  if (entry === undefined) {
    entry = buildParsedHeader(u8, offset, end);
    if (recursiveHeaderCache.size >= MAX_CACHED_HEADERS) {
      const oldest = recursiveHeaderCache.keys().next().value;
      if (oldest !== undefined) recursiveHeaderCache.delete(oldest);
    }
    recursiveHeaderCache.set(key, entry);
  } else {
    touchCache(recursiveHeaderCache, key, MAX_CACHED_HEADERS);
  }
  return entry;
}

function readF64At(u8: Uint8Array, p: number): number {
  f64U8[0] = u8[p]!;
  f64U8[1] = u8[p + 1]!;
  f64U8[2] = u8[p + 2]!;
  f64U8[3] = u8[p + 3]!;
  f64U8[4] = u8[p + 4]!;
  f64U8[5] = u8[p + 5]!;
  f64U8[6] = u8[p + 6]!;
  f64U8[7] = u8[p + 7]!;
  return IS_LITTLE_ENDIAN ? f64Arr[0]! : f64Dv.getFloat64(0, true);
}

function readI32At(u8: Uint8Array, p: number): number {
  return u8[p]! | (u8[p + 1]! << 8) | (u8[p + 2]! << 16) | (u8[p + 3]! << 24);
}

// One DataView per distinct input array, reused across frames (decodeMany numeric rows).
let dvCacheSrc: Uint8Array | null = null;
let dvCacheDv: DataView | null = null;
function dataViewFor(u8: Uint8Array): DataView {
  const cached = dvCacheDv;
  if (cached !== null && dvCacheSrc === u8) return cached;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  dvCacheSrc = u8;
  dvCacheDv = dv;
  return dv;
}

type CheckedDecoder = (u8: Uint8Array) => Record<string, unknown> | null;
type CheckedManyDecoder = (u8: Uint8Array) => Record<string, unknown>[] | null;

const decState: { pos: number; depth: number; lastNested: HeaderBearingDecoder | null } = {
  pos: 0,
  depth: 0,
  lastNested: null,
};

function readU32Cursor(u8: Uint8Array): number {
  const p = decState.pos;
  if (p + 4 > u8.byteLength) throw new Error('Truncated uint32');
  decState.pos = p + 4;
  return (u8[p]! | (u8[p + 1]! << 8) | (u8[p + 2]! << 16) | (u8[p + 3]! << 24)) >>> 0;
}

const HEX_CHARS = '0123456789abcdef';

function readBigIntMagnitude(u8: Uint8Array, start: number, len: number, sign: number): bigint {
  if (len === 0) {
    if (sign !== 0) throwInvalidBigInt();
    return 0n;
  }
  if (sign > 1 || sign < 0 || u8[start] === 0) throwInvalidBigInt();
  let hex = '';
  for (let i = 0; i < len; i++) {
    const b = u8[start + i]!;
    hex += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  const value = BigInt('0x' + hex);
  return sign === 1 ? -value : value;
}

function readSymbolPayload(u8: Uint8Array, start: number, len: number, kind: number): symbol {
  if (kind === 0) return Symbol(readStr(u8, start, len));
  if (kind === 1) {
    if (len !== 0) throwInvalidSymbol();
    return Symbol();
  }
  if (kind === 2) return Symbol.for(readStr(u8, start, len));
  if (kind === 3) {
    if (len !== 1) throwInvalidSymbol();
    const id = u8[start]!;
    const sym = id < WELL_KNOWN_SYMBOLS.length ? WELL_KNOWN_SYMBOLS[id] : undefined;
    if (sym === undefined) throwInvalidSymbol();
    return sym;
  }
  throwInvalidSymbol();
}

function readDateAt(u8: Uint8Array, p: number): Date {
  if (p + 8 > u8.byteLength) throw new Error('Truncated date');
  return new Date(readF64At(u8, p));
}

function readTypedArrayPayload(u8: Uint8Array, start: number, byteLength: number, subtype: number): ArrayBufferView {
  if (subtype < 0 || subtype >= TYPED_ARRAY_WIDTHS.length) throw new Error('Invalid typed array subtype');
  const width = TYPED_ARRAY_WIDTHS[subtype]!;
  if (byteLength % width !== 0) throw new Error('Invalid typed array byte length');
  if (byteLength / width > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  const outBuffer = new ArrayBuffer(byteLength);
  const dst = new Uint8Array(outBuffer);
  if (IS_LITTLE_ENDIAN || width === 1) {
    dst.set(u8.subarray(start, start + byteLength));
  } else {
    for (let i = 0; i < byteLength; i += width) {
      for (let j = 0; j < width; j++) dst[i + j] = u8[start + i + width - 1 - j]!;
    }
  }
  const Ctor = TYPED_ARRAY_CTORS[subtype]!;
  return new Ctor(outBuffer);
}

function readAnyValue(u8: Uint8Array): unknown {
  if (decState.pos >= u8.byteLength) throw new Error('Truncated value type');
  const type = u8[decState.pos++]!;
  if (type === 0 || type > MAX_TYPE_TAG) throw new Error(`Unknown value type: ${type}`);
  return readTypedValue(u8, type);
}

function readMapAt(u8: Uint8Array): Map<unknown, unknown> {
  const depth = decState.depth + 1;
  if (depth > MAX_DECODE_DEPTH) throw new RangeError('Maximum decode depth exceeded');
  decState.depth = depth;
  const count = readU32Cursor(u8);
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  if (count * 2 > u8.byteLength - decState.pos) throw new Error('Collection length exceeds remaining input');
  const out = new Map<unknown, unknown>();
  for (let i = 0; i < count; i++) {
    const key = readAnyValue(u8);
    const value = readAnyValue(u8);
    out.set(key, value);
  }
  decState.depth = depth - 1;
  return out;
}

function readSetAt(u8: Uint8Array): Set<unknown> {
  const depth = decState.depth + 1;
  if (depth > MAX_DECODE_DEPTH) throw new RangeError('Maximum decode depth exceeded');
  decState.depth = depth;
  const count = readU32Cursor(u8);
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  if (count > u8.byteLength - decState.pos) throw new Error('Collection length exceeds remaining input');
  const out = new Set<unknown>();
  for (let i = 0; i < count; i++) out.add(readAnyValue(u8));
  decState.depth = depth - 1;
  return out;
}

function readPrimitive(u8: Uint8Array, type: number): unknown { // NOSONAR: type dispatch hot path
  const p = decState.pos;
  const len = u8.byteLength;
  if (type === T_NULL) return null;
  if (type === T_UNDEFINED) return undefined;
  if (type === T_DATE) {
    if (p + 8 > len) throw new Error('Truncated date');
    decState.pos = p + 8;
    return new Date(readF64At(u8, p));
  }
  if (type === T_TYPED_ARRAY) {
    if (p + 5 > len) throw new Error('Truncated typed array');
    const subtype = u8[p]!;
    const n = (u8[p + 1]! | (u8[p + 2]! << 8) | (u8[p + 3]! << 16) | (u8[p + 4]! << 24)) >>> 0;
    const start = p + 5;
    if (n > len - start) throw new Error('Truncated typed array');
    const value = readTypedArrayPayload(u8, start, n, subtype);
    decState.pos = start + n;
    return value;
  }
  if (type === T_STR) {
    if (p + 2 > len) throw new Error('Truncated string length');
    const n = u8[p]! | (u8[p + 1]! << 8);
    const start = p + 2;
    if (n > len - start) throw new Error('Truncated string');
    decState.pos = start + n;
    return readStr(u8, start, n);
  }
  if (type === T_BIGINT) {
    if (p + 3 > len) throw new Error('Truncated BigInt');
    const sign = u8[p]!;
    const n = u8[p + 1]! | (u8[p + 2]! << 8);
    if (n > len - p - 3) throw new Error('Truncated BigInt');
    const value = readBigIntMagnitude(u8, p + 3, n, sign);
    decState.pos = p + 3 + n;
    return value;
  }
  if (type === T_SYMBOL) {
    if (p + 3 > len) throw new Error('Truncated symbol');
    const kind = u8[p]!;
    const n = u8[p + 1]! | (u8[p + 2]! << 8);
    if (n > len - p - 3) throw new Error('Truncated symbol');
    const value = readSymbolPayload(u8, p + 3, n, kind);
    decState.pos = p + 3 + n;
    return value;
  }
  if (type === T_I32) {
    if (p + 4 > len) throw new Error('Truncated int32');
    decState.pos = p + 4;
    return readI32At(u8, p);
  }
  if (type === T_F64) {
    if (p + 8 > len) throw new Error('Truncated float64');
    decState.pos = p + 8;
    return readF64At(u8, p);
  }
  if (type === T_BOOL) {
    if (p + 1 > len) throw new Error('Truncated boolean');
    const b = u8[p]!;
    if (b > 1) throwInvalidBool();
    decState.pos = p + 1;
    return b === 1;
  }
  throw new Error(`Unknown value type: ${type}`);
}

function defineDecoded(out: Record<string, unknown>, name: string, value: unknown): void {
  if (name === '__proto__') {
    Object.defineProperty(out, name, { value, enumerable: true, configurable: true, writable: true });
  } else {
    out[name] = value;
  }
}

function readTypedValue(u8: Uint8Array, type: number): unknown {
  if (type === T_OBJECT) return readObjectAt(u8);
  if (type === T_ARRAY) return readArrayAt(u8);
  if (type === T_MAP) return readMapAt(u8);
  if (type === T_SET) return readSetAt(u8);
  return readPrimitive(u8, type);
}

function readObjectFields(u8: Uint8Array, fields: readonly HeaderField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const value = readTypedValue(u8, field.type);
    defineDecoded(out, field.name, value);
  }
  return out;
}

function decodeFlatObjectFast( // NOSONAR: hot-path state machine
  u8: Uint8Array,
  p: number,
  fields: readonly HeaderField[],
  minRow: number,
  stringCount: number,
  tailMin: readonly number[],
  nested: boolean,
): Record<string, unknown> {
  const len = u8.byteLength;
  if (stringCount > 0) {
    if (len - p < minRow) throwTruncated();
  } else if (nested) {
    if (len - p < minRow) throwTruncated();
  } else if (len - p !== minRow) {
    if (len - p < minRow) throwTruncated();
    throwTrailing();
  }
  const out: Record<string, unknown> = {};
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const type = field.type;
    let value: unknown;
    if (type === T_BOOL) {
      const b = u8[p++]!;
      if (b > 1) throwInvalidBool();
      value = b === 1;
    } else if (type === T_I32) {
      value = readI32At(u8, p);
      p += 4;
    } else if (type === T_F64) {
      value = readF64At(u8, p);
      p += 8;
    } else if (type === T_NULL) {
      value = null;
    } else if (type === T_UNDEFINED) {
      value = undefined;
    } else if (type === T_BIGINT) {
      const tail = tailMin[i]!;
      if (len - p < 3 + tail) throwTruncated();
      const sign = u8[p]!;
      const n = u8[p + 1]! | (u8[p + 2]! << 8);
      p += 3;
      if (n + tail > len - p) throwTruncated();
      value = readBigIntMagnitude(u8, p, n, sign);
      p += n;
    } else if (type === T_SYMBOL) {
      const tail = tailMin[i]!;
      if (len - p < 3 + tail) throwTruncated();
      const kind = u8[p]!;
      const n = u8[p + 1]! | (u8[p + 2]! << 8);
      p += 3;
      if (n + tail > len - p) throwTruncated();
      value = readSymbolPayload(u8, p, n, kind);
      p += n;
    } else if (type === T_DATE) {
      if (len - p < 8) throwTruncated();
      value = readDateAt(u8, p);
      p += 8;
    } else if (type === T_TYPED_ARRAY) {
      const tail = tailMin[i]!;
      if (len - p < 5 + tail) throwTruncated();
      const subtype = u8[p]!;
      const n = (u8[p + 1]! | (u8[p + 2]! << 8) | (u8[p + 3]! << 16) | (u8[p + 4]! << 24)) >>> 0;
      p += 5;
      if (n + tail > len - p) throwTruncated();
      value = readTypedArrayPayload(u8, p, n, subtype);
      p += n;
    } else if (type === T_STR) {
      const n = u8[p]! | (u8[p + 1]! << 8);
      p += 2;
      if (n + tailMin[i]! > len - p) throwTruncated();
      value = readStr(u8, p, n);
      p += n;
    } else {
      throw new Error(`Unknown field type: ${type}`);
    }
    defineDecoded(out, field.name, value);
  }
  if (nested) {
    decState.pos = p;
  } else if (stringCount > 0 && p !== len) {
    throwTrailing();
  }
  return out;
}

function readObjectAtInner(u8: Uint8Array): Record<string, unknown> {
  const rawEnd = scanHeader(u8, decState.pos);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const entry = parseHeaderCached(u8, decState.pos, end);
  decState.pos = end;
  return readObjectFields(u8, entry.fields);
}

function readObjectAt(u8: Uint8Array): Record<string, unknown> {
  const depth = decState.depth + 1;
  if (depth > MAX_DECODE_DEPTH) throw new RangeError('Maximum decode depth exceeded');
  decState.depth = depth;
  const out = readObjectAtInner(u8);
  decState.depth = depth - 1;
  return out;
}

type HeaderBearingDecoder = CheckedDecoder & { headerBytes?: Uint8Array };
// Last two nested decoders, matched by header bytes without rebuilding the header key string.
const nestedDecSlots: (HeaderBearingDecoder | null)[] = [null, null];
// Last two nested homogeneous object-array headers, matched without headerKey/Map lookup.
const nestedManySlots: (ParsedHeader | null)[] = [null, null];

function readObjectAtCachedInner(u8: Uint8Array): Record<string, unknown> { // NOSONAR: hot-path nested decoder cache
  const start = decState.pos;
  const slotA = nestedDecSlots[0] ?? null;
  if (slotA !== null) {
    const hdr = slotA.headerBytes;
    if (hdr !== undefined && matchesHeaderAt(u8, start, hdr)) {
      decState.lastNested = slotA;
      return slotA(u8)!;
    }
  }
  const slotB = nestedDecSlots[1] ?? null;
  if (slotB !== null && slotB !== slotA) {
    const hdr = slotB.headerBytes;
    if (hdr !== undefined && matchesHeaderAt(u8, start, hdr)) {
      nestedDecSlots[0] = slotB;
      nestedDecSlots[1] = slotA;
      decState.lastNested = slotB;
      return slotB(u8)!;
    }
  }
  const rawEnd = scanHeader(u8, start);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const entry = parseHeaderCached(u8, start, end);
  if (rawEnd < 0) {
    decState.pos = end;
    const out = readObjectFields(u8, entry.fields);
    decState.lastNested = null;
    return out;
  }
  entry.nestedUses++;
  if (entry.nestedUses >= 2 && entry.nestedDecoder === null) {
    entry.nestedDecoder = compileDecoder(entry.headerBytes, entry.fields, entry.headerBytes.byteLength, true);
  }
  const decoder = entry.nestedDecoder;
  if (decoder === null) {
    const out = decodeFlatObjectFast(u8, end, entry.fields, entry.minRow, entry.stringCount, entry.tailMin, true);
    decState.lastNested = null;
    return out;
  }
  nestedDecSlots[1] = nestedDecSlots[0] ?? null;
  nestedDecSlots[0] = decoder;
  decState.lastNested = decoder;
  return decoder(u8)!;
}

function readObjectAtCached(u8: Uint8Array): Record<string, unknown> {
  const depth = decState.depth + 1;
  if (depth > MAX_DECODE_DEPTH) throw new RangeError('Maximum decode depth exceeded');
  decState.depth = depth;
  const out = readObjectAtCachedInner(u8);
  decState.depth = depth - 1;
  return out;
}

function readPrimitiveArrayAt(u8: Uint8Array, p: number): unknown[] { // NOSONAR: hot-path state machine
  const len = u8.byteLength;
  if (p >= len) throw new Error('Truncated primitive array type');
  const type = u8[p++]!;
  if (type < T_BOOL || type > T_STR) throw new Error(`Unknown primitive array type: ${type}`);
  if (p + 4 > len) throw new Error('Truncated uint32');
  const count = (u8[p]! | (u8[p + 1]! << 8) | (u8[p + 2]! << 16) | (u8[p + 3]! << 24)) >>> 0;
  p += 4;
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  const rem = len - p;
  if (type === T_STR) {
    if (count * 2 > rem) throw new Error('Truncated string length');
    const out = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      if (p + 2 > len) throw new Error('Truncated string length');
      const n = u8[p]! | (u8[p + 1]! << 8);
      p += 2;
      if (n > len - p) throw new Error('Truncated string');
      out[i] = readStr(u8, p, n);
      p += n;
    }
    decState.pos = p;
    return out;
  }
  if (type === T_I32) {
    if (count * 4 > rem) throw new Error('Truncated int32');
    const out = new Array<number>(count);
    if (count >= 16) {
      const dv = dataViewFor(u8);
      for (let i = 0; i < count; i++) out[i] = dv.getInt32(p + i * 4, true);
      p += count * 4;
    } else {
      for (let i = 0; i < count; i++, p += 4) out[i] = readI32At(u8, p);
    }
    decState.pos = p;
    return out;
  }
  if (type === T_F64) {
    if (count * 8 > rem) throw new Error('Truncated float64');
    const out = new Array<number>(count);
    if (count >= 16) {
      const dv = dataViewFor(u8);
      for (let i = 0; i < count; i++) out[i] = dv.getFloat64(p + i * 8, true);
      p += count * 8;
    } else {
      for (let i = 0; i < count; i++, p += 8) out[i] = readF64At(u8, p);
    }
    decState.pos = p;
    return out;
  }
  if (count > rem) throw new Error('Truncated boolean');
  const out = new Array<boolean>(count);
  for (let i = 0; i < count; i++) {
    const b = u8[p++]!;
    if (b > 1) throwInvalidBool();
    out[i] = b === 1;
  }
  decState.pos = p;
  return out;
}

function resolveKind1Header(u8: Uint8Array, p: number): { entry: ParsedHeader; headerEnd: number } {
  const slotA = nestedManySlots[0] ?? null;
  if (slotA !== null && matchesHeaderAt(u8, p, slotA.headerBytes)) {
    return { entry: slotA, headerEnd: p + slotA.headerBytes.byteLength };
  }
  const slotB = nestedManySlots[1] ?? null;
  if (slotB !== null && slotB !== slotA && matchesHeaderAt(u8, p, slotB.headerBytes)) {
    nestedManySlots[0] = slotB;
    nestedManySlots[1] = slotA;
    return { entry: slotB, headerEnd: p + slotB.headerBytes.byteLength };
  }
  const rawEnd = scanHeader(u8, p);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const entry = parseHeaderCached(u8, p, end);
  nestedManySlots[1] = slotA;
  nestedManySlots[0] = entry;
  return { entry, headerEnd: end };
}

function readArrayAtInner(u8: Uint8Array): unknown[] { // NOSONAR: hot-path state machine
  let p = decState.pos;
  const len = u8.byteLength;
  if (p >= len) throw new Error('Truncated array kind');
  const kind = u8[p++]!;
  if (kind === 3) {
    return readPrimitiveArrayAt(u8, p);
  }
  decState.pos = p;
  if (kind === 1) {
    const { entry, headerEnd } = resolveKind1Header(u8, p);
    decState.pos = headerEnd;
    const count = readU32Cursor(u8);
    if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
    if (count > 0 && entry.minRow === 0) {
      throw new Error('Non-empty object array requires a payload-bearing field');
    }
    const minRowBytes = entry.minRow > 0 ? entry.minRow : 1;
    if (count > Math.floor((len - decState.pos) / minRowBytes)) {
      throw new Error('Collection length exceeds remaining input');
    }
    const out: unknown[] = new Array(count);
    entry.rowUses++;
    if (entry.rowUses >= 2 && entry.rowDecoder === null) {
      entry.rowDecoder = compileRowDecoder(entry.fields);
    }
    const rowDecoder = entry.rowDecoder;
    if (rowDecoder !== null) {
      for (let i = 0; i < count; i++) out[i] = rowDecoder(u8)!;
    } else {
      for (let i = 0; i < count; i++) out[i] = readObjectFields(u8, entry.fields);
    }
    return out;
  }
  const count = readU32Cursor(u8);
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  if (kind === 2) {
    if (count > len - decState.pos) throw new Error('Collection length exceeds remaining input');
    const out: unknown[] = new Array(count);
    for (let i = 0; i < count; i++) out[i] = readObjectAtCached(u8);
    return out;
  }
  if (kind === 0) {
    if (count > len - decState.pos) throw new Error('Collection length exceeds remaining input');
    const out: unknown[] = new Array(count);
    for (let i = 0; i < count; i++) {
      if (decState.pos >= len) throw new Error('Truncated array element type');
      const type = u8[decState.pos++]!;
      out[i] = readTypedValue(u8, type);
    }
    return out;
  }
  throw new Error(`Unknown array kind: ${kind}`);
}

function readArrayAt(u8: Uint8Array): unknown[] {
  const depth = decState.depth + 1;
  if (depth > MAX_DECODE_DEPTH) throw new RangeError('Maximum decode depth exceeded');
  const p = decState.pos;
  if (p < u8.byteLength && u8[p] === 3) {
    return readPrimitiveArrayAt(u8, p + 1);
  }
  decState.depth = depth;
  const out = readArrayAtInner(u8);
  decState.depth = depth - 1;
  return out;
}

function decodeRecursive(u8: Uint8Array): Record<string, unknown> {
  decState.pos = 0;
  decState.depth = 0;
  const value = readObjectAt(u8);
  if (decState.pos !== u8.byteLength) throwTrailing();
  return value;
}

function matchesHeader(u8: Uint8Array, header: Uint8Array): boolean {
  const n = header.byteLength;
  if (u8.byteLength < n) return false;
  for (let i = 0; i < n; i++) {
    if (u8[i] !== header[i]) return false;
  }
  return true;
}

function matchesHeaderAt(u8: Uint8Array, offset: number, header: Uint8Array): boolean {
  const n = header.byteLength;
  if (u8.byteLength - offset < n) return false;
  for (let i = 0; i < n; i++) {
    if (u8[offset + i] !== header[i]) return false;
  }
  return true;
}

function buildHeaderCheckExpr(header: Uint8Array, relative = false): string {
  const len = header.byteLength;
  const parts: string[] = [relative ? `len - p < ${len}` : `len < ${len}`];
  if (len <= 128) {
    const at = (idx: number): string => {
      if (!relative) return String(idx);
      return idx === 0 ? 'p' : `p + ${idx}`;
    };
    let i = 0;
    while (i + 4 <= len) {
      const word = header[i]! | (header[i + 1]! << 8) | (header[i + 2]! << 16) | (header[i + 3]! << 24);
      parts.push(`(u8[${at(i)}] | (u8[${at(i + 1)}] << 8) | (u8[${at(i + 2)}] << 16) | (u8[${at(i + 3)}] << 24)) !== ${word}`);
      i += 4;
    }
    while (i < len) {
      parts.push(`u8[${at(i)}] !== ${header[i]!}`);
      i++;
    }
  } else {
    parts.push(relative ? '!matchesHeaderAt(u8, p, header)' : '!matchesHeader(u8, header)');
  }
  return parts.join(' || ');
}

function minRowInfo(fields: readonly HeaderField[], allowComposite = false): { // NOSONAR: header metadata dispatch
  minRow: number; stringCount: number; hasNumeric: boolean; hasComposite: boolean; tailMin: number[];
} {
  const n = fields.length;
  const tailMin = new Array<number>(n);
  let minRow = 0;
  let stringCount = 0;
  let hasNumeric = false;
  let hasComposite = false;
  for (let i = n - 1; i >= 0; i--) {
    tailMin[i] = minRow;
    const type = fields[i]!.type;
    if (type === T_BOOL) minRow += 1;
    else if (type === T_I32) { minRow += 4; hasNumeric = true; }
    else if (type === T_F64) { minRow += 8; hasNumeric = true; }
    else if (type === T_STR) { minRow += 2; stringCount++; }
    else if (type === T_NULL || type === T_UNDEFINED) { /* zero-byte payload */ }
    else if (type === T_BIGINT) { minRow += 3; stringCount++; }
    else if (type === T_SYMBOL) { minRow += 3; stringCount++; }
    else if (type === T_DATE) minRow += 8;
    else if (type === T_TYPED_ARRAY) { minRow += 5; stringCount++; }
    else if (allowComposite && (type === T_MAP || type === T_SET)) { minRow += 4; hasComposite = true; }
    else if (allowComposite && type === T_OBJECT) { minRow += 1; hasComposite = true; }
    else if (allowComposite && type === T_ARRAY) { minRow += 5; hasComposite = true; }
    else throw new Error(`Unknown field type: ${type}`);
  }
  return { minRow, stringCount, hasNumeric, hasComposite, tailMin };
}

function tailCheckFor(tail: number, limitVar: string, enforceRowLimit: boolean): string {
  if (tail !== 0) return `${limitVar} - p < ${tail} ? throwTruncated() : v`;
  return enforceRowLimit ? 'p > rowLimit ? throwTruncated() : v' : 'v';
}

function decoderProperties( // NOSONAR: generated decoder source builder
  fields: readonly HeaderField[], tailMin: readonly number[], limitVar: string, useDataView: boolean,
): { properties: string; nestedSlots: number; hasBool: boolean; needsV: boolean } {
  const lines = new Array<string>(fields.length);
  let nestedSlots = 0;
  let hasBool = false;
  let needsV = false;
  const enforceRowLimit = limitVar === 'rowLimit';
  for (let i = 0; i < fields.length; i++) {
    const { type, name } = fields[i]!;
    const key = name === '__proto__' ? `[${fieldKey(name)}]` : fieldKey(name);
    if (type === T_BOOL) {
      hasBool = true;
      lines[i] = `${key}: ((b = u8[p++]) > 1 ? throwInvalidBool() : b === 1)`;
    } else if (type === T_I32) {
      lines[i] = useDataView
        ? `${key}: (p += 4, dv.getInt32(p - 4, true))`
        : `${key}: (p += 4, u8[p - 4] | (u8[p - 3] << 8) | (u8[p - 2] << 16) | (u8[p - 1] << 24))`;
    } else if (type === T_F64) {
      lines[i] = useDataView
        ? `${key}: (p += 8, dv.getFloat64(p - 8, true))`
        : `${key}: (p += 8, readF64At(u8, p - 8))`;
    } else if (type === T_NULL) {
      lines[i] = `${key}: null`;
    } else if (type === T_UNDEFINED) {
      lines[i] = `${key}: undefined`;
    } else if (type === T_STR) {
      const tail = tailMin[i]!;
      const bound = tail === 0 ? `n > ${limitVar} - p` : `n + ${tail} > ${limitVar} - p`;
      lines[i] = `${key}: (n = u8[p] | (u8[p + 1] << 8), p += 2, ${bound} ? throwTruncated() : (q = p, p += n, readStr(u8, q, n)))`;
    } else if (type === T_BIGINT) {
      needsV = true;
      const tail = tailMin[i]!;
      lines[i] = `${key}: (${limitVar} - p < ${3 + tail} ? throwTruncated() : (q = u8[p], n = u8[p + 1] | (u8[p + 2] << 8), p += 3, q > 1 ? throwInvalidBigInt() : n + ${tail} > ${limitVar} - p ? throwTruncated() : (v = readBigIntMagnitude(u8, p, n, q), p += n, v)))`;
    } else if (type === T_SYMBOL) {
      needsV = true;
      const tail = tailMin[i]!;
      lines[i] = `${key}: (${limitVar} - p < ${3 + tail} ? throwTruncated() : (q = u8[p], n = u8[p + 1] | (u8[p + 2] << 8), p += 3, n + ${tail} > ${limitVar} - p ? throwTruncated() : (v = readSymbolPayload(u8, p, n, q), p += n, v)))`;
    } else if (type === T_DATE) {
      lines[i] = `${key}: (p += 8, readDateAt(u8, p - 8))`;
    } else if (type === T_TYPED_ARRAY) {
      needsV = true;
      const tail = tailMin[i]!;
      lines[i] = `${key}: (${limitVar} - p < ${5 + tail} ? throwTruncated() : (q = u8[p], n = (u8[p + 1] | (u8[p + 2] << 8) | (u8[p + 3] << 16) | (u8[p + 4] << 24)) >>> 0, p += 5, n + ${tail} > ${limitVar} - p ? throwTruncated() : (v = readTypedArrayPayload(u8, p, n, q), p += n, v)))`;
    } else if (type === T_MAP || type === T_SET) {
      needsV = true;
      const tail = tailMin[i]!;
      const tailCheck = tailCheckFor(tail, limitVar, enforceRowLimit);
      const reader = type === T_MAP ? 'readMapAt' : 'readSetAt';
      lines[i] = `${key}: (decState.pos = p, v = ${reader}(u8), p = decState.pos, ${tailCheck})`;
    } else if (type === T_OBJECT) {
      needsV = true;
      const slot = nestedSlots++;
      const tail = tailMin[i]!;
      const tailCheck = tailCheckFor(tail, limitVar, enforceRowLimit);
      lines[i] = `${key}: (decState.pos = p, (v = nd${slot} !== null ? nd${slot}(u8) : null) === null && (v = readObjectAtCached(u8), nd${slot} = decState.lastNested), p = decState.pos, ${tailCheck})`;
    } else if (type === T_ARRAY) {
      needsV = true;
      const tail = tailMin[i]!;
      const tailCheck = tailCheckFor(tail, limitVar, enforceRowLimit);
      lines[i] = `${key}: (decState.pos = p, v = readArrayAt(u8), p = decState.pos, ${tailCheck})`;
    } else {
      throw new Error(`Unknown field type: ${type}`);
    }
  }
  return { properties: lines.join(',\n'), nestedSlots, hasBool, needsV };
}

function decoderNestedDecls(nestedSlots: number): string {
  if (nestedSlots === 0) return '';
  const declarations: string[] = [];
  for (let i = 0; i < nestedSlots; i++) declarations.push(`let nd${i} = null;`);
  return declarations.join('\n') + '\n';
}

function compileClosureDecoder(
  header: Uint8Array, fields: readonly HeaderField[], start: number, minRow: number, tailMin: readonly number[], nested: boolean,
): CheckedDecoder {
  const minTotal = start + minRow;
  return (u8) => { // NOSONAR: generated-decoder fallback state machine
    const len = u8.byteLength;
    const base = nested ? decState.pos : 0;
    if (nested ? !matchesHeaderAt(u8, base, header) : !matchesHeader(u8, header)) return null;
    if (len - base < minTotal) throwTruncated();
    const out: Record<string, unknown> = {};
    let p = base + start;
    for (let i = 0; i < fields.length; i++) {
      const { type, name } = fields[i]!;
      let value: unknown;
      if (type === T_BOOL) {
        const b = u8[p++]!;
        if (b > 1) throwInvalidBool();
        value = b === 1;
      } else if (type === T_I32) {
        value = readI32At(u8, p);
        p += 4;
      } else if (type === T_F64) {
        value = readF64At(u8, p);
        p += 8;
      } else if (type === T_NULL) {
        value = null;
      } else if (type === T_UNDEFINED) {
        value = undefined;
      } else if (type === T_BIGINT) {
        const tail = tailMin[i]!;
        if (len - p < 3 + tail) throwTruncated();
        const sign = u8[p]!;
        const n = u8[p + 1]! | (u8[p + 2]! << 8);
        p += 3;
        if (n + tail > len - p) throwTruncated();
        value = readBigIntMagnitude(u8, p, n, sign);
        p += n;
      } else if (type === T_SYMBOL) {
        const tail = tailMin[i]!;
        if (len - p < 3 + tail) throwTruncated();
        const kind = u8[p]!;
        const n = u8[p + 1]! | (u8[p + 2]! << 8);
        p += 3;
        if (n + tail > len - p) throwTruncated();
        value = readSymbolPayload(u8, p, n, kind);
        p += n;
      } else if (type === T_DATE) {
        value = readDateAt(u8, p);
        p += 8;
      } else if (type === T_TYPED_ARRAY) {
        const tail = tailMin[i]!;
        if (len - p < 5 + tail) throwTruncated();
        const subtype = u8[p]!;
        const n = (u8[p + 1]! | (u8[p + 2]! << 8) | (u8[p + 3]! << 16) | (u8[p + 4]! << 24)) >>> 0;
        p += 5;
        if (n + tail > len - p) throwTruncated();
        value = readTypedArrayPayload(u8, p, n, subtype);
        p += n;
      } else if (type === T_MAP || type === T_SET) {
        decState.pos = p;
        value = type === T_MAP ? readMapAt(u8) : readSetAt(u8);
        p = decState.pos;
        if (len - p < tailMin[i]!) throwTruncated();
      } else if (type === T_STR) {
        const n = u8[p]! | (u8[p + 1]! << 8);
        p += 2;
        if (n + tailMin[i]! > len - p) throwTruncated();
        value = readStr(u8, p, n);
        p += n;
      } else {
        throw new Error(`Unknown field type: ${type}`);
      }
      defineDecoded(out, name, value);
    }
    if (nested) {
      decState.pos = p;
    } else if (p !== len) {
      throwTrailing();
    }
    return out;
  };
}

function compileDecoder(header: Uint8Array, fields: readonly HeaderField[], start: number, nested = false): HeaderBearingDecoder {
  const { minRow, stringCount, hasComposite, tailMin } = minRowInfo(fields, !nested);
  const minTotal = start + minRow;
  const checkHeader = buildHeaderCheckExpr(header, nested);
  const { properties, nestedSlots, hasBool, needsV } = decoderProperties(fields, tailMin, 'len', false);
  const hasVariable = stringCount > 0 || hasComposite;
  const slotDecls = decoderNestedDecls(nestedSlots);
  const vDecl = needsV ? '  let v;\n' : '';
  const bDecl = hasBool ? '  let b = 0;\n' : '';
  let lengthCheck: string;
  if (hasVariable) {
    lengthCheck = `  if (len < ${minTotal}) throwTruncated();`;
  } else {
    lengthCheck = `  if (len !== ${minTotal}) { if (len < ${minTotal}) throwTruncated(); throwTrailing(); }`;
  }
  const trailingCheck = hasVariable ? '  if (p !== len) throwTrailing();' : '';
  const source = nested
    ? `"use strict";
${slotDecls}return function decodeNested(u8) {
  const len = u8.byteLength;
  let p = decState.pos;
  if (${checkHeader}) return null;
  if (len - p < ${minTotal}) throwTruncated();
  p += ${start};
  let n = 0;
  let q = 0;
${vDecl}${bDecl}  const out = {
${properties}
  };
  decState.pos = p;
  return out;
};`
    : `"use strict";
${slotDecls}return function decode(u8) {
  const len = u8.byteLength;
  if (${checkHeader}) return null;
${lengthCheck}
  let p = ${start};
  let n = 0;
  let q = 0;
${vDecl}${bDecl}  const out = {
${properties}
  };
${trailingCheck}
  return out;
};`;
  let compiled: HeaderBearingDecoder;
  try {
    compiled = new Function( // NOSONAR: field names are escaped
      'readStr', 'readF64At', 'matchesHeader', 'matchesHeaderAt', 'header',
      'throwTruncated', 'throwTrailing', 'throwInvalidBool', 'throwInvalidBigInt', 'throwInvalidSymbol',
      'readBigIntMagnitude', 'readSymbolPayload', 'readDateAt', 'readTypedArrayPayload', 'readMapAt', 'readSetAt',
      'decState', 'readObjectAtCached', 'readArrayAt', source,
    )(
      readStr, readF64At, matchesHeader, matchesHeaderAt, header,
      throwTruncated, throwTrailing, throwInvalidBool, throwInvalidBigInt, throwInvalidSymbol,
      readBigIntMagnitude, readSymbolPayload, readDateAt, readTypedArrayPayload, readMapAt, readSetAt,
      decState, readObjectAtCached, readArrayAt,
    ) as HeaderBearingDecoder;
  } catch {
    if (hasComposite) {
      compiled = ((u8) => (matchesHeader(u8, header) ? decodeRecursive(u8) : null)) as HeaderBearingDecoder;
    } else {
      compiled = compileClosureDecoder(header, fields, start, minRow, tailMin, nested) as HeaderBearingDecoder;
    }
  }
  compiled.headerBytes = header;
  return compiled;
}

/** Payload-only decoder for rows of a homogeneous object array (header parsed once per array). */
function compileRowDecoder(fields: readonly HeaderField[]): CheckedDecoder | null {
  const { minRow, tailMin } = minRowInfo(fields, true);
  const { properties, nestedSlots, hasBool, needsV } = decoderProperties(fields, tailMin, 'len', false);
  const slotDecls = decoderNestedDecls(nestedSlots);
  const vDecl = needsV ? '  let v;\n' : '';
  const bDecl = hasBool ? '  let b = 0;\n' : '';
  const source = `"use strict";
${slotDecls}return function decodeRow(u8) {
  const len = u8.byteLength;
  let p = decState.pos;
  if (len - p < ${minRow}) throwTruncated();
  let n = 0;
  let q = 0;
${vDecl}${bDecl}  const out = {
${properties}
  };
  decState.pos = p;
  return out;
};`;
  try {
    return new Function( // NOSONAR: field names are escaped
      'readStr', 'readF64At', 'throwTruncated', 'throwTrailing', 'throwInvalidBool', 'throwInvalidBigInt', 'throwInvalidSymbol',
      'readBigIntMagnitude', 'readSymbolPayload', 'readDateAt', 'readTypedArrayPayload', 'readMapAt', 'readSetAt',
      'decState', 'readObjectAtCached', 'readArrayAt', source,
    )(
      readStr, readF64At, throwTruncated, throwTrailing, throwInvalidBool, throwInvalidBigInt, throwInvalidSymbol,
      readBigIntMagnitude, readSymbolPayload, readDateAt, readTypedArrayPayload, readMapAt, readSetAt,
      decState, readObjectAtCached, readArrayAt,
    ) as CheckedDecoder;
  } catch {
    return null;
  }
}

function decodeManyFast( // NOSONAR: hot-path state machine
  u8: Uint8Array,
  start: number,
  fields: readonly HeaderField[],
  minRow: number,
  stringCount: number,
  hasComposite: boolean,
  tailMin: readonly number[],
  requirePayload: boolean,
): Record<string, unknown>[] {
  const len = u8.byteLength;
  let p = start;
  if (p + 4 > len) throw new Error('Truncated collection count');
  const count = readI32At(u8, p) >>> 0;
  p += 4;
  if (count > MAX_COLLECTION_LENGTH) throw new Error('Collection length exceeds limit');
  if (requirePayload && count > 0 && minRow === 0) {
    throw new Error('Non-empty object array requires a payload-bearing field; collection count exceeds remaining input');
  }
  const minRowBytes = minRow > 0 ? minRow : 1;
  if (count > Math.floor((len - p) / minRowBytes)) {
    throw new Error('Collection length exceeds remaining input');
  }
  const hasVariable = stringCount > 0 || hasComposite;
  if (!hasVariable && len - p !== count * minRow) throwTrailing();
  if (count === 0) {
    if (p !== len) throwTrailing();
    return [];
  }
  if (hasComposite) decState.depth = 1;
  const out = new Array<Record<string, unknown>>(count);
  let rowLimit = len - (count - 1) * minRow;
  for (let r = 0; r < count; r++) {
    const row: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i++) {
      const { type, name } = fields[i]!;
      let value: unknown;
      if (type === T_BOOL) {
        const b = u8[p++]!;
        if (b > 1) throwInvalidBool();
        value = b === 1;
      } else if (type === T_I32) {
        value = readI32At(u8, p);
        p += 4;
      } else if (type === T_F64) {
        value = readF64At(u8, p);
        p += 8;
      } else if (type === T_NULL) {
        value = null;
      } else if (type === T_UNDEFINED) {
        value = undefined;
      } else if (type === T_STR) {
        const n = u8[p]! | (u8[p + 1]! << 8);
        p += 2;
        if (n + tailMin[i]! > rowLimit - p) throwTruncated();
        value = readStr(u8, p, n);
        p += n;
      } else if (type === T_BIGINT) {
        const tail = tailMin[i]!;
        if (rowLimit - p < 3 + tail) throwTruncated();
        const sign = u8[p]!;
        const n = u8[p + 1]! | (u8[p + 2]! << 8);
        p += 3;
        if (n + tail > rowLimit - p) throwTruncated();
        value = readBigIntMagnitude(u8, p, n, sign);
        p += n;
      } else if (type === T_SYMBOL) {
        const tail = tailMin[i]!;
        if (rowLimit - p < 3 + tail) throwTruncated();
        const kind = u8[p]!;
        const n = u8[p + 1]! | (u8[p + 2]! << 8);
        p += 3;
        if (n + tail > rowLimit - p) throwTruncated();
        value = readSymbolPayload(u8, p, n, kind);
        p += n;
      } else if (type === T_DATE) {
        if (rowLimit - p < 8) throwTruncated();
        value = readDateAt(u8, p);
        p += 8;
      } else if (type === T_TYPED_ARRAY) {
        const tail = tailMin[i]!;
        if (rowLimit - p < 5 + tail) throwTruncated();
        const subtype = u8[p]!;
        const n = (u8[p + 1]! | (u8[p + 2]! << 8) | (u8[p + 3]! << 16) | (u8[p + 4]! << 24)) >>> 0;
        p += 5;
        if (n + tail > rowLimit - p) throwTruncated();
        value = readTypedArrayPayload(u8, p, n, subtype);
        p += n;
      } else if (type === T_MAP || type === T_SET) {
        decState.pos = p;
        value = type === T_MAP ? readMapAt(u8) : readSetAt(u8);
        p = decState.pos;
        if (rowLimit - p < tailMin[i]!) throwTruncated();
      } else if (type === T_OBJECT) {
        decState.pos = p;
        value = readObjectAtCached(u8);
        p = decState.pos;
        if (rowLimit - p < tailMin[i]!) throwTruncated();
      } else if (type === T_ARRAY) {
        decState.pos = p;
        value = readArrayAt(u8);
        p = decState.pos;
        if (rowLimit - p < tailMin[i]!) throwTruncated();
      } else {
        throw new Error(`Unknown field type: ${type}`);
      }
      defineDecoded(row, name, value);
    }
    rowLimit += minRow;
    out[r] = row;
  }
  if (hasVariable && p !== len) throwTrailing();
  return out;
}

interface ManyFallbackOptions {
  readonly fields: readonly HeaderField[];
  readonly start: number;
  readonly minRow: number;
  readonly stringCount: number;
  readonly hasComposite: boolean;
  readonly tailMin: readonly number[];
  readonly allowComposite: boolean;
}

function compileClosureManyDecoder(header: Uint8Array, options: ManyFallbackOptions): CheckedManyDecoder {
  const { fields, start, minRow, stringCount, hasComposite, tailMin, allowComposite } = options;
  return (u8) => { // NOSONAR: generated-decoder fallback state machine
    if (!matchesHeader(u8, header)) return null;
    return decodeManyFast(u8, start, fields, minRow, stringCount, hasComposite, tailMin, allowComposite);
  };
}

function compileManyDecoder(
  header: Uint8Array,
  fields: readonly HeaderField[],
  start: number,
  allowComposite = false,
): CheckedManyDecoder {
  const { minRow, stringCount, hasNumeric, hasComposite, tailMin } = minRowInfo(fields, allowComposite);
  const hasVariable = stringCount > 0 || hasComposite;
  const checkHeader = buildHeaderCheckExpr(header);
  const { properties, nestedSlots, hasBool, needsV } = decoderProperties(fields, tailMin, 'rowLimit', hasNumeric);
  const slotDecls = decoderNestedDecls(nestedSlots);
  const minRowBytes = minRow > 0 ? minRow : 1;
  const payloadCheck = allowComposite && minRow === 0
    ? `  if (count > 0) throw new Error('Non-empty object array requires a payload-bearing field; collection count exceeds remaining input');\n`
    : '';
  const countCheck = hasVariable
    ? `  if (count > Math.floor((len - p) / ${minRowBytes})) throw new Error('Collection length exceeds remaining input');`
    : `  if (count > Math.floor((len - p) / ${minRowBytes})) throw new Error('Collection length exceeds remaining input');\n  if (len - p !== count * ${minRow}) throwTrailing();`;
  const dvDecl = hasNumeric ? '  const dv = dataViewFor(u8);\n' : '';
  const depthInit = hasComposite ? '  decState.depth = 1;\n' : '';
  const vDecl = needsV ? '  let v;\n' : '';
  const bDecl = hasBool ? '  let b = 0;\n' : '';
  const limitDecl = hasVariable ? `  let rowLimit = count > 0 ? len - (count - 1) * ${minRow} : len;\n` : '';
  const limitStep = hasVariable ? `    rowLimit += ${minRow};\n` : '';
  const endCheck = hasVariable ? '  if (p !== len) throwTrailing();\n' : '';
  const source = `"use strict";
${slotDecls}return function decodeMany(u8) {
  const len = u8.byteLength;
  if (${checkHeader}) return null;
  let p = ${start};
  if (p + 4 > len) throw new Error('Truncated collection count');
  const count = (u8[p] | (u8[p + 1] << 8) | (u8[p + 2] << 16) | (u8[p + 3] << 24)) >>> 0;
  p += 4;
  if (count > ${MAX_COLLECTION_LENGTH}) throw new Error('Collection length exceeds limit');
${payloadCheck}${countCheck}
  if (count === 0) { if (p !== len) throwTrailing(); return []; }
${dvDecl}${depthInit}  let n = 0;
  let q = 0;
${vDecl}${bDecl}${limitDecl}  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = {
${properties}
    };
${limitStep}  }
${endCheck}  return out;
};`;
  try {
    return new Function( // NOSONAR: field names are escaped
      'readStr', 'matchesHeader', 'dataViewFor', 'header', 'throwTruncated', 'throwTrailing', 'throwInvalidBool',
      'throwInvalidBigInt', 'throwInvalidSymbol', 'readBigIntMagnitude', 'readSymbolPayload',
      'readDateAt', 'readTypedArrayPayload', 'readMapAt', 'readSetAt',
      'decState', 'readObjectAtCached', 'readArrayAt', source,
    )(
      readStr, matchesHeader, dataViewFor, header, throwTruncated, throwTrailing, throwInvalidBool,
      throwInvalidBigInt, throwInvalidSymbol, readBigIntMagnitude, readSymbolPayload,
      readDateAt, readTypedArrayPayload, readMapAt, readSetAt,
      decState, readObjectAtCached, readArrayAt,
    ) as CheckedManyDecoder;
  } catch {
    return compileClosureManyDecoder(header, { fields, start, minRow, stringCount, hasComposite, tailMin, allowComposite });
  }
}

interface TopDecoderEntry {
  readonly header: Uint8Array;
  readonly fields: readonly HeaderField[];
  readonly end: number;
  readonly minRow: number;
  readonly stringCount: number;
  readonly hasComposite: boolean;
  readonly tailMin: readonly number[];
  decode: CheckedDecoder | null;
  uses: number;
}

const decoderCache = new Map<string, TopDecoderEntry>();
// Two LRU slots so alternating frame shapes stay on compiled decoders.
let decSlotA: CheckedDecoder | null = null;
let decSlotB: CheckedDecoder | null = null;

function decodeFastSlow(u8: Uint8Array): Record<string, unknown> {
  const rawEnd = scanHeader(u8, 0);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const key = headerKey(u8, 0, end);
  let entry = decoderCache.get(key);
  if (entry === undefined) {
    const header = u8.slice(0, end);
    const fields = parseHeader(u8, 0, end);
    const { minRow, stringCount, hasComposite, tailMin } = minRowInfo(fields, true);
    entry = { header, fields, end, minRow, stringCount, hasComposite, tailMin, decode: null, uses: 0 };
    if (decoderCache.size >= MAX_CACHED_DECODERS) {
      const oldest = decoderCache.keys().next().value;
      if (oldest !== undefined) decoderCache.delete(oldest);
    }
    decoderCache.set(key, entry);
  } else {
    touchCache(decoderCache, key, MAX_CACHED_DECODERS);
  }
  entry.uses++;
  if (entry.uses >= 2 && entry.decode === null) {
    entry.decode = compileDecoder(entry.header, entry.fields, entry.end, false);
  }
  const decoder = entry.decode;
  if (decoder !== null) {
    decSlotB = decSlotA;
    decSlotA = decoder;
    return decoder(u8)!;
  }
  if (!entry.hasComposite) {
    return decodeFlatObjectFast(u8, end, entry.fields, entry.minRow, entry.stringCount, entry.tailMin, false);
  }
  decState.pos = end;
  const out = readObjectFields(u8, entry.fields);
  if (decState.pos !== u8.byteLength) throwTrailing();
  return out;
}

function decodeFastRootArray(u8: Uint8Array): unknown[] {
  decState.depth = 0;
  decState.pos = 2;
  const out = readArrayAt(u8);
  if (decState.pos !== u8.byteLength) throwTrailing();
  return out;
}

export function decodeFast<T = Record<string, unknown>>(input: Uint8Array | ArrayBuffer): T {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (u8.byteLength >= 2 && u8[0] === 0 && u8[1] === 0xfe) {
    return decodeFastRootArray(u8) as T;
  }
  decState.depth = 0;
  const decA = decSlotA;
  if (decA !== null) {
    const out = decA(u8);
    if (out !== null) return out as T;
  }
  const decB = decSlotB;
  if (decB !== null && decB !== decA) {
    const out = decB(u8);
    if (out !== null) {
      decSlotA = decB;
      decSlotB = decA;
      return out as T;
    }
  }
  return decodeFastSlow(u8) as T;
}

interface ManyDecoderEntry {
  readonly header: Uint8Array;
  readonly fields: readonly HeaderField[];
  readonly end: number;
  readonly minRow: number;
  readonly stringCount: number;
  readonly hasComposite: boolean;
  readonly tailMin: readonly number[];
  decode: CheckedManyDecoder | null;
  uses: number;
}

const manyDecoderCache = new Map<string, ManyDecoderEntry>();
const compManyDecoderCache = new Map<string, ManyDecoderEntry>();
// Two LRU slots per frame kind so alternating shapes stay on compiled decoders.
let manyDecSlotA: CheckedManyDecoder | null = null;
let manyDecSlotB: CheckedManyDecoder | null = null;
let compManyDecSlotA: CheckedManyDecoder | null = null;
let compManyDecSlotB: CheckedManyDecoder | null = null;

function decodeFastManySlow(u8: Uint8Array): Record<string, unknown>[] {
  const rawEnd = scanHeader(u8, 0);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const key = headerKey(u8, 0, end);
  let entry = manyDecoderCache.get(key);
  if (entry === undefined) {
    const header = u8.slice(0, end);
    const fields = parseHeader(u8, 0, end);
    const { minRow, stringCount, hasComposite, tailMin } = minRowInfo(fields, false);
    entry = { header, fields, end, minRow, stringCount, hasComposite, tailMin, decode: null, uses: 0 };
    if (manyDecoderCache.size >= MAX_CACHED_DECODERS) {
      const oldest = manyDecoderCache.keys().next().value;
      if (oldest !== undefined) manyDecoderCache.delete(oldest);
    }
    manyDecoderCache.set(key, entry);
  } else {
    touchCache(manyDecoderCache, key, MAX_CACHED_DECODERS);
  }
  entry.uses++;
  if (entry.uses >= 2 && entry.decode === null) {
    entry.decode = compileManyDecoder(entry.header, entry.fields, entry.end, false);
  }
  const decoder = entry.decode;
  if (decoder !== null) {
    manyDecSlotB = manyDecSlotA;
    manyDecSlotA = decoder;
    return decoder(u8)!;
  }
  return decodeManyFast(u8, end, entry.fields, entry.minRow, entry.stringCount, entry.hasComposite, entry.tailMin, false);
}

function decodeFastCompositeManySlow(u8: Uint8Array): Record<string, unknown>[] {
  const rawEnd = scanHeader(u8, 3);
  const end = rawEnd < 0 ? -rawEnd : rawEnd;
  const key = headerKey(u8, 3, end);
  let entry = compManyDecoderCache.get(key);
  if (entry === undefined) {
    const header = u8.slice(0, end);
    const fields = parseHeader(u8, 3, end);
    const { minRow, stringCount, hasComposite, tailMin } = minRowInfo(fields, true);
    entry = { header, fields, end, minRow, stringCount, hasComposite, tailMin, decode: null, uses: 0 };
    if (compManyDecoderCache.size >= MAX_CACHED_DECODERS) {
      const oldest = compManyDecoderCache.keys().next().value;
      if (oldest !== undefined) compManyDecoderCache.delete(oldest);
    }
    compManyDecoderCache.set(key, entry);
  } else {
    touchCache(compManyDecoderCache, key, MAX_CACHED_DECODERS);
  }
  entry.uses++;
  if (entry.uses >= 2 && entry.decode === null) {
    entry.decode = compileManyDecoder(entry.header, entry.fields, entry.end, true);
  }
  const decoder = entry.decode;
  if (decoder !== null) {
    compManyDecSlotB = compManyDecSlotA;
    compManyDecSlotA = decoder;
    return decoder(u8)!;
  }
  return decodeManyFast(u8, end, entry.fields, entry.minRow, entry.stringCount, entry.hasComposite, entry.tailMin, true);
}

export function decodeFastMany(input: Uint8Array | ArrayBuffer): Record<string, unknown>[] { // NOSONAR: hot-path state machine
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  decState.depth = 0;
  if (u8.byteLength >= 3 && u8[0] === 0 && u8[1] === 0xfe && u8[2] === 1) {
    const decA = compManyDecSlotA;
    if (decA !== null) {
      const out = decA(u8);
      if (out !== null) return out;
    }
    const decB = compManyDecSlotB;
    if (decB !== null && decB !== decA) {
      const out = decB(u8);
      if (out !== null) {
        compManyDecSlotA = decB;
        compManyDecSlotB = decA;
        return out;
      }
    }
    return decodeFastCompositeManySlow(u8);
  }
  if (u8.byteLength >= 2 && u8[0] === 0 && u8[1] === 0xfe) {
    decState.pos = 2;
    const kind = u8.byteLength > 2 ? u8[2]! : -1;
    const out = readArrayAt(u8);
    if (decState.pos !== u8.byteLength) throwTrailing();
    if (kind !== 2) {
      for (const item of out) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error('Collection frame does not contain objects');
        }
      }
    }
    return out as Record<string, unknown>[];
  }
  const decA = manyDecSlotA;
  if (decA !== null) {
    const out = decA(u8);
    if (out !== null) return out;
  }
  const decB = manyDecSlotB;
  if (decB !== null && decB !== decA) {
    const out = decB(u8);
    if (out !== null) {
      manyDecSlotA = decB;
      manyDecSlotB = decA;
      return out;
    }
  }
  return decodeFastManySlow(u8);
}
