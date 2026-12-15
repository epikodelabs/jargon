import { BinaryCodecError } from './errors.js';
import type { Reader } from './reader.js';
import type { Writer } from './writer.js';

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// Reused encode target so writing a string does not allocate a fresh Uint8Array.
let scratch = new Uint8Array(256);

/** Writes a varuint byte length followed by the UTF-8 bytes of `value`. */
export function writeUtf8String(value: string, writer: Writer): void {
  const maxBytes = value.length * 3;
  if (maxBytes > scratch.length) scratch = new Uint8Array(Math.max(maxBytes, scratch.length * 2));
  const { written } = utf8Encoder.encodeInto(value, scratch);
  writer.varuint(written);
  writer.bytes(scratch.subarray(0, written));
}

/** Reads a varuint byte length followed by UTF-8 bytes. */
export function readUtf8String(reader: Reader, tooLongMessage: string, invalidMessage: string): string {
  const length = reader.varuint();
  if (length > reader.limits.maxStringBytes) throw new BinaryCodecError(tooLongMessage);
  try { return utf8Decoder.decode(reader.bytes(length)); }
  catch { throw new BinaryCodecError(invalidMessage); }
}
