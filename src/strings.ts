import type { Reader } from './reader.js';
import type { Writer } from './writer.js';

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Writes a varuint byte length followed by UTF-8 bytes directly into the writer buffer. */
export function writeUtf8String(value: string, writer: Writer): void {
  writer.utf8String(value);
}

/** Reads a varuint byte length followed by UTF-8 bytes. */
export function readUtf8String(reader: Reader, tooLongMessage: string, invalidMessage: string): string {
  return reader.readUtf8String(tooLongMessage, invalidMessage);
}
