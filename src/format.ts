import { BinaryCodecError } from './errors.js';
import { Reader } from './reader.js';
import { utf8Decoder, writeUtf8String } from './strings.js';
import { Writer } from './writer.js';

export const MAGIC = 0x5842; // "BX" in little-endian byte order
export const FORMAT_VERSION = 1;
/** Header flag: field names are omitted from the frame and come from the decoder's schema. */
export const FLAG_SCHEMA_FIELDS = 0x01;
export const enum BodyMode { Object = 0, Tuples = 1, Columns = 2 }

export interface FrameHeader { mode: BodyMode; schemaVersion: number; fields: string[]; }

type SchemaLike = { readonly fields: readonly string[]; readonly version: number };

export function writeHeader(writer: Writer, mode: BodyMode, schemaVersion: number, fields: readonly string[], omitFieldNames = false): void {
  writer.u16(MAGIC); writer.u8(FORMAT_VERSION); writer.u8(omitFieldNames ? FLAG_SCHEMA_FIELDS : 0);
  writer.u16(schemaVersion); writer.u8(mode); writer.varuint(fields.length);
  if (!omitFieldNames) for (const field of fields) writeUtf8String(field, writer);
}

export function readHeader(reader: Reader, schema?: SchemaLike): FrameHeader {
  if (reader.u16() !== MAGIC) throw new BinaryCodecError('Invalid binary-object magic');
  const version = reader.u8(); if (version !== FORMAT_VERSION) throw new BinaryCodecError(`Unsupported format version: ${version}`);
  const flags = reader.u8(); if ((flags & ~FLAG_SCHEMA_FIELDS) !== 0) throw new BinaryCodecError('Unsupported header flags');
  const schemaVersion = reader.u16(); const mode = reader.u8();
  if (mode !== BodyMode.Object && mode !== BodyMode.Tuples && mode !== BodyMode.Columns) throw new BinaryCodecError('Unknown body mode');
  const fieldCount = reader.varuint();
  if (fieldCount > reader.limits.maxFields) throw new BinaryCodecError('Field count exceeds maxFields');
  let fields: string[];
  if ((flags & FLAG_SCHEMA_FIELDS) !== 0) {
    if (!schema) throw new BinaryCodecError('Frame omits field names; a schema is required to decode it');
    if (schema.fields.length !== fieldCount) throw new BinaryCodecError('Schema field count does not match frame');
    fields = [...schema.fields];
    if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Duplicate field names in schema');
  } else {
    fields = [];
    for (let i = 0; i < fieldCount; i++) {
      const length = reader.varuint(); if (length > reader.limits.maxStringBytes) throw new BinaryCodecError('Field name too long');
      try { fields.push(utf8Decoder.decode(reader.bytes(length))); } catch { throw new BinaryCodecError('Invalid UTF-8 field name'); }
    }
    if (new Set(fields).size !== fields.length) throw new BinaryCodecError('Duplicate field names in header');
  }
  return { mode, schemaVersion, fields };
}
