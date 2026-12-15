import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { Writer } from './writer.js';

export const MAGIC = 0x5842; // "BX" in little-endian byte order
export const FORMAT_VERSION = 1;
export const enum BodyMode { Object = 0, Tuples = 1, Columns = 2 }

export interface FrameHeader { mode: BodyMode; schemaVersion: number; fields: string[]; }

export function writeHeader(writer: Writer, mode: BodyMode, schemaVersion: number, fields: readonly string[]): void {
  writer.u16(MAGIC); writer.u8(FORMAT_VERSION); writer.u8(0); // flags reserved
  writer.u16(schemaVersion); writer.u8(mode); writer.varuint(fields.length);
  const encoder = new TextEncoder();
  for (const field of fields) { const bytes = encoder.encode(field); writer.varuint(bytes.length); writer.bytes(bytes); }
}

export function readHeader(reader: Reader): FrameHeader {
  if (reader.u16() !== MAGIC) throw new BinaryCodecError('Invalid binary-object magic');
  const version = reader.u8(); if (version !== FORMAT_VERSION) throw new BinaryCodecError(`Unsupported format version: ${version}`);
  const flags = reader.u8(); if (flags !== 0) throw new BinaryCodecError('Unsupported header flags');
  const schemaVersion = reader.u16(); const mode = reader.u8();
  if (mode !== BodyMode.Object && mode !== BodyMode.Tuples && mode !== BodyMode.Columns) throw new BinaryCodecError('Unknown body mode');
  const fieldCount = reader.varuint();
  if (fieldCount > reader.limits.maxFields) throw new BinaryCodecError('Field count exceeds maxFields');
  reader.collectionLength(fieldCount, 1);
  const decoder = new TextDecoder('utf-8', { fatal: true }); const fields: string[] = [];
  for (let i = 0; i < fieldCount; i++) {
    const length = reader.varuint(); if (length > reader.limits.maxStringBytes) throw new BinaryCodecError('Field name too long');
    try { fields.push(decoder.decode(reader.bytes(length))); } catch { throw new BinaryCodecError('Invalid UTF-8 field name'); }
  }
  if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Duplicate field names in header');
  return { mode, schemaVersion, fields };
}
