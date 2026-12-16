/// <reference types="jasmine" />

import { decodeSimple, decodeSimpleMany, encodeSimple, encodeSimpleMany } from '../src/simple.js';

describe('simple.ts stress benchmarks (informational)', () => {
  it('stress benchmarks all simple.ts methods with stable medians (informational)', async () => {
    type FlatKind = 'ascii' | 'unicode' | 'numeric' | 'mixed';
    interface StressRow {
      method: string;
      workload: string;
      items: number;
      'B/op': number;
      'ns/op min': number;
      'ns/op med': number;
      'ns/item min': number;
      'MB/s min': number;
      'MAD %': number;
      iters: number;
    }
    const results: StressRow[] = [];
    const ROUNDS = 11;
    const TARGET_MS = 6;
    const WARMUP_MS = 40;
    const MAX_ITERATIONS = 1_000_000;
    let sink: unknown;

    const median = (values: readonly number[]): number => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[sorted.length >> 1]!;
    };

    const measure = (fn: () => unknown): { minNs: number; medianNs: number; noise: number; iterations: number } => {
      const warmStart = performance.now();
      do {
        sink = fn();
      } while (performance.now() - warmStart < WARMUP_MS);

      let iterations = 1;
      for (;;) {
        const start = performance.now();
        for (let i = 0; i < iterations; i++) sink = fn();
        const elapsed = performance.now() - start;
        if (elapsed >= TARGET_MS || iterations >= MAX_ITERATIONS) break;
        const scale = elapsed > 0.05 ? TARGET_MS / elapsed : 20;
        iterations = Math.min(MAX_ITERATIONS, Math.max(iterations + 1, Math.ceil(iterations * Math.min(10, scale))));
      }

      const samples: number[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const start = performance.now();
        for (let i = 0; i < iterations; i++) sink = fn();
        const elapsed = performance.now() - start;
        samples.push((elapsed * 1_000_000) / iterations);
      }
      samples.sort((a, b) => a - b);
      const minNs = samples[0]!;
      const medianNs = samples[samples.length >> 1]!;
      const mad = median(samples.map((value) => Math.abs(value - medianNs)));
      return {
        minNs,
        medianNs,
        noise: medianNs > 0 ? (mad / medianNs) * 100 : 0,
        iterations,
      };
    };

    const record = (method: string, workload: string, items: number, bytesPerOp: number, fn: () => unknown): void => {
      const { minNs, medianNs, noise, iterations } = measure(fn);
      results.push({
        method,
        workload,
        items,
        'B/op': bytesPerOp,
        'ns/op min': Number(minNs.toFixed(2)),
        'ns/op med': Number(medianNs.toFixed(2)),
        'ns/item min': Number((minNs / items).toFixed(2)),
        'MB/s min': Number(((bytesPerOp * 1000) / minNs).toFixed(1)),
        'MAD %': Number(noise.toFixed(1)),
        iters: iterations,
      });
    };

    const makeFlat = (kind: FlatKind, fieldCount: number, index: number): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      for (let i = 0; i < fieldCount; i++) {
        const key = `f${i}`;
        if (kind === 'ascii') value[key] = `text-${index}-${i}`;
        else if (kind === 'unicode') value[key] = `значение-${index}-${i}-世界`;
        else if (kind === 'numeric') value[key] = i % 2 === 0 ? index * 31 + i : (index + i) * 1.25;
        else if (i % 4 === 0) value[key] = index % 2 === 0;
        else if (i % 4 === 1) value[key] = index * 13 + i;
        else if (i % 4 === 2) value[key] = (index + i) * 0.5;
        else value[key] = `row-${index}-${i}`;
      }
      return value;
    };
    const makeRows = (kind: FlatKind, fieldCount: number, rowCount: number): Record<string, unknown>[] =>
      Array.from({ length: rowCount }, (_, i) => makeFlat(kind, fieldCount, i));

    const stringTierSample: Record<string, unknown> = { id: 1 };
    const tierStrings = [
      '', 'a', 'ab', 'abc', 'abcd', 'abcde', 'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghi', 'abcdefghij', 'abcdefghijk',
      'é', 'aé', '€€', '世界', 'a世界', 'abc世界', '😀', 'a😀', '😀😀', 'a\0b', '\uFEFFbom', '\uFEFFabcdefghijklmnopqrst',
    ];
    for (let i = 0; i < tierStrings.length; i++) stringTierSample[`s${i}`] = tierStrings[i]!;

    const booleanSample: Record<string, unknown> = {};
    for (let i = 0; i < 6; i++) booleanSample[`b${i}`] = i % 2 === 0;

    const nonAsciiKeysSample: Record<string, unknown> = {
      'ключ': 1, '世界': 'value', 'café': true, 'emoji😀': 2.5, '日本語のキー': 'текст',
    };

    const wideSample: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      if (i % 4 === 0) wideSample[`f${i}`] = i % 8 === 0;
      else if (i % 4 === 1) wideSample[`f${i}`] = i * 31 - 1000;
      else if (i % 4 === 2) wideSample[`f${i}`] = i * 0.125 - 2.5;
      else wideSample[`f${i}`] = i % 3 === 0 ? `值-${i}-é-😀` : `value-${i}`;
    }

    const primitiveArraysSample: Record<string, unknown> = {
      bools: Array.from({ length: 30 }, (_, i) => i % 2 === 0),
      ints: Array.from({ length: 30 }, (_, i) => i * 17 - 50),
      floats: Array.from({ length: 30 }, (_, i) => i * 1.25 - 3.5),
      strs: Array.from({ length: 30 }, (_, i) => `val-${i}`),
      unicode: Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? 'héllo' : i % 3 === 1 ? '世界' : '😀')),
      matrix: [[1, 2, 3], [4, 5, 6], [7, 8, 9]],
    };

    const nestedSample: Record<string, unknown> = {
      id: 42,
      name: 'root',
      active: true,
      meta: {
        depth: 1,
        score: 12.5,
        tags: ['alpha', 'beta', '世界'],
        child: { id: 2, label: 'child', ok: false, weights: [1, 2.5, 3] },
      },
      users: Array.from({ length: 20 }, (_, i) => ({
        id: i, name: `user-${i}`, admin: i % 5 === 0, score: i * 1.5,
      })),
    };

    const heteroSample: Record<string, unknown> = {
      mixed: [1, 2.5, true, 'text', '', 'héllo', '😀', { id: 1, nested: [false, 'x', 3.25] }, [1, 'two', { deep: true }]],
      pairs: [[1, 2], [3, 4.5], ['a', 'b']],
      empty: [],
    };

    const singleCases: { name: string; sample: Record<string, unknown> }[] = [
      { name: 'flat mixed 3 fields', sample: makeFlat('mixed', 3, 1) },
      { name: 'flat mixed 6 fields', sample: makeFlat('mixed', 6, 1) },
      { name: 'flat mixed 12 fields', sample: makeFlat('mixed', 12, 1) },
      { name: 'flat mixed 30 fields', sample: makeFlat('mixed', 30, 1) },
      { name: 'flat ascii 6 fields', sample: makeFlat('ascii', 6, 1) },
      { name: 'flat unicode 6 fields', sample: makeFlat('unicode', 6, 1) },
      { name: 'flat numeric 6 fields', sample: makeFlat('numeric', 6, 1) },
      { name: 'flat boolean 6 fields', sample: booleanSample },
      { name: 'string decode tiers (0-24 strings)', sample: stringTierSample },
      { name: 'long ascii string (4 KiB)', sample: { id: 7, enabled: true, payload: 'a'.repeat(4096), note: 'tail' } },
      { name: 'buffer growth (two 40 KiB strings)', sample: { a: 'x'.repeat(40_000), b: 'y'.repeat(40_000) } },
      {
        name: 'long unicode string (1-4 byte chars)',
        sample: { id: 9, label: 'unicode', text: 'héllo-世界-😀-€-'.repeat(256) },
      },
      { name: 'non-ascii keys', sample: nonAsciiKeysSample },
      { name: 'wide object (100 mixed fields)', sample: wideSample },
      { name: 'primitive arrays (30 each + matrix)', sample: primitiveArraysSample },
      { name: 'large numeric array (1000 items)', sample: { values: Array.from({ length: 1000 }, (_, i) => i * 3.5 - 1) } },
      { name: 'nested objects + object array (20 rows)', sample: nestedSample },
      { name: 'heterogeneous / nested arrays', sample: heteroSample },
    ];

    for (const { name, sample } of singleCases) {
      const encoded = encodeSimple(sample).slice();
      expect(decodeSimple(encoded)).toEqual(sample);
      record('encodeSimple', name, 1, encoded.byteLength, () => encodeSimple(sample));
      record('decodeSimple', name, 1, encoded.byteLength, () => decodeSimple(encoded));
    }

    {
      const sample = makeFlat('mixed', 6, 1);
      const encoded = encodeSimple(sample).slice();
      const arrayBuffer = new ArrayBuffer(encoded.byteLength);
      new Uint8Array(arrayBuffer).set(encoded);
      expect(decodeSimple(arrayBuffer)).toEqual(sample);
      record('decodeSimple', 'flat mixed 6 fields [ArrayBuffer]', 1, encoded.byteLength, () => decodeSimple(arrayBuffer));

      const padded = new Uint8Array(encoded.byteLength + 16);
      padded.set(encoded, 8);
      const offsetView = padded.subarray(8, 8 + encoded.byteLength);
      expect(decodeSimple(offsetView)).toEqual(sample);
      record('decodeSimple', 'flat mixed 6 fields [offset view]', 1, encoded.byteLength, () => decodeSimple(offsetView));
    }

    {
      const churnA: Record<string, unknown> = { a: 1, b: 'x', c: true, d: 2.5, e: 4, f: 'y' };
      const churnB: Record<string, unknown> = { a: 'text', b: 2, c: 3.5, d: true, e: 'z', f: 6 };
      const frameA = encodeSimple(churnA).slice();
      const frameB = encodeSimple(churnB).slice();
      expect(decodeSimple(frameA)).toEqual(churnA);
      expect(decodeSimple(frameB)).toEqual(churnB);
      const totalBytes = frameA.byteLength + frameB.byteLength;
      record('encodeSimple', 'alternating types (2 shapes/op)', 2, totalBytes, () => {
        encodeSimple(churnA);
        return encodeSimple(churnB);
      });
      record('decodeSimple', 'alternating types (2 shapes/op)', 2, totalBytes, () => {
        decodeSimple(frameA);
        return decodeSimple(frameB);
      });
    }

    const wideningRows = Array.from({ length: 1000 }, (_, i) => {
      const row = makeFlat('numeric', 6, i);
      if (i % 2 === 0) {
        row.f0 = i;
        row.f1 = i + 0.5;
      } else {
        row.f0 = i + 0.25;
        row.f1 = i;
      }
      return row;
    });
    const heterogeneousRows = Array.from({ length: 500 }, (_, i) => (
      i % 2 === 0
        ? { id: i, label: `row-${i}`, active: i % 4 === 0 }
        : { id: i, score: i * 1.5, tags: ['a', 'b'] }
    ));
    const compositeRows = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      profile: { name: `user-${i}`, scores: [i, i + 0.5] },
      flags: [i % 2 === 0, i % 3 === 0],
    }));

    const mixed1000Rows = makeRows('mixed', 6, 1000);
    const manyCases: { name: string; rows: Record<string, unknown>[] }[] = [
      { name: 'empty collection (0 rows)', rows: [] },
      { name: 'small mixed (10 rows x 6 fields)', rows: makeRows('mixed', 6, 10) },
      { name: 'mixed 1000 rows x 6 fields', rows: mixed1000Rows },
      { name: 'numeric 1000 rows x 6 fields', rows: makeRows('numeric', 6, 1000) },
      { name: 'ascii 1000 rows x 6 fields', rows: makeRows('ascii', 6, 1000) },
      { name: 'unicode 1000 rows x 6 fields', rows: makeRows('unicode', 6, 1000) },
      { name: 'mixed 500 rows x 30 fields', rows: makeRows('mixed', 30, 500) },
      { name: 'mixed 10000 rows x 6 fields', rows: makeRows('mixed', 6, 10_000) },
      { name: 'numeric widening 1000 rows x 6 fields', rows: wideningRows },
      { name: 'heterogeneous rows (500)', rows: heterogeneousRows },
      { name: 'nested/composite rows (200)', rows: compositeRows },
    ];

    for (const { name, rows } of manyCases) {
      const frame = encodeSimpleMany(rows).slice();
      expect(decodeSimpleMany(frame)).toEqual(rows);
      const items = rows.length > 0 ? rows.length : 1;
      record('encodeSimpleMany', name, items, frame.byteLength, () => encodeSimpleMany(rows));
      record('decodeSimpleMany', name, items, frame.byteLength, () => decodeSimpleMany(frame));
    }

    {
      const frame = encodeSimpleMany(mixed1000Rows).slice();
      const padded = new Uint8Array(frame.byteLength + 16);
      padded.set(frame, 8);
      const offsetView = padded.subarray(8, 8 + frame.byteLength);
      expect(decodeSimpleMany(offsetView)).toEqual(mixed1000Rows);
      record('decodeSimpleMany', 'mixed 1000 rows x 6 fields [offset view]', 1000, frame.byteLength,
        () => decodeSimpleMany(offsetView));

      const smallRows = makeRows('mixed', 6, 10);
      const smallFrame = encodeSimpleMany(smallRows).slice();
      const arrayBuffer = new ArrayBuffer(smallFrame.byteLength);
      new Uint8Array(arrayBuffer).set(smallFrame);
      expect(decodeSimpleMany(arrayBuffer)).toEqual(smallRows);
      record('decodeSimpleMany', 'small mixed (10 rows x 6 fields) [ArrayBuffer]', 10, smallFrame.byteLength,
        () => decodeSimpleMany(arrayBuffer));
    }

    expect(results.length).toBeGreaterThan(60);
    expect(sink).toBeDefined();
    console.table(results);

    const proc = (globalThis as { process?: { version?: string; platform?: string; arch?: string } }).process;
    const report = {
      generatedAt: new Date().toISOString(),
      runtime: {
        node: proc?.version ?? 'unknown',
        platform: proc?.platform ?? 'unknown',
        arch: proc?.arch ?? 'unknown',
      },
      config: { rounds: ROUNDS, targetMs: TARGET_MS, warmupMs: WARMUP_MS, maxIterations: MAX_ITERATIONS },
      results,
    };
    const fsSpecifier: string = 'node:fs';
    const { appendFileSync } = await import(fsSpecifier) as {
      appendFileSync: (path: string, data: string) => void;
    };
    const logPath = 'simple.stress.log';
    appendFileSync(logPath, `${JSON.stringify(report)}\n`);
    console.log(`Appended stress benchmark results to ${logPath}`);
  }, 120_000);
});
