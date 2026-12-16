import { createServer } from 'node:http';
import { encode, decode, encodeMany, decodeMany, defineSchema, BinaryCodecError } from './dist/index.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';
const MAX_BODY_BYTES = 1024 * 1024;

const HTML_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>@epikodelabs/binary-object-codec</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { max-width: 860px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    h1 { margin-bottom: 0.25rem; font-size: 1.5rem; }
    p.sub { margin-top: 0; opacity: 0.8; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; margin-top: 1rem; }
    @media (max-width: 720px) { .grid { grid-template-columns: 1fr; } }
    label { display: block; font-weight: 600; margin-bottom: 0.35rem; font-size: 0.9rem; }
    textarea, select, input { width: 100%; box-sizing: border-box; font-family: ui-monospace, monospace; font-size: 0.85rem; padding: 0.5rem; border: 1px solid #8884; border-radius: 6px; }
    textarea { min-height: 180px; resize: vertical; }
    .controls { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; margin: 1rem 0; }
    .controls > div { flex: 1; min-width: 150px; }
    button { padding: 0.55rem 1rem; font-weight: 600; border: 1px solid #8886; border-radius: 6px; cursor: pointer; }
    pre { background: #8881; padding: 0.75rem; border-radius: 6px; overflow-x: auto; font-size: 0.85rem; }
    .error { color: #d33; font-weight: 600; }
  </style>
</head>
<body>
  <h1>@epikodelabs/binary-object-codec</h1>
  <p class="sub">Schema-light binary encoding for JavaScript objects and collections.</p>

  <div class="controls">
    <div>
      <label for="mode">Collection Mode (arrays)</label>
      <select id="mode">
        <option value="tuples">tuples</option>
        <option value="columns">columns</option>
      </select>
    </div>
    <div>
      <label for="schema">Optional Schema Fields (comma-separated)</label>
      <input id="schema" type="text" value="id, name, active" />
    </div>
    <button id="encodeBtn" type="button">Encode &amp; Round-Trip</button>
  </div>

  <div class="grid">
    <div>
      <label for="jsonInput">JSON Input (object or array of objects)</label>
      <textarea id="jsonInput">[
  { "id": 1, "name": "Alice", "active": true },
  { "id": 2, "name": "Bob", "active": false }
]</textarea>
    </div>
    <div>
      <label for="decodedOutput">Decoded Output</label>
      <textarea id="decodedOutput" readonly></textarea>
    </div>
  </div>

  <p id="status"></p>
  <pre id="hexOutput"></pre>

  <script>
    const jsonInput = document.getElementById('jsonInput');
    const decodedOutput = document.getElementById('decodedOutput');
    const modeEl = document.getElementById('mode');
    const schemaEl = document.getElementById('schema');
    const statusEl = document.getElementById('status');
    const hexEl = document.getElementById('hexOutput');

    async function run() {
      statusEl.className = '';
      statusEl.textContent = 'Running...';
      try {
        const data = JSON.parse(jsonInput.value);
        const schemaFields = schemaEl.value.split(',').map(s => s.trim()).filter(Boolean);
        const encRes = await fetch('/api/encode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data, mode: modeEl.value, schemaFields }),
        });
        const enc = await encRes.json();
        if (!encRes.ok) throw new Error(enc.error || 'Encode failed');

        const decRes = await fetch('/api/decode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base64: enc.base64, schemaFields, collection: enc.collection }),
        });
        const dec = await decRes.json();
        if (!decRes.ok) throw new Error(dec.error || 'Decode failed');

        decodedOutput.value = JSON.stringify(dec.data, null, 2);
        statusEl.textContent = 'Encoded ' + enc.byteLength + ' binary bytes (vs ' + enc.jsonBytes + ' JSON UTF-8 bytes).';
        hexEl.textContent = 'Hex: ' + enc.hex;
      } catch (err) {
        statusEl.className = 'error';
        statusEl.textContent = err.message;
        hexEl.textContent = '';
      }
    }

    document.getElementById('encodeBtn').addEventListener('click', run);
    run();
  </script>
</body>
</html>`;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function formatHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_PAGE);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, { ok: true, package: '@epikodelabs/binary-object-codec' });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/encode') {
    try {
      const body = await readJsonBody(req);
      const { data, mode = 'tuples', schemaFields = [], schemaVersion = 1 } = body;
      const schema = Array.isArray(schemaFields) && schemaFields.length > 0
        ? defineSchema(schemaFields, schemaVersion)
        : undefined;
      const buffer = Array.isArray(data)
        ? encodeMany(data, { mode, ...(schema ? { schema } : {}) })
        : encode(data, schema ? { schema } : {});
      const bytes = new Uint8Array(buffer);
      const jsonBytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
      sendJson(res, 200, {
        byteLength: bytes.byteLength,
        jsonBytes,
        collection: Array.isArray(data),
        hex: formatHex(bytes),
        base64: Buffer.from(bytes).toString('base64'),
      });
    } catch (err) {
      const status = err instanceof BinaryCodecError ? 400 : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/decode') {
    try {
      const body = await readJsonBody(req);
      const { base64, schemaFields = [], schemaVersion = 1, collection = false } = body;
      if (typeof base64 !== 'string' || base64.length === 0) {
        sendJson(res, 400, { error: 'Expected non-empty base64 string' });
        return;
      }
      const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
      const schema = Array.isArray(schemaFields) && schemaFields.length > 0
        ? defineSchema(schemaFields, schemaVersion)
        : undefined;
      const data = collection === true
        ? decodeMany(bytes, schema ? { schema } : {})
        : decode(bytes, schema ? { schema } : {});
      sendJson(res, 200, { data });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Binary Object Codec server listening on http://${HOST}:${PORT}`);
});
