// Benchmark: binary-object-codec vs JSON (JSON.stringify / JSON.parse).
// Run with: npm run bench  (builds dist first, then runs this file)
//
// Every workload uses JSON-representable data and is verified to round-trip
// through both the codec and JSON before any timing starts.

import { encode, decode, encodeMany, decodeMany, defineSchema } from '../dist/index.js';

// ---------------------------------------------------------------------------
// Deterministic data generation
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(0x5eed1234);
const int = (min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (items) => items[Math.floor(rng() * items.length)];
const round = (value, decimals) => Math.round(value * 10 ** decimals) / 10 ** decimals;

// 1. Single object ----------------------------------------------------------
const userSchema = defineSchema(['id', 'name', 'email', 'active', 'score'], 1);
const user = {
  id: 104729,
  name: 'Alice Mercer',
  email: 'alice.mercer@example.com',
  active: true,
  score: 98.75,
};

// 2. Flat user records ------------------------------------------------------
const FIRST_NAMES = ['Alice', 'Bob', 'Carol', 'David', 'Emma', 'Frank', 'Grace', 'Hector', 'Iris', 'Jonas',
  'Klara', 'Liam', 'Mina', 'Noah', 'Olga', 'Priya', 'Quinn', 'Rosa', 'Sven', 'Tara'];
const LAST_NAMES = ['Adams', 'Baker', 'Castro', 'Dunn', 'Evans', 'Fischer', 'Gomez', 'Hughes', 'Ito', 'Jensen',
  'Khan', 'Lopez', 'Meyer', 'Novak', 'Ortiz', 'Patel', 'Quinn', 'Rossi', 'Silva', 'Tran'];
const TAGS = ['beta', 'vip', 'trial', 'enterprise', 'mobile', 'web', 'api', 'partner', 'internal', 'legacy', 'new', 'churn-risk'];

const users = Array.from({ length: 1000 }, (_, index) => {
  const tags = [];
  const tagCount = int(0, 3);
  while (tags.length < tagCount) {
    const tag = pick(TAGS);
    if (!tags.includes(tag)) tags.push(tag);
  }
  return {
    id: index + 1,
    name: `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}`,
    active: rng() < 0.6,
    score: round(rng() * 100, 2),
    tags,
  };
});
const userRecordSchema = defineSchema(['id', 'name', 'active', 'score', 'tags'], 1);

// 3. Numeric metrics --------------------------------------------------------
const metrics = Array.from({ length: 5000 }, (_, index) => ({
  ts: 1_700_000_000_000 + index * 1000 + int(0, 999),
  value: round((rng() - 0.5) * 200, 4),
  count: int(0, 255),
}));
const metricSchema = defineSchema(['ts', 'value', 'count'], 1);

// 4. Text-heavy catalog -----------------------------------------------------
const CATEGORIES = ['electronics', 'books', 'home', 'garden', 'toys', 'clothing', 'sports', 'outdoors'];
const ADJECTIVES = ['Compact', 'Wireless', 'Ergonomic', 'Stainless', 'Portable', 'Eco', 'Premium', 'Classic', 'Smart', 'Durable', 'Lightweight', 'Adjustable'];
const NOUNS = ['Blender', 'Headphones', 'Notebook', 'Lamp', 'Backpack', 'Kettle', 'Desk', 'Speaker', 'Monitor', 'Chair', 'Bottle', 'Charger'];
const SKU_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeSku() {
  let suffix = '';
  for (let i = 0; i < 4; i++) suffix += SKU_CHARS[Math.floor(rng() * SKU_CHARS.length)];
  return `SKU-${int(10000, 99999)}-${suffix}`;
}

const catalog = Array.from({ length: 500 }, () => {
  const category = pick(CATEGORIES);
  const noun = pick(NOUNS).toLowerCase();
  return {
    sku: makeSku(),
    title: `${pick(ADJECTIVES)} ${pick(ADJECTIVES).toLowerCase()} ${pick(NOUNS)}`,
    description: `Built with ${pick(ADJECTIVES).toLowerCase()} materials and a ${pick(ADJECTIVES).toLowerCase()} design, this ${noun} delivers reliable performance for ${category} enthusiasts. ` +
      `Backed by a ${int(1, 5)}-year warranty and ships in recyclable packaging.`,
    category,
    price: round(rng() * 500, 2),
    inStock: rng() < 0.7,
  };
});
const productSchema = defineSchema(['sku', 'title', 'description', 'category', 'price', 'inStock'], 1);

// 5. Nested config object ---------------------------------------------------
const ROUTE_NAMES = ['users', 'orders', 'products', 'sessions', 'events', 'payments', 'reports', 'search'];
const FEATURE_NAMES = ['http2', 'grpc', 'webhooks', 'rateLimiting', 'circuitBreaker', 'tracing', 'metrics', 'auditLog', 'ipAllowlist', 'botProtection', 'cors', 'compression'];

const config = {
  name: 'edge-gateway',
  version: 3,
  enabled: true,
  limits: {
    maxConnections: 1024,
    maxRequestBytes: 1048576,
    rateLimit: { windowMs: 60000, max: 500, burst: 50 },
    timeouts: [100, 250, 1000, 5000],
  },
  tls: {
    enabled: true,
    minVersion: '1.2',
    ciphers: ['TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256', 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256'],
    certificate: null,
  },
  routes: ROUTE_NAMES.map((route, index) => ({
    path: `/api/v${int(1, 3)}/${route}${index > 3 ? '/:id' : ''}`,
    methods: index % 3 === 0 ? ['GET', 'POST'] : index % 3 === 1 ? ['GET'] : ['PUT', 'PATCH', 'DELETE'],
    auth: { required: index % 4 !== 0, roles: index % 2 === 0 ? ['admin', 'user'] : ['admin'] },
    retries: int(0, 5),
    timeoutMs: pick([1000, 2500, 5000, 10000]),
    cacheable: rng() < 0.5,
  })),
  logging: {
    level: pick(['debug', 'info', 'warn']),
    sinks: [
      { type: 'stdout', format: 'json', color: false },
      { type: 'file', path: '/var/log/edge/gateway.log', rotate: { sizeMb: 64, keep: 7, compress: true } },
    ],
  },
  features: Object.fromEntries(FEATURE_NAMES.map((name) => [name, rng() < 0.5])),
};

// 6. Full-precision float payload ------------------------------------------
const waveform = {
  sampleRate: 48000,
  channels: 2,
  samples: Array.from({ length: 20000 }, (_, i) => Math.sin(i * 0.013) + Math.sin(i * 0.071) * 0.3 + (rng() - 0.5) * 0.1),
};

// ---------------------------------------------------------------------------
// Correctness checks (run once per workload/variant before timing)
// ---------------------------------------------------------------------------

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function assertRoundTrip(actual, expected, context) {
  if (!deepEqual(actual, expected)) throw new Error(`Round-trip mismatch: ${context}`);
}

// ---------------------------------------------------------------------------
// Workloads
// ---------------------------------------------------------------------------

const workloads = [
  {
    name: 'single-user',
    description: 'single object, 5 mixed fields',
    data: user,
    probe: (result) => result.id + result.name.length,
    variants: [
      { label: 'object (inferred)', kind: 'single' },
      { label: 'object (schema)', kind: 'single', schema: userSchema },
      { label: 'object (schema, omit names)', kind: 'single', schema: userSchema, omitFieldNames: true },
    ],
  },
  {
    name: 'users-1k',
    description: '1,000 flat records: int, string, bool, float, string[]',
    data: users,
    probe: (result) => result.length + result[0].id,
    variants: [
      { label: 'tuples (schema)', kind: 'collection', mode: 'tuples', schema: userRecordSchema },
      { label: 'columns (schema)', kind: 'collection', mode: 'columns', schema: userRecordSchema },
      { label: 'tuples (inferred)', kind: 'collection', mode: 'tuples' },
      { label: 'tuples (schema, omit names)', kind: 'collection', mode: 'tuples', schema: userRecordSchema, omitFieldNames: true },
    ],
  },
  {
    name: 'metrics-5k',
    description: '5,000 numeric rows: epoch-ms int, float, small int',
    data: metrics,
    probe: (result) => result.length + result[0].ts,
    variants: [
      { label: 'tuples (schema)', kind: 'collection', mode: 'tuples', schema: metricSchema },
      { label: 'columns (schema)', kind: 'collection', mode: 'columns', schema: metricSchema },
    ],
  },
  {
    name: 'catalog-500',
    description: '500 text-heavy product records',
    data: catalog,
    probe: (result) => result.length + result[0].sku.length,
    variants: [
      { label: 'tuples (schema)', kind: 'collection', mode: 'tuples', schema: productSchema },
      { label: 'columns (schema)', kind: 'collection', mode: 'columns', schema: productSchema },
    ],
  },
  {
    name: 'nested-config',
    description: 'single nested object: objects, arrays, nulls, booleans',
    data: config,
    probe: (result) => result.routes.length + result.version,
    variants: [{ label: 'object (inferred)', kind: 'single' }],
  },
  {
    name: 'waveform-20k',
    description: 'single object with 20,000 full-precision float64 samples',
    data: waveform,
    probe: (result) => result.samples.length + result.sampleRate,
    variants: [{ label: 'object (inferred)', kind: 'single' }],
  },
];

function makeCodecOps(workload, variant) {
  const encodeOptions = {};
  if (variant.schema) encodeOptions.schema = variant.schema;
  if (variant.kind === 'collection') encodeOptions.mode = variant.mode;
  if (variant.omitFieldNames) encodeOptions.omitFieldNames = true;
  const decodeOptions = variant.schema ? { schema: variant.schema } : undefined;

  const bytes = variant.kind === 'single'
    ? encode(workload.data, encodeOptions)
    : encodeMany(workload.data, encodeOptions);
  const roundTripped = variant.kind === 'single'
    ? decode(bytes, decodeOptions)
    : decodeMany(bytes, decodeOptions);
  assertRoundTrip(roundTripped, workload.data, `${workload.name} / ${variant.label}`);

  const encodeFn = variant.kind === 'single'
    ? () => encode(workload.data, encodeOptions).byteLength
    : () => encodeMany(workload.data, encodeOptions).byteLength;
  const decodeFn = variant.kind === 'single'
    ? () => workload.probe(decode(bytes, decodeOptions))
    : () => workload.probe(decodeMany(bytes, decodeOptions));

  return { bytes: bytes.byteLength, encodeFn, decodeFn };
}

// ---------------------------------------------------------------------------
// Timing harness
// ---------------------------------------------------------------------------

const WARMUP_MS = 100;
const SAMPLE_MS = 70;
const SAMPLES = 5;
let sink = 0;

// Returns median operations per second. fn() must return a number that is
// folded into `sink` so the work cannot be optimized away.
function measure(fn) {
  let iterations = 1;
  let elapsedMs = 0;

  while (elapsedMs < WARMUP_MS) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) sink = (sink + fn()) | 0;
    elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (elapsedMs < WARMUP_MS) {
      const factor = elapsedMs > 0 ? Math.min(10, Math.max(2, WARMUP_MS / elapsedMs)) : 2;
      iterations = Math.ceil(iterations * factor);
    }
  }

  iterations = Math.max(1, Math.ceil(iterations * (SAMPLE_MS / elapsedMs)));
  const rates = [];
  for (let sample = 0; sample < SAMPLES; sample++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) sink = (sink + fn()) | 0;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    rates.push((iterations * 1000) / ms);
  }
  rates.sort((a, b) => a - b);
  return rates[Math.floor(rates.length / 2)];
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const formatRatio = (value) => `${value.toFixed(2)}x`;

