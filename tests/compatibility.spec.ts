/// <reference types="jasmine" />

import {
  defaultDecodeLimits,
  decode,
  decodeMany,
  decodeFast,
  decodeFastMany,
  encode,
  encodeMany,
  encodeFast,
  encodeFastMany,
} from '../src/index.js';

const hex = (value: Uint8Array): string =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

const fromHex = (value: string): Uint8Array =>
  new Uint8Array(value.length / 2).map((_, i) => Number.parseInt(value.slice(i * 2, i * 2 + 2), 16));

// Wire-format v1 fixtures. These bytes must remain decodable by all future versions.
const FIXTURES = {
  object: {
    value: { id: 1, name: 'Ada', active: true },
    hex: '02696400046e616d650001616374697665000001000000030041646101',
  },
  array: {
    value: { vals: [null, true, -2, 1.5, 'x', 2n] },
    hex: '0676616c730000000600000007010102feffffff03000000000000f83f040100780900010002',
  },
  extended: {
    hex: '076e696c0008756e6465660009626967000a73796d000b64617465000c6d6170000d736574000e74797065640000000800ab54a98ceb1f0ad202010073000000000000000001000000040100610201000000010000000900010002040400000003000400',
  },
  collection: {
    rows: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
    hex: '02696400046e616d650000020000000100000001004102000000010042',
  },
  emptyCollection: {
    rows: [],
    hex: '0000000000',
  },
};

describe('wire-format compatibility v1', () => {
  it('encodes v1 fixtures byte-for-byte', () => {
    expect(hex(encodeFast(FIXTURES.object.value))).toBe(FIXTURES.object.hex);
    expect(hex(encodeFast(FIXTURES.array.value))).toBe(FIXTURES.array.hex);
    expect(hex(encodeFastMany(FIXTURES.collection.rows))).toBe(FIXTURES.collection.hex);
    expect(hex(encodeFastMany(FIXTURES.emptyCollection.rows))).toBe(FIXTURES.emptyCollection.hex);

    const extendedValue = {
      nil: null,
      undef: undefined,
      big: 12345678901234567890n,
      sym: Symbol.for('s'),
      date: new Date(0),
      map: new Map([['a', 1]]),
      set: new Set([2n]),
      typed: new Uint16Array([3, 4]),
    };
    expect(hex(encodeFast(extendedValue))).toBe(FIXTURES.extended.hex);
  });

  it('decodes v1 fixtures on cold and warmed paths', () => {
    for (let pass = 0; pass < 3; pass++) {
      expect(decodeFast(fromHex(FIXTURES.object.hex))).toEqual(FIXTURES.object.value);
      expect(decodeFast(fromHex(FIXTURES.array.hex))).toEqual(FIXTURES.array.value);
      expect(decodeFastMany(fromHex(FIXTURES.collection.hex))).toEqual(FIXTURES.collection.rows);
      expect(decodeFastMany(fromHex(FIXTURES.emptyCollection.hex))).toEqual([]);
    }

    const extended = decodeFast(fromHex(FIXTURES.extended.hex)) as {
      nil: null;
      undef: undefined;
      big: bigint;
      sym: symbol;
      date: Date;
      map: Map<string, number>;
      set: Set<bigint>;
      typed: Uint16Array;
    };
    expect(extended.nil).toBeNull();
    expect(Object.hasOwn(extended, 'undef')).toBe(true);
    expect(extended.undef).toBeUndefined();
    expect(extended.big).toBe(12345678901234567890n);
    expect(extended.sym).toBe(Symbol.for('s'));
    expect(extended.date).toBeInstanceOf(Date);
    expect(extended.date.getTime()).toBe(0);
    expect(extended.map).toEqual(new Map([['a', 1]]));
    expect([...extended.set]).toEqual([2n]);
    expect(extended.typed).toBeInstanceOf(Uint16Array);
    expect([...extended.typed]).toEqual([3, 4]);
  });

  it('keeps public API and decode-limit defaults compatible', () => {
    expect(defaultDecodeLimits).toEqual({
      maxBytes: 67_108_864,
      maxDepth: 128,
      maxCollectionLength: 1_000_000,
      maxStringBytes: 16_777_216,
      maxFields: 4096,
    });
    const frame = fromHex(FIXTURES.object.hex);
    expect(decode(frame)).toEqual(FIXTURES.object.value);
    expect(decode(new Uint8Array(encode(FIXTURES.object.value)).buffer)).toEqual(FIXTURES.object.value);
    expect(decodeMany(new Uint8Array(encodeMany(FIXTURES.collection.rows)).buffer)).toEqual(FIXTURES.collection.rows);
  });
});
