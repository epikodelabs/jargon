import { describe, expect, it } from 'vitest';
import { decode, decodeMany, defineSchema, encode, encodeMany } from '../src/index.js';

type User = { id: number; name: string; active: boolean; extra?: unknown };
const schema = defineSchema<User>(['id', 'name', 'active']);

describe('binary object codec', () => {
  it('round-trips an object using an explicit schema', () => {
    const input: User = { id: 42, name: 'Alice', active: true };
    expect(decode<User>(encode(input, { schema }))).toEqual(input);
  });
  it('round-trips nested values and special primitives', () => {
    const input = { nil: null, missing: undefined, bigint: 12345678901234567890n, date: new Date(1234), list: [1, 'x', false], nested: { ok: true } };
    const output = decode(encode(input));
    expect(output).toEqual(input);
  });
  it('round-trips collections in tuple mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { schema }))).toEqual(input);
  });
  it('round-trips collections in column mode', () => {
    const input = [{ id: 1, name: 'A', active: true }, { id: 2, name: 'B', active: false }];
    expect(decodeMany<User>(encodeMany(input, { schema, mode: 'columns' }))).toEqual(input);
  });
  it('supports empty collections with an explicit schema', () => {
    expect(decodeMany<User>(encodeMany([], { schema, mode: 'columns' }))).toEqual([]);
  });
  it('rejects truncated data', () => {
    const bytes = new Uint8Array(encode({ x: 1 }));
    expect(() => decode(bytes.subarray(0, bytes.length - 1))).toThrow();
  });
});