function printWorkload(name, description, rows) {
  const jsonRow = rows[0];
  console.log(`\n${name} — ${description}`);
  const header = ['variant', 'encode ops/s', 'enc vs JSON', 'decode ops/s', 'dec vs JSON', 'bytes', 'size vs JSON'];
  const table = rows.map((row) => [
    row.label,
    numberFormat.format(Math.round(row.encodeOps)),
    row.isJson ? '1.00x' : formatRatio(row.encodeOps / jsonRow.encodeOps),
    numberFormat.format(Math.round(row.decodeOps)),
    row.isJson ? '1.00x' : formatRatio(row.decodeOps / jsonRow.decodeOps),
    numberFormat.format(row.bytes),
    row.isJson ? '1.00x' : formatRatio(row.bytes / jsonRow.bytes),
  ]);
  const widths = header.map((title, column) => Math.max(title.length, ...table.map((line) => line[column].length)));
  const formatLine = (cells) => '  ' + cells
    .map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column])))
    .join('   ');

  console.log(formatLine(header));
  console.log('  ' + widths.map((width) => '-'.repeat(width)).join('   '));
  for (const line of table) console.log(formatLine(line));
}

console.log('Binary Object Codec vs JSON');
console.log(`Node ${process.version} on ${process.platform} ${process.arch}`);
console.log(`Median of ${SAMPLES} samples (~${SAMPLE_MS} ms each) after ${WARMUP_MS} ms warm-up.`);
console.log('Speed vs JSON: > 1.00x is faster than JSON. Size vs JSON: < 1.00x is smaller than JSON.');
console.log('Bytes are UTF-8: JSON.stringify output vs the full binary payload (including field names).');

for (const workload of workloads) {
  const json = JSON.stringify(workload.data);
  const jsonBytes = Buffer.byteLength(json, 'utf8');
  assertRoundTrip(JSON.parse(json), workload.data, `${workload.name} / JSON`);

  const rows = [{
    label: 'JSON',
    encodeOps: measure(() => JSON.stringify(workload.data).length),
    decodeOps: measure(() => workload.probe(JSON.parse(json))),
    bytes: jsonBytes,
    isJson: true,
  }];

  for (const variant of workload.variants) {
    const ops = makeCodecOps(workload, variant);
    rows.push({
      label: `codec ${variant.label}`,
      encodeOps: measure(ops.encodeFn),
      decodeOps: measure(ops.decodeFn),
      bytes: ops.bytes,
    });
  }

  printWorkload(workload.name, workload.description, rows);
}

console.log(`\nDone. (checksum ${sink})`);
