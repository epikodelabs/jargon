import type { Reader } from './reader.js';
import type { Writer } from './writer.js';

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

// Reused encode target so writing a non-ASCII string does not allocate a fresh Uint8Array.
let scratch = new Uint8Array(256);

function writeUtf8Slow(value: string, writer: Writer): void {
  const maxBytes = value.length * 3;
  if (maxBytes > scratch.length) scratch = new Uint8Array(Math.max(maxBytes, scratch.length * 2));
  const { written } = utf8Encoder.encodeInto(value, scratch);
  writer.varuint(written);
  writer.bytes(scratch.subarray(0, written));
}

/** Writes a varuint byte length followed by the UTF-8 bytes of `value`. */
export function writeUtf8String(value: string, writer: Writer): void {
  const length = value.length;
  let ascii = true;
  for (let i = 0; i < length; i++) {
    if (value.charCodeAt(i) > 0x7f) { ascii = false; break; }
  }
  if (!ascii) { writeUtf8Slow(value, writer); return; }
  // ASCII bytes equal the UTF-8 bytes, so skip the encoder and its scratch copy.
  writer.varuint(length);
  for (let i = 0; i < length; i++) writer.u8(value.charCodeAt(i));
}

/** Reads a varuint byte length followed by UTF-8 bytes. */
export function readUtf8String(reader: Reader, tooLongMessage: string, invalidMessage: string): string {
  return reader.readUtf8String(tooLongMessage, invalidMessage);
}
