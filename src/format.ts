import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';

export const MAGIC = 0x5842; // "BX" in little-endian byte order
export const FORMAT_VERSION = 1;
export const enum BodyMode { Object = 0, Tuples = 1, Columns = 2 }

export interface FrameHeader { mode: BodyMode; schemaVersion: number; fields: string[]; }

const encoder = new TextEncoder();

// Header bytes are cached per (field layout, mode, schemaVersion). Field names
// are still written into every frame; only their UTF-8 encoding is reused.
const headerWriteCache = new WeakMap<readonly string[], Map<number, Uint8Array>>();

function encodeHeader(mode: BodyMode, schemaVersion: number, fields: readonly string[]): Uint8Array {
  const writer = new Writer();
  writer.u16(MAGIC); writer.u8(FORMAT_VERSION); writer.u8(0); // flags reserved
  writer.u16(schemaVersion); writer.u8(mode); writer.varuint(fields.length);
  for (const field of fields) {
    const bytes = encoder.encode(field);
    writer.varuint(bytes.length);
    writer.bytes(bytes);
  }
  return new Uint8Array(writer.finish());
}

export function writeHeader(writer: Writer, mode: BodyMode, schemaVersion: number, fields: readonly string[]): void {
  let cached = headerWriteCache.get(fields);
  if (!cached) { cached = new Map(); headerWriteCache.set(fields, cached); }
  const key = mode + schemaVersion * 4;
  let bytes = cached.get(key);
  if (!bytes) { bytes = encodeHeader(mode, schemaVersion, fields); cached.set(key, bytes); }
  writer.bytes(bytes);
}

interface CachedReadHeader { bytes: Uint8Array; header: FrameHeader; }
const MAX_CACHED_READ_HEADERS = 4;
const headerReadCache: CachedReadHeader[] = [];

export function readHeader(reader: Reader): FrameHeader {
  for (const entry of headerReadCache) {
    if (reader.matchesNext(entry.bytes)) {
      reader.skip(entry.bytes.length);
      return entry.header;
    }
  }

  const startPosition = reader.position;
  if (reader.u16() !== MAGIC) throw new BinaryCodecError('Invalid binary-object magic');
  const version = reader.u8(); if (version !== FORMAT_VERSION) throw new BinaryCodecError(`Unsupported format version: ${version}`);
  const flags = reader.u8(); if (flags !== 0) throw new BinaryCodecError('Unsupported header flags');
  const schemaVersion = reader.u16(); const mode = reader.u8();
  if (mode !== BodyMode.Object && mode !== BodyMode.Tuples && mode !== BodyMode.Columns) throw new BinaryCodecError('Unknown body mode');
  const fieldCount = reader.varuint();
  if (fieldCount > reader.limits.maxFields) throw new BinaryCodecError('Field count exceeds maxFields');
  reader.collectionLength(fieldCount, 1);
  const fields: string[] = [];
  for (let i = 0; i < fieldCount; i++) {
    fields.push(reader.readUtf8String('Field name too long', 'Invalid UTF-8 field name'));
  }
  if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Duplicate field names in header');

  const header: FrameHeader = { mode, schemaVersion, fields };
  const bytes = reader.viewAt(startPosition, reader.position - startPosition).slice();
  headerReadCache.unshift({ bytes, header });
  if (headerReadCache.length > MAX_CACHED_READ_HEADERS) headerReadCache.pop();
  return header;
}
