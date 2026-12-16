import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';

export const MAGIC = 0x5842; // "BX" in little-endian byte order
export const FORMAT_VERSION = 1;
export const FLAG_OMIT_FIELD_NAMES = 0x01;
export const enum BodyMode { Object = 0, Tuples = 1, Columns = 2, TypedColumns = 3 }

const headerEncoder = new TextEncoder();

export interface FrameHeader {
  mode: BodyMode;
  schemaVersion: number;
  fields: string[];
  omitFieldNames: boolean;
  schemaHash: number;
}

/** Deterministic 32-bit FNV-1a fingerprint of ordered field names. */
export function schemaFingerprint(fields: readonly string[]): number {
  let hash = 0x811c9dc5;
  hash = Math.imul(hash ^ fields.length, 0x01000193);
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    hash = Math.imul(hash ^ field.length, 0x01000193);
    for (let j = 0; j < field.length; j++) {
      hash = Math.imul(hash ^ field.charCodeAt(j), 0x01000193);
    }
  }
  return hash >>> 0;
}

// Header bytes are cached per (field layout, mode, schemaVersion, omitFieldNames).
const headerWriteCache = new WeakMap<readonly string[], Map<number, Uint8Array>>();
let lastWriteFields: readonly string[] | null = null;
let lastWriteKey = -1;
let lastWriteBytes: Uint8Array | null = null;

function encodeHeader(
  mode: BodyMode,
  schemaVersion: number,
  fields: readonly string[],
  omitFieldNames: boolean,
): Uint8Array {
  const writer = new Writer();
  writer.u16(MAGIC);
  writer.u8(FORMAT_VERSION);
  writer.u8(omitFieldNames ? FLAG_OMIT_FIELD_NAMES : 0);
  writer.u16(schemaVersion);
  writer.u8(mode);
  if (omitFieldNames) {
    writer.u32(schemaFingerprint(fields));
  } else {
    writer.varuint(fields.length);
    for (let i = 0; i < fields.length; i++) {
      writer.writeUtf8(fields[i]!);
    }
  }
  return new Uint8Array(writer.finish());
}

export function getHeaderBytes(
  mode: BodyMode,
  schemaVersion: number,
  fields: readonly string[],
  omitFieldNames = false,
): Uint8Array {
  if (!Number.isInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > 0xffff) {
    throw new BinaryCodecError('Schema version must be uint16');
  }
  const key = (mode & 0x0f) | (omitFieldNames ? 0x10 : 0) | (schemaVersion * 32);
  if (fields === lastWriteFields && key === lastWriteKey && lastWriteBytes !== null) {
    return lastWriteBytes;
  }
  let cached = headerWriteCache.get(fields);
  if (!cached) { cached = new Map(); headerWriteCache.set(fields, cached); }
  let bytes = cached.get(key);
  if (!bytes) {
    bytes = encodeHeader(mode, schemaVersion, fields, omitFieldNames);
    cached.set(key, bytes);
  }
  lastWriteFields = fields;
  lastWriteKey = key;
  lastWriteBytes = bytes;
  return bytes;
}

export function writeHeader(
  writer: Writer,
  mode: BodyMode,
  schemaVersion: number,
  fields: readonly string[],
  omitFieldNames = false,
): void {
  writer.bytes(getHeaderBytes(mode, schemaVersion, fields, omitFieldNames));
}

interface CachedReadHeader { bytes: Uint8Array; header: FrameHeader; maxFieldNameBytes: number; }
const MAX_CACHED_READ_HEADERS = 16;
const headerReadCache: CachedReadHeader[] = [];
const EMPTY_FIELDS: string[] = Object.freeze([]) as unknown as string[];
const lastCompactBytes = new Uint8Array(11);
let lastCompactHeader: FrameHeader | null = null;

export function readHeader(reader: Reader): FrameHeader {
  if (lastCompactHeader !== null && reader.matchesNext(lastCompactBytes)) {
    reader.skip(11);
    return lastCompactHeader;
  }
  for (let i = 0; i < headerReadCache.length; i++) {
    const entry = headerReadCache[i]!;
    if (reader.matchesNext(entry.bytes)) {
      const fieldCount = entry.header.fields.length;
      if (fieldCount > reader.limits.maxFields ||
          fieldCount > reader.limits.maxCollectionLength ||
          entry.maxFieldNameBytes > reader.limits.maxStringBytes) {
        break;
      }
      reader.skip(entry.bytes.length);
      if (i > 0) {
        headerReadCache.splice(i, 1);
        headerReadCache.unshift(entry);
      }
      return entry.header;
    }
  }

  const startPosition = reader.position;
  if (reader.u16() !== MAGIC) throw new BinaryCodecError('Invalid binary-object magic');
  const version = reader.u8(); if (version !== FORMAT_VERSION) throw new BinaryCodecError(`Unsupported format version: ${version}`);
  const flags = reader.u8();
  if (flags !== 0 && flags !== FLAG_OMIT_FIELD_NAMES) {
    throw new BinaryCodecError('Unsupported header flags');
  }
  const omitFieldNames = flags === FLAG_OMIT_FIELD_NAMES;
  const schemaVersion = reader.u16();
  const mode = reader.u8();
  if (mode !== BodyMode.Object && mode !== BodyMode.Tuples && mode !== BodyMode.Columns && mode !== BodyMode.TypedColumns) {
    throw new BinaryCodecError('Unknown body mode');
  }

  if (omitFieldNames) {
    const schemaHash = reader.u32();
    const header: FrameHeader = { mode, schemaVersion, fields: EMPTY_FIELDS, omitFieldNames: true, schemaHash };
    lastCompactBytes.set(reader.viewAt(startPosition, 11));
    lastCompactHeader = header;
    return header;
  }

  const fieldCount = reader.varuint();
  if (fieldCount > reader.limits.maxFields) throw new BinaryCodecError('Field count exceeds maxFields');
  reader.collectionLength(fieldCount, 1);
  const fields: string[] = new Array(fieldCount);
  let maxFieldNameBytes = 0;
  for (let i = 0; i < fieldCount; i++) {
    const field = reader.readKeyString('Field name too long', 'Invalid UTF-8 field name');
    fields[i] = field;
    const nameBytes = headerEncoder.encode(field).byteLength;
    if (nameBytes > maxFieldNameBytes) maxFieldNameBytes = nameBytes;
  }
  if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Duplicate field names in header');

  const header: FrameHeader = { mode, schemaVersion, fields, omitFieldNames: false, schemaHash: 0 };
  const bytes = reader.viewAt(startPosition, reader.position - startPosition).slice();
  headerReadCache.unshift({ bytes, header, maxFieldNameBytes });
  if (headerReadCache.length > MAX_CACHED_READ_HEADERS) headerReadCache.pop();
  return header;
}
